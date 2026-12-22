// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { constants as flags } from 'node:fs';
import { open, FileHandle, lstat } from 'node:fs/promises';
import { isAbsolute, normalize } from 'node:path';
import {
  approval,
  draftId,
  Gate,
  Grant,
  hold,
  ReviewTarget,
} from './direct.approval';
import type { Media } from '@prisma/client';

type Stored = Pick<
  Media,
  | 'id'
  | 'path'
  | 'name'
  | 'fileSize'
  | 'status'
  | 'organizationId'
  | 'deletedAt'
>;
const readOnly = flags.O_RDONLY | flags.O_NOFOLLOW | flags.O_NONBLOCK;
const child = (parent: FileHandle, name: string) =>
  `/proc/self/fd/${parent.fd}/${name}`;

// Walk by descriptor on the Linux worker. No URL text becomes a file path.
async function directory(root: string, id: string) {
  if (
    !draftId.test(id) ||
    !root ||
    !isAbsolute(root) ||
    root === '/' ||
    normalize(root) !== root
  ) {
    hold('invalid approval mount or draft');
  }
  let dir = await open('/', readOnly | flags.O_DIRECTORY);
  try {
    for (const name of [...root.slice(1).split('/'), id]) {
      if (!name || name === '.' || name === '..')
        hold('invalid approval mount');
      const next = await open(child(dir, name), readOnly | flags.O_DIRECTORY);
      await dir.close();
      dir = next;
    }
    return dir;
  } catch (error) {
    await dir.close();
    throw error;
  }
}

async function checkedFile(dir: FileHandle, name: string, max: number) {
  const file = await open(child(dir, name), readOnly);
  try {
    const info = await file.stat();
    if (
      !info.isFile() ||
      info.nlink !== 1 ||
      info.size < 1 ||
      info.size > max ||
      info.mode & 0o222
    ) {
      hold('expected an immutable private file');
    }
    return { file, info };
  } catch (error) {
    await file.close();
    throw error;
  }
}

function localPath(path: string, key: string) {
  const suffix = `/uploads/${key}`;
  if (path === suffix || path === suffix.slice(1)) return true;
  const origins = (process.env.POSTIZ_DIRECT_ORIGINS || '').split(',');
  return origins.some((origin) => {
    if (!origin || path !== origin + suffix) return false;
    const url = new URL(origin);
    return (
      url.origin === origin &&
      (url.protocol === 'https:' ||
        (url.protocol === 'http:' &&
          ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname)))
    );
  });
}

function matchMedia(g: Grant, media: Stored, path: string) {
  if (
    !media ||
    media.id !== g.media ||
    media.organizationId !== g.workspace ||
    media.deletedAt ||
    media.status !== 'ready' ||
    media.name !== g.storageKey.split('/').pop() ||
    (media.fileSize !== 0 && media.fileSize !== g.bytes) ||
    !localPath(media.path, g.storageKey) ||
    !localPath(path, g.storageKey)
  )
    hold('workspace attachment does not match the approved video');
}

export type Verified = {
  grant: Grant;
  revision: string;
  read: (offset?: number) => AsyncGenerator<Buffer>;
};

// The verified descriptor lives only for this operation. Reopen and recheck
// at each provider mutation; never put a file handle or grant in a workflow.
export async function withSnapshot<T>(
  target: ReviewTarget,
  gate: Gate,
  stored: Stored,
  path: string,
  operation: (video: Verified) => Promise<T>
): Promise<T> {
  let dir: FileHandle;
  let video: FileHandle;
  let verified: Verified;
  try {
    try {
      dir = await directory(process.env.POSTIZ_DIRECT_ROOT, target.id);
      const { file: decision, info: originalGrant } = await checkedFile(
        dir,
        'grant.json',
        65536
      );
      const raw = await decision.readFile().finally(() => decision.close());
      const { grant, revision } = approval(raw, target, gate, Date.now());
      matchMedia(grant, stored, path);
      const opened = await checkedFile(dir, 'video.mp4', grant.bytes);
      video = opened.file;
      const initial = opened.info;
      if (initial.size !== grant.bytes) hold('video size mismatch');
      const header = Buffer.alloc(12);
      await video.read(header, 0, header.length, 0);
      if (
        header.toString('ascii', 4, 8) !== 'ftyp' ||
        !['isom', 'iso2', 'mp41', 'mp42', 'avc1'].includes(
          header.toString('ascii', 8, 12)
        )
      ) {
        hold('expected an MP4');
      }
      async function unchanged() {
        for (const [name, prior] of [
          ['grant.json', originalGrant],
          ['video.mp4', initial],
        ] as const) {
          const info = await lstat(child(dir, name)).catch(() =>
            hold('snapshot withdrawn')
          );
          if (
            !info.isFile() ||
            info.dev !== prior.dev ||
            info.ino !== prior.ino ||
            info.ctimeMs !== prior.ctimeMs ||
            info.size !== prior.size ||
            info.nlink !== 1 ||
            Date.now() >= grant.windowEnd
          ) {
            hold('staged approval or video changed or expired');
          }
        }
      }
      async function* chunks(offset = 0) {
        if (
          !Number.isSafeInteger(offset) ||
          offset < 0 ||
          offset >= grant.bytes
        )
          hold('invalid range');
        await unchanged();
        while (offset < grant.bytes) {
          const bytes = Buffer.allocUnsafe(
            Math.min(256 * 1024, grant.bytes - offset)
          );
          const { bytesRead } = await video.read(
            bytes,
            0,
            bytes.length,
            offset
          );
          if (!bytesRead) hold('incomplete snapshot');
          await unchanged();
          offset += bytesRead;
          yield bytes.subarray(0, bytesRead);
        }
        await unchanged();
      }
      const hash = createHash('sha256');
      for await (const chunk of chunks()) hash.update(chunk);
      if (hash.digest('hex') !== grant.asset) hold('video digest mismatch');
      const current = await checkedFile(dir, 'grant.json', 65536);
      const check = await current.file
        .readFile()
        .finally(() => current.file.close());
      if (!check.equals(raw)) hold('approval changed during verification');
      approval(check, target, gate, Date.now());
      verified = { grant, revision, read: chunks };
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      hold('approval or video unavailable');
    }
    return await operation(verified);
  } finally {
    await video?.close();
    await dir?.close();
  }
}
