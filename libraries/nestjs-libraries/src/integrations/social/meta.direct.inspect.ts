// AGPL-3.0-only. Local Postiz change, 2026-12-23.
import { Agent, fetch } from 'undici';
import type { Pin } from '../../database/prisma/posts/direct';
import type { AccessCheck } from '../direct.access';

const origin = 'https://graph.facebook.com/v27.0/';
const dispatcher = new Agent({
  connect: { rejectUnauthorized: true, timeout: 6000 },
  connections: 2,
  pipelining: 0,
});
const numeric = (v: unknown): v is string =>
  typeof v === 'string' && /^[1-9][0-9]{0,39}$/.test(v);
type Input = Record<string, any>;
type Evidence = Record<string, boolean | number>;
export class MetaReadLimit extends Error {
  constructor(readonly seconds: number) {
    super('Meta permission checks are rate limited');
  }
}
export type Login = {
  rootInternalId: string | null;
  refreshToken: string | null;
  tokenExpiration: Date | null;
};

export const metaDirectAccess: AccessCheck = {
  renewal: 'reconnect',
  async inspect(token, pin, login) {
    const result = await inspectMeta(token, pin, login, fetch, true);
    if (!result.proof) throw new Error('Provider evidence unavailable');
    return result.proof;
  },
};

// The linked provider stores Page and User authorizations in one field.
// Only the selected Page credential goes to the upload transport.
export function pageCredential(platform: string, token: string) {
  const parts = token.split('___');
  if (
    !parts[0] ||
    (platform === 'instagram'
      ? parts.length !== 2 || !parts[1]
      : parts.length !== 1)
  ) {
    throw new Error('Unrecognized Page authorization');
  }
  return parts[0];
}

function expiry(seconds: unknown, bound: number) {
  if (
    typeof seconds !== 'number' ||
    !Number.isSafeInteger(seconds) ||
    seconds < 0
  )
    return 0;
  // Meta uses zero for a grant without a fixed end date. Bound it to
  // Postiz's own authorization horizon and recheck on every operation.
  return seconds === 0 ? bound : Math.min(seconds * 1000, bound);
}

// The Page API can return a relative permalink and a timestamp with a
// numeric timezone. Accept only provider-supplied paths for this exact Reel.
export function reelPermalink(value: unknown, id: string) {
  if (!numeric(id) || typeof value !== 'string') return null;
  const match = /^(?:https:\/\/www\.facebook\.com)?(\/reel\/([0-9]+)\/?)$/.exec(
    value
  );
  if (!match || match[0] !== value || match[2] !== id) return null;
  return new URL(match[1], 'https://www.facebook.com').href;
}

export function publishedTime(value: unknown) {
  if (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value > 0 &&
    value < 10_000_000_000
  )
    return new Date(value * 1000);
  if (
    typeof value !== 'string' ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?(?:Z|[+-]\d\d:?\d\d)$/.test(
      value
    )
  )
    return null;
  const instant = Date.parse(value);
  if (
    !Number.isFinite(instant) ||
    new Date(value.slice(0, 10) + 'T00:00:00Z').toISOString().slice(0, 10) !==
      value.slice(0, 10)
  )
    return null;
  return new Date(instant);
}

