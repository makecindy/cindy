import { describe, expect, it, vi } from 'vitest';

import { AppServerHost, CodexNativeInitializationStoppedError } from './host.js';
import type { Logger } from '../../../interfaces/logger.js';
import type { Transport, LineHandler, StderrHandler, CloseHandler } from './transport.js';

class HangingTransport implements Transport {
  private readonly closeHandlers = new Set<CloseHandler>();

  async writeLine(_line: string): Promise<void> {
  }

  onLine(_handler: LineHandler): () => void {
    return () => {};
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStderr(_handler: StderrHandler): () => void {
    return () => {};
  }

  async close(reason = 'test close'): Promise<void> {
    for (const handler of this.closeHandlers) handler({ reason });
  }
}

class DelayedTransport implements Transport {
  private readonly lineHandlers = new Set<LineHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();

  constructor(private readonly respondDelayMs: number) {}

  async writeLine(line: string): Promise<void> {
    const msg = JSON.parse(line) as { id?: unknown };
    if (msg.id == null) return;
    setTimeout(() => {
      const result = {
        userAgent: 'mock-codex/test',
        codexHome: '/tmp/codex-home',
        platformOs: 'linux',
      };
      for (const handler of this.lineHandlers) handler(JSON.stringify({ id: msg.id, result }));
    }, this.respondDelayMs);
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStderr(_handler: StderrHandler): () => void {
    return () => {};
  }

  async close(reason = 'test close'): Promise<void> {
    for (const handler of this.closeHandlers) handler({ reason });
  }
}

class RejectedInitializeTransport implements Transport {
  private readonly lineHandlers = new Set<LineHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();
  closed = false;

  async writeLine(line: string): Promise<void> {
    const message = JSON.parse(line) as { id?: unknown; method?: string };
    if (message.id == null || message.method !== 'initialize') return;
    for (const handler of this.lineHandlers) {
      handler(JSON.stringify({
        id: message.id,
        error: { code: -32_000, message: 'initialize boom' },
      }));
    }
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStderr(_handler: StderrHandler): () => void {
    return () => {};
  }

  async close(reason = 'test close'): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    for (const handler of this.closeHandlers) handler({ reason });
  }
}

class NotificationTransport implements Transport {
  private readonly lineHandlers = new Set<LineHandler>();
  private readonly closeHandlers = new Set<CloseHandler>();
  readonly lines: string[] = [];

  constructor(
    private readonly resultForMethod?: (method: string) => unknown,
  ) {}

  async writeLine(line: string): Promise<void> {
    this.lines.push(line);
    const msg = JSON.parse(line) as { id?: unknown; method?: string };
    if (msg.id == null) return;
    const result = msg.method === 'initialize'
      ? {
          userAgent: 'mock-codex/test',
          codexHome: '/tmp/codex-home',
          platformOs: 'linux',
        }
      : this.resultForMethod?.(msg.method ?? '') ?? {};
    this.emit({ id: msg.id, result });
  }

  onLine(handler: LineHandler): () => void {
    this.lineHandlers.add(handler);
    return () => this.lineHandlers.delete(handler);
  }

  onClose(handler: CloseHandler): () => void {
    this.closeHandlers.add(handler);
    return () => this.closeHandlers.delete(handler);
  }

  onStderr(_handler: StderrHandler): () => void {
    return () => {};
  }

  async close(reason = 'test close'): Promise<void> {
    for (const handler of this.closeHandlers) handler({ reason });
  }

  emit(message: unknown): void {
    const line = JSON.stringify(message);
    for (const handler of this.lineHandlers) handler(line);
  }
}

it('keeps missing or mismatched startup catalog evidence unconfirmed until a new process starts', async () => {
  let configured: string | null | undefined = '/custom.json';
  const pinned = { kind: 'pinned', catalogPath: '/fixed.json', extraArgs: ['-c', 'model_catalog_json="/fixed.json"'] } as const;
  const prepare = vi.fn<NonNullable<ConstructorParameters<typeof AppServerHost>[0]['prepareNativeRequestCatalog']>>()
    .mockRejectedValueOnce(new Error('cannot write catalog'))
    .mockResolvedValue({ kind: 'default' })
    .mockResolvedValueOnce({ kind: 'default' })
    .mockResolvedValueOnce({ kind: 'default' })
    .mockResolvedValueOnce({ ...pinned, extraArgs: [...pinned.extraArgs] });
  const createTransport = vi.fn((_model?: string, args?: string[]) => new NotificationTransport(method =>
    method === 'config/read' ? { config: { model_catalog_json: args ? pinned.catalogPath : configured } } : undefined));
  const host = new AppServerHost({ prepareNativeRequestCatalog: prepare, createTransport,
    logger, clientInfo: { name: 'test', version: '0' } });
  try {
    await host.ensureStarted();
    configured = null;
    await expect(host.request('config/read')).resolves.toEqual({ config: { model_catalog_json: null } });
    expect(host.getNativeRequestCatalog()).toEqual({ kind: 'unconfirmed' });
    await host.shutdown();

    for (const value of [undefined, '/foreign.json']) {
      configured = value;
      await host.ensureStarted();
      expect(host.getNativeRequestCatalog()).toEqual({ kind: 'unconfirmed' });
      await host.shutdown();
    }

    await host.ensureStarted();
    expect(host.getNativeRequestCatalog()).toEqual(pinned);
    expect(createTransport).toHaveBeenLastCalledWith(undefined, pinned.extraArgs);
    await host.shutdown();
    expect(host.getNativeRequestCatalog()).toEqual({ kind: 'unconfirmed' });

    configured = null;
    await host.ensureStarted();
    expect(host.getNativeRequestCatalog()).toEqual({ kind: 'default' });
    expect(createTransport).toHaveBeenLastCalledWith(undefined);
    expect(prepare).toHaveBeenCalledTimes(5);
  } finally {
    await host.retire();
  }
});

describe('concrete writer candidate proof', () => {
  it.each(['request', 'notification', 'subscription'])('retains %s evidence until confirmed process exit', async (source) => {
    const transports: NotificationTransport[] = [];
    const host = new AppServerHost({ createTransport: () => {
      const transport = new NotificationTransport(); transports.push(transport); return transport;
    }, logger, clientInfo: { name: 'test', version: '0' } });
    try {
      await host.ensureStarted();
      expect(host.writerCandidate).toBeNull();
      await host.request('thread/loaded/list');
      expect(host.writerCandidate).toBeNull();
      if (source === 'request') await host.request('thread/resume', { threadId: 'source' });
      if (source === 'notification') transports[0].emit({ method: 'thread/started', params: { thread: { id: 'source' } } });
      if (source === 'subscription') host.subscribeThread('source', {});
      const proof = host.writerCandidate;
      expect(proof).not.toBeNull();
      const close = vi.spyOn(transports[0], 'close').mockRejectedValueOnce(new Error('exit not proven'));
      await expect(host.shutdown('test', { throwOnTransportError: true })).rejects.toThrow('exit not proven');
      expect(host.writerCandidate).toBe(proof);
      close.mockRestore();
      await host.shutdown('confirmed', { throwOnTransportError: true });
      expect(host.writerCandidate).toBeNull();
      await host.ensureStarted();
      expect(host.writerCandidate).toBeNull();
      transports[0].emit({ method: 'thread/started', params: { thread: { id: 'source' } } });
      expect(host.writerCandidate).toBeNull();
      await host.request('thread/start');
      expect(host.writerCandidate).not.toBe(proof);
      expect(host.writerCandidate).not.toBeNull();
    } finally { await host.retire(); }
  });
});

describe('AppServerHost isolated account lifecycle', () => {
  it.each([false, true])('rejects persistent native policy before task dispatch (OAuth: %s)', async oauth => {
    const transport = new NotificationTransport(() => ({ config: { cli_auth_credentials_store: 'file' } }));
    const readTokens = vi.fn(async () => ({ accessToken: 'fixture-token', chatgptAccountId: 'account-b' }));
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' }, requireEphemeralAuth: true,
      ...(oauth ? { externalAuth: { readTokens } } : {}),
    });
    try {
      await expect(host.request('thread/resume', { threadId: 'fixture' })).rejects.toThrow('isolated account authentication');
      const methods = transport.lines.map(line => JSON.parse(line).method);
      expect(methods).not.toContain('account/login/start');
      expect(methods).not.toContain('thread/resume');
      expect(readTokens).not.toHaveBeenCalled();
    } finally { await host.retire(); }
  });

  it('never installs a credential read that finishes after retirement', async () => {
    const transport = new NotificationTransport(() => ({ config: { cli_auth_credentials_store: 'ephemeral' } }));
    let resolve!: (value: { accessToken: string; chatgptAccountId: string }) => void;
    const readTokens = vi.fn(() => new Promise<{ accessToken: string; chatgptAccountId: string }>(done => { resolve = done; }));
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' }, externalAuth: { readTokens },
    });
    const pending = host.ensureStarted();
    const rejected = expect(pending).rejects.toThrow();
    await vi.waitFor(() => expect(readTokens).toHaveBeenCalledOnce());
    const retiring = host.retire();
    resolve({ accessToken: 'late-fixture-secret', chatgptAccountId: 'account-b' });
    await retiring;
    await rejected;
    expect(transport.lines.join('\n')).not.toContain('late-fixture-secret');
  });
});

