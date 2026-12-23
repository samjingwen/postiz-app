// AGPL-3.0-only. Local Postiz change, 2026-12-23.
// Finite transition for already approved hosted campaigns. No provider calls.
import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { open, realpath } from 'node:fs/promises';
import { isAbsolute } from 'node:path';
import { z } from 'zod';
import { hold } from './direct.approval';

const minutes = 60_000;
const plan = z
  .object({
    origin: z.string().url(),
    slots: z
      .array(
        z
          .object({
            draft: z.string().regex(/^[a-zA-Z0-9_-]{1,128}$/),
            at: z.number().int().positive().safe(),
            revision: z.string().regex(/^[a-f0-9]{64}$/),
            story: z.boolean(),
          })
          .strict()
      )
      .max(256),
  })
  .strict();

export function hostedSlot(id?: string) {
  const raw = process.env.POSTIZ_DIRECT_HOSTED;
  if (!raw) return;
  try {
    const { origin, slots } = plan.parse(JSON.parse(raw));
    const url = new URL(origin);
    if (url.origin !== origin || url.protocol !== 'https:') return;
    const now = Date.now();
    const selected = slots.filter((s) =>
      id ? s.draft === id : s.story && now >= s.at && now < s.at + 15 * minutes
    );
    if (selected.length === 1) return { ...selected[0], origin };
  } catch {
    // A malformed transition never relaxes the normal ownership checks.
  }
}

// Only a read-only mirror of staged, public files is mounted here.
// Never fetch a URL or use an arbitrary URL path as a file name.
export async function verifyHostedFile(
  slot: NonNullable<ReturnType<typeof hostedSlot>>,
  path: unknown,
  asset: string
) {
  try {
    const root = process.env.POSTIZ_DIRECT_HOSTED_ROOT;
    const prefix = `${slot.origin}/v/`;
    if (
      !root ||
      !isAbsolute(root) ||
      root === '/' ||
      typeof path !== 'string' ||
      !path.startsWith(prefix)
    )
      throw new Error();
    const name = path.slice(prefix.length);
    const match = /^([0-9]{10})-[a-f0-9]{32}\.mp4$/.exec(name);
    if (!match || match[0] !== name || (await realpath(root)) !== root)
      throw new Error();
    const expiry = Number(match[1]) * 1000;
    if (
      expiry <= Math.max(Date.now(), slot.at) ||
      expiry > slot.at + 48 * 60 * minutes
    )
      throw new Error();
    const handle = await open(
      `${root}/${name}`,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK
    );
    try {
      const file = await handle.stat();
      if (
        !file.isFile() ||
        file.nlink !== 1 ||
        file.size <= 0 ||
        file.size > 300_000_000
      )
        throw new Error();
      const hash = createHash('sha256');
      let size = 0;
      for await (const block of handle.createReadStream({
        autoClose: false,
        end: file.size - 1,
      })) {
        size += block.length;
        hash.update(block);
      }
      if (
        size !== file.size ||
        hash.digest('hex') !== asset ||
        Date.now() >= expiry
      )
        throw new Error();
    } finally {
      await handle.close();
    }
  } catch {
    hold('hosted file does not match its existing booking');
  }
}
