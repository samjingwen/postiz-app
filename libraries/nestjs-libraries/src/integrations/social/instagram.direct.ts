// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import type { ProviderContext } from '../direct.access';
import { hold } from '../../database/prisma/posts/direct.approval';
import type { UploadOperations } from '../../database/prisma/posts/direct.attempt';
import { MetaTransport, uploadSession } from './meta.direct.transport';

// This path is only for the linked Page flow. A connection created through
// Instagram Login is a different grant and must never be tried as a fallback.
export function instagramEligibility({
  pin,
  proof,
}: Pick<ProviderContext, 'pin' | 'proof'>) {
  if (
    pin.platform !== 'instagram' ||
    proof.login !== 'business' ||
    !['page', 'user'].includes(proof.grantType) ||
    proof.compatibleGrant !== true ||
    proof.publishingAuthorized !== true
  )
    hold('verify Instagram business login and grant');
  if (
    pin.native !== proof.native ||
    proof.linkedAccount !== pin.native ||
    !/^[1-9][0-9]{1,39}$/.test(proof.selectedPage) ||
    proof.selectedPage !== proof.linkedPage ||
    pin.account !== proof.account ||
    !(
      pin.account === 'business' ||
      (pin.account === 'creator' && pin.format === 'reel')
    )
  )
    hold('verify linked Page and professional account');
  if (
    !proof.tasks?.some((task) => ['MANAGE', 'CREATE_CONTENT'].includes(task)) ||
    ![
      'pages_show_list',
      'pages_read_engagement',
      'instagram_basic',
      'instagram_content_publish',
    ].every((scope) => proof.scopes.includes(scope)) ||
    typeof proof.businessManaged !== 'boolean' ||
    (proof.businessManaged &&
      !proof.scopes.some((scope) =>
        ['ads_read', 'ads_management'].includes(scope)
      ))
  )
    hold('missing Instagram Page tasks or permissions');
  const quota = proof.quota;
  if (
    !quota ||
    !Number.isSafeInteger(quota.checkedAt) ||
    quota.checkedAt > Date.now() ||
    Date.now() - quota.checkedAt > 60000 ||
    !Number.isSafeInteger(quota.used) ||
    quota.used < 0 ||
    !Number.isSafeInteger(quota.limit) ||
    quota.used >= quota.limit
  )
    hold('Instagram quota unavailable');
  if (proof.disclosureSupported !== true)
    hold('Instagram disclosure unverified');
  return quota;
}

export function instagramVideo(
  context: ProviderContext,
  wire?: typeof import('undici').fetch
): UploadOperations {
  const { pin, video, token, claims, authorize, content } = context;
  const { grant } = video;
  const story = pin.format === 'story';
  const quota = instagramEligibility(context);
  if (
    typeof grant.settings.made_with_ai !== 'boolean' ||
    grant.durationMs < 3000 ||
    grant.durationMs > (story ? 60000 : 900000) ||
    grant.bytes > (story ? 100000000 : 300000000) ||
    (story && (!grant.story?.separate || content))
  )
    hold('ineligible Instagram video');
  const http = new MetaTransport(pin, claims, wire);
  return {
    authorize,
    async start() {
      const result = await http.write(
        token,
        'media',
        {
          upload_type: 'resumable',
          media_type: story ? 'STORIES' : 'REELS',
          is_ai_generated: String(grant.settings.made_with_ai),
          ...(story ? {} : { caption: content }),
        },
        grant.windowEnd,
        quota
      );
      return uploadSession('instagram', result.id as string, result.uri);
    },
    async transfer(session, offset) {
      await http.transfer(
        token,
        session,
        grant.bytes,
        offset,
        video.read(offset),
        grant.windowEnd,
        quota
      );
    },
    async status({ id }) {
      if (!(await claims.permitPoll(grant.draft, 'processing')))
        return { status: 'missing', session: id, offset: 0 };
      const result = await http.read(
        token,
        id,
        '',
        'id,status_code,video_status'
      );
      if (result.id !== id) hold('Instagram container mismatch');
      if (result.status_code === 'ERROR' || result.status_code === 'EXPIRED') {
        return { status: 'failed', session: id };
      }
      const upload = (result.video_status as Record<string, any>)
        ?.uploading_phase;
      if (
        result.status_code === 'FINISHED' &&
        (!upload || upload.status === 'complete')
      ) {
        return { status: 'ready', session: id };
      }
      if (result.status_code !== 'IN_PROGRESS')
        hold('unverified Instagram processing state');
      if (upload?.status === 'complete')
        return { status: 'processing', session: id };
      return {
        status: 'missing',
        session: id,
        offset: upload?.bytes_transferred,
      };
    },
    async publish({ id }) {
      const result = await http.write(
        token,
        'media_publish',
        { creation_id: id },
        grant.windowEnd,
        quota
      );
      if (
        typeof result.id !== 'string' ||
        !/^[1-9][0-9]*$/.test(result.id) ||
        result.id === id
      )
        hold('Instagram publication unconfirmed');
      return result.id;
    },
    async readback({ id }, candidate) {
      if (!(await claims.permitPoll(grant.draft, 'published'))) return null;
      const result = await http.read(token, id, '', 'id,status_code');
      if (
        result.id !== id ||
        result.status_code !== 'PUBLISHED' ||
        !candidate ||
        candidate === id
      )
        return null;
      const list = await http.read(
        token,
        pin.native,
        story ? 'stories' : 'media',
        'id'
      );
      if (
        !Array.isArray(list.data) ||
        list.data.filter((row) => row?.id === candidate).length !== 1
      )
        return null;
      const media = await http.read(
        token,
        candidate,
        '',
        'id,owner,media_product_type,media_type,timestamp,permalink,is_ai_generated'
      );
      if (
        media.id !== candidate ||
        (media.owner as { id: string })?.id !== pin.native ||
        media.media_product_type !== (story ? 'STORY' : 'REELS') ||
        media.media_type !== 'VIDEO' ||
        typeof media.timestamp !== 'string' ||
        !/(Z|[+-]\d\d:?\d\d)$/.test(media.timestamp) ||
        typeof media.permalink !== 'string' ||
        typeof media.is_ai_generated !== 'boolean'
      )
        return null;
      return {
        session: id,
        release: candidate,
        native: pin.native,
        format: pin.format,
        public: true,
        disclosure: media.is_ai_generated,
        publishedAt: new Date(media.timestamp),
        permalink: media.permalink,
      };
    },
    validPermalink(receipt) {
      return story
        ? /^https:\/\/www\.instagram\.com\/stories\/[a-zA-Z0-9_.]+\/([0-9]+)\/?$/.exec(
            receipt.permalink
          )?.[1] === receipt.release
        : /^https:\/\/www\.instagram\.com\/reel\/[a-zA-Z0-9_-]+\/?$/.test(
            receipt.permalink
          );
    },
  };
}