describe('AppServerHost assistant text delta routing', () => {
  it.each(['thread/start', 'thread/fork', 'thread/resume'] as const)('keeps %s proof current across a startup shutdown', async method => {
    const oldTransport = new NotificationTransport();
    const transport = new NotificationTransport();
    const createTransport = vi.fn().mockReturnValueOnce(oldTransport).mockReturnValue(transport);
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    await host.ensureStarted();
    let releaseStartup!: () => void;
    const startupGate = new Promise<void>(resolve => { releaseStartup = resolve; });
    let markPreparing!: () => void;
    const preparing = new Promise<void>(resolve => { markPreparing = resolve; });
    const ensureStarted = host.ensureStarted.bind(host);
    vi.spyOn(host, 'ensureStarted').mockImplementationOnce(async () => { markPreparing(); await startupGate; return ensureStarted(); });
    let markWritten!: () => void;
    const written = new Promise<void>(resolve => { markWritten = resolve; });
    const write = transport.writeLine.bind(transport);
    vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
      if (JSON.parse(line).method === method) { transport.lines.push(line); markWritten(); return; }
      await write(line);
    });
    vi.useFakeTimers();
    const owner = {};
    try {
      const pending = host.request(method, { threadId: 'startup-owner' }, { threadOwner: owner, timeoutMs: 50 }).catch(error => error);
      await preparing;
      await host.shutdown();
      releaseStartup();
      if (method !== 'thread/resume') await written;
      await vi.advanceTimersByTimeAsync(50);
      const error = await pending;
      if (method === 'thread/resume') {
        expect(error).toMatchObject({ message: expect.stringMatching(/superseded/) });
        await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
      } else await expect(host.releaseUncommittedThreadOwner(owner)).rejects.toThrow(/unconfirmed|awaiting host exit/);
    } finally { releaseStartup(); await host.shutdown(); vi.useRealTimers(); }
  });

  it.each(['thread/start', 'thread/fork'] as const)('invalidates old proof before %s acquisition outcomes', async method => {
    for (const outcome of ['accepted', 'rejected', 'before-dispatch', 'timeout', 'write-failed'] as const) {
      const transport = new NotificationTransport();
      const host = new AppServerHost({ createTransport: () => transport, logger,
        clientInfo: { name: 'cindy-test', version: '0.0.0' } });
      const owner = {};
      const write = transport.writeLine.bind(transport);
      let writtenId: unknown;
      let markWritten!: () => void;
      const written = new Promise<void>(resolve => { markWritten = resolve; });
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        const msg = JSON.parse(line);
        if (msg.method === 'thread/resume') {
          transport.emit({ id: msg.id, error: { code: -32600, message: 'no rollout found for thread id old-thread' } }); return;
        }
        if (msg.method === method) {
          transport.lines.push(line); writtenId = msg.id; markWritten();
          if (outcome === 'timeout') return;
          if (outcome === 'write-failed') throw new Error('fixture native write failed');
          if (outcome === 'rejected') transport.emit({ id: msg.id, error: { code: -32000, message: 'fixture acquisition rejected' } });
          else transport.emit({ id: msg.id, result: { thread: { id: 'new-thread' } } });
          return;
        }
        await write(line);
      });
      try {
        await expect(host.request('thread/resume', { threadId: 'old-thread' }, { threadOwner: owner })).rejects.toThrow('no rollout');
        await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
        vi.useFakeTimers();
        const acquisition = host.request(method, {}, { threadOwner: owner, timeoutMs: 50,
          beforeDispatch: () => { if (outcome === 'before-dispatch') throw new Error('fixture cancelled before write'); },
        }).catch(error => error);
        if (outcome === 'timeout') { await written; await vi.advanceTimersByTimeAsync(50); }
        await acquisition;
        if (outcome === 'timeout' || outcome === 'write-failed') {
          await expect(host.releaseUncommittedThreadOwner(owner)).rejects.toThrow(/unconfirmed|awaiting host exit/);
          transport.emit({ id: writtenId, result: { thread: { id: 'late-thread' } } });
          await expect(host.releaseUncommittedThreadOwner(owner)).rejects.toThrow(/unconfirmed|awaiting host exit/);
        } else await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
        await host.shutdown();
        await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
      } finally { await host.shutdown(); vi.useRealTimers(); }
    }
  });

  it.each([false, true])('settles rejected startup proof with same live owner=%s', async sameOwner => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    const oldOwner = {};
    try {
      await host.request('thread/resume', { threadId: 'rejected-proof' }, { threadOwner: oldOwner });
      const subscription = host.subscribeThread('rejected-proof', {}, oldOwner);
      const owner = sameOwner ? oldOwner : {};
      let confirmed = false;
      const proof = host.whenThreadOwnerReleased(owner).then(() => { confirmed = true; });
      const write = transport.writeLine.bind(transport);
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        const msg = JSON.parse(line);
        if (msg.method === 'thread/resume') {
          transport.emit({ id: msg.id, error: { code: -32000, message: 'fixture resume rejected' } }); return;
        }
        await write(line);
      });
      await expect(host.request('thread/resume', { threadId: 'rejected-proof' }, { threadOwner: owner })).rejects.toThrow('fixture resume rejected');
      await Promise.resolve();
      expect(confirmed).toBe(!sameOwner);
      if (!sameOwner) await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
      await subscription.release();
      await proof;
    } finally { await host.shutdown(); }
  });

  it.each([false, true])('unloads a failed replacement after predecessor release (same owner=%s)', async sameOwner => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    try {
      const oldOwner = {};
      await host.request('thread/resume', { threadId: 'released-predecessor' }, { threadOwner: oldOwner });
      const subscription = host.subscribeThread('released-predecessor', {}, oldOwner);
      let markWritten!: () => void;
      const written = new Promise<void>(resolve => { markWritten = resolve; });
      const write = transport.writeLine.bind(transport);
      let heldId: unknown;
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        const msg = JSON.parse(line);
        if (msg.method === 'thread/unsubscribe' && heldId === undefined) {
          heldId = msg.id; transport.lines.push(line); markWritten(); return;
        }
        await write(line);
      });
      const released = subscription.release();
      await written;
      const owner = sameOwner ? oldOwner : {};
      const replacement = host.request('thread/resume', { threadId: 'released-predecessor' }, { threadOwner: owner });
      transport.emit({ id: heldId, result: { status: 'unsubscribed' } });
      await released;
      await replacement;
      await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
      expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe')).toHaveLength(2);
    } finally { await host.shutdown(); }
  });

  it('confirms discarded startup owners only after actual shutdown completes', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    const owner = {};
    const lateOwner = {};
    await host.request('thread/resume', { threadId: 'shutdown-late-observer' }, { threadOwner: lateOwner });
    let releaseClose!: () => void;
    const closeGate = new Promise<void>(resolve => { releaseClose = resolve; });
    const close = transport.close.bind(transport);
    vi.spyOn(transport, 'close').mockImplementation(async reason => { await closeGate; await close(reason); });
    const write = transport.writeLine.bind(transport);
    let markWritten!: () => void;
    const written = new Promise<void>(resolve => { markWritten = resolve; });
    vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
      if (JSON.parse(line).method === 'thread/resume') { transport.lines.push(line); markWritten(); return; }
      await write(line);
    });
    const pending = host.request('thread/resume', { threadId: 'shutdown-pending' }, { threadOwner: owner }).catch(error => error);
    await written;
    const shutdown = host.shutdown();
    let released = false;
    const proof = host.whenThreadOwnerReleased(owner).then(() => { released = true; });
    try {
      await Promise.resolve();
      expect(released).toBe(false);
      await expect(host.releaseUncommittedThreadOwner(lateOwner)).rejects.toThrow('awaiting host exit');
      releaseClose();
      await shutdown;
      await pending;
      await expect(host.releaseUncommittedThreadOwner(owner)).resolves.toBe(true);
      await expect(host.releaseUncommittedThreadOwner(lateOwner)).resolves.toBe(true);
      await proof;
      expect(released).toBe(true);
      await host.whenThreadOwnerReleased(owner);
      await host.whenThreadOwnerReleased(lateOwner);
    } finally { releaseClose(); await host.shutdown(); }
  });

  it('R6 keeps cleanup reachable after a resumed replacement fails before subscription', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    try {
      const oldOwner = {};
      await host.request('thread/resume', { threadId: 'post-resume-failure' }, { threadOwner: oldOwner });
      const subscription = host.subscribeThread('post-resume-failure', {}, oldOwner);
      const replacementOwner = {};
      await expect((async () => {
        await host.request('thread/resume', { threadId: 'post-resume-failure' }, { threadOwner: replacementOwner });
        throw new Error('fixture post-resume startup failed');
      })()).rejects.toThrow('fixture post-resume startup failed');
      await host.releaseUncommittedThreadOwner(replacementOwner);
      await subscription.release();
      expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe'))
        .toHaveLength(1);
    } finally { await host.shutdown(); }
  });
  it('R6 reports a deferred unsubscribe failure to the original release caller', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    try {
      const oldOwner = {};
      await host.request('thread/resume', { threadId: 'deferred-failure' }, { threadOwner: oldOwner });
      const subscription = host.subscribeThread('deferred-failure', {}, oldOwner);
      let markWritten!: () => void;
      const written = new Promise<void>(resolve => { markWritten = resolve; });
      let resumeId: unknown;
      const write = transport.writeLine.bind(transport);
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        const msg = JSON.parse(line);
        if (msg.method === 'thread/resume') { resumeId = msg.id; markWritten(); return; }
        if (msg.method === 'thread/unsubscribe') {
          transport.emit({ id: msg.id, error: { code: -32000, message: 'fixture unsubscribe rejected' } }); return;
        }
        return write(line);
      });
      const replacement = host.request('thread/resume', { threadId: 'deferred-failure' }, { threadOwner: {} });
      const replacementResult = replacement.catch(error => error);
      await written;
      const releaseResult = subscription.release().then(() => ({ ok: true }), error => ({ ok: false, error }));
      transport.emit({ id: resumeId, error: { code: -32000, message: 'fixture replacement rejected' } });
      await replacementResult;
      expect(await releaseResult).toMatchObject({ ok: false, error: expect.any(Error) });
    } finally { await host.shutdown(); }
  });
  it.each(['live', 'released', 'late-cleanup', 'newer', 'rejected-newer', 'newer-first', 'same-owner-newer'] as const)(
    'settles a rejected replacement with %s ownership', async phase => {
      const transport = new NotificationTransport();
      const host = new AppServerHost({ createTransport: () => transport, logger,
        clientInfo: { name: 'cindy-test', version: '0.0.0' } });
      try {
        const oldOwner = {};
        await host.request('thread/resume', { threadId: 'rejected-replacement' }, { threadOwner: oldOwner });
        const oldSubscription = phase === 'late-cleanup' ? null : host.subscribeThread('rejected-replacement', {}, oldOwner);
        const oldClaim = host.captureThreadResumeOwnership('rejected-replacement');
        const requests: unknown[] = [];
        const write = transport.writeLine.bind(transport);
        vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
          const msg = JSON.parse(line);
          if (msg.method === 'thread/resume') { requests.push(msg.id); return; }
          return write(line);
        });
        const replacementOwner = {};
        const replacement = host.request('thread/resume', { threadId: 'rejected-replacement' }, { threadOwner: replacementOwner });
        const rejected = expect(replacement).rejects.toThrow('fixture replacement rejected');
        await vi.waitFor(() => expect(requests).toHaveLength(1));
        const earlyRelease = phase === 'released' ? oldSubscription!.release()
          : phase === 'late-cleanup' ? host.unsubscribeThread('rejected-replacement', oldClaim) : null;
        void earlyRelease?.catch(() => {});
        const hasNewer = phase === 'newer' || phase === 'rejected-newer' || phase === 'newer-first' || phase === 'same-owner-newer';
        const newerOwner = phase === 'same-owner-newer' ? replacementOwner : {};
        const newer = hasNewer ? host.request('thread/resume', { threadId: 'rejected-replacement' },
          { threadOwner: newerOwner }) : null;
        const newerResult = newer?.catch(error => error);
        if (newer) await vi.waitFor(() => expect(requests).toHaveLength(2));
        if (phase === 'newer-first') {
          transport.emit({ id: requests[1], error: { code: -32000, message: 'newer replacement rejected' } });
          await newerResult;
        }
        transport.emit({ id: requests[0], error: { code: -32000, message: 'fixture replacement rejected' } });
        await rejected;
        if (newer && phase !== 'newer-first') {
          transport.emit(phase === 'rejected-newer'
            ? { id: requests[1], error: { code: -32000, message: 'newer replacement rejected' } }
            : { id: requests[1], result: {} });
          await newerResult;
          if (phase !== 'rejected-newer') host.subscribeThread('rejected-replacement', {}, newerOwner);
        }
        await earlyRelease;
        await oldSubscription?.release();
        const adopted = phase === 'newer' || phase === 'same-owner-newer';
        expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe'))
          .toHaveLength(adopted ? 0 : 1);
        await host.request('turn/start', { threadId: 'healthy-peer', input: [] });
      } finally { await host.shutdown(); }
    });
  it.each(['timeout', 'not-dispatched'] as const)('uses dispatch proof rather than treating %s as native rejection', async phase => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    try {
      const oldOwner = {};
      await host.request('thread/resume', { threadId: 'uncertain-replacement' }, { threadOwner: oldOwner });
      const subscription = host.subscribeThread('uncertain-replacement', {}, oldOwner);
      let markWritten!: () => void;
      const written = new Promise<void>(resolve => { markWritten = resolve; });
      const write = transport.writeLine.bind(transport);
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        if (JSON.parse(line).method === 'thread/resume') { markWritten(); return; }
        return write(line);
      });
      if (phase === 'timeout') vi.useFakeTimers();
      const replacementOwner = {};
      const replacement = host.request('thread/resume', { threadId: 'uncertain-replacement' }, {
        threadOwner: replacementOwner, timeoutMs: 50,
        beforeDispatch: () => { if (phase === 'not-dispatched') throw new Error('fixture dispatch cancelled'); },
      });
      const rejected = expect(replacement).rejects.toThrow(phase === 'timeout' ? /timed out/ : 'fixture dispatch cancelled');
      if (phase === 'timeout') {
        await written;
        const release = expect(subscription.release()).rejects.toThrow(/unconfirmed/);
        await vi.advanceTimersByTimeAsync(50);
        await release;
      }
      await rejected;
      if (phase !== 'timeout') {
        await expect(host.releaseUncommittedThreadOwner(replacementOwner)).resolves.toBe(true);
        await host.whenThreadOwnerReleased(replacementOwner);
        await subscription.release();
      }
      expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe'))
        .toHaveLength(phase === 'timeout' ? 0 : 1);
    } finally { await host.shutdown(); vi.useRealTimers(); }
  });
  it('bounds a release waiting for an uncommitted replacement and permits confirmed handoff', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger, threadUnsubscribeTimeoutMs: 50,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    try {
      const oldOwner = {};
      await host.request('thread/resume', { threadId: 'bounded-release' }, { threadOwner: oldOwner });
      const old = host.subscribeThread('bounded-release', {}, oldOwner);
      let written!: () => void;
      const dispatched = new Promise<void>(resolve => { written = resolve; });
      let resumeId: unknown;
      const write = transport.writeLine.bind(transport);
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        const msg = JSON.parse(line);
        if (msg.method === 'thread/resume') { resumeId = msg.id; written(); return; }
        return write(line);
      });
      vi.useFakeTimers();
      const owner = {};
      const replacement = host.request('thread/resume', { threadId: 'bounded-release' }, { threadOwner: owner });
      await dispatched;
      const release = expect(old.release()).rejects.toThrow('cleanup timed out waiting');
      await vi.advanceTimersByTimeAsync(50);
      await release;
      transport.emit({ id: resumeId, result: {} });
      await replacement;
      const committed = host.subscribeThread('bounded-release', {}, owner);
      await old.release();
      expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe')).toHaveLength(0);
      await committed.release();
    } finally { await host.shutdown(); vi.useRealTimers(); }
  });
  it.each(['profile', 'daemon', 'failed', 'subscribe-after'] as const)(
    'releases the same owner after a %s resume', async phase => {
      const transport = new NotificationTransport();
      const host = new AppServerHost({ createTransport: () => transport, logger,
        clientInfo: { name: 'cindy-test', version: '0.0.0' } });
      const threadOwner = {};
      try {
        await host.ensureStarted();
        if (phase !== 'daemon') await host.request('thread/resume', { threadId: 'same-handle' }, { threadOwner });
        const subscription = phase === 'subscribe-after' ? null : host.subscribeThread('same-handle', {}, threadOwner);
        if (phase === 'failed') {
          const write = transport.writeLine.bind(transport);
          vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
            const msg = JSON.parse(line);
            if (msg.method !== 'thread/resume') return write(line);
            transport.emit({ id: msg.id, error: { code: -32000, message: 'fixture resume rejected' } });
          });
          await expect(host.request('thread/resume', { threadId: 'same-handle' }, { threadOwner })).rejects.toThrow('fixture resume rejected');
        } else await host.request('thread/resume', { threadId: 'same-handle' }, { threadOwner });
        const active = subscription ?? host.subscribeThread('same-handle', {}, threadOwner);
        await active.release();
        expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe'))
          .toEqual([expect.objectContaining({ params: { threadId: 'same-handle' } })]);
        expect(host.activeSubscriptions).toBe(0);
      } finally { await host.shutdown(); }
    });
  it.each(['pending', 'pending-release', 'subscribed', 'unclaimed'] as const)('fences late cleanup with a %s replacement', async phase => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    try {
      await host.request('thread/resume', { threadId: 'recovering-thread' });
      const oldSubscription = phase === 'pending-release' ? host.subscribeThread('recovering-thread', {}) : null;
      const ownsResume = host.captureThreadResumeOwnership('recovering-thread');
      let written!: () => void;
      const dispatched = new Promise<void>(resolve => { written = resolve; });
      let pendingId: unknown;
      const write = transport.writeLine.bind(transport);
      vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
        const msg = JSON.parse(line);
        if (msg.method === 'thread/resume') {
          pendingId = msg.id; written(); return;
        }
        return write(line);
      });
      const replacement = phase === 'unclaimed' ? null : host.request('thread/resume', { threadId: 'recovering-thread' }, { threadOwner: {} });
      void replacement?.catch(() => {});
      if (replacement) await dispatched;
      if (phase === 'subscribed') {
        transport.emit({ id: pendingId, result: {} });
        await replacement;
        host.subscribeThread('recovering-thread', {});
      }
      const cleanup = oldSubscription ? oldSubscription.release() : host.unsubscribeThread('recovering-thread', ownsResume);
      expect(transport.lines.map(line => JSON.parse(line)).filter(msg => msg.method === 'thread/unsubscribe'))
        .toHaveLength(phase === 'unclaimed' ? 1 : 0);
      if (phase === 'pending' || phase === 'pending-release') {
        transport.emit({ id: pendingId, result: {} }); await replacement;
        host.subscribeThread('recovering-thread', {});
      }
      await cleanup;
      await host.request('turn/start', { threadId: 'healthy-peer', input: [] });
    } finally { await host.shutdown(); }
  });
  it('subscribes to dedicated agentMessage deltas and routes them to the owning thread', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const initialize = transport.lines
      .map((line) => JSON.parse(line) as { method?: string; params?: { capabilities?: { optOutNotificationMethods?: string[] } } })
      .find((message) => message.method === 'initialize');
    expect(initialize?.params?.capabilities?.optOutNotificationMethods).not.toContain(
      'item/agentMessage/delta',
    );

    const agentMessageDelta = vi.fn();
    const subscription = host.subscribeThread('thread-1', { agentMessageDelta });
    const params = {
      threadId: 'thread-1',
      turnId: 'turn-1',
      itemId: 'msg-1',
      delta: 'Hello',
    };
    transport.emit({ method: 'item/agentMessage/delta', params });

    expect(agentMessageDelta).toHaveBeenCalledOnce();
    expect(agentMessageDelta).toHaveBeenCalledWith(params);

    await subscription.release();
    await host.shutdown();
  });
});

