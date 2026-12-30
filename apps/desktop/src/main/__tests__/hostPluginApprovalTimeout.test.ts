import { afterEach, expect, it, vi } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { GHOST_PIPE_CALL_MAX_TOTAL_MS } from '../../shared/ghost';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming';

const transport = vi.hoisted(() => vi.fn());
vi.mock('undici', () => ({ request: transport }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  transport.mockReset();
});

const localPackage = '/sample.cindy';
const expectedPackageSha256 = 'a'.repeat(64);
const installed = { ghost: { id: 'sample' } };

it.each([
  { channel: 'ghosts:request-task-approval', args: ['sample'], result: { granted: true } },
  { channel: 'ghosts:request-ui-approval', args: ['sample'], result: { granted: true, state: 'enabled' } },
  { channel: 'ghosts:install', args: [localPackage, { expectedPackageSha256 }], result: installed },
  { channel: 'ghosts:update', args: [localPackage, {
    expectedPackageSha256, expectedInstalledApproval: 'approval', expectedInstalledInstanceId: 'sample',
  }], result: installed },
])(
  'keeps $channel connected for the original window decision and bounds a missing reply', async ({ channel, args, result }) => {
    vi.useFakeTimers();
    const entry = findHostIpcEntry(channel)!;
    const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
    const document = new AbortController();
    const stream = { id: 'connection', owner, instance: 'host', signal: document.signal };
    const decision = Promise.withResolvers<void>();
    const wait = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      void decision.promise.then(resolve);
    });
    let negotiations = 0;
    vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
      if (url.endsWith('ipc-manifest')) {
        negotiations++;
        return Response.json({ protocol: 1, instanceId: 'host',
          entries: [{ channel, fingerprint: hostIpcFingerprint(entry) }] });
      }
      if (url.endsWith(hostIpcPath(channel))) {
        await wait(init.signal!);
        return Response.json({ ok: true, result });
      }
      return Response.json({ ok: true, result: 'ticket' });
    });
    transport.mockImplementation(async (_url: string, options: { signal: AbortSignal }) => {
      await wait(options.signal);
      return { statusCode: 200, body: Response.json({ ok: true, result }) };
    });
    const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
      modelConnection: () => stream, readOwner: () => owner, applyAuthState: vi.fn() });
    const invoke = () => proxy.invoke(entry, args, { id: 'window', signal: document.signal });
    try {
      const pending = invoke().catch(error => error);
      await vi.advanceTimersByTimeAsync(HOST_CONFIRM_TIMEOUT_MS - 1);
      decision.resolve();
      await expect(pending).resolves.toEqual(result);
      expect(transport).toHaveBeenCalledOnce();
      expect(transport.mock.calls[0]![1]).toMatchObject({ headersTimeout: entry.timeoutMs, bodyTimeout: entry.timeoutMs });
      expect(entry.timeoutMs).toBe(HOST_CONFIRM_TIMEOUT_MS + 30_000);
      transport.mockImplementationOnce((_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
      const expired = expect(invoke()).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      await vi.advanceTimersByTimeAsync(entry.timeoutMs!);
      await expired;
      expect(transport).toHaveBeenCalledTimes(2);
      const beforeFailure = negotiations;
      transport.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNREFUSED' }));
      await expect(invoke()).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
      expect(transport).toHaveBeenCalledTimes(3);
      transport.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNRESET' }));
      await expect(invoke()).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      expect(negotiations).toBe(beforeFailure + 1);
    } finally {
      document.abort();
    }
  },
);

