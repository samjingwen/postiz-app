// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Injectable } from '@nestjs/common';
import type { Integration } from '@prisma/client';
import { IntegrationRepository } from '../database/prisma/integrations/integration.repository';
import type { Pin } from '../database/prisma/posts/direct';
import { hold } from '../database/prisma/posts/direct.approval';
import { IntegrationManager } from './integration.manager';
import { RefreshIntegrationService } from './refresh.integration.service';
import type { Verified } from '../database/prisma/posts/direct.snapshot';
import type { DirectClaims } from '../database/prisma/posts/direct.claims';
import type { UploadOperations } from '../database/prisma/posts/direct.attempt';
import type { Login } from './social/meta.direct.inspect';
import { MetaReadLimit, pageCredential } from './social/meta.direct.inspect';

// Providers own the account-specific readback and must explicitly support renewal.
// No authorization data is returned to a workflow, API caller or post record.
export interface AccessCheck {
  renewal: 'postiz' | 'reconnect';
  inspect(
    token: string,
    destination: Pin,
    login: Login
  ): Promise<{
    native: string;
    account: Pin['account'];
    active: boolean;
    canCreate: boolean;
    scopes: string[];
    expiresAt: number;
    consentUntil: number;
    tasks?: string[];
    disclosureSupported?: boolean;
    reelReadbackVerified?: boolean;
    quota?: { used: number; limit: number; checkedAt: number };
    login?: 'facebook' | 'business' | 'standalone';
    grantType?: 'page' | 'user' | 'system';
    linkedPage?: string;
    selectedPage?: string;
    linkedAccount?: string;
    compatibleGrant?: boolean;
    publishingAuthorized?: boolean;
    businessManaged?: boolean;
    unusedFootage?: boolean;
  }>;
}

export type UploadContext = {
  pin: Pin;
  video: Verified;
  content: string;
  claims: DirectClaims;
  authorize: () => Promise<void>;
};
export type ProviderContext = UploadContext & {
  token: string;
  proof: Awaited<ReturnType<AccessCheck['inspect']>>;
};

const permissions = {
  facebook: ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts'],
  instagram: [
    'pages_show_list',
    'pages_read_engagement',
    'instagram_basic',
    'instagram_content_publish',
  ],
};
const reconnect = 'reconnect this channel in Postiz';

@Injectable()
export class DirectAccess {
  constructor(
    private readonly connections: IntegrationRepository,
    private readonly providers: IntegrationManager,
    private readonly refresh: RefreshIntegrationService
  ) {}

  private async load(pin: Pin) {
    let row: Integration;
    try {
      row = await this.connections.directConnection(
        pin.workspace,
        pin.connection
      );
    } catch {
      hold('encrypted connection unavailable');
    }
    if (!row || !row.token) hold(reconnect);
    if (
      row.organizationId !== pin.workspace ||
      row.id !== pin.connection ||
      row.internalId !== pin.native ||
      row.providerIdentifier !== pin.platform ||
      row.type !== 'social' ||
      row.disabled ||
      row.deletedAt ||
      row.inBetweenSteps ||
      row.refreshNeeded
    ) {
      hold('connected identity changed');
    }
    let scopes: unknown;
    try {
      scopes = JSON.parse(row.scopes || 'null');
    } catch {
      hold(reconnect);
    }
    if (
      !Array.isArray(scopes) ||
      !permissions[pin.platform].every((scope) => scopes.includes(scope))
    ) {
      hold('missing publishing permissions; reconnect this channel in Postiz');
    }
    return row;
  }

  private async validated(pin: Pin) {
    const provider = this.providers.getSocialIntegration(pin.platform);
    const check = provider?.directAccess;
    if (!check) hold('provider not qualified');
    let row = await this.load(pin);
    if (row.tokenExpiration && row.tokenExpiration.getTime() <= Date.now()) {
      if (check.renewal !== 'postiz' || !row.refreshToken) hold(reconnect);
      // Never try to refresh a Page grant using an unrelated login product.
      const renewed = await this.refresh
        .refresh(row)
        .catch(() => false as const);
      if (!renewed || !renewed.accessToken || renewed.id !== pin.native)
        hold(reconnect);
      row = await this.load(pin);
      if (
        row.token !== renewed.accessToken ||
        !row.tokenExpiration ||
        row.tokenExpiration.getTime() <= Date.now()
      )
        hold(reconnect);
    }
    let proof: Awaited<ReturnType<AccessCheck['inspect']>>;
    try {
      proof = await check.inspect(row.token, pin, {
        rootInternalId: row.rootInternalId,
        refreshToken: row.refreshToken,
        tokenExpiration: row.tokenExpiration,
      });
    } catch (error) {
      if (error instanceof MetaReadLimit) throw error;
      // Errors from an SDK may contain full request headers or URLs.
      hold('could not verify this channel');
    }
    const now = Date.now();
    if (
      !proof ||
      proof.active !== true ||
      !Number.isSafeInteger(proof.expiresAt) ||
      !Number.isSafeInteger(proof.consentUntil) ||
      proof.expiresAt <= now ||
      proof.consentUntil <= now
    ) {
      hold(reconnect);
    }
    if (
      proof.native !== pin.native ||
      proof.account !== pin.account ||
      proof.canCreate !== true ||
      !Array.isArray(proof.scopes) ||
      !permissions[pin.platform].every((scope) => proof.scopes.includes(scope))
    ) {
      hold('native account or publishing permissions changed');
    }
    const current = await this.load(pin);
    if (
      current.token !== row.token ||
      current.updatedAt.getTime() !== row.updatedAt.getTime()
    ) {
      hold('connection changed during verification');
    }
    return { token: current.token, proof, provider };
  }

  async verify(pin: Pin): Promise<void> {
    await this.validated(pin);
  }

  async operations(context: UploadContext): Promise<UploadOperations> {
    const { token, proof, provider } = await this.validated(context.pin);
    if (!provider.directUpload) hold('provider not qualified');
    const selected = pageCredential(context.pin.platform, token);
    return provider.directUpload({
      ...context,
      token: selected,
      proof,
      authorize: async () => {
        await context.authorize();
        const current = await this.validated(context.pin);
        if (
          current.token !== token ||
          Date.now() >= proof.expiresAt ||
          Date.now() >= proof.consentUntil
        )
          hold('channel authorization changed');
        // Re-evaluate format-specific tasks and quota after any wait.
        current.provider.directUpload({
          ...context,
          token: selected,
          proof: current.proof,
        });
      },
    });
  }
}
