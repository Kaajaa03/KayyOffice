import { describe, it, expect, afterEach } from 'vitest';
import http from 'node:http';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startServer } from '../src/main/server';
import { loadConfig, updateConfig } from '../src/main/config';
import { requestAuth, responseProof } from '../src/main/auth';
import type { AgentEvent } from '../src/shared/types';

const good: AgentEvent = { ts: 1, sessionId: 's', agentId: 's', event: 'PreToolUse', cwd: 'C:\\x', tool: 'Bash' };
const TOKEN = 'tok'.repeat(22);
const closers: Array<() => Promise<void>> = [];
afterEach(async () => { while (closers.length) await closers.pop()!(); });

async function start(port = 48100, onEvent: (e: AgentEvent) => void = () => {}) {
  const s = await startServer({ token: TOKEN, port, onEvent });
  closers.push(s.close);
  return s;
}

interface SignOpts { token?: string; nonce?: string; path?: string; signedBody?: string; extra?: Record<string, string> }
/** Signed POST like the mod does it (no token on the wire). */
function signedPost(port: number, path: string, body: string, o: SignOpts = {}) {
  const nonce = o.nonce ?? randomBytes(16).toString('hex');
  const auth = requestAuth(o.token ?? TOKEN, nonce, o.path ?? path, o.signedBody ?? body);
  return fetch(`http://127.0.0.1:${port}${path}`, {
    method: 'POST', headers: { 'x-kayy-nonce': nonce, 'x-kayy-auth': auth, ...o.extra }, body,
  });
}
const post = (port: number, body: string, o?: SignOpts) => signedPost(port, '/event', body, o);

describe('config', () => {
  it('creates config with random token and default port, then reuses it', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kayy-'));
    const c1 = loadConfig(dir);
    expect(c1.token).toMatch(/^[0-9a-f]{64}$/);
    expect(c1.port).toBe(47821);
    expect(loadConfig(dir).token).toBe(c1.token);
    updateConfig(dir, { port: 47830 });
    expect(JSON.parse(readFileSync(join(dir, 'config.json'), 'utf8')).port).toBe(47830);
  });
});

describe('updateConfig', () => {
  it('merges a patch, keeps token and port, persists welcomeShown', () => {
    const dir = mkdtempSync(join(tmpdir(), 'kayy-'));
    const c1 = loadConfig(dir);
    updateConfig(dir, { welcomeShown: true });
    expect(loadConfig(dir)).toMatchObject({ token: c1.token, port: c1.port, welcomeShown: true });
  });
});

describe('server auth', () => {
  it('accepts a correctly signed event with 204 and calls onEvent once', async () => {
    const got: AgentEvent[] = [];
    const s = await start(48100, (e) => got.push(e));
    expect((await post(s.port, JSON.stringify(good))).status).toBe(204);
    expect(got).toEqual([good]);
  });
  it('no longer accepts the plain token header', async () => {
    const s = await start();
    const res = await fetch(`http://127.0.0.1:${s.port}/event`, { method: 'POST', headers: { 'x-kayy-token': TOKEN }, body: JSON.stringify(good) });
    expect(res.status).toBe(401);
  });
  it.each([
    ['wrong key', { token: 'x'.repeat(66) }],
    ['tampered body', { signedBody: '{"other":true}' }],
    ['signature for another path', { path: '/permission' }],
    ['too short nonce', { nonce: 'abc' }],
  ] as Array<[string, SignOpts]>)('rejects %s with 401 and no onEvent', async (_n, o) => {
    const got: AgentEvent[] = [];
    const s = await start(48100, (e) => got.push(e));
    expect((await post(s.port, JSON.stringify(good), o)).status).toBe(401);
    expect(got).toHaveLength(0);
  });
  it('rejects a replayed nonce', async () => {
    const s = await start();
    const nonce = randomBytes(16).toString('hex');
    expect((await post(s.port, JSON.stringify(good), { nonce })).status).toBe(204);
    expect((await post(s.port, JSON.stringify(good), { nonce })).status).toBe(401);
  });
  it('rejects oversized body with 413', async () => {
    const got: AgentEvent[] = [];
    const s = await start(48100, (e) => got.push(e));
    const res = await post(s.port, JSON.stringify({ ...good, message: 'x'.repeat(70_000) })).catch(() => null);
    if (res) expect(res.status).toBe(413);
    expect(got).toHaveLength(0);
  });
  it('rejects broken but correctly signed JSON with 400', async () => {
    const s = await start();
    expect((await post(s.port, '{nope')).status).toBe(400);
  });
  it('falls back to next port when busy', async () => {
    const a = await start(48110);
    const b = await start(48110);
    expect(b.port).toBe(a.port + 1);
  });
  it('binds only to 127.0.0.1', async () => {
    const s = await start();
    expect(s.address).toBe('127.0.0.1');
  });
});

