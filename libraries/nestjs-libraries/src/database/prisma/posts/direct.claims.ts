// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Injectable, OnModuleDestroy } from '@nestjs/common';
import {
  Prisma,
  PrismaClient,
  DeliveryOwner,
  Phase,
  Transport,
} from '@postiz/delivery-store';
import { hold } from './direct.approval';
import { randomUUID } from 'node:crypto';

export type Booking = Pick<
  DeliveryOwner,
  | 'draft'
  | 'original'
  | 'asset'
  | 'revision'
  | 'workspace'
  | 'connection'
  | 'platform'
  | 'native'
  | 'format'
  | 'transport'
>;
type Account = Pick<Booking, 'platform' | 'native'>;
type Legacy = Booking & { uncertain: boolean };
const digest = /^[0-9a-f]{64}$/;
const identifier = /^[a-zA-Z0-9_-]{1,128}$/;
const next: Partial<Record<Phase, Phase[]>> = {
  reserved: ['starting', 'cancelled'],
  starting: ['started', 'uncertain'],
  started: ['transferring', 'cancelled'],
  transferring: ['transferring', 'processing', 'ready', 'held'],
  processing: ['ready', 'held', 'cancelled'],
  ready: ['publishing', 'cancelled'],
  publishing: ['confirming', 'confirmed', 'held'],
  confirming: ['confirmed', 'held'],
};

function validate(b: Booking) {
  if (
    ![b.original, b.asset, b.revision].every(
      (v) => typeof v === 'string' && digest.test(v)
    ) ||
    ![b.draft, b.workspace, b.connection, b.platform, b.native, b.format].every(
      (v) => typeof v === 'string' && identifier.test(v)
    ) ||
    !Object.values(Transport).includes(b.transport)
  )
    hold('incomplete booking');
}

// Serialize admission for every connection to the same native destination.
// The database also enforces both unique keys, including across processes.
async function insert(
  tx: Prisma.TransactionClient,
  booking: Booking,
  uncertain = false
) {
  validate(booking);
  const {
    draft,
    original,
    asset,
    revision,
    workspace,
    connection,
    platform,
    native,
    format,
    transport,
  } = booking;
  const mapped = await tx.deliveryAsset.upsert({
    where: { asset },
    create: { asset, original },
    update: {},
  });
  if (mapped.original !== original) hold('conflicting original for this cut');
  return tx.deliveryOwner.create({
    data: {
      draft,
      original,
      asset,
      revision,
      workspace,
      connection,
      platform,
      native,
      format,
      transport,
      phase: uncertain ? 'uncertain' : 'reserved',
    },
  });
}

@Injectable()
export class DirectClaims implements OnModuleDestroy {
  private client?: PrismaClient;

  private store() {
    if (process.env.POSTIZ_DIRECT_LEDGER !== 'v1')
      hold('ownership checks disabled');
    if (!this.client) {
      const url = new URL(process.env.DATABASE_URL);
      if (
        !['postgres:', 'postgresql:'].includes(url.protocol) ||
        url.searchParams.get('schema') === 'postiz_delivery'
      )
        hold('invalid storage configuration');
      url.searchParams.set('schema', 'postiz_delivery');
      url.searchParams.set('connection_limit', '2');
      this.client = new PrismaClient({
        datasourceUrl: url.toString(),
        log: [],
      });
    }
    return this.client;
  }

  async onModuleDestroy() {
    await this.client?.$disconnect();
  }

  async permitPoll(draft: string, action: 'processing' | 'published') {
    const now = new Date(Date.now());
    const key = { draft, action };
    const poll = await this.store().deliveryPoll.upsert({
      where: { draft_action: key },
      create: { ...key, count: 0, first: now, latest: new Date(0) },
      update: {},
    });
    if (poll.count >= 5 || now.getTime() - poll.first.getTime() >= 300000)
      return false;
    const changed = await this.store().deliveryPoll.updateMany({
      where: {
        ...key,
        count: poll.count,
        latest: { lte: new Date(now.getTime() - 60000) },
      },
      data: { latest: now, count: { increment: 1 } },
    });
    return changed.count === 1;
  }

  async cooldown({ platform, native }: Account, seconds: number) {
    const until = new Date(Date.now() + seconds * 1000);
    await this.store().deliveryAccount.updateMany({
      where: {
        platform,
        native,
        OR: [{ blockedUntil: null }, { blockedUntil: { lt: until } }],
      },
      data: { blockedUntil: until },
    });
  }

  async cooling({ platform, native }: Account) {
    const account = await this.store().deliveryAccount.findUnique({
      where: { platform_native: { platform, native } },
    });
    if (!account?.audited) hold('account unavailable or rate limited');
    return (
      !!account.blockedUntil && account.blockedUntil.getTime() > Date.now()
    );
  }

  async available(account: Account) {
    if (await this.cooling(account)) {
      hold('account unavailable or rate limited');
    }
  }

  async checkStory(
    account: Account,
    draft: string,
    asset: string,
    reel?: { draft: string; release: string }
  ) {
    const { platform, native } = account;
    if (
      platform === 'facebook' &&
      (await this.store().deliveryOwner.findFirst({
        where: { platform, asset, draft: { not: draft } },
        select: { draft: true },
      }))
    )
      hold('previously booked footage cannot be used for a Page Story');
    if (
      reel &&
      !(await this.store().deliveryOwner.findFirst({
        where: {
          platform,
          native,
          draft: reel.draft,
          format: 'reel',
          phase: 'confirmed',
          release: reel.release,
        },
        select: { draft: true },
      }))
    )
      hold('verified companion Reel required');
  }

