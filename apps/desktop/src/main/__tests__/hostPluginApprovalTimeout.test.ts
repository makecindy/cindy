import { afterEach, expect, it, vi } from 'vitest';
import { findHostIpcEntry, hostIpcFingerprint, hostIpcPath } from '@cindy/maker-shared/host-ipc-registry';
import { createHostIpcProxy } from '../host-ipc-proxy';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming';

const transport = vi.hoisted(() => vi.fn());
vi.mock('undici', () => ({ request: transport }));

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  transport.mockReset();
});

it.each(['ghosts:request-task-approval', 'ghosts:request-ui-approval'])(
  'keeps %s connected for the original window decision and bounds a missing reply', async channel => {
    vi.useFakeTimers();
    const entry = findHostIpcEntry(channel)!;
    const owner = { dataOwnerId: 'account', ownerGeneration: 1, canEnterApp: true };
    const document = new AbortController();
    const stream = { id: 'connection', owner, instance: 'host', signal: document.signal };
    const result = channel === 'ghosts:request-task-approval' ? { granted: true } : { granted: true, state: 'enabled' };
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
    const invoke = () => proxy.invoke(entry, ['sample'], { id: 'window', signal: document.signal });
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
