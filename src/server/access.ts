// Who is asking, and what they may do.
//
// A request is made by a signed-in user (password cookie, or a trusted proxy's user header), by a
// named personal token, or by an OAuth client (MCP). Every /api route needs one scope:
//   read     read anything
//   tracker  items, comments, sources, images
//   sessions start, steer and merge agent work (runs code on this machine)
//   admin    projects, repos, settings
// Users have every scope. Tokens have the scopes they were made with, but only `remoteTokenScopes`
// (read + tracker by default) when the request does not come from `tokenFullAccessFrom` (this
// machine by default, DISP-273), so a leaked token can never start agents from outside.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isIP } from 'node:net';
import type { FastifyRequest } from 'fastify';
import type { Auth } from './auth.ts';
import type { Config } from './config.ts';
import { now, type Db } from './db.ts';
import { DEVICE_COOKIE, type Devices } from './devices.ts';
import { isRemovedUser } from './identity.ts';
import type { Users } from './users.ts';

export const SCOPES = ['read', 'tracker', 'sessions', 'admin'] as const;
export type Scope = (typeof SCOPES)[number];

/** `public`: no sign-in; `user`: a signed-in person only (no token or OAuth client), e.g. making tokens. */
export type RouteAccess = Scope | 'public' | 'user';

/** Every /api route and what it needs. A test checks that no route is missing. */
export const ROUTE_ACCESS: Record<string, RouteAccess> = {
  'POST /api/login': 'public',
  'POST /api/logout': 'public',
  'GET /api/me': 'public',

  'GET /api/inbox': 'read',
  'GET /api/orchestrations': 'read',
  'GET /api/plan-records': 'read',
  'GET /api/plan-records/:id': 'read',
  'GET /api/orchestrations/:id': 'read',
  'GET /api/stream': 'read',
  'GET /api/worker': 'read',
  'GET /api/accounts': 'read',
  'GET /api/costs': 'read',
  'GET /api/projects': 'read',
  'GET /api/projects/:key': 'read',
  'GET /api/projects/:key/items': 'read',
  'GET /api/projects/:key/items/gone': 'read',
  'GET /api/projects/:key/facets': 'read',
  'GET /api/projects/:key/costs': 'read',
  'GET /api/projects/:key/file': 'read',
  'GET /api/projects/:key/sources': 'read',
  'GET /api/projects/:key/releases': 'read',
  'GET /api/projects/:key/releases/proposal': 'read',
  'GET /api/projects/:key/schedules': 'read',
  'GET /api/run-kinds': 'read',
  'GET /api/projects/:key/github-access': 'read',
  'GET /api/items/:id': 'read',
  'GET /api/items/by-key/:key': 'read',
  'GET /api/items/:id/discuss': 'read',
  'GET /api/images/:id/:name': 'read',
  'GET /api/sources/:id': 'read',
  'GET /api/sessions': 'read',
  'GET /api/sessions/search': 'read',
  'GET /api/sessions/:id': 'read',
  'GET /api/sessions/:id/attachments/:name': 'read',
  'GET /api/prs/:id': 'read',
  'GET /api/projects/:key/prs': 'read',
  'GET /api/projects/:key/github-check': 'read',
  'GET /api/assistant': 'read',
  'GET /api/manual-tests': 'read',
  'GET /api/sessions/:id/manual-tests': 'read',
  'GET /api/sessions/:id/pages': 'read',
  'GET /api/page-versions/:id/content': 'read',

  'POST /api/projects/:key/items': 'tracker',
  'PATCH /api/items/:id': 'tracker',
  'DELETE /api/items/:id': 'tracker',
  'POST /api/items/:id/comments': 'tracker',
  'POST /api/items/:id/images': 'tracker',
  'DELETE /api/images/:id': 'tracker',
  'POST /api/projects/:key/sources': 'tracker',
  'PATCH /api/sources/:id': 'tracker',
  'POST /api/sources/:id/items': 'tracker',

  'POST /api/projects/:key/batches': 'sessions',
  'POST /api/projects/:key/planner': 'sessions',
  'POST /api/projects/:key/github-check': 'sessions',
  // schedules start agent work on their own
  'POST /api/projects/:key/schedules': 'sessions',
  'PATCH /api/schedules/:id': 'sessions',
  'DELETE /api/schedules/:id': 'sessions',
  'POST /api/schedules/:id/run': 'sessions',
  // an orchestration starts agent work on its own, as its plan says
  'POST /api/orchestrations': 'sessions',
  'POST /api/plans': 'sessions',
  'PATCH /api/plan-records/:id': 'sessions',
  'POST /api/plan-records/:id/phases': 'sessions',
  'PATCH /api/plan-records/:id/phases/:phaseId': 'sessions',
  'POST /api/plan-records/:id/phases/:phaseId/notes': 'sessions',
  'POST /api/plan-records/:id/phases/:phaseId/status': 'sessions',
  'POST /api/plan-records/:id/phases/:phaseId/later': 'sessions',
  'POST /api/plan-records/:id/phases/:phaseId/end': 'sessions',
  'PATCH /api/phase-notes/:id': 'sessions',
  'POST /api/phase-removals/:id': 'sessions',
  'POST /api/phase-changes/:id': 'sessions',
  'POST /api/plan-records/:id/finish': 'sessions',
  'POST /api/plan-records/:id/documents': 'sessions',
  'POST /api/plan-finishes/:id/create': 'sessions',
  'POST /api/plan-finishes/:id/take': 'sessions',
  'DELETE /api/plan-finishes/:id': 'sessions',
  'POST /api/page-versions/:id/comments': 'sessions',
  'PATCH /api/page-comments/:id': 'sessions',
  'DELETE /api/page-comments/:id': 'sessions',
  'POST /api/sessions/:id/page-comments/send': 'sessions',
  'PATCH /api/orchestrations/:id': 'sessions',
  'POST /api/orchestrations/:id/approve': 'sessions',
  'POST /api/orchestrations/:id/decline': 'sessions',
  'POST /api/orchestrations/:id/pause': 'sessions',
  'POST /api/orchestrations/:id/resume': 'sessions',
  'POST /api/orchestrations/:id/stop': 'sessions',
  'POST /api/orchestration-steps/:id/skip': 'sessions',
  'POST /api/orchestration-steps/:id/retry': 'sessions',
  'POST /api/orchestration-steps/:id/worker': 'sessions',
  'POST /api/projects/:key/releases': 'sessions',
  'POST /api/assistant/messages': 'sessions',
  'POST /api/assistant/new': 'sessions',
  'POST /api/assistant/read': 'read', // only moves the read point of the chat
  'POST /api/items/:id/discuss': 'sessions',
  'POST /api/items/:id/discuss/new': 'sessions',
  'POST /api/inputs/:id/answer': 'sessions',
  'POST /api/inputs/:id/overrule': 'sessions',
  'POST /api/sessions/:id/messages': 'sessions',
  'POST /api/chat-images': 'sessions',
  'POST /api/sessions/:id/interrupt': 'sessions',
  'POST /api/sessions/:id/finish': 'sessions',
  'POST /api/sessions/:id/start-now': 'sessions',
  'POST /api/sessions/:id/pause': 'sessions',
  'POST /api/sessions/:id/move': 'sessions',
  'POST /api/sessions/:id/retry-login': 'sessions',
  'POST /api/sessions/:id/ignore': 'sessions',
  'POST /api/sessions/:id/discuss-failure': 'sessions',
  'POST /api/sessions/:id/retry': 'sessions',
  'POST /api/sessions/:id/resume': 'sessions',
  'POST /api/sessions/:id/sync-prs': 'sessions',
  'POST /api/sessions/:id/prs': 'sessions',
  'POST /api/sessions/:id/accept-items': 'sessions',
  'POST /api/sessions/:id/apply-update': 'sessions',
  'POST /api/sessions/:id/dismiss-proposal': 'sessions',
  // manual tests are their session's (DISP-314); failing one writes to it
  'POST /api/sessions/:id/manual-tests': 'sessions',
  'POST /api/sessions/:id/finalize': 'sessions',
  'PATCH /api/manual-tests/:id': 'sessions',
  'DELETE /api/manual-tests/:id': 'sessions',
  'POST /api/manual-tests/:id/fail': 'sessions',
  'POST /api/prs/:id/merge': 'sessions',
  'POST /api/prs/:id/approve': 'sessions',
  'POST /api/projects/:key/prs/sync': 'sessions',
  'POST /api/prs/:id/github-pr': 'sessions',
  'POST /api/prs/:id/resolve-conflicts': 'sessions',
  'POST /api/cleanup': 'sessions',
  'POST /api/cleanup/check': 'sessions',

  'POST /api/projects': 'admin',
  'PATCH /api/projects/:key': 'admin',
  'POST /api/projects/:key/disable': 'admin',
  'POST /api/projects/:key/enable': 'admin',
  'POST /api/projects/:key/repos': 'admin',
  'PATCH /api/repos/:id': 'admin',
  'DELETE /api/repos/:id': 'admin',
  'GET /api/settings': 'admin',
  'PATCH /api/settings': 'admin',
  // Dispatch's own updates (DISP-112): they change the code that runs
  'GET /api/update': 'admin',
  'PUT /api/update/settings': 'admin',
  'POST /api/update/check': 'admin',
  'POST /api/update/start': 'admin',
  'POST /api/update/cancel': 'admin',

  // notifications: a person's own devices (DISP-65), never a token's
  'GET /api/push/devices': 'user',
  'POST /api/push/subscribe': 'user',
  'POST /api/push/unsubscribe': 'user',
  'POST /api/push/presence': 'user',
  'POST /api/push/keep-only': 'user',
  'POST /api/push/test': 'user',
  'GET /api/notices': 'read',
  'GET /api/tokens': 'user',
  'POST /api/tokens': 'user',
  'PATCH /api/tokens/:id': 'user',
  'DELETE /api/tokens/:id': 'user',
  'GET /api/workers': 'read',
  'POST /api/workers': 'user',
  'PATCH /api/workers/:id': 'user',
  'DELETE /api/workers/:id': 'user',
  'POST /api/workers/:id/claude-accounts/:name/check': 'user',
  'PUT /api/settings/default-worker': 'user',
  'GET /api/settings/orchestrator': 'user',
  'PUT /api/settings/orchestrator': 'user',
  // the model of your own Assistant chat (DISP-315)
  'GET /api/assistant/model': 'user',
  'PUT /api/assistant/model': 'user',
  // the server's default model (DISP-117): everyone sees it, the install owner sets it
  'GET /api/settings/model': 'user',
  'PUT /api/settings/model': 'admin',
  // a local repo's copy on a worker: the install owner, or the worker's owner (the route checks)
  'PUT /api/repos/:id/placements/:workerId': 'user',
  'DELETE /api/repos/:id/placements/:workerId': 'user',
  // pairing a phone: it asks and polls before it is signed in; a person approves (not a device: see the route)
  'POST /api/devices/pair': 'public',
  'GET /api/devices/pair/:pairId': 'public',
  'POST /api/devices/approve': 'user',
  'GET /api/devices': 'user',
  'DELETE /api/devices/:id': 'user',
  // password sessions: all are the install owner's (a signed-in person, so the owner or a device of theirs)
  'GET /api/logins': 'user',
  'DELETE /api/logins/:id': 'user',
  'DELETE /api/logins': 'user',
  'GET /api/oauth/grants': 'user',
  'DELETE /api/oauth/grants/:id': 'user',
  // your own GitHub connection (a person's, never a token's)
  'GET /api/me/github': 'user',
  'PUT /api/me/github': 'user',
  'DELETE /api/me/github': 'user',
  'GET /api/github/oauth/start': 'user',
  'GET /api/github/oauth/callback': 'user',
};

