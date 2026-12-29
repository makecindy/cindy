import { describe, expect, it, vi } from 'vitest';

import {
  buildAcpMcpFingerprints,
  buildBridgeMcpFingerprints,
  canonicalMcpFingerprint,
  diffMcpFingerprints,
  extractCodexSessionMcpFingerprints,
} from './mcp-hot-mount.js';
import { Maker } from './maker.js';
import { Session } from './session.js';
import type { AgentEvent } from './types/events.js';
import type { Capabilities } from './types/capabilities.js';
import type { SessionMeta, SessionStorage } from './interfaces/session-storage.js';
import type { Logger } from './interfaces/logger.js';
import type {
  AgentMcpSyncResult,
  AgentSessionHandle,
  BaseAgent,
  StartSessionOptions,
} from './agents/base-agent.js';

function createLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() { return logger; },
  };
  return logger;
}

function createMemoryStorage(): SessionStorage {
  const rows = new Map<string, SessionMeta>();
  return {
    async create(meta) {
      const now = Date.now();
      const row = { ...meta, createdAt: now, updatedAt: now };
      rows.set(row.id, row);
      return row;
    },
    async get(id) { return rows.get(id) ?? null; },
    async list() { return [...rows.values()]; },
    async delete(id) { rows.delete(id); },
    async update(id, patch) {
      const existing = rows.get(id);
      if (!existing) throw new Error(`missing ${id}`);
      const next = { ...existing, ...patch, updatedAt: Date.now() };
      rows.set(id, next);
      return next;
    },
    async compareAndClearSdkSessionId(id, expectedSdkSessionId) {
      const row = rows.get(id);
      if (!row || row.sdkSessionId !== expectedSdkSessionId) return false;
      rows.set(id, { ...row, sdkSessionId: undefined, updatedAt: Date.now() });
      return true;
    },
  };
}

function createDeferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createMockCapabilities(): Capabilities {
  const yes = { supported: true as const };
  const no = { supported: false as const, reason: 'not-implemented' as const };
  return {
    switchModel: no,
    availableModels: [],
    hasFastMode: false,
    effort: no,
    effortLevels: [],
    reasoningDisplay: [],
    permissionModes: [],
    setPermissionModeMidSession: no,
    multimodal: { text: yes, image: no, file: no },
    fork: no,
    rewind: no,
    abort: yes,
    sameTurnSteer: no,
    memory: { supported: no },
    extraDirs: no,
  };
}

function createControllableHandle(opts: {
  id: string;
  agentKind?: AgentSessionHandle['agentKind'];
  canResumeAfterClose?: boolean;
  syncMcpServers?: AgentSessionHandle['syncMcpServers'];
}) {
  const pending: AgentEvent[] = [];
  let wake: (() => void) | undefined;
  let running = false;
  let ended = false;
  const emit = (event: AgentEvent) => {
    pending.push(event);
    wake?.();
  };
  const close = vi.fn(async () => {
    ended = true;
    wake?.();
  });
  const send = vi.fn(async () => {
    running = true;
  });
  const eventSource = opts.agentKind === 'acp' ? undefined : (opts.agentKind ?? 'claude-code');
  const finishTurn = (text = 'done') => {
    running = false;
    emit({ type: 'text', ...(eventSource ? { source: eventSource } : {}), data: { text } });
    emit({ type: 'done', ...(eventSource ? { source: eventSource } : {}), data: { status: 'completed', result: text } });
  };
  const handle: AgentSessionHandle = {
    id: opts.id,
    agentKind: opts.agentKind ?? 'claude-code',
    model: 'test-model',
    send,
    steer: vi.fn(async () => {}),
    abort: vi.fn(async () => {}),
    isTurnRunning: () => running,
    close,
    setInteractionResolver() {},
    getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 200_000, costUsd: 0 }),
    ...(opts.canResumeAfterClose !== undefined
      ? { canResumeAfterClose: () => opts.canResumeAfterClose! }
      : {}),
    ...(opts.syncMcpServers ? { syncMcpServers: opts.syncMcpServers } : {}),
    async *events() {
      while (!ended || pending.length > 0) {
        if (pending.length === 0) {
          await new Promise<void>((resolve) => { wake = resolve; });
        }
        const next = pending.shift();
        if (next) yield next;
      }
    },
  };
  return { handle, close, send, finishTurn };
}

