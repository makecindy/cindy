import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { NotSupportedError, type ActiveNativeTurn, type SessionTreeSnapshot } from '@cindy/maker-core';

import type { DbClient } from '../localDb/client/DbClient';
import { findPendingAgentHandoff, hasPendingMessageRewind } from '../localDb/agentHandoffPendingQueries.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../localDb/client/current';
import { messages, sessions } from '../localDb/schema';
import { tx } from '../localDb/worker/opHandlers/tx.js';
import { createSessionActionRuntime } from '../maker-ipc/sessionActionRuntime.js';
import { commitRewindAtMessage, previewRewindAtMessage } from '../maker-orchestration/rewind.desktop';
import type { RewindCommitArgs } from '../localDb/client/tx/types';

vi.mock('../device-link/index.js', () => ({
  remoteBackgroundInvoke: () => { throw new Error('unexpected remote invocation in local rewind'); },
}));

vi.mock('../device-link/index.js', () => ({
  remoteBackgroundInvoke: () => { throw new Error('unexpected remote invocation in local rewind'); },
}));

const commitRewindFilesMock = vi.fn();
const isTurnRunningMock = vi.fn(() => false);
const {
  recomputePrRefsForSessionMock,
  executeCodexFileRewindPlanWithThreadRollbackMock,
  executeCodexFileRestorePlanWithThreadRollbackMock,
  detectCwdMock,
} = vi.hoisted(() => ({
  recomputePrRefsForSessionMock: vi.fn(),
  executeCodexFileRewindPlanWithThreadRollbackMock: vi.fn(),
  executeCodexFileRestorePlanWithThreadRollbackMock: vi.fn(),
  detectCwdMock: vi.fn(),
}));

type FakeSession = {
  agentKind: 'codex' | 'pi' | 'claude-code' | 'acp';
  sdkSessionId: string;
  workDir: string;
  remoteHostId: string | null;
  isTurnRunning: () => boolean;
  commitRewindFiles: typeof commitRewindFilesMock;
  previewRewindFiles: ReturnType<typeof vi.fn>;
  getActiveBranchUserEntryIds?: () => Promise<string[]>;
  getActiveNativeTurns?: () => Promise<ActiveNativeTurn[]>;
  getSessionTree?: () => Promise<SessionTreeSnapshot>;
};

const fakeSession: FakeSession = {
  agentKind: 'codex',
  sdkSessionId: 'codex-thread-live',
  workDir: '/work',
  remoteHostId: null,
  isTurnRunning: isTurnRunningMock,
  commitRewindFiles: commitRewindFilesMock,
  previewRewindFiles: vi.fn(async () => ({ canRewind: true, filesChanged: [] })),
};

let liveSession: FakeSession | undefined;
const closeSessionMock = vi.fn(async (_sessionId: string) => { liveSession = undefined; });

vi.mock('../maker-host/index.js', () => ({
  getMaker: () => ({
    getSession: () => liveSession,
    getSessionMeta: async () => ({ sdkSessionId: fakeSession.sdkSessionId }),
    closeSession: closeSessionMock,
  }),
}));

vi.mock('../git-context/prRefsStore.js', () => ({
  recomputePrRefsForSession: recomputePrRefsForSessionMock,
}));

vi.mock('../git-snapshot/codexFileRewindExecutor', () => ({
  executeCodexFileRewindPlanWithThreadRollback: executeCodexFileRewindPlanWithThreadRollbackMock,
}));

vi.mock('../git-snapshot/codexFileRestoreExecutor', () => ({
  executeCodexFileRestorePlanWithThreadRollback: executeCodexFileRestorePlanWithThreadRollbackMock,
}));

vi.mock('../worktree/WorktreeManager.js', () => ({
  detectCwd: detectCwdMock,
}));

vi.mock('../messagePersistBroadcaster.desktop.js', () => ({
  setLastAssistantTranscriptUuid: vi.fn(),
}));

const txMock = vi.fn(async (_name?: string, _args?: unknown): Promise<string[]> => []);

let sqlite: Database.Database;
let client: DbClient;

function insertSession(over: { clearedAt?: number | null; agentKind?: string; agentDeviceId?: string | null } = {}): void {
  client.drizzle
    .insert(sessions)
    .values({
      id: 'sess-1',
      title: 'demo',
      status: 'active',
      workingDir: '/work',
      model: 'gpt-5.4',
      agentKind: over.agentKind ?? 'codex',
      agentDeviceId: over.agentDeviceId ?? null,
      sdkSessionId: 'codex-thread-live',
      createdAt: 1,
      updatedAt: 1,
      clearedAt: over.clearedAt ?? null,
    })
    .run();
}

function insertMessage(row: {
  id: string;
  role: 'user' | 'assistant' | 'context_rebuild' | 'agent_switch';
  createdAt: number;
  rewindAt?: number | null;
  content?: string;
  agentMeta?: string | null;
}): void {
  client.drizzle
    .insert(messages)
    .values({
      id: row.id,
      clientId: row.id,
      sessionId: 'sess-1',
      role: row.role,
      content: row.content ?? '"hi"',
      agentMeta: row.agentMeta ?? null,
      createdAt: row.createdAt,
      rewindAt: row.rewindAt ?? null,
    })
    .run();
}

const oldAnchorMeta = JSON.stringify({
  turnCompleted: true,
  nativeForkAnchor: {
    agentKind: 'codex',
    kind: 'turn',
    sdkSessionId: 'codex-thread-old',
    id: 'turn-old',
  },
});

beforeEach(() => {
  fakeSession.agentKind = 'codex';
  delete fakeSession.getActiveBranchUserEntryIds;
  delete fakeSession.getActiveNativeTurns;
  delete fakeSession.getSessionTree;
  liveSession = fakeSession;
  sqlite = new Database(':memory:');
  for (const table of [sessions, messages]) {
    const { name, columns } = getTableConfig(table);
    sqlite.exec(
      `CREATE TABLE "${name}" (${columns.map((column) => `"${column.name}" ${column.getSQLType()}`).join(', ')})`,
    );
  }
  const db = drizzle(sqlite);
  client = {
    drizzle: db,
    tx: txMock,
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
      sqlite.prepare(sql).get(...params) as T | undefined,
  } as unknown as DbClient;
  setCurrentDbClient(client, 'test-user');
  txMock.mockClear();
  txMock.mockResolvedValue([]);
  commitRewindFilesMock.mockReset();
  commitRewindFilesMock.mockResolvedValue({ sdkSessionId: 'fresh-thread' });
  closeSessionMock.mockClear();
  executeCodexFileRewindPlanWithThreadRollbackMock.mockReset();
  executeCodexFileRewindPlanWithThreadRollbackMock.mockImplementation(
    async (
      _plan: unknown,
      _sessionId: string,
      hooks: { commitThreadRollback: (execution: unknown) => Promise<unknown> },
    ) => ({
      fileRewind: null,
      threadRollback: await hooks.commitThreadRollback(null),
    }),
  );
  executeCodexFileRestorePlanWithThreadRollbackMock.mockReset();
  executeCodexFileRestorePlanWithThreadRollbackMock.mockImplementation(
    async (
      _plan: unknown,
      _sessionId: string,
      hooks: { commitThreadRollback: (execution: unknown) => Promise<unknown> },
    ) => ({
      fileRestore: null,
      threadRollback: await hooks.commitThreadRollback(null),
    }),
  );
  isTurnRunningMock.mockReturnValue(false);
  recomputePrRefsForSessionMock.mockResolvedValue(undefined);
  detectCwdMock.mockResolvedValue({
    gitInstalled: false,
    isGitRepo: false,
    isInsideWorktree: false,
  });
});

afterEach(() => {
  clearCurrentDbClient(client);
  sqlite.close();
});

