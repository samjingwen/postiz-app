// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { BadRequestException, Injectable } from '@nestjs/common';
import { CreationMethod, Integration, Post } from '@prisma/client';
import { Channel, DirectRepository } from './direct.repository';
import { isDeepStrictEqual } from 'node:util';
import { randomUUID } from 'node:crypto';
import { hostedSlot, verifyHostedFile } from './direct.hosted';
import { draftId, hold } from './direct.approval';
import { Verified, withSnapshot } from './direct.snapshot';
import { DirectAttempt, type UploadOperations } from './direct.attempt';
import type {
  PendingCheckResponse,
  PostResponse,
} from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import { DirectAccess } from '@gitroom/nestjs-libraries/integrations/direct.access';
import { MetaReadLimit } from '@gitroom/nestjs-libraries/integrations/social/meta.direct.inspect';
import { Booking, DirectClaims } from './direct.claims';
import { BadBody } from '@gitroom/nestjs-libraries/integrations/social.abstract';
import type { CreatePostDto } from '@gitroom/nestjs-libraries/dtos/posts/create.post.dto';

export type Pin = {
  workspace: string;
  connection: string;
  native: string;
  platform: 'facebook' | 'instagram';
  account: 'page' | 'business' | 'creator';
  format: 'reel' | 'story';
  brand: string;
};
type Input = Record<string, any>;
type PostingChannel = Pick<
  Integration,
  'id' | 'organizationId' | 'providerIdentifier'
>;
const awaitingReceipt = (phase: string) =>
  ['publishing', 'confirming', 'confirmed'].includes(phase);
const identifier = (v: unknown) =>
  typeof v === 'string' && /^[a-zA-Z0-9_-]{1,128}$/.test(v);
const allowed = (row: Input, keys: string[]) =>
  !!row &&
  typeof row === 'object' &&
  !Array.isArray(row) &&
  Object.keys(row).every((key) => keys.includes(key) || row[key] === undefined);
function requireValid(ok: unknown, message: string): asserts ok {
  if (!ok) throw new BadRequestException(`Direct upload held: ${message}`);
}

// Primary keys are generated here. Neither a settings edit nor a disabled
// feature flag can turn a direct id into a hosted post, even during replay.
export function reserved(id: unknown): boolean {
  return typeof id === 'string' && id.startsWith('mdv_');
}
export function rejectDirect(id: unknown) {
  requireValid(!reserved(id), 'this action cannot modify an enrolled draft');
}
function marked(settings: any) {
  if (typeof settings === 'string') {
    try {
      settings = JSON.parse(settings);
    } catch {
      return settings.includes('direct_upload');
    }
  }
  return (
    settings != null &&
    Object.prototype.hasOwnProperty.call(settings, 'direct_upload')
  );
}
export function directJob(channel: Input, posts: Input[]) {
  return (
    reserved(channel?.directDraft) ||
    posts.some(
      (p) =>
        reserved(p?.id) ||
        reserved(p?.group) ||
        reserved(p?.directDraft) ||
        marked(p?.settings)
    )
  );
}

function pins(channel: Channel): Pin[] {
  if (
    !channel ||
    channel.deletedAt ||
    channel.disabled ||
    channel.refreshNeeded ||
    channel.inBetweenSteps
  )
    return [];
  const config = process.env.POSTIZ_DIRECT_V1;
  if (!config) return [];
  let items: Pin[];
  try {
    items = JSON.parse(config);
  } catch {
    return [];
  }
  if (
    !Array.isArray(items) ||
    items.length > 256 ||
    !items.every(
      (p) =>
        allowed(p, [
          'workspace',
          'connection',
          'native',
          'platform',
          'account',
          'brand',
          'format',
        ]) &&
        [p.workspace, p.connection, p.brand].every(identifier) &&
        typeof p.native === 'string' &&
        /^[1-9][0-9]{1,30}$/.test(p.native) &&
        (p.format === 'reel' || p.format === 'story') &&
        (p.platform === 'facebook'
          ? p.account === 'page'
          : p.platform === 'instagram' &&
            (p.account === 'business' ||
              (p.account === 'creator' && p.format === 'reel')))
    )
  )
    return [];
  const rows = items.filter(
    (p) => p.workspace === channel.organizationId && p.connection === channel.id
  );
  if (
    rows.some(
      (p) =>
        p.native !== channel.internalId ||
        p.platform !== channel.providerIdentifier ||
        p.brand !== rows[0].brand ||
        p.account !== rows[0].account
    ) ||
    new Set(rows.map((p) => p.format)).size !== rows.length
  )
    return [];
  return rows;
}