describe('server /permission', () => {
  const body = JSON.stringify({ sessionId: 's', agentId: 's', tool: 'Bash', summary: '' });

  it('answers with a proof that binds the nonce and the decision', async () => {
    const s = await startServer({ token: TOKEN, port: 48120, onEvent: () => {}, onPermission: async () => 'allow' });
    closers.push(s.close);
    const nonce = randomBytes(16).toString('hex');
    const res = await signedPost(s.port, '/permission', body, { nonce });
    expect(await res.json()).toEqual({ decision: 'allow' });
    expect(res.headers.get('x-kayy-proof')).toBe(responseProof(TOKEN, nonce, 'allow'));
    expect(res.headers.get('x-kayy-proof')).not.toBe(responseProof(TOKEN, nonce, 'deny'));
  });
  it('rejects an unsigned permission request without asking anyone', async () => {
    let asked = false;
    const s = await startServer({ token: TOKEN, port: 48125, onEvent: () => {}, onPermission: async () => { asked = true; return 'allow'; } });
    closers.push(s.close);
    const res = await fetch(`http://127.0.0.1:${s.port}/permission`, { method: 'POST', headers: { 'x-kayy-token': TOKEN }, body });
    expect(res.status).toBe(401);
    expect(asked).toBe(false);
  });
  it('keeps the connection open while a card waits longer than the body timeout', async () => {
    const s = await startServer({ token: TOKEN, port: 48127, onEvent: () => {}, onPermission: () => new Promise((r) => setTimeout(() => r('allow'), 10_500)) });
    closers.push(s.close);
    const res = await signedPost(s.port, '/permission', body);
    expect(await res.json()).toEqual({ decision: 'allow' });
  }, 20_000);
  it('ignores unknown fields (an older mod still sends source) and passes the known ones on', async () => {
    const seen: unknown[] = [];
    const s = await startServer({ token: TOKEN, port: 48128, onEvent: () => {}, onPermission: async (p) => { seen.push(p); return 'ask'; } });
    closers.push(s.close);
    await signedPost(s.port, '/permission', JSON.stringify({ sessionId: 's', agentId: 'a', tool: 'Bash', summary: 'ls', source: 'mod' }));
    expect(seen).toEqual([{ sessionId: 's', agentId: 'a', tool: 'Bash', summary: 'ls' }]);
  });
});

describe('server /permission question cards', () => {
  const q = (extra: object = {}) => JSON.stringify({ sessionId: 's', agentId: 'a', tool: 'AskUserQuestion', summary: 'Which?', options: ['A', 'B'], ...extra });

  it('passes the question and options on and proves exactly the clicked index', async () => {
    const seen: unknown[] = [];
    const s = await startServer({ token: TOKEN, port: 48140, onEvent: () => {}, onPermission: async (p) => { seen.push(p); return { choice: 1 }; } });
    closers.push(s.close);
    const nonce = randomBytes(16).toString('hex');
    const res = await signedPost(s.port, '/permission', q(), { nonce });
    expect(await res.json()).toEqual({ decision: 'choice', choice: 1 });
    expect(res.headers.get('x-kayy-proof')).toBe(responseProof(TOKEN, nonce, 'choice:1'));
    expect(res.headers.get('x-kayy-proof')).not.toBe(responseProof(TOKEN, nonce, 'choice:0'));
    expect(res.headers.get('x-kayy-proof')).not.toBe(responseProof(TOKEN, nonce, 'allow'));
    expect(seen).toEqual([{ sessionId: 's', agentId: 'a', tool: 'AskUserQuestion', summary: 'Which?', options: ['A', 'B'] }]);
  });
  it('passes cleaned, shortened option descriptions on (parallel to options), drops bad ones', async () => {
    const seen: any[] = [];
    const s = await startServer({ token: TOKEN, port: 48155, onEvent: () => {}, onPermission: async (p) => { seen.push(p); return 'ask'; } });
    closers.push(s.close);
    await signedPost(s.port, '/permission', q({ descriptions: ['small' + String.fromCharCode(7) + ' and' + String.fromCharCode(10) + 'fast', 'x'.repeat(500)] }));
    expect(seen[0].options).toEqual(['A', 'B']);
    expect(seen[0].descriptions[0]).toBe('small  and fast');
    expect(seen[0].descriptions[1]).toHaveLength(300);
    seen.length = 0;
    await signedPost(s.port, '/permission', q({ descriptions: ['only one'] }));
    await signedPost(s.port, '/permission', q({ descriptions: ['', ''] }));
    await signedPost(s.port, '/permission', q({ descriptions: 'nope' }));
    expect(seen.map((p) => p.descriptions)).toEqual([undefined, undefined, undefined]);
  });
  it('an index outside the options, or a choice for a plain request, turns into ask', async () => {
    const s = await startServer({ token: TOKEN, port: 48145, onEvent: () => {}, onPermission: async () => ({ choice: 5 }) });
    closers.push(s.close);
    const nonce = randomBytes(16).toString('hex');
    const res = await signedPost(s.port, '/permission', q(), { nonce });
    expect(await res.json()).toEqual({ decision: 'ask' });
    expect(res.headers.get('x-kayy-proof')).toBe(responseProof(TOKEN, nonce, 'ask'));
    const plain = await signedPost(s.port, '/permission', JSON.stringify({ sessionId: 's', agentId: 'a', tool: 'Bash', summary: 'ls' }));
    expect(await plain.json()).toEqual({ decision: 'ask' });
  });
  it('rejects options on another tool, too few or too many options, empty labels', async () => {
    let asked = 0;
    const s = await startServer({ token: TOKEN, port: 48150, onEvent: () => {}, onPermission: async () => { asked++; return 'ask'; } });
    closers.push(s.close);
    for (const bad of [{ tool: 'Bash' }, { options: ['A'] }, { options: ['1', '2', '3', '4', '5'] }, { options: ['A', ''] }, { options: 'AB' }, { summary: '' }]) {
      expect((await signedPost(s.port, '/permission', q(bad))).status).toBe(400);
    }
    expect(asked).toBe(0);
  });
});

