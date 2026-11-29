import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { COOKIE, LoginLimiter } from '../auth.ts';
import { DEVICE_COOKIE, deviceName } from '../devices.ts';
import { SCOPES, clientIp, isLoopback, type Scope } from '../access.ts';
import { HttpError, type Ctx } from './ctx.ts';
import { getModelDefaults, setModelDefaults } from '../modelDefaults.ts';
import { modelDefaults } from '../../shared/types.ts';

export function authRoutes(app: FastifyInstance, { auth, access, cfg, notifier, hub, github, store, devices, users, secretKeyFile, version }: Ctx) {
  const db = store.db;
  const passwordSet = !!(cfg.appPassword || cfg.appPasswordHash);
  /** Where the password login may be used: anywhere in password mode; only from this machine behind a proxy. */
  const passwordHere = (req: { socket: { remoteAddress?: string } }) => passwordSet && (cfg.authMode === 'password' || isLoopback(req.socket.remoteAddress));
  const limiter = new LoginLimiter();

  app.post('/api/login', async (req, reply) => {
    if (!passwordHere(req)) throw new HttpError(403, 'Sign in through the proxy.');
    const ip = clientIp(req, cfg.trustedProxies);
    // the limit comes first: a waiting address gets no password check at all (DISP-71)
    const wait = limiter.wait(ip);
    if (wait) {
      console.warn(`login refused from ${ip}: too many wrong passwords, ${wait}s to wait`);
      reply.header('retry-after', String(wait));
      throw new HttpError(429, `Too many wrong passwords. Try again in ${wait > 90 ? `${Math.ceil(wait / 60)} minutes` : `${wait} seconds`}.`);
    }
    const { password } = z.object({ password: z.string() }).parse(req.body);
    // counted before the check (DISP-201): a scrypt hash takes a while, and parallel guesses that all
    // passed wait() before any of them failed would each get a check. A right password clears it again
    limiter.failed(ip);
    if (!(await auth.checkPassword(password))) {
      console.warn(`login failed from ${ip}: wrong password`);
      await new Promise((r) => setTimeout(r, 500));
      throw new HttpError(401, 'Wrong password');
    }
    limiter.succeeded(ip);
    auth.issueCookie(reply, deviceName(req.headers['user-agent']));
    return { ok: true };
  });
  app.post('/api/logout', async (req, reply) => {
    // the password session's row goes, so the cookie is good for nothing afterwards
    const session = auth.session(req);
    if (session) auth.revoke(session.id);
    reply.clearCookie(COOKIE, { path: '/' });
    // signing out on a paired device ends that device's session
    const device = access.device(req);
    if (device) devices.revoke(device.id);
    if (req.cookies[DEVICE_COOKIE]) reply.clearCookie(DEVICE_COOKIE, { path: '/' });
    return { ok: true };
  });
  app.get('/api/me', async (req, reply) => {
    const user = access.browserUser(req);
    // a revoked or expired device cookie: clear it, so the app offers pairing again
    if (req.cookies[DEVICE_COOKIE] && !access.device(req)) reply.clearCookie(DEVICE_COOKIE, { path: '/' });
    return {
      authed: !!user,
      user,
      is_owner: users.isOwner(user),
      install_owner: user ? users.installOwner : null,
      /** the install owner: the key file Dispatch made for stored GitHub tokens (null: DISPATCH_SECRET_KEY is set) */
      secret_key_file: users.isOwner(user) ? secretKeyFile : null,
      auth_mode: cfg.authMode,
      auth_disabled: cfg.authMode === 'off',
      /** the password form makes sense here (else: sign in through the proxy) */
      password_login: passwordHere(req),
      vapid_public_key: notifier.publicKey,
      /** the zone schedule times are in, also for a project's first schedule (DISP-190) */
      time_zone: user ? Intl.DateTimeFormat().resolvedOptions().timeZone : null,
      /** the commit the server runs, for a new worker to check out (DISP-248) */
      server_sha: user ? version.sha : null,
    };
  });
  app.get('/api/settings', async () => ({ github: cfg.githubAccounts.length > 0, legacy_token: access.hasLegacyToken(), auth_mode: cfg.authMode }));

  // ---------- password sessions (Settings → Signed-in browsers) ----------
  // every password session is the install owner's, so only the owner (or a device of theirs) manages them
  const ownerOnly = (req: FastifyRequest) => {
    if (!users.isOwner(req.principal!.user)) throw new HttpError(403, `Password sessions are the install owner's (${users.installOwner}).`);
  };
  app.get('/api/logins', async (req) => {
    ownerOnly(req);
    const current = auth.session(req)?.id ?? null;
    return auth.sessions().map((s) => ({ ...s, current: s.id === current }));
  });
  app.delete('/api/logins/:id', async (req, reply) => {
    ownerOnly(req);
    const id = Number((req.params as { id: string }).id);
    if (!auth.revoke(id)) throw new HttpError(404, 'Session not found');
    if (auth.session(req) === null && req.cookies[COOKIE]) reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true };
  });
  /** sign out everywhere: every password session, this one too */
  app.delete('/api/logins', async (req, reply) => {
    ownerOnly(req);
    const signed_out = auth.revokeAll();
    if (req.cookies[COOKIE]) reply.clearCookie(COOKIE, { path: '/' });
    return { ok: true, signed_out };
  });

  // ---------- named personal tokens (a signed-in person only, never a token) ----------
  /** A token's scopes as asked for: admin only for the install owner; tracker brings read. */
  const tokenScopes = (asked: Scope[], user: string): Scope[] => {
    if (asked.includes('admin') && !users.isOwner(user)) throw new HttpError(400, `Only the install owner (${users.installOwner}) can make a token with the admin scope.`);
    return [...new Set<Scope>(asked.includes('tracker') ? [...asked, 'read'] : asked)];
  };
  // each person manages their own; the install owner sees and revokes all
  const mine = (req: FastifyRequest) => users.manages(req.principal!.user);
  app.get('/api/tokens', async (req) => access.tokens(mine(req)));
  app.post('/api/tokens', async (req) => {
    const user = req.principal!.user!;
    // a token outlives Unpair: a paired device makes none, as it pairs no more devices (DISP-237)
    if (access.browserUser(req, { devices: false }) !== user) throw new HttpError(403, 'Make tokens from a signed-in browser, not from a paired device.');
    const b = z.object({
      name: z.string().trim().min(1).max(60),
      scopes: z.array(z.enum(SCOPES)).min(1).default(['tracker']),
      expires_days: z.number().int().min(1).max(3650).nullable().default(null),
    }).parse(req.body);
    const scopes = tokenScopes(b.scopes, user);
    const expires = b.expires_days ? new Date(Date.now() + b.expires_days * 86_400_000).toISOString() : null;
    return access.createToken(b.name, scopes, expires, user);
  });
  // narrowing keeps the token working for what it may still do; widening is a new grant, so as for making one (DISP-272)
  app.patch('/api/tokens/:id', async (req) => {
    const id = Number((req.params as { id: string }).id);
    const user = req.principal!.user!;
    const token = access.tokens(mine(req)).find((t) => t.id === id && !t.revoked_at);
    if (!token) throw new HttpError(404, 'Token not found');
    const scopes = tokenScopes(z.object({ scopes: z.array(z.enum(SCOPES)).min(1) }).parse(req.body).scopes, user);
    const widens = scopes.some((sc) => !token.scopes.includes(sc));
    if (widens && access.browserUser(req, { devices: false }) !== user) throw new HttpError(403, 'Give a token more scopes from a signed-in browser, not from a paired device.');
    return access.setTokenScopes(id, scopes, user);
  });
  app.delete('/api/tokens/:id', async (req) => {
    const id = (req.params as { id: string }).id;
    const user = mine(req);
    if (id === 'legacy') {
      if (user !== undefined) throw new HttpError(403, `Only the install owner (${users.installOwner}) can retire the legacy token.`);
      access.retireLegacyToken();
    } else {
      if (!access.tokens(user).some((t) => t.id === Number(id))) throw new HttpError(404, 'Token not found');
      access.revokeToken(Number(id));
    }
    return { ok: true };
  });

  /** Accounts by name and status only: credentials stay in the server's and worker's env. */
  app.get('/api/accounts', async () => ({
    claude: hub.claudeAccounts(),
    github: await github.accountsInfo(),
    assistant_claude_account: db.setting('assistant_claude_account') ?? null,
  }));

  /** What a session on 'default' runs on, on every worker (DISP-117). */
  app.get('/api/settings/model', async () => getModelDefaults(db));
  app.put('/api/settings/model', async (req) => setModelDefaults(db, modelDefaults.partial().parse(req.body)));

  app.patch('/api/settings', async (req) => {
    const { assistant_claude_account } = z.object({ assistant_claude_account: z.string().nullable() }).parse(req.body);
    const known = hub.claudeAccounts().map((a) => a.name);
    if (assistant_claude_account && known.length && !known.includes(assistant_claude_account)) throw new HttpError(400, `Unknown Claude account "${assistant_claude_account}"`);
    if (assistant_claude_account) db.setSetting('assistant_claude_account', assistant_claude_account);
    else db.run("DELETE FROM settings WHERE key = 'assistant_claude_account'");
    return { assistant_claude_account };
  });
}
