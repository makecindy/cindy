import { describe, expect, it, vi } from 'vitest';
import type { Logger } from '../../../interfaces/logger.js';
import type { SessionMeta, SessionStorage } from '../../../interfaces/session-storage.js';
import { Maker } from '../../../maker.js';
import {
  BaseAgent,
  type AgentSessionHandle,
  type StartSessionOptions,
} from '../../base-agent.js';
import { Method } from '../app-server/protocol.js';
import {
  createCodexThreadNameSync,
  normalizeCodexThreadName,
  type CodexThreadNameSyncDeps,
  type CodexThreadNameTarget,
} from '../thread-name-sync.js';

const logger: Logger = {
  trace: vi.fn(),
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
  fatal: vi.fn(),
  child: () => logger,
};

function createMemoryStorage(initial: SessionMeta[] = []): SessionStorage {
  const rows = new Map<string, SessionMeta>(initial.map((row) => [row.id, { ...row }]));
  return {
    async create(meta) {
      const now = Date.now();
      const row: SessionMeta = { ...meta, createdAt: now, updatedAt: now };
      rows.set(row.id, row);
      return { ...row };
    },
    async get(id) {
      const row = rows.get(id);
      return row ? { ...row } : null;
    },
    async list() {
      return [...rows.values()].map((row) => ({ ...row }));
    },
    async update(id, patch) {
      const existing = rows.get(id);
      if (!existing) throw new Error(`Missing session ${id}`);
      const next: SessionMeta = { ...existing, ...patch, updatedAt: Date.now() };
      rows.set(id, next);
      return { ...next };
    },
    async compareAndClearSdkSessionId(id, expectedSdkSessionId) {
      const existing = rows.get(id);
      if (!existing || existing.sdkSessionId !== expectedSdkSessionId) return false;
      rows.set(id, { ...existing, sdkSessionId: undefined });
      return true;
    },
    async delete(id) {
      rows.delete(id);
    },
  };
}