describe('Codex rewind native boundary SQL (#4994)', () => {
  it('does not borrow a native turn from history before /clear', async () => {
    insertSession({ clearedAt: 2500 });
    insertMessage({ id: 'old-user', role: 'user', createdAt: 1000 });
    insertMessage({
      id: 'old-asst',
      role: 'assistant',
      createdAt: 2000,
      agentMeta: oldAnchorMeta,
    });
    insertMessage({ id: 'target', role: 'user', createdAt: 3000 });

    await commitRewindAtMessage('sess-1', 'target');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      rewindsToNativeThreadStart: true,
    });
  });

  it('keeps a hidden context_rebuild marker as the native-thread cutoff for later turns', async () => {
    insertSession();
    insertMessage({ id: 'old-user', role: 'user', createdAt: 1000 });
    insertMessage({
      id: 'old-asst',
      role: 'assistant',
      createdAt: 2000,
      agentMeta: oldAnchorMeta,
    });
    insertMessage({
      id: 'rebuild',
      role: 'context_rebuild',
      createdAt: 2500,
      rewindAt: 2501,
      content: JSON.stringify({ reason: 'context-overflow' }),
    });
    insertMessage({
      id: 'context-rebuild-card:rebuild',
      role: 'assistant',
      createdAt: 2502,
      content: '',
      agentMeta: JSON.stringify({
        contextRebuild: { reason: 'context-overflow', handoff: 'summary' },
      }),
    });
    insertMessage({ id: 'first-after-rebuild', role: 'user', createdAt: 2700 });
    insertMessage({ id: 'target', role: 'user', createdAt: 3000 });

    await commitRewindAtMessage('sess-1', 'target');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
    });
  });

  it('refuses a target at or before /clear instead of treating it as the native thread start', async () => {
    insertSession({ clearedAt: 2500 });
    insertMessage({ id: 'old-user', role: 'user', createdAt: 1000 });
    insertMessage({
      id: 'old-asst',
      role: 'assistant',
      createdAt: 2000,
      agentMeta: oldAnchorMeta,
    });
    insertMessage({ id: 'post-clear', role: 'user', createdAt: 3000 });

    await expect(commitRewindAtMessage('sess-1', 'old-user')).rejects.toMatchObject({
      code: 'REWIND_UNSUPPORTED_HISTORY',
    });
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
  });

  it.each([false, true])('counts an Orca report batch as one native turn when rewinding an earlier user message (head deleted=%s)', async headDeleted => {
    insertSession();
    insertMessage({ id: 'target', role: 'user', createdAt: 1000 });
    insertMessage({ id: 'target-result', role: 'assistant', createdAt: 2000, agentMeta: oldAnchorMeta });
    const marker = { queuedBatchHeadClientId: 'report-a', delivery: 'turn' };
    insertMessage({ id: 'report-a', role: 'user', createdAt: 3000,
      content: JSON.stringify({ orcaSource: 'worker', content: 'first report' }), agentMeta: JSON.stringify({ ...marker, origin: { kind: 'orca', senderSessionId: 'worker-A', senderLabel: 'A' } }),
      ...(headDeleted ? { rewindAt: 3500 } : {}) });
    insertMessage({ id: 'report-b', role: 'user', createdAt: 3100,
      content: JSON.stringify({ orcaSource: 'worker', content: 'second report' }), agentMeta: JSON.stringify({ ...marker, origin: { kind: 'orca', senderSessionId: 'worker-B', senderLabel: 'B' } }) });
    insertMessage({ id: 'report-result', role: 'assistant', createdAt: 4000 });
    for (const id of headDeleted ? ['report-b'] : ['report-a', 'report-b']) {
      await expect(commitRewindAtMessage('sess-1', id)).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });
    }
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    await commitRewindAtMessage('sess-1', 'target');
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', expect.objectContaining({ tailTurnsToDrop: 2 }));
    expect(txMock).toHaveBeenCalledWith('rewind.commit', expect.objectContaining({ targetClientId: 'target' }));
  });

  it.each(['claude-code', 'codex', 'pi'] as const)(
    '%s: preview and commit either batch row at the shared native boundary', async agent => {
      fakeSession.agentKind = agent;
      insertSession();
      insertMessage({ id: 'prior', role: 'user', createdAt: 1000 });
      insertMessage({ id: 'prior-asst', role: 'assistant', createdAt: 2000,
        agentMeta: JSON.stringify({
          uuid: 'prior-uuid', sdkSessionId: fakeSession.sdkSessionId,
          turnCompleted: true, nativeForkAnchor: { agentKind: 'codex', kind: 'turn',
            sdkSessionId: fakeSession.sdkSessionId, id: 'prior-turn' },
        }) });
      const marker = { queuedBatchHeadClientId: 'head', delivery: 'turn', origin: { kind: 'session', senderSessionId: 'sender' } };
      insertMessage({ id: 'head', role: 'user', createdAt: 3000, content: '"first message"',
        agentMeta: JSON.stringify({ ...marker, uuid: 'head-uuid', sdkSessionId: fakeSession.sdkSessionId }) });
      insertMessage({ id: 'follower', role: 'user', createdAt: 3200, content: '"second message"',
        agentMeta: JSON.stringify(marker) });
      insertMessage({ id: 'result', role: 'assistant', createdAt: 4000 });
      await expect(commitRewindAtMessage('sess-1', 'follower', { requireLatestUser: true }))
        .rejects.toMatchObject({ code: 'REWIND_TARGET_NOT_LATEST' });
      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      for (const target of ['head', 'follower']) {
        const preview = await previewRewindAtMessage('sess-1', target);
        expect(preview.queuedBatchMessages).toEqual([
          { clientId: 'head', content: 'first message' },
          { clientId: 'follower', content: 'second message' },
        ]);
        await expect(commitRewindAtMessage('sess-1', target)).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });
        commitRewindFilesMock.mockClear();
        txMock.mockClear();
        await commitRewindAtMessage('sess-1', target, { confirmedBatchClientIds: ['head', 'follower'], allowFileRestore: true });
        if (agent === 'claude-code') expect(commitRewindFilesMock).toHaveBeenCalledWith('head-uuid', 'prior-uuid');
        else expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', expect.objectContaining({ tailTurnsToDrop: 1 }));
        expect(txMock.mock.calls.find(call => call[0] === 'rewind.commit')?.[1]).toMatchObject({
          targetClientId: 'head', targetMessageId: 'head', targetCreatedAt: 3000,
        });
      }
    },
  );

  it('treats the first user turn after a pre-turn engine switch and route notice card as native thread start', async () => {
    insertSession();
    insertMessage({
      id: 'switch-before-first-turn',
      role: 'agent_switch',
      createdAt: 1000,
      content: JSON.stringify({
        fromAgentKind: 'acp',
        toAgentKind: 'codex',
        fromModel: 'gemini-4-neon',
        toModel: 'auto',
        fromSdkSessionId: null,
      }),
    });
    insertMessage({
      id: 'model-group-turn:sess-1:n1',
      role: 'assistant',
      createdAt: 1003,
      content: '',
      agentMeta: JSON.stringify({
        pluginModelRoute: {
          pluginName: '专家',
          outcome: 'routed',
          modelName: 'Auto · Cindy AI · 心动',
          reason: '本轮包含图片，自动切换到支持视觉的来源',
          source: 'model-group',
        },
      }),
    });
    insertMessage({ id: 'first-user', role: 'user', createdAt: 6000 });

    await commitRewindAtMessage('sess-1', 'first-user', {
      requireLatestUser: true,
      allowFileRestore: false,
    });

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      rewindsToNativeThreadStart: true,
    });
  });

  it('skips synthetic assistant cards when resolving the preceding Codex turn anchor', async () => {
    insertSession();
    insertMessage({ id: 'turn-1-user', role: 'user', createdAt: 1000 });
    insertMessage({
      id: 'turn-1-asst',
      role: 'assistant',
      createdAt: 2000,
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          kind: 'turn',
          sdkSessionId: 'codex-thread-live',
          id: 'turn-1',
        },
      }),
    });
    insertMessage({
      id: 'model-group-turn:sess-1:n2',
      role: 'assistant',
      createdAt: 2500,
      content: '',
      agentMeta: JSON.stringify({
        pluginModelRoute: {
          pluginName: '专家',
          outcome: 'routed',
          modelName: 'Auto · Cindy AI · 心动',
          source: 'model-group',
        },
      }),
    });
    insertMessage({ id: 'turn-2-user', role: 'user', createdAt: 3000 });

    await commitRewindAtMessage('sess-1', 'turn-2-user', {
      requireLatestUser: true,
      allowFileRestore: false,
    });

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      lastTurnId: 'turn-1',
    });
  });
});