describe('AppServerHost account rate limit fan-out', () => {
  it('drops only consecutive duplicate snapshots (keeping bucket order) and still replays the latest to late subscribers', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();
    const early = vi.fn();
    const earlySubscription = host.subscribeThread('thread-1', { accountRateLimitsUpdated: early });
    const snapshot = (limitId: string, usedPercent: number) => ({
      method: 'account/rateLimits/updated',
      params: { rateLimits: { limitId, primary: { usedPercent, windowDurationMins: 300, resetsAt: 1 } } },
    });

    transport.emit(snapshot('codex', 10));
    transport.emit(snapshot('codex', 10));
    transport.emit(snapshot('codex_spark', 10));
    transport.emit(snapshot('codex', 10));
    transport.emit(snapshot('codex', 20));

    expect(early.mock.calls.map(([p]) => [p.rateLimits.limitId, p.rateLimits.primary.usedPercent])).toEqual([
      ['codex', 10],
      ['codex_spark', 10],
      ['codex', 10],
      ['codex', 20],
    ]);

    transport.emit(snapshot('codex', 20));
    const late = vi.fn();
    const lateSubscription = host.subscribeThread('thread-2', { accountRateLimitsUpdated: late });
    expect(late.mock.calls.map(([p]) => [p.rateLimits.limitId, p.rateLimits.primary.usedPercent])).toEqual([
      ['codex_spark', 10],
      ['codex', 20],
    ]);
    expect(early).toHaveBeenCalledTimes(4);

    const sparse = { method: 'account/rateLimits/updated', params: { rateLimits: { primary: { usedPercent: 30, windowDurationMins: 300, resetsAt: 1 } } } };
    transport.emit(sparse);
    transport.emit(sparse);
    expect(early).toHaveBeenCalledTimes(5);
    const afterSparse = vi.fn();
    const sparseSubscription = host.subscribeThread('thread-3', { accountRateLimitsUpdated: afterSparse });
    expect(afterSparse.mock.calls.map(([p]) => p.rateLimits.limitId ?? null)).toEqual(['codex_spark', 'codex', null]);
    await sparseSubscription.release();

    await earlySubscription.release();
    await lateSubscription.release();
    await host.shutdown();
  });
});

describe('AppServerHost custom Provider subagent policy', () => {
  const routes = [
    {
      providerId: 'images-a',
      modelProviderId: 'cindy_custom_aaaaaaaaaaaaaaaaaaaa',
      capabilities: { imageGeneration: true },
      responseModels: ['image-a', 'image-a-alt'],
    },
    {
      providerId: 'images-b',
      modelProviderId: 'cindy_custom_bbbbbbbbbbbbbbbbbbbb',
      capabilities: { imageGeneration: true },
      responseModels: ['image-b'],
    },
  ];

  function policy(
    root: { providerId: string; model: string },
    child?: { providerId: string; catalogModel: string },
  ) {
    const host = new AppServerHost({
      createTransport: () => new HangingTransport(),
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      codexCustomProviderRoutes: routes,
      ...(child
        ? { subagentRoute: { ...child, reasoningEffort: null } }
        : {}),
    });
    return host.getCustomProviderThreadPolicy(root.providerId, root.model);
  }

  it('does not affect a non-image parent', () => {
    expect(policy({ providerId: 'images-a', model: 'text-a' }, {
      providerId: 'images-b',
      catalogModel: 'image-b',
    })).toEqual({
      dynamicIdentity: false,
      disableSubagents: false,
      disableModelOverrides: false,
    });
  });

  it.each([
    ['same Provider eligible child', 'images-a', 'image-a-alt', false],
    ['same Provider non-Responses child', 'images-a', 'text-a', true],
    ['different Provider child', 'images-b', 'image-b', true],
  ] as const)('%s', (_label, providerId, catalogModel, disableSubagents) => {
    expect(policy(
      { providerId: 'images-a', model: 'image-a' },
      { providerId, catalogModel },
    )).toEqual({
      dynamicIdentity: true,
      disableSubagents,
      disableModelOverrides: true,
    });
  });

  it('allows the second dynamic Provider with its own matching child', () => {
    expect(policy(
      { providerId: 'images-b', model: 'image-b' },
      { providerId: 'images-b', catalogModel: 'image-b' },
    )).toEqual({
      dynamicIdentity: true,
      disableSubagents: false,
      disableModelOverrides: true,
    });
  });

  it('reports WebSocket transport only for custom Provider routes that enable it', () => {
    const host = new AppServerHost({
      createTransport: () => new HangingTransport(),
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      codexCustomProviderRoutes: [
        ...routes,
        {
          providerId: 'ws-a',
          modelProviderId: 'cindy_custom_cccccccccccccccccccc',
          capabilities: { websockets: true },
          responseModels: ['chat-text'],
        },
      ],
    });
    expect(host.getCustomProviderThreadPolicy('ws-a', 'chat-text')).toEqual({
      dynamicIdentity: false,
      disableSubagents: false,
      disableModelOverrides: false,
    });
    expect(host.getCustomProviderModelProviderId('ws-a', 'chat-text')).toBe(
      'cindy_custom_cccccccccccccccccccc',
    );
    expect(host.getCustomProviderWebSocketsEnabled('ws-a', 'chat-text')).toBe(true);
    expect(host.getCustomProviderWebSocketsEnabled('images-a', 'image-a')).toBe(false);
    expect(host.getCustomProviderWebSocketsEnabled('ws-a', 'other')).toBe(false);

    const crossProviderHost = new AppServerHost({
      createTransport: () => new HangingTransport(),
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      codexCustomProviderRoutes: [
        ...routes,
        {
          providerId: 'ws-a',
          modelProviderId: 'cindy_custom_cccccccccccccccccccc',
          capabilities: { websockets: true },
          responseModels: ['chat-text'],
        },
      ],
      subagentRoute: { providerId: 'images-b', catalogModel: 'image-b', reasoningEffort: null },
    });
    expect(crossProviderHost.getCustomProviderThreadPolicy('ws-a', 'chat-text')).toEqual({
      dynamicIdentity: false,
      disableSubagents: false,
      disableModelOverrides: false,
    });
  });
});