describe('CodexThreadNameSync (#16538)', () => {
  it('normalizes titles by trimming and rejects empty or whitespace-only names', () => {
    expect(normalizeCodexThreadName('  Fix Magpie Titles  ')).toBe('Fix Magpie Titles');
    expect(normalizeCodexThreadName('')).toBeNull();
    expect(normalizeCodexThreadName('   \n\t  ')).toBeNull();
    expect(normalizeCodexThreadName(null)).toBeNull();
    expect(normalizeCodexThreadName(undefined)).toBeNull();
  });

  it('syncs non-empty title once, dedupes repeats, and skips blank names', async () => {
    const processA = { id: 'proc-a' };
    let target: CodexThreadNameTarget | null = {
      threadId: 'thread-1',
      historyHome: '/home/a',
      sqliteHome: '/home/a',
      processToken: processA,
    };
    const request = vi.fn(async () => ({}));
    const sync = createCodexThreadNameSync({
      initialTitle: '  Initial Task  ',
      isActive: () => true,
      getCurrentTarget: () => target,
      request,
      logger,
    });

    await sync.syncCurrentThread();
    await sync.setTitle('Initial Task');
    await sync.setTitle('   ');
    await sync.setTitle('Updated Task');
    await sync.setTitle('Updated Task');

    expect(request.mock.calls).toEqual([
      [
        Method.ThreadNameSet,
        { threadId: 'thread-1', name: 'Initial Task' },
        expect.objectContaining({ existingProcess: processA }),
      ],
      [
        Method.ThreadNameSet,
        { threadId: 'thread-1', name: 'Updated Task' },
        expect.objectContaining({ existingProcess: processA }),
      ],
    ]);
  });

  it('skips redundant RPC when resumed thread already carries matching name and syncs when renamed while closed', async () => {
    const processA = { id: 'proc-a' };
    const target: CodexThreadNameTarget = {
      threadId: 'thread-resume',
      historyHome: '/home/a',
      sqliteHome: '/home/a',
      processToken: processA,
    };
    const request = vi.fn(async () => ({}));
    const sync = createCodexThreadNameSync({
      isActive: () => true,
      getCurrentTarget: () => target,
      request,
      logger,
    });

    sync.seedAppliedName(target, 'Persisted Title');
    await sync.syncCurrentThread({ readLatestTitle: async () => 'Persisted Title' });
    expect(request).not.toHaveBeenCalled();

    await sync.syncCurrentThread({ readLatestTitle: async () => 'Renamed While Closed' });
    expect(request).toHaveBeenCalledExactlyOnceWith(
      Method.ThreadNameSet,
      { threadId: 'thread-resume', name: 'Renamed While Closed' },
      expect.objectContaining({ existingProcess: processA }),
    );
  });

  it('resets dedupe when threadId, historyHome, sqliteHome, or processToken changes', async () => {
    const processA = { id: 'proc-a' };
    const processB = { id: 'proc-b' };
    let target: CodexThreadNameTarget = {
      threadId: 'thread-1',
      historyHome: '/home/a',
      sqliteHome: '/home/a',
      processToken: processA,
    };
    const request = vi.fn<CodexThreadNameSyncDeps['request']>(async () => ({}));
    const sync = createCodexThreadNameSync({
      initialTitle: 'Same Title',
      isActive: () => true,
      getCurrentTarget: () => target,
      request,
      logger,
    });

    await sync.syncCurrentThread();
    target = { ...target, threadId: 'thread-2' };
    await sync.syncCurrentThread();
    target = { ...target, historyHome: '/home/b' };
    await sync.syncCurrentThread();
    target = { ...target, sqliteHome: '/home/b' };
    await sync.syncCurrentThread();
    target = { ...target, processToken: processB };
    await sync.syncCurrentThread();

    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { threadId: 'thread-1', name: 'Same Title' },
      { threadId: 'thread-2', name: 'Same Title' },
      { threadId: 'thread-2', name: 'Same Title' },
      { threadId: 'thread-2', name: 'Same Title' },
      { threadId: 'thread-2', name: 'Same Title' },
    ]);
  });

  it('coalesces concurrent renames so only the latest title follows an in-flight RPC and preserves explicit setTitle over slower readLatestTitle', async () => {
    const processA = { id: 'proc-a' };
    const target: CodexThreadNameTarget = {
      threadId: 'thread-coalesce',
      historyHome: '/home/a',
      sqliteHome: '/home/a',
      processToken: processA,
    };
    let releaseFirst!: () => void;
    let firstStarted = false;
    const request = vi.fn(async (_method: string, params: { threadId: string; name: string }) => {
      if (!firstStarted) {
        firstStarted = true;
        await new Promise<void>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return { ok: params.name };
    });
    const sync = createCodexThreadNameSync({
      isActive: () => true,
      getCurrentTarget: () => target,
      request,
      logger,
    });

    const p1 = sync.setTitle('Title 1');
    const p2 = sync.setTitle('Title 2');
    const p3 = sync.setTitle('Title 3');
    releaseFirst();
    await Promise.all([p1, p2, p3]);

    expect(request.mock.calls.map(([, params]) => params)).toEqual([
      { threadId: 'thread-coalesce', name: 'Title 1' },
      { threadId: 'thread-coalesce', name: 'Title 3' },
    ]);

    let releaseRead!: (value: string) => void;
    const sync2 = createCodexThreadNameSync({
      isActive: () => true,
      getCurrentTarget: () => target,
      request: vi.fn(async () => ({})),
      logger,
    });
    const readPromise = sync2.syncCurrentThread({
      readLatestTitle: () =>
        new Promise<string>((resolve) => {
          releaseRead = resolve;
        }),
    });
    const liveRename = sync2.setTitle('Fresh Live Rename');
    releaseRead('Stale Snapshot Title');
    await Promise.all([readPromise, liveRename]);
    expect(sync2.getDesiredTitle()).toBe('Fresh Live Rename');
  });

  it('isolates RPC errors, suppresses -32601 per processToken, and blocks stale target dispatch via beforeDispatch', async () => {
    const processA = { id: 'proc-a' };
    const processB = { id: 'proc-b' };
    let active = true;
    let target: CodexThreadNameTarget = {
      threadId: 'thread-err',
      historyHome: '/home/a',
      sqliteHome: '/home/a',
      processToken: processA,
    };

    const request = vi
      .fn<CodexThreadNameSyncDeps['request']>()
      .mockRejectedValueOnce(new Error('transient timeout'))
      .mockResolvedValueOnce({})
      .mockRejectedValueOnce(Object.assign(new Error('Method not found'), { code: -32601 }))
      .mockResolvedValueOnce({});

    const sync = createCodexThreadNameSync({
      isActive: () => active,
      getCurrentTarget: () => target,
      request,
      logger,
    });

    await expect(sync.setTitle('Retryable Title')).resolves.toBeUndefined();
    await sync.setTitle('Retryable Title');
    expect(request).toHaveBeenCalledTimes(2);

    await sync.setTitle('Unsupported On Proc A');
    await sync.setTitle('Skipped On Proc A');
    expect(request).toHaveBeenCalledTimes(3);

    target = { ...target, processToken: processB };
    await sync.setTitle('Supported On Proc B');
    expect(request).toHaveBeenCalledTimes(4);

    let dispatchedToStaleTarget = false;
    const staleRequest = vi.fn(
      async (
        _method: string,
        _params: { threadId: string; name: string },
        opts?: { beforeDispatch?: (proc: object) => void },
      ) => {
        active = false;
        opts?.beforeDispatch?.(processB);
        dispatchedToStaleTarget = true;
        return {};
      },
    );
    active = true;
    const staleSync = createCodexThreadNameSync({
      isActive: () => active,
      getCurrentTarget: () => target,
      request: staleRequest,
      logger,
    });
    await staleSync.setTitle('Should Abort Before Write');
    expect(dispatchedToStaleTarget).toBe(false);
  });

  it('Maker.syncSessionTitle updates live and in-flight starting Codex sessions without spawning idle sessions', async () => {
    const storage = createMemoryStorage([
      {
        id: 'codex-live',
        agentKind: 'codex',
        workDir: '/repo',
        title: 'Original Title',
        model: 'gpt-5.4',
        createdAt: 1,
        updatedAt: 1,
      },
      {
        id: 'codex-idle',
        agentKind: 'codex',
        workDir: '/repo',
        title: 'Idle Task',
        model: 'gpt-5.4',
        createdAt: 1,
        updatedAt: 1,
      },
    ]);

    const syncedTitles: Array<{ id: string; title: string | null | undefined }> = [];
    let releaseStart!: () => void;
    let capturedStartOpts: StartSessionOptions | undefined;

    class FakeCodexAgent extends BaseAgent {
      readonly kind = 'codex' as const;
      readonly capabilities = {
        switchModel: { supported: true } as const,
        availableModels: [],
        hasFastMode: false,
        effort: { supported: true } as const,
        effortLevels: [],
        reasoningDisplay: [],
        permissionModes: [],
        setPermissionModeMidSession: { supported: true } as const,
        multimodal: {
          text: { supported: true } as const,
          image: { supported: true } as const,
          file: { supported: false, reason: 'not-implemented' } as const,
        },
        fork: { supported: true } as const,
        rewind: { supported: true } as const,
        abort: { supported: true } as const,
        sameTurnSteer: { supported: true } as const,
        memory: { supported: { supported: false, reason: 'not-implemented' } as const },
        extraDirs: { supported: false, reason: 'not-implemented' } as const,
      };

      async startSession(opts: StartSessionOptions): Promise<AgentSessionHandle> {
        capturedStartOpts = opts;
        await new Promise<void>((resolve) => {
          releaseStart = resolve;
        });
        const initialTitle = await opts.readSessionTitle?.();
        if (initialTitle) syncedTitles.push({ id: opts.sessionId ?? '', title: initialTitle });
        let endEvents!: () => void;
        const eventsClosed = new Promise<void>((resolve) => {
          endEvents = resolve;
        });
        return {
          id: 'thread-live-1',
          agentKind: 'codex',
          model: opts.model,
          async send() {},
          async steer() {},
          async abort() {},
          async close() {
            endEvents();
          },
          async *events() {
            await eventsClosed;
          },
          getUsageSnapshot: () => ({
            tokenUsage: 0,
            contextTokens: 0,
            contextWindow: 0,
            costUsd: 0,
          }),
          setInteractionResolver() {},
          async syncTitle(title) {
            syncedTitles.push({ id: opts.sessionId ?? '', title });
          },
        };
      }
    }

    const fakeAgent = new FakeCodexAgent({
      binaryPath: process.execPath,
      auth: {
        getState: async () => ({ authenticated: true }),
        getAuthEnv: async () => ({}),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
      },
      logger,
      runtimeConfig: {},
    });
    const startSpy = vi.spyOn(fakeAgent, 'startSession');

    const maker = new Maker({
      agents: { codex: fakeAgent },
      storage,
      logger,
    });

    maker.syncSessionTitle('codex-idle', 'Renamed While Idle');
    expect(startSpy).not.toHaveBeenCalled();

    const startPromise = maker.createSession({
      id: 'codex-live',
      agentKind: 'codex',
      workingDir: '/repo',
      model: 'gpt-5.4',
      title: 'Original Title',
    });
    await vi.waitFor(() => expect(capturedStartOpts).toBeDefined());

    await storage.update('codex-live', { title: 'Renamed During Start' });
    maker.syncSessionTitle('codex-live', 'Renamed During Start');
    releaseStart();
    const session = await startPromise;

    expect(syncedTitles).toContainEqual({ id: 'codex-live', title: 'Renamed During Start' });

    syncedTitles.length = 0;
    maker.syncSessionTitle('codex-live', 'Renamed Live');
    await vi.waitFor(() =>
      expect(syncedTitles).toEqual([{ id: 'codex-live', title: 'Renamed Live' }]),
    );

    await session.close();
    syncedTitles.length = 0;
    maker.syncSessionTitle('codex-live', 'Renamed After Close');
    expect(startSpy).toHaveBeenCalledTimes(1);
    expect(syncedTitles).toEqual([]);
  });
});
