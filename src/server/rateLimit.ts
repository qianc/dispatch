// Rate limits beyond the password login (DISP-305). Every route: a generous cap per client, so a
// client with a valid token cannot flood git, file or session routes. Bearer tokens: like the
// password login, an address that sends too many bad ones waits before any token is looked at.
// This machine is never held: its workers and Claude sessions all share one address.
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import { clientIp, forwardedIp, isLoopback } from './access.ts';
import { LoginLimiter } from './auth.ts';

/** requests per client per minute, on every route: far above what the app and its tools need */
export const REQUESTS_PER_MINUTE = 1200;
/** bad bearer tokens an address may send before it waits (an expired one is one, then it refreshes) */
const FREE_BAD_TOKENS = 10;

type Req = Pick<FastifyRequest, 'socket' | 'headers'>;

const local = (req: Req, trustedProxies: string[]) => isLoopback(forwardedIp(req, trustedProxies));

/** The cap on every route; register it before the routes. */
export async function registerRateLimit(app: FastifyInstance, trustedProxies: string[]) {
  await app.register(rateLimit, {
    global: true,
    max: REQUESTS_PER_MINUTE,
    timeWindow: 60_000,
    keyGenerator: (req) => clientIp(req, trustedProxies),
    allowList: (req) => local(req, trustedProxies),
  });
}

/** Bad bearer tokens per address, for /api and /mcp. */
export class BadTokens {
  private limiter = new LoginLimiter(FREE_BAD_TOKENS);
  private trustedProxies: string[];

  constructor(trustedProxies: string[]) {
    this.trustedProxies = trustedProxies;
  }

  /** Refuses (429) a request with a bearer token from an address that must still wait; true when it did. */
  refused(req: FastifyRequest, reply: FastifyReply): boolean {
    if (!bearer(req) || local(req, this.trustedProxies)) return false;
    const ip = clientIp(req, this.trustedProxies);
    const wait = this.limiter.wait(ip);
    if (!wait) return false;
    console.warn(`token refused from ${ip}: too many bad tokens, ${wait}s to wait`);
    void reply.status(429).header('retry-after', String(wait)).send({ error: `Too many bad tokens. Try again in ${wait} seconds.` });
    return true;
  }

  /** After the token was checked: `ok` false counts a failure for the address. */
  checked(req: FastifyRequest, ok: boolean) {
    if (!bearer(req) || local(req, this.trustedProxies)) return;
    const ip = clientIp(req, this.trustedProxies);
    if (ok) this.limiter.succeeded(ip);
    else this.limiter.failed(ip);
  }
}

const bearer = (req: Req) => /^Bearer \S+$/.test(String(req.headers.authorization ?? ''));
