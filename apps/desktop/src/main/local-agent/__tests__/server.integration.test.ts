import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { fileURLToPath } from 'node:url';
import { createServer, request } from 'node:http';
import { once } from 'node:events';
const grantWrites = vi.hoisted(() => ({ fail: false }));
vi.mock('../../utils/atomicWriteFile.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../utils/atomicWriteFile.js')>();
  return {
    ...actual,
    atomicWriteFileSync: (...[file, contents, options]: Parameters<typeof actual.atomicWriteFileSync>) => {
      if (grantWrites.fail && file.endsWith('grants.json')) throw new Error('disk rejected write');
      actual.atomicWriteFileSync(file, contents, options);
    },
  };
});
import { createLocalAgentServer, type LocalAgentServerDeps } from '../server.js';
import type { LocalAgentModel } from '../catalog.js';
import { formatLocalAgentConnectionCode } from '../../../shared/localAgent.js';
const { LocalAgentClient, parseConnectionCode } = await import(
  new URL('../../../../../../scripts/examples/local-agent-client.mjs', import.meta.url).href
);

const model: LocalAgentModel = {
  id: 'source-model-engine',
  provider: 'custom',
  engine: 'pi',
  model: 'same',
  label: 'Custom · Same · pi',
  efforts: [],
  images: false,
  isDefault: true,
};
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  grantWrites.fail = false;
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

const approveCurrent: LocalAgentServerDeps['approve'] = async (signal, _client, register) => {
  register(() => !signal.aborted);
  return true;
};

async function fixture(overrides: Partial<LocalAgentServerDeps> = {}) {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-local-agent-test-'));
  cleanups.push(() => fs.rm(directory, { recursive: true, force: true }));
  const call = vi.fn(async () => ({})),
    close = vi.fn(async () => {});
  let bridge: Parameters<LocalAgentServerDeps['open']>[1];
  const open = vi.fn<LocalAgentServerDeps['open']>(async (_input, value) => {
    bridge = value;
    return { id: 'native-session', resumed: Boolean(_input.resume), call, close };
  });
  const deps: LocalAgentServerDeps = {
    directory,
    version: 'test',
    scope: () => 'owner',
    models: async () => [model],
    approve: approveCurrent,
    open,
    warn: () => {},
    ...overrides,
  };
  let server = await createLocalAgentServer(deps);
  cleanups.push(() => server.close());
  let sequence = 0;
  const rpc = async (
    method: string,
    params: unknown = {},
    secret?: string,
    id = `client123:${++sequence}`,
  ) => {
    const response = await fetch(`${server.base}/rpc`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        ...(secret ? { Authorization: `Bearer ${secret}` } : {}),
      },
      body: JSON.stringify({ version: 1, id, method, params }),
    });
    return response.json() as Promise<any>;
  };
  const pair = async (client: unknown = 'HHH') => {
    const { result } = await rpc('connect/start', { client });
    if (!result) throw new Error('client pairing rejected');
    await fetch(result.url);
    return { result, response: await rpc('connect/poll', { id: result.id, claim: result.claim }) };
  };
  const connect = async (client: unknown = 'HHH') =>
    (await pair(client)).response.result.token as string;
  const start = (secret: string, sessionId = 'run', extra = {}) =>
    rpc(
      'session/open',
      {
        sessionId,
        cwd: directory,
        model: model.id,
        tools: [{ name: 'send', description: '', parameters: { type: 'object' } }],
        access: 'none',
        ...extra,
      },
      secret,
    );
  return {
    directory,
    rpc,
    pair,
    connect,
    start,
    call,
    close,
    open,
    bridge: () => bridge!,
    server: () => server,
    async restart() {
      await server.close();
      server = await createLocalAgentServer(deps);
    },
  };
}

