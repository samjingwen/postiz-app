// AGPL-3.0-only. Local Postiz change, 2026-12-23.
// Only new, explicitly enrolled Page Reels use this workflow. One calendar
// entry, one task queue, no comment, repeat, plug or cross-post operations.
import type { PostActivity } from '@gitroom/orchestrator/activities/post.activity';
import type { Integration, Post } from '@prisma/client';
import type { PendingCheckResponse } from '@gitroom/nestjs-libraries/integrations/social/social.integrations.interface';
import {
  continueAsNew,
  defineSignal,
  proxyActivities,
  setHandler,
  sleep,
} from '@temporalio/workflow';

type Input = {
  postId: string;
  organizationId: string;
  taskQueue: string;
  confirmation?: boolean;
};

const calendar = proxyActivities<PostActivity>({
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 3 },
});
const read = proxyActivities<PostActivity>({
  taskQueue: 'facebook',
  startToCloseTimeout: '2 minutes',
  retry: { maximumAttempts: 1 },
});
const write = proxyActivities<PostActivity>({
  taskQueue: 'facebook',
  startToCloseTimeout: '30 minutes',
  heartbeatTimeout: '3 minutes',
  retry: { maximumAttempts: 1 },
});
const poke = defineSignal('poke');
const intervals = [30, 60, 120, 240, 480, 900];

export async function directPageReelV1(input: Input): Promise<void> {
  const { postId, organizationId } = input;
  if (
    !/^mdv_1_[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/.test(postId) ||
    input.taskQueue !== 'facebook'
  )
    return;
  setHandler(poke, () => {});
  const first = await calendar.getPost(organizationId, postId);
  if (!first || first.state !== 'QUEUE') return;
  const delay = new Date(first.publishDate).getTime() - Date.now();
  if (delay > 0) await sleep(delay);
  const list = await calendar.getPostsList(organizationId, postId);
  const post = list[0];
  if (!post || post.state !== 'QUEUE') return;
  const channel = post.integration as Integration & { directDraft?: string };
  if (
    list.length !== 1 ||
    post.id !== postId ||
    channel.directDraft !== postId ||
    channel.organizationId !== organizationId ||
    channel.providerIdentifier !== 'facebook'
  ) {
    await calendar.changeState(postId, 'ERROR');
    return;
  }

  let confirmation = input.confirmation === true;
  let checks = 0;
  let beforeFinish = 0;
  try {
    if (!confirmation) {
      const [start] = await write.postSocialPending(channel, [post as Post]);
      if (start.status === 'success') {
        await calendar.updatePost(postId, start.postId, start.releaseURL);
        return;
      }
      if (
        start.status !== 'pending' ||
        start.pendingData?.directDraft !== postId
      )
        throw new Error('Unexpected draft state');
      confirmation = start.pendingData.confirmation === true;
    }
    for (;;) {
      if (confirmation) {
        // After finish, a missing receipt can only trigger a read. Compact
        // history under the same workflow ID without replaying the upload.
        if (checks >= 48) break;
        const interval = input.confirmation
          ? 900
          : intervals[Math.min(checks, intervals.length - 1)];
        await sleep(interval * 1000);
        checks++;
      } else if (++beforeFinish > 90) {
        throw new Error('Transfer requires review');
      }
      let result: PendingCheckResponse = await read.checkPostStatus(
        channel,
        confirmation
          ? { directDraft: postId, confirmation: true }
          : { directDraft: postId }
      );
      if (result.status === 'ready') {
        if (confirmation || result.pendingData?.directDraft !== postId)
          throw new Error('Cannot mutate while confirming');
        result = await write.finalizePost(channel, result.pendingData);
      }
      if (result.status === 'completed') {
        await calendar.updatePost(postId, result.postId, result.releaseURL);
        return;
      }
      if (result.pendingData?.directDraft !== postId)
        throw new Error('Unexpected pending reference');
      confirmation ||= result.pendingData.confirmation === true;
      if (!confirmation) await sleep(20000);
    }
  } catch {
    // Never retry an activity which may already have reached the provider.
    await calendar.changeState(postId, 'ERROR');
    return;
  }
  return continueAsNew<typeof directPageReelV1>({
    ...input,
    confirmation: true,
  });
}