it.each([
  { channel: 'maker:llamacpp:download', args: [{ repo: 'org/repo', file: 'model.gguf' }], result: undefined },
  { channel: 'maker:llamacpp:install', args: [], result: undefined },
])(
  'routes $channel through undici with its extended 24-hour transport timeout', async ({ channel, args, result }) => {
    vi.useFakeTimers();
    const entry = findHostIpcEntry(channel)!;
    const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
    const document = new AbortController();
    const stream = { id: 'connection', owner, instance: 'host', signal: document.signal };
    const decision = Promise.withResolvers<void>();
    const wait = (signal: AbortSignal) => new Promise<void>((resolve, reject) => {
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      void decision.promise.then(resolve);
    });
    vi.stubGlobal('fetch', async (url: string) => {
      if (url.endsWith('ipc-manifest')) {
        return Response.json({ protocol: 1, instanceId: 'host',
          entries: [{ channel, fingerprint: hostIpcFingerprint(entry) }] });
      }
      if (url.endsWith(hostIpcPath(channel))) {
        throw new Error(`unexpected fetch for ${url}`);
      }
      return Response.json({ ok: true, result: 'ticket' });
    });
    transport.mockImplementation(async (_url: string, options: { signal: AbortSignal }) => {
      await wait(options.signal);
      return { statusCode: 200, body: Response.json({ ok: true, result }) };
    });
    const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
      modelConnection: () => stream, readOwner: () => owner, applyAuthState: vi.fn() });
    const invoke = () => proxy.invoke(entry, args, { id: 'window', signal: document.signal });
    try {
      const pending = invoke().catch(error => error);
      await vi.advanceTimersByTimeAsync(600_000);
      decision.resolve();
      await expect(pending).resolves.toEqual(result);
      expect(entry.timeoutMs).toBe(86_400_000);
      expect(transport).toHaveBeenCalledOnce();
      expect(transport.mock.calls[0]![1]).toMatchObject({
        headersTimeout: 86_400_000,
        bodyTimeout: 86_400_000,
      });
      transport.mockImplementationOnce((_url: string, { signal }: { signal: AbortSignal }) =>
        new Promise((_resolve, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true })));
      const expired = expect(invoke()).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
      await vi.advanceTimersByTimeAsync(entry.timeoutMs!);
      await expired;
      transport.mockRejectedValueOnce(Object.assign(new Error(), { code: 'ECONNREFUSED' }));
      await expect(invoke()).rejects.toMatchObject({ code: 'CONNECTION_FAILED' });
      transport.mockRejectedValueOnce(Object.assign(new Error(), { code: 'UND_ERR_HEADERS_TIMEOUT' }));
      await expect(invoke()).rejects.toMatchObject({ code: 'RESULT_UNKNOWN' });
    } finally {
      document.abort();
    }
  },
);

it('routes 300s boundary channels through undici and maps undici timeouts on non-acceptedWork reads to CONNECTION_TIMEOUT', async () => {
  const entry = {
    ...findHostIpcEntry('maker:llamacpp:status')!,
    channel: 'maker:llamacpp:status',
    access: 'read' as const,
    awaitsAcceptedWork: undefined,
    timeoutMs: 300_000,
  };
  const shortEntry = findHostIpcEntry('maker:llamacpp:status')!;
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const document = new AbortController();
  const stream = { id: 'connection', owner, instance: 'host', signal: document.signal };
  const fetchCalls: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    fetchCalls.push(url);
    if (url.endsWith('ipc-manifest')) {
      return Response.json({
        protocol: 1,
        instanceId: 'host',
        entries: [
          { channel: entry.channel, fingerprint: hostIpcFingerprint(entry) },
        ],
      });
    }
    if (url.endsWith(hostIpcPath(entry.channel))) {
      return Response.json({ ok: true, result: { installed: true } });
    }
    return Response.json({ ok: true, result: 'ticket' });
  });
  transport.mockRejectedValueOnce(Object.assign(new Error('headers timeout'), { code: 'UND_ERR_HEADERS_TIMEOUT' }));
  const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
    modelConnection: () => stream, readOwner: () => owner, applyAuthState: vi.fn() });
  try {
    await expect(proxy.invoke(entry, [], { id: 'window', signal: document.signal }))
      .rejects.toMatchObject({ code: 'CONNECTION_TIMEOUT' });
    expect(transport).toHaveBeenCalledOnce();
    expect(transport.mock.calls[0]![1]).toMatchObject({
      headersTimeout: 300_000,
      bodyTimeout: 300_000,
    });
    expect(fetchCalls.filter(url => url.endsWith(hostIpcPath(entry.channel)))).toHaveLength(0);
    const shortProxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
      modelConnection: () => stream, readOwner: () => owner, applyAuthState: vi.fn() });
    vi.stubGlobal('fetch', async (url: string) => {
      fetchCalls.push(url);
      if (url.endsWith('ipc-manifest')) {
        return Response.json({
          protocol: 1,
          instanceId: 'host',
          entries: [{ channel: shortEntry.channel, fingerprint: hostIpcFingerprint(shortEntry) }],
        });
      }
      if (url.endsWith(hostIpcPath(shortEntry.channel))) {
        return Response.json({ ok: true, result: { installed: true } });
      }
      return Response.json({ ok: true, result: 'ticket' });
    });
    await expect(shortProxy.invoke(shortEntry, [], { id: 'window', signal: document.signal }))
      .resolves.toEqual({ installed: true });
    expect(transport).toHaveBeenCalledOnce();
    expect(fetchCalls.filter(url => url.endsWith(hostIpcPath(shortEntry.channel)))).toHaveLength(1);
  } finally {
    document.abort();
  }
});

