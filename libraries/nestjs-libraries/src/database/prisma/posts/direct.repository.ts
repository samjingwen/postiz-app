// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Injectable } from '@nestjs/common';
import { CreationMethod, Integration } from '@prisma/client';
import { randomUUID } from 'node:crypto';
import { PrismaService } from '../prisma.service';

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

  cancel(organizationId: string, id: string) {
    return this.db.post.updateMany({
      where: { id, organizationId, state: 'QUEUE', deletedAt: null },
      data: { state: 'DRAFT' },
    });
  }
}
