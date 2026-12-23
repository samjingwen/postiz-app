// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Injectable } from '@nestjs/common';
import { CreationMethod, Integration } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';
import type { DeliveryOwner } from '@postiz/delivery-store';
import { draftId, hold } from './direct.approval';

const identity = {
  id: true,
  organizationId: true,
  providerIdentifier: true,
  internalId: true,
  disabled: true,
  deletedAt: true,
  refreshNeeded: true,
  inBetweenSteps: true,
} as const;
export type Channel = Pick<Integration, keyof typeof identity>;

@Injectable()
export class DirectRepository {
  constructor(private readonly db: PrismaService) {}

  channel(organizationId: string, id: string) {
    return this.db.integration.findFirst({
      where: { id, organizationId },
      select: identity,
    });
  }

  create(
    data: {
      organizationId: string;
      integrationId: string;
      publishDate: Date;
      content: string;
      settings: string;
      image: string;
      creationMethod: CreationMethod;
    },
    media: { id: string; path: string }
  ) {
    return this.db.$transaction(async (tx) => {
      const owned = await tx.media.findFirst({
        where: {
          id: media.id,
          organizationId: data.organizationId,
          deletedAt: null,
          status: 'ready',
          path: media.path,
        },
        select: { id: true },
      });
      if (!owned) return null;
      const id = `mdv_1_${randomUUID()}`;
      return tx.post.create({
        data: { ...data, id, group: id, batchId: randomUUID(), state: 'DRAFT' },
        select: { id: true, integrationId: true },
      });
    });
  }

  reference(organizationId: string, id: string) {
    return this.db.post.findFirst({
      where: { organizationId, id, deletedAt: null },
      select: {
        id: true,
        organizationId: true,
        state: true,
        publishDate: true,
        integrationId: true,
        integration: {
          select: { id: true, organizationId: true, providerIdentifier: true },
        },
      },
    });
  }

  current(organizationId: string, id: string) {
    return this.db.post.findFirst({
      where: {
        id,
        organizationId,
        deletedAt: null,
        parentPostId: null,
        intervalInDays: null,
        automationId: null,
        childrenPost: { none: { deletedAt: null } },
        releaseId: null,
        releaseURL: null,
        publishedAt: null,
        submittedForOrderId: null,
        submittedForOrganizationId: null,
      },
      include: { integration: { select: identity } },
    });
  }

  media(organizationId: string, id: string) {
    return this.db.media.findFirst({
      where: { id, organizationId, deletedAt: null, status: 'ready' },
      select: {
        id: true,
        organizationId: true,
        path: true,
        name: true,
        fileSize: true,
        deletedAt: true,
        status: true,
      },
    });
  }

  companion(
    organizationId: string,
    integrationId: string,
    reel: { draft: string; release: string; scheduled: number }
  ) {
    return this.db.post.findFirst({
      where: {
        id: reel.draft,
        organizationId,
        integrationId,
        state: 'PUBLISHED',
        deletedAt: null,
        releaseId: reel.release,
        publishDate: new Date(reel.scheduled),
        publishedAt: { lte: new Date(Date.now()) },
        releaseURL: { not: null },
        parentPostId: null,
      },
      select: { settings: true },
    });
  }

  hostedParent(
    organizationId: string,
    integrationId: string,
    id: string,
    at: number
  ) {
    return this.db.post.findFirst({
      where: {
        id,
        organizationId,
        integrationId,
        state: 'PUBLISHED',
        publishDate: new Date(at),
        publishedAt: { gte: new Date(at), lte: new Date(Date.now()) },
        deletedAt: null,
        parentPostId: null,
        error: null,
        intervalInDays: null,
        automationId: null,
      },
      select: {
        releaseId: true,
        releaseURL: true,
        settings: true,
        image: true,
      },
    });
  }

  cancel(organizationId: string, id: string) {
    return this.db.post.updateMany({
      where: { id, organizationId, state: 'QUEUE', deletedAt: null },
      data: { state: 'DRAFT' },
    });
  }

