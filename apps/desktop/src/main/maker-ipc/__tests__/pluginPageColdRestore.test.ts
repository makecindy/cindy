import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';
import { Maker, type AgentSessionHandle, type BaseAgent, type SessionMeta, type SessionStorage, type StartSessionOptions } from '@cindy/maker-core';
import { describe, expect, it, vi } from 'vitest';
import { createPluginPageColdRestorer } from '../pluginPageColdRestore.js';
import { createSessionOptionsReconciler, type SessionExecutionRow } from '../sessionOptionsReconciler.js';
import { createSessionStderrOptions, type MakerSessionCreateOpts } from '../sessionRequest.js';
import { hydrateProviderIdBeforeSessionStart } from '../sessionProviderBootstrap.js';

const log = {
  trace() {},
  debug() {},
  info() {},
  warn() {},
  error() {},
  fatal() {},
  child() { return this; },
};

type QueuedMeta = { agentKind: string; workDir: string; model: string; sdkSessionId?: string };

function queuedSnapshot(row: SessionExecutionRow & { workingDir: string; title?: string | null; orcaRole?: null }, meta: QueuedMeta): MakerSessionCreateOpts {
  return {
    agentKind: 'claude-code',
    workingDir: row.workingDir,
    model: meta.model,
    effort: (row.effort ?? undefined) as MakerSessionCreateOpts['effort'],
    fastMode: row.fastMode ?? false,
    permissionMode: permissionModeOrAsk(row.permissionMode),
    planMode: row.planModeEnabled === true,
    title: row.title ?? undefined,
    remoteHostId: row.remoteHostId ?? undefined,
    resumeSessionId: meta.sdkSessionId,
  };
}

function createMakerHarness(sessionId: string, initial: Partial<SessionMeta>) {
  const rows = new Map<string, SessionMeta>();
  rows.set(sessionId, {
    id: sessionId,
    agentKind: 'acp',
    workDir: '/work/stale',
    model: 'model',
    createdAt: 1,
    updatedAt: 1,
    ...initial,
  } as SessionMeta);
  const storage: SessionStorage = {
    create: async (meta) => {
      const row = { ...meta, createdAt: 1, updatedAt: 1 };
      rows.set(meta.id, row);
      return row;
    },
    get: async (id) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id, patch) => {
      const row = { ...rows.get(id)!, ...patch };
      rows.set(id, row);
      return row;
    },
    delete: async (id) => { rows.delete(id); },
    compareAndClearSdkSessionId: async () => false,
  };
  const started: StartSessionOptions[] = [];
  const makeAgent = (kind: 'acp' | 'claude-code') => {
    const startSession = vi.fn(async (opts: StartSessionOptions) => {
      started.push(opts);
      let finish!: () => void;
      const ended = new Promise<void>((resolve) => { finish = resolve; });
      const handle: AgentSessionHandle = {
        id: opts.resumeSessionId ?? `${kind}-native`,
        agentKind: kind,
        model: opts.model,
        send: async () => {},
        steer: async () => {},
        abort: async () => {},
        getUsageSnapshot: () => ({ tokenUsage: 0, contextTokens: 0, contextWindow: 0, costUsd: 0 }),
        close: async () => { finish(); },
        async *events() { await ended; },
        isTurnRunning: () => false,
        setInteractionResolver() {},
        hasLiveBackgroundWork: async () => false,
      } as AgentSessionHandle;
      return handle;
    });
    return {
      kind,
      capabilities: { sameTurnSteer: { supported: kind !== 'acp' } },
      startSession,
      filterActiveSkillCommands: (result: unknown) => result,
      dispose: async () => {},
    } as unknown as BaseAgent;
  };
  const maker = new Maker({
    agents: { acp: makeAgent('acp'), 'claude-code': makeAgent('claude-code') },
    storage,
    logger: log,
  });
  return { maker, rows, started };
}

async function restoreWithQueuedSnapshot(input: {
  sessionId: string;
  row: SessionExecutionRow & { workingDir: string; title?: string | null; orcaRole?: null };
  maker: Maker;
  assertCurrent: () => Promise<void>;
  onReconcile?: () => void;
}) {
  const reconcile = createSessionOptionsReconciler({
    log: { warn() {} },
    readSession: async () => {
      input.onReconcile?.();
      return input.row;
    },
  });
  const withStderr = createSessionStderrOptions({ warn() {} });
  let bootstrapped: MakerSessionCreateOpts | undefined;
  const restore = createPluginPageColdRestorer({
    getSession: (id) => input.maker.getSession(id),
    getMeta: async () => {
      const meta = await input.maker.getSessionMeta(input.sessionId);
      return meta ? { ...meta, workDir: '/work/stale' } : meta;
    },
    buildQueuedCreateOpts: async (_id, meta) => queuedSnapshot(input.row, meta),
    withStderr,
    reconcile,
    bootstrapSession: async (opts) => {
      bootstrapped = opts;
      await hydrateProviderIdBeforeSessionStart(opts, async () => input.row.providerId);
      return { session: await input.maker.createSession(opts) };
    },
    assertOwner: () => {},
    assertCurrent: input.assertCurrent,
  });
  const session = await restore(input.sessionId);
  return { session, bootstrapped };
}