  async withSlot<T>(account: Account, fn: () => Promise<T>) {
    await this.available(account);
    const holder = randomUUID();
    const { platform, native } = account;
    for (let slot = 0; slot < 2; slot++) {
      const now = new Date();
      try {
        await this.store().$transaction(async (tx) => {
          await tx.deliveryLease.deleteMany({
            where: { expires: { lte: now } },
          });
          await tx.deliveryLease.create({
            data: {
              slot,
              platform,
              native,
              holder,
              expires: new Date(now.getTime() + 120000),
            },
          });
        });
      } catch {
        continue;
      }
      try {
        return await fn();
      } finally {
        await this.store().deliveryLease.deleteMany({ where: { holder } });
      }
    }
    hold('no available transfer slot');
  }

  // Commit the intent and its monotonic version before releasing the writer.
  // A stale activity cannot act on an earlier read of the row.
  async advance(
    row: DeliveryOwner,
    phase: Phase,
    patch: Partial<
      Pick<
        DeliveryOwner,
        | 'session'
        | 'versioned'
        | 'candidate'
        | 'offset'
        | 'release'
        | 'permalink'
        | 'publishedAt'
      >
    > = {}
  ) {
    if (
      !next[row.phase]?.includes(phase) ||
      (row.phase === 'transferring' &&
        phase === 'transferring' &&
        (!Number.isSafeInteger(patch.offset) || patch.offset <= row.offset))
    ) {
      hold('invalid delivery transition');
    }
    try {
      return await this.store().$transaction(async (tx) => {
        const updated = await tx.deliveryOwner.update({
          where: {
            draft: row.draft,
            transport: 'direct',
            revision: row.revision,
            version: row.version,
            phase: row.phase,
          },
          data: { ...patch, phase, version: { increment: 1 } },
        });
        const { draft, version, session, candidate, offset } = updated;
        await tx.deliveryEvent.create({
          data: { draft, version, phase, session, candidate, offset },
        });
        return updated;
      });
    } catch {
      hold('delivery changed or could not be recorded; reconcile');
    }
  }

  async history(booking: Booking) {
    const { draft } = await this.owner(booking);
    return this.store().deliveryEvent.findMany({
      where: { draft },
      orderBy: { version: 'asc' },
    });
  }

  // Existing hosted jobs keep their transport. New unclassified media on
  // an enrolled destination must first have a reviewed ownership mapping.
  async hosted(
    account: Account,
    workspace: string,
    connection: string,
    draft?: string
  ) {
    if (process.env.POSTIZ_DIRECT_LEDGER !== 'v1') return;
    const { platform, native } = account;
    try {
      const enrolled = await this.store().deliveryAccount.findUnique({
        where: { platform_native: { platform, native } },
      });
      if (!enrolled) return;
      if (enrolled.audited && draft) {
        const historic = await this.store().deliveryOwner.findFirst({
          where: {
            draft,
            platform,
            native,
            workspace,
            connection,
            transport: 'hosted',
            phase: 'reserved',
          },
          select: { format: true, revision: true, original: true, asset: true },
        });
        if (historic) return historic;
      }
    } catch {
      hold('cannot verify delivery history');
    }
    hold('reconcile the hosted booking for this account');
  }

  // Bootstrap only while submissions are frozen. The caller must supply a
  // complete, independently reconciled list including archived hosted jobs.
  async enroll(account: Account, expectedDrafts: string[], history: Legacy[]) {
    const expected = new Set(expectedDrafts);
    if (
      expected.size !== expectedDrafts.length ||
      history.length !== expected.size ||
      history.some(
        (row) =>
          !expected.delete(row.draft) ||
          row.platform !== account.platform ||
          row.native !== account.native ||
          row.transport !== 'hosted' ||
          typeof row.uncertain !== 'boolean'
      )
    )
      hold('unreconciled hosted bookings');
    try {
      await this.store().$transaction(async (tx) => {
        await tx.deliveryAccount.create({
          data: { platform: account.platform, native: account.native },
        });
        for (const booking of history)
          await insert(tx, booking, booking.uncertain);
        await tx.deliveryAccount.update({
          where: {
            platform_native: {
              platform: account.platform,
              native: account.native,
            },
          },
          data: { audited: true },
        });
      });
    } catch {
      hold('account enrollment failed; reconcile existing bookings');
    }
  }

  async claim(booking: Booking) {
    validate(booking);
    const { platform, native } = booking;
    try {
      return await this.store().$transaction(async (tx) => {
        const lock = await tx.deliveryAccount.updateMany({
          where: { platform, native, audited: true },
          data: { version: { increment: 1 } },
        });
        if (lock.count !== 1) hold('account has not been reconciled');
        const existing = await tx.deliveryOwner.findFirst({
          where: {
            OR: [
              { draft: booking.draft },
              {
                original: booking.original,
                platform,
                native,
                format: booking.format,
              },
            ],
          },
        });
        if (existing)
          return {
            created: false,
            owner: existing.draft,
            phase: existing.phase,
          };
        const result = await insert(tx, booking);
        return { created: true, owner: result.draft, phase: result.phase };
      });
    } catch {
      hold('cannot reserve delivery; reconcile ownership');
    }
  }

  async owner(booking: Booking) {
    validate(booking);
    try {
      const {
        draft,
        original,
        asset,
        revision,
        workspace,
        connection,
        platform,
        native,
        format,
        transport,
      } = booking;
      const row = await this.store().deliveryOwner.findFirst({
        where: {
          draft,
          original,
          asset,
          revision,
          workspace,
          connection,
          platform,
          native,
          format,
          transport,
        },
      });
      if (!row) hold('unknown placement');
      return row;
    } catch {
      hold('missing or changed delivery ownership');
    }
  }
}