describe('local application authorization and lifecycle', () => {
  it('runs ephemeral turns without reading a native ID or writing any resume state', async () => {
    const f = await fixture();
    expect((await f.rpc('capabilities')).result).toMatchObject({
      protocol: 1,
      features: { ephemeralSessions: true, isolatedSessions: true, toolPolicy: true },
    });
    const secret = await f.connect();
    const file = path.join(f.directory, 'grants.json');
    const before = await fs.readFile(file, 'utf8');
    const readId = vi.fn(() => 'should-never-be-read');
    f.open.mockImplementationOnce(async (_, bridge) => ({
      get id() { return readId(); },
      resumed: false,
      call: async () => {
        bridge.emit({ type: 'turn_end', data: { status: 'completed' } });
        return {};
      },
      close: f.close,
    }));
    grantWrites.fail = true;
    const params = { ephemeral: true, toolPolicy: 'client-only', access: undefined, tools: [] };
    const opened = await f.start(secret, 'review', params);
    expect(opened).toEqual({ result: { sessionId: 'review', resumed: false } });
    expect(f.open.mock.calls[0][0]).toMatchObject({ ephemeral: true, access: 'none', tools: [] });
    expect(f.open.mock.calls[0][0]).not.toHaveProperty('resume');
    const run = { sessionId: 'review' };
    expect(await f.rpc('send', { ...run, parts: [{ type: 'text', text: 'review' }] }, secret)).toEqual({ result: {} });
    expect((await f.rpc('events', { ...run, cursor: 0 }, secret)).result.events[0].event.type).toBe('turn_end');
    expect(await f.rpc('session/close', run, secret)).toEqual({ result: {} });
    expect(f.close).toHaveBeenCalledOnce();
    expect(readId).not.toHaveBeenCalled();
    expect((await f.rpc('interrupt', run, secret)).error.code).toBe('SESSION_UNAVAILABLE');
    expect(await f.start(secret, 'review', params)).toEqual(opened);
    await f.restart();
    expect(f.close).toHaveBeenCalledTimes(2);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
    expect((await f.start(secret, 'reopen', { resume: run.sessionId })).error.code).toBe('RESUME_UNAVAILABLE');
  });

  it('rejects ambiguous ephemeral requests before opening and preserves explicit durable resume', async () => {
    const f = await fixture();
    const secret = await f.connect();
    const saved = (await f.start(secret)).result.id;
    expect(saved).toEqual(expect.any(String));
    for (const params of [
      { ephemeral: 'true' }, { ephemeral: 1 }, { ephemeral: null },
      ...[saved, 'unknown', '', null].map((resume) => ({ ephemeral: true, resume })),
    ]) {
      expect((await f.start(secret, 'bad', params)).error.code).toBe('INVALID_REQUEST');
    }
    expect(f.open).toHaveBeenCalledOnce();
    expect((await f.start(secret, 'restored', { ephemeral: false, resume: saved })).result)
      .toEqual({ id: saved, sessionId: 'restored', resumed: true });
  });

  it('keeps ephemeral sessions within the same authorization, visibility and live session limits', async () => {
    const f = await fixture();
    const first = await f.connect({ id: 'org.example.review', name: 'Review' });
    const other = await f.connect();
    const params = { ephemeral: true };
    expect((await f.start('invalid', 'review', params)).error.code).toBe('UNAUTHORIZED');
    await f.server().setCreateVisibleSessions(f.server().connections()[0].id, true);
    f.open.mockImplementationOnce(async () => ({
      id: 'native', resumed: false, visibleSessionId: 'visible-task', call: f.call, close: f.close,
    }));
    expect((await f.start(first, 'review', params)).result)
      .toEqual({ sessionId: 'review', resumed: false, cindySessionId: 'visible-task' });
    expect(f.open.mock.calls[0][0].visibleSession).toEqual({ title: 'Review', clientId: 'org.example.review' });
    expect((await f.start(first, 'review', params)).error.code).toBe('SESSION_EXISTS');
    expect((await f.rpc('session/close', { sessionId: 'review' }, other)).error.code).toBe('SESSION_UNAVAILABLE');
    const opened = await Promise.all(Array.from({ length: 15 }, (_, i) =>
      f.start(other, String(i), { ...params, createVisibleSessions: true })));
    expect(opened.every((response) => response.result)).toBe(true);
    expect(f.open.mock.calls.at(-1)![0].visibleSession).toBeUndefined();
    expect((await f.start(other, 'overflow', params)).error.code).toBe('BUSY');
    expect((await f.start(first, 'durable')).error.code).toBe('BUSY');
    await f.server().revoke(f.server().connections()[1].id);
    expect(f.close).toHaveBeenCalledTimes(15);
    expect((await f.start(first, 'durable')).result.id).toEqual(expect.any(String));
  });

  it('waits for a late ephemeral runtime on shutdown and reports unconfirmed cleanup', async () => {
    const entered = Promise.withResolvers<void>();
    const held = Promise.withResolvers<void>();
    const close = vi.fn(async () => {}).mockRejectedValueOnce(new Error('exit unconfirmed'));
    const f = await fixture({
      open: async () => {
        entered.resolve();
        await held.promise;
        return { id: 'late', resumed: false, call: async () => ({}), close };
      },
    });
    const secret = await f.connect();
    const opening = f.start(secret, 'review', { ephemeral: true }).catch(() => undefined);
    await entered.promise;
    const stopping = f.server().close();
    held.resolve();
    await expect(stopping).rejects.toMatchObject({ code: 'RUNTIME_CLOSE_UNCONFIRMED' });
    expect((await opening)?.result).toBeUndefined();
    await f.restart();
    expect(close).toHaveBeenCalledTimes(2);
    expect(JSON.parse(await fs.readFile(path.join(f.directory, 'grants.json'), 'utf8')).bindings).toEqual({});
  });

  it('releases the slot on failed startup and expires abandoned ephemeral sessions and their tool bridges', async () => {
    vi.useFakeTimers({ toFake: ['Date', 'setInterval', 'clearInterval'] });
    try {
      const f = await fixture();
      const secret = await f.connect();
      const params = { ephemeral: true };
      f.open.mockRejectedValueOnce(new Error('startup failed'));
      expect((await f.start(secret, 'review', params)).error.code).toBe('LOCAL_AGENT_FAILED');
      expect((await f.start(secret, 'review', params)).result.sessionId).toBe('review');
      const bridge = f.bridge();
      await vi.advanceTimersByTimeAsync(181_000);
      expect(f.close).toHaveBeenCalledOnce();
      expect((await f.rpc('interrupt', { sessionId: 'review' }, secret)).error.code).toBe('SESSION_UNAVAILABLE');
      expect((await f.start(secret, 'review', params)).result.sessionId).toBe('review');
      const stale = await fetch(bridge.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
      expect(stale.status).toBe(403);
      await stale.arrayBuffer();
      await f.server().close();
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults to private sessions and persists visibility independently for each authorized app', async () => {
    const f = await fixture();
    const first = await f.connect({ id: 'org.example.first', name: 'First' });
    const second = await f.connect({ id: 'org.example.second', name: 'Second' });
    const connection = f.server().connections()[0];
    await f.start(first, 'hidden', {
      visibleSession: { id: 'another-private-task' },
      createVisibleSessions: true,
    });
    expect(f.open.mock.calls[0][0].visibleSession).toBeUndefined();
    expect(await f.server().setCreateVisibleSessions(connection.id, true)).toBe(true);
    f.open.mockImplementation(async (input) => ({
      id: 'native-session',
      resumed: Boolean(input.resume),
      call: f.call,
      close: f.close,
      ...(input.visibleSession ? { visibleSessionId: 'visible-task' } : {}),
    }));
    const opened = await f.start(first, 'visible');
    expect(opened.result.cindySessionId).toBe('visible-task');
    expect(f.open.mock.calls.at(-1)![0].visibleSession).toEqual({
      title: 'First',
      clientId: 'org.example.first',
    });
    await f.start(second, 'hidden');
    expect(f.open.mock.calls.at(-1)![0].visibleSession).toBeUndefined();
    await f.restart();
    expect(
      f
        .server()
        .connections()
        .map((c) => Boolean(c.createVisibleSessions)),
    ).toEqual([true, false]);
    await f.start(first, 'resumed', { resume: opened.result.id });
    expect(f.open.mock.calls.at(-1)![0].visibleSession).not.toHaveProperty('id');
    grantWrites.fail = true;
    await expect(f.server().setCreateVisibleSessions(connection.id, false)).rejects.toThrow();
    expect(f.server().connections()[0].createVisibleSessions).toBe(true);
    await Promise.allSettled([
      f.server().setCreateVisibleSessions(connection.id, false),
      f.server().setCreateVisibleSessions(connection.id, true),
    ]);
    expect(f.server().connections()[0].createVisibleSessions).toBe(true);
    grantWrites.fail = false;
    expect(await f.server().setCreateVisibleSessions(connection.id, false)).toBe(true);
    await f.start(first, 'hidden-again');
    expect(f.open.mock.calls.at(-1)![0].visibleSession).toBeUndefined();
  });

  it('bounds untrusted connection-code handshakes without following redirects or hanging on a reused port', async () => {
    let mode = 'redirect';
    let requests = 0;
    const endpoint = createServer((_request, response) => {
      requests++;
      if (mode === 'redirect') {
        response.writeHead(302, { Location: '/other' }).end();
      } else if (mode === 'oversize') {
        response.end('x'.repeat(32 * 1024 + 1));
      } else if (mode === 'malformed') {
        response.end('{');
      }
    });
    cleanups.push(async () => {
      endpoint.closeAllConnections();
      await new Promise<void>((resolve) => endpoint.close(() => resolve()));
    });
    endpoint.listen(0, '127.0.0.1');
    await once(endpoint, 'listening');
    const address = endpoint.address();
    if (!address || typeof address === 'string') throw new Error('Missing loopback port');
    const client = LocalAgentClient.fromConnectionCode(
      formatLocalAgentConnectionCode({ port: address.port, instance: 'n'.repeat(43) }),
      { id: 'org.example.handshake', name: 'Handshake test' },
    );
    for (const [next, code] of [
      ['redirect', 'CONNECTION_UNAVAILABLE'],
      ['oversize', 'TOO_LARGE'],
      ['malformed', 'CONNECTION_UNAVAILABLE'],
      ['stall', 'CONNECTION_UNAVAILABLE'],
    ]) {
      mode = next;
      await expect(client.connect()).rejects.toMatchObject({ code });
    }
    expect(requests).toBe(4);
  });
  it('accepts only bounded versioned loopback codes without creating a mapping or scanning profiles', async () => {
    const f = await fixture({ instanceInfo: { kind: 'development', region: 'cn' } });
    const code = formatLocalAgentConnectionCode(f.server().rpc);
    expect(parseConnectionCode(` \n${code}\t`)).toEqual(f.server().rpc);
    for (const port of [1, 65535])
      expect(
        parseConnectionCode(formatLocalAgentConnectionCode({ ...f.server().rpc, port })).port,
      ).toBe(port);
    for (const bad of [
      '',
      code.repeat(5),
      code.replace(':v1:', ':v01:'),
      code.replace(/:\d+:/, ':0:'),
      code.replace(/:\d+:/, ':65536:'),
      code.replace(/:\d+:/, ':0123:'),
      code + '?token=x',
      'http://localhost/rpc',
      code.replace(':v1:', ':v1:\n'),
      code.slice(0, -1),
    ])
      expect(() => parseConnectionCode(bad)).toThrow();
    expect(() => parseConnectionCode(code.replace(':v1:', ':v2:'))).toThrow('Unsupported');
    expect((await f.rpc('capabilities')).result.instanceInfo).toEqual({
      kind: 'development',
      region: 'cn',
    });
    expect((await fs.readdir(f.directory)).sort()).toEqual(['discovery.json']);
  });
  it('verifies code identity without a token, keeps separate target grants, and rejects expired codes', async () => {
    const approveA = vi.fn(approveCurrent),
      approveB = vi.fn(approveCurrent);
    const a = await fixture({
      approve: approveA,
      instanceInfo: { kind: 'development', region: 'cn' },
    });
    const b = await fixture({
      approve: approveB,
      instanceInfo: { kind: 'development', region: 'global' },
    });
    const identity = { id: 'org.example.code', name: 'Code client' };
    const ca = LocalAgentClient.fromConnectionCode(
      formatLocalAgentConnectionCode(a.server().rpc),
      identity,
    );
    const cb = LocalAgentClient.fromConnectionCode(
      formatLocalAgentConnectionCode(b.server().rpc),
      identity,
    );
    const spy = vi.spyOn(globalThis, 'fetch');
    try {
      await ca.request('capabilities');
      expect(approveA).not.toHaveBeenCalled();
      await expect(ca.request('models')).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
      await ca.connect();
      await cb.connect();
      await ca.request('models');
      const auth = spy.mock.calls.find(
        ([url, options]) =>
          String(url) === `${a.server().base}/rpc` && (options?.headers as any)?.Authorization,
      )?.[1]?.headers as any;
      expect((await b.rpc('models', {}, auth.Authorization.slice(7))).error.code).toBe(
        'UNAUTHORIZED',
      );
      await ca.request('capabilities');
      for (const [, options] of spy.mock.calls)
        if (JSON.parse(String(options?.body)).method === 'capabilities')
          expect((options?.headers as any)?.Authorization).toBeUndefined();
      await ca.disconnect();
      expect((await cb.request('models')).models).toHaveLength(1);
      await cb.disconnect();
      const old = a.server().rpc;
      await a.restart();
      const reused = LocalAgentClient.fromConnectionCode(
        formatLocalAgentConnectionCode({ ...old, port: a.server().rpc.port }),
        identity,
      );
      await expect(reused.connect()).rejects.toMatchObject({ code: 'INSTANCE_CHANGED' });
      expect(approveA).toHaveBeenCalledTimes(1);
    } finally {
      spy.mockRestore();
    }
  });
  it('does not treat an installed or unknown old endpoint as development, preserving explicit legacy access', async () => {
    for (const instanceInfo of [undefined, { kind: 'installed' as const, region: 'cn' as const }]) {
      const approve = vi.fn(approveCurrent);
      const f = await fixture({ instanceInfo, approve });
      const client = LocalAgentClient.fromConnectionCode(
        formatLocalAgentConnectionCode(f.server().rpc),
        { id: 'test', name: 'Test' },
      );
      await expect(client.connect()).rejects.toMatchObject({
        code: instanceInfo ? 'INSTANCE_METADATA_MISMATCH' : 'INSTANCE_METADATA_UNSUPPORTED',
      });
      expect(approve).not.toHaveBeenCalled();
      const legacy = await LocalAgentClient.discover(f.server().discoveryFile, {
        id: 'legacy',
        name: 'Legacy',
      });
      await legacy.connect();
      await legacy.disconnect();
    }
  });
  it('reports an unconfirmed close and retries cleanup without restoring revoked authority', async () => {
    const f = await fixture(),
      secret = await f.connect();
    await f.start(secret);
    f.close.mockRejectedValueOnce(new Error('native process exit unconfirmed'));
    await expect(f.server().revoke(f.server().connections()[0].id)).rejects.toMatchObject({
      code: 'RUNTIME_CLOSE_UNCONFIRMED',
    });
    expect((await f.rpc('models', {}, secret)).error.code).toBe('UNAUTHORIZED');
    await f.server().close();
    expect(f.close).toHaveBeenCalledTimes(2);
  });
  it('fails close instead of silently keeping a revoked grant on disk', async () => {
    const f = await fixture(),
      secret = await f.connect(),
      file = path.join(f.directory, 'grants.json');
    grantWrites.fail = true;
    await expect(f.server().revoke(f.server().connections()[0].id)).rejects.toBeDefined();
    expect((await f.rpc('models', {}, secret)).error.code).toBe('UNAUTHORIZED');
    await expect(f.server().close()).rejects.toMatchObject({ code: 'GRANT_PERSIST_FAILED' });
    grantWrites.fail = false;
    expect(JSON.parse(await fs.readFile(file, 'utf8')).grants).toHaveLength(1);
  });
  it('rolls back a resume binding whose open could not be persisted', async () => {
    const f = await fixture(),
      secret = await f.connect();
    grantWrites.fail = true;
    expect((await f.start(secret, 'lost')).error).toBeDefined();
    grantWrites.fail = false;
    expect((await f.start(secret, 'kept')).error).toBeUndefined();
    const stored = JSON.parse(await fs.readFile(path.join(f.directory, 'grants.json'), 'utf8'));
    expect(Object.keys(stored.bindings)).toHaveLength(1);
  });
  it('keeps revoke pending until an engine still starting is closed, and reports a failed late close', async () => {
    let release!: () => void, began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const close = vi.fn(async () => {});
    close.mockRejectedValueOnce(new Error('native process exit unconfirmed'));
    const f = await fixture({
      open: async () => {
        began();
        await held;
        return { id: 'late', resumed: false, call: async () => ({}), close };
      },
    });
    const secret = await f.connect();
    const opening = f.start(secret);
    await started;
    let settled = false;
    const revoking = f.server().revoke(f.server().connections()[0].id);
    void revoking.catch(() => {}).finally(() => (settled = true));
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(settled).toBe(false);
    release();
    await expect(revoking).rejects.toMatchObject({ code: 'RUNTIME_CLOSE_UNCONFIRMED' });
    expect((await opening).error).toBeDefined();
    await f.server().close();
    expect(close).toHaveBeenCalledTimes(2);
  });
  it('keeps concurrent opens within the persisted resume limit so the service can restart', async () => {
    const releases: Array<() => void> = [];
    const f = await fixture({
      open: async () => {
        await new Promise<void>((resolve) => releases.push(resolve));
        return { id: 'native', resumed: false, call: async () => ({}), close: async () => {} };
      },
    });
    const secret = await f.connect();
    const file = path.join(f.directory, 'grants.json');
    const stored = JSON.parse(await fs.readFile(file, 'utf8'));
    stored.bindings = Object.fromEntries(
      Array.from({ length: 4095 }, (_, i) => [
        `resume-${i}`,
        { owner: stored.grants[0].id, model: model.id, native: 'native' },
      ]),
    );
    await fs.writeFile(file, JSON.stringify(stored));
    await f.restart();
    const a = f.start(secret, 'a'),
      b = f.start(secret, 'b');
    await vi.waitFor(() => expect(releases).toHaveLength(2));
    for (const release of releases) release();
    const results = await Promise.all([a, b]);
    expect(results.filter((result) => result.result)).toHaveLength(1);
    expect(results.find((result) => result.error)?.error.code).toBe('RESUME_LIMIT');
    expect(Object.keys(JSON.parse(await fs.readFile(file, 'utf8')).bindings)).toHaveLength(4096);
    await f.restart();
    expect((await f.rpc('models', {}, secret)).result.models).toEqual([model]);
    expect((await f.start(secret, 'permanent')).error.code).toBe('RESUME_LIMIT');
    const before = await fs.readFile(file, 'utf8');
    const review = f.start(secret, 'review', { ephemeral: true });
    await vi.waitFor(() => expect(releases).toHaveLength(3));
    releases[2]();
    expect(await review).toEqual({ result: { sessionId: 'review', resumed: false } });
    await f.rpc('session/close', { sessionId: 'review' }, secret);
    expect(await fs.readFile(file, 'utf8')).toBe(before);
  });
  it('does not let a late failed open close the newer run reusing its public session ID', async () => {
    let release!: () => void, began!: () => void;
    const started = new Promise<void>((resolve) => {
      began = resolve;
    });
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    const oldClose = vi.fn(async () => {}),
      newClose = vi.fn(async () => {});
    let opens = 0;
    const f = await fixture({
      open: async () => {
        if (++opens === 1) {
          began();
          await held;
          return { id: 'old', resumed: false, call: async () => ({}), close: oldClose };
        }
        return { id: 'new', resumed: false, call: async () => ({}), close: newClose };
      },
    });
    const secret = await f.connect();
    const old = f.start(secret);
    await started;
    await f.rpc('session/close', { sessionId: 'run' }, secret);
    expect((await f.start(secret)).error).toBeUndefined();
    release();
    expect((await old).error).toBeDefined();
    expect(oldClose).toHaveBeenCalledTimes(1);
    expect(newClose).not.toHaveBeenCalled();
    expect((await f.rpc('interrupt', { sessionId: 'run' }, secret)).error).toBeUndefined();
  });

  it('rejects an MCP request whose body completes only after its application is revoked', async () => {
    const f = await fixture(),
      secret = await f.connect();
    await f.start(secret);
    const bridge = f.bridge();
    const connection = f.server().connections()[0];
    const req = request(bridge.url, {
      method: 'POST',
      signal: AbortSignal.timeout(2000),
      headers: {
        Authorization: `Bearer ${bridge.token}`,
        'Content-Type': 'application/json',
        Expect: '100-continue',
      },
    });
    const response = new Promise<number>((resolve, reject) => {
      req.once('response', (res) => {
        res.resume();
        resolve(res.statusCode!);
      });
      req.once('error', reject);
    });
    req.flushHeaders();
    await once(req, 'continue');
    await f.server().revoke(connection.id);
    req.end(
      JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'send', arguments: {} },
      }),
    );
    expect(await response).toBe(403);
  });

  it('runs code and legacy discovery clients in unrelated Node processes with isolated tools', async () => {
    const f = await fixture({
      instanceInfo: { kind: 'development', region: 'cn' },
      open: async (input, bridge) => {
        let completion = Promise.resolve();
        return {
          id: `native-${input.isolationKey}`,
          resumed: false,
          async call(method, params) {
            if (method === 'send')
              completion = (async () => {
                const response = await fetch(bridge.url, {
                  method: 'POST',
                  headers: {
                    Authorization: `Bearer ${bridge.token}`,
                    'Content-Type': 'application/json',
                  },
                  body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'tools/call',
                    params: {
                      name: 'client_echo',
                      arguments: { text: (params.parts as any[])[0].text },
                    },
                  }),
                });
                const answer = (await response.json()) as any;
                bridge.emit({ type: 'text', data: answer.result.content[0].text });
                bridge.emit({ type: 'turn_end', data: { status: 'completed' } });
              })();
            return {};
          },
          async close() {
            await completion;
          },
        };
      },
    });
    const example = fileURLToPath(
      new URL('../../../../../../scripts/examples/local-agent-client.mjs', import.meta.url),
    );
    const results = await Promise.all(
      ['notes', 'board'].map((app) =>
        promisify(execFile)(
          process.execPath,
          [
            example,
            ...(app === 'notes'
              ? ['--connection-code', formatLocalAgentConnectionCode(f.server().rpc)]
              : ['--discovery', f.server().discoveryFile]),
            '--cwd',
            f.directory,
            '--client-id',
            `org.example.${app}`,
            '--client-name',
            app,
            '--prompt',
            `${app}-only`,
          ],
          { timeout: 5000 },
        ),
      ),
    );
    expect(results[0].stdout).toContain('notes-only');
    expect(results[0].stdout).not.toContain('board-only');
    expect(results[1].stdout).toContain('board-only');
    expect(results[1].stdout).not.toContain('notes-only');
    expect(f.server().connections()).toEqual([]);
  });

  it('migrates v1 grant hashes and native resume bindings without changing the credential or overwriting its backup', async () => {
    const f = await fixture(),
      secret = await f.connect();
    const first = (await f.start(secret)).result;
    const file = path.join(f.directory, 'grants.json');
    const current = JSON.parse(await fs.readFile(file, 'utf8'));
    const original = JSON.stringify({
      version: 1,
      grants: current.grants.map(({ id, name, hash, scope }: any) => ({ id, name, hash, scope })),
      bindings: current.bindings,
    });
    await fs.writeFile(file, original);
    await f.restart();
    expect((await f.start(secret, 'migrated', { resume: first.id })).result.resumed).toBe(true);
    expect(f.open.mock.calls.at(-1)?.[0]).toMatchObject({
      mcpName: 'hhh',
      legacyRuntime: true,
      resume: 'native-session',
    });
    const saved = JSON.parse(await fs.readFile(file, 'utf8'));
    expect(saved.version).toBe(2);
    expect(saved.grants[0].hash).toBe(current.grants[0].hash);
    expect(await fs.readFile(`${file}.v1.bak`, 'utf8')).toBe(original);
    await f.connect({ id: 'org.example.notes', name: 'Notes' });
    expect(await fs.readFile(`${file}.v1.bak`, 'utf8')).toBe(original);
    await f.restart();
    expect((await f.start(secret, 'again', { resume: first.id })).result.resumed).toBe(true);
    expect(
      f
        .server()
        .connections()
        .map((item) => item.name),
    ).toEqual(['HHH', 'Notes']);
  });

  it('rejects invalid client identities and conflicting tool policies without granting or executing anything', async () => {
    const f = await fixture();
    for (const client of [
      { id: '../other', name: 'Notes' },
      { id: 'notes', name: '\u202eCindy' },
      { id: 'notes', name: ' ' },
    ]) {
      expect((await f.rpc('connect/start', { client })).error).toBeDefined();
    }
    expect(f.server().connections()).toEqual([]);
    const secret = await f.connect({ id: 'notes', name: 'Notes' });
    expect(
      (await f.start(secret, 'bad', { toolPolicy: 'native', access: 'none' })).error.code,
    ).toBe('UNSUPPORTED_ACCESS');
    expect(
      (await f.start(secret, 'generic', { toolPolicy: 'client-only', access: undefined })).error,
    ).toBeUndefined();
    expect(f.open).toHaveBeenCalledTimes(1);
    expect(f.open.mock.calls[0][0]).toMatchObject({
      access: 'none',
      mcpName: 'client',
      legacyRuntime: false,
    });
  });

  it('authorizes unrelated clients and namespaces identical session and request IDs by grant', async () => {
    const approve = vi.fn(approveCurrent);
    const f = await fixture({ approve });
    const alpha = await f.connect({ id: 'org.example.notes', name: 'Notes' });
    const beta = await f.connect({ id: 'org.example.board', name: 'Board', version: '1.2' });
    expect(approve.mock.calls.map(([, client]) => client.name)).toEqual(['Notes', 'Board']);
    expect(
      f
        .server()
        .connections()
        .map((item) => item.name),
    ).toEqual(['Notes', 'Board']);
    expect((await f.start(alpha)).error).toBeUndefined();
    const alphaBridge = f.bridge();
    expect((await f.start(beta)).error).toBeUndefined();
    const betaBridge = f.bridge();
    expect(betaBridge.url).not.toBe(alphaBridge.url);
    expect(betaBridge.token).not.toBe(alphaBridge.token);
    expect(f.open.mock.calls[0][0].isolationKey).not.toBe(f.open.mock.calls[1][0].isolationKey);
    await f.rpc('interrupt', { sessionId: 'run' }, alpha, 'sameclient:1');
    await f.rpc('interrupt', { sessionId: 'run' }, beta, 'sameclient:1');
    expect(f.call).toHaveBeenCalledTimes(2);
    alphaBridge.emit({ type: 'text', data: 'notes-private' });
    betaBridge.emit({ type: 'text', data: 'board-private' });
    expect(
      (await f.rpc('events', { sessionId: 'run', cursor: 0 }, alpha)).result.events[0].event.data,
    ).toBe('notes-private');
    expect(
      (await f.rpc('events', { sessionId: 'run', cursor: 0 }, beta)).result.events[0].event.data,
    ).toBe('board-private');
    await f.server().revokeAll();
    expect(f.close).toHaveBeenCalledTimes(2);
  });

  it('rejects foreign controls, resume handles, MCP tokens and tool replies without changing the owner run', async () => {
    const f = await fixture();
    const alpha = await f.connect({ id: 'org.example.notes', name: 'Same name' });
    const beta = await f.connect({ id: 'org.example.board', name: 'Same name' });
    const opened = (await f.start(alpha, 'private')).result;
    const bridge = f.bridge();
    await f.start(beta);
    const betaBridge = f.bridge();
    for (const method of [
      'events',
      'send',
      'steer',
      'interrupt',
      'instructions',
      'session/close',
    ]) {
      expect((await f.rpc(method, { sessionId: 'private', cursor: 0 }, beta)).error.code).toBe(
        'SESSION_UNAVAILABLE',
      );
    }
    expect((await f.start(beta, 'foreign', { resume: opened.id })).error.code).toBe(
      'RESUME_UNAVAILABLE',
    );
    const mcp = (token: string) =>
      fetch(bridge.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'send', arguments: {} },
        }),
      });
    expect((await mcp(betaBridge.token)).status).toBe(403);
    const pending = mcp(bridge.token).then((response) => response.json());
    const call = (await f.rpc('events', { sessionId: 'private', cursor: 0 }, alpha)).result
      .events[0].event.data;
    expect(
      (await f.rpc('tool/reply', { sessionId: 'run', callId: call.id, text: 'foreign' }, beta))
        .error.code,
    ).toBe('TOOL_UNAVAILABLE');
    await f.rpc('tool/reply', { sessionId: 'private', callId: call.id, text: 'owner' }, alpha);
    expect(((await pending) as any).result.content[0].text).toBe('owner');
    expect(f.call).not.toHaveBeenCalled();
  });

  it('revokes one application while another keeps its credential, tool call and durable resume binding', async () => {
    const f = await fixture();
    const alpha = await f.connect({ id: 'org.example.notes', name: 'Notes' });
    const beta = await f.connect({ id: 'org.example.board', name: 'Board' });
    const first = (await f.start(alpha)).result;
    const alphaBridge = f.bridge();
    const second = (await f.start(beta)).result;
    const betaBridge = f.bridge();
    const callTool = (bridge: typeof alphaBridge) =>
      fetch(bridge.url, {
        method: 'POST',
        headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: { name: 'send', arguments: {} },
        }),
      }).then((response) => response.json()) as Promise<any>;
    const alphaPending = callTool(alphaBridge),
      betaPending = callTool(betaBridge);
    const alphaEvents = (await f.rpc('events', { sessionId: 'run', cursor: 0 }, alpha)).result;
    const betaEvents = (await f.rpc('events', { sessionId: 'run', cursor: 0 }, beta)).result;
    const waiting = f.rpc('events', { sessionId: 'run', cursor: alphaEvents.cursor }, alpha);
    const connection = f
      .server()
      .connections()
      .find((item) => item.name === 'Notes')!;
    await f.server().revoke(connection.id);
    expect((await waiting).error).toBeDefined();
    expect((await alphaPending).result.isError).toBe(true);
    expect((await f.rpc('models', {}, alpha)).error.code).toBe('UNAUTHORIZED');
    expect((await f.rpc('models', {}, beta)).result.models).toEqual([model]);
    await f.rpc(
      'tool/reply',
      { sessionId: 'run', callId: betaEvents.events[0].event.data.id, text: 'board survives' },
      beta,
    );
    expect((await betaPending).result.content[0].text).toBe('board survives');
    expect(
      f
        .server()
        .connections()
        .map((item) => item.name),
    ).toEqual(['Board']);
    await f.restart();
    expect((await f.start(beta, 'restored', { resume: second.id })).result.resumed).toBe(true);
    expect((await f.start(beta, 'stolen', { resume: first.id })).error.code).toBe(
      'RESUME_UNAVAILABLE',
    );
  });
  it('serves a warm 500-model catalog and control framing within the local bridge budget', async () => {
    const f = await fixture({
      models: async () =>
        Array.from({ length: 500 }, (_, i) => ({
          ...model,
          id: i === 0 ? model.id : 'route-' + i,
          label: 'Supplier ' + i,
        })),
    });
    const secret = await f.connect();
    expect((await f.start(secret)).error).toBeUndefined();
    const catalog: number[] = [],
      control: number[] = [];
    for (let i = 0; i < 20; i++) {
      let at = performance.now();
      const result = await f.rpc('models', {}, secret);
      catalog.push(performance.now() - at);
      expect(result.result.models).toHaveLength(500);
      at = performance.now();
      const reply = await f.rpc('interrupt', { sessionId: 'run' }, secret);
      control.push(performance.now() - at);
      expect(reply.error).toBeUndefined();
    }
    const p95 = (values: number[]) => values.sort((a, b) => a - b)[18];
    expect(f.call).toHaveBeenCalledTimes(20);
    expect(p95(catalog)).toBeLessThan(2000);
    expect(p95(control)).toBeLessThan(100);
    console.log(
      JSON.stringify({
        localBridgeMilliseconds: { catalog500P95: p95(catalog), controlP95: p95(control) },
        samples: 20,
        nativeEngine: 'scripted; framing overhead only',
      }),
    );
  });
  it('requires native consent, stores only the grant hash, and rejects browser-origin RPCs', async () => {
    const f = await fixture();
    expect((await f.rpc('models')).error.code).toBe('UNAUTHORIZED');
    const secret = await f.connect();
    expect((await f.rpc('models', {}, secret)).result.models).toEqual([model]);
    expect(await fs.readFile(path.join(f.directory, 'grants.json'), 'utf8')).not.toContain(secret);
    const response = await fetch(`${f.server().base}/rpc`, {
      method: 'POST',
      headers: { Origin: 'https://untrusted.invalid', 'Content-Type': 'application/json' },
      body: '{}',
    });
    expect(response.status).toBe(403);
    await f.server().revokeAll();
    expect((await f.rpc('models', {}, secret)).error.code).toBe('UNAUTHORIZED');
  });
  it('rejects a bare confirmation without a registered recipient at publication', async () => {
    const f = await fixture({ approve: async () => true });
    expect((await f.pair()).response.result).toEqual({ state: 'denied' });
    expect(f.server().connections()).toEqual([]);
    expect(await fs.readdir(f.directory)).toEqual(['discovery.json']);
  });
  it('denial and an account switch during consent never mint a usable credential', async () => {
    const denied = await fixture({ approve: async () => false });
    expect((await denied.pair()).response.result).toEqual({ state: 'denied' });
    let scope = 'before';
    const changed = await fixture({
      scope: () => scope,
      approve: async () => {
        scope = 'after';
        return true;
      },
    });
    expect((await changed.pair()).response.result.token).toBeUndefined();
    expect(changed.server().connections()).toEqual([]);
  });
  it('advertises and serves pairing methods before authorization', async () => {
    const f = await fixture({
      approve: (signal) =>
        new Promise<boolean>((resolve) =>
          signal.addEventListener('abort', () => resolve(false), { once: true }),
        ),
    });
    const methods = (await f.rpc('capabilities')).result.methods as string[];
    for (const name of ['connect/start', 'connect/poll', 'connect/cancel'])
      expect(methods.filter((method) => method === name)).toHaveLength(1);
    for (const name of [
      'models',
      'session/open',
      'send',
      'steer',
      'interrupt',
      'instructions',
      'events',
      'tool/reply',
      'session/close',
      'connect/revoke',
    ])
      expect(methods).toContain(name);
    const pair = (await f.rpc('connect/start', { client: 'HHH' })).result;
    expect(pair.id).toEqual(expect.any(String));
    expect((await f.rpc('connect/poll', { id: pair.id, claim: pair.claim })).result).toEqual({
      state: 'waiting',
    });
    expect(await f.rpc('connect/cancel', { id: pair.id, claim: pair.claim })).toEqual({ result: {} });
    expect((await f.rpc('connect/poll', { id: pair.id, claim: pair.claim })).error.code).toBe(
      'PAIR_EXPIRED',
    );
  });
  it('clears denied pairing slots on poll and counts only waiting pairings toward BUSY', async () => {
    const denied = await fixture({ approve: async () => false });
    for (let i = 0; i < 10; i++) {
      const started = await denied.rpc('connect/start', { client: `Denied-${i}` });
      expect(started.error).toBeUndefined();
      await fetch(started.result.url);
      const firstPoll = await denied.rpc('connect/poll', {
        id: started.result.id,
        claim: started.result.claim,
      });
      expect(firstPoll.result).toEqual({ state: 'denied' });
      const secondPoll = await denied.rpc('connect/poll', {
        id: started.result.id,
        claim: started.result.claim,
      });
      expect(secondPoll.error.code).toBe('PAIR_EXPIRED');
    }
    const pendingResolvers: Array<() => void> = [];
    const busy = await fixture({
      approve: async (signal) =>
        new Promise<boolean>((resolve) => {
          const done = () => resolve(false);
          pendingResolvers.push(done);
          signal.addEventListener('abort', done, { once: true });
        }),
    });
    for (let i = 0; i < 8; i++) {
      const started = await busy.rpc('connect/start', { client: `Waiting-${i}` });
      expect(started.error).toBeUndefined();
    }
    expect((await busy.rpc('connect/start', { client: 'Waiting-overflow' })).error.code).toBe(
      'BUSY',
    );
    for (const done of pendingResolvers) done();
  });
  it('expires unpolled denied pairings after the short denied TTL', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const denied = await fixture({ approve: async () => false });
      const started = await denied.rpc('connect/start', { client: 'Unpolled' });
      await fetch(started.result.url);
      vi.setSystemTime(Date.now() + 10_001);
      const latePoll = await denied.rpc('connect/poll', {
        id: started.result.id,
        claim: started.result.claim,
      });
      expect(latePoll.error.code).toBe('PAIR_EXPIRED');
    } finally {
      vi.useRealTimers();
    }
  });
  it('evicts denied pairings before an unpolled approved pairing when tracked pairs hit capacity', async () => {
    let allowFirst = true;
    const f = await fixture({
      approve: async (_signal, _client, register) => {
        register?.(() => true);
        if (allowFirst) {
          allowFirst = false;
          return true;
        }
        return false;
      },
    });
    const approvedStart = await f.rpc('connect/start', { client: 'Approved-Unpolled' });
    await fetch(approvedStart.result.url);
    for (let i = 0; i < 66; i++) {
      const deniedStart = await f.rpc('connect/start', { client: `Denied-${i}` });
      expect(deniedStart.error).toBeUndefined();
      await fetch(deniedStart.result.url);
    }
    const approvedPoll = await f.rpc('connect/poll', {
      id: approvedStart.result.id,
      claim: approvedStart.result.claim,
    });
    expect(approvedPoll.error).toBeUndefined();
    expect(approvedPoll.result.state).toBe('approved');
    expect(typeof approvedPoll.result.token).toBe('string');
  });
  it('cancels the native consent when HHH abandons pairing without creating a grant', async () => {
    let signal: AbortSignal | undefined;
    const f = await fixture({
      approve: async (value) => {
        signal = value;
        return new Promise<boolean>((resolve) =>
          value.addEventListener('abort', () => resolve(false), { once: true }),
        );
      },
    });
    const pair = (await f.rpc('connect/start', { client: 'HHH' })).result;
    await f.rpc('connect/cancel', { id: pair.id, claim: pair.claim });
    expect(signal?.aborted).toBe(true);
    expect(f.server().connections()).toEqual([]);
    expect((await f.rpc('connect/poll', { id: pair.id, claim: pair.claim })).error).toBeDefined();
  });
  it('deduplicates side effects, rejects changed payloads, and bounds replay history without replaying old operations', async () => {
    const f = await fixture(),
      secret = await f.connect();
    await f.start(secret);
    const id = 'replayclient:1';
    await Promise.all([
      f.rpc('interrupt', { sessionId: 'run' }, secret, id),
      f.rpc('interrupt', { sessionId: 'run' }, secret, id),
    ]);
    expect(f.call).toHaveBeenCalledTimes(1);
    expect((await f.rpc('send', { sessionId: 'run' }, secret, id)).error.code).toBe('ID_REUSED');
    await f.rpc('interrupt', { sessionId: 'run' }, secret, 'replayclient:300');
    expect((await f.rpc('interrupt', { sessionId: 'run' }, secret, id)).error.code).toBe(
      'REQUEST_EXPIRED',
    );
    expect(f.call).toHaveBeenCalledTimes(2);
  });
  it('reclaims quiet process nonces per grant and refuses their late requests instead of replaying', async () => {
    const f = await fixture(),
      secret = await f.connect();
    await f.start(secret);
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const interrupt = (nonce: string) =>
        f.rpc('interrupt', { sessionId: 'run' }, secret, `${nonce}:1`);
      for (let i = 0; i < 31; i++) await interrupt(`process${String(i).padStart(3, '0')}`);
      expect((await interrupt('restarted')).error.code).toBe('CLIENT_LIMIT');
      vi.setSystemTime(Date.now() + 10 * 60_000);
      expect((await interrupt('restarted')).error).toBeUndefined();
      expect((await interrupt('process000')).error.code).toBe('REQUEST_EXPIRED');
      expect(f.call).toHaveBeenCalledTimes(32);
    } finally {
      vi.useRealTimers();
    }
  });
  it('round trips actual MCP calls through ordered events and resolves exactly one host answer', async () => {
    const f = await fixture(),
      secret = await f.connect();
    await f.start(secret);
    const bridge = f.bridge();
    const pending = fetch(bridge.url, {
      method: 'POST',
      headers: { Authorization: `Bearer ${bridge.token}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: 'send', arguments: { text: 'hello' } },
      }),
    }).then((r) => r.json());
    const events = (await f.rpc('events', { sessionId: 'run', cursor: 0 }, secret)).result.events;
    expect(events[0].event.type).toBe('host_tool');
    expect(events[0].event.data.arguments).toEqual({ text: 'hello' });
    const answer = {
      sessionId: 'run',
      callId: events[0].event.data.id,
      text: 'sent',
      isError: false,
    };
    expect((await f.rpc('tool/reply', { ...answer, text: 42 }, secret)).error.code).toBe(
      'INVALID_REQUEST',
    );
    expect((await f.rpc('tool/reply', answer, secret)).error).toBeUndefined();
    expect(((await pending) as any).result).toEqual({
      content: [{ type: 'text', text: 'sent' }],
      isError: false,
    });
    expect((await f.rpc('tool/reply', answer, secret)).error.code).toBe('TOOL_UNAVAILABLE');
  });
  it('persists an opaque owned resume handle across desktop restarts and refuses another grant', async () => {
    const f = await fixture(),
      secret = await f.connect();
    const opened = (await f.start(secret)).result;
    expect(opened.id).not.toBe('native-session');
    await f.restart();
    const second = await f.start(secret, 'after', { resume: opened.id });
    expect(second.result.resumed).toBe(true);
    expect(f.open.mock.calls.at(-1)?.[0].resume).toBe('native-session');
    const foreign = await f.connect();
    expect((await f.start(foreign, 'foreign', { resume: opened.id })).error.code).toBe(
      'RESUME_UNAVAILABLE',
    );
    await f.server().revokeAll();
    expect(f.close).toHaveBeenCalledTimes(2);
  });
  it('starts a new model with an explicit context handoff while keeping the original model resume binding', async () => {
    const other = { ...model, id: 'other-supplier-model' };
    const f = await fixture({ models: async () => [model, other] });
    const secret = await f.connect();
    const first = (await f.start(secret)).result;
    const changed = await f.start(secret, 'changed', { model: other.id, resume: first.id });
    expect(changed.error).toBeUndefined();
    expect(changed.result.resumed).toBe(false);
    expect(changed.result.id).not.toBe(first.id);
    expect(f.open.mock.calls.at(-1)?.[0].resume).toBeUndefined();
    const original = await f.start(secret, 'original', { resume: first.id });
    expect(original.result.resumed).toBe(true);
    expect(f.open.mock.calls.at(-1)?.[0].resume).toBe('native-session');
  });
  it('persists a durable engine ID learned only after sending the first message', async () => {
    let nativeId = 'pending';
    const f = await fixture({
      open: async () => ({
        get id() {
          return nativeId;
        },
        resumed: false,
        call: async () => {
          nativeId = 'durable-thread';
          return {};
        },
        close: async () => {},
      }),
    });
    const secret = await f.connect();
    const opened = (await f.start(secret)).result;
    await f.rpc('send', { sessionId: 'run', parts: [{ type: 'text', text: 'hello' }] }, secret);
    await f.restart();
    const resumed = await f.start(secret, 'again', { resume: opened.id });
    expect(resumed.error).toBeUndefined();
    const stored = JSON.parse(await fs.readFile(path.join(f.directory, 'grants.json'), 'utf8'));
    expect(JSON.stringify(stored)).toContain('durable-thread');
    expect(JSON.stringify(stored)).not.toContain('pending');
  });
  it('delivers a single large event without a cursor gap and wakes a poll on revoke', async () => {
    const f = await fixture(),
      secret = await f.connect();
    await f.start(secret);
    f.bridge().emit({ type: 'text', data: 'x'.repeat(1100 * 1024) });
    f.bridge().emit({ type: 'text', data: 'tail' });
    const first = (await f.rpc('events', { sessionId: 'run', cursor: 0 }, secret)).result;
    expect(first.cursor).toBe(1);
    expect(first.events).toHaveLength(1);
    const second = (await f.rpc('events', { sessionId: 'run', cursor: 1 }, secret)).result;
    expect(second.cursor).toBe(2);
    expect(second.events[0].event.data).toBe('tail');
    const poll = f.rpc('events', { sessionId: 'run', cursor: 2 }, secret);
    await f.server().revokeAll();
    expect((await poll).error).toBeDefined();
  });
  it('persists createVisibleSessions directly from always authorization and exposes visible sessions on first open', async () => {
    const f = await fixture({
      approve: async (_signal, _client, register) => {
        register(() => true);
        return { mode: 'always', createVisibleSessions: true };
      },
      open: async (input) => ({
        id: 'native-visible',
        resumed: false,
        visibleSessionId: input.visibleSession ? 'visible-1' : undefined,
        call: async () => ({}),
        close: async () => {},
      }),
    });
    const secret = await f.connect({ id: 'org.example.notes', name: 'Notes' });
    expect(f.server().connections()).toEqual([
      expect.objectContaining({ name: 'Notes', createVisibleSessions: true }),
    ]);
    const opened = await f.start(secret);
    expect(opened.result.cindySessionId).toBe('visible-1');
    const stored = JSON.parse(await fs.readFile(path.join(f.directory, 'grants.json'), 'utf8'));
    expect(stored.grants).toEqual([
      expect.objectContaining({ name: 'Notes', createVisibleSessions: true }),
    ]);
  });
  it('keeps once authorization in memory for a single session and rejects a second task', async () => {
    const f = await fixture({
      approve: async (_signal, _client, register) => {
        register(() => true);
        return { mode: 'once', createVisibleSessions: true };
      },
      open: async (input) => ({
        id: 'native-once',
        resumed: false,
        visibleSessionId: input.visibleSession ? 'visible-once' : undefined,
        call: async () => ({}),
        close: async () => {},
      }),
    });
    const secret = await f.connect();
    expect(f.server().connections()).toEqual([]);
    expect(await fs.readdir(f.directory)).toEqual(['discovery.json']);
    expect((await f.rpc('models', {}, secret)).error).toBeUndefined();
    const opened = await f.start(secret, 'first');
    expect(opened.error).toBeUndefined();
    expect(opened.result.cindySessionId).toBe('visible-once');
    expect((await f.rpc('send', { sessionId: 'first', parts: [{ type: 'text', text: 'hi' }] }, secret)).error).toBeUndefined();
    expect((await f.rpc('models', {}, secret)).error.code).toBe('UNAUTHORIZED');
    expect((await f.start(secret, 'second')).error.code).toBe('UNAUTHORIZED');
    expect((await f.rpc('session/close', { sessionId: 'first' }, secret)).error).toBeUndefined();
    expect((await f.rpc('models', {}, secret)).error.code).toBe('UNAUTHORIZED');
  });
  it('expires unused once authorization after idle TTL and does not burn it when session open fails', async () => {
    let failFirst = true;
    const f = await fixture({
      approve: async (_signal, _client, register) => {
        register(() => true);
        return { mode: 'once', createVisibleSessions: false };
      },
      open: async () => {
        if (failFirst) {
          failFirst = false;
          throw new Error('temporary failure');
        }
        return {
          id: 'native-retry',
          resumed: false,
          call: async () => ({}),
          close: async () => {},
        };
      },
    });
    const retrySecret = await f.connect();
    expect((await f.start(retrySecret, 'attempt-1')).error).toBeDefined();
    expect((await f.start(retrySecret, 'attempt-2')).error).toBeUndefined();
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      const idleSecret = await f.connect();
      vi.setSystemTime(Date.now() + 10 * 60_000 + 1);
      expect((await f.rpc('models', {}, idleSecret)).error.code).toBe('UNAUTHORIZED');
    } finally {
      vi.useRealTimers();
    }
  });
  it('keeps revokeConfirmed working when an ephemeral grant finishes during confirmation and drops ephemeral grants on close failure', async () => {
    let mode: 'always' | 'once' = 'always';
    let failClose = false;
    const f = await fixture({
      approve: async (_signal, _client, register) => {
        register(() => true);
        return { mode, createVisibleSessions: false };
      },
      open: async () => ({
        id: 'native-close-guard',
        resumed: false,
        call: async () => ({}),
        close: async () => {
          if (failClose) throw new Error('close failed');
        },
      }),
    });
    const permanent = await f.connect({ id: 'org.example.perm', name: 'Perm' });
    mode = 'once';
    const ephemeral = await f.connect({ id: 'org.example.once', name: 'Once' });
    const [firstOpen, secondOpen] = await Promise.all([
      f.start(ephemeral, 'race-1'),
      f.start(ephemeral, 'race-2'),
    ]);
    expect([firstOpen.error, secondOpen.error].filter(Boolean)).toHaveLength(1);
    const activeId = firstOpen.error ? 'race-2' : 'race-1';
    const authority = f.server().captureGrantAuthority(undefined);
    expect(authority()).toBe(true);
    failClose = true;
    const closeResult = await f.rpc('session/close', { sessionId: activeId }, ephemeral);
    failClose = false;
    expect(closeResult.error.code).toBe('RUNTIME_CLOSE_UNCONFIRMED');
    expect((await f.rpc('models', {}, ephemeral)).error.code).toBe('UNAUTHORIZED');
    expect(authority()).toBe(true);
    expect(await f.server().revokeConfirmed(undefined, () => {})).toBe(true);
    expect((await f.rpc('models', {}, permanent)).error.code).toBe('UNAUTHORIZED');
    expect(f.server().connections()).toEqual([]);
  });
});