describe('editing the latest message sent before the task changed engines', () => {
  it.each([
    ['codex', null], ['pi', null], ['codex', 'share:original'], ['pi', 'device-2'],
    ['cc', 'share:original'], ['acp', 'device-2'],
  ] as const)('%s on %s can rewind again before resending', async (agentKind, agentDeviceId) => {
    fakeSession.agentKind = agentKind === 'cc' ? 'claude-code' : agentKind;
    insertSession({ agentKind, agentDeviceId });
    insertMessage({ id: 'earlier', role: 'user', createdAt: 1000, content: '"earlier question"' });
    insertMessage({ id: 'target', role: 'user', createdAt: 2000 });
    insertMessage({ id: 'switch', role: 'agent_switch', createdAt: 3000 });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);
    const load = async () => await client.drizzle.select().from(sessions).get();
    const resume = vi.fn(async () => fakeSession);
    const prepare = createSessionActionRuntime({
      getLive: () => liveSession,
      load,
      ownerGeneration: () => 1,
      hasPendingMessageRewind,
      resume,
      close: async () => {},
      holdsPendingRewind: () => false,
    });

    await expect(prepare('sess-1', 'rewind')).resolves.toBe(fakeSession);
    await commitRewindAtMessage('sess-1', 'target', { requireLatestUser: true });
    await prepare.release('sess-1', { rewindCommitted: true });
    expect(await load()).toMatchObject({ agentKind, agentDeviceId, sdkSessionId: null });

    await expect(prepare('sess-1', 'rewind')).resolves.toBeNull();
    await expect(previewRewindAtMessage('sess-1', 'earlier')).resolves.toMatchObject({
      canRewind: true, conversationOnly: true,
    });
    await commitRewindAtMessage('sess-1', 'earlier', { requireLatestUser: true });
    expect(await load()).toMatchObject({ agentKind, agentDeviceId, sdkSessionId: null });
    const remaining = sqlite.prepare("SELECT client_id FROM messages WHERE rewind_at IS NULL").all();
    expect(remaining).toEqual([]);
    expect(resume).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledTimes(1);
  });

  it.each([
    { agent: 'claude-code', dbAgentKind: 'cc', boundary: 'agent_switch' },
    { agent: 'pi', dbAgentKind: 'pi', boundary: 'agent_switch' },
    { agent: 'codex', dbAgentKind: 'codex', boundary: 'context_rebuild' },
  ] as const)('$agent: resends on the current engine from rebuilt context after $boundary', async ({ agent, dbAgentKind, boundary }) => {
    fakeSession.agentKind = agent;
    insertSession({ agentKind: dbAgentKind });
    insertMessage({ id: 'earlier-user', role: 'user', createdAt: 1000,
      content: JSON.stringify({ text: '先列出本周待办', images: [], files: [] }) });
    insertMessage({ id: 'earlier-asst', role: 'assistant', createdAt: 2000, content: JSON.stringify('本周待办有三项') });
    insertMessage({ id: 'target', role: 'user', createdAt: 3000,
      content: JSON.stringify({ text: '看看最新回复', images: [], files: [] }) });
    insertMessage(boundary === 'agent_switch'
      ? { id: 'switch', role: 'agent_switch', createdAt: 4000, content: JSON.stringify({
          fromAgentKind: 'acp', toAgentKind: dbAgentKind, fromModel: 'gemini-4-neon', toModel: 'next-model',
          handoff: 'switch handoff', consumed: true,
        }) }
      : { id: 'rebuild', role: 'context_rebuild', createdAt: 4000, rewindAt: 4000,
          content: JSON.stringify({ reason: 'context-overflow', handoff: 'overflow handoff', consumed: true }) });
    insertMessage({ id: 'recovery-trigger', role: 'user', createdAt: 4100,
      content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.' });
    insertMessage({ id: 'recovery-asst', role: 'assistant', createdAt: 4200, content: JSON.stringify('已继续处理') });

    await expect(previewRewindAtMessage('sess-1', 'target')).resolves.toMatchObject({
      canRewind: true, conversationOnly: true,
    });
    await commitRewindAtMessage('sess-1', 'target', { requireLatestUser: true });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const args = txMock.mock.calls.find(call => call[0] === 'rewind.commit')?.[1] as RewindCommitArgs | undefined;
    expect(args).toMatchObject({ targetClientId: 'target', targetCreatedAt: 3000, requireLatestUser: true });
    const marker = JSON.parse(args?.nativeContextReset?.markerContent ?? '{}') as {
      reason?: string; consumed?: boolean; handoff?: string; sourceAgentKind?: string;
    };
    expect(marker).toMatchObject({ reason: 'message-rewind', consumed: false, sourceAgentKind: dbAgentKind });
    expect(marker.handoff).toContain('先列出本周待办');
    expect(marker.handoff).toContain('本周待办有三项');
    expect(marker.handoff).not.toContain('看看最新回复');
    expect(marker.handoff).not.toContain('已继续处理');
  });
});

describe('Codex and Pi first user turn after native boundary preserves prior history on rewind', () => {
  it.each([
    { agent: 'codex', boundary: 'agent_switch', mode: 'edit-last' },
    { agent: 'codex', boundary: 'agent_switch', mode: 'rewind' },
    { agent: 'codex', boundary: 'context_rebuild', mode: 'edit-last' },
    { agent: 'codex', boundary: 'context_rebuild', mode: 'rewind' },
    { agent: 'pi', boundary: 'agent_switch', mode: 'edit-last' },
    { agent: 'pi', boundary: 'agent_switch', mode: 'rewind' },
    { agent: 'pi', boundary: 'context_rebuild', mode: 'edit-last' },
    { agent: 'pi', boundary: 'context_rebuild', mode: 'rewind' },
  ] as const)(
    '$agent: rebuilds native context and produces pending handoff when $mode targets the first message after $boundary',
    async ({ agent, boundary, mode }) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({
        id: 'prior-user',
        role: 'user',
        createdAt: 1000,
        content: JSON.stringify({ text: '项目背景：重构支付对账任务', images: [], files: [] }),
      });
      insertMessage({
        id: 'prior-asst',
        role: 'assistant',
        createdAt: 2000,
        content: JSON.stringify('已了解，对账口径按结算日归集'),
      });
      insertMessage(
        boundary === 'agent_switch'
          ? {
              id: 'boundary-1',
              role: 'agent_switch',
              createdAt: 3000,
              content: JSON.stringify({
                fromAgentKind: 'cc',
                toAgentKind: agent,
                fromModel: 'claude-sonnet-4-6',
                toModel: 'gpt-5.4',
                fromSdkSessionId: 'claude-old',
                handoff: 'old consumed handoff',
                consumed: true,
              }),
            }
          : {
              id: 'boundary-1',
              role: 'context_rebuild',
              createdAt: 3000,
              rewindAt: 3000,
              content: JSON.stringify({
                reason: 'model-window-switch',
                handoff: 'old consumed handoff',
                consumed: true,
              }),
            },
      );
      insertMessage({
        id: 'first-after-boundary',
        role: 'user',
        createdAt: 4000,
        content: JSON.stringify({ text: '继续查差异明细', images: [], files: [] }),
      });
      insertMessage({
        id: 'first-after-boundary-asst',
        role: 'assistant',
        createdAt: 5000,
        content: JSON.stringify('正在排查差异'),
      });

      await commitRewindAtMessage(
        'sess-1',
        'first-after-boundary',
        mode === 'edit-last' ? { requireLatestUser: true, allowFileRestore: false } : { allowFileRestore: false },
      );

      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
      const sessionRow = await client.drizzle.select().from(sessions).get();
      expect(sessionRow?.sdkSessionId).toBeNull();
      const pending = await findPendingAgentHandoff('sess-1');
      expect(pending).toBeTruthy();
      expect(pending).toContain('重构支付对账任务');
      expect(pending).toContain('对账口径按结算日归集');
      expect(pending).not.toContain('继续查差异明细');
      expect(pending).not.toContain('正在排查差异');
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$agent: keeps native rollback when editing the second user message after a switch',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({
        id: 'prior-user',
        role: 'user',
        createdAt: 1000,
        content: JSON.stringify({ text: '旧对话背景', images: [], files: [] }),
      });
      insertMessage({
        id: 'prior-asst',
        role: 'assistant',
        createdAt: 2000,
        content: JSON.stringify('旧对话回复'),
      });
      insertMessage({
        id: 'switch-1',
        role: 'agent_switch',
        createdAt: 3000,
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: agent,
          fromSdkSessionId: 'claude-old',
          handoff: 'consumed handoff',
          consumed: true,
        }),
      });
      insertMessage({
        id: 'first-after',
        role: 'user',
        createdAt: 4000,
        content: JSON.stringify({ text: '切换后第一条', images: [], files: [] }),
      });
      insertMessage({
        id: 'first-after-asst',
        role: 'assistant',
        createdAt: 5000,
        content: JSON.stringify('第一条回复'),
        agentMeta: JSON.stringify({
          turnCompleted: true,
          nativeForkAnchor: {
            agentKind: 'codex',
            kind: 'turn',
            sdkSessionId: 'codex-thread-live',
            id: 'turn-first-after',
          },
        }),
      });
      insertMessage({
        id: 'second-after',
        role: 'user',
        createdAt: 6000,
        content: JSON.stringify({ text: '切换后第二条', images: [], files: [] }),
      });
      insertMessage({
        id: 'second-after-asst',
        role: 'assistant',
        createdAt: 7000,
        content: JSON.stringify('第二条回复'),
      });

      await commitRewindAtMessage('sess-1', 'second-after', {
        requireLatestUser: true,
        allowFileRestore: false,
      });

      expect(closeSessionMock).not.toHaveBeenCalled();
      if (agent === 'codex') {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
          tailTurnsToDrop: 1,
          lastTurnId: 'turn-first-after',
        });
      } else {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      }
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$agent: keeps native rollback when editing the first message of a session without boundaries',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'first-user', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '首条消息' }) });
      insertMessage({ id: 'first-asst', role: 'assistant', createdAt: 2000, content: JSON.stringify('首条回复') });

      await commitRewindAtMessage('sess-1', 'first-user', {
        requireLatestUser: true,
        allowFileRestore: false,
      });

      expect(closeSessionMock).not.toHaveBeenCalled();
      if (agent === 'codex') {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
          tailTurnsToDrop: 1,
          rewindsToNativeThreadStart: true,
        });
      } else {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      }
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$agent: ignores a rewound agent_switch boundary and keeps native rollback',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '第一轮' }) });
      insertMessage({
        id: 'a1',
        role: 'assistant',
        createdAt: 2000,
        content: JSON.stringify('第一轮回复'),
        agentMeta: JSON.stringify({
          turnCompleted: true,
          nativeForkAnchor: {
            agentKind: 'codex',
            kind: 'turn',
            sdkSessionId: 'codex-thread-live',
            id: 'turn-1',
          },
        }),
      });
      insertMessage({
        id: 'rewound-switch',
        role: 'agent_switch',
        createdAt: 2500,
        rewindAt: 2600,
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: agent,
          fromSdkSessionId: 'claude-old',
          handoff: 'stale',
          consumed: true,
        }),
      });
      insertMessage({ id: 'u2', role: 'user', createdAt: 3000, content: JSON.stringify({ text: '第二轮' }) });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 4000, content: JSON.stringify('第二轮回复') });

      await commitRewindAtMessage('sess-1', 'u2', {
        requireLatestUser: true,
        allowFileRestore: false,
      });

      expect(closeSessionMock).not.toHaveBeenCalled();
      if (agent === 'codex') {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
          tailTurnsToDrop: 1,
          lastTurnId: 'turn-1',
        });
      } else {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      }
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it('codex: rebuilds across multiple consecutive boundaries and preserves pre-switch history', async () => {
    fakeSession.agentKind = 'codex';
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '初始需求确认' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('初始方案已确认') });
    insertMessage({
      id: 'switch-1',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'pi', fromSdkSessionId: 'cc-1', handoff: 'h1', consumed: false }),
    });
    insertMessage({
      id: 'switch-2',
      role: 'agent_switch',
      createdAt: 3500,
      content: JSON.stringify({ fromAgentKind: 'pi', toAgentKind: 'codex', fromSdkSessionId: null, handoff: 'h2', consumed: true }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '切换后首次提问' }) });
    insertMessage({ id: 'a2', role: 'assistant', createdAt: 5000, content: JSON.stringify('切换后首次回答') });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('初始需求确认');
    expect(pending).toContain('初始方案已确认');
    expect(pending).not.toContain('切换后首次提问');
  });

  it('codex: rebuilds when an unconsumed switch handoff still exists before the edited first message', async () => {
    fakeSession.agentKind = 'codex';
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切换前上下文' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切换前结论') });
    insertMessage({
      id: 'switch-unconsumed',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'codex', fromSdkSessionId: 'cc-1', handoff: 'pending handoff', consumed: false }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '失败的首条消息' }) });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    expect(await hasPendingMessageRewind('sess-1', null)).toBe(true);
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('切换前上下文');
    expect(pending).toContain('切换前结论');
    expect(pending).not.toContain('失败的首条消息');
  });

  it('pi: rebuilds when only a synthetic user row lies between the boundary and the first visible user message', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getActiveBranchUserEntryIds = vi.fn(async () => ['pi-entry-u2']);
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '早期需求说明' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('早期回复') });
    insertMessage({
      id: 'rebuild-1',
      role: 'context_rebuild',
      createdAt: 3000,
      rewindAt: 3000,
      content: JSON.stringify({ reason: 'context-overflow', handoff: 'overflow summary', consumed: true }),
    });
    insertMessage({
      id: 'synthetic-recovery',
      role: 'user',
      createdAt: 3200,
      content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.',
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '重建后第一条可见消息' }) });
    insertMessage({ id: 'a2', role: 'assistant', createdAt: 5000, content: JSON.stringify('重建后回复') });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('早期需求说明');
    expect(pending).toContain('早期回复');
    expect(pending).not.toContain('重建后第一条可见消息');
  });

  it('codex: does not rebuild when /clear erased all history before the switch', async () => {
    fakeSession.agentKind = 'codex';
    insertSession({ agentKind: 'codex', clearedAt: 2500 });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u-old', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '清空前旧消息' }) });
    insertMessage({ id: 'a-old', role: 'assistant', createdAt: 2000, content: JSON.stringify('清空前回复') });
    insertMessage({
      id: 'switch-after-clear',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'codex', fromSdkSessionId: null, handoff: '', consumed: true }),
    });
    insertMessage({ id: 'u-new', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '清空后首条消息' }) });

    await commitRewindAtMessage('sess-1', 'u-new', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      rewindsToNativeThreadStart: true,
    });
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('codex: rewinding to a message before an agent_switch still rebuilds context', async () => {
    fakeSession.agentKind = 'codex';
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u0', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '最早期问题' }) });
    insertMessage({ id: 'a0', role: 'assistant', createdAt: 1500, content: JSON.stringify('最早期回答') });
    insertMessage({ id: 'u1', role: 'user', createdAt: 2000, content: JSON.stringify({ text: '切换前被回退的消息' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2500, content: JSON.stringify('切换前被回退的回复') });
    insertMessage({
      id: 'switch-1',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'codex', fromSdkSessionId: 'cc-1', handoff: 'h1', consumed: true }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '切换后消息' }) });

    await commitRewindAtMessage('sess-1', 'u1', { allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('最早期问题');
    expect(pending).toContain('最早期回答');
    expect(pending).not.toContain('切换前被回退的消息');
  });

  it.each(['pi', 'codex'] as const)(
    '$0: keeps native rollback when editing the first message after an intact native history relocation',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({
        id: 'u1',
        role: 'user',
        createdAt: 1000,
        content: JSON.stringify({ text: '迁移前含原图的消息', images: [{ path: '/tmp/a.png' }], files: [] }),
      });
      insertMessage({
        id: 'a1',
        role: 'assistant',
        createdAt: 2000,
        content: JSON.stringify('迁移前已查看原图'),
        agentMeta: JSON.stringify({
          turnCompleted: true,
          nativeForkAnchor: {
            agentKind: 'codex',
            kind: 'turn',
            sdkSessionId: 'codex-thread-live',
            id: 'turn-before-move',
          },
        }),
      });
      insertMessage({
        id: 'relocate-restored',
        role: 'agent_switch',
        createdAt: 3000,
        content: JSON.stringify({
          fromAgentKind: agent,
          toAgentKind: agent,
          fromSdkSessionId: 'codex-thread-live',
          toSdkSessionId: 'codex-thread-live',
          resumed: true,
          nativeHistory: 'restored',
          handoff: '[Session location changed] Your native conversation history was restored on another computer.',
          consumed: true,
        }),
      });
      insertMessage({
        id: 'u2',
        role: 'user',
        createdAt: 4000,
        content: JSON.stringify({ text: '迁移后首条消息', images: [], files: [] }),
      });
      insertMessage({
        id: 'a2',
        role: 'assistant',
        createdAt: 5000,
        content: JSON.stringify('迁移后首条回复'),
      });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).toHaveBeenCalledWith(
        '',
        '',
        expect.objectContaining({ tailTurnsToDrop: 1 }),
      );
      const sessionRow = await client.drizzle.select().from(sessions).get();
      expect(sessionRow?.sdkSessionId).not.toBeNull();
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['pi', 'codex'] as const)(
    '$0: rebuilds native context when editing the first message after a fallback device relocation',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '迁移失败前的对话' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('迁移失败前的回复') });
      insertMessage({
        id: 'relocate-fallback',
        role: 'agent_switch',
        createdAt: 3000,
        content: JSON.stringify({
          fromAgentKind: agent,
          toAgentKind: agent,
          fromSdkSessionId: 'old-native',
          resumed: false,
          nativeHistory: 'fallback',
          handoff: 'fallback replay summary',
          consumed: true,
        }),
      });
      insertMessage({ id: 'u2', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '回退迁移后首条消息' }) });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 5000, content: JSON.stringify('回退迁移后首条回复') });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
      const pending = await findPendingAgentHandoff('sess-1');
      expect(pending).toContain('迁移失败前的对话');
      expect(pending).toContain('迁移失败前的回复');
      expect(pending).not.toContain('回退迁移后首条消息');
    },
  );

  it('pi: still rebuilds when an engine switch precedes an intact relocation with no user turn in between', async () => {
    fakeSession.agentKind = 'pi';
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切引擎前的历史背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切引擎前的历史回答') });
    insertMessage({
      id: 'switch-engine',
      role: 'agent_switch',
      createdAt: 2500,
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'pi',
        fromSdkSessionId: 'claude-1',
        resumed: false,
        handoff: 'switch summary',
        consumed: false,
      }),
    });
    insertMessage({
      id: 'relocate-restored',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({
        fromAgentKind: 'pi',
        toAgentKind: 'pi',
        fromSdkSessionId: 'pi-1',
        toSdkSessionId: 'pi-1',
        resumed: true,
        nativeHistory: 'restored',
        handoff: '[Session location changed]\n\nswitch summary',
        consumed: true,
      }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 4000, content: JSON.stringify({ text: '切换并迁移后首条消息' }) });
    insertMessage({ id: 'a2', role: 'assistant', createdAt: 5000, content: JSON.stringify('切换并迁移后回复') });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('切引擎前的历史背景');
    expect(pending).toContain('切引擎前的历史回答');
    expect(pending).not.toContain('切换并迁移后首条消息');
  });

  it('pi: keeps native rollback when an earlier switch already has a visible user turn before an intact relocation', async () => {
    fakeSession.agentKind = 'pi';
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '旧引擎问题' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('旧引擎回复') });
    insertMessage({
      id: 'switch-engine',
      role: 'agent_switch',
      createdAt: 2500,
      content: JSON.stringify({ fromAgentKind: 'cc', toAgentKind: 'pi', fromSdkSessionId: 'cc-1', resumed: false, handoff: 'h1', consumed: true }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 3000, content: JSON.stringify({ text: '新引擎首条消息' }) });
    insertMessage({ id: 'a2', role: 'assistant', createdAt: 3500, content: JSON.stringify('新引擎首条回复') });
    insertMessage({
      id: 'relocate-restored',
      role: 'agent_switch',
      createdAt: 4000,
      content: JSON.stringify({
        fromAgentKind: 'pi',
        toAgentKind: 'pi',
        fromSdkSessionId: 'pi-1',
        toSdkSessionId: 'pi-1',
        resumed: true,
        nativeHistory: 'restored',
        handoff: '[Session location changed]',
        consumed: true,
      }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '迁移后首条消息' }) });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('迁移后首条回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it.each(['codex', 'pi'] as const)(
    '$0: keeps native rollback when editing the next message after a successful overflow source replay',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '更早的历史背景' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('更早的历史回答') });
      insertMessage({
        id: 'u2',
        role: 'user',
        createdAt: 3000,
        content: JSON.stringify({ text: '触发溢出的含原图消息', images: [{ path: '/tmp/overflow.png' }], files: [] }),
      });
      insertMessage({
        id: 'rebuild-overflow',
        role: 'context_rebuild',
        createdAt: 3500,
        rewindAt: 3500,
        content: JSON.stringify({
          reason: 'context-overflow',
          sourceUserClientId: 'u2',
          handoff: 'overflow summary',
          consumed: true,
        }),
      });
      insertMessage({
        id: 'context-rebuild-card:rebuild-overflow',
        role: 'assistant',
        createdAt: 3501,
        content: '',
        agentMeta: JSON.stringify({ contextRebuild: { reason: 'context-overflow', handoff: 'overflow summary' } }),
      });
      insertMessage({
        id: 'a2-replayed',
        role: 'assistant',
        createdAt: 4000,
        content: JSON.stringify('重放成功后的首轮回答'),
        agentMeta: agent === 'codex'
          ? JSON.stringify({
              turnCompleted: true,
              nativeForkAnchor: {
                agentKind: 'codex',
                kind: 'turn',
                sdkSessionId: 'codex-thread-live',
                id: 'turn-after-overflow',
              },
            })
          : null,
      });
      insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '溢出恢复后的下一条消息' }) });
      insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('下一条回复') });

      await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      if (agent === 'codex') {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
          tailTurnsToDrop: 1,
          lastTurnId: 'turn-after-overflow',
        });
      } else {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      }
      const sessionRow = await client.drizzle.select().from(sessions).get();
      expect(sessionRow?.sdkSessionId).not.toBeNull();
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$0: still rebuilds when overflow source replay did not produce a completed native turn before target',
    async (agent) => {
      fakeSession.agentKind = agent;
      if (agent === 'pi') {
        fakeSession.getActiveBranchUserEntryIds = vi.fn(async () => ['entry-u3']);
      } else {
        fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
          { id: 'turn-u3', startedAt: 6 },
        ]);
      }
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
      insertMessage({ id: 'u2', role: 'user', createdAt: 3000, content: JSON.stringify({ text: '触发溢出的消息' }) });
      insertMessage({
        id: 'rebuild-overflow',
        role: 'context_rebuild',
        createdAt: 3500,
        rewindAt: 3500,
        content: JSON.stringify({
          reason: 'context-overflow',
          sourceUserClientId: 'u2',
          handoff: 'overflow summary',
          consumed: true,
        }),
      });
      insertMessage({
        id: 'context-rebuild-card:rebuild-overflow',
        role: 'assistant',
        createdAt: 3501,
        content: '',
        agentMeta: JSON.stringify({ contextRebuild: { reason: 'context-overflow', handoff: 'overflow summary' } }),
      });
      insertMessage({
        id: 'failed-attempt',
        role: 'assistant',
        createdAt: 3600,
        content: JSON.stringify('失败采样'),
        agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
      });
      insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '重放失败后的下一条消息' }) });
      insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('下一条回复') });

      await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
      const pending = await findPendingAgentHandoff('sess-1');
      expect(pending).toContain('溢出前背景');
      expect(pending).toContain('触发溢出的消息');
      expect(pending).not.toContain('重放失败后的下一条消息');
    },
  );

  it('codex: ignores subagent or stale-thread assistant rows when checking overflow source replay output', async () => {
    fakeSession.agentKind = 'codex';
    fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
      { id: 'turn-u3', startedAt: 6 },
    ]);
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前主线历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前主线回复') });
    insertMessage({ id: 'u2', role: 'user', createdAt: 3000, content: JSON.stringify({ text: '触发溢出的问题' }) });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'subagent-asst',
      role: 'assistant',
      createdAt: 3600,
      content: JSON.stringify('子代理延迟输出'),
      agentMeta: JSON.stringify({ parentToolUseId: 'toolu_subagent_1' }),
    });
    insertMessage({
      id: 'stale-asst',
      role: 'assistant',
      createdAt: 3700,
      content: JSON.stringify('旧线程锚点输出'),
      agentMeta: oldAnchorMeta,
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '主线首条可见消息' }) });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('溢出前主线历史');
    expect(pending).toContain('触发溢出的问题');
    expect(pending).not.toContain('主线首条可见消息');
  });

  it.each([
    { agent: 'codex', kind: 'auto-resume' },
    { agent: 'pi', kind: 'auto-resume' },
    { agent: 'codex', kind: 'ui-trigger' },
    { agent: 'pi', kind: 'ui-trigger' },
  ] as const)(
    '$agent: keeps native rollback when a completed $kind hidden turn precedes target after agent_switch',
    async ({ agent, kind }) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切换前历史背景' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切换前历史回答') });
      insertMessage({
        id: 'switch-1',
        role: 'agent_switch',
        createdAt: 3000,
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: agent,
          fromSdkSessionId: 'cc-old',
          handoff: 'switch handoff',
          consumed: true,
        }),
      });
      insertMessage(
        kind === 'auto-resume'
          ? {
              id: 'hidden-retry',
              role: 'user',
              createdAt: 3500,
              content: JSON.stringify({ text: '自动重试图片问题', images: [{ path: '/tmp/retry.png' }], files: [] }),
              agentMeta: JSON.stringify({ autoResume: true }),
            }
          : {
              id: 'hidden-trigger',
              role: 'user',
              createdAt: 3500,
              content: '[UI_ACTION_TRIGGER] The previous turn errored partway through.',
            },
      );
      insertMessage({
        id: 'hidden-asst',
        role: 'assistant',
        createdAt: 4000,
        content: JSON.stringify('隐藏轮次已完成回复'),
        agentMeta: agent === 'codex'
          ? JSON.stringify({
              turnCompleted: true,
              nativeForkAnchor: {
                agentKind: 'codex',
                kind: 'turn',
                sdkSessionId: 'codex-thread-live',
                id: 'turn-hidden-1',
              },
            })
          : null,
      });
      insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '下一条可见消息' }) });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('下一条可见回复') });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      if (agent === 'codex') {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
          tailTurnsToDrop: 1,
          lastTurnId: 'turn-hidden-1',
        });
      } else {
        expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      }
      const sessionRow = await client.drizzle.select().from(sessions).get();
      expect(sessionRow?.sdkSessionId).not.toBeNull();
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$0: still rebuilds when an auto-resume hidden turn after agent_switch has no completed native output',
    async (agent) => {
      fakeSession.agentKind = agent;
      if (agent === 'pi') {
        fakeSession.getActiveBranchUserEntryIds = vi.fn(async () => ['entry-u2']);
      } else {
        fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
          { id: 'turn-u2', startedAt: 6 },
        ]);
      }
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切换前主线上下文' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切换前主线结论') });
      insertMessage({
        id: 'switch-1',
        role: 'agent_switch',
        createdAt: 3000,
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: agent,
          fromSdkSessionId: 'cc-old',
          handoff: 'switch handoff',
          consumed: true,
        }),
      });
      insertMessage({
        id: 'hidden-retry',
        role: 'user',
        createdAt: 3500,
        content: JSON.stringify({ text: '未完成的自动重试' }),
        agentMeta: JSON.stringify({ autoResume: true }),
      });
      insertMessage({
        id: 'failed-retry-asst',
        role: 'assistant',
        createdAt: 3600,
        content: JSON.stringify('失败采样'),
        agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
      });
      insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '切换后首条可见消息' }) });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
      const pending = await findPendingAgentHandoff('sess-1');
      expect(pending).toContain('切换前主线上下文');
      expect(pending).toContain('切换前主线结论');
      expect(pending).not.toContain('切换后首条可见消息');
    },
  );

  it('pi: still rebuilds when only subagent rows lie between agent_switch and the first visible user message', async () => {
    fakeSession.agentKind = 'pi';
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切换前主线任务' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切换前主线进展') });
    insertMessage({
      id: 'switch-1',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'pi',
        fromSdkSessionId: 'cc-old',
        handoff: 'switch handoff',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'subagent-user',
      role: 'user',
      createdAt: 3500,
      content: JSON.stringify({ text: '子代理输入' }),
      agentMeta: JSON.stringify({ parentToolUseId: 'toolu_subagent_1' }),
    });
    insertMessage({
      id: 'subagent-asst',
      role: 'assistant',
      createdAt: 3600,
      content: JSON.stringify('子代理输出'),
      agentMeta: JSON.stringify({ parentToolUseId: 'toolu_subagent_1' }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '切换后主线首条消息' }) });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('切换前主线任务');
    expect(pending).toContain('切换前主线进展');
    expect(pending).not.toContain('切换后主线首条消息');
  });

  it.each(['agent_switch', 'context_rebuild'] as const)(
    'pi: keeps native rollback when a linked piEntryId hidden turn after %s emitted no output',
    async (boundary) => {
      fakeSession.agentKind = 'pi';
      insertSession({ agentKind: 'pi' });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '边界前历史对话' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('边界前历史回复') });
      insertMessage(
        boundary === 'agent_switch'
          ? {
              id: 'boundary-1',
              role: 'agent_switch',
              createdAt: 3000,
              content: JSON.stringify({
                fromAgentKind: 'cc',
                toAgentKind: 'pi',
                fromSdkSessionId: 'cc-old',
                handoff: 'switch handoff',
                consumed: true,
              }),
            }
          : {
              id: 'boundary-1',
              role: 'context_rebuild',
              createdAt: 3000,
              rewindAt: 3000,
              content: JSON.stringify({
                reason: 'context-overflow',
                handoff: 'overflow handoff',
                consumed: true,
              }),
            },
      );
      insertMessage({
        id: 'hidden-pi-accepted',
        role: 'user',
        createdAt: 3500,
        content: JSON.stringify({ text: '已进入 Pi 分支的自动重试', images: [{ path: '/tmp/pi-retry.png' }], files: [] }),
        agentMeta: JSON.stringify({ autoResume: true, piEntryId: 'pi-entry-1' }),
      });
      insertMessage({
        id: 'failed-empty-asst',
        role: 'assistant',
        createdAt: 3600,
        content: '',
        agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
      });
      insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '后续可见消息' }) });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续可见回复') });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      const sessionRow = await client.drizzle.select().from(sessions).get();
      expect(sessionRow?.sdkSessionId).not.toBeNull();
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it('pi: still rebuilds when a linked piEntryId hidden turn sits after an unconsumed switch boundary', async () => {
    fakeSession.agentKind = 'pi';
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切换前未交接历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切换前未交接回复') });
    insertMessage({
      id: 'switch-1',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'pi',
        fromSdkSessionId: 'cc-old',
        handoff: 'unconsumed handoff',
        consumed: false,
      }),
    });
    insertMessage({
      id: 'hidden-pi-accepted',
      role: 'user',
      createdAt: 3500,
      content: JSON.stringify({ text: '未消费交接时的隐藏行' }),
      agentMeta: JSON.stringify({ autoResume: true, piEntryId: 'pi-entry-1' }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '后续可见消息' }) });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('切换前未交接历史');
    expect(pending).not.toContain('后续可见消息');
  });

  it.each(['pi', 'codex'] as const)(
    '%s: keeps native rollback when returning to an intact parked session with no intervening conversation',
    async (agentKind) => {
      fakeSession.agentKind = agentKind;
      insertSession({ agentKind });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({
        id: 'u1',
        role: 'user',
        createdAt: 1000,
        content: JSON.stringify({ text: '原会话带图问题', images: [{ path: '/tmp/original.png' }], files: [] }),
      });
      insertMessage({
        id: 'a1',
        role: 'assistant',
        createdAt: 2000,
        content: JSON.stringify('原会话答复'),
        agentMeta:
          agentKind === 'codex'
            ? JSON.stringify({
                turnCompleted: true,
                nativeForkAnchor: {
                  agentKind: 'codex',
                  kind: 'turn',
                  sdkSessionId: fakeSession.sdkSessionId,
                  id: 'turn-orig-1',
                },
              })
            : null,
      });
      insertMessage({
        id: 'switch-away',
        role: 'agent_switch',
        createdAt: 3000,
        content: JSON.stringify({
          fromAgentKind: agentKind,
          toAgentKind: 'cc',
          fromSdkSessionId: fakeSession.sdkSessionId,
          handoff: 'switch away handoff',
          resumed: false,
          consumed: false,
        }),
      });
      insertMessage({
        id: 'switch-back',
        role: 'agent_switch',
        createdAt: 3500,
        content: JSON.stringify({
          fromAgentKind: 'cc',
          toAgentKind: agentKind,
          fromSdkSessionId: null,
          handoff: '',
          handoffChars: 0,
          handoffTokens: 0,
          handoffWorkLedgerCount: 0,
          resumed: true,
          consumed: true,
        }),
      });
      insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '切回后首条消息' }) });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('切回后首条回复') });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).toHaveBeenCalledWith(
        '',
        '',
        agentKind === 'codex'
          ? expect.objectContaining({ tailTurnsToDrop: 1, lastTurnId: 'turn-orig-1' })
          : { tailTurnsToDrop: 1 },
      );
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it('pi: still rebuilds when returning to a parked session that carried a delta handoff from intervening conversation', async () => {
    fakeSession.agentKind = 'pi';
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '原 Pi 历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('原 Pi 答复') });
    insertMessage({
      id: 'switch-away',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({
        fromAgentKind: 'pi',
        toAgentKind: 'cc',
        fromSdkSessionId: fakeSession.sdkSessionId,
        handoff: 'away',
        resumed: false,
        consumed: true,
      }),
    });
    insertMessage({ id: 'u-cc', role: 'user', createdAt: 3200, content: JSON.stringify({ text: '切走期间在 CC 的新对话' }) });
    insertMessage({ id: 'a-cc', role: 'assistant', createdAt: 3400, content: JSON.stringify('CC 的回复') });
    insertMessage({
      id: 'switch-back',
      role: 'agent_switch',
      createdAt: 3600,
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'pi',
        fromSdkSessionId: 'cc-1',
        parkedReplayWatermark: { sdkSessionId: fakeSession.sdkSessionId, createdAt: 3000, rowid: 3 },
        handoff: 'delta summary of CC conversation',
        handoffChars: 32,
        resumed: true,
        consumed: true,
      }),
    });
    insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '切回后首条消息' }) });
    insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('切回后首条回复') });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('切走期间在 CC 的新对话');
    expect(pending).not.toContain('切回后首条消息');
  });

  it('pi: keeps native rollback when an accepted overflow source replay emitted no output and remains on active branch', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => ({
      leafId: 'pi-entry-a3',
      activePathIds: ['pi-entry-u2-replay', 'pi-entry-empty-error', 'pi-entry-u3', 'pi-entry-a3'],
      roots: [
        {
          id: 'pi-entry-u2-replay',
          parentId: null,
          kind: 'message',
          role: 'user',
          preview: '溢出触发消息',
          children: [
            {
              id: 'pi-entry-empty-error',
              parentId: 'pi-entry-u2-replay',
              kind: 'message',
              role: 'assistant',
              preview: '',
              children: [
                {
                  id: 'pi-entry-u3',
                  parentId: 'pi-entry-empty-error',
                  kind: 'message',
                  role: 'user',
                  preview: '恢复后新发送的消息',
                  children: [
                    {
                      id: 'pi-entry-a3',
                      parentId: 'pi-entry-u3',
                      kind: 'message',
                      role: 'assistant',
                      preview: '新消息回复',
                      children: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }));
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '更早历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('更早回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '溢出触发消息', images: [{ path: '/tmp/overflow.png' }], files: [] }),
      agentMeta: JSON.stringify({ piEntryId: 'stale-pre-overflow-entry' }),
    });
    insertMessage({
      id: 'rebuild-1',
      role: 'context_rebuild',
      createdAt: 4000,
      rewindAt: 4000,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'failed-replay-asst',
      role: 'assistant',
      createdAt: 4200,
      content: '',
      agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
    });
    insertMessage({
      id: 'u3',
      role: 'user',
      createdAt: 5000,
      content: JSON.stringify({ text: '恢复后新发送的消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'pi-entry-u3' }),
    });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('新消息回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('pi: still rebuilds when an outputless overflow source replay is absent from the active Pi branch', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => ({
      leafId: 'pi-entry-a3',
      activePathIds: ['pi-entry-u3', 'pi-entry-a3'],
      roots: [
        {
          id: 'pi-entry-u3',
          parentId: null,
          kind: 'message',
          role: 'user',
          preview: '恢复后新发送的消息',
          children: [
            {
              id: 'pi-entry-a3',
              parentId: 'pi-entry-u3',
              kind: 'message',
              role: 'assistant',
              preview: '新消息回复',
              children: [],
            },
          ],
        },
      ],
    }));
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '更早历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('更早回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '未进入新分支的溢出源消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'stale-pre-overflow-entry' }),
    });
    insertMessage({
      id: 'rebuild-1',
      role: 'context_rebuild',
      createdAt: 4000,
      rewindAt: 4000,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'u3',
      role: 'user',
      createdAt: 5000,
      content: JSON.stringify({ text: '恢复后新发送的消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'pi-entry-u3' }),
    });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('新消息回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('未进入新分支的溢出源消息');
    expect(pending).not.toContain('恢复后新发送的消息');
  });

  it.each(['agent_switch', 'context_rebuild'] as const)(
    'pi: keeps native rollback when an unlinked outputless hidden turn after %s remains on active branch',
    async (boundaryRole) => {
      fakeSession.agentKind = 'pi';
      fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => ({
        leafId: 'pi-entry-a2',
        activePathIds: ['pi-entry-hidden', 'pi-entry-empty-error', 'pi-entry-u2', 'pi-entry-a2'],
        roots: [
          {
            id: 'pi-entry-hidden',
            parentId: null,
            kind: 'message',
            role: 'user',
            preview: '未关联 piEntryId 的自动重试',
            children: [
              {
                id: 'pi-entry-empty-error',
                parentId: 'pi-entry-hidden',
                kind: 'message',
                role: 'assistant',
                preview: '',
                children: [
                  {
                    id: 'pi-entry-u2',
                    parentId: 'pi-entry-empty-error',
                    kind: 'message',
                    role: 'user',
                    preview: '后续可见消息',
                    children: [
                      {
                        id: 'pi-entry-a2',
                        parentId: 'pi-entry-u2',
                        kind: 'message',
                        role: 'assistant',
                        preview: '后续可见回复',
                        children: [],
                      },
                    ],
                  },
                ],
              },
            ],
          },
        ],
      }));
      insertSession({ agentKind: 'pi' });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '边界前历史' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('边界前回复') });
      insertMessage(
        boundaryRole === 'agent_switch'
          ? {
              id: 'boundary-1',
              role: 'agent_switch',
              createdAt: 3000,
              content: JSON.stringify({
                fromAgentKind: 'cc',
                toAgentKind: 'pi',
                fromSdkSessionId: 'cc-old',
                handoff: 'switch handoff',
                consumed: true,
              }),
            }
          : {
              id: 'boundary-1',
              role: 'context_rebuild',
              createdAt: 3000,
              rewindAt: 3000,
              content: JSON.stringify({
                reason: 'model-window-switch',
                handoff: 'rebuild handoff',
                consumed: true,
              }),
            },
      );
      insertMessage({
        id: 'hidden-pi-unlinked',
        role: 'user',
        createdAt: 3500,
        content: JSON.stringify({ text: '未关联 piEntryId 的自动重试', images: [{ path: '/tmp/unlinked.png' }], files: [] }),
        agentMeta: JSON.stringify({ autoResume: true }),
      });
      insertMessage({
        id: 'failed-empty-asst',
        role: 'assistant',
        createdAt: 3600,
        content: '',
        agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
      });
      insertMessage({
        id: 'u2',
        role: 'user',
        createdAt: 5000,
        content: JSON.stringify({ text: '后续可见消息' }),
        agentMeta: JSON.stringify({ piEntryId: 'pi-entry-u2' }),
      });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续可见回复') });

      await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it('pi: still rebuilds when an unlinked outputless hidden turn after agent_switch is absent from active branch', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => ({
      leafId: 'pi-entry-a2',
      activePathIds: ['pi-entry-u2', 'pi-entry-a2'],
      roots: [
        {
          id: 'pi-entry-u2',
          parentId: null,
          kind: 'message',
          role: 'user',
          preview: '后续可见消息',
          children: [
            {
              id: 'pi-entry-a2',
              parentId: 'pi-entry-u2',
              kind: 'message',
              role: 'assistant',
              preview: '后续可见回复',
              children: [],
            },
          ],
        },
      ],
    }));
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切换前历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切换前回复') });
    insertMessage({
      id: 'switch-1',
      role: 'agent_switch',
      createdAt: 3000,
      content: JSON.stringify({
        fromAgentKind: 'cc',
        toAgentKind: 'pi',
        fromSdkSessionId: 'cc-old',
        handoff: 'switch handoff',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'hidden-pi-unlinked',
      role: 'user',
      createdAt: 3500,
      content: JSON.stringify({ text: '未进入分支的自动重试' }),
      agentMeta: JSON.stringify({ autoResume: true }),
    });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 5000,
      content: JSON.stringify({ text: '后续可见消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'pi-entry-u2' }),
    });
    insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续可见回复') });

    await commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('切换前历史');
    expect(pending).not.toContain('后续可见消息');
  });

  it('pi: keeps native rollback when target piEntryId is stale after retry but active branch retains source replay', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => ({
      leafId: 'pi-entry-a3',
      activePathIds: ['pi-entry-u2-replay', 'pi-entry-empty-error', 'pi-entry-u3-replacement', 'pi-entry-a3'],
      roots: [
        {
          id: 'pi-entry-u2-replay',
          parentId: null,
          kind: 'message',
          role: 'user',
          preview: '溢出触发消息',
          children: [
            {
              id: 'pi-entry-empty-error',
              parentId: 'pi-entry-u2-replay',
              kind: 'message',
              role: 'assistant',
              preview: '',
              children: [
                {
                  id: 'pi-entry-u3-replacement',
                  parentId: 'pi-entry-empty-error',
                  kind: 'message',
                  role: 'user',
                  preview: '恢复后新发送的消息',
                  children: [
                    {
                      id: 'pi-entry-a3',
                      parentId: 'pi-entry-u3-replacement',
                      kind: 'message',
                      role: 'assistant',
                      preview: '新消息回复',
                      children: [],
                    },
                  ],
                },
              ],
            },
          ],
        },
      ],
    }));
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '更早历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('更早回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '溢出触发消息', images: [{ path: '/tmp/overflow.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-1',
      role: 'context_rebuild',
      createdAt: 4000,
      rewindAt: 4000,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'u3',
      role: 'user',
      createdAt: 5000,
      content: JSON.stringify({ text: '恢复后新发送的消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'stale-replaced-u3-entry' }),
    });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('新消息回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('pi: prefers bounded active-branch user probe over oversized getSessionTree to keep native rollback', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getActiveBranchUserEntryIds = vi.fn(async () => ['pi-entry-u2-replay', 'pi-entry-u3']);
    const treeSpy = vi.fn(async (): Promise<SessionTreeSnapshot> => {
      throw new Error('pi get_tree failed: RPC response exceeded 16 MiB and was discarded.');
    });
    fakeSession.getSessionTree = treeSpy;
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '更早历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('更早回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带大图的溢出源消息', images: [{ path: '/tmp/large.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-1',
      role: 'context_rebuild',
      createdAt: 4000,
      rewindAt: 4000,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'u3',
      role: 'user',
      createdAt: 5000,
      content: JSON.stringify({ text: '后续消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'pi-entry-u3' }),
    });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(treeSpy).not.toHaveBeenCalled();
    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('pi: aborts rewind without closing or rebuilding native session when active-branch probe fails', async () => {
    fakeSession.agentKind = 'pi';
    fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => {
      throw new Error('pi get_tree failed: RPC response exceeded 16 MiB and was discarded.');
    });
    insertSession({ agentKind: 'pi' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '更早历史' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('更早回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带大图的溢出源消息', images: [{ path: '/tmp/large.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-1',
      role: 'context_rebuild',
      createdAt: 4000,
      rewindAt: 4000,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'u3',
      role: 'user',
      createdAt: 5000,
      content: JSON.stringify({ text: '后续消息' }),
      agentMeta: JSON.stringify({ piEntryId: 'pi-entry-u3' }),
    });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续回复') });

    await expect(
      commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false }),
    ).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it.each(['hidden-retry', 'overflow-replay'] as const)(
    'pi: aborts rewind without closing or rebuilding a device-hosted session when active-branch probe is unsupported (%s)',
    async (scenario) => {
      fakeSession.agentKind = 'pi';
      fakeSession.getActiveBranchUserEntryIds = vi.fn(async (): Promise<string[]> => {
        throw new NotSupportedError('activeBranchUserEntryIds', { supported: false, reason: 'not-implemented' });
      });
      fakeSession.getSessionTree = vi.fn(async (): Promise<SessionTreeSnapshot> => {
        throw new NotSupportedError('sessionTree', { supported: false, reason: 'not-implemented' });
      });
      insertSession({ agentKind: 'pi' });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '前序对话历史' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('前序对话回复') });
      if (scenario === 'hidden-retry') {
        insertMessage({
          id: 'switch-1',
          role: 'agent_switch',
          createdAt: 3000,
          content: JSON.stringify({
            fromAgentKind: 'cc',
            toAgentKind: 'pi',
            fromSdkSessionId: 'cc-old',
            handoff: 'switch handoff',
            consumed: true,
          }),
        });
        insertMessage({
          id: 'hidden-retry',
          role: 'user',
          createdAt: 3500,
          content: JSON.stringify({ text: '设备托管无链接自动重试', images: [{ path: '/tmp/device.png' }], files: [] }),
          agentMeta: JSON.stringify({ autoResume: true }),
        });
      } else {
        insertMessage({
          id: 'u-overflow',
          role: 'user',
          createdAt: 2500,
          content: JSON.stringify({ text: '溢出源消息', images: [{ path: '/tmp/device-overflow.png' }], files: [] }),
        });
        insertMessage({
          id: 'rebuild-1',
          role: 'context_rebuild',
          createdAt: 3000,
          rewindAt: 3000,
          content: JSON.stringify({
            reason: 'context-overflow',
            sourceUserClientId: 'u-overflow',
            handoff: 'overflow summary',
            consumed: true,
          }),
        });
      }
      insertMessage({ id: 'u2', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '后续可见消息' }) });
      insertMessage({ id: 'a2', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续可见回复') });

      await expect(
        commitRewindAtMessage('sess-1', 'u2', { requireLatestUser: true, allowFileRestore: false }),
      ).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it('codex: keeps native rollback when an overflow replay emitted partial text marked failedSamplingAttempt on the live thread', async () => {
    fakeSession.agentKind = 'codex';
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带图溢出源消息', images: [{ path: '/tmp/codex-overflow.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'failed-replay-asst',
      role: 'assistant',
      createdAt: 3600,
      content: JSON.stringify('部分输出后失败'),
      agentMeta: JSON.stringify({
        failedSamplingAttempt: {
          threadId: fakeSession.sdkSessionId,
          turnId: 'turn-replay-failed',
          attempt: 1,
          itemId: 'partial-1',
        },
        samplingAttemptPending: false,
        turnCompleted: false,
      }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '后续可见消息' }) });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续可见回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      '',
      '',
      expect.objectContaining({ tailTurnsToDrop: 1, lastTurnId: 'turn-replay-failed' }),
    );
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('codex: keeps native rollback when an unattributed failed overflow replay is verified retained by live turn probe', async () => {
    fakeSession.agentKind = 'codex';
    fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
      { id: 'turn-replay-failed', startedAt: 3 },
      { id: 'turn-u3', startedAt: 5 },
    ]);
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带图溢出源消息', images: [{ path: '/tmp/codex-overflow.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'failed-replay-asst',
      role: 'assistant',
      createdAt: 3600,
      content: JSON.stringify('部分输出后失败'),
      agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '后续可见消息' }) });
    insertMessage({
      id: 'a3',
      role: 'assistant',
      createdAt: 6000,
      content: JSON.stringify('后续可见回复'),
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          kind: 'turn',
          sdkSessionId: fakeSession.sdkSessionId,
          id: 'turn-u3',
        },
      }),
    });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      '',
      '',
      expect.objectContaining({ tailTurnsToDrop: 1, lastTurnId: 'turn-replay-failed' }),
    );
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('codex: aborts rewind without closing or rebuilding when an unattributed failed overflow replay cannot be probed', async () => {
    fakeSession.agentKind = 'codex';
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带图溢出源消息', images: [{ path: '/tmp/codex-overflow.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'failed-replay-asst',
      role: 'assistant',
      createdAt: 3600,
      content: JSON.stringify('部分输出后失败'),
      agentMeta: JSON.stringify({ failedSamplingAttempt: true }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '后续可见消息' }) });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('后续可见回复') });

    await expect(
      commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false }),
    ).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('codex: anchors before all native attempts of a retried target turn instead of subtracting persisted user count', async () => {
    fakeSession.agentKind = 'codex';
    fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
      { id: 'turn-replay-failed', startedAt: 3 },
      { id: 'turn-u3-failed', startedAt: 6 },
      { id: 'turn-u3-retry', startedAt: 7 },
    ]);
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带图溢出源消息', images: [{ path: '/tmp/codex-overflow.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '发生自动重试的可见消息' }) });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6500, content: JSON.stringify('自动重试后的回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      '',
      '',
      expect.objectContaining({ tailTurnsToDrop: 2, lastTurnId: 'turn-replay-failed' }),
    );
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('codex: still rebuilds when overflow source was not accepted and target underwent an automatic retry', async () => {
    fakeSession.agentKind = 'codex';
    fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
      { id: 'turn-u3-failed', startedAt: 6 },
      { id: 'turn-u3-retry', startedAt: 7 },
    ]);
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '未进入原生线程的溢出源消息' }),
    });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '发生自动重试的可见消息' }) });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 7500, content: JSON.stringify('自动重试后的回复') });

    await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const pending = await findPendingAgentHandoff('sess-1');
    expect(pending).toContain('溢出前背景');
    expect(pending).toContain('未进入原生线程的溢出源消息');
    expect(pending).not.toContain('发生自动重试的可见消息');
  });

  it('codex: aborts without closing or rebuilding when same-second native turn cutoff is ambiguous', async () => {
    fakeSession.agentKind = 'codex';
    fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
      { id: 'turn-ambiguous', startedAt: 5 },
      { id: 'turn-u3-retry', startedAt: 6 },
    ]);
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({ id: 'u2', role: 'user', createdAt: 3000, content: JSON.stringify({ text: '带图溢出源消息' }) });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '同秒歧义目标消息' }) });
    insertMessage({ id: 'a3', role: 'assistant', createdAt: 6500, content: JSON.stringify('回复') });

    await expect(
      commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false }),
    ).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it('codex: aborts without dropping a same-second hidden turn when an older replay anchor also exists', async () => {
    fakeSession.agentKind = 'codex';
    fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
      { id: 'turn-replay', startedAt: 3 },
      { id: 'turn-hidden', startedAt: 5 },
      { id: 'turn-u3', startedAt: 5 },
    ]);
    insertSession({ agentKind: 'codex' });
    txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

    insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '溢出前背景' }) });
    insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('溢出前回复') });
    insertMessage({
      id: 'u2',
      role: 'user',
      createdAt: 3000,
      content: JSON.stringify({ text: '带图溢出源消息', images: [{ path: '/tmp/codex-overflow.png' }], files: [] }),
    });
    insertMessage({
      id: 'rebuild-overflow',
      role: 'context_rebuild',
      createdAt: 3500,
      rewindAt: 3500,
      content: JSON.stringify({
        reason: 'context-overflow',
        sourceUserClientId: 'u2',
        handoff: 'overflow summary',
        consumed: true,
      }),
    });
    insertMessage({
      id: 'u-hidden',
      role: 'user',
      createdAt: 5100,
      content: JSON.stringify({ text: '隐藏续跑', images: [{ path: '/tmp/hidden.png' }], files: [] }),
      agentMeta: JSON.stringify({ autoResume: true }),
    });
    insertMessage({ id: 'u3', role: 'user', createdAt: 5500, content: JSON.stringify({ text: '同秒可见目标消息' }) });
    insertMessage({
      id: 'a3',
      role: 'assistant',
      createdAt: 6000,
      content: JSON.stringify('目标回复'),
      agentMeta: JSON.stringify({
        turnCompleted: true,
        nativeForkAnchor: {
          agentKind: 'codex',
          kind: 'turn',
          sdkSessionId: fakeSession.sdkSessionId,
          id: 'turn-u3',
        },
      }),
    });

    await expect(
      commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false }),
    ).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });

    expect(closeSessionMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(await findPendingAgentHandoff('sess-1')).toBeNull();
  });

  it.each(['codex', 'pi'] as const)(
    '$0: keeps native rollback when editing the next message after a completed shared-account switch source replay',
    async (agent) => {
      fakeSession.agentKind = agent;
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切账号前背景' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切账号前回复') });
      insertMessage({
        id: 'u2',
        role: 'user',
        createdAt: 3000,
        content: JSON.stringify({ text: '带图重发源消息', images: [{ path: '/tmp/shared-recovery.png' }], files: [] }),
      });
      insertMessage({
        id: 'switch-fallback',
        role: 'agent_switch',
        createdAt: 3500,
        content: JSON.stringify({
          fromAgentKind: agent,
          toAgentKind: agent,
          fromSdkSessionId: 'old-shared-native',
          resumed: false,
          nativeHistory: 'fallback',
          handoff: 'shared recovery handoff',
          consumed: true,
          attribution: { at: '2026-12-28T00:00:00.000Z', by: 'provider-group', reason: 'unavailable' },
        }),
      });
      insertMessage({
        id: 'a2-replay',
        role: 'assistant',
        createdAt: 3600,
        content: JSON.stringify('共享账号恢复重发后的回复'),
        agentMeta:
          agent === 'codex'
            ? JSON.stringify({
                turnCompleted: true,
                nativeForkAnchor: {
                  agentKind: 'codex',
                  kind: 'turn',
                  sdkSessionId: fakeSession.sdkSessionId,
                  id: 'turn-shared-replay',
                },
              })
            : null,
      });
      insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '恢复后下一条可见消息' }) });
      insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('恢复后下一条回复') });

      await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).toHaveBeenCalledWith(
        '',
        '',
        agent === 'codex'
          ? expect.objectContaining({ tailTurnsToDrop: 1, lastTurnId: 'turn-shared-replay' })
          : expect.objectContaining({ tailTurnsToDrop: 1 }),
      );
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$0: keeps native rollback when an outputless shared-account switch source replay is verified retained by live probe',
    async (agent) => {
      fakeSession.agentKind = agent;
      if (agent === 'pi') {
        fakeSession.getActiveBranchUserEntryIds = vi.fn(async () => ['pi-entry-u2-replay', 'pi-entry-u3']);
      } else {
        fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
          { id: 'turn-shared-replay', startedAt: 3 },
          { id: 'turn-u3', startedAt: 5 },
        ]);
      }
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切账号前背景' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切账号前回复') });
      insertMessage({
        id: 'u2',
        role: 'user',
        createdAt: 3000,
        content: JSON.stringify({ text: '带图无输出重发源消息', images: [{ path: '/tmp/shared-recovery.png' }], files: [] }),
      });
      insertMessage({
        id: 'switch-fallback',
        role: 'agent_switch',
        createdAt: 3500,
        content: JSON.stringify({
          fromAgentKind: agent,
          toAgentKind: agent,
          fromSdkSessionId: 'old-shared-native',
          resumed: false,
          nativeHistory: 'fallback',
          handoff: 'shared recovery handoff',
          consumed: true,
          attribution: { at: '2026-12-28T00:00:00.000Z', by: 'provider-group', reason: 'unavailable' },
        }),
      });
      insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '恢复后下一条可见消息' }) });
      insertMessage({
        id: 'a3',
        role: 'assistant',
        createdAt: 6000,
        content: JSON.stringify('恢复后下一条回复'),
        agentMeta:
          agent === 'codex'
            ? JSON.stringify({
                turnCompleted: true,
                nativeForkAnchor: {
                  agentKind: 'codex',
                  kind: 'turn',
                  sdkSessionId: fakeSession.sdkSessionId,
                  id: 'turn-u3',
                },
              })
            : null,
      });

      await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(commitRewindFilesMock).toHaveBeenCalledWith(
        '',
        '',
        agent === 'codex'
          ? expect.objectContaining({ tailTurnsToDrop: 1, lastTurnId: 'turn-shared-replay' })
          : expect.objectContaining({ tailTurnsToDrop: 1 }),
      );
      expect(await findPendingAgentHandoff('sess-1')).toBeNull();
    },
  );

  it.each(['codex', 'pi'] as const)(
    '$0: still rebuilds when an outputless shared-account switch source replay is absent from live session',
    async (agent) => {
      fakeSession.agentKind = agent;
      if (agent === 'pi') {
        fakeSession.getActiveBranchUserEntryIds = vi.fn(async () => ['pi-entry-u3']);
      } else {
        fakeSession.getActiveNativeTurns = vi.fn(async (): Promise<ActiveNativeTurn[]> => [
          { id: 'turn-u3', startedAt: 6 },
        ]);
      }
      insertSession({ agentKind: agent });
      txMock.mockImplementation(async (name, args) => tx(sqlite, { name, args }) as string[]);

      insertMessage({ id: 'u1', role: 'user', createdAt: 1000, content: JSON.stringify({ text: '切账号前背景' }) });
      insertMessage({ id: 'a1', role: 'assistant', createdAt: 2000, content: JSON.stringify('切账号前回复') });
      insertMessage({
        id: 'u2',
        role: 'user',
        createdAt: 3000,
        content: JSON.stringify({ text: '未进入新会话的源消息' }),
      });
      insertMessage({
        id: 'switch-fallback',
        role: 'agent_switch',
        createdAt: 3500,
        content: JSON.stringify({
          fromAgentKind: agent,
          toAgentKind: agent,
          fromSdkSessionId: 'old-shared-native',
          resumed: false,
          nativeHistory: 'fallback',
          handoff: 'shared recovery handoff',
          consumed: true,
          attribution: { at: '2026-12-28T00:00:00.000Z', by: 'provider-group', reason: 'unavailable' },
        }),
      });
      insertMessage({ id: 'u3', role: 'user', createdAt: 5000, content: JSON.stringify({ text: '恢复后下一条可见消息' }) });
      insertMessage({ id: 'a3', role: 'assistant', createdAt: 6000, content: JSON.stringify('恢复后下一条回复') });

      await commitRewindAtMessage('sess-1', 'u3', { requireLatestUser: true, allowFileRestore: false });

      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
      const pending = await findPendingAgentHandoff('sess-1');
      expect(pending).toContain('切账号前背景');
      expect(pending).toContain('未进入新会话的源消息');
      expect(pending).not.toContain('恢复后下一条可见消息');
    },
  );
});