describe('AppServerHost shutdown completion', () => {
  it('changes the process provider only after releasing subscriptions and confirming exit', async () => {
    const transport = new NotificationTransport();
    const createTransport = vi.fn().mockReturnValueOnce(transport).mockImplementation(() => new NotificationTransport());
    const host = new AppServerHost({ createTransport, supportsModelProviderSelection: true,
      logger, clientInfo: { name: 'test', version: '0' } });
    try {
      await host.selectModelProvider('cindy_codex');
      await host.ensureStarted();
      expect(createTransport).toHaveBeenLastCalledWith('cindy_codex');
      const subscription = host.subscribeThread('source', {});
      await host.selectModelProvider('cindy_codex');
      await expect(host.selectModelProvider('cindy_summary')).rejects.toThrow('threads are subscribed');
      expect(createTransport).toHaveBeenCalledOnce();
      await subscription.release();
      const close = vi.spyOn(transport, 'close').mockRejectedValue(new Error('exit not confirmed'));
      await expect(host.selectModelProvider('cindy_summary')).rejects.toThrow('exit not confirmed');
      expect(createTransport).toHaveBeenCalledOnce();
      close.mockResolvedValue(undefined);
      await host.selectModelProvider('cindy_summary');
      await host.ensureStarted();
      expect(createTransport).toHaveBeenLastCalledWith('cindy_summary');
      expect(createTransport).toHaveBeenCalledTimes(2);
    } finally { await host.shutdown(); }
  });

  it.each([false, true])('shutdown and retire wait for the same process (failure=%s)', async (fails) => {
    const transport = new NotificationTransport();
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const completion = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    const close = vi.spyOn(transport, 'close').mockImplementation(() => completion);
    const onRetired = vi.fn();
    const host = new AppServerHost({ createTransport: () => transport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' }, onRetired });
    await host.ensureStarted();
    const settled = vi.fn();
    const shutdown = host.shutdown().then(settled);
    const retire = host.retire('retire', { throwOnTransportError: true });
    const retirement = fails
      ? expect(retire).rejects.toThrow('exit not confirmed')
      : expect(retire).resolves.toBeUndefined();
    await Promise.resolve();
    await expect(host.ensureStarted()).rejects.toThrow('after retirement');
    expect(onRetired).not.toHaveBeenCalled();
    expect(settled).not.toHaveBeenCalled();
    if (fails) fail(new Error('exit not confirmed'));
    else finish();
    await Promise.all([shutdown, retirement]);
    expect(close).toHaveBeenCalledOnce();
    expect(onRetired).toHaveBeenCalledTimes(fails ? 0 : 1);
    if (fails) {
      await expect(host.shutdown('retry', { throwOnTransportError: true })).rejects.toThrow('exit not confirmed');
      expect(onRetired).not.toHaveBeenCalled();
      close.mockResolvedValue(undefined);
      await Promise.all([host.retire(), host.retire('late exit', { throwOnTransportError: true })]);
      expect(onRetired).toHaveBeenCalledOnce();
      await expect(retire).rejects.toThrow('exit not confirmed');
    }
    await host.retire();
    expect(close).toHaveBeenCalledTimes(fails ? 3 : 1);
    expect(onRetired).toHaveBeenCalledOnce();
    await expect(host.ensureStarted()).rejects.toThrow('after retirement');
  });

  it('rechecks failed shutdown before restarting and respects retirement during that recheck', async () => {
    const transport = new NotificationTransport();
    const close = vi.spyOn(transport, 'close').mockRejectedValue(new Error('exit not confirmed'));
    const createTransport = vi.fn().mockReturnValueOnce(transport).mockReturnValue(new NotificationTransport());
    const onRetired = vi.fn();
    const host = new AppServerHost({ createTransport, logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' }, onRetired });
    await host.ensureStarted();
    await expect(host.shutdown('failed', { throwOnTransportError: true })).rejects.toThrow('exit not confirmed');
    await expect(host.ensureStarted()).rejects.toThrow('exit not confirmed');
    expect(createTransport).toHaveBeenCalledOnce();
    close.mockResolvedValue(undefined);
    await host.ensureStarted();
    expect(createTransport).toHaveBeenCalledTimes(2);

    const nextTransport = createTransport.mock.results[1]!.value as NotificationTransport;
    const nextClose = vi.spyOn(nextTransport, 'close').mockRejectedValue(new Error('exit not confirmed'));
    await host.shutdown();
    let finish!: () => void;
    nextClose.mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const restart = expect(host.ensureStarted()).rejects.toThrow('after retirement');
    const retiring = host.retire('retire during recheck', { throwOnTransportError: true });
    await vi.waitFor(() => expect(nextClose).toHaveBeenCalledTimes(2));
    finish();
    await Promise.all([restart, retiring]);
    expect(createTransport).toHaveBeenCalledTimes(2);
    expect(onRetired).toHaveBeenCalledOnce();
  });

  it('blocks bootstrap retry until the failed process has exited', async () => {
    const failed = new RejectedInitializeTransport();
    let finish!: () => void;
    vi.spyOn(failed, 'close').mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const createTransport = vi.fn().mockReturnValueOnce(failed).mockReturnValue(new NotificationTransport());
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    const failure = expect(host.ensureStarted()).rejects.toThrow('initialize boom');
    await vi.waitFor(() => expect(failed.close).toHaveBeenCalledOnce());
    await expect(host.ensureStarted()).rejects.toThrow('during shutdown');
    expect(createTransport).toHaveBeenCalledOnce();
    finish();
    await failure;
    await host.ensureStarted();
    expect(createTransport).toHaveBeenCalledTimes(2);
    await host.shutdown();
  });

  it('recovers when subscribing synchronously reports a closed startup transport', async () => {
    const failed = new NotificationTransport();
    let finish!: () => void;
    vi.spyOn(failed, 'onClose').mockImplementation((handler) => { handler({ reason: 'closed on subscribe' }); return () => {}; });
    vi.spyOn(failed, 'close').mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
    const createTransport = vi.fn().mockReturnValueOnce(failed).mockReturnValue(new NotificationTransport());
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'cindy-test', version: '0.0.0' } });
    const failure = expect(host.ensureStarted()).rejects.toThrow();
    await vi.waitFor(() => expect(failed.close).toHaveBeenCalledOnce());
    await expect(host.ensureStarted()).rejects.toThrow('during shutdown');
    finish();
    await failure;
    await host.ensureStarted();
    expect(createTransport).toHaveBeenCalledTimes(2);
    await host.shutdown();
  });
});

describe('AppServerHost MCP readiness', () => {
  it('releases Host-owned resources only on terminal retire and only once', async () => {
    const onRetired = vi.fn(async () => undefined);
    const host = new AppServerHost({
      createTransport: () => new NotificationTransport(),
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      onRetired,
    });

    await host.shutdown('transport recovery');
    expect(onRetired).not.toHaveBeenCalled();
    await Promise.all([
      host.retire('task finished'),
      host.retire('duplicate cleanup'),
    ]);
    expect(onRetired).toHaveBeenCalledOnce();
  });

  it('retries a negative tool probe instead of permanently caching it', async () => {
    const probeTimeoutMs = 10;
    let available = false;
    const publishedTools = vi.fn(() => available ? { js: {} } : {});
    const transport = new NotificationTransport((method) => (
      method === 'mcpServerStatus/list'
        ? {
            data: [{
              name: 'node_repl',
              tools: publishedTools(),
              authStatus: 'notApplicable',
            }],
            nextCursor: null,
          }
        : {}
    ));
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      codexBrowserUseStartupTimeoutMs: probeTimeoutMs,
    });

    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const initialProbe = host.waitForMcpTool('node_repl', 'js');
      await vi.advanceTimersByTimeAsync(probeTimeoutMs);
      await expect(initialProbe).resolves.toBe(false);
      expect(publishedTools).toHaveBeenCalledOnce();
      expect(publishedTools).toHaveReturnedWith({});

      available = true;
      const retry = host.waitForMcpTool('node_repl', 'js');
      await vi.advanceTimersByTimeAsync(probeTimeoutMs);
      await expect(retry).resolves.toBe(true);
      expect(publishedTools).toHaveBeenCalledTimes(2);
      expect(publishedTools).toHaveNthReturnedWith(2, { js: {} });
    } finally {
      vi.useRealTimers();
      await host.shutdown();
    }
  });

  it('cancels a sleeping readiness probe without respawning the app-server', async () => {
    vi.useFakeTimers();
    const status = vi.fn(() => ({ data: [], nextCursor: null }));
    const createTransport = vi.fn(() => new NotificationTransport(status));
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' } });
    try {
      const settled = vi.fn();
      void host.waitForMcpTool('node_repl', 'js', { timeoutMs: 1000 }).then(settled);
      await vi.advanceTimersByTimeAsync(0);
      expect(status).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(1);
      await host.shutdown();
      expect(settled).toHaveBeenCalledExactlyOnceWith(false);
      expect(vi.getTimerCount()).toBe(0);
      await vi.advanceTimersByTimeAsync(2000);
      expect(createTransport).toHaveBeenCalledOnce();
      expect(status).toHaveBeenCalledOnce();
    } finally {
      await host.shutdown();
      vi.useRealTimers();
    }
  });

  it.each(['ready', 'missing', 'reject'])('ignores a late %s response after shutdown and preserves the new probe', async (outcome) => {
    vi.useFakeTimers();
    const createTransport = vi.fn(() => new NotificationTransport(() => ({
      data: [{ name: 'node_repl', tools: { js: {} } }],
      nextCursor: null,
    })));
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' } });
    const late = Promise.withResolvers<unknown>();
    const request = host.request.bind(host);
    const spy = vi.spyOn(host, 'request').mockImplementationOnce(async (method, params, opts) => {
      await request(method, params, opts);
      return late.promise;
    });
    try {
      const settled = vi.fn();
      const first = host.waitForMcpTool('node_repl', 'js');
      void first.then(settled);
      await vi.advanceTimersByTimeAsync(0);
      await host.shutdown();
      const second = host.waitForMcpTool('node_repl', 'js');
      await expect(second).resolves.toBe(true);
      expect(settled).toHaveBeenCalledExactlyOnceWith(false);

      if (outcome === 'reject') late.reject(new Error('old probe failed'));
      else late.resolve({
        data: outcome === 'ready' ? [{ name: 'node_repl', tools: { js: {} } }] : [],
        nextCursor: 'stale-page',
      });
      await vi.advanceTimersByTimeAsync(200);
      expect(host.waitForMcpTool('node_repl', 'js')).toBe(second);
      expect(spy).toHaveBeenCalledTimes(2);
      expect(createTransport).toHaveBeenCalledTimes(2);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      late.resolve({ data: [], nextCursor: null });
      spy.mockRestore();
      await host.shutdown();
      vi.useRealTimers();
    }
  });

  it.each([
    { cursors: [undefined] },
    { cursors: [''] },
    { cursors: [23] },
    { cursors: ['a', 'a'] },
    { cursors: ['a', 'b', 'a'] },
  ])('waits for the next poll after invalid pagination $cursors', async ({ cursors }) => {
    vi.useFakeTimers();
    let index = 0;
    const status = vi.fn(() => {
      if (index >= cursors.length) return { data: [{ name: 'node_repl', tools: { js: {} } }], nextCursor: null };
      return { data: [{ name: 'node_repl', tools: {} }], nextCursor: cursors[index++] };
    });
    const transport = new NotificationTransport(status);
    const host = new AppServerHost({ createTransport: () => transport, logger, clientInfo: { name: 'test', version: '0' } });
    try {
      const probe = host.waitForMcpTool('node_repl', 'js', { pollIntervalMs: 100 });
      await vi.advanceTimersByTimeAsync(99);
      expect(status).toHaveBeenCalledTimes(cursors.length);
      await vi.advanceTimersByTimeAsync(1);
      await expect(probe).resolves.toBe(true);
      expect(status).toHaveBeenCalledTimes(cursors.length + 1);
    } finally {
      await host.shutdown();
      vi.useRealTimers();
    }
  });

  it.each([null, undefined])('polls again when the server has no tools object (%s)', async (tools) => {
    vi.useFakeTimers();
    const status = vi.fn()
      .mockReturnValueOnce({ data: [{ name: 'node_repl', tools }], nextCursor: null })
      .mockReturnValue({ data: [{ name: 'node_repl', tools: { js: {} } }], nextCursor: null });
    const host = new AppServerHost({
      createTransport: () => new NotificationTransport(status), logger, clientInfo: { name: 'test', version: '0' },
    });
    try {
      const probe = host.waitForMcpTool('node_repl', 'js');
      await vi.advanceTimersByTimeAsync(100);
      await expect(probe).resolves.toBe(true);
      expect(status).toHaveBeenCalledTimes(2);
    } finally {
      await host.shutdown();
      vi.useRealTimers();
    }
  });

  it('finds a tool on the third page using each cursor in order', async () => {
    const pages = [
      { data: [{ name: 'node_repl', tools: null }], nextCursor: 'a' },
      { data: [{ name: 'node_repl' }], nextCursor: 'b' },
      { data: [{ name: 'node_repl', tools: { js: {} } }], nextCursor: null },
    ];
    const transport = new NotificationTransport(() => pages.shift());
    const host = new AppServerHost({ createTransport: () => transport, logger, clientInfo: { name: 'test', version: '0' } });
    try {
      await expect(host.waitForMcpTool('node_repl', 'js')).resolves.toBe(true);
      const requests = transport.lines.map(line => JSON.parse(line)).filter(line => line.method === 'mcpServerStatus/list');
      expect(requests.map(line => line.params.cursor)).toEqual([null, 'a', 'b']);
    } finally {
      await host.shutdown();
    }
  });

  it('re-probes MCP readiness after the app-server respawns', async () => {
    const firstTransport = new NotificationTransport((method) => (
      method === 'mcpServerStatus/list'
        ? {
            data: [{ name: 'node_repl', tools: { js: {} }, authStatus: 'notApplicable' }],
            nextCursor: null,
          }
        : {}
    ));
    const secondTransport = new NotificationTransport((method) => (
      method === 'mcpServerStatus/list'
        ? {
            data: [{ name: 'node_repl', tools: {}, authStatus: 'notApplicable' }],
            nextCursor: null,
          }
        : {}
    ));
    const transports = [firstTransport, secondTransport];
    const createTransport = vi.fn(() => transports.shift() ?? secondTransport);
    const host = new AppServerHost({
      createTransport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      codexBrowserUseStartupTimeoutMs: 10,
    });

    await expect(host.waitForMcpTool('node_repl', 'js')).resolves.toBe(true);
    await host.shutdown();
    await expect(host.waitForMcpTool('node_repl', 'js')).resolves.toBe(false);

    expect(createTransport).toHaveBeenCalledTimes(2);
    await host.shutdown();
  });
});

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: () => logger,
};