describe('mcp-hot-mount pure fingerprinting', () => {
  it('produces identical fingerprints regardless of object key ordering', () => {
    const a = canonicalMcpFingerprint({ z: 1, a: { c: 3, b: 2 } });
    const b = canonicalMcpFingerprint({ a: { b: 2, c: 3 }, z: 1 });
    expect(a).toBe(b);
  });

  it('diffs added, removed, and updated server fingerprints deterministically', () => {
    const prev = new Map([
      ['alpha', 'fp-1'],
      ['beta', 'fp-2'],
      ['gamma', 'fp-3'],
    ]);
    const next = new Map([
      ['alpha', 'fp-1'],
      ['beta', 'fp-2-changed'],
      ['delta', 'fp-4'],
    ]);
    expect(diffMcpFingerprints(prev, next)).toEqual({
      changed: true,
      added: ['delta'],
      removed: ['gamma'],
      updated: ['beta'],
    });
    expect(diffMcpFingerprints(prev, new Map(prev))).toEqual({
      changed: false,
      added: [],
      removed: [],
      updated: [],
    });
  });

  it('ignores loopback port rotation for unchanged local bridge servers while detecting provider config edits', () => {
    const providerA = new Map([['custom_a', 'cfg-v1']]);
    const providerB = new Map([['custom_a', 'cfg-v2']]);
    const bridgePort1 = buildBridgeMcpFingerprints(
      [
        { name: 'cindy_helper', url: 'http://127.0.0.1:51001/mcp/cindy_helper?sessionId=s1' },
        { name: 'custom_a', url: 'http://127.0.0.1:51001/mcp/custom_a?sessionId=s1' },
      ],
      'token-1',
      {},
      providerA,
    );
    const bridgePort2SameConfig = buildBridgeMcpFingerprints(
      [
        { name: 'cindy_helper', url: 'http://127.0.0.1:52002/mcp/cindy_helper?sessionId=s1' },
        { name: 'custom_a', url: 'http://127.0.0.1:52002/mcp/custom_a?sessionId=s1' },
      ],
      'token-2',
      {},
      providerA,
    );
    expect(diffMcpFingerprints(bridgePort1, bridgePort2SameConfig).changed).toBe(false);

    const bridgePort2EditedConfig = buildBridgeMcpFingerprints(
      [
        { name: 'cindy_helper', url: 'http://127.0.0.1:52002/mcp/cindy_helper?sessionId=s1' },
        { name: 'custom_a', url: 'http://127.0.0.1:52002/mcp/custom_a?sessionId=s1' },
      ],
      'token-2',
      {},
      providerB,
    );
    expect(diffMcpFingerprints(bridgePort1, bridgePort2EditedConfig)).toEqual({
      changed: true,
      added: [],
      removed: [],
      updated: ['custom_a'],
    });
  });

  it('detects remote MCP secret header changes in bridge fingerprints', () => {
    const descriptors = [
      {
        name: 'remote_api',
        url: 'https://mcp.example.com/rpc',
        remote: {
          headerEnvVars: { Authorization: 'CINDY_PI_REMOTE_MCP_SECRET_0' },
          startupTimeoutMs: 10_000,
          requestTimeoutMs: 60_000,
        },
      },
    ];
    const before = buildBridgeMcpFingerprints(descriptors, '', { CINDY_PI_REMOTE_MCP_SECRET_0: 'Bearer old' });
    const after = buildBridgeMcpFingerprints(descriptors, '', { CINDY_PI_REMOTE_MCP_SECRET_0: 'Bearer new' });
    expect(diffMcpFingerprints(before, after)).toEqual({
      changed: true,
      added: [],
      removed: [],
      updated: ['remote_api'],
    });
  });

  it('normalizes loopback ACP bridge URLs and detects added servers', () => {
    const before = buildAcpMcpFingerprints([
      { type: 'http', name: 'cindy_helper', url: 'http://127.0.0.1:4100/mcp/cindy_helper', headers: [{ name: 'Authorization', value: 'Bearer a' }] },
    ]);
    const sameNewPort = buildAcpMcpFingerprints([
      { type: 'http', name: 'cindy_helper', url: 'http://127.0.0.1:4200/mcp/cindy_helper', headers: [{ name: 'Authorization', value: 'Bearer b' }] },
    ]);
    expect(diffMcpFingerprints(before, sameNewPort).changed).toBe(false);

    const withSlack = buildAcpMcpFingerprints([
      { type: 'http', name: 'cindy_helper', url: 'http://127.0.0.1:4200/mcp/cindy_helper', headers: [{ name: 'Authorization', value: 'Bearer b' }] },
      { type: 'http', name: 'cindy_slack', url: 'http://127.0.0.1:4200/mcp/cindy_slack', headers: [{ name: 'Authorization', value: 'Bearer b' }] },
    ]);
    expect(diffMcpFingerprints(before, withSlack)).toEqual({
      changed: true,
      added: ['cindy_slack'],
      removed: [],
      updated: [],
    });
  });

  it('extracts enabled Codex session MCP fingerprints and reflects cindy_slack binding transitions', () => {
    const unbound = extractCodexSessionMcpFingerprints({
      'mcp_servers.cindy_helper.url': 'http://127.0.0.1:9000/mcp/cindy_helper',
      'mcp_servers.cindy_slack.url': 'http://127.0.0.1:9000/mcp/cindy_slack',
      'mcp_servers.cindy_slack.enabled': false,
    });
    const bound = extractCodexSessionMcpFingerprints({
      'mcp_servers.cindy_helper.url': 'http://127.0.0.1:9000/mcp/cindy_helper',
      'mcp_servers.cindy_slack.url': 'http://127.0.0.1:9000/mcp/cindy_slack',
    });
    expect(diffMcpFingerprints(unbound, bound)).toEqual({
      changed: true,
      added: ['cindy_slack'],
      removed: [],
      updated: [],
    });
  });
});