  async queue(
    post: {
      id: string;
      organizationId: string;
      updatedAt: Date;
      settings: string;
      publishDate: Date;
    },
    revision: string
  ) {
    const settings = JSON.parse(post.settings);
    const result = await this.db.post.updateMany({
      where: {
        id: post.id,
        organizationId: post.organizationId,
        updatedAt: post.updatedAt,
        state: 'DRAFT',
        settings: post.settings,
        deletedAt: null,
        publishDate: { gt: new Date() },
      },
      data: {
        state: 'QUEUE',
        settings: JSON.stringify({ ...settings, direct_revision: revision }),
      },
    });
    if (result.count !== 1) hold('draft changed before scheduling');
  }

  async acknowledge(id: string, releaseId: string, releaseURL: string) {
    const saved = await this.db.post.findFirst({
      where: {
        id,
        group: id,
        state: 'PUBLISHED',
        releaseId,
        releaseURL,
        publishedAt: { not: null },
        deletedAt: null,
      },
      select: { id: true },
    });
    if (!saved || !releaseId || !releaseURL)
      hold('no matching verified receipt');
    return saved;
  }

  async workflowError(id: string) {
    return this.db.post.updateMany({
      where: {
        id,
        group: id,
        state: 'QUEUE',
        releaseId: null,
        publishedAt: null,
        deletedAt: null,
      },
      data: {
        state: 'ERROR',
        error:
          'Direct upload held. Reconcile the original placement before further action.',
      },
    });
  }

  // Write only a safe note or a verified release to the original calendar
  // entry. A stale activity must not mark an edited or cancelled post.
  async reflect(result: DeliveryOwner) {
    if (result.transport !== 'direct' || !draftId.test(result.draft)) {
      hold('expected a direct calendar entry');
    }
    const post = await this.db.post.findFirst({
      where: {
        id: result.draft,
        organizationId: result.workspace,
        integrationId: result.connection,
        group: result.draft,
        deletedAt: null,
        parentPostId: null,
        integration: {
          internalId: result.native,
          providerIdentifier: result.platform,
          organizationId: result.workspace,
        },
      },
      select: {
        state: true,
        settings: true,
        updatedAt: true,
        releaseId: true,
        releaseURL: true,
        publishedAt: true,
        note: true,
      },
    });
    if (!post) hold('calendar entry unavailable');
    let settings: Record<string, unknown>;
    try {
      settings = JSON.parse(post.settings || '{}');
    } catch {
      hold('invalid calendar entry');
    }
    if (
      settings?.direct_upload !== 'v1' ||
      settings.direct_revision !== result.revision ||
      settings.__type !== result.platform ||
      settings.post_type !== (result.format === 'reel' ? 'post' : 'story')
    ) {
      hold('calendar revision changed');
    }
    if (
      post.state === 'PUBLISHED' &&
      result.phase === 'confirmed' &&
      result.release &&
      post.releaseId === result.release &&
      post.releaseURL === result.permalink &&
      post.publishedAt?.getTime() === result.publishedAt?.getTime()
    )
      return;
    if (
      post.releaseId ||
      post.releaseURL ||
      post.publishedAt ||
      !['QUEUE', 'ERROR'].includes(post.state)
    )
      hold('calendar entry is no longer eligible');
    const confirmed = result.phase === 'confirmed';
    if (
      confirmed &&
      (!result.release || !result.permalink || !result.publishedAt)
    )
      hold('missing release evidence');
    const note = ['publishing', 'confirming'].includes(result.phase)
      ? 'Publication unconfirmed. Check this entry with read-only reconciliation. Do not repost.'
      : ['starting', 'transferring', 'uncertain', 'held'].includes(result.phase)
      ? 'Direct upload unconfirmed. Keep this entry and reconcile the existing attempt.'
      : 'Direct upload pending. Processing this placement.';
    if (!confirmed && post.note === note) return;
    const write = await this.db.post.updateMany({
      where: {
        id: result.draft,
        organizationId: result.workspace,
        state: post.state,
        settings: post.settings,
        updatedAt: post.updatedAt,
        deletedAt: null,
        releaseId: null,
        releaseURL: null,
      },
      data: confirmed
        ? {
            state: 'PUBLISHED',
            releaseId: result.release,
            releaseURL: result.permalink,
            publishedAt: result.publishedAt,
            note: null,
            error: null,
          }
        : { note },
    });
    if (write.count !== 1) hold('calendar changed during reconciliation');
  }
}