function checkSettings(channel: Channel, settings: Input) {
  requireValid(
    settings?.direct_upload === 'v1',
    'unsupported or missing version'
  );
  const format =
    settings.post_type === 'story'
      ? 'story'
      : settings.post_type === 'post'
      ? 'reel'
      : null;
  const pin = pins(channel).find((p) => p.format === format);
  requireValid(pin, 'connection or format disabled');
  requireValid(
    (settings.__type === undefined || settings.__type === pin.platform) &&
      typeof settings.made_with_ai === 'boolean',
    'check the provider and disclosure'
  );
  const empty: Input =
    pin.platform === 'facebook'
      ? { url: '', title: '', text_format_preset_id: '' }
      : {
          is_trial_reel: false,
          paid_partnership: false,
          collaborators: [],
          audio: null,
        };
  for (const [key, value] of Object.entries(settings)) {
    if (
      ['__type', 'direct_upload', 'post_type', 'made_with_ai'].includes(key) ||
      value === undefined
    )
      continue;
    requireValid(
      Object.prototype.hasOwnProperty.call(empty, key) &&
        JSON.stringify(empty[key]) === JSON.stringify(value),
      'unsupported provider settings'
    );
  }
  return pin;
}
function checkValue(value: Input) {
  requireValid(
    allowed(value, ['content', 'delay', 'image']) &&
      typeof value.content === 'string' &&
      !value.delay &&
      Array.isArray(value.image) &&
      value.image.length === 1,
    'use a single new video without comments'
  );
  const media = value.image[0];
  requireValid(
    allowed(media, ['id', 'path', 'alt', 'thumbnail', 'thumbnailTimestamp']) &&
      identifier(media.id) &&
      typeof media.path === 'string' &&
      media.path.endsWith('.mp4') &&
      !media.alt &&
      !media.thumbnail &&
      media.thumbnailTimestamp == null,
    'use one MP4 without a cover'
  );
  return media;
}

