// AGPL-3.0-only. Local Postiz change, 2026-12-22.
import { Agent, fetch } from 'undici';
import { BadRequestException } from '@nestjs/common';
import { DirectClaims } from '../../database/prisma/posts/direct.claims';
import { hold } from '../../database/prisma/posts/direct.approval';
import type { Pin } from '../../database/prisma/posts/direct';

const graph = 'https://graph.facebook.com/v27.0/';
const upload = 'https://rupload.facebook.com/';
const numeric = (s: string) =>
  typeof s === 'string' && /^[1-9][0-9]{0,39}$/.test(s);
const dispatcher = new Agent({
  connect: { rejectUnauthorized: true, timeout: 10000 },
  connections: 2,
  pipelining: 0,
});
const routes = new Set([
  'video_reels',
  'video_stories',
  'stories',
  'media',
  'media_publish',
  'content_publishing_limit',
]);
type Session = { id: string; versioned: boolean };
type Capacity = { used: number; limit: number; checkedAt: number };
type Json = Record<string, unknown>;

// The received URL is compared in full and discarded. Only a session ID and
// the validated path variant are retained across worker invocations.
function endpoint(platform: string, session: Session) {
  if (!numeric(session.id) || typeof session.versioned !== 'boolean')
    hold('invalid upload session');
  const edge =
    platform === 'facebook'
      ? 'video-upload'
      : platform === 'instagram'
      ? 'ig-api-upload'
      : null;
  if (!edge) hold('unsupported upload destination');
  return `${upload}${edge}/${session.versioned ? 'v27.0/' : ''}${session.id}`;
}

export function uploadSession(
  platform: string,
  id: string,
  location: unknown
): Session {
  for (const versioned of [true, false]) {
    const session = { id, versioned };
    if (location === endpoint(platform, session)) return session;
  }
  hold('unexpected upload destination');
}

// This transport is scoped to one worker operation. Neither user settings
// nor a provider response can supply a host, a redirect or an auth header.
export class MetaTransport {
  constructor(
    private readonly target: Pin,
    private readonly claims: DirectClaims,
    private readonly request: typeof fetch = fetch
  ) {}

  private async call(
    url: string,
    token: string,
    init: Parameters<typeof fetch>[1],
    deadline: number
  ): Promise<Json> {
    if (!token || /[\r\n]/.test(token))
      hold('channel authorization unavailable');
    await this.claims.available(this.target);
    const ms = Math.min(
      init.method === 'POST' && url.startsWith(upload) ? 90000 : 15000,
      deadline - Date.now()
    );
    if (!Number.isSafeInteger(ms) || ms <= 0) hold('request window closed');
    const signal = AbortSignal.timeout(ms);
    try {
      const response = await this.request(url, {
        ...init,
        signal,
        dispatcher,
        redirect: 'error',
        credentials: 'omit',
        headers: {
          ...init.headers,
          Authorization: `${
            url.startsWith(upload) ? 'OAuth' : 'Bearer'
          } ${token}`,
        },
      });
      if (response.status === 429) {
        const raw = response.headers.get('retry-after') || '';
        const seconds = /^\d{1,8}$/.test(raw)
          ? Number(raw)
          : Math.ceil((Date.parse(raw) - Date.now()) / 1000);
        await response.body?.cancel();
        await this.claims.cooldown(
          this.target,
          Number.isSafeInteger(seconds) ? Math.max(60, seconds) : 3600
        );
        hold('provider rate limited');
      }
      if (
        (response.status >= 300 && response.status < 400) ||
        response.redirected ||
        !response.body ||
        (response.url && response.url !== url)
      ) {
        await response.body?.cancel();
        hold('unexpected provider response');
      }
      const parts: Buffer[] = [];
      let size = 0;
      for await (const chunk of response.body) {
        size += chunk.byteLength;
        if (size > 262144) hold('provider response exceeds limit');
        parts.push(Buffer.from(chunk));
      }
      const data = JSON.parse(Buffer.concat(parts).toString('utf8'));
      if (
        !response.ok ||
        !data ||
        typeof data !== 'object' ||
        Array.isArray(data) ||
        'error' in data
      ) {
        if ([4, 17, 32, 613, 80001].includes(data?.error?.code)) {
          await this.claims.cooldown(this.target, 3600);
        }
        hold('provider rejected request');
      }
      return data;
    } catch (error) {
      if (error instanceof BadRequestException) throw error;
      hold('provider request failed or timed out');
    }
  }