describe('native SQLite initialization recovery', () => {
  class FailedNativeTransport extends NotificationTransport {
    failed = false;
    closeGate: Promise<void> = Promise.resolve();
    override async writeLine(line: string) {
      this.lines.push(line);
      this.failed = true;
      await super.close('native SQLite exited');
    }
    nativeSqliteInitializationFailed() { return this.failed; }
    override async close(reason?: string) { await this.closeGate; await super.close(reason); }
  }

  it('shares recovery, waits for close, and sends the task only to the replacement', async () => {
    const failed = new FailedNativeTransport();
    let release!: () => void;
    failed.closeGate = new Promise(resolve => { release = resolve; });
    const healthy = new NotificationTransport();
    const createTransport = vi.fn().mockReturnValueOnce(failed).mockReturnValue(healthy);
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' } });
    try {
      const first = host.ensureStarted();
      expect(host.ensureStarted()).toBe(first);
      await vi.waitFor(() => expect(failed.failed).toBe(true));
      expect(createTransport).toHaveBeenCalledTimes(1);
      release();
      await first;
      await host.request('thread/start', {});
      expect(createTransport).toHaveBeenCalledTimes(2);
      expect(failed.lines.map(line => JSON.parse(line).method)).toEqual(['initialize']);
      expect(healthy.lines.map(line => JSON.parse(line).method)).toEqual(['initialize', 'thread/start']);
    } finally { release(); await host.retire(); }
  });

  it.each(['exhaust', 'shutdown', 'retire', 'timeout', 'close-failure'] as const)('stops recovery on %s', async mode => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const failed = new FailedNativeTransport();
    if (mode !== 'exhaust') failed.closeGate = gate;
    if (mode === 'close-failure') failed.close = vi.fn(async () => { await gate; throw new Error('exit unconfirmed'); });
    const createTransport = vi.fn(() => mode === 'exhaust' ? new FailedNativeTransport() : failed);
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' } });
    const started = mode === 'timeout' ? host.ensureStartedWithTimeout(10, 'fixture') : host.ensureStarted();
    const rejection = expect(started).rejects.toThrow(mode === 'timeout' ? /timed out/ : mode === 'close-failure' ? /exit unconfirmed/ : /initialization stopped/);
    if (mode === 'exhaust') {
      await rejection;
      expect(createTransport).toHaveBeenCalledTimes(3);
    } else {
      await vi.waitFor(() => expect(failed.failed).toBe(true));
      const stopped = mode === 'shutdown' ? host.shutdown() : mode === 'retire' ? host.retire() : undefined;
      if (mode === 'timeout') await rejection;
      release();
      await rejection;
      await stopped;
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(createTransport).toHaveBeenCalledTimes(1);
    }
    await host.retire();
  });

  it('does not retry an initialize RPC rejection', async () => {
    const createTransport = vi.fn(() => new RejectedInitializeTransport());
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' } });
    await expect(host.ensureStarted()).rejects.not.toBeInstanceOf(CodexNativeInitializationStoppedError);
    expect(createTransport).toHaveBeenCalledTimes(1);
    await host.retire();
  });

  it('does not retry credential installation after native initialization', async () => {
    const transport = new NotificationTransport(() => ({ config: { cli_auth_credentials_store: 'ephemeral' } }));
    const createTransport = vi.fn(() => transport);
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' },
      externalAuth: { readTokens: async () => { throw new Error('synthetic official account rejected'); } },
    });
    await expect(host.request('thread/start', {})).rejects.toThrow('Codex account authentication is unavailable or has changed');
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(transport.lines.map(line => JSON.parse(line).method)).not.toContain('thread/start');
    await host.retire();
  });

  it('never replays a task RPC failure after initialize', async () => {
    const transport = new NotificationTransport(method => {
      if (method === 'thread/start') throw new Error('synthetic task write failed');
      return {};
    });
    const createTransport = vi.fn(() => transport);
    const host = new AppServerHost({ createTransport, logger, clientInfo: { name: 'test', version: '0' } });
    await expect(host.request('thread/start', {})).rejects.toThrow();
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(transport.lines.filter(line => JSON.parse(line).method === 'thread/start')).toHaveLength(1);
    await host.retire();
  });
});

describe('AppServerHost.request startup timeout', () => {
  it.each([undefined, 1000])('checks dispatch after the final startup await (timeout=%s)', async (timeoutMs) => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({ createTransport: () => transport, logger, clientInfo: { name: 'test', version: '0' } });
    try {
      await host.ensureStarted();
      let release!: () => void;
      const gate = new Promise<void>((resolve) => { release = resolve; });
      const ensure = host.ensureStarted.bind(host);
      vi.spyOn(host, 'ensureStarted').mockImplementationOnce(async () => { await gate; return ensure(); });
      let valid = true;
      const beforeDispatch = vi.fn(() => { if (!valid) throw new Error('route expired'); });
      const pending = host.request('thread/start', {}, { timeoutMs, beforeDispatch });
      expect(beforeDispatch).not.toHaveBeenCalled();
      valid = false;
      release();
      await expect(pending).rejects.toThrow('route expired');
      expect(transport.lines.some((line) => JSON.parse(line).method === 'thread/start')).toBe(false);
      valid = true;
      await host.request('thread/start', {}, { timeoutMs, beforeDispatch });
      expect(transport.lines.filter((line) => JSON.parse(line).method === 'thread/start')).toHaveLength(1);
    } finally { await host.shutdown(); }
  });

  it('bounds a hung ensureStarted by the caller-provided timeoutMs (greptile R6 P1)', async () => {
    const host = new AppServerHost({
      createTransport: () => new HangingTransport(),
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });

    await expect(host.request('turn/start', {}, { timeoutMs: 50 })).rejects.toThrow(
      'app-server startup (for turn/start) timed out after 50ms',
    );

    await host.shutdown();
  });

  it('keeps the in-flight bootstrap reusable for a later request after a startup timeout', async () => {
    const createTransport = vi.fn(() => new DelayedTransport(60));
    const host = new AppServerHost({
      createTransport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });

    await expect(host.request('turn/start', {}, { timeoutMs: 20 })).rejects.toThrow(
      /app-server startup.*timed out/,
    );

    await expect(host.request('turn/start', {}, { timeoutMs: 1_000 })).resolves.toMatchObject({
      userAgent: 'mock-codex/test',
    });
    expect(createTransport).toHaveBeenCalledTimes(1);

    await host.shutdown();
  });

  it('treats timeoutMs as an overall deadline across startup + request (copilot R9)', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const host = new AppServerHost({
      createTransport: () => new DelayedTransport(40),
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });

    try {
      const request = host.request('turn/start', {}, { timeoutMs: 50 });
      const settled = vi.fn();
      void request.then(settled, settled);
      const rejection = expect(request).rejects.toThrow(
        'codex app-server turn/start timed out after 10ms',
      );

      await vi.advanceTimersByTimeAsync(49);
      expect(settled).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(1);
      await rejection;
      expect(settled).toHaveBeenCalledTimes(1);
    } finally {
      await host.shutdown();
      vi.useRealTimers();
    }
  });
});

describe('AppServerHost.ensureStartedWithTimeout', () => {
  it('closes the failed transport when initialize rejects', async () => {
    const transport = new RejectedInitializeTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });

    await expect(host.ensureStarted()).rejects.toThrow('initialize boom');

    expect(transport.closed).toBe(true);
    await host.shutdown();
  });

  it('rejects when startup hangs past the budget and keeps the shared bootstrap reusable (codex R13 P1)', async () => {
    const createTransport = vi.fn(() => new DelayedTransport(60));
    const host = new AppServerHost({
      createTransport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });

    await expect(host.ensureStartedWithTimeout(20, 'startSession initialize')).rejects.toThrow(
      'app-server startup (for startSession initialize) timed out after 20ms',
    );

    await expect(host.ensureStartedWithTimeout(1_000, 'startSession initialize')).resolves.toMatchObject({
      userAgent: 'mock-codex/test',
    });
    expect(createTransport).toHaveBeenCalledTimes(1);

    await host.shutdown();
  });
});

