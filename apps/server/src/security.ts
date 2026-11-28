import { randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { FastifyInstance, FastifyRequest } from 'fastify';
import { HttpError, object } from './validation.js';

function same(a: string | undefined, b: string): boolean {
  if (typeof a !== 'string') return false;
  const left = Buffer.from(a); const right = Buffer.from(b);
  return left.length === right.length && timingSafeEqual(left, right);
}

export function installSecurity(app: FastifyInstance, port: number) {
  const users = new Map<string, string>();
  let pending: { code: string; expires: number; attempts: number } | undefined;
  const hosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`]);

  // Held only by the process that started the service (desktop main, terminal or parent IPC).
  function issuePairingCode(): string {
    const code = randomInt(100_000_000).toString().padStart(8, '0');
    pending = { code, expires: Date.now() + 5 * 60_000, attempts: 5 };
    return code;
  }

  function userCsrf(request: FastifyRequest): string {
    const token = request.headers.authorization?.match(/^Bearer ([0-9a-f]{64})$/)?.[1];
    const csrf = token && users.get(token);
    if (!csrf) throw new HttpError('UNAUTHENTICATED', '请通过工作台启动入口配对。', 401);
    return csrf;
  }

  app.addHook('onRequest', async (request, reply) => {
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('Referrer-Policy', 'no-referrer');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Content-Security-Policy', "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; connect-src 'self'; object-src 'none'; frame-ancestors 'none'; base-uri 'none'");
    if (!hosts.has(request.headers.host ?? '')) throw new HttpError('INVALID_HOST', '只允许通过本机地址访问。', 403);
    const origin = request.headers.origin;
    const fetchSite = request.headers['sec-fetch-site'];
    const expectedOrigin = `http://${request.headers.host}`;
    if (origin && origin !== expectedOrigin) throw new HttpError('INVALID_ORIGIN', '不允许来自其他网站的请求。', 403);
    if (fetchSite === 'cross-site' || fetchSite === 'same-site') throw new HttpError('CROSS_SITE_REQUEST', '不允许跨站请求。', 403);
    const route = request.routeOptions.url;
    if (!route?.startsWith('/api/')) return;
    reply.header('Cache-Control', 'no-store');
    const pairing = route === '/api/session/pair' && request.method === 'POST';
    const csrf = pairing ? undefined : userCsrf(request);
    if (!['GET', 'HEAD'].includes(request.method)) {
      if (origin !== expectedOrigin) throw new HttpError('INVALID_ORIGIN', '写操作需要本机页面来源。', 403);
      const token = request.headers['x-csrf-token'];
      if (csrf && (Array.isArray(token) || !same(token, csrf))) throw new HttpError('INVALID_CSRF', '请求已失效，请刷新页面后重试。', 403);
      if (request.headers['content-type']?.split(';')[0] !== 'application/json') throw new HttpError('INVALID_CONTENT_TYPE', '写操作必须使用 application/json。', 415);
    }
  });

  app.get('/api/session', async request => ({ csrfToken: userCsrf(request) }));
  app.post('/api/session/pair', async request => {
    const { code } = object(request.body, ['code']);
    if (!pending || Date.now() >= pending.expires || typeof code !== 'string' || !same(code, pending.code)) {
      if (pending && (--pending.attempts <= 0 || Date.now() >= pending.expires)) pending = undefined;
      throw new HttpError('PAIRING_FAILED', '配对码无效或已过期。请从启动入口获取新码。', 403);
    }
    pending = undefined;
    const token = randomBytes(32).toString('hex');
    const csrfToken = randomBytes(32).toString('hex');
    users.set(token, csrfToken);
    return { token, csrfToken };
  });
  app.addHook('onClose', async () => { pending = undefined; users.clear(); });
  return issuePairingCode;
}