it('keeps injected deps.fetch in charge for long-timeout channels', async () => {
  const entry = findHostIpcEntry('maker:llamacpp:download')!;
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const document = new AbortController();
  const stream = { id: 'connection', owner, instance: 'host', signal: document.signal };
  const injectedFetch = vi.fn(async (url: string | URL) => {
    const href = String(url);
    if (href.endsWith('ipc-manifest')) {
      return Response.json({
        protocol: 1,
        instanceId: 'host',
        entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }],
      });
    }
    if (href.endsWith(hostIpcPath(entry.channel))) {
      return Response.json({ ok: true, result: undefined });
    }
    return Response.json({ ok: true, result: 'ticket' });
  });
  const proxy = createHostIpcProxy({
    baseUrl: 'http://127.0.0.1',
    token: 'fixture',
    instanceId: 'host',
    fetch: injectedFetch as unknown as typeof fetch,
    modelConnection: () => stream,
    readOwner: () => owner,
    applyAuthState: vi.fn(),
  });
  try {
    await expect(
      proxy.invoke(entry, [{ repo: 'org/repo', file: 'model.gguf' }], { id: 'window', signal: document.signal }),
    ).resolves.toBeUndefined();
    expect(transport).not.toHaveBeenCalled();
    expect(injectedFetch).toHaveBeenCalled();
  } finally {
    document.abort();
  }
});

it('keeps a plugin action connected for as long as the plugin may run', async () => {
  vi.useFakeTimers();
  const entry = findHostIpcEntry('plugin-ui:actions')!;
  const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
  const document = new AbortController();
  const stream = { id: 'connection', owner, instance: 'host', signal: document.signal };
  vi.stubGlobal('fetch', async (url: string) => url.endsWith('ipc-manifest')
    ? Response.json({ protocol: 1, instanceId: 'host', entries: [{ channel: entry.channel, fingerprint: hostIpcFingerprint(entry) }] })
    : Response.json({ ok: true, result: 'ticket' }));
  transport.mockImplementation((_url: string, { signal }: { signal: AbortSignal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    setTimeout(() => resolve({ statusCode: 200, body: Response.json({ ok: true, result: 'done' }) }), GHOST_PIPE_CALL_MAX_TOTAL_MS);
  }));
  const proxy = createHostIpcProxy({ baseUrl: 'http://127.0.0.1', token: 'fixture', instanceId: 'host',
    modelConnection: () => stream, readOwner: () => owner, applyAuthState: vi.fn() });
  try {
    const pending = proxy.invoke(entry, [{ action: 'plugin-action', sessionId: null, input: {}, sideWindow: false,
      environment: { region: 'global', window: { visible: true, focused: true } } }], { id: 'window', signal: document.signal }).catch(error => error);
    await vi.advanceTimersByTimeAsync(GHOST_PIPE_CALL_MAX_TOTAL_MS);
    await expect(pending).resolves.toBe('done');
    expect(entry.timeoutMs).toBeGreaterThan(GHOST_PIPE_CALL_MAX_TOTAL_MS);
    expect(transport.mock.calls[0]![1]).toMatchObject({ headersTimeout: entry.timeoutMs, bodyTimeout: entry.timeoutMs });
  } finally {
    document.abort();
  }
});