describe('AppServerHost descendant thread routing', () => {
  it('routes child and grandchild thread/started events to the root subscription', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const descendantThreadStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantThreadStarted,
    });

    transport.emit({
      method: 'thread/started',
      params: {
        thread: {
          id: 'child-thread',
          parentThreadId: 'root-thread',
        },
      },
    });
    transport.emit({
      method: 'thread/started',
      params: {
        thread: {
          id: 'grandchild-thread',
          parentThreadId: 'child-thread',
        },
      },
    });

    expect(descendantThreadStarted).toHaveBeenNthCalledWith(1, {
      thread: {
        id: 'child-thread',
        parentThreadId: 'root-thread',
      },
    });
    expect(descendantThreadStarted).toHaveBeenNthCalledWith(2, {
      thread: {
        id: 'grandchild-thread',
        parentThreadId: 'child-thread',
      },
    });

    await subscription.release();
    transport.emit({
      method: 'thread/started',
      params: {
        thread: {
          id: 'great-grandchild-thread',
          parentThreadId: 'grandchild-thread',
        },
      },
    });
    expect(descendantThreadStarted).toHaveBeenCalledTimes(2);

    await host.shutdown();
  });

  it('rebuilds buffered descendant lineage when the root subscribes after child starts', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    transport.emit({
      method: 'thread/started',
      params: {
        thread: {
          id: 'grandchild-thread',
          parentThreadId: 'child-thread',
        },
      },
    });
    transport.emit({
      method: 'thread/started',
      params: {
        thread: {
          id: 'child-thread',
          parentThreadId: 'root-thread',
        },
      },
    });

    const descendantThreadStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantThreadStarted,
    });

    expect(descendantThreadStarted).toHaveBeenCalledTimes(2);
    expect(descendantThreadStarted).toHaveBeenCalledWith({
      thread: {
        id: 'child-thread',
        parentThreadId: 'root-thread',
      },
    });
    expect(descendantThreadStarted).toHaveBeenCalledWith({
      thread: {
        id: 'grandchild-thread',
        parentThreadId: 'child-thread',
      },
    });

    await subscription.release();
    await host.shutdown();
  });

  it('registerDescendantLineage routes child notifications without any thread/started (codex 0.145)', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const descendantNotification = vi.fn();
    const descendantThreadStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantNotification,
      descendantThreadStarted,
    });

    transport.emit({
      method: 'turn/started',
      params: { threadId: 'child-thread', turn: { id: 'turn-1' } },
    });

    host.registerDescendantLineage('child-thread', 'root-thread');

    transport.emit({
      method: 'turn/completed',
      params: { threadId: 'child-thread', turn: { id: 'turn-1', status: 'completed' } },
    });
    expect(descendantNotification).toHaveBeenNthCalledWith(
      1,
      'child-thread',
      'turn/started',
      { threadId: 'child-thread', turn: { id: 'turn-1' } },
    );
    expect(descendantNotification).toHaveBeenNthCalledWith(
      2,
      'child-thread',
      'turn/completed',
      { threadId: 'child-thread', turn: { id: 'turn-1', status: 'completed' } },
    );

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread', model: 'gpt-5.6-terra' } },
    });
    expect(descendantThreadStarted).toHaveBeenCalledTimes(1);
    expect(descendantThreadStarted).toHaveBeenCalledWith({
      thread: { id: 'child-thread', parentThreadId: 'root-thread', model: 'gpt-5.6-terra' },
    });
    expect(descendantNotification).toHaveBeenCalledTimes(2);

    await subscription.release();
    await host.shutdown();
  });

  it('replays a buffered child thread/started before draining ordinary notifications', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    transport.emit({
      method: 'thread/started',
      params: {
        thread: {
          id: 'child-thread',
          parentThreadId: 'root-thread',
          model: 'codex/gpt-5.6-sol',
        },
      },
    });
    transport.emit({
      method: 'turn/started',
      params: { threadId: 'child-thread', turn: { id: 'child-turn' } },
    });
    transport.emit({
      method: 'item/started',
      params: {
        threadId: 'root-thread',
        turnId: 'root-turn',
        item: { id: 'spawn-1', type: 'subAgentActivity', agentThreadId: 'child-thread' },
      },
    });

    const observed: string[] = [];
    const subscription = host.subscribeThread('root-thread', {
      itemStarted: () => {
        observed.push('spawn');
        host.registerDescendantLineage('child-thread', 'root-thread');
      },
      descendantThreadStarted: (params) => {
        observed.push(`model:${params.thread.model ?? ''}`);
      },
      descendantNotification: (_threadId, method) => {
        observed.push(method);
      },
    });

    expect(observed).toEqual([
      'spawn',
      'model:codex/gpt-5.6-sol',
      'turn/started',
    ]);

    await subscription.release();
    await host.shutdown();
  });

  it('registerDescendantLineage unlocks a buffered grandchild thread/started chain', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const descendantThreadStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantThreadStarted,
    });

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'grandchild-thread', parentThreadId: 'child-thread' } },
    });
    expect(descendantThreadStarted).not.toHaveBeenCalled();

    host.registerDescendantLineage('child-thread', 'root-thread');
    expect(descendantThreadStarted).toHaveBeenCalledWith({
      thread: { id: 'grandchild-thread', parentThreadId: 'child-thread' },
    });

    await subscription.release();
    await host.shutdown();
  });

  it('routes descendant server requests to the root subscription handlers', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const commandExecutionApproval = vi.fn(async () => ({ decision: 'accept' as const }));
    const fileChangeApproval = vi.fn(async () => ({ decision: 'accept' as const }));
    const mcpServerElicitation = vi.fn(async () => ({
      action: 'accept' as const,
      content: { value: 'ok' },
      _meta: null,
    }));
    const permissionsApproval = vi.fn(async () => ({
      permissions: { network: true },
      scope: 'turn' as const,
    }));
    const requestUserInput = vi.fn(async (_params, meta) => ({
      answers: { q1: { answers: [`request:${String(meta.requestId)}`] } },
    }));
    const dynamicToolCall = vi.fn(async (_params, meta) => ({
      contentItems: [{ type: 'inputText' as const, text: `request:${String(meta.requestId)}` }],
      success: true,
    }));
    const subscription = host.subscribeThread('root-thread', {
      commandExecutionApproval,
      fileChangeApproval,
      mcpServerElicitation,
      permissionsApproval,
      requestUserInput,
      dynamicToolCall,
    });

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread' } },
    });

    const requests = [
      {
        id: 'server-command',
        method: 'item/commandExecution/requestApproval',
        params: { threadId: 'child-thread', turnId: 'turn-1', itemId: 'item-1' },
        expected: { decision: 'accept' },
      },
      {
        id: 'server-file',
        method: 'item/fileChange/requestApproval',
        params: { threadId: 'child-thread', turnId: 'turn-1', itemId: 'item-2' },
        expected: { decision: 'accept' },
      },
      {
        id: 'server-elicitation',
        method: 'mcpServer/elicitation/request',
        params: {
          threadId: 'child-thread',
          turnId: 'turn-1',
          serverName: 'test-mcp',
          mode: 'form',
          _meta: null,
          message: 'Confirm',
          requestedSchema: {},
        },
        expected: { action: 'accept', content: { value: 'ok' }, _meta: null },
      },
      {
        id: 'server-permissions',
        method: 'item/permissions/requestApproval',
        params: {
          threadId: 'child-thread',
          turnId: 'turn-1',
          itemId: 'item-3',
          permissions: { network: true },
        },
        expected: { permissions: { network: true }, scope: 'turn' },
      },
      {
        id: 'server-input',
        method: 'item/tool/requestUserInput',
        params: {
          threadId: 'child-thread',
          turnId: 'turn-1',
          itemId: 'item-4',
          questions: [],
        },
        expected: { answers: { q1: { answers: ['request:server-input'] } } },
      },
      {
        id: 'server-tool',
        method: 'item/tool/call',
        params: {
          threadId: 'child-thread',
          turnId: 'turn-1',
          callId: 'call-1',
          namespace: null,
          tool: 'test_tool',
          arguments: {},
        },
        expected: {
          contentItems: [{ type: 'inputText', text: 'request:server-tool' }],
          success: true,
        },
      },
    ] as const;

    const initialLineCount = transport.lines.length;
    for (const request of requests) {
      transport.emit(request);
    }

    await vi.waitFor(() => {
      expect(transport.lines.length).toBe(initialLineCount + requests.length);
    });
    const responses = transport.lines
      .slice(initialLineCount)
      .map((line) => JSON.parse(line) as { id: string; result: unknown });
    expect(responses).toEqual(
      requests.map((request) => ({ id: request.id, result: request.expected })),
    );
    expect(commandExecutionApproval).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread' }),
      { requestId: 'server-command' },
    );
    expect(fileChangeApproval).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread' }),
      { requestId: 'server-file' },
    );
    expect(mcpServerElicitation).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread' }),
      { requestId: 'server-elicitation' },
    );
    expect(permissionsApproval).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread' }),
      { requestId: 'server-permissions' },
    );
    expect(requestUserInput).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread' }),
      { requestId: 'server-input' },
    );
    expect(dynamicToolCall).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread' }),
      { requestId: 'server-tool' },
    );

    await subscription.release();
    await host.shutdown();
  });

  it('briefly waits for descendant lineage before declining an MCP elicitation', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const mcpServerElicitation = vi.fn(async () => ({
      action: 'accept' as const,
      content: { value: 'ok' },
      _meta: null,
    }));
    const subscription = host.subscribeThread('root-thread', { mcpServerElicitation });
    const initialLineCount = transport.lines.length;

    transport.emit({
      id: 'early-elicitation',
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'child-thread',
        turnId: 'turn-1',
        serverName: 'node_repl',
        mode: 'form',
        _meta: null,
        message: 'Confirm',
        requestedSchema: {},
      },
    });
    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread' } },
    });

    await vi.waitFor(() => {
      expect(transport.lines.length).toBe(initialLineCount + 1);
    });
    expect(JSON.parse(transport.lines.at(-1)!)).toEqual({
      id: 'early-elicitation',
      result: { action: 'accept', content: { value: 'ok' }, _meta: null },
    });
    expect(mcpServerElicitation).toHaveBeenCalledWith(
      expect.objectContaining({ threadId: 'child-thread', serverName: 'node_repl' }),
      { requestId: 'early-elicitation' },
    );

    await subscription.release();
    await host.shutdown();
  });

  it('keeps known descendant request dispatch synchronous before a resolved notification', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const order: string[] = [];
    const subscription = host.subscribeThread('root-thread', {
      requestUserInput: vi.fn(async () => {
        order.push('request');
        return { answers: {} };
      }),
      serverRequestResolved: vi.fn(() => {
        order.push('resolved');
      }),
    });
    transport.emit({
      id: 'known-request',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'root-thread',
        turnId: 'root-turn',
        itemId: 'input',
        questions: [{ id: 'q1', header: 'Q', question: 'Continue?', options: [] }],
      },
    });
    transport.emit({
      method: 'serverRequest/resolved',
      params: { threadId: 'root-thread', requestId: 'known-request' },
    });

    await vi.waitFor(() => {
      expect(order).toEqual(['request', 'resolved']);
    });

    await subscription.release();
    await host.shutdown();
  });

  it('registers provisional descendant request brokers before replaying resolved notifications', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const order: string[] = [];
    const subscription = host.subscribeThread('root-thread', {
      requestUserInput: vi.fn(async (_params, meta) => {
        order.push(`request:${String(meta.requestId)}`);
        return { answers: {} };
      }),
      dynamicToolCall: vi.fn(async (_params, meta) => {
        order.push(`request:${String(meta.requestId)}`);
        return { contentItems: [], success: false };
      }),
      descendantNotification: (_threadId, method, params) => {
        if (method !== 'serverRequest/resolved') return;
        order.push(`resolved:${String((params as { requestId: string }).requestId)}`);
      },
    });

    host.reserveDescendantLineage('child-thread', 'root-thread');
    transport.emit({
      id: 'pending-input',
      method: 'item/tool/requestUserInput',
      params: {
        threadId: 'child-thread',
        turnId: 'child-turn',
        itemId: 'input',
        questions: [{ id: 'q1', header: 'Q', question: 'Continue?', options: [] }],
      },
    });
    transport.emit({
      id: 'pending-tool',
      method: 'item/tool/call',
      params: {
        threadId: 'child-thread',
        turnId: 'child-turn',
        callId: 'tool',
        namespace: null,
        tool: 'ask_user',
        arguments: {},
      },
    });
    transport.emit({
      method: 'serverRequest/resolved',
      params: { threadId: 'child-thread', requestId: 'pending-input' },
    });
    transport.emit({
      method: 'serverRequest/resolved',
      params: { threadId: 'child-thread', requestId: 'pending-tool' },
    });

    host.registerDescendantLineage('child-thread', 'root-thread');

    await vi.waitFor(() => {
      expect(order).toEqual([
        'request:pending-input',
        'request:pending-tool',
        'resolved:pending-input',
        'resolved:pending-tool',
      ]);
    });

    await subscription.release();
    await host.shutdown();
  });

  it('declines an MCP elicitation whose lineage stays unknown for the bounded window', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      notificationBufferTtlMs: 20,
    });
    await host.ensureStarted();

    const mcpServerElicitation = vi.fn();
    const subscription = host.subscribeThread('root-thread', { mcpServerElicitation });
    const initialLineCount = transport.lines.length;
    transport.emit({
      id: 'unknown-elicitation',
      method: 'mcpServer/elicitation/request',
      params: {
        threadId: 'unknown-thread',
        turnId: 'turn-1',
        serverName: 'node_repl',
        mode: 'form',
        _meta: null,
        message: 'Confirm',
        requestedSchema: {},
      },
    });

    await vi.waitFor(() => {
      expect(transport.lines.length).toBe(initialLineCount + 1);
    });
    expect(JSON.parse(transport.lines.at(-1)!)).toEqual({
      id: 'unknown-elicitation',
      result: { action: 'decline', content: null, _meta: null },
    });
    expect(mcpServerElicitation).not.toHaveBeenCalled();

    await subscription.release();
    await host.shutdown();
  });

  it('holds all descendant server requests behind a pending spawn claim until commit', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      notificationBufferTtlMs: 20,
    });
    await host.ensureStarted();

    const subscription = host.subscribeThread('root-thread', {
      commandExecutionApproval: vi.fn(async () => ({ decision: 'accept' as const })),
      fileChangeApproval: vi.fn(async () => ({ decision: 'accept' as const })),
      permissionsApproval: vi.fn(async () => ({ permissions: { network: true }, scope: 'turn' as const })),
      requestUserInput: vi.fn(async () => ({ answers: { q1: { answers: ['ok'] } } })),
      dynamicToolCall: vi.fn(async () => ({
        contentItems: [{ type: 'inputText' as const, text: 'ok' }],
        success: true,
      })),
      mcpServerElicitation: vi.fn(async () => ({
        action: 'accept' as const,
        content: { value: 'ok' },
        _meta: null,
      })),
    });

    const requests = [
      { id: 'pending-command', method: 'item/commandExecution/requestApproval', params: { threadId: 'child-thread', turnId: 'child-turn', itemId: 'command' } },
      { id: 'pending-file', method: 'item/fileChange/requestApproval', params: { threadId: 'child-thread', turnId: 'child-turn', itemId: 'file' } },
      { id: 'pending-permissions', method: 'item/permissions/requestApproval', params: { threadId: 'child-thread', turnId: 'child-turn', itemId: 'permissions', permissions: { network: true } } },
      { id: 'pending-input', method: 'item/tool/requestUserInput', params: { threadId: 'child-thread', turnId: 'child-turn', itemId: 'input', questions: [] } },
      { id: 'pending-tool', method: 'item/tool/call', params: { threadId: 'child-thread', turnId: 'child-turn', callId: 'tool', namespace: null, tool: 'test', arguments: {} } },
      { id: 'pending-elicitation', method: 'mcpServer/elicitation/request', params: { threadId: 'child-thread', turnId: 'child-turn', serverName: 'test-mcp', mode: 'form', _meta: null, message: 'Confirm', requestedSchema: {} } },
    ] as const;
    const initialLineCount = transport.lines.length;
    for (const request of requests) transport.emit(request);

    host.reserveDescendantLineage('child-thread', 'root-thread');
    await Promise.resolve();
    expect(transport.lines).toHaveLength(initialLineCount);

    host.registerDescendantLineage('child-thread', 'root-thread');
    await vi.waitFor(() => {
      expect(transport.lines).toHaveLength(initialLineCount + requests.length);
    });

    const responses = transport.lines
      .slice(initialLineCount)
      .map((line) => JSON.parse(line) as { id: string; result: unknown });
    expect(responses.map((response) => response.id)).toEqual(requests.map((request) => request.id));

    await subscription.release();
    await host.shutdown();
  });

  it('keeps pending child buffers alive until commit and drops them on discard', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      notificationBufferTtlMs: 10,
    });
    await host.ensureStarted();

    const descendantThreadStarted = vi.fn();
    const descendantNotification = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantThreadStarted,
      descendantNotification,
    });

    host.reserveDescendantLineage('child-thread', 'root-thread');
    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread', model: 'gpt-5.6-terra' } },
    });
    transport.emit({
      method: 'turn/completed',
      params: { threadId: 'child-thread', turn: { id: 'child-turn', status: 'completed' } },
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(descendantThreadStarted).not.toHaveBeenCalled();
    expect(descendantNotification).not.toHaveBeenCalled();

    host.registerDescendantLineage('child-thread', 'root-thread');
    expect(descendantThreadStarted).toHaveBeenCalledWith({
      thread: { id: 'child-thread', parentThreadId: 'root-thread', model: 'gpt-5.6-terra' },
    });
    expect(descendantNotification).toHaveBeenCalledWith(
      'child-thread',
      'turn/completed',
      { threadId: 'child-thread', turn: { id: 'child-turn', status: 'completed' } },
    );

    host.reserveDescendantLineage('orphan-child', 'root-thread');
    transport.emit({
      method: 'turn/completed',
      params: { threadId: 'orphan-child', turn: { id: 'orphan-turn', status: 'completed' } },
    });
    host.discardPendingDescendantLineage('orphan-child', 'root-thread');
    transport.emit({
      method: 'turn/completed',
      params: { threadId: 'orphan-child', turn: { id: 'late-turn', status: 'completed' } },
    });
    expect(descendantNotification).not.toHaveBeenCalledWith(
      'orphan-child',
      expect.anything(),
      expect.anything(),
    );

    await subscription.release();
    await host.shutdown();
  });
});

