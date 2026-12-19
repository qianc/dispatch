import { describe, expect, it } from 'vitest';
import { REQUESTS_PER_MINUTE } from '../src/server/rateLimit.ts';
import { startServer } from './helpers.ts';

// DISP-305: a cap per client on every route, and a wait after too many bad bearer tokens
describe('rate limits', () => {
  it('caps the requests of one remote client, not of this machine', async () => {
    const s = await startServer();
    const get = (remoteAddress: string) => s.app.inject({ method: 'GET', url: '/api/projects', remoteAddress });
    for (let i = 0; i < REQUESTS_PER_MINUTE; i++) await get('203.0.113.5');
    const over = await get('203.0.113.5');
    expect(over.statusCode).toBe(429);
    expect(over.headers['retry-after']).toBeDefined();
    // another client, and this machine, are not held
    expect((await get('203.0.113.6')).statusCode).not.toBe(429);
    for (let i = 0; i < 5; i++) expect((await get('127.0.0.1')).statusCode).not.toBe(429);
    await s.app.close();
  });

  it('holds an address that sends too many bad tokens, on /api and /mcp', async () => {
    const s = await startServer({ DISABLE_AUTH: '', APP_PASSWORD: 'pw' });
    const api = (remoteAddress: string, token: string) =>
      s.app.inject({ method: 'GET', url: '/api/projects', remoteAddress, headers: { authorization: `Bearer ${token}` } });
    const mcp = (remoteAddress: string, token: string) =>
      s.app.inject({ method: 'POST', url: '/mcp', remoteAddress, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, payload: {} });
    for (let i = 0; i < 5; i++) expect((await api('203.0.113.7', `dsp_bad${i}`)).statusCode).toBe(401);
    for (let i = 0; i < 5; i++) expect((await mcp('203.0.113.7', `dsa_bad${i}`)).statusCode).toBe(401);
    const held = await mcp('203.0.113.7', 'dsa_another');
    expect(held.statusCode).toBe(429);
    expect(Number(held.headers['retry-after'])).toBeGreaterThan(0);
    expect((await api('203.0.113.7', 'dsp_another')).statusCode).toBe(429);
    // another address still gets its token checked; this machine is never held
    expect((await api('203.0.113.8', 'dsp_bad')).statusCode).toBe(401);
    for (let i = 0; i < 12; i++) expect((await api('127.0.0.1', `dsp_bad${i}`)).statusCode).toBe(401);
    await s.app.close();
  });
});