@Injectable()
export class DirectDelivery {
  constructor(
    private readonly repository: DirectRepository,
    private readonly access: DirectAccess,
    private readonly claims: DirectClaims,
    private readonly attempts: DirectAttempt
  ) {}
  private channel(organizationId: string, id: string) {
    requireValid(
      identifier(id) && identifier(organizationId),
      'invalid connection'
    );
    return this.repository.channel(organizationId, id);
  }
  async formats(org: string, id: string) {
    return pins(await this.channel(org, id)).map((p) => p.format);
  }
  acknowledge(id: string, release: string, url: string) {
    return this.repository.acknowledge(id, release, url);
  }
  workflowError(id: string) {
    return this.repository.workflowError(id);
  }
  async validate(
    org: string,
    body: Input,
    preview = false,
    reserve?: (id: string) => void
  ) {
    if (!Array.isArray(body?.posts)) return false;
    for (const post of body.posts) {
      rejectDirect(post?.group);
      if (Array.isArray(post?.value))
        for (const item of post.value) rejectDirect(item?.id);
    }
    if (!body.posts.some((post: Input) => marked(post?.settings))) {
      if (process.env.POSTIZ_DIRECT_LEDGER === 'v1') {
        for (const post of body.posts) {
          if (
            !Array.isArray(post?.value) ||
            !post.value.some(
              (v: Input) =>
                Array.isArray(v.image) &&
                v.image.some((m: Input) =>
                  /\.(mp4|mov|webm)(?:$|[?#])/i.test(m?.path)
                )
            )
          )
            continue;
          const channel = await this.channel(org, post.integration?.id);
          if (
            channel &&
            ['facebook', 'instagram'].includes(channel.providerIdentifier)
          ) {
            const id = post.value[0]?.id;
            const companion =
              !id &&
              body.type === 'now' &&
              post.settings?.post_type === 'story' &&
              channel.providerIdentifier === 'facebook';
            const slot = id || companion ? hostedSlot(id) : undefined;
            const historic = await this.claims.hosted(
              {
                platform: channel.providerIdentifier,
                native: channel.internalId,
              },
              org,
              channel.id,
              id || slot?.draft
            );
            if (historic) {
              const value = post.value[0];
              const media = value.image?.[0];
              const transition =
                slot &&
                slot.revision === historic.revision &&
                historic.format === 'reel' &&
                body.posts.length === 1 &&
                post.value.length === 1 &&
                !body.republish &&
                !body.inter &&
                !body.order &&
                !post.automationId &&
                !value.delay &&
                body.shortLink === false &&
                body.tags?.length === 0 &&
                value.image?.length === 1 &&
                allowed(media, ['id', 'path']) &&
                identifier(media.id);
              if (companion) {
                requireValid(
                  transition &&
                    slot?.story &&
                    !post.group &&
                    value.content === '' &&
                    post.settings.made_with_ai === true &&
                    post.settings.__type === 'facebook' &&
                    allowed(post.settings, [
                      '__type',
                      'post_type',
                      'made_with_ai',
                    ]),
                  'unapproved hosted companion'
                );
                const parent = await this.repository.hostedParent(
                  org,
                  channel.id,
                  slot.draft,
                  slot.at
                );
                const parentSettings = JSON.parse(parent?.settings || '{}');
                const files = JSON.parse(parent?.image || '[]');
                requireValid(
                  parent &&
                    /^[0-9]+$/.test(parent.releaseId || '') &&
                    parent.releaseURL?.replace(/\/$/, '') ===
                      `https://www.facebook.com/reel/${parent.releaseId}` &&
                    parentSettings.post_type === 'post' &&
                    !marked(parentSettings) &&
                    parentSettings.made_with_ai === true &&
                    files.length === 1 &&
                    files[0].path === media.path,
                  'hosted parent does not match'
                );
                await verifyHostedFile(slot, media.path, historic.asset);
                requireValid(
                  Date.now() >= slot.at && Date.now() < slot.at + 900000,
                  'hosted companion window closed'
                );
                // Validation runs twice. Only the final save can reserve a
                // server-generated Post ID, before any workflow can start.
                if (reserve) {
                  const draft = randomUUID();
                  const result = await this.claims.claim({
                    draft,
                    original: historic.original,
                    asset: historic.asset,
                    workspace: org,
                    connection: channel.id,
                    platform: 'facebook',
                    native: channel.internalId,
                    format: 'story',
                    revision: historic.revision,
                    transport: 'hosted',
                  });
                  requireValid(result.created, 'existing hosted companion');
                  reserve(draft);
                }
                continue;
              }
              const existing = await this.repository.current(
                org,
                post.value[0].id
              );
              const format =
                post.settings?.post_type === 'story' ? 'story' : 'reel';
              const sameFile =
                existing?.image &&
                isDeepStrictEqual(
                  JSON.parse(existing.image),
                  JSON.parse(JSON.stringify(value.image))
                );
              if (
                !sameFile &&
                transition &&
                slot &&
                body.type === 'update' &&
                existing?.state === 'DRAFT' &&
                existing.integrationId === channel.id &&
                existing.group === post.group &&
                existing.content === value.content &&
                existing.publishDate.getTime() === slot.at &&
                Date.now() < slot.at &&
                isDeepStrictEqual(
                  JSON.parse(existing.settings || '{}'),
                  post.settings
                ) &&
                format === historic.format
              ) {
                await verifyHostedFile(slot, media.path, historic.asset);
                continue;
              }
              requireValid(
                existing &&
                  existing.integrationId === channel.id &&
                  ['DRAFT', 'QUEUE'].includes(existing.state) &&
                  existing.image &&
                  !body.republish &&
                  !body.inter &&
                  post.value.length === 1 &&
                  sameFile &&
                  format === historic.format,
                'hosted placement changed; reconcile ownership'
              );
            }
          }
        }
      }
      return false;
    }
    requireValid(
      body.type === 'draft' &&
        body.posts.length === 1 &&
        !body.inter &&
        !body.order &&
        !body.republish &&
        (preview ||
          (body.shortLink === false &&
            Array.isArray(body.tags) &&
            !body.tags.length)),
      'save one new draft without repeats, tags or link shortening'
    );
    const post = body.posts[0];
    requireValid(
      !post.group &&
        !post.automationId &&
        Array.isArray(post.value) &&
        post.value.length === 1,
      'use a new draft with no automation'
    );
    checkValue(post.value[0]);
    checkSettings(await this.channel(org, post.integration?.id), post.settings);
    return true;
  }
  async create(
    org: string,
    body: CreatePostDto,
    creationMethod: CreationMethod
  ) {
    const [post] = body.posts;
    const [value] = post.value;
    const date = post.date || body.date;
    const publishDate = new Date(
      /(Z|[+-]\d\d:\d\d)$/.test(date) ? date : date + 'Z'
    );
    requireValid(Number.isFinite(publishDate.getTime()), 'invalid UTC date');
    const media = checkValue(value);
    const row = await this.repository.create(
      {
        organizationId: org,
        integrationId: post.integration.id,
        publishDate,
        creationMethod,
        content: value.content,
        settings: JSON.stringify(post.settings),
        image: JSON.stringify(value.image),
      },
      media
    );
    requireValid(row, 'attachment unavailable in this workspace');
    return [{ postId: row.id, integration: row.integrationId }];
  }
  async reference(organizationId: string, id: string) {
    const draft = await this.repository.reference(organizationId, id);
    if (!draft) return null;
    // Allowlist the workflow fields. Do not pass the Prisma row or credentials.
    return {
      ...draft,
      settings: '{}',
      integration: { ...draft.integration, directDraft: id },
    };
  }
  async verify(
    org: string,
    id: string,
    channel?: Integration
  ): Promise<Booking> {
    return this.withApproval(org, id, channel, async (booking) => booking);
  }

  private async withApproval<T>(
    org: string,
    id: string,
    channel: PostingChannel | undefined,
    operation: (
      booking: Booking,
      draft: Post,
      destination: Pin,
      video: Verified
    ) => Promise<T>,
    checkAccess = true,
    receiptOnly = false
  ) {
    requireValid(identifier(org) && draftId.test(id), 'invalid placement');
    const draft = await this.repository.current(org, id);
    requireValid(
      draft &&
        draft.group === id &&
        (draft.state === (channel ? 'QUEUE' : 'DRAFT') ||
          (receiptOnly && channel && draft.state === 'ERROR')) &&
        draft.integration.organizationId === org &&
        (!draft.error || (receiptOnly && draft.state === 'ERROR')) &&
        (!channel ||
          (channel.id === draft.integrationId &&
            channel.providerIdentifier ===
              draft.integration.providerIdentifier)),
      'inactive draft'
    );
    let settings: Input, image: unknown;
    try {
      settings = JSON.parse(draft.settings || '{}');
      image = JSON.parse(draft.image || '[]');
    } catch {
      hold('invalid stored draft');
    }
    const revision = settings?.direct_revision;
    if (channel && revision) delete settings.direct_revision;
    const destination = checkSettings(draft.integration, settings);
    const media = checkValue({
      content: draft.content,
      delay: draft.delay,
      image,
    });
    const stored = await this.repository.media(org, media.id);
    return withSnapshot(
      {
        id,
        destination,
        media: media.id,
        settings,
        content: draft.content,
        publishDate: draft.publishDate,
      },
      channel ? { phase: 'dispatch', revision } : { phase: 'schedule' },
      stored,
      media.path,
      async (verified) => {
        if (verified.grant.story) {
          const companion = verified.grant.story.companion;
          const reel = companion && {
            draft: companion.draft,
            release: companion.release,
            scheduled: companion.scheduled,
          };
          await this.claims.checkStory(
            destination,
            id,
            verified.grant.asset,
            reel
          );
          if (reel) {
            const companion = await this.repository.companion(
              org,
              draft.integrationId,
              reel
            );
            if (
              !companion ||
              JSON.parse(companion.settings || '{}').post_type !== 'post'
            ) {
              hold('missing companion Reel on this account');
            }
          }
        }
        if (checkAccess) await this.access.verify(destination);
        // Hashing may take time. Re-read eligibility before allowing a transition.
        const current = await this.repository.current(org, id);
        requireValid(
          isDeepStrictEqual(current, draft) &&
            isDeepStrictEqual(
              await this.repository.media(org, media.id),
              stored
            ) &&
            isDeepStrictEqual(
              checkSettings(current.integration, settings),
              destination
            ),
          'draft changed during validation'
        );
        return operation(
          {
            draft: id,
            original: verified.grant.original,
            asset: verified.grant.asset,
            revision: verified.revision,
            platform: destination.platform,
            native: destination.native,
            workspace: org,
            connection: draft.integrationId,
            format: destination.format,
            transport: 'direct',
          },
          draft,
          destination,
          verified
        );
      }
    );
  }

  async changeStatus(org: string, id: string, status: 'draft' | 'schedule') {
    if (status === 'schedule') {
      return this.withApproval(
        org,
        id,
        undefined,
        async (booking, draft, pin, video) => {
          const enabled = process.env.POSTIZ_DIRECT_DISPATCH === 'v1';
          if (!enabled) hold('provider not qualified');
          await this.access.operations({
            pin,
            video,
            content: draft.content,
            claims: this.claims,
            authorize: async () => hold('draft is not due'),
          });
          const reservation = await this.claims.claim(booking);
          if (!reservation.created)
            hold('existing booking; reconcile before scheduling');
          await this.repository.queue(draft, booking.revision);
          return {
            id,
            state: 'QUEUE' as const,
            platform: booking.platform,
            format: booking.format,
          };
        }
      );
    }
    requireValid(status === 'draft', 'invalid transition');
    const result = await this.repository.cancel(org, id);
    requireValid(result.count === 1, 'no scheduled draft to cancel');
    return { id, state: 'DRAFT' as const };
  }
  async dispatch(
    channel: Integration,
    posts: Post[],
    pending: boolean
  ): Promise<PostResponse[]> {
    try {
      const id = posts[0]?.id;
      requireValid(
        pending &&
          posts.length === 1 &&
          reserved(id) &&
          (channel as Input).directDraft === id,
        'invalid workflow reference'
      );
      const result = await this.progress(channel, { directDraft: id }, false);
      return result.status === 'completed'
        ? [
            {
              id,
              postId: result.postId,
              releaseURL: result.releaseURL,
              status: 'success',
            },
          ]
        : [
            {
              id,
              postId: '',
              releaseURL: '',
              status: 'pending',
              pendingData: result.pendingData,
            },
          ];
    } catch (error) {
      if (error instanceof BadBody) throw error;
      const message =
        error instanceof BadRequestException
          ? error.message
          : 'Direct upload held: invalid draft';
      throw new BadBody('direct', '{}', '{}', message);
    }
  }
  // Operator reconciliation never resumes a workflow or requeues an error.
  // The only possible provider operation is reading an existing receipt.
  async reconcilePageReel(org: string, id: string) {
    requireValid(draftId.test(id), 'expected a direct placement');
    const row = await this.reference(org, id);
    requireValid(
      row && row.integration.providerIdentifier === 'facebook',
      'expected a Page Reel'
    );
    return this.progress(
      row.integration,
      { directDraft: id, confirmation: true },
      true
    );
  }

  async progress(
    channel: PostingChannel,
    data: Input,
    readsOnly: boolean
  ): Promise<PendingCheckResponse> {
    try {
      const id = data?.directDraft;
      if (!draftId.test(id) || (channel as Input)?.directDraft !== id)
        hold('invalid workflow reference');
      const receiptOnly = data.confirmation === true;
      if (receiptOnly && !readsOnly) hold('confirmation cannot publish');
      return await this.withApproval(
        channel.organizationId,
        id,
        channel,
        async (booking, draft, pin, video) => {
          const owner = await this.claims.owner(booking);
          const pageReel = pin.platform === 'facebook' && pin.format === 'reel';
          if (
            receiptOnly &&
            (!pageReel || !awaitingReceipt(owner.phase) || !owner.session)
          )
            hold('no Page Reel publication to reconcile');
          const pending = (phase: string) => ({
            status: 'pending' as const,
            pendingData: {
              directDraft: id,
              ...(pageReel && awaitingReceipt(phase)
                ? { confirmation: true }
                : {}),
            },
          });
          if (process.env.POSTIZ_DIRECT_DISPATCH !== 'v1')
            hold('provider not qualified');
          if (
            ['starting', 'uncertain', 'held', 'cancelled'].includes(owner.phase)
          )
            hold('check the existing placement');
          // A partial transfer needs one fresh offset read by the activity
          // that will actually resume it. Do not consume its poll twice.
          if (readsOnly && owner.phase === 'transferring') {
            return {
              status: 'ready' as const,
              pendingData: { directDraft: id },
            };
          }
          // Each operation verifies the live grant. During a read cooldown
          // Temporal can wait without sending another request to the provider.
          if (await this.claims.cooling(pin)) return pending(owner.phase);
          const ops: UploadOperations | null = await this.access
            .operations({
              pin,
              video,
              content: draft.content,
              claims: this.claims,
              authorize: async () => {
                if (receiptOnly) hold('confirmation cannot publish');
                if (
                  process.env.POSTIZ_DIRECT_DISPATCH !== 'v1' ||
                  !isDeepStrictEqual(
                    await this.withApproval(
                      channel.organizationId,
                      id,
                      channel,
                      async (current) => current,
                      false
                    ),
                    booking
                  )
                ) {
                  hold('approval changed before operation');
                }
              },
            })
            .catch(async (error) => {
              if (!(error instanceof MetaReadLimit)) throw error;
              await this.claims.cooldown(pin, error.seconds);
              return null;
            });
          if (!ops) return pending(owner.phase);
          if (receiptOnly) {
            const read = ops.readback;
            ops.readback = async (session, candidate) => {
              const proof = await read(session, candidate);
              if (proof) {
                const current = await this.withApproval(
                  channel.organizationId,
                  id,
                  channel,
                  async (b) => b,
                  false,
                  true
                );
                if (!isDeepStrictEqual(current, booking))
                  hold('receipt revision changed');
              }
              return proof;
            };
          }
          const g = video.grant;
          const result = await this.attempts
            .calendarStep(
              booking,
              {
                bytes: g.bytes,
                from: g.publishAt,
                until: g.windowEnd,
                disclosure: g.settings.made_with_ai as boolean,
                disclosureNotRequired: g.disclosureNotRequired === true,
              },
              ops,
              readsOnly
            )
            .catch(async () => {
              const after = await this.claims.owner(booking);
              if (
                [
                  'transferring',
                  'processing',
                  'publishing',
                  'confirming',
                  'confirmed',
                ].includes(after.phase)
              ) {
                return pending(after.phase);
              }
              hold('reconciliation required');
            });
          if (result.status === 'completed') return result;
          const current = await this.claims.owner(booking);
          if (current.phase === 'held')
            hold('provider reported a failure; check this placement');
          if (
            readsOnly &&
            ['started', 'transferring', 'ready'].includes(current.phase)
          ) {
            return {
              status: 'ready' as const,
              pendingData: { directDraft: id },
            };
          }
          return pending(current.phase);
        },
        // operations() performs full live validation here and again before
        // writes. Avoid duplicating all Graph calls for each status read.
        false,
        receiptOnly
      );
    } catch (error) {
      throw new BadBody(
        'direct',
        '{}',
        '{}',
        error instanceof BadRequestException
          ? error.message
          : 'Direct upload held: check the existing placement'
      );
    }
  }
}