describe('AppServerHost descendant notification routing', () => {
  it('routes descendant item/tokenUsage/turn notifications to the root descendant channel only', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const descendantNotification = vi.fn();
    const itemStarted = vi.fn();
    const tokenUsageUpdated = vi.fn();
    const turnCompleted = vi.fn();
    const turnDiffUpdated = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantNotification,
      itemStarted,
      tokenUsageUpdated,
      turnCompleted,
      turnDiffUpdated,
    });

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread' } },
    });
    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'grandchild-thread', parentThreadId: 'child-thread' } },
    });

    const childItem = {
      method: 'item/started',
      params: { threadId: 'child-thread', turnId: 'turn-c1', item: { id: 'i-1', type: 'commandExecution' } },
    };
    const childUsage = {
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'child-thread', turnId: 'turn-c1', tokenUsage: { total: { totalTokens: 42 } } },
    };
    const grandchildTurn = {
      method: 'turn/completed',
      params: { threadId: 'grandchild-thread', turn: { id: 'turn-g1', status: 'completed' } },
    };
    const childDiff = {
      method: 'turn/diff/updated',
      params: { threadId: 'child-thread', turnId: 'turn-c1', diff: 'diff --git a/a b/a' },
    };
    transport.emit(childItem);
    transport.emit(childUsage);
    transport.emit(grandchildTurn);
    transport.emit(childDiff);

    expect(descendantNotification.mock.calls).toEqual([
      ['child-thread', 'item/started', childItem.params],
      ['child-thread', 'thread/tokenUsage/updated', childUsage.params],
      ['grandchild-thread', 'turn/completed', grandchildTurn.params],
      ['child-thread', 'turn/diff/updated', childDiff.params],
    ]);
    expect(itemStarted).not.toHaveBeenCalled();
    expect(tokenUsageUpdated).not.toHaveBeenCalled();
    expect(turnCompleted).not.toHaveBeenCalled();
    expect(turnDiffUpdated).not.toHaveBeenCalled();

    transport.emit({
      method: 'item/started',
      params: { threadId: 'root-thread', turnId: 'turn-r1', item: { id: 'i-2', type: 'commandExecution' } },
    });
    const rootDiff = {
      method: 'turn/diff/updated',
      params: { threadId: 'root-thread', turnId: 'turn-r1', diff: 'diff --git a/b b/b' },
    };
    transport.emit(rootDiff);
    expect(itemStarted).toHaveBeenCalledTimes(1);
    expect(turnDiffUpdated).toHaveBeenCalledWith(rootDiff.params);
    expect(descendantNotification).toHaveBeenCalledTimes(4);

    await subscription.release();
    transport.emit(childItem);
    expect(descendantNotification).toHaveBeenCalledTimes(4);
    expect(descendantNotification.mock.calls.some(([, method]) => method === 'thread/started')).toBe(false);

    await host.shutdown();
  });

  it('keeps buffering notifications for threads with no known lineage', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    transport.emit({
      method: 'item/started',
      params: { threadId: 'late-thread', turnId: 'turn-1', item: { id: 'i-1', type: 'commandExecution' } },
    });

    const itemStarted = vi.fn();
    const descendantNotification = vi.fn();
    const subscription = host.subscribeThread('late-thread', { itemStarted, descendantNotification });
    expect(itemStarted).toHaveBeenCalledTimes(1);
    expect(descendantNotification).not.toHaveBeenCalled();

    await subscription.release();
    await host.shutdown();
  });
});
describe('AppServerHost buffered descendant notification replay', () => {
  it('replays a child thread\'s pre-subscribe item/usage/turn notifications in arrival order', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread' } },
    });
    const childItem = {
      method: 'item/started',
      params: { threadId: 'child-thread', turnId: 't1', item: { id: 'i-1', type: 'commandExecution' } },
    };
    const childUsage = {
      method: 'thread/tokenUsage/updated',
      params: { threadId: 'child-thread', turnId: 't1', tokenUsage: { total: { totalTokens: 99 } } },
    };
    const childTurnEnd = {
      method: 'turn/completed',
      params: { threadId: 'child-thread', turn: { id: 't1', status: 'completed' } },
    };
    transport.emit(childItem);
    transport.emit(childUsage);
    transport.emit(childTurnEnd);
    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'grandchild-thread', parentThreadId: 'child-thread' } },
    });
    transport.emit({
      method: 'item/started',
      params: { threadId: 'grandchild-thread', turnId: 't2', item: { id: 'i-2', type: 'mcpToolCall' } },
    });

    const descendantNotification = vi.fn();
    const descendantThreadStarted = vi.fn();
    const itemStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantNotification,
      descendantThreadStarted,
      itemStarted,
    });

    expect(descendantThreadStarted).toHaveBeenCalledTimes(2);
    expect(descendantNotification.mock.calls).toEqual([
      ['child-thread', 'item/started', childItem.params],
      ['child-thread', 'thread/tokenUsage/updated', childUsage.params],
      ['child-thread', 'turn/completed', childTurnEnd.params],
      [
        'grandchild-thread',
        'item/started',
        { threadId: 'grandchild-thread', turnId: 't2', item: { id: 'i-2', type: 'mcpToolCall' } },
      ],
    ]);
    expect(descendantNotification.mock.calls.some(([, method]) => method === 'thread/started')).toBe(false);
    expect(itemStarted).not.toHaveBeenCalled();

    descendantNotification.mockClear();
    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'great-grandchild', parentThreadId: 'grandchild-thread' } },
    });
    expect(descendantNotification).not.toHaveBeenCalled();

    await subscription.release();
    await host.shutdown();
  });

  it('rescans buffered lineage when a live thread/started unlocks an already-buffered grandchild', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const descendantNotification = vi.fn();
    const descendantThreadStarted = vi.fn();
    const itemStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantNotification,
      descendantThreadStarted,
      itemStarted,
    });

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'grandchild-thread', parentThreadId: 'child-thread' } },
    });
    const grandchildItem = {
      method: 'item/started',
      params: { threadId: 'grandchild-thread', turnId: 't2', item: { id: 'i-2', type: 'mcpToolCall' } },
    };
    const grandchildTurnEnd = {
      method: 'turn/completed',
      params: { threadId: 'grandchild-thread', turn: { id: 't2', status: 'completed' } },
    };
    transport.emit(grandchildItem);
    transport.emit(grandchildTurnEnd);
    expect(descendantThreadStarted).not.toHaveBeenCalled();
    expect(descendantNotification).not.toHaveBeenCalled();

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread' } },
    });

    expect(descendantThreadStarted).toHaveBeenCalledTimes(2);
    expect(descendantNotification.mock.calls).toEqual([
      ['grandchild-thread', 'item/started', grandchildItem.params],
      ['grandchild-thread', 'turn/completed', grandchildTurnEnd.params],
    ]);
    expect(itemStarted).not.toHaveBeenCalled();

    descendantNotification.mockClear();
    transport.emit({
      method: 'item/started',
      params: { threadId: 'grandchild-thread', turnId: 't3', item: { id: 'i-3', type: 'webSearch' } },
    });
    expect(descendantNotification).toHaveBeenCalledTimes(1);

    await subscription.release();
    await host.shutdown();
  });

  it('resolves a deep buffered lineage chain from a single live thread/started', async () => {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();

    const descendantNotification = vi.fn();
    const descendantThreadStarted = vi.fn();
    const subscription = host.subscribeThread('root-thread', {
      descendantNotification,
      descendantThreadStarted,
    });

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'great-grandchild', parentThreadId: 'grandchild-thread' } },
    });
    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'grandchild-thread', parentThreadId: 'child-thread' } },
    });
    transport.emit({
      method: 'item/started',
      params: { threadId: 'great-grandchild', turnId: 't9', item: { id: 'i-9', type: 'commandExecution' } },
    });
    expect(descendantThreadStarted).not.toHaveBeenCalled();

    transport.emit({
      method: 'thread/started',
      params: { thread: { id: 'child-thread', parentThreadId: 'root-thread' } },
    });

    expect(descendantThreadStarted).toHaveBeenCalledTimes(3);
    expect(descendantNotification.mock.calls).toEqual([
      [
        'great-grandchild',
        'item/started',
        { threadId: 'great-grandchild', turnId: 't9', item: { id: 'i-9', type: 'commandExecution' } },
      ],
    ]);

    await subscription.release();
    await host.shutdown();
  });
});

