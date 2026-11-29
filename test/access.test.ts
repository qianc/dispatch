import { describe, expect, it } from 'vitest';
import { ROUTE_ACCESS, ipInList, isLoopback } from '../src/server/access.ts';
import { startServer } from './helpers.ts';

const LAN = '192.168.1.50';
const PROXY = '10.9.9.9';

describe('access rules', () => {
  it('every /api route has an access rule', async () => {
    const s = await startServer({ DISABLE_AUTH: '', APP_PASSWORD: 'pw' });
    const api = s.routes.filter((r) => / \/api\//.test(r) && !r.startsWith('HEAD ') && !r.startsWith('OPTIONS '));
    expect(api.length).toBeGreaterThan(50);
    expect(api.filter((r) => !(r in ROUTE_ACCESS))).toEqual([]);
    await s.app.close();
  });

  it('matches addresses and ranges', () => {
    expect(isLoopback('127.0.0.1')).toBe(true);
    expect(isLoopback('::ffff:127.0.0.1')).toBe(true);
    expect(isLoopback('::1')).toBe(true);
    expect(isLoopback('192.168.1.5')).toBe(false);
    expect(ipInList('::ffff:10.0.31.4', ['10.0.31.0/28'])).toBe(true);
    expect(ipInList('10.0.31.20', ['10.0.31.0/28'])).toBe(false);
    expect(ipInList('192.0.2.10', ['192.0.2.10'])).toBe(true);
    expect(ipInList('192.0.2.11', ['192.0.2.10'])).toBe(false);
  });
});

describe('tokens', () => {
  it('a token does what its scopes allow; from another machine only read and tracker', async () => {
    const s = await startServer({ DISABLE_AUTH: '', APP_PASSWORD: 'pw' });
    try {
      const login = await s.app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      await s.app.inject({ method: 'POST', url: '/api/projects', headers: { cookie }, payload: { key: 'TK', name: 'Tokens' } });
      const tracker = s.ctx.access.createToken('skill', ['tracker', 'read'], null, s.ctx.cfg.installOwner).secret;
      const full = s.ctx.access.createToken('everything', ['read', 'tracker', 'sessions', 'admin'], null, s.ctx.cfg.installOwner).secret;
      const call = (method: string, url: string, token: string, remoteAddress = '127.0.0.1', payload?: object) =>
        s.app.inject({ method: method as 'GET', url, remoteAddress, headers: { authorization: `Bearer ${token}` }, payload });

      // tracker: items yes, agents and settings no
      expect((await call('POST', '/api/projects/TK/items', tracker, '127.0.0.1', { title: 'From a skill' })).statusCode).toBe(200);
      expect((await call('POST', '/api/projects/TK/batches', tracker, '127.0.0.1', { prompt: 'x' })).statusCode).toBe(403);
      expect((await call('GET', '/api/settings', tracker)).statusCode).toBe(403);
      // a full token from this machine can do it all...
      expect((await call('GET', '/api/settings', full)).statusCode).toBe(200);
      // ...but from another machine it is cut back to read + tracker
      expect((await call('GET', '/api/settings', full, LAN)).statusCode).toBe(403);
      const r = await call('POST', '/api/projects/TK/batches', full, LAN, { prompt: 'x' });
      expect(r.statusCode).toBe(403);
      expect(r.json().error).toMatch(/limited to read and tracker/);
      expect((await call('POST', '/api/projects/TK/items', full, LAN, { title: 'Remote item' })).statusCode).toBe(200);
      // tokens never make tokens, even from this machine
      expect((await call('POST', '/api/tokens', full, '127.0.0.1', { name: 'x' })).statusCode).toBe(403);
      // a person can, and only the hash is kept
      const made = await s.app.inject({ method: 'POST', url: '/api/tokens', headers: { cookie }, payload: { name: 'laptop' } });
      expect(made.json()).toMatchObject({ token: { name: 'laptop', scopes: ['tracker', 'read'] }, secret: expect.stringMatching(/^dsp_/) });
      expect(JSON.stringify(s.ctx.store.db.all('SELECT * FROM api_tokens'))).not.toContain(made.json().secret);
      // revoked and expired tokens stop working
      await s.app.inject({ method: 'DELETE', url: `/api/tokens/${made.json().token.id}`, headers: { cookie } });
      expect((await call('GET', '/api/projects', made.json().secret)).statusCode).toBe(401);
      const old = s.ctx.access.createToken('old', ['read'], new Date(Date.now() - 1000).toISOString(), s.ctx.cfg.installOwner).secret;
      expect((await call('GET', '/api/projects', old)).statusCode).toBe(401);
      expect((await call('GET', '/api/projects', 'dsp_nonsense')).statusCode).toBe(401);
      // uses are recorded
      expect(s.ctx.access.tokens().find((t) => t.name === 'skill')!.last_used_at).not.toBeNull();
    } finally {
      await s.app.close();
    }
  });

  it("changes a token's scopes in place, from the next request, and keeps the change (DISP-272)", async () => {
    const s = await startServer({ DISABLE_AUTH: '', APP_PASSWORD: 'pw' });
    try {
      const login = await s.app.inject({ method: 'POST', url: '/api/login', payload: { password: 'pw' } });
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      await s.app.inject({ method: 'POST', url: '/api/projects', headers: { cookie }, payload: { key: 'TK', name: 'Tokens' } });
      const { token, secret } = s.ctx.access.createToken('skill', ['read', 'tracker', 'sessions'], null, s.ctx.cfg.installOwner);
      const call = (method: string, url: string, payload?: object) => s.app.inject({ method: method as 'GET', url, headers: { authorization: `Bearer ${secret}` }, payload });
      const rescope = (scopes: string[], who: Record<string, string> = { cookie }) => s.app.inject({ method: 'PATCH', url: `/api/tokens/${token.id}`, headers: who, payload: { scopes } });

      // narrowed: what it may still do works with the same secret; the rest is refused
      expect((await rescope(['tracker'])).json()).toMatchObject({ scopes: ['tracker', 'read'], prefix: token.prefix });
      expect((await call('POST', '/api/projects/TK/items', { title: 'Still allowed' })).statusCode).toBe(200);
      expect((await call('POST', '/api/projects/TK/batches', { prompt: 'x' })).statusCode).toBe(403);
      // a token cannot change tokens, not even its own
      expect((await call('PATCH', `/api/tokens/${token.id}`, { scopes: ['admin'] })).statusCode).toBe(403);
      // widened again
      expect((await rescope(['read', 'sessions'])).statusCode).toBe(200);
      expect((await call('POST', '/api/projects/TK/items', { title: 'No longer' })).statusCode).toBe(403);
      expect((await call('GET', '/api/projects/TK')).statusCode).toBe(200);
      expect((await rescope([])).statusCode).toBe(400);

      const [t] = (await s.app.inject({ method: 'GET', url: '/api/tokens', headers: { cookie } })).json();
      expect(t.changes).toEqual([
        { user: s.ctx.cfg.installOwner, from: ['read', 'tracker', 'sessions'], to: ['tracker', 'read'], at: expect.any(String) },
        { user: s.ctx.cfg.installOwner, from: ['tracker', 'read'], to: ['read', 'sessions'], at: expect.any(String) },
      ]);
      // a revoked token stays as it was
      s.ctx.access.revokeToken(token.id);
      expect((await rescope(['read'])).statusCode).toBe(404);
    } finally {
      await s.app.close();
    }
  });

  it('a token has all its scopes from the addresses in TOKEN_FULL_ACCESS_FROM (DISP-273)', async () => {
    const s = await startServer({ DISABLE_AUTH: '', APP_PASSWORD: 'pw', TRUSTED_PROXIES: PROXY, TOKEN_FULL_ACCESS_FROM: `127.0.0.1,${LAN}` });
    try {
      const full = s.ctx.access.createToken('everything', ['read', 'tracker', 'sessions', 'admin'], null, s.ctx.cfg.installOwner).secret;
      const settings = (remoteAddress: string, headers: Record<string, string> = {}) =>
        s.app.inject({ method: 'GET', url: '/api/settings', remoteAddress, headers: { authorization: `Bearer ${full}`, ...headers } });
      expect((await settings('127.0.0.1')).statusCode).toBe(200);
      expect((await settings(LAN)).statusCode).toBe(200);
      // through the trusted proxy, the client's own address counts
      expect((await settings(PROXY, { 'x-forwarded-for': LAN })).statusCode).toBe(200);
      expect((await settings(PROXY, { 'x-forwarded-for': '192.168.1.99' })).statusCode).toBe(403);
      // an address not in the list, also one that claims a forwarded address it may not
      const other = await settings('192.168.1.99', { 'x-forwarded-for': LAN });
      expect(other.statusCode).toBe(403);
      expect(other.json().error).toMatch(/not in TOKEN_FULL_ACCESS_FROM are limited to read and tracker/);
    } finally {
      await s.app.close();
    }
  });

  it('the old single token keeps working until retired, with the same remote limit', async () => {
    const s = await startServer({ DISABLE_AUTH: '', APP_PASSWORD: 'pw' });
    try {
      s.ctx.store.db.setSetting('api_token', 'dsp_legacy_token_value_1234567890');
      const call = (url: string, remoteAddress: string) => s.app.inject({ method: 'GET', url, remoteAddress, headers: { authorization: 'Bearer dsp_legacy_token_value_1234567890' } });
      expect((await call('/api/settings', '127.0.0.1')).statusCode).toBe(200);
      expect((await call('/api/settings', LAN)).statusCode).toBe(403);
      expect((await call('/api/projects', LAN)).statusCode).toBe(200);
      s.ctx.access.retireLegacyToken();
      expect((await call('/api/projects', '127.0.0.1')).statusCode).toBe(401);
    } finally {
      await s.app.close();
    }
  });
});

describe('proxy sign-in', () => {
  const proxyServer = () => startServer({ DISABLE_AUTH: '', AUTH_MODE: 'proxy', TRUSTED_PROXIES: PROXY, AUTH_USERS: 'alice', APP_PASSWORD: 'pw' });

  it('believes the user header only from the proxy, and only for allowed users', async () => {
    const s = await proxyServer();
    try {
      const get = (url: string, remoteAddress: string, headers: Record<string, string> = {}) => s.app.inject({ method: 'GET', url, remoteAddress, headers });
      expect((await get('/api/projects', PROXY, { 'remote-user': 'alice' })).statusCode).toBe(200);
      expect((await get('/api/me', PROXY, { 'remote-user': 'alice' })).json()).toMatchObject({ authed: true, user: 'alice', auth_mode: 'proxy', password_login: false });
      expect((await get('/api/projects', PROXY)).statusCode).toBe(401); // the proxy let nobody through
      expect((await get('/api/projects', PROXY, { 'remote-user': 'mallory' })).statusCode).toBe(401);
      // the same header straight from the LAN: refused before anything else, app pages too
      expect((await get('/api/projects', LAN, { 'remote-user': 'alice' })).statusCode).toBe(403);
      expect((await get('/', LAN)).statusCode).toBe(403);
      expect((await get('/mcp', LAN)).statusCode).toBe(403);
      // this machine: no header trust, the password login is the way in
      expect((await get('/api/projects', '127.0.0.1', { 'remote-user': 'alice' })).statusCode).toBe(401);
      expect((await get('/api/me', '127.0.0.1')).json()).toMatchObject({ authed: false, password_login: true });
      expect((await s.app.inject({ method: 'POST', url: '/api/login', remoteAddress: PROXY, payload: { password: 'pw' } })).statusCode).toBe(403);
      const login = await s.app.inject({ method: 'POST', url: '/api/login', remoteAddress: '127.0.0.1', payload: { password: 'pw' } });
      expect(login.statusCode).toBe(200);
      const cookie = String(login.headers['set-cookie']).split(';')[0];
      expect((await get('/api/projects', '127.0.0.1', { cookie })).statusCode).toBe(200);
      // a cookie from this machine does not work through the proxy
      expect((await get('/api/projects', PROXY, { cookie })).statusCode).toBe(401);
    } finally {
      await s.app.close();
    }
  });

  it('with a proxy secret, only requests carrying it count as the proxy', async () => {
    const secret = 'a-long-random-proxy-secret-123456';
    const s = await startServer({ DISABLE_AUTH: '', AUTH_MODE: 'proxy', TRUSTED_PROXIES: PROXY, AUTH_USERS: 'alice', PROXY_SECRET: secret });
    try {
      const get = (headers: Record<string, string>) => s.app.inject({ method: 'GET', url: '/api/projects', remoteAddress: PROXY, headers });
      expect((await get({ 'remote-user': 'alice', 'x-proxy-secret': secret })).statusCode).toBe(200);
      // another program on the proxy's host: same address, no secret
      expect((await get({ 'remote-user': 'alice' })).statusCode).toBe(403);
      expect((await get({ 'remote-user': 'alice', 'x-proxy-secret': 'wrong-secret-of-another-length' })).statusCode).toBe(403);
    } finally {
      await s.app.close();
    }
    await expect(startServer({ DISABLE_AUTH: '', AUTH_MODE: 'proxy', TRUSTED_PROXIES: PROXY, PROXY_SECRET: 'short' })).rejects.toThrow(/at least 24/);
  });

  it('refuses to start without a proxy address', async () => {
    await expect(startServer({ DISABLE_AUTH: '', AUTH_MODE: 'proxy' })).rejects.toThrow(/TRUSTED_PROXIES/);
  });
});