describe('Session & Maker MCP hot-mount orchestration', () => {
  it('holds a turn lease during idle in-place hot-mount so a concurrent send waits for sync', async () => {
    const syncGate = createDeferred<AgentMcpSyncResult>();
    const order: string[] = [];
    const mock = createControllableHandle({
      id: 'sess-lease',
      syncMcpServers: vi.fn(async () => {
        order.push('sync-start');
        const result = await syncGate.promise;
        order.push('sync-end');
        return result;
      }),
    });
    mock.send.mockImplementation(async () => {
      order.push('send-dispatch');
    });

    const session = new Session({
      id: 'sess-lease',
      agentKind: 'claude-code',
      workDir: '/repo',
      handle: mock.handle,
      capabilities: createMockCapabilities(),
      logger: createLogger(),
      turnStallMs: 0,
    });

    const syncPromise = session.syncMcpServers(1);
    const sendPromise = session.send('use slack now');
    await vi.waitFor(() => expect(order).toEqual(['sync-start']));
    expect(mock.send).not.toHaveBeenCalled();

    syncGate.resolve({ status: 'synced', added: ['cindy_slack'], removed: [] });
    await expect(syncPromise).resolves.toEqual({ status: 'synced', added: ['cindy_slack'], removed: [] });
    await expect(sendPromise).resolves.toMatchObject({ accepted: true });
    expect(order).toEqual(['sync-start', 'sync-end', 'send-dispatch']);
    await session.close();
  });

  it.each(['idle', 'reserved', 'cancelled'] as const)(
    'applies the latest plugin selection when it changes during MCP sync (%s)',
    async (phase) => {
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      let enabled = true;
      let mounted = false;
      const syncMcpServers = vi.fn(async (): Promise<AgentMcpSyncResult> => {
        const snapshot = enabled;
        started.resolve();
        await release.promise;
        mounted = snapshot;
        return snapshot
          ? { status: 'synced', added: ['search'], removed: [] }
          : { status: 'synced', added: [], removed: ['search'] };
      });
      const mock = createControllableHandle({ id: 'plugin-change', syncMcpServers });
      const session = new Session({
        id: mock.handle.id, agentKind: 'claude-code', workDir: '/repo', handle: mock.handle,
        capabilities: createMockCapabilities(), logger: createLogger(), turnStallMs: 0,
      });
      const dispatched: boolean[] = [];
      mock.send.mockImplementation(async () => { dispatched.push(mounted); });
      try {
        const first = phase === 'idle' ? session.syncMcpServers(1) : undefined;
        const sending = session.send('check available tools', {
          afterTurnReserved: async () => {
            if (!first) await session.syncMcpServers(1);
          },
        });
        await started.promise;
        enabled = false;
        const latest = session.syncMcpServers(2);
        if (phase === 'cancelled') session.cancelPendingSend();
        release.resolve();
        await Promise.all([first, latest, sending]);
        if (phase === 'cancelled') {
          expect(mock.send).not.toHaveBeenCalled();
          await session.send('retry');
        }
        expect(dispatched).toEqual([false]);
        expect(syncMcpServers).toHaveBeenCalledTimes(2);
      } finally {
        release.resolve();
        await session.close();
      }
    },
  );

  it('defers hot-mount during an active turn and automatically syncs once the turn settles', async () => {
    const syncMcpServers = vi.fn(async (): Promise<AgentMcpSyncResult> => ({
      status: 'synced',
      added: ['cindy_slack'],
      removed: [],
    }));
    const mock = createControllableHandle({
      id: 'sess-busy',
      agentKind: 'pi',
      syncMcpServers,
    });
    const session = new Session({
      id: 'sess-busy',
      agentKind: 'pi',
      workDir: '/repo',
      handle: mock.handle,
      capabilities: createMockCapabilities(),
      logger: createLogger(),
      turnStallMs: 0,
    });

    await session.send('working turn');
    await expect(session.syncMcpServers(1)).resolves.toEqual({ status: 'deferred' });
    expect(syncMcpServers).not.toHaveBeenCalled();

    mock.finishTurn('completed');
    await vi.waitFor(() => expect(syncMcpServers).toHaveBeenCalledTimes(1));
    expect(session.getStatus()).toBe('active');
    await session.close();
  });

  it.each([true, false])('stops after a cancelled reservation hook (pending MCP update: %s)', async (pending) => {
    const gate = createDeferred<void>();
    const beforeTurn = vi.fn(async () => {});
    const syncMcpServers = vi.fn(async (opts?: { signal?: AbortSignal }): Promise<AgentMcpSyncResult> =>
      opts?.signal?.aborted ? { status: 'unchanged' } : { status: 'synced', added: ['search'], removed: [] });
    const mock = createControllableHandle({ id: 'cancel-reserved', syncMcpServers });
    const session = new Session({
      id: mock.handle.id, agentKind: 'claude-code', workDir: '/repo', handle: mock.handle,
      capabilities: createMockCapabilities(), logger: createLogger(), turnStallMs: 0, beforeTurn,
    });
    try {
      const sending = session.send('cancel', { afterTurnReserved: () => gate.promise });
      if (pending) await expect(session.syncMcpServers(1)).resolves.toEqual({ status: 'deferred' });
      expect(session.cancelPendingSend()).toBe(true);
      gate.resolve();
      await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
      expect(mock.send).not.toHaveBeenCalled();
      expect(beforeTurn).not.toHaveBeenCalled();
      expect(syncMcpServers).toHaveBeenCalledTimes(pending ? 1 : 0);
      if (pending) expect(syncMcpServers.mock.calls[0]?.[0]?.signal?.aborted).not.toBe(true);
    } finally {
      await session.close();
    }
  });

  it.each(['unchanged', 'requires-recycle', 'synced'] as const)(
    'only consumes a confirmed MCP update when a cancelled pre-turn probe reports %s',
    async (status) => {
      const started = createDeferred<void>();
      const release = createDeferred<void>();
      const recycle = vi.fn();
      const syncMcpServers = vi.fn(async (opts?: { signal?: AbortSignal }): Promise<AgentMcpSyncResult> => {
        if (opts?.signal) {
          started.resolve();
          await release.promise;
          if (opts.signal.aborted && status !== 'synced') return { status };
        }
        if (status === 'requires-recycle') return { status };
        return { status: 'synced', added: ['search'], removed: [] };
      });
      const mock = createControllableHandle({ id: 'cancel-probe', canResumeAfterClose: true, syncMcpServers });
      const session = new Session({
        id: mock.handle.id, agentKind: 'claude-code', workDir: '/repo', handle: mock.handle,
        capabilities: createMockCapabilities(), logger: createLogger(), turnStallMs: 0,
        onMcpRequiresRecycle: recycle,
      });
      try {
        const controller = new AbortController();
        const sending = session.send('cancel', {
          signal: controller.signal,
          afterTurnReserved: async () => {
            await expect(session.syncMcpServers(1)).resolves.toEqual({ status: 'deferred' });
          },
        });
        await started.promise;
        controller.abort();
        release.resolve();
        await expect(sending).resolves.toEqual({ accepted: false, reason: 'cancelled-before-dispatch' });
        expect(mock.send).not.toHaveBeenCalled();
        expect(syncMcpServers).toHaveBeenCalledTimes(status === 'synced' ? 1 : 2);
        expect(syncMcpServers.mock.calls[0]?.[0]?.signal?.aborted).toBe(true);
        if (status !== 'synced') expect(syncMcpServers.mock.calls[1]?.[0]?.signal?.aborted).not.toBe(true);
        expect(recycle).toHaveBeenCalledTimes(status === 'requires-recycle' ? 1 : 0);
        if (status !== 'requires-recycle') {
          await expect(session.send('next')).resolves.toEqual({ accepted: true });
          expect(mock.send).toHaveBeenCalledTimes(1);
          expect(syncMcpServers).toHaveBeenCalledTimes(status === 'synced' ? 1 : 2);
        }
      } finally {
        await session.close();
      }
    },
  );

  it('orchestrates current and future harnesses cleanly across synced, unchanged, resumable recycle, non-resumable, and isolated sessions', async () => {
    const handles = new Map<string, ReturnType<typeof createControllableHandle>>();
    const makeAgent = (kind: 'claude-code' | 'pi' | 'codex' | 'acp') => ({
      kind,
      capabilities: createMockCapabilities(),
      startSession: vi.fn(async (opts: StartSessionOptions) => {
        const entry = handles.get(opts.sessionId!)!;
        return entry.handle;
      }),
      dispose: vi.fn(async () => {}),
    }) as unknown as BaseAgent;

    const maker = new Maker({
      agents: {
        'claude-code': makeAgent('claude-code'),
        pi: makeAgent('pi'),
        codex: makeAgent('codex'),
        acp: makeAgent('acp'),
      },
      storage: createMemoryStorage(),
      logger: createLogger(),
    });

    handles.set('s-synced', createControllableHandle({
      id: 's-synced',
      agentKind: 'claude-code',
      syncMcpServers: vi.fn(async (): Promise<AgentMcpSyncResult> => ({ status: 'synced', added: ['cindy_slack'], removed: [] })),
    }));
    handles.set('s-unchanged', createControllableHandle({
      id: 's-unchanged',
      agentKind: 'pi',
      syncMcpServers: vi.fn(async (): Promise<AgentMcpSyncResult> => ({ status: 'unchanged' })),
    }));
    handles.set('s-acp-recycle', createControllableHandle({
      id: 's-acp-recycle',
      agentKind: 'acp',
      canResumeAfterClose: true,
      syncMcpServers: vi.fn(async (): Promise<AgentMcpSyncResult> => ({ status: 'requires-recycle' })),
    }));
    handles.set('s-future-resumable', createControllableHandle({
      id: 's-future-resumable',
      agentKind: 'codex',
      canResumeAfterClose: true,
    }));
    handles.set('s-future-nonresumable', createControllableHandle({
      id: 's-future-nonresumable',
      agentKind: 'acp',
      canResumeAfterClose: false,
    }));
    handles.set('s-review', createControllableHandle({
      id: 's-review',
      agentKind: 'claude-code',
      syncMcpServers: vi.fn(async (): Promise<AgentMcpSyncResult> => ({ status: 'synced', added: ['should-not-run'], removed: [] })),
    }));

    const sSynced = await maker.createSession({ id: 's-synced', agentKind: 'claude-code', workingDir: '/repo', model: 'test-model' });
    const sUnchanged = await maker.createSession({ id: 's-unchanged', agentKind: 'pi', workingDir: '/repo', model: 'test-model' });
    const sAcpRecycle = await maker.createSession({ id: 's-acp-recycle', agentKind: 'acp', workingDir: '/repo', model: 'test-model' });
    const sFutureResumable = await maker.createSession({ id: 's-future-resumable', agentKind: 'codex', workingDir: '/repo', model: 'test-model' });
    const sFutureNonResumable = await maker.createSession({ id: 's-future-nonresumable', agentKind: 'acp', workingDir: '/repo', model: 'test-model' });
    const sReview = await maker.createSession({ id: 's-review', agentKind: 'claude-code', workingDir: '/repo', model: 'test-model', reviewMode: true });

    const summary = await maker.syncLiveSessionsMcp({ reason: 'slack-binding' });
    expect(summary.syncedSessionIds).toEqual(['s-synced']);
    expect(summary.unchangedSessionIds).toEqual(['s-unchanged']);
    expect(summary.recycledSessionIds.sort()).toEqual(['s-acp-recycle', 's-future-resumable']);
    expect(summary.skippedSessionIds.sort()).toEqual(['s-future-nonresumable', 's-review']);
    expect(summary.deferredSessionIds).toEqual([]);

    expect(sSynced.getStatus()).toBe('active');
    expect(sUnchanged.getStatus()).toBe('active');
    expect(sAcpRecycle.getStatus()).toBe('closed');
    expect(maker.getSessionCloseReason(sAcpRecycle)).toBe('runtime-refresh');
    expect(sFutureResumable.getStatus()).toBe('closed');
    expect(maker.getSessionCloseReason(sFutureResumable)).toBe('runtime-refresh');
    expect(sFutureNonResumable.getStatus()).toBe('active');
    expect(sReview.getStatus()).toBe('active');
    expect(handles.get('s-review')!.handle.syncMcpServers).not.toHaveBeenCalled();

    await maker.shutdown();
  });

  it('recycles a busy resumable session only after its current turn completes', async () => {
    const mock = createControllableHandle({
      id: 's-busy-acp',
      agentKind: 'acp',
      canResumeAfterClose: true,
      syncMcpServers: vi.fn(async (): Promise<AgentMcpSyncResult> => ({ status: 'requires-recycle' })),
    });
    const maker = new Maker({
      agents: {
        acp: {
          kind: 'acp',
          capabilities: createMockCapabilities(),
          startSession: vi.fn(async () => mock.handle),
          dispose: vi.fn(async () => {}),
        } as unknown as BaseAgent,
      },
      storage: createMemoryStorage(),
      logger: createLogger(),
    });

    const session = await maker.createSession({ id: 's-busy-acp', agentKind: 'acp', workingDir: '/repo', model: 'test-model' });
    await session.send('in progress');
    const summary = await maker.syncLiveSessionsMcp({ reason: 'custom-mcp' });
    expect(summary.deferredSessionIds).toEqual(['s-busy-acp']);
    expect(session.getStatus()).toBe('active');
    expect(mock.close).not.toHaveBeenCalled();

    mock.finishTurn('turn finished safely');
    await vi.waitFor(() => expect(session.getStatus()).toBe('closed'));
    expect(maker.getSessionCloseReason(session)).toBe('runtime-refresh');
    await maker.shutdown();
  });
});