describe('AppServerHost oversized notifications', () => {
  const bulk = 'x'.repeat(16 * 1024 * 1024 + 1);

  async function startWithSubscriber() {
    const transport = new NotificationTransport();
    const host = new AppServerHost({
      createTransport: () => transport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
    });
    await host.ensureStarted();
    const handlers = {
      turnDiffUpdated: vi.fn(),
      itemCompleted: vi.fn(),
      itemOmitted: vi.fn(),
      turnCompleted: vi.fn(),
      hostForcedRetire: vi.fn(),
    };
    const subscription = host.subscribeThread('root-thread', handlers);
    return { transport, host, handlers, subscription };
  }

  it('routes an oversized cumulative diff as an omitted diff without retiring the host', async () => {
    const { transport, host, handlers, subscription } = await startWithSubscriber();

    transport.emit({
      method: 'turn/diff/updated',
      params: { threadId: 'root-thread', turnId: 'turn-1', diff: bulk },
    });
    transport.emit({
      method: 'turn/completed',
      params: { threadId: 'root-thread', turn: { id: 'turn-1', status: 'completed' } },
    });

    expect(handlers.turnDiffUpdated).toHaveBeenCalledWith({
      threadId: 'root-thread',
      turnId: 'turn-1',
      diff: '',
      cindyOmitted: 'oversized',
    });
    expect(handlers.turnCompleted).toHaveBeenCalledTimes(1);
    expect(handlers.hostForcedRetire).not.toHaveBeenCalled();
    expect(host.writerCandidate).not.toBeNull();

    await subscription.release();
    await host.shutdown();
  });

  it('routes an oversized item as an omitted item instead of dropping it silently', async () => {
    const { transport, host, handlers, subscription } = await startWithSubscriber();

    transport.emit({
      method: 'item/completed',
      params: {
        item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'data.json', diff: bulk }] },
        threadId: 'root-thread',
        turnId: 'turn-1',
      },
    });
    transport.emit({
      method: 'item/completed',
      params: { item: { type: 'agentMessage', id: 'msg-1', text: 'done' }, threadId: 'root-thread', turnId: 'turn-1' },
    });

    expect(handlers.itemOmitted).toHaveBeenCalledWith({
      threadId: 'root-thread',
      turnId: 'turn-1',
      phase: 'completed',
      item: { id: 'patch-1', type: 'fileChange' },
    });
    expect(handlers.itemCompleted).toHaveBeenCalledTimes(1);
    expect(handlers.itemCompleted.mock.calls[0]?.[0]).toMatchObject({ item: { id: 'msg-1' } });
    expect(handlers.hostForcedRetire).not.toHaveBeenCalled();

    await subscription.release();
    await host.shutdown();
  });

  it('omits a timestamped oversized file change once and keeps both threads live', async () => {
    const { transport, host, handlers, subscription } = await startWithSubscriber();
    const other = { itemOmitted: vi.fn(), turnCompleted: vi.fn(), hostForcedRetire: vi.fn() };
    const second = host.subscribeThread('other-thread', other);

    transport.emit({
      method: 'item/started',
      params: {
        item: { id: 'patch-1', type: 'fileChange', changes: [{ path: 'data.json', diff: bulk }] },
        threadId: 'root-thread',
        turnId: 'turn-1',
        startedAtMs: 50,
      },
      emittedAtMs: 60,
    });
    for (const [threadId, id] of [['other-thread', 'turn-2'], ['root-thread', 'turn-1']]) {
      transport.emit({ method: 'turn/completed', params: { threadId, turn: { id, status: 'completed' } } });
    }

    expect(handlers.itemOmitted).toHaveBeenCalledExactlyOnceWith({
      threadId: 'root-thread',
      turnId: 'turn-1',
      phase: 'started',
      item: { id: 'patch-1', type: 'fileChange' },
    });
    expect(other.itemOmitted).not.toHaveBeenCalled();
    expect(other.turnCompleted).toHaveBeenCalledExactlyOnceWith({
      threadId: 'other-thread', turn: { id: 'turn-2', status: 'completed' },
    });
    expect(handlers.turnCompleted).toHaveBeenCalledTimes(1);
    expect(handlers.hostForcedRetire).not.toHaveBeenCalled();
    expect(other.hostForcedRetire).not.toHaveBeenCalled();

    await second.release();
    await subscription.release();
    await host.shutdown();
  });

  it('still retires the host when an oversized item cannot be routed to its turn', async () => {
    const { transport, handlers } = await startWithSubscriber();

    transport.emit({
      method: 'item/completed',
      params: { item: { type: 'fileChange', id: 'patch-1', changes: [{ path: 'data.json', diff: bulk }] } },
    });

    expect(handlers.itemOmitted).not.toHaveBeenCalled();
    expect(handlers.hostForcedRetire).toHaveBeenCalledTimes(1);
  });

  it('delivers an oversized terminal turn without its items instead of retiring the host', async () => {
    const { transport, host, handlers, subscription } = await startWithSubscriber();

    transport.emit({
      method: 'turn/completed',
      params: {
        threadId: 'root-thread',
        turn: {
          id: 'turn-1',
          items: [{ type: 'fileChange', id: 'patch-1', changes: [{ path: 'data.json', diff: bulk }] }],
          itemsView: 'full',
          status: 'completed',
          error: null,
          startedAt: 1,
          completedAt: 2,
          durationMs: 1000,
        },
      },
    });

    expect(handlers.turnCompleted).toHaveBeenCalledWith({
      threadId: 'root-thread',
      turn: {
        id: 'turn-1',
        items: [],
        itemsView: 'notLoaded',
        status: 'completed',
        error: null,
        startedAt: 1,
        completedAt: 2,
        durationMs: 1000,
      },
    });
    expect(handlers.hostForcedRetire).not.toHaveBeenCalled();

    await subscription.release();
    await host.shutdown();
  });

  it('still retires the host when an oversized terminal turn has no readable status', async () => {
    const { transport, handlers } = await startWithSubscriber();

    transport.emit({
      method: 'turn/completed',
      params: { threadId: 'root-thread', turn: { id: 'turn-1', status: 'completed', bulk } },
    });

    expect(handlers.turnCompleted).not.toHaveBeenCalled();
    expect(handlers.hostForcedRetire).toHaveBeenCalledTimes(1);
    expect(handlers.hostForcedRetire.mock.calls[0]?.[0]).toMatchObject({
      reason: expect.stringContaining('exceeds maxLineBytes'),
    });
  });
});

describe('AppServerHost bounded notification buffer and coalesced expiry timers', () => {
  it('caps per-thread notifications while preserving thread/started and cancels its single timer on subscribe', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const transport = new DelayedTransport(0);
      const host = new AppServerHost({
        createTransport: () => transport,
        logger,
        clientInfo: { name: 'cindy-test', title: 'Cindy Test', version: '0.1.0' },
        notificationBufferTtlMs: 10_000,
        maxBufferedNotificationsPerThread: 4,
      });

      const hostAny = host as unknown as {
        bufferNotification(threadId: string, method: string, params: unknown): void;
      };
      hostAny.bufferNotification('t-cap', 'thread/started', { thread: { id: 't-cap' } });
      for (let i = 0; i < 10; i += 1) {
        hostAny.bufferNotification('t-cap', 'item/agentMessage/delta', {
          threadId: 't-cap',
          delta: `d${i}`,
        });
      }

      expect(setTimeoutSpy).toHaveBeenCalledTimes(1);

      const started = vi.fn();
      const deltas: string[] = [];
      const sub = host.subscribeThread('t-cap', {
        threadStarted: started,
        agentMessageDelta: (p) => deltas.push(p.delta),
      });

      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);
      expect(started).toHaveBeenCalledTimes(1);
      expect(deltas).toEqual(['d7', 'd8', 'd9']);

      await sub.release();
      await host.shutdown();
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('evicts oldest buffered threads beyond maxBufferedThreads and clears all timers on shutdown', async () => {
    vi.useFakeTimers();
    const setTimeoutSpy = vi.spyOn(globalThis, 'setTimeout');
    const clearTimeoutSpy = vi.spyOn(globalThis, 'clearTimeout');
    try {
      const host = new AppServerHost({
        createTransport: () => new HangingTransport(),
        logger,
        clientInfo: { name: 'cindy-test', title: 'Cindy Test', version: '0.1.0' },
        notificationBufferTtlMs: 10_000,
        maxBufferedThreads: 2,
      });

      const hostAny = host as unknown as {
        bufferNotification(threadId: string, method: string, params: unknown): void;
      };
      hostAny.bufferNotification('orphan-1', 'item/agentMessage/delta', { threadId: 'orphan-1', delta: 'a' });
      hostAny.bufferNotification('orphan-2', 'item/agentMessage/delta', { threadId: 'orphan-2', delta: 'b' });
      hostAny.bufferNotification('orphan-3', 'item/agentMessage/delta', { threadId: 'orphan-3', delta: 'c' });

      expect(setTimeoutSpy).toHaveBeenCalledTimes(3);
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(1);

      const received1: string[] = [];
      const sub1 = host.subscribeThread('orphan-1', {
        agentMessageDelta: (p) => received1.push(p.delta),
      });
      expect(received1).toEqual([]);
      await sub1.release();

      await host.shutdown();
      expect(clearTimeoutSpy).toHaveBeenCalledTimes(3);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      setTimeoutSpy.mockRestore();
      clearTimeoutSpy.mockRestore();
      vi.useRealTimers();
    }
  });

  it('expires staggered buffered notifications incrementally with a single coalesced timer per thread', async () => {
    vi.useFakeTimers();
    try {
      const host = new AppServerHost({
        createTransport: () => new HangingTransport(),
        logger,
        clientInfo: { name: 'cindy-test', title: 'Cindy Test', version: '0.1.0' },
        notificationBufferTtlMs: 1_000,
      });

      const hostAny = host as unknown as {
        bufferNotification(threadId: string, method: string, params: unknown): void;
      };
      hostAny.bufferNotification('t-ttl', 'item/agentMessage/delta', { threadId: 't-ttl', delta: 'old' });
      await vi.advanceTimersByTimeAsync(600);
      hostAny.bufferNotification('t-ttl', 'item/agentMessage/delta', { threadId: 't-ttl', delta: 'fresh' });
      await vi.advanceTimersByTimeAsync(500);

      const deltas: string[] = [];
      const sub = host.subscribeThread('t-ttl', {
        agentMessageDelta: (p) => deltas.push(p.delta),
      });
      expect(deltas).toEqual(['fresh']);
      expect(vi.getTimerCount()).toBe(0);

      await sub.release();
      await host.shutdown();
    } finally {
      vi.useRealTimers();
    }
  });
});

class LateExitTransport extends NotificationTransport {
  private readonly exitConfirmedHandlers = new Set<() => void>();
  private exitConfirmed = false;
  sqliteInitFailed = false;

  override async writeLine(line: string): Promise<void> {
    if (this.sqliteInitFailed) {
      const msg = JSON.parse(line) as { id?: unknown; method?: string };
      if (msg.id != null && msg.method === 'initialize') {
        this.emit({ id: msg.id, error: { code: -32_000, message: 'sqlite init failed' } });
        return;
      }
    }
    await super.writeLine(line);
  }

  nativeSqliteInitializationFailed(): boolean {
    return this.sqliteInitFailed;
  }

  onExitConfirmed(handler: () => void): () => void {
    if (this.exitConfirmed) {
      let active = true;
      queueMicrotask(() => {
        if (active) handler();
      });
      return () => { active = false; };
    }
    this.exitConfirmedHandlers.add(handler);
    return () => this.exitConfirmedHandlers.delete(handler);
  }

  confirmExit(): void {
    if (this.exitConfirmed) return;
    this.exitConfirmed = true;
    const handlers = [...this.exitConfirmedHandlers];
    this.exitConfirmedHandlers.clear();
    for (const handler of handlers) handler();
  }
}

describe('AppServerHost late exit confirmation', () => {
  it('ignores active-host exit and only notifies onProcessExitConfirmed for a retired current client', async () => {
    const activeTransport = new LateExitTransport();
    const activeExitCallback = vi.fn();
    const activeHost = new AppServerHost({
      createTransport: () => activeTransport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      onProcessExitConfirmed: activeExitCallback,
    });
    await activeHost.ensureStarted();
    activeTransport.confirmExit();
    expect(activeExitCallback).not.toHaveBeenCalled();
    await activeHost.retire();

    const retiredTransport = new LateExitTransport();
    const closeSpy = vi.spyOn(retiredTransport, 'close').mockRejectedValue(new Error('exit not confirmed'));
    const onRetired = vi.fn();
    const onProcessExitConfirmed = vi.fn();
    const retiredHost = new AppServerHost({
      createTransport: () => retiredTransport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      onRetired,
      onProcessExitConfirmed,
    });
    await retiredHost.ensureStarted();
    await expect(retiredHost.retire('retire', { throwOnTransportError: true })).rejects.toThrow('exit not confirmed');
    expect(onRetired).not.toHaveBeenCalled();
    expect(onProcessExitConfirmed).not.toHaveBeenCalled();

    closeSpy.mockResolvedValue(undefined);
    retiredTransport.confirmExit();
    expect(onProcessExitConfirmed).toHaveBeenCalledOnce();
    await retiredHost.retire('late exit', { throwOnTransportError: true });
    expect(onRetired).toHaveBeenCalledOnce();
    retiredTransport.confirmExit();
    expect(onProcessExitConfirmed).toHaveBeenCalledOnce();
  });

  it('does not forward late exit confirmation from a replaced client after native SQLite retry', async () => {
    const firstTransport = new LateExitTransport();
    firstTransport.sqliteInitFailed = true;
    const secondTransport = new LateExitTransport();
    const secondClose = vi.spyOn(secondTransport, 'close').mockRejectedValue(new Error('exit not confirmed'));
    const onProcessExitConfirmed = vi.fn();
    const createTransport = vi.fn()
      .mockReturnValueOnce(firstTransport)
      .mockReturnValueOnce(secondTransport);
    const host = new AppServerHost({
      createTransport,
      logger,
      clientInfo: { name: 'cindy-test', version: '0.0.0' },
      onProcessExitConfirmed,
    });

    await host.ensureStarted();
    expect(createTransport).toHaveBeenCalledTimes(2);
    await expect(host.retire('retire', { throwOnTransportError: true })).rejects.toThrow('exit not confirmed');
    firstTransport.confirmExit();
    expect(onProcessExitConfirmed).not.toHaveBeenCalled();

    secondClose.mockResolvedValue(undefined);
    secondTransport.confirmExit();
    expect(onProcessExitConfirmed).toHaveBeenCalledOnce();
    await host.retire('late exit', { throwOnTransportError: true });
  });
});
