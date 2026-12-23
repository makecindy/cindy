import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';

import type { DbClient } from '../localDb/client/DbClient';
import { hasPendingMessageRewind } from '../localDb/agentHandoffPendingQueries.js';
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

  it('keeps a hidden context_rebuild marker as the native-thread cutoff', async () => {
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
    insertMessage({ id: 'target', role: 'user', createdAt: 3000 });

    await commitRewindAtMessage('sess-1', 'target');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      rewindsToNativeThreadStart: true,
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