describe('plugin page cold restore', () => {
  it('reconciles a queued snapshot back to the persisted ACP plugin engine before bootstrap', async () => {
    const sessionId = 'plugin-task';
    const row = {
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      sdkSessionId: 'native-session',
      model: 'deepseek-v4',
      effort: 'high',
      fastMode: false,
      permissionMode: 'ask',
      planModeEnabled: true,
      workingDir: '/work/moved',
      title: null,
      orcaRole: null,
      remoteHostId: null,
      agentDeviceId: null,
    } satisfies SessionExecutionRow & { workingDir: string; title?: string | null; orcaRole?: null };
    const harness = createMakerHarness(sessionId, {
      agentKind: 'acp',
      providerId: row.providerId,
      sdkSessionId: row.sdkSessionId,
      workDir: '/work/stale',
    });
    try {
      expect(harness.maker.getSession(sessionId)).toBeUndefined();
      const { session, bootstrapped } = await restoreWithQueuedSnapshot({
        sessionId,
        row,
        maker: harness.maker,
        assertCurrent: async () => {},
      });

      expect(bootstrapped).toMatchObject({
        agentKind: 'acp',
        providerId: row.providerId,
        resumeSessionId: row.sdkSessionId,
        workingDir: '/work/moved',
        model: row.model,
      });
      expect(harness.started).toHaveLength(1);
      expect(harness.started[0]).toMatchObject({
        agentKind: 'acp',
        providerId: row.providerId,
        resumeSessionId: row.sdkSessionId,
        workingDir: '/work/moved',
      });
      expect(session.id).toBe(sessionId);
    } finally {
      await harness.maker.shutdown();
    }
  });

  it('keeps builtin claude-code cold restore working', async () => {
    const sessionId = 'builtin-task';
    const row = {
      agentKind: 'cc',
      providerId: null,
      sdkSessionId: null,
      model: 'claude-sonnet',
      effort: 'high',
      fastMode: false,
      permissionMode: 'ask',
      planModeEnabled: false,
      workingDir: '/work/builtin',
      title: null,
      orcaRole: null,
      remoteHostId: null,
      agentDeviceId: null,
    } satisfies SessionExecutionRow & { workingDir: string; title?: string | null; orcaRole?: null };
    const harness = createMakerHarness(sessionId, {
      agentKind: 'claude-code',
      workDir: '/work/builtin',
    });
    try {
      const { session, bootstrapped } = await restoreWithQueuedSnapshot({
        sessionId,
        row,
        maker: harness.maker,
        assertCurrent: async () => {},
      });

      expect(bootstrapped).toMatchObject({
        agentKind: 'claude-code',
        providerId: null,
        workingDir: '/work/builtin',
      });
      expect(harness.started).toHaveLength(1);
      expect(harness.started[0]).toMatchObject({
        agentKind: 'claude-code',
        workingDir: '/work/builtin',
      });
      expect(session.id).toBe(sessionId);
    } finally {
      await harness.maker.shutdown();
    }
  });

  it('aborts before bootstrap when the grant or owner changes during reconciliation', async () => {
    const sessionId = 'plugin-task';
    const row = {
      agentKind: 'acp',
      providerId: 'acp-plugin:_ns__local__dsh-acp:dsh',
      sdkSessionId: 'native-session',
      model: 'deepseek-v4',
      effort: 'high',
      fastMode: false,
      permissionMode: 'ask',
      planModeEnabled: false,
      workingDir: '/work/moved',
      title: null,
      orcaRole: null,
      remoteHostId: null,
      agentDeviceId: null,
    } satisfies SessionExecutionRow & { workingDir: string; title?: string | null; orcaRole?: null };
    const harness = createMakerHarness(sessionId, {
      agentKind: 'acp',
      providerId: row.providerId,
      sdkSessionId: row.sdkSessionId,
      workDir: '/work/moved',
    });
    try {
      let current = true;
      const assertCurrent = vi.fn(async () => {
        if (!current) throw new Error('MCP_APP_OWNER_CHANGED');
      });
      await expect(restoreWithQueuedSnapshot({
        sessionId,
        row,
        maker: harness.maker,
        assertCurrent,
        onReconcile: () => { current = false; },
      })).rejects.toThrow('MCP_APP_OWNER_CHANGED');
      expect(assertCurrent.mock.calls.length).toBeGreaterThanOrEqual(2);
      expect(harness.started).toHaveLength(0);
      expect(harness.maker.getSession(sessionId)).toBeUndefined();
    } finally {
      await harness.maker.shutdown();
    }
  });
});
