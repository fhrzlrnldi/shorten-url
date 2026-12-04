import { randomInt } from 'node:crypto';
import { readFileSync } from 'node:fs';
import rateLimit from '@fastify/rate-limit';
import Fastify, { type FastifyInstance, type FastifyRequest } from 'fastify';
import { Counter, Histogram, Registry, collectDefaultMetrics } from '@prometheus-io/client';
import { CodeConflictError, type LinkStore } from './store.js';

const MAX_URL_LENGTH = 2048;
const CODE_LENGTH = 7;
const MAX_CODE_ATTEMPTS = 5;
const ALPHABET = '0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz';
const CODE_PATTERN = /^[A-Za-z0-9]{1,16}$/;
const DEFAULT_RATE_LIMIT_MAX = 30;
const DEFAULT_RATE_LIMIT_WINDOW_MS = 60_000;
const HTTP_DURATION_BUCKETS = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5];

const INDEX_HTML = readFileSync(new URL('../public/index.html', import.meta.url), 'utf8');

export interface AppOptions {
  store: LinkStore;
  baseUrl: string;
  rateLimitMax?: number;
  rateLimitWindowMs?: number;
  codeGenerator?: () => string;
  logger?: boolean;
}

export function generateShortCode(): string {
  let code = '';
  for (let i = 0; i < CODE_LENGTH; i++) {
    code += ALPHABET[randomInt(ALPHABET.length)];
  }
  return code;
}

export function validateHttpUrl(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const trimmed = input.trim();
  if (!trimmed || trimmed.length > MAX_URL_LENGTH) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return null;
    if (!parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function registerMetrics(app: FastifyInstance): void {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const httpRequestsTotal = new Counter({
    name: 'http_requests_total',
    help: 'Total number of HTTP requests',
    labelNames: ['method', 'route', 'status_code'] as const,
    registers: [registry],
  });

  const httpRequestDurationSeconds = new Histogram({
    name: 'http_request_duration_seconds',
    help: 'HTTP request duration in seconds',
    labelNames: ['method', 'route', 'status_code'] as const,
    buckets: HTTP_DURATION_BUCKETS,
    registers: [registry],
  });

  const requestStartTimes = new WeakMap<FastifyRequest, bigint>();

  app.addHook('onRequest', async (request) => {
    requestStartTimes.set(request, process.hrtime.bigint());
  });

  app.addHook('onResponse', async (request, reply) => {
    const start = requestStartTimes.get(request);
    const route = request.routeOptions.url ?? 'unmatched';
    const labels = {
      method: request.method,
      route,
      status_code: String(reply.statusCode),
    };
    httpRequestsTotal.inc(labels);
    if (start !== undefined) {
      const durationSec = Number(process.hrtime.bigint() - start) / 1e9;
      httpRequestDurationSeconds.observe(labels, durationSec);
    }
  });

  app.get('/metrics', async (_request, reply) => {
    reply.header('Content-Type', registry.contentType);
    return registry.metrics();
  });
}

export async function buildApp(options: AppOptions): Promise<FastifyInstance> {
  const {
    store,
    baseUrl,
    rateLimitMax = DEFAULT_RATE_LIMIT_MAX,
    rateLimitWindowMs = DEFAULT_RATE_LIMIT_WINDOW_MS,
    codeGenerator = generateShortCode,
    logger = true,
  } = options;

  const cleanBaseUrl = baseUrl.replace(/\/+$/, '');

  const app = Fastify({
    logger,
    // Safe behind Nginx because only Nginx is exposed publicly and it overwrites X-Forwarded-For with $remote_addr.
    trustProxy: ['loopback', 'uniquelocal'],
  });

  await app.register(rateLimit, {
    global: false,
  });

  registerMetrics(app);

  app.get('/', async (_request, reply) => {
    return reply.type('text/html; charset=utf-8').send(INDEX_HTML);
  });

  app.get('/health', async (_request, reply) => {
    try {
      await store.ping();
      return { status: 'ok', database: 'ok' };
    } catch (err) {
      app.log.error({ err }, 'Database health check failed');
      return reply.code(503).send({ status: 'error', database: 'unavailable' });
    }
  });

  app.post<{ Body: { url?: unknown } }>(
    '/api/links',
    {
      config: {
        rateLimit: {
          max: rateLimitMax,
          timeWindow: rateLimitWindowMs,
        },
      },
    },
    async (request, reply) => {
      const validUrl = validateHttpUrl(request.body?.url);
      if (!validUrl) {
        return reply.code(400).send({
          error: `URL must be a valid http/https URL up to ${MAX_URL_LENGTH} characters`,
        });
      }

      for (let attempt = 0; attempt < MAX_CODE_ATTEMPTS; attempt++) {
        const code = codeGenerator();
        try {
          const created = await store.createLink(code, validUrl);
          return reply.code(201).send({
            code: created.code,
            shortUrl: `${cleanBaseUrl}/${created.code}`,
          });
        } catch (err) {
          if (err instanceof CodeConflictError) continue;
          throw err;
        }
      }

      return reply.code(503).send({ error: 'Unable to allocate unique short code' });
    },
  );

  app.get<{ Params: { code: string } }>('/api/links/:code', async (request, reply) => {
    const { code } = request.params;
    if (!CODE_PATTERN.test(code)) {
      return reply.code(404).send({ error: 'Short link not found' });
    }

    const stats = await store.getStats(code);
    if (!stats) {
      return reply.code(404).send({ error: 'Short link not found' });
    }

    return stats;
  });

  app.get<{ Params: { code: string } }>('/:code', async (request, reply) => {
    const { code } = request.params;
    if (!CODE_PATTERN.test(code)) {
      return reply.code(404).send({ error: 'Short link not found' });
    }

    const targetUrl = await store.incrementAndGetUrl(code);
    if (!targetUrl) {
      return reply.code(404).send({ error: 'Short link not found' });
    }

    return reply.redirect(targetUrl, 302);
  });

  return app;
}
