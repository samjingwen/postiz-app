// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Injectable } from '@nestjs/common';
import { DeliveryOwner } from '@postiz/delivery-store';
import { Booking, DirectClaims } from './direct.claims';
import { hold } from './direct.approval';
import { DirectRepository } from './direct.repository';

type Session = { id: string; versioned: boolean };
type Progress =
  | { status: 'missing'; session: string; offset: number }
  | { status: 'processing' | 'ready' | 'failed'; session: string };
type Receipt = {
  session: string;
  release: string;
  native: string;
  format: string;
  publishedAt: Date;
  permalink: string;
  public: boolean;
  disclosure: boolean | null;
};
type FailedPublication = {
  failed: true;
  session: string;
  native: string;
  format: 'reel';
};
export type Limit = {
  bytes: number;
  from: number;
  until: number;
  disclosure: boolean;
  disclosureNotRequired?: boolean;
};

// Each call is a single provider operation. No HTTP mutations are retried by
// the transport. The provider must verify the native evidence before returning.
export interface UploadOperations {
  authorize(): Promise<void>;
  start(): Promise<Session>;
  transfer(session: Session, offset: number): Promise<void>;
  status(session: Session): Promise<Progress>;
  publish(session: Session): Promise<string | null>;
  readback(
    session: Session,
    candidate: string | null
  ): Promise<Receipt | FailedPublication | null>;
  validPermalink(receipt: Receipt): boolean;
}
const numeric = (s: unknown): s is string =>
  typeof s === 'string' && /^[1-9][0-9]{0,39}$/.test(s);
// Longer than the transport deadline. A progress read from a concurrent
// workflow cannot authorize another writer while the first one is in flight.
const transferLeaseMs = 120_000;

@Injectable()
export class DirectAttempt {
  constructor(
    private readonly claims: DirectClaims,
    private readonly calendar: DirectRepository
  ) {}

  async calendarStep(
    booking: Booking,
    limits: Limit,
    ops: UploadOperations,
    readsOnly = false
  ) {
    try {
      await this.step(booking, limits, ops, readsOnly);
    } catch {
      // The failed call may have committed. Only a durable phase can tell
      // the next activity which operation, if any, is still permitted.
      const current = await this.claims.owner(booking);
      if (current.phase !== 'reserved') await this.calendar.reflect(current);
      hold('delivery interrupted; reconcile the existing calendar entry');
    }
    const current = await this.claims.owner(booking);
    await this.calendar.reflect(current);
    return current.phase === 'confirmed'
      ? {
          status: 'completed' as const,
          postId: current.release,
          releaseURL: current.permalink,
        }
      : {
          status: 'pending' as const,
          pendingData: { directDraft: booking.draft },
        };
  }

  private async check(limits: Limit, ops: UploadOperations) {
    if (
      !Number.isSafeInteger(limits.bytes) ||
      limits.bytes < 1 ||
      limits.bytes > 300_000_000 ||
      !Number.isSafeInteger(limits.from) ||
      !Number.isSafeInteger(limits.until) ||
      Date.now() < limits.from ||
      Date.now() >= limits.until
    )
      hold('outside the delivery budget');
    await ops.authorize();
    if (Date.now() >= limits.until)
      hold('delivery expired during authorization');
  }

  private async send(
    row: DeliveryOwner,
    session: Session,
    offset: number,
    limits: Limit,
    ops: UploadOperations
  ) {
    await this.check(limits, ops);
    const intent = await this.claims.advance(row, 'transferring', { offset });
    await this.check(limits, ops);
    await ops.transfer(session, offset);
    return this.claims.advance(intent, 'processing', { offset: limits.bytes });
  }

  // A call crosses at most one mutation boundary, even on overdue recovery.
  // Missing acknowledgements leave the durable intent for the next read.
  async step(
    booking: Booking,
    limits: Limit,
    ops: UploadOperations,
    readsOnly = false
  ) {
    const row = await this.claims.owner(booking);
    if (row.transport !== 'direct')
      hold('hosted placement belongs to its existing workflow');
    try {
      if (row.phase === 'reserved') {
        if (readsOnly) return row;
        await this.check(limits, ops);
        const intent = await this.claims.advance(row, 'starting');
        await this.check(limits, ops);
        const session = await ops.start();
        if (!numeric(session?.id) || typeof session.versioned !== 'boolean') {
          return this.claims.advance(intent, 'uncertain');
        }
        return this.claims.advance(intent, 'started', {
          session: session.id,
          versioned: session.versioned,
        });
      }
      // A lost start has no recoverable provider ID. Never start it again.
      if (!row.session || !numeric(row.session)) return row;
      const session = { id: row.session, versioned: row.versioned };
      if (row.phase === 'started' && !readsOnly)
        return await this.send(row, session, 0, limits, ops);
      if (row.phase === 'transferring' || row.phase === 'processing') {
        const progress = await ops.status(session);
        if (progress.session !== row.session) return row;
        if (progress.status === 'failed')
          return this.claims.advance(row, 'held');
        if (progress.status === 'missing') {
          if (
            readsOnly ||
            row.phase !== 'transferring' ||
            Date.now() < row.updatedAt.getTime() + transferLeaseMs ||
            !Number.isSafeInteger(progress.offset) ||
            progress.offset <= row.offset ||
            progress.offset >= limits.bytes
          )
            return row;
          return await this.send(row, session, progress.offset, limits, ops);
        }
        if (progress.status === 'ready')
          return this.claims.advance(row, 'ready', { offset: limits.bytes });
        if (progress.status === 'processing' && row.phase === 'transferring') {
          return this.claims.advance(row, 'processing', {
            offset: limits.bytes,
          });
        }
        return row;
      }
      if (row.phase === 'ready' && !readsOnly) {
        await this.check(limits, ops);
        const intent = await this.claims.advance(row, 'publishing');
        await this.check(limits, ops);
        const candidate = await ops.publish(session);
        if (candidate !== null && !numeric(candidate)) return intent;
        return this.claims.advance(intent, 'confirming', { candidate });
      }
      if (row.phase === 'publishing' || row.phase === 'confirming') {
        const proof = await ops.readback(session, row.candidate);
        if (!proof) return row;
        if ('failed' in proof) {
          if (
            proof.failed === true &&
            booking.platform === 'facebook' &&
            proof.format === booking.format &&
            proof.native === row.native &&
            proof.session === row.session
          )
            return this.claims.advance(row, 'held');
          return row;
        }
        if (
          !numeric(proof.release) ||
          proof.session !== row.session ||
          (row.candidate && proof.release !== row.candidate) ||
          proof.native !== row.native ||
          proof.format !== row.format ||
          proof.public !== true ||
          (proof.disclosure !== limits.disclosure &&
            !(
              booking.platform === 'facebook' &&
              booking.format === 'reel' &&
              limits.disclosureNotRequired === true &&
              limits.disclosure === false &&
              proof.disclosure === null
            )) ||
          !Number.isFinite(proof.publishedAt?.getTime()) ||
          proof.publishedAt.getTime() < limits.from ||
          proof.publishedAt.getTime() >= limits.until ||
          proof.publishedAt.getTime() > Date.now() ||
          !ops.validPermalink(proof)
        )
          return row;
        return this.claims.advance(row, 'confirmed', {
          release: proof.release,
          publishedAt: proof.publishedAt,
          permalink: proof.permalink,
        });
      }
      return row;
    } catch {
      // Neither provider error bodies nor headers may enter activity failures.
      hold('delivery interrupted; reconcile the existing attempt');
    }
  }
}