describe('server Host check (DNS rebinding)', () => {
  /** Raw request so the Host header can be chosen freely. */
  function rawPost(port: number, host: string | undefined, body: string, endBody = true): Promise<number> {
    return new Promise((resolve, reject) => {
      const nonce = randomBytes(16).toString('hex');
      const headers: Record<string, string | number> = {
        'x-kayy-nonce': nonce, 'x-kayy-auth': requestAuth(TOKEN, nonce, '/event', body), 'content-length': Buffer.byteLength(body),
      };
      if (host !== undefined) headers.host = host;
      const req = http.request({ host: '127.0.0.1', port, path: '/event', method: 'POST', headers }, (res) => { res.resume(); resolve(res.statusCode!); req.destroy(); });
      req.on('error', reject);
      if (endBody) req.end(body); else req.write(body.slice(0, 1)); // never finishes the body
    });
  }
  const body = JSON.stringify(good);

  it.each([['127.0.0.1'], ['localhost']])('accepts Host %s:<port>', async (name) => {
    const got: AgentEvent[] = [];
    const s = await start(48101, (e) => got.push(e));
    expect(await rawPost(s.port, `${name}:${s.port}`, body)).toBe(204);
    expect(got).toHaveLength(1);
  });
  it.each([
    ['a foreign name', 'evil.example:PORT'],
    ['a rebound name with the right port', 'localhost.evil.example:PORT'],
    ['the right name, wrong port', '127.0.0.1:1'],
    ['no port', '127.0.0.1'],
    ['a prefix trick', '127.0.0.1:PORTX'],
    ['a different loopback literal', '[::1]:PORT'],
  ])('answers 421 and no onEvent for %s', async (_n, host) => {
    const got: AgentEvent[] = [];
    const s = await start(48102, (e) => got.push(e));
    expect(await rawPost(s.port, host.replace('PORT', String(s.port)), body)).toBe(421);
    expect(got).toHaveLength(0);
  });
  it('answers 421 before the body has arrived', async () => {
    const s = await start(48103);
    expect(await rawPost(s.port, 'evil.example', body, false)).toBe(421);
  });
  it('checks against the real port after a port fallback', async () => {
    const blocker = http.createServer();
    await new Promise<void>((r) => blocker.listen(48104, '127.0.0.1', r));
    closers.push(() => new Promise<void>((r) => { blocker.close(() => r()); blocker.closeAllConnections(); }));
    const s = await start(48104);
    expect(s.port).not.toBe(48104);
    expect(await rawPost(s.port, '127.0.0.1:48104', body)).toBe(421);
    expect(await rawPost(s.port, `127.0.0.1:${s.port}`, body)).toBe(204);
  });
});

describe('stale token', () => {
  it('accepts a request signed with the new token after reloadToken, rejects a wrong one', async () => {
    const NEW = 'new'.repeat(22);
    const s = await startServer({ token: TOKEN, reloadToken: () => NEW, port: 48190, onEvent: () => {} });
    closers.push(s.close);
    expect((await post(48190, JSON.stringify(good), { token: NEW })).status).toBe(204);
    expect((await post(48190, JSON.stringify(good), { token: 'x'.repeat(66) })).status).toBe(401);
  });
});

describe('shared config folder', () => {
  it('lives in the home folder and takes over the old AppData files once', async () => {
    const { defaultConfigDir, migrateLegacyConfig } = await import('../src/main/config');
    expect(defaultConfigDir('C:\Users\me')).toBe(join('C:\Users\me', '.kayy-office'));
    const legacy = mkdtempSync(join(tmpdir(), 'kayy-old-'));
    const fresh = join(mkdtempSync(join(tmpdir(), 'kayy-new-')), 'cfg');
    const old = loadConfig(legacy);
    updateConfig(legacy, { scale: 1.33 });
    migrateLegacyConfig(fresh, legacy);
    const moved = loadConfig(fresh);
    expect(moved.token).toBe(old.token);
    expect(moved.scale).toBe(1.33);
    updateConfig(fresh, { scale: 2 });
    migrateLegacyConfig(fresh, legacy); // never overwrites
    expect(loadConfig(fresh).scale).toBe(2);
  });
});