export interface Principal {
  kind: 'user' | 'token' | 'oauth';
  /** user name, token name or OAuth client name */
  name: string;
  scopes: Set<Scope>;
  /** the request came from this machine (not through the proxy or the LAN) */
  local: boolean;
  token_id?: number;
  /** the person acting: the user, or whoever made the token or approved the OAuth client; null for the legacy token */
  user: string | null;
  /** the single API token from before named tokens (it acts for the install) */
  legacy?: boolean;
  /** a token from an address in TOKEN_FULL_ACCESS_FROM: it has all its scopes here (DISP-273) */
  full?: boolean;
}

/** Who did something, for the record: a user name, "token ci", "OAuth Claude Code". */
export function principalName(who: Principal | undefined): string {
  if (!who) return 'you';
  return who.kind === 'user' ? who.name : `${who.kind === 'token' ? 'token' : 'OAuth'} ${who.name}`;
}

export interface ApiToken {
  id: number;
  name: string;
  prefix: string;
  scopes: Scope[];
  /** who made it */
  user: string | null;
  created_at: string;
  expires_at: string | null;
  last_used_at: string | null;
  revoked_at: string | null;
  /** its scopes changed after it was made (DISP-272), oldest first */
  changes: { user: string | null; from: Scope[]; to: Scope[]; at: string }[];
}

