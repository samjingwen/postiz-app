// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { BadRequestException } from '@nestjs/common';
import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Pin } from './direct';

const id = z.string().regex(/^[A-Za-z0-9_-]{1,128}$/);
const digest = z.string().regex(/^[0-9a-f]{64}$/);
const timestamp = z.number().int().positive().safe();
export const draftId = /^mdv_1_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/;

// Only the operator-controlled mount supplies this record. The API cannot
// supply an approval, its digest or the location from which to read it.
const grant = z
  .object({
    workspace: id,
    connection: id,
    native: id,
    brand: id,
    platform: z.enum(['facebook', 'instagram']),
    account: z.enum(['page', 'business', 'creator']),
    format: z.enum(['reel', 'story']),
    draft: z.string().regex(draftId),
    transport: z.literal('direct-v1'),
    visibility: z.literal('public'),
    original: digest,
    asset: digest,
    subtitles: digest,
    copy: digest,
    media: id,
    storageKey: z.string().regex(/^\d{4}\/\d\d\/\d\d\/[a-f0-9]{32,64}\.mp4$/),
    bytes: z.number().int().min(32).max(300_000_000),
    durationMs: timestamp,
    credit: z.string().max(500),
    settings: z.record(z.unknown()),
    rights: digest,
    rightsUntil: timestamp.nullable(),
    publishAt: timestamp,
    windowEnd: timestamp.nullable(),
    untilCancelled: z.literal(true).optional(),
    approvedAt: timestamp,
    producer: id,
    approvedBy: id,
    approved: z.literal(true),
    disclosureNotRequired: z.literal(true).optional(),
    story: z
      .object({
        separate: z.literal(true),
        unused: z.boolean(),
        companion: z
          .object({
            draft: z.string().regex(draftId),
            release: z.string().regex(/^[1-9][0-9]{1,40}$/),
            scheduled: timestamp,
          })
          .strict()
          .nullable(),
      })
      .strict()
      .optional(),
    review: digest,
    decision: digest,
  })
  .strict();
export type Grant = Omit<z.infer<typeof grant>, 'windowEnd'> & {
  windowEnd: number;
};
export type ReviewTarget = {
  id: string;
  destination: Pin;
  media: string;
  settings: Record<string, unknown>;
  content: string;
  publishDate: Date;
};
export type Gate =
  | { phase: 'schedule' }
  | { phase: 'dispatch'; revision: string };
export const sha = (value: string | Buffer) =>
  createHash('sha256').update(value).digest('hex');

export function hold(reason: string): never {
  throw new BadRequestException(`Direct upload held: ${reason}`);
}

export function approval(
  raw: Buffer,
  target: ReviewTarget,
  gate: Gate,
  now: number
) {
  const revision = sha(raw);
  if (gate.phase === 'dispatch' && revision !== gate.revision) {
    hold('approval changed after scheduling');
  }
  let data: unknown;
  try {
    data = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(raw));
  } catch {
    hold('unreadable approval');
  }
  const parsed = grant.safeParse(data);
  if (!parsed.success) hold('incomplete approval');
  const g = parsed.data;
  const dest = target.destination;
  if (
    g.platform === 'facebook' &&
    g.format === 'reel' &&
    (g.settings.made_with_ai === false) !== (g.disclosureNotRequired === true)
  ) {
    hold('approval must explicitly establish whether disclosure is required');
  }
  if (
    g.approvedBy.toLowerCase() === g.producer.toLowerCase() ||
    g.draft !== target.id ||
    g.workspace !== dest.workspace ||
    g.connection !== dest.connection ||
    g.native !== dest.native ||
    g.platform !== dest.platform ||
    g.brand !== dest.brand ||
    g.account !== dest.account ||
    g.format !== dest.format ||
    g.media !== target.media ||
    g.copy !== sha(target.content) ||
    !target.content.includes(g.credit) ||
    !isDeepStrictEqual(g.settings, target.settings) ||
    g.publishAt !== target.publishDate.getTime()
  )
    hold('approval does not match the draft');
  // Only an explicit, reviewed Reel decision can omit an end time.
  // Keep the transport's numeric deadline separate from the signed data.
  const open = g.untilCancelled === true;
  if (
    open !== (g.windowEnd === null) ||
    (open && g.format !== 'reel') ||
    (!open && g.rightsUntil === null)
  )
    hold('invalid approval duration');
  const end = g.windowEnd ?? g.rightsUntil ?? Number.MAX_SAFE_INTEGER;
  if (
    g.approvedAt > now ||
    g.approvedAt > g.publishAt ||
    g.publishAt >= end ||
    (g.rightsUntil !== null && end > g.rightsUntil) ||
    now >= end ||
    (gate.phase === 'schedule' ? now >= g.publishAt : now < g.publishAt)
  )
    hold('outside the approved time window');
  if (g.format === 'story') {
    if (
      !g.story?.separate ||
      target.content ||
      g.durationMs < 3000 ||
      g.durationMs > 60_000 ||
      (g.platform === 'facebook' && !g.story.unused)
    )
      hold('separate Story approval and eligible footage required');
    const reel = g.story.companion;
    if (
      reel &&
      (reel.draft === g.draft ||
        g.publishAt < reel.scheduled ||
        end > reel.scheduled + 900000)
    ) {
      hold('outside companion Reel interval');
    }
  } else if (g.story) hold('unexpected Story approval');
  return { grant: { ...g, windowEnd: end }, revision };
}