export async function inspectMeta(
  token: string,
  pin: Pin,
  login: Login,
  wire: typeof fetch = fetch,
  stopOnLimit = false
) {
  const flags: Evidence = {};
  const codes: Record<string, number> = {};
  const page = pageCredential(pin.platform, token);
  const user =
    pin.platform === 'instagram' ? token.split('___')[1] : login.refreshToken;
  const appId = process.env.FACEBOOK_APP_ID;
  const appSecret = process.env.FACEBOOK_APP_SECRET;
  if (
    !numeric(pin.native) ||
    !numeric(login.rootInternalId) ||
    !user ||
    !appId ||
    !appSecret ||
    !['facebook', 'instagram'].includes(pin.platform)
  )
    throw new Error('Missing connected Page authorization');

  // All routes below are literal Graph reads or use validated numeric IDs.
  // Never follow paging URLs, log errors or expose provider payloads.
  async function get(
    label: string,
    path: string,
    bearer: string,
    query: Record<string, string>
  ): Promise<Input> {
    try {
      const response = await wire(
        origin + path + '?' + new URLSearchParams(query),
        {
          method: 'GET',
          dispatcher,
          redirect: 'error',
          credentials: 'omit',
          headers: { Authorization: `Bearer ${bearer}` },
          signal: AbortSignal.timeout(10000),
        }
      );
      if (!response.body || response.redirected) throw new Error();
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 262144) throw new Error();
        parts.push(Buffer.from(chunk));
      }
      const object = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (
        !response.ok ||
        !object ||
        typeof object !== 'object' ||
        Array.isArray(object) ||
        object.error
      ) {
        const code = object?.error?.code;
        if (
          stopOnLimit &&
          (response.status === 429 || [4, 17, 32, 613, 80001].includes(code))
        ) {
          const raw = response.headers.get('retry-after') || '';
          const delay = /^\d{1,8}$/.test(raw)
            ? Number(raw)
            : Math.ceil((Date.parse(raw) - Date.now()) / 1000);
          throw new MetaReadLimit(Number.isFinite(delay) ? Math.max(180, delay) : 180);
        }
        codes[label] = Number.isSafeInteger(code) ? code : response.status;
        return {};
      }
      return object;
    } catch (error) {
      if (error instanceof MetaReadLimit) throw error;
      codes[label] = 0;
      return {};
    }
  }
  const app = `${appId}|${appSecret}`;
  const grant = (
    await get('pageGrant', 'debug_token', app, { input_token: page })
  ).data;
  const valid =
    grant?.is_valid === true &&
    grant?.type === 'PAGE' &&
    String(grant.app_id) === appId;
  flags.pageGrant = valid;
  if (!valid) return { flags, codes, proof: null };
  const me = await get('pageIdentity', 'me', page, {
    fields:
      pin.platform === 'instagram' ? 'id,instagram_business_account' : 'id',
  });
  flags.identity =
    pin.platform === 'facebook'
      ? me.id === pin.native
      : numeric(me.id) && me.instagram_business_account?.id === pin.native;
  if (
    !flags.identity ||
    (grant.profile_id && String(grant.profile_id) !== me.id)
  )
    return { flags, codes, proof: null };
  const parent = (
    await get('userGrant', 'debug_token', app, { input_token: user })
  ).data;
  flags.userGrant =
    parent?.is_valid === true &&
    parent.type === 'USER' &&
    String(parent.app_id) === appId &&
    String(parent.user_id) === login.rootInternalId &&
    (!grant.user_id || String(grant.user_id) === login.rootInternalId);
  if (!flags.userGrant) return { flags, codes, proof: null };
  const bound = login.tokenExpiration?.getTime() || 0;
  const expiresAt = Math.min(
    expiry(grant.expires_at, bound),
    expiry(parent.expires_at, bound)
  );
  const consentUntil = Math.min(
    expiry(grant.data_access_expires_at, bound),
    expiry(parent.data_access_expires_at, bound)
  );
  flags.current = expiresAt > Date.now() && consentUntil > Date.now();
  const scopes: string[] =
    Array.isArray(grant.scopes) && Array.isArray(parent.scopes)
      ? grant.scopes.filter(
          (scope: unknown) =>
            typeof scope === 'string' && parent.scopes.includes(scope)
        )
      : [];
  const required =
    pin.platform === 'facebook'
      ? ['pages_show_list', 'pages_read_engagement', 'pages_manage_posts']
      : [
          'pages_show_list',
          'pages_read_engagement',
          'instagram_basic',
          'instagram_content_publish',
        ];
  flags.scopes = required.every((scope) => scopes.includes(scope));
  const pages = await get('tasks', 'me/accounts', user, {
    fields: 'id,tasks',
    limit: '100',
  });
  const entries = Array.isArray(pages.data)
    ? pages.data.filter((entry: Input) => entry.id === me.id)
    : [];
  const tasks: string[] =
    entries.length === 1 && Array.isArray(entries[0].tasks)
      ? entries[0].tasks
      : [];
  flags.canCreate =
    tasks.includes('CREATE_CONTENT') ||
    (pin.platform === 'instagram' && tasks.includes('MANAGE'));
  const common = {
    native: pin.native,
    active: valid,
    canCreate: flags.canCreate,
    scopes,
    tasks,
    expiresAt,
    consentUntil,
    grantType: 'page' as const,
  };
  if (pin.platform === 'facebook') {
    const list = await get('reelMembership', `${me.id}/video_reels`, page, {
      fields: 'id',
      limit: '31',
    });
    flags.reelMembership = Array.isArray(list.data);
    const history = await get(
      'rollingPosts',
      `${me.id}/published_posts`,
      page,
      {
        fields: 'id,created_time',
        since: String(Math.floor(Date.now() / 1000) - 86400),
        limit: '31',
      }
    );
    const complete =
      Array.isArray(history.data) &&
      !history.paging?.next &&
      history.data.every(
        (record: Input) =>
          typeof record.id === 'string' &&
          Number.isFinite(Date.parse(record.created_time))
      );
    flags.capacityKnown = complete;
    const quota = complete
      ? { used: history.data.length, limit: 30, checkedAt: Date.now() }
      : undefined;
    if (quota) flags.rollingPosts = quota.used;
    const sample = list.data?.[0]?.id;
    if (numeric(sample)) {
      const details = await get('videoEvidence', sample, page, {
        fields: 'id,from,status,permalink_url',
      });
      flags.videoOwner = details.id === sample && details.from?.id === me.id;
      flags.reelLink = !!reelPermalink(details.permalink_url, sample);
      const phase = details.status?.publishing_phase;
      flags.ready = details.status?.video_status === 'ready';
      flags.published = phase?.publish_status === 'published';
      flags.completed = ['completed', 'complete'].includes(phase?.status);
      const published = publishedTime(phase?.publish_time);
      flags.publishTime =
        flags.published && !!published && published.getTime() <= Date.now();
      const disclosure = await get('videoDisclosure', sample, page, {
        fields: 'id,is_ai_generated',
      });
      flags.disclosure =
        disclosure.id === sample &&
        typeof disclosure.is_ai_generated === 'boolean';
    }
    const proof = {
      ...common,
      account: 'page' as const,
      login: 'facebook' as const,
      quota,
      disclosureSupported: flags.disclosure === true,
      reelReadbackVerified:
        pin.format === 'reel' &&
        flags.reelMembership === true &&
        flags.completed === true &&
        flags.ready === true &&
        flags.videoOwner === true &&
        flags.reelLink === true &&
        flags.publishTime === true,
    };
    return { flags, codes, proof };
  }
  const ig = await get('professional', pin.native, page, {
    fields: 'id,account_type',
  });
  const type =
    ig.account_type === 'BUSINESS'
      ? 'business'
      : ig.account_type === 'MEDIA_CREATOR'
      ? 'creator'
      : null;
  flags.professional = ig.id === pin.native && !!type;
  if (!flags.professional) {
    const linked = await get('linkedIdentity', pin.native, page, {
      fields: 'id',
    });
    flags.linkedIdentity = linked.id === pin.native;
  }
  const capacity = await get(
    'quota',
    `${pin.native}/content_publishing_limit`,
    page,
    { fields: 'config,quota_usage' }
  );
  const item = capacity.data?.[0];
  const quota =
    item &&
    Number.isSafeInteger(item.quota_usage) &&
    Number.isSafeInteger(item.config?.quota_total)
      ? {
          used: item.quota_usage,
          limit: item.config.quota_total,
          checkedAt: Date.now(),
        }
      : undefined;
  flags.capacityKnown = !!quota;
  if (quota) {
    flags.limit = quota.limit;
    flags.used = quota.used;
  }
  const media = await get(
    'instagramMedia',
    `${pin.native}/${pin.format === 'story' ? 'stories' : 'media'}`,
    page,
    {
      fields: 'id,owner,media_product_type,is_ai_generated',
      limit: '10',
    }
  );
  flags.disclosure =
    Array.isArray(media.data) &&
    media.data.some(
      (entry: Input) =>
        entry.owner?.id === pin.native &&
        entry.media_product_type ===
          (pin.format === 'story' ? 'STORY' : 'REELS') &&
        typeof entry.is_ai_generated === 'boolean'
    );
  // The standard linked login does not establish Facebook Login for Business.
  // Never infer the login configuration or grant compatibility from a quota read.
  flags.businessLoginVerified = false;
  return { flags, codes, proof: null };
}
