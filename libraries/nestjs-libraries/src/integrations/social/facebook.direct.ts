// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import type { ProviderContext } from '../direct.access';
import { MetaTransport, uploadSession } from './meta.direct.transport';
import { publishedTime, reelPermalink } from './meta.direct.inspect';
import { hold } from '../../database/prisma/posts/direct.approval';

// For resumed Reels, the video object's publish_time can be the time
// upload initialization created the video, even before the finish request.
// Date the actual Page post, matching both its permalink and attachment.
function pagePostTime(data: unknown, page: string, video: string) {
  if (!Array.isArray(data)) return null;
  const matches = data.filter((post) => {
    const files = post?.attachments?.data;
    return (
      reelPermalink(post?.permalink_url, video) ||
      (Array.isArray(files) && files.some((f) => f?.target?.id === video))
    );
  });
  if (matches.length !== 1) return null;
  const [post] = matches;
  const files = post?.attachments?.data;
  if (
    post?.is_published !== true ||
    typeof post.id !== 'string' ||
    !/^[1-9]\d*_[1-9]\d*$/.test(post.id) ||
    post.id.split('_')[0] !== page ||
    !reelPermalink(post.permalink_url, video) ||
    !Array.isArray(files) ||
    files.length !== 1 ||
    files[0]?.target?.id !== video ||
    post.attachments?.paging?.next
  )
    return null;
  return publishedTime(post.created_time);
}
import type { UploadOperations } from '../../database/prisma/posts/direct.attempt';