  async read(token: string, id: string, edge: string, fields: string) {
    if (
      !numeric(id) ||
      (edge && !routes.has(edge)) ||
      !/^[a-z0-9_,]+$/.test(fields)
    )
      hold('invalid Graph read');
    return this.call(
      `${graph}${id}${edge ? '/' + edge : ''}?fields=${fields}`,
      token,
      { method: 'GET' },
      Date.now() + 15000
    );
  }

  // Only the pinned Page's published posts. Never follow pagination links
  // or let a caller supply a graph path, fields or a query string.
  async publishedReels(token: string, from: number) {
    const { platform, format, native } = this.target;
    if (
      platform !== 'facebook' ||
      format !== 'reel' ||
      !numeric(native) ||
      !Number.isSafeInteger(from) ||
      from <= 0 ||
      from > Date.now()
    )
      hold('invalid Page publication lookup');
    const query = new URLSearchParams({
      fields: 'id,created_time,permalink_url,is_published,attachments{target}',
      since: String(Math.max(0, Math.floor(from / 1000) - 1)),
      limit: '31',
    });
    return this.call(
      `${graph}${native}/published_posts?${query}`,
      token,
      { method: 'GET' },
      Date.now() + 15000
    );
  }

  private capacity(c: Capacity) {
    if (
      !c ||
      !Number.isSafeInteger(c.checkedAt) ||
      c.checkedAt > Date.now() ||
      Date.now() - c.checkedAt > 60000 ||
      !Number.isSafeInteger(c.limit) ||
      !Number.isSafeInteger(c.used) ||
      c.used < 0 ||
      c.used >= c.limit ||
      (this.target.platform === 'facebook' && c.used >= 30)
    )
      hold('publishing capacity unavailable');
  }

  async write(
    token: string,
    edge: string,
    fields: Record<string, string>,
    until: number,
    quota: Capacity
  ) {
    this.capacity(quota);
    if (
      !numeric(this.target.native) ||
      !['media', 'media_publish', 'video_reels', 'video_stories'].includes(
        edge
      ) ||
      Object.keys(fields).some(
        (k) =>
          ![
            'description',
            'caption',
            'upload_phase',
            'upload_type',
            'video_id',
            'video_state',
            'is_ai_generated',
            'creation_id',
            'media_type',
          ].includes(k)
      )
    )
      hold('invalid Graph write');
    return this.call(
      `${graph}${this.target.native}/${edge}`,
      token,
      { method: 'POST', body: new URLSearchParams(fields) },
      until
    );
  }

  async transfer(
    token: string,
    session: Session,
    size: number,
    offset: number,
    chunks: AsyncIterable<Buffer>,
    until: number,
    quota: Capacity
  ) {
    const url = endpoint(this.target.platform, session);
    const max =
      this.target.format === 'story' && this.target.platform === 'instagram'
        ? 100_000_000
        : 300_000_000;
    if (
      !Number.isSafeInteger(size) ||
      size < 1 ||
      size > max ||
      !Number.isSafeInteger(offset) ||
      offset < 0 ||
      offset >= size
    )
      hold('invalid transfer range');
    return this.claims.withSlot(this.target, async () => {
      this.capacity(quota);
      let sent = 0;
      const length = size - offset;
      async function* bounded() {
        for await (const chunk of chunks) {
          if (
            Date.now() >= until ||
            !Buffer.isBuffer(chunk) ||
            !chunk.length ||
            chunk.length > 262144 ||
            sent + chunk.length > length
          )
            hold('invalid or expired video stream');
          sent += chunk.length;
          yield chunk;
        }
        if (sent !== length) hold('incomplete transfer');
      }
      const response = await this.call(
        url,
        token,
        {
          method: 'POST',
          body: bounded(),
          duplex: 'half',
          headers: {
            'Content-Type': 'application/octet-stream',
            'Content-Length': String(length),
            file_size: String(size),
            offset: String(offset),
          },
        },
        until
      );
      if (response.success !== true || sent !== length)
        hold('upload not confirmed');
    });
  }
}