export const sha256 = (s: string) => createHash('sha256').update(s).digest('hex');

/** Constant-time string compare; lengths in bytes, so a non-ASCII guess is a plain mismatch, not a throw. */
export function safeEqual(a: string, b: string): boolean {
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

// ---------- addresses ----------

/** IPv4-mapped IPv6 ("::ffff:1.2.3.4") as plain IPv4. */
export function plainIp(ip: string | undefined): string {
  return (ip ?? '').replace(/^::ffff:(?=\d+\.\d+\.\d+\.\d+$)/, '');
}

export function isLoopback(ip: string | undefined) {
  const p = plainIp(ip);
  return p === '::1' || /^127\./.test(p);
}

const v4 = (ip: string) => ip.split('.').reduce((n, o) => (n << 8) + Number(o), 0) >>> 0;

/** Is `ip` one of `list` (single addresses or IPv4 CIDRs)? */
export function ipInList(ip: string | undefined, list: string[]) {
  const p = plainIp(ip);
  return list.some((entry) => {
    const [base, bits] = entry.split('/');
    if (bits === undefined) return plainIp(base) === p;
    if (isIP(base) !== 4 || isIP(p) !== 4) return false;
    const mask = Number(bits) === 0 ? 0 : (~0 << (32 - Number(bits))) >>> 0;
    return (v4(base) & mask) === (v4(p) & mask);
  });
}

/**
 * The /64 an IPv6 address is in, e.g. "2001:db8:0:1::/64": one home or VPS line has a whole /64, so
 * its addresses count as one client (DISP-189). IPv4 (also IPv4-mapped IPv6) and anything else: as is.
 */
export function clientKey(ip: string): string {
  const p = plainIp(ip).split('%')[0];
  if (isIP(p) !== 6) return p;
  const groups = (part: string) => (part ? part.split(':').flatMap((g) => (g.includes('.') ? ['0', '0'] : [g])) : []);
  const [head, tail] = p.split('::');
  const all = tail === undefined ? groups(head) : [...groups(head), ...Array(8 - groups(head).length - groups(tail).length).fill('0'), ...groups(tail)];
  return `${all.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}

/**
 * The client the login limiter and the pairing limit count (DISP-136, DISP-155): behind a proxy on
 * this machine or in TRUSTED_PROXIES, the client's own, the last X-Forwarded-For entry no trusted
 * proxy added. An IPv6 client is its /64 (see clientKey).
 */
export function clientIp(req: Pick<FastifyRequest, 'socket' | 'headers'>, trustedProxies: string[]) {
  return clientKey(forwardedIp(req, trustedProxies));
}

/** The client's own address behind trusted proxies, as clientIp finds it, but the address itself (not its /64). */
export function forwardedIp(req: Pick<FastifyRequest, 'socket' | 'headers'>, trustedProxies: string[]) {
  const ip = req.socket.remoteAddress ?? 'unknown';
  const trusted = (a: string) => isLoopback(a) || ipInList(a, trustedProxies);
  if (!trusted(ip)) return ip;
  // some proxies add the port: "1.2.3.4:5678", "[2001:db8::1]:443"
  const noPort = (h: string) => h.match(/^\[(.+)\](?::\d+)?$/)?.[1] ?? h.replace(/^(\d+\.\d+\.\d+\.\d+):\d+$/, '$1');
  const hops = String(req.headers['x-forwarded-for'] ?? '').split(',').map((h) => noPort(h.trim())).filter(Boolean);
  while (hops.length > 1 && trusted(hops.at(-1)!)) hops.pop();
  return hops.at(-1) ?? ip;
}

// ---------- browsers ----------

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

/**
 * May a browser's request change something? Only from Dispatch's own origin. A page on another
 * site (also a sibling subdomain, which shares a domain-wide SSO cookie) can send the cookie along
 * but cannot forge these headers: `Sec-Fetch-Site` where the browser sends it, else `Origin`,
 * which must name the host asked for. Neither header: not a browser (curl, a script); the scopes
 * decide. Reads are not changes.
 */
export function fromOwnOrigin(req: Pick<FastifyRequest, 'method' | 'headers'>): boolean {
  if (SAFE_METHODS.has(req.method)) return true;
  const site = req.headers['sec-fetch-site'];
  if (site) return site === 'same-origin' || site === 'none';
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

// ---------- access ----------

export class Access {
  private cfg: Config;
  private db: Db;
  private auth: Auth;
  private devices: Devices;
  private users: Pick<Users, 'installOwner' | 'adopt'>;

  constructor(cfg: Config, db: Db, auth: Auth, devices: Devices, users: Pick<Users, 'installOwner' | 'adopt'>) {
    this.cfg = cfg;
    this.db = db;
    this.auth = auth;
    this.devices = devices;
    this.users = users;
  }

  /** the install owner now (it may be adopted after start: users.ts) */
  get installOwner(): string {
    return this.users.installOwner;
  }

  /** The paired device this request comes from (its cookie), or null. */
  device(req: FastifyRequest) {
    return this.devices.find(req.cookies?.[DEVICE_COOKIE]);
  }

  private from(req: FastifyRequest) {
    const ip = req.socket.remoteAddress;
    let proxy = ipInList(ip, this.cfg.trustedProxies);
    if (proxy && this.cfg.proxySecret) {
      // the proxy's host is shared (other containers have its address): the proxy proves itself
      proxy = safeEqual(String(req.headers[this.cfg.proxySecretHeader] ?? ''), this.cfg.proxySecret);
    }
    const local = isLoopback(ip);
    // a forwarded address only from this machine or a proxy that proved itself
    const client = local || proxy ? forwardedIp(req, this.cfg.trustedProxies) : ip;
    return { local, proxy, full: ipInList(client, this.cfg.tokenFullAccessFrom) };
  }

  /**
   * Proxy mode turns away anything that is neither from this machine nor from the proxy, for every
   * path (app, API, worker socket): the port must not be a way around the proxy's sign-in.
   */
  refused(req: FastifyRequest): boolean {
    if (this.cfg.authMode !== 'proxy') return false;
    const f = this.from(req);
    return !f.local && !f.proxy;
  }

  /**
   * A person signed in through the browser, or null. Tokens and OAuth clients are not people. A paired
   * device counts as the person who approved it, unless `devices` is false (pairing more devices).
   */
  browserUser(req: FastifyRequest, { devices = true } = {}): string | null {
    if (this.cfg.authMode === 'off') return this.installOwner;
    const f = this.from(req);
    const paired = () => {
      const user = devices ? this.device(req)?.user ?? null : null;
      // a person taken off AUTH_USERS loses their paired devices too (DISP-132)
      return isRemovedUser(this.cfg.authUsers, user) ? null : user;
    };
    if (this.cfg.authMode === 'proxy') {
      if (f.proxy) {
        // A device cookie means the proxy let the request through on that cookie, around its
        // sign-in: a user header on it is the client's own, not the SSO's. Only the device counts.
        if (req.cookies?.[DEVICE_COOKIE]) return paired();
        const user = String(req.headers[this.cfg.authHeader] ?? '').trim();
        if (!user) return null;
        if (isRemovedUser(this.cfg.authUsers, user)) return null;
        this.users.adopt(user);
        return user;
      }
      // the password login is the way in from this machine when the proxy is down
      if (!f.local) return null;
      if (!this.cfg.appPassword && !this.cfg.appPasswordHash) return paired();
    }
    return this.auth.hasSessionCookie(req) ? this.installOwner : paired();
  }

  /** Who is making this request, or null (not signed in, or a bad token). */
  principal(req: FastifyRequest): Principal | null {
    const { local, full } = this.from(req);
    const bearer = req.headers.authorization?.match(/^Bearer (\S+)$/)?.[1];
    if (bearer) return this.tokenPrincipal(bearer, local, full);
    const user = this.browserUser(req);
    return user ? { kind: 'user', name: user, scopes: new Set(SCOPES), local, user } : null;
  }

  /** `full`: the request comes from an address in tokenFullAccessFrom */
  private limit(scopes: Scope[], full: boolean): Set<Scope> {
    return new Set(full ? scopes : scopes.filter((s) => this.cfg.remoteTokenScopes.includes(s)));
  }

  private tokenPrincipal(secret: string, local: boolean, full: boolean): Principal | null {
    // the single token from before named tokens: kept working until it is retired in Settings
    const legacy = this.db.setting('api_token');
    if (legacy && safeEqual(secret, legacy)) {
      return { kind: 'token', name: 'legacy API token', scopes: this.limit([...SCOPES], full), local, full, user: null, legacy: true };
    }
    const row = this.db.get<{ id: number; name: string; scopes: string; user: string | null; expires_at: string | null; revoked_at: string | null }>(
      'SELECT id, name, scopes, user, expires_at, revoked_at FROM api_tokens WHERE hash = ?', sha256(secret),
    );
    if (!row || row.revoked_at || (row.expires_at && row.expires_at < now())) return null;
    if (isRemovedUser(this.cfg.authUsers, row.user)) return null;
    this.db.run('UPDATE api_tokens SET last_used_at = ? WHERE id = ?', now(), row.id);
    return { kind: 'token', name: row.name, scopes: this.limit(JSON.parse(row.scopes), full), local, full, token_id: row.id, user: row.user };
  }

  // ---------- named tokens ----------

  /** All tokens, or only those `user` made. */
  tokens(user?: string): ApiToken[] {
    const rows = user === undefined
      ? this.db.all<Record<string, unknown>>('SELECT * FROM api_tokens ORDER BY id DESC')
      : this.db.all<Record<string, unknown>>('SELECT * FROM api_tokens WHERE user = ? ORDER BY id DESC', user);
    return rows.map((r) => ({
      id: Number(r.id), name: String(r.name), prefix: String(r.prefix), scopes: JSON.parse(String(r.scopes)), user: (r.user as string | null) ?? null,
      created_at: String(r.created_at), expires_at: (r.expires_at as string | null) ?? null,
      last_used_at: (r.last_used_at as string | null) ?? null, revoked_at: (r.revoked_at as string | null) ?? null,
      changes: this.db.all<{ user: string | null; from_scopes: string; to_scopes: string; at: string }>('SELECT user, from_scopes, to_scopes, at FROM api_token_changes WHERE token_id = ? ORDER BY id', Number(r.id))
        .map((c) => ({ user: c.user, from: JSON.parse(c.from_scopes), to: JSON.parse(c.to_scopes), at: c.at })),
    }));
  }

  /** New scopes for a token, kept with its secret; the next request with it gets them (DISP-272). */
  setTokenScopes(id: number, scopes: Scope[], by: string) {
    this.db.tx(() => {
      const old = this.db.get<{ scopes: string }>('SELECT scopes FROM api_tokens WHERE id = ?', id)!.scopes;
      this.db.run('UPDATE api_tokens SET scopes = ? WHERE id = ?', JSON.stringify(scopes), id);
      this.db.run('INSERT INTO api_token_changes (token_id, user, from_scopes, to_scopes) VALUES (?, ?, ?, ?)', id, by, old, JSON.stringify(scopes));
    });
    return this.tokens().find((t) => t.id === id)!;
  }

  /** A new token; its secret is returned this once and only its hash is kept. */
  createToken(name: string, scopes: Scope[], expiresAt: string | null, user: string): { token: ApiToken; secret: string } {
    const secret = `dsp_${randomBytes(32).toString('base64url')}`;
    const { lastId } = this.db.run(
      'INSERT INTO api_tokens (name, prefix, hash, scopes, expires_at, user) VALUES (?, ?, ?, ?, ?, ?)',
      name, secret.slice(0, 10), sha256(secret), JSON.stringify(scopes), expiresAt, user,
    );
    return { token: this.tokens().find((t) => t.id === Number(lastId))!, secret };
  }

  revokeToken(id: number) {
    this.db.run('UPDATE api_tokens SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', now(), id);
  }

  hasLegacyToken() {
    return !!this.db.setting('api_token');
  }

  retireLegacyToken() {
    this.db.run("DELETE FROM settings WHERE key = 'api_token'");
  }
}
