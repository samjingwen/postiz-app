// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Injectable } from '@nestjs/common';
import type { Integration } from '@prisma/client';
import { IntegrationRepository } from '../database/prisma/integrations/integration.repository';
import type { Pin } from '../database/prisma/posts/direct';
import { hold } from '../database/prisma/posts/direct.approval';
import { IntegrationManager } from './integration.manager';
import { RefreshIntegrationService } from './refresh.integration.service';

// Providers own the account-specific readback and must explicitly support renewal.
// No authorization data is returned to a workflow, API caller or post record.
export interface AccessCheck {
  renewal: 'postiz' | 'reconnect';
  inspect(
    token: string,
    destination: Pin
  ): Promise<{
    native: string;
    account: Pin['account'];
    active: boolean;
    canCreate: boolean;
    scopes: string[];
    expiresAt: number;
    consentUntil: number;
  }>;
}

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

  async verify(pin: Pin): Promise<void> {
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
      proof = await check.inspect(row.token, pin);
    } catch {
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
  }
}