export function pageVideo(
  context: ProviderContext,
  wire?: typeof import('undici').fetch
): UploadOperations {
  const { pin, proof, video, content, token, authorize } = context;
  const { grant } = video;
  if (
    pin.platform !== 'facebook' ||
    pin.account !== 'page' ||
    !['reel', 'story'].includes(pin.format) ||
    proof.native !== pin.native ||
    proof.account !== 'page' ||
    proof.grantType !== 'page' ||
    !['facebook', 'business'].includes(proof.login) ||
    !proof.tasks?.includes('CREATE_CONTENT')
  )
    hold('Page or content creation access unverified');
  const story = pin.format === 'story';
  if (!story && proof.reelReadbackVerified !== true)
    hold('Page Reel publication evidence unavailable');
  const disclose = grant.settings.made_with_ai;
  const exempt =
    !story && disclose === false && grant.disclosureNotRequired === true;
  if (
    typeof disclose !== 'boolean' ||
    (!exempt && proof.disclosureSupported !== true) ||
    (!story && !disclose && !exempt)
  )
    hold('native disclosure unavailable');
  if (grant.durationMs < 3000 || grant.durationMs > (story ? 60000 : 90000))
    hold('unsupported Page video duration');
  if (
    story &&
    (!grant.story?.separate ||
      !grant.story.unused ||
      proof.unusedFootage !== true ||
      (proof.businessManaged && !proof.scopes.includes('business_management')))
  )
    hold('Page Story footage or access unverified');
  const http = new MetaTransport(pin, context.claims, wire);
  const edge = story ? 'video_stories' : 'video_reels';
  const capacity = proof.quota;
  if (!capacity || capacity.used >= Math.min(30, capacity.limit))
    hold('Page quota unavailable');
  return {
    authorize,
    async start() {
      const result = await http.write(
        token,
        edge,
        { upload_phase: 'start' },
        grant.windowEnd,
        capacity
      );
      return uploadSession(
        'facebook',
        result.video_id as string,
        result.upload_url
      );
    },
    async transfer(session, offset) {
      await http.transfer(
        token,
        session,
        grant.bytes,
        offset,
        video.read(offset),
        grant.windowEnd,
        capacity
      );
    },
    async status(session) {
      const response = await http.read(token, session.id, '', 'id,status');
      const s = response.status as Record<string, any>;
      const upload = s?.uploading_phase;
      if (
        response.id !== session.id ||
        !upload ||
        s.publishing_phase?.status !== 'not_started' ||
        [upload, s.processing_phase, s.publishing_phase].some(
          (p) => p?.error || p?.errors?.length || p?.status === 'error'
        )
      )
        hold('invalid Page video status');
      // The Page status endpoint and its reference use different spellings.
      // Ambiguous offsets can authorize neither a resume nor a finish.
      const received = upload.bytes_transferred ?? upload.bytes_transfered;
      if (
        [upload.bytes_transferred, upload.bytes_transfered].some(
          (n) => n !== undefined && (!Number.isSafeInteger(n) || n !== received)
        ) ||
        (upload.source_file_size !== undefined &&
          upload.source_file_size !== grant.bytes) ||
        s.publishing_phase.publish_status ||
        s.publishing_phase.publish_time
      )
        hold('conflicting Page video status');
      if (upload.status === 'in_progress') {
        return {
          status: 'missing',
          session: session.id,
          offset: received,
        };
      }
      if (
        !['complete', 'completed'].includes(upload.status) ||
        (received !== undefined && received !== grant.bytes)
      )
        hold('Page transfer unconfirmed');
      // For local Page Reels, finish closes the upload session. Processing
      // may not start before that request. This is not publication evidence.
      if (
        !story &&
        s.video_status === 'upload_complete' &&
        s.processing_phase?.status === 'not_started' &&
        received === grant.bytes
      )
        return { status: 'ready', session: session.id };
      if (
        ['complete', 'completed'].includes(s.processing_phase?.status) &&
        ['ready', 'upload_complete'].includes(s.video_status)
      )
        return { status: 'ready', session: session.id };
      return { status: 'processing', session: session.id };
    },
    async publish(session) {
      const result = await http.write(
        token,
        edge,
        {
          upload_phase: 'finish',
          video_id: session.id,
          ...(!story ? { video_state: 'PUBLISHED', description: content } : {}),
          ...(exempt ? {} : { is_ai_generated: String(disclose) }),
        },
        grant.windowEnd,
        capacity
      );
      if (story) {
        if (
          typeof result.post_id !== 'string' ||
          !/^\d+$/.test(result.post_id) ||
          result.success === false
        )
          hold('Page Story publication unconfirmed');
        return result.post_id;
      }
      if (result.success !== true) hold('Page publication unconfirmed');
      return null;
    },
    async readback(session, candidate) {
      const video = await http.read(
        token,
        session.id,
        '',
        exempt
          ? 'id,from,status,permalink_url'
          : 'id,from,status,permalink_url,is_ai_generated'
      );
      const status = video.status as Record<string, any>;
      const phase = status?.publishing_phase;
      const creator = video.from as { id: string };
      if (
        !story &&
        video.id === session.id &&
        creator?.id === pin.native &&
        phase?.publish_status === 'error' &&
        phase.status === 'error'
      )
        return {
          failed: true as const,
          session: session.id,
          native: pin.native,
          format: 'reel' as const,
        };
      if (
        video.id !== session.id ||
        creator?.id !== pin.native ||
        status?.video_status !== 'ready' ||
        phase?.publish_status !== 'published' ||
        !['complete', 'completed'].includes(phase.status) ||
        phase.error ||
        phase.errors?.length ||
        (!exempt && typeof video.is_ai_generated !== 'boolean')
      )
        return null;
      if (story) {
        const publishedAt = publishedTime(phase.publish_time);
        if (!publishedAt) return null;
        const stories = await http.read(
          token,
          pin.native,
          'stories',
          'post_id,media_id,status,url'
        );
        if (!Array.isArray(stories.data)) return null;
        const matches = stories.data.filter(
          (item) => item?.media_id === session.id
        );
        const [match] = matches;
        if (
          matches.length !== 1 ||
          match.status !== 'PUBLISHED' ||
          typeof match.post_id !== 'string' ||
          (candidate && match.post_id !== candidate) ||
          typeof match.url !== 'string'
        )
          return null;
        return {
          session: session.id,
          release: match.post_id,
          native: creator.id,
          format: 'story',
          public: true,
          disclosure: video.is_ai_generated as boolean,
          publishedAt,
          permalink: match.url,
        };
      }
      const permalink = reelPermalink(video.permalink_url, session.id);
      if (!permalink) return null;
      // The publishing guide and edge reference disagree on Page Reel listing
      // support. No membership evidence means no credit, including on replay.
      const list = await http.read(token, pin.native, edge, 'id');
      if (
        !Array.isArray(list.data) ||
        !list.data.some((item) => item?.id === session.id)
      )
        return null;
      const posts = await http.publishedReels(token, grant.publishAt);
      const publishedAt = pagePostTime(posts.data, pin.native, session.id);
      if (
        !publishedAt ||
        publishedAt.getTime() < grant.publishAt ||
        publishedAt.getTime() >= grant.windowEnd ||
        publishedAt.getTime() > Date.now()
      )
        return null;
      return {
        session: session.id,
        release: session.id,
        native: creator.id,
        format: 'reel',
        public: true,
        disclosure: exempt ? null : (video.is_ai_generated as boolean),
        publishedAt,
        permalink,
      };
    },
    validPermalink(receipt) {
      if (story)
        return (
          /^https:\/\/www\.facebook\.com\/stories\/([0-9]+)\/?$/.exec(
            receipt.permalink
          )?.[1] === receipt.release
        );
      return (
        /^https:\/\/www\.facebook\.com\/reel\/([0-9]+)\/?$/.exec(
          receipt.permalink
        )?.[1] === receipt.release
      );
    },
  };
}
