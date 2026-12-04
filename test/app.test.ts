import { describe, expect, it } from 'vitest';
import { buildApp } from '../src/app.js';
import { CodeConflictError, type LinkRecord, type LinkStore } from '../src/store.js';

class MemoryLinkStore implements LinkStore {
  private readonly links = new Map<string, LinkRecord>();
  healthy = true;

  async createLink(code: string, url: string): Promise<LinkRecord> {
    if (this.links.has(code)) {
      throw new CodeConflictError(code);
    }
    const record: LinkRecord = {
      code,
      url,
      clicks: 0,
      createdAt: new Date().toISOString(),
    };
    this.links.set(code, record);
    return { ...record };
  }

  async incrementAndGetUrl(code: string): Promise<string | null> {
    const record = this.links.get(code);
    if (!record) return null;
    record.clicks += 1;
    return record.url;
  }

  async getStats(code: string): Promise<LinkRecord | null> {
    const record = this.links.get(code);
    return record ? { ...record } : null;
  }

  async ping(): Promise<void> {
    if (!this.healthy) {
      throw new Error('DB down');
    }
  }
}

describe('URL Shortener App', () => {
  it('serves the HTML form on GET /', async () => {
    const app = await buildApp({
      store: new MemoryLinkStore(),
      baseUrl: 'http://localhost',
      logger: false,
    });

    const res = await app.inject({ method: 'GET', url: '/' });
    expect(res.statusCode).toBe(200);
    expect(res.headers['content-type']).toContain('text/html');
    expect(res.body).toContain('<form id="shorten-form">');

    await app.close();
  });

  it('creates a short link, redirects with 302, and increments clicks', async () => {
    const store = new MemoryLinkStore();
    const app = await buildApp({
      store,
      baseUrl: 'http://localhost:3000/',
      logger: false,
    });

    const createRes = await app.inject({
      method: 'POST',
      url: '/api/links',
      payload: { url: 'https://example.com/some/path?a=1' },
    });

    expect(createRes.statusCode).toBe(201);
    const created = createRes.json<{ code: string; shortUrl: string }>();
    expect(created.code).toMatch(/^[A-Za-z0-9]{7}$/);
    expect(created.shortUrl).toBe(`http://localhost:3000/${created.code}`);

    const redirectRes = await app.inject({
      method: 'GET',
      url: `/${created.code}`,
    });
    expect(redirectRes.statusCode).toBe(302);
    expect(redirectRes.headers.location).toBe('https://example.com/some/path?a=1');

    const statsRes = await app.inject({
      method: 'GET',
      url: `/api/links/${created.code}`,
    });
    expect(statsRes.statusCode).toBe(200);
    const stats = statsRes.json<{ code: string; url: string; clicks: number; createdAt: string }>();
    expect(stats.url).toBe('https://example.com/some/path?a=1');
    expect(stats.clicks).toBe(1);
    expect(Number.isNaN(Date.parse(stats.createdAt))).toBe(false);

    await app.close();
  });

  it('validates http/https URLs and max length', async () => {
    const app = await buildApp({
      store: new MemoryLinkStore(),
      baseUrl: 'http://localhost',
      logger: false,
    });

    const invalidInputs = [
      undefined,
      12345,
      { href: 'https://example.com' },
      '',
      'not-a-url',
      'ftp://example.com/file',
      'javascript:alert(1)',
      `https://example.com/${'a'.repeat(2040)}`,
    ];

    for (const url of invalidInputs) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/links',
        payload: { url },
      });
      expect(res.statusCode).toBe(400);
    }

    const trimmedRes = await app.inject({
      method: 'POST',
      url: '/api/links',
      payload: { url: '  https://example.com/trimmed  ' },
    });
    expect(trimmedRes.statusCode).toBe(201);

    await app.close();
  });

  it('retries when generated short code collides and returns 503 if all attempts collide', async () => {
    const store = new MemoryLinkStore();
    await store.createLink('dup1234', 'https://already.exists');

    const codes = ['dup1234', 'uniq567'];
    let idx = 0;
    const app = await buildApp({
      store,
      baseUrl: 'http://localhost',
      codeGenerator: () => codes[idx++] ?? 'fallback',
      logger: false,
    });

    const res = await app.inject({
      method: 'POST',
      url: '/api/links',
      payload: { url: 'https://example.org' },
    });

    expect(res.statusCode).toBe(201);
    expect(res.json<{ code: string }>().code).toBe('uniq567');

    const exhaustedApp = await buildApp({
      store,
      baseUrl: 'http://localhost',
      codeGenerator: () => 'dup1234',
      logger: false,
    });

    const exhaustedRes = await exhaustedApp.inject({
      method: 'POST',
      url: '/api/links',
      payload: { url: 'https://example.org' },
    });
    expect(exhaustedRes.statusCode).toBe(503);

    await exhaustedApp.close();
    await app.close();
  });

  it('returns 404 for unknown short codes', async () => {
    const app = await buildApp({
      store: new MemoryLinkStore(),
      baseUrl: 'http://localhost',
      logger: false,
    });

    expect((await app.inject({ method: 'GET', url: '/missing1' })).statusCode).toBe(404);
    expect((await app.inject({ method: 'GET', url: '/api/links/missing1' })).statusCode).toBe(404);

    await app.close();
  });

  it('reports health status based on database connectivity', async () => {
    const store = new MemoryLinkStore();
    const app = await buildApp({
      store,
      baseUrl: 'http://localhost',
      logger: false,
    });

    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(200);

    store.healthy = false;
    expect((await app.inject({ method: 'GET', url: '/health' })).statusCode).toBe(503);

    await app.close();
  });

  it('exposes Prometheus metrics with route pattern labels instead of raw URLs', async () => {
    const store = new MemoryLinkStore();
    await store.createLink('abc1234', 'https://example.com');

    const app = await buildApp({
      store,
      baseUrl: 'http://localhost',
      logger: false,
    });

    await app.inject({ method: 'GET', url: '/abc1234' });
    await app.inject({ method: 'GET', url: '/api/links/abc1234' });
    await app.inject({ method: 'GET', url: '/unknown/nested/path' });

    const metricsRes = await app.inject({ method: 'GET', url: '/metrics' });
    expect(metricsRes.statusCode).toBe(200);
    expect(metricsRes.body).toContain('process_cpu_');
    expect(metricsRes.body).toContain('http_requests_total');
    expect(metricsRes.body).toContain('http_request_duration_seconds');
    expect(metricsRes.body).toContain('route="/:code",status_code="302"} 1');
    expect(metricsRes.body).toContain('route="/api/links/:code",status_code="200"} 1');
    expect(metricsRes.body).toContain('route="unmatched",status_code="404"} 1');
    expect(metricsRes.body).not.toContain('abc1234');
    expect(metricsRes.body).not.toContain('unknown/nested/path');

    await app.close();
  });

  it('enforces rate limit per real client IP behind trusted proxy without spoofing', async () => {
    const app = await buildApp({
      store: new MemoryLinkStore(),
      baseUrl: 'http://localhost',
      rateLimitMax: 2,
      rateLimitWindowMs: 60_000,
      logger: false,
    });

    // Trusted Docker proxy (172.18.0.2) forwards real client IP 203.0.113.10.
    // Even if a spoofed leftmost IP is injected, only the rightmost proxy hop is trusted.
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/links',
        remoteAddress: '172.18.0.2',
        headers: { 'x-forwarded-for': `198.51.100.${i + 1}, 203.0.113.10` },
        payload: { url: 'https://example.com' },
      });
      expect(res.statusCode).toBe(201);
    }

    const blocked = await app.inject({
      method: 'POST',
      url: '/api/links',
      remoteAddress: '172.18.0.2',
      headers: { 'x-forwarded-for': '198.51.100.99, 203.0.113.10' },
      payload: { url: 'https://example.com' },
    });
    expect(blocked.statusCode).toBe(429);

    // Different real client IP behind Nginx is not blocked
    const otherClient = await app.inject({
      method: 'POST',
      url: '/api/links',
      remoteAddress: '172.18.0.2',
      headers: { 'x-forwarded-for': '203.0.113.20' },
      payload: { url: 'https://example.com' },
    });
    expect(otherClient.statusCode).toBe(201);

    // Direct public IP cannot spoof x-forwarded-for to bypass rate limiting
    for (let i = 0; i < 2; i++) {
      const res = await app.inject({
        method: 'POST',
        url: '/api/links',
        remoteAddress: '198.51.100.50',
        headers: { 'x-forwarded-for': `203.0.113.${100 + i}` },
        payload: { url: 'https://example.com' },
      });
      expect(res.statusCode).toBe(201);
    }

    const directBlocked = await app.inject({
      method: 'POST',
      url: '/api/links',
      remoteAddress: '198.51.100.50',
      headers: { 'x-forwarded-for': '203.0.113.199' },
      payload: { url: 'https://example.com' },
    });
    expect(directBlocked.statusCode).toBe(429);

    await app.close();
  });
});
