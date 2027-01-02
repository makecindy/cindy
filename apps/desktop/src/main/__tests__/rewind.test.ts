import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { admitTaskAction } from '../maker-ipc/taskActionAuthorization.js';
import { createDesktopTaskActionAuthorizer } from '../maker-ipc/taskActionHost.js';
import * as dbCurrent from '../localDb/client/current.js';
import * as appSessionState from '../appSessionState.js';
import { forgetCredentialGrants } from '../remote-agent/executor/credentialGrants.js';

import { enqueueGitRepoWrite } from '../git-snapshot/gitRepoWriteQueue';
import { setBroadcastTapListener } from '../device-link/broadcast-tap.js';
const attemptJournal = vi.hoisted(() => ({ read: vi.fn<() => Promise<Array<{ id: string; anchor?: string }> | null>>() }));
const readBoundClaudeConfigDirMock = vi.hoisted(() => vi.fn<(_sdkSessionId: string) => string | undefined>());
vi.mock('../subscription-accounts/store.js', () => ({
  readBoundClaudeConfigDir: readBoundClaudeConfigDirMock,
}));
vi.mock('../git-snapshot/snapshotAttemptStore', () => ({ SnapshotAttemptStore: class { read = attemptJournal.read; } }));

vi.mock('../device-link/index.js', () => ({
  remoteBackgroundInvoke: () => { throw new Error('unexpected remote invocation in local rewind'); },
}));

const previewRewindFilesMock = vi.fn();
const commitRewindFilesMock = vi.fn();
const syncBackgroundCommandWorkMock = vi.fn();
vi.mock('../maker-host/claude-background-command-work-sync.js', () => ({
  syncBackgroundCommandWork: syncBackgroundCommandWorkMock,
}));
const isTurnRunningMock = vi.fn(() => false);
const recomputePrRefsForSessionMock = vi.fn();
const executeCodexFileRewindPlanWithThreadRollbackMock = vi.fn();
const executeCodexFileRestorePlanWithThreadRollbackMock = vi.fn();
const detectCwdMock = vi.fn();
const getHeadMock = vi.fn();
const getCurrentBranchMock = vi.fn();
const listSnapshotsMock = vi.fn();
const listShadowSavepointsMock = vi.fn();
const listUnprotectedPathsMock = vi.fn();
const writeWorktreeTreeForPathsMock = vi.fn();
const gitExecMock = vi.fn();

type FakeSession = {
  agentKind: 'claude-code' | 'codex' | 'pi';
  sdkSessionId: string;
  workDir: string;
  remoteHostId: string | null;
  isTurnRunning: () => boolean;
  previewRewindFiles: typeof previewRewindFilesMock;
  commitRewindFiles: typeof commitRewindFilesMock;
};

let fakeSession: FakeSession | undefined = {
  agentKind: 'claude-code',
  sdkSessionId: 'sdk-uuid-old',
  workDir: '/repo',
  remoteHostId: null,
  isTurnRunning: isTurnRunningMock,
  previewRewindFiles: previewRewindFilesMock,
  commitRewindFiles: commitRewindFilesMock,
};

const getSessionMock = vi.fn(() => fakeSession);
const getSessionMetaMock = vi.fn(async () =>
  fakeSession ? { sdkSessionId: fakeSession.sdkSessionId } : null,
);
function useFakeSession(agentKind: 'claude-code' | 'codex' | 'pi') {
  fakeSession = {
    agentKind,
    sdkSessionId:
      agentKind === 'codex'
        ? 'codex-thread-old'
        : agentKind === 'pi'
          ? 'pi-session-old'
          : 'sdk-uuid-old',
    workDir: '/repo',
    remoteHostId: null,
    isTurnRunning: isTurnRunningMock,
    previewRewindFiles: previewRewindFilesMock,
    commitRewindFiles: commitRewindFilesMock,
  };
  getSessionMock.mockImplementation(() => fakeSession);
}

const closeSessionMock = vi.fn(async () => undefined);
vi.mock('../maker-host/index.js', () => ({
  getMaker: () => ({
    getSession: getSessionMock,
    getSessionMeta: getSessionMetaMock,
    closeSession: closeSessionMock,
  }),
}));

const listMessagesForAgentHandoffMock = vi.fn();
const handoffWindow = vi.hoisted(() => ({ calls: [] as unknown[][], next: undefined as number | null | undefined }));
vi.mock('../maker-host/model-context-settings.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../maker-host/model-context-settings.js')>();
  return {
    ...original,
    resolveDesktopHandoffWindow: async (...args: Parameters<typeof original.resolveDesktopHandoffWindow>) => {
      handoffWindow.calls.push(args);
      return handoffWindow.next !== undefined ? handoffWindow.next : original.resolveDesktopHandoffWindow(...args);
    },
  };
});
vi.mock('../localDb/agentHandoffHistory.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../localDb/agentHandoffHistory.js')>()),
  readReplayHistoryPage: async (...args: unknown[]) => ({ messages: await listMessagesForAgentHandoffMock(...args), complete: true }),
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

vi.mock('../git-snapshot/gitSnapshotService', () => ({
  getHead: getHeadMock,
  getCurrentBranch: getCurrentBranchMock,
  listSnapshots: listSnapshotsMock,
  listShadowSavepoints: async (...args: unknown[]) => {
    const value = await listShadowSavepointsMock(...args);
    return Array.isArray(value) ? { entries: value, truncated: false } : value;
  },
  listUnprotectedPaths: listUnprotectedPathsMock,
  writeWorktreeTreeForPaths: writeWorktreeTreeForPathsMock,
  chunkPathspecArgs: (pathspecs: readonly string[]) =>
    pathspecs.length > 0 ? [Array.from(pathspecs)] : [],
}));

vi.mock('../git-snapshot/snapshotIgnoreRules', () => ({
  listPathsHiddenFromSnapshot: async () => new Set<string>(),
}));

vi.mock('../worktree/gitExec', async importOriginal => ({
  ...await importOriginal<typeof import('../worktree/gitExec')>(),
  gitExec: gitExecMock,
}));

const setLastAssistantTranscriptUuidMock = vi.fn();
vi.mock('../messagePersistBroadcaster.desktop.js', () => ({
  setLastAssistantTranscriptUuid: setLastAssistantTranscriptUuidMock,
}));

type SelectStep = unknown[];
const selectQueue: SelectStep[] = [];
const txCalls: Array<{ name: string; args: unknown }> = [];

type ChainMethod = 'from' | 'where' | 'orderBy' | 'limit' | 'leftJoin' | 'groupBy';
type SelectChain = Record<ChainMethod, () => SelectChain> & {
  then: (resolve: (v: unknown[]) => unknown) => Promise<unknown>;
};

function makeChain(rows: unknown[]) {
  const chain = {} as SelectChain;
  const passthrough: ChainMethod[] = ['from', 'where', 'orderBy', 'limit', 'leftJoin', 'groupBy'];
  for (const k of passthrough) chain[k] = vi.fn(() => chain);
  chain.then = (resolve: (v: unknown[]) => unknown) =>
    Promise.resolve(rows).then(resolve);
  return chain;
}

const fakeDb = {
  select: vi.fn((_projection?: Record<string, unknown>) => {
    const next = selectQueue.shift() ?? [];
    return makeChain(next);
  }),
};

const txMock = vi.fn((name: string, args: unknown) => {
  txCalls.push({ name, args });
  return Promise.resolve(['client-id', 'assistant-client-id']);
});
const remotePush = vi.fn();
const queryOneMock = vi.fn(async (_sql?: string, _params?: unknown[]) => ({ cleared_at: null as number | null, created_at: null as number | null }));

const fakeClient = { drizzle: fakeDb, tx: txMock, queryOne: queryOneMock };
vi.mock('../localDb/client/current', () => ({
  getDbClient: () => fakeClient,
  tryGetDbClient: () => fakeClient,
}));

const { commitRewindAtMessage, previewRewindAtMessage } = await import('../maker-orchestration/rewind.desktop');
const { rehydrateCloseSuppression } = await import('../maker-host/rehydrateCloseSuppression.js');
const { buildHandoff } = await import('../maker-ipc/agentHandoff.js');
const originalClaudeConfigDir = process.env.CLAUDE_CONFIG_DIR;
const tempDirs: string[] = [];

beforeEach(() => {
  readBoundClaudeConfigDirMock.mockReset();
  attemptJournal.read.mockReset().mockResolvedValue([]);
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  selectQueue.length = 0;
  txCalls.length = 0;
  txMock.mockClear();
  remotePush.mockClear();
  setBroadcastTapListener(remotePush);
  queryOneMock.mockReset();
  queryOneMock.mockResolvedValue({ cleared_at: null, created_at: null });
  setLastAssistantTranscriptUuidMock.mockClear();
  previewRewindFilesMock.mockReset();
  commitRewindFilesMock.mockReset();
  syncBackgroundCommandWorkMock.mockClear();
  commitRewindFilesMock.mockResolvedValue(undefined);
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
  detectCwdMock.mockReset();
  detectCwdMock.mockResolvedValue({ gitInstalled: true, isGitRepo: false, isInsideWorktree: false });
  getHeadMock.mockReset();
  getHeadMock.mockResolvedValue('head');
  getCurrentBranchMock.mockReset();
  getCurrentBranchMock.mockResolvedValue('main');
  listSnapshotsMock.mockReset();
  listSnapshotsMock.mockResolvedValue([]);
  listShadowSavepointsMock.mockReset();
  listShadowSavepointsMock.mockResolvedValue([]);
  listUnprotectedPathsMock.mockReset();
  listUnprotectedPathsMock.mockResolvedValue([]);
  writeWorktreeTreeForPathsMock.mockReset();
  gitExecMock.mockReset();
  recomputePrRefsForSessionMock.mockReset();
  recomputePrRefsForSessionMock.mockResolvedValue(undefined);
  isTurnRunningMock.mockReset();
  isTurnRunningMock.mockReturnValue(false);
  getSessionMock.mockReset();
  getSessionMetaMock.mockReset();
  closeSessionMock.mockClear();
  listMessagesForAgentHandoffMock.mockReset();
  listMessagesForAgentHandoffMock.mockResolvedValue([]);
  useFakeSession('claude-code');
  getSessionMetaMock.mockImplementation(async () =>
    fakeSession ? { sdkSessionId: fakeSession.sdkSessionId } : null,
  );
});

afterEach(async () => {
  if (vi.isMockFunction(os.homedir)) vi.mocked(os.homedir).mockRestore();
  vi.unstubAllEnvs();
  setBroadcastTapListener(null);
  if (originalClaudeConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
  else process.env.CLAUDE_CONFIG_DIR = originalClaudeConfigDir;
  await Promise.all(tempDirs.splice(0).map((dir) => fs.rm(dir, { recursive: true, force: true })));
});

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

function enqueueCodexClearGeneration(clearedAt: number | null = null): void {
  selectQueue.push([{ clearedAt }]);
}

function makeSessionRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    id: 'sess-1',
    title: 'demo',
    workingDir: '/work',
    model: 'claude-sonnet-4-6',
    effort: 'high',
    permissionMode: 'ask',
    status: 'active',
    sdkSessionId: 'sdk-uuid-old',
    totalTokenUsage: 100,
    totalCostUsd: 0.5,
    contextTokens: 200,
    contextWindow: 200000,
    fastMode: false,
    clearedAt: null,
    pinnedAt: null,
    userSendAt: 1000,
    agentKind: 'cc',
    parentSessionId: null,
    forkedAtMessageId: null,
    createdAt: 1000,
    updatedAt: 2000,
    ...over,
  };
}

function makeUserMessageRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    rowid: 10,
    id: 'msg-id',
    clientId: 'client-id',
    sessionId: 'sess-1',
    role: 'user',
    content: '"hello"',
    toolUseId: null,
    agentMeta: JSON.stringify({
      uuid: 'sdk-msg-uuid-target',
      sdkSessionId: 'sdk-uuid-old',
      transcriptParentUuid: 'sdk-msg-uuid-prior-asst',
    }),
    createdAt: 3000,
    rewindAt: null,
    ...over,
  };
}

function makeAssistantMessageRow(over: Partial<Record<string, unknown>> = {}) {
  return {
    rowid: 9,
    id: 'asst-1',
    clientId: 'asst-client-1',
    sessionId: 'sess-1',
    role: 'assistant',
    content: '"hi"',
    toolUseId: null,
    agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-prior-asst', sdkSessionId: 'sdk-uuid-old' }),
    createdAt: 2500,
    rewindAt: null,
    ...over,
  };
}

async function writeClaudeJsonl(
  sdkSessionId: string,
  workingDir: string,
  lines: unknown[],
): Promise<void> {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'xdt-claude-anchor-'));
  tempDirs.push(root);
  process.env.CLAUDE_CONFIG_DIR = root;
  const projectDir = path.join(root, 'projects', workingDir.replace(/[^a-zA-Z0-9]/g, '-'));
  await fs.mkdir(projectDir, { recursive: true });
  await fs.writeFile(
    path.join(projectDir, `${sdkSessionId}.jsonl`),
    `${lines.map((line) => JSON.stringify(line)).join('\n')}\n`,
  );
}

describe('commitRewindAtMessage', () => {
  function admittedSelfRewindFixture() {
    let closed = false;
    const permission = { mode: 'auto' as const, generation: 1 };
    const plan = { enabled: false, generation: 1 };
    const runtime = { ...fakeSession!,
      instanceId: 'instance-1',
      get stablePermissionModeState() { return closed ? null : permission; },
      get stablePlanModeState() { return closed ? null : plan; },
      getCurrentTurnOrigin: () => null,
      reviewHostPermissionAction: async () => ({ verdict: 'allow' as const }),
    };
    fakeSession = runtime;
    const select = fakeDb.select.getMockImplementation()!;
    const caller = { source: 'bot', clearedAt: null, botId: 'bot', botStatus: 'active',
      status: 'active', archivedAt: null, permissionMode: 'auto', planModeEnabled: false };
    fakeDb.select.mockImplementation(projection => projection && 'botStatus' in projection
      ? makeChain([{ ...caller }]) : select(projection));
    const controller = new AbortController();
    const state = { key: 'stopped-input', generation: 0, locked: true };
    const authorize = createDesktopTaskActionAuthorizer({
      input: () => ({ key: state.key, ownerInput: true,
        boundary: `${fakeSession === runtime ? runtime.instanceId : ''}:0`,
        rewind: { generation: state.generation, signal: controller.signal, locked: state.locked, idle: true },
        permission: { permissionMode: 'auto', planModeEnabled: false, isCurrent: () => fakeSession === runtime &&
          permission.generation === 1 && plan.generation === 1 } }),
      getSession: () => getSessionMock() as typeof runtime | undefined,
      confirm: async () => true,
    });
    const request = { sessionId: 'sess-1', server: 'cindy_helper' as const, tool: 'rewind_session',
      args: { session_id: 'sess-1', message_client_id: 'client-id', stop_if_running: true } };
    const retire = () => { closed = true; fakeSession = undefined; };
    closeSessionMock.mockImplementation(async () => { retire(); });
    const run = async (target = 'sess-1', clientId = 'client-id') => {
      const admission = await authorize(request);
      if (!admission.ok || !admission.run) throw new Error('expected Host admission');
      selectQueue.push([makeUserMessageRow()], [], [], [makeSessionRow({ sdkSessionId: null, permissionMode: 'auto' })]);
      return admission.run(() => commitRewindAtMessage(target, clientId));
    };
    return { run, retire, request, runtime, permission, plan, caller, controller, state,
      restore: () => { fakeDb.select.mockImplementation(select); closeSessionMock.mockReset().mockResolvedValue(undefined); } };
  }

  it('commits an admitted self rewind after its necessary native close', async () => {
    const h = admittedSelfRewindFixture();
    try {
      await expect(h.run()).resolves.toBeDefined();
      expect(closeSessionMock).toHaveBeenCalledTimes(1);
      expect(txCalls.filter(call => call.name === 'rewind.commit')).toHaveLength(1);
    } finally { h.restore(); }
  });

  for (const phase of ['before-close', 'after-close'] as const) {
    it.each(['permission', 'plan', 'permission-ABA', 'plan-ABA', 'saved-permission', 'saved-plan',
      'owner', 'owner-boundary', 'clear', 'delete', 'replacement', 'input', 'ordinary-stop'] as const)(
      'keeps %s revocation effective ' + phase, async reason => {
        const h = admittedSelfRewindFixture();
        const spies: Array<{ mockRestore(): void }> = [];
        const revoke = () => {
          if (reason === 'permission') { h.permission.generation++; h.caller.permissionMode = 'ask'; forgetCredentialGrants('sess-1'); }
          if (reason === 'plan') { h.plan.generation++; h.caller.planModeEnabled = true; forgetCredentialGrants('sess-1'); }
          if (reason === 'permission-ABA' || reason === 'plan-ABA') {
            forgetCredentialGrants('sess-1'); forgetCredentialGrants('sess-1');
          }
          if (reason === 'saved-permission') h.caller.permissionMode = 'ask';
          if (reason === 'saved-plan') h.caller.planModeEnabled = true;
          if (reason === 'owner') spies.push(vi.spyOn(dbCurrent, 'tryGetDbClient').mockReturnValue({} as never));
          if (reason === 'owner-boundary') spies.push(vi.spyOn(appSessionState, 'isAppSessionBoundaryPending').mockReturnValue(true));
          if (reason === 'clear') { Object.assign(h.caller, { clearedAt: 1 }); h.state.generation++; }
          if (reason === 'delete') h.caller.status = 'deleted';
          if (reason === 'replacement') fakeSession = { ...h.runtime, instanceId: 'replacement' } as typeof h.runtime;
          if (reason === 'input') h.state.key = 'new-input';
          if (reason === 'ordinary-stop') h.controller.abort();
        };
        try {
          if (phase === 'before-close') commitRewindFilesMock.mockImplementationOnce(async () => { revoke(); });
          else closeSessionMock.mockImplementation(async () => { h.retire(); revoke(); });
          await expect(h.run()).rejects.toThrow();
          expect(txCalls).toEqual([]);
          if (phase === 'before-close') expect(closeSessionMock).not.toHaveBeenCalled();
          else expect(closeSessionMock).toHaveBeenCalledTimes(1);
        } finally { spies.forEach(spy => spy.mockRestore()); h.restore(); }
      },
    );
  }

  it.each(['target', 'message'] as const)('rejects a mismatched admitted %s before native effects', async field => {
    const h = admittedSelfRewindFixture();
    try {
      await expect(field === 'target' ? h.run('another-task') : h.run('sess-1', 'another-message'))
        .rejects.toThrow('AUTHORIZATION_EXPIRED');
      expect(commitRewindFilesMock).not.toHaveBeenCalled();
      expect(closeSessionMock).not.toHaveBeenCalled();
      expect(txCalls).toEqual([]);
    } finally { h.restore(); }
  });

  it('keeps messages intact when caller approval expires during native rewind', async () => {
    selectQueue.push([makeUserMessageRow()], [], [makeAssistantMessageRow()]);
    let current = true;
    const decision = await admitTaskAction({ server: 'cindy_helper', tool: 'rewind_session', sessionId: 'caller', args: {} },
      { key: 'approved', ownerInput: true, delegated: false, assertCurrent: async () => { if (!current) throw new Error('PERMISSION_DENIED'); } });
    if (!decision.ok || !decision.run) throw new Error('expected admission');
    commitRewindFilesMock.mockImplementationOnce(async () => { current = false; });
    await expect(decision.run(() => commitRewindAtMessage('sess-1', 'client-id'))).rejects.toThrow('PERMISSION_DENIED');
    expect(txCalls).toEqual([]);
    expect(remotePush).not.toHaveBeenCalled();
  });

  it('happy path: calls maker session.commitRewindFiles(userUuid, priorAsstUuid) + soft-delete + reset', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow({ contextTokens: 0, contextWindow: 0 })]);

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'sdk-msg-uuid-target',
      'sdk-msg-uuid-prior-asst',
    );
    expect(syncBackgroundCommandWorkMock).toHaveBeenCalledExactlyOnceWith(fakeSession);
    expect(syncBackgroundCommandWorkMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      commitRewindFilesMock.mock.invocationCallOrder[0]!,
    );

    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({
      sessionId: 'sess-1',
      targetCreatedAt: 3000,
      targetMessageId: 'msg-id',
      targetClientId: 'client-id',
      targetMessageUuid: 'sdk-msg-uuid-target',
      preserveMessageUuid: 'sdk-msg-uuid-prior-asst',
    });
    expect(typeof (txCall.args as { now: unknown }).now).toBe('number');
    expect(setLastAssistantTranscriptUuidMock).toHaveBeenCalledWith('sess-1', 'sdk-msg-uuid-prior-asst');
    expect(remotePush).toHaveBeenCalledExactlyOnceWith('local-db:messages:deleted', {
      sessionId: 'sess-1',
      clientId: 'client-id',
      clientIds: ['client-id', 'assistant-client-id'],
    });

    expect(result.id).toBe('sess-1');
  });

  it('requireLatestUser: SDK 副作用前发现更新的可见 user 消息 → REWIND_TARGET_NOT_LATEST,SDK 与 DB 均未执行', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([{ id: 'msg-newer' }]);

    await expect(
      commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true }),
    ).rejects.toMatchObject({ code: 'REWIND_TARGET_NOT_LATEST' });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls.length).toBe(0);
  });

  it('requireLatestUser: target 仍最新 → 标志透传进 rewind.commit 事务参数(worker 临界区内最终断言)', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true });

    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({ requireLatestUser: true });
    expect(remotePush).not.toHaveBeenCalled();
  });

  it('requireLatestUser: 目标之后仅有隐藏续跑/自动续跑/子代理 user 行时放行，有真实可见 user 行才拒', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([
      { rowid: 11, clientId: 'cont-1', content: JSON.stringify({ text: '[UI_ACTION_TRIGGER] Continue.' }), agentMeta: null },
      { rowid: 12, clientId: 'auto-1', content: '继续', agentMeta: JSON.stringify({ autoResume: true }) },
      { rowid: 13, clientId: 'question-reply:answered:q1', content: 'yes', agentMeta: null },
      { rowid: 14, clientId: 'sub-1', content: 'sub task', agentMeta: JSON.stringify({ parentUuid: 'toolu_01ABCDEF' }) },
    ]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true });
    expect(txCalls.some((c) => c.name === 'rewind.commit')).toBe(true);

    txCalls.length = 0;
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([
      { rowid: 11, clientId: 'cont-1', content: '[UI_ACTION_TRIGGER] Continue.', agentMeta: null },
      { rowid: 12, clientId: 'real-2', content: 'follow up', agentMeta: null },
    ]);
    await expect(
      commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true }),
    ).rejects.toMatchObject({ code: 'REWIND_TARGET_NOT_LATEST' });
    expect(txCalls.length).toBe(0);
  });

  it('requireLatestUser: 事务临界区内断言失败不被 warn 吞掉,以 REWIND_TARGET_NOT_LATEST 上抛', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    txMock.mockRejectedValueOnce(
      new Error('REWIND_TARGET_NOT_LATEST: newer visible user message exists'),
    );

    await expect(
      commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true }),
    ).rejects.toMatchObject({ code: 'REWIND_TARGET_NOT_LATEST' });
  });

  it('不传 requireLatestUser(Rewind 按钮路径)→ 无前置校验查询,事务参数不带守卫标志', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(
      Object.prototype.hasOwnProperty.call(txCall.args, 'requireLatestUser'),
    ).toBe(false);
  });

  it('uses target transcriptParentUuid as prior assistant anchor when DB timestamps are inverted', async () => {
    selectQueue.push([makeUserMessageRow({ createdAt: 3000 })]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow({ createdAt: 3001 })]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'sdk-msg-uuid-target',
      'sdk-msg-uuid-prior-asst',
    );
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({
      targetMessageId: 'msg-id',
      targetClientId: 'client-id',
      targetMessageUuid: 'sdk-msg-uuid-target',
      preserveMessageUuid: 'sdk-msg-uuid-prior-asst',
    });
  });

  it.each([false, true])('uses JSONL parent chain instead of stale target transcriptParentUuid (secondary=%s)', async (secondary) => {
    await writeClaudeJsonl('sdk-uuid-old', '/repo', [
      {
        type: 'assistant',
        uuid: 'real-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_real_asst', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'compact-boundary-uuid',
        parentUuid: 'real-assistant-uuid',
        sessionId: 'sdk-uuid-old',
      },
      {
        type: 'user',
        uuid: 'sdk-msg-uuid-target',
        parentUuid: 'compact-boundary-uuid',
        sessionId: 'sdk-uuid-old',
        message: { content: 'next' },
      },
    ]);
    if (secondary) {
      const configDir = process.env.CLAUDE_CONFIG_DIR!;
      readBoundClaudeConfigDirMock.mockImplementation((id) => id === 'sdk-uuid-old' ? configDir : undefined);
      const emptyHome = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-rewind-empty-home-'));
      tempDirs.push(emptyHome);
      vi.spyOn(os, 'homedir').mockReturnValue(emptyHome);
      vi.stubEnv('CLAUDE_CONFIG_DIR', undefined);
      vi.stubEnv('XDT_USER_DATA_DIR', undefined);
    }
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'sdk-msg-uuid-target',
          sdkSessionId: 'sdk-uuid-old',
          transcriptParentUuid: 'stale-db-parent-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'stale-db-parent-uuid', sdkSessionId: 'sdk-uuid-old' }),
      }),
    ]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'sdk-msg-uuid-target',
      'real-assistant-uuid',
    );
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({
      targetMessageUuid: 'sdk-msg-uuid-target',
      preserveMessageUuid: 'real-assistant-uuid',
    });
  });

  it('follows compact boundary logicalParentUuid in JSONL parent chain', async () => {
    await writeClaudeJsonl('sdk-uuid-old', '/repo', [
      {
        type: 'assistant',
        uuid: 'logical-real-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_logical_asst', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'system',
        subtype: 'compact_boundary',
        uuid: 'logical-compact-boundary-uuid',
        parentUuid: null,
        logicalParentUuid: 'logical-real-assistant-uuid',
        sessionId: 'sdk-uuid-old',
      },
      {
        type: 'user',
        uuid: 'logical-user-uuid',
        parentUuid: 'logical-compact-boundary-uuid',
        sessionId: 'sdk-uuid-old',
        message: { content: 'next' },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'logical-user-uuid',
          sdkSessionId: 'sdk-uuid-old',
          transcriptParentUuid: 'stale-db-parent-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'stale-db-parent-uuid', sdkSessionId: 'sdk-uuid-old' }),
      }),
    ]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'logical-user-uuid',
      'logical-real-assistant-uuid',
    );
  });

  it('uses DB synthetic assistant uuid as preserve anchor when JSONL resolves the real SDK uuid', async () => {
    await writeClaudeJsonl('sdk-uuid-old', '/repo', [
      {
        type: 'assistant',
        uuid: 'real-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_real_asst', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'user',
        uuid: 'sdk-msg-uuid-target',
        parentUuid: 'real-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { content: 'next' },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'sdk-msg-uuid-target',
          sdkSessionId: 'sdk-uuid-old',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({
          uuid: '4652fd61-a4df-411a-87e7-000000000001',
          requestId: 'msg_real_asst',
          sdkSessionId: 'sdk-uuid-old',
        }),
        createdAt: 3001,
      }),
    ]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'sdk-msg-uuid-target',
      'real-assistant-uuid',
    );
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({
      targetMessageUuid: 'sdk-msg-uuid-target',
      preserveMessageUuid: '4652fd61-a4df-411a-87e7-000000000001',
    });
  });

  it('does not use sourceToolAssistantUUID-only tool assistant as rewind anchor', async () => {
    await writeClaudeJsonl('sdk-uuid-old', '/repo', [
      {
        type: 'assistant',
        uuid: 'top-level-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_top_level', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'assistant',
        uuid: 'tool-assistant-uuid',
        sourceToolAssistantUUID: 'top-level-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_tool_assistant', content: [{ type: 'text', text: 'tool' }] },
      },
      {
        type: 'user',
        uuid: 'tool-user-uuid',
        parentUuid: 'tool-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { content: 'next' },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'tool-user-uuid',
          sdkSessionId: 'sdk-uuid-old',
          transcriptParentUuid: 'tool-assistant-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'top-level-assistant-uuid', sdkSessionId: 'sdk-uuid-old' }),
      }),
    ]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'tool-user-uuid',
      'top-level-assistant-uuid',
    );
  });

  it('continues through sourceToolAssistantUUID parent link on tool assistant entries', async () => {
    await writeClaudeJsonl('sdk-uuid-old', '/repo', [
      {
        type: 'assistant',
        uuid: 'real-top-level-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_real_top_level', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'assistant',
        uuid: 'tool-assistant-uuid',
        sourceToolAssistantUUID: 'real-top-level-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_tool_assistant', content: [{ type: 'text', text: 'tool' }] },
      },
      {
        type: 'user',
        uuid: 'after-tool-user-uuid',
        parentUuid: 'tool-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { content: 'next' },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'after-tool-user-uuid',
          sdkSessionId: 'sdk-uuid-old',
          transcriptParentUuid: 'stale-db-parent-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'stale-db-parent-uuid', sdkSessionId: 'sdk-uuid-old' }),
        createdAt: 3001,
      }),
    ]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'after-tool-user-uuid',
      'real-top-level-assistant-uuid',
    );
  });

  it('follows sourceToolAssistantUUID parent link on user/tool-result entries', async () => {
    await writeClaudeJsonl('sdk-uuid-old', '/repo', [
      {
        type: 'assistant',
        uuid: 'tool-result-parent-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { id: 'msg_tool_result_parent', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'user',
        uuid: 'tool-result-user-uuid',
        sourceToolAssistantUUID: 'tool-result-parent-assistant-uuid',
        sessionId: 'sdk-uuid-old',
        message: { content: [{ type: 'tool_result', tool_use_id: 'tool-use-1', content: 'ok' }] },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'tool-result-user-uuid',
          sdkSessionId: 'sdk-uuid-old',
          transcriptParentUuid: 'stale-db-parent-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'stale-db-parent-uuid', sdkSessionId: 'sdk-uuid-old' }),
      }),
    ]);
    selectQueue.push([makeSessionRow()]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'tool-result-user-uuid',
      'tool-result-parent-assistant-uuid',
    );
  });

  it('uses current live SDK session instead of copied per-message sdkSessionId', async () => {
    if (!fakeSession) throw new Error('fake session missing');
    fakeSession.sdkSessionId = 'sdk-uuid-current';
    await writeClaudeJsonl('sdk-uuid-current', '/repo', [
      {
        type: 'assistant',
        uuid: 'current-real-assistant-uuid',
        sessionId: 'sdk-uuid-current',
        message: { id: 'msg_current_asst', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'user',
        uuid: 'current-user-uuid',
        parentUuid: 'current-real-assistant-uuid',
        sessionId: 'sdk-uuid-current',
        message: { content: 'next' },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'current-user-uuid',
          sdkSessionId: 'sdk-uuid-source',
          transcriptParentUuid: 'stale-source-parent-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'stale-source-parent-uuid', sdkSessionId: 'sdk-uuid-source' }),
      }),
    ]);
    selectQueue.push([makeSessionRow({ sdkSessionId: 'sdk-uuid-current' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'current-user-uuid',
      'current-real-assistant-uuid',
    );
  });

  it('uses persisted current SDK session when live handle is still pending', async () => {
    if (!fakeSession) throw new Error('fake session missing');
    fakeSession.sdkSessionId = '<pending>';
    getSessionMetaMock.mockResolvedValueOnce({ sdkSessionId: 'sdk-uuid-current' });
    await writeClaudeJsonl('sdk-uuid-current', '/repo', [
      {
        type: 'assistant',
        uuid: 'persisted-current-assistant-uuid',
        sessionId: 'sdk-uuid-current',
        message: { id: 'msg_persisted_current_asst', content: [{ type: 'text', text: 'hi' }] },
      },
      {
        type: 'user',
        uuid: 'persisted-current-user-uuid',
        parentUuid: 'persisted-current-assistant-uuid',
        sessionId: 'sdk-uuid-current',
        message: { content: 'next' },
      },
    ]);
    selectQueue.push([
      makeUserMessageRow({
        agentMeta: JSON.stringify({
          uuid: 'persisted-current-user-uuid',
          sdkSessionId: 'sdk-uuid-source',
          transcriptParentUuid: 'stale-source-parent-uuid',
        }),
      }),
    ]);
    selectQueue.push([]);
    selectQueue.push([
      makeAssistantMessageRow({
        agentMeta: JSON.stringify({ uuid: 'stale-source-parent-uuid', sdkSessionId: 'sdk-uuid-source' }),
      }),
    ]);
    selectQueue.push([makeSessionRow({ sdkSessionId: 'sdk-uuid-current' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'persisted-current-user-uuid',
      'persisted-current-assistant-uuid',
    );
  });

  it('does not advance last assistant transcript anchor when DB tx fails (fail-closed)', async () => {
    txMock.mockImplementationOnce((name: string, args: unknown) => {
      txCalls.push({ name, args });
      return Promise.reject(new Error('tx failed'));
    });
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    await expect(
      commitRewindAtMessage('sess-1', 'client-id'),
    ).rejects.toThrow(/rewind 持久化失败/);

    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'sdk-msg-uuid-target',
      'sdk-msg-uuid-prior-asst',
    );
    expect(txCalls.some((c) => c.name === 'rewind.commit')).toBe(true);
    expect(setLastAssistantTranscriptUuidMock).not.toHaveBeenCalled();
    expect(remotePush).not.toHaveBeenCalled();
  });

  it('throws SESSION_RUNNING when session.isTurnRunning()=true; commitRewindFiles not called, no DB update', async () => {
    isTurnRunningMock.mockReturnValue(true);

    await expect(
      commitRewindAtMessage('sess-1', 'client-id'),
    ).rejects.toMatchObject({ code: 'SESSION_RUNNING' });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('throws NO_LIVE_QUERY when maker.getSession returns undefined', async () => {
    fakeSession = undefined;

    await expect(
      commitRewindAtMessage('sess-1', 'client-id'),
    ).rejects.toMatchObject({ code: 'NO_LIVE_QUERY' });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('no preceding reply: restores files, restarts the native session and carries the stopped message as handoff', async () => {
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);
    listMessagesForAgentHandoffMock.mockResolvedValue([
      { clientId: 'stopped-id', role: 'user', content: { text: '先前被停掉的问题' }, createdAt: 2000, agentMeta: null, toolUseId: null },
    ]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(listMessagesForAgentHandoffMock).toHaveBeenCalledWith('sess-1', { createdAt: 3000, rowid: 10 });
    expect(commitRewindFilesMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith('sdk-msg-uuid-target', '', { rewindsToNativeThreadStart: true });
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    const reset = (txCall.args as { nativeContextReset?: { markerContent: string } }).nativeContextReset;
    if (!reset) throw new Error('缺少 nativeContextReset');
    const marker = JSON.parse(reset.markerContent) as { handoff: string; consumed: boolean };
    expect(marker.consumed).toBe(false);
    expect(marker.handoff).toContain('先前被停掉的问题');
    expect(marker.handoff).not.toContain('hello');
    expect(setLastAssistantTranscriptUuidMock).toHaveBeenCalledWith('sess-1', undefined);
  });

  it('ignores assistant replies from a native session abandoned by a context rebuild', async () => {
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow({ createdAt: 2500 })]);
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);
    queryOneMock.mockImplementation(async (sql?: string) => ({
      cleared_at: null,
      created_at: sql?.includes('context_rebuild') ? 2800 : null,
    }));

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('sdk-msg-uuid-target', '', { rewindsToNativeThreadStart: true });
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
  });

  it('keeps rewinding after the session was closed by a previous restart (no live session, no native id)', async () => {
    fakeSession = undefined;
    selectQueue.push([{ agentKind: 'cc', sdkSessionId: null }]);
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).toMatchObject({ nativeContextReset: expect.any(Object) });
  });

  it('closes the native session for a restart inside the rehydrate close suppression', async () => {
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);
    const suppressedAtClose: boolean[] = [];
    closeSessionMock.mockImplementationOnce(async () => {
      suppressedAtClose.push(rehydrateCloseSuppression.isSuppressed('sess-1'));
      return undefined;
    });

    await commitRewindAtMessage('sess-1', 'client-id', { allowFileRestore: false });

    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    expect(suppressedAtClose).toEqual([true]);
    expect(rehydrateCloseSuppression.isSuppressed('sess-1')).toBe(false);
  });

  it('sizes the restart handoff with the window resolved for the live session route', async () => {
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);
    const kept = Array.from({ length: 6 }, (_, index) => ({
      clientId: `kept-${index}`, role: index % 2 ? 'assistant' : 'user', content: { text: `turn ${index} `.repeat(3000) },
      createdAt: 1000 + index, agentMeta: null, toolUseId: null,
    }));
    listMessagesForAgentHandoffMock.mockResolvedValue(kept);
    const route = { sdkSessionId: 'sdk-uuid-old', agentKind: 'claude-code', model: 'claude-sonnet-4-6', providerId: null };
    getSessionMetaMock.mockImplementation(async () => route);
    handoffWindow.calls = [];
    handoffWindow.next = 8_000;
    try {
      await commitRewindAtMessage('sess-1', 'client-id', { allowFileRestore: false });
    } finally {
      handoffWindow.next = undefined;
    }

    expect(handoffWindow.calls).toEqual([['sess-1', route]]);
    const reset = (txCalls.find((c) => c.name === 'rewind.commit')?.args as { nativeContextReset?: { markerContent: string } })
      .nativeContextReset;
    const options = { fromLabel: 'Claude Code', toLabel: 'Claude Code', sessionId: 'sess-1', reason: 'message-rewind' as const };
    const sized = buildHandoff(kept, { ...options, targetContextWindow: 8_000 }).handoff;
    expect(sized).not.toBe(buildHandoff(kept, { ...options, targetContextWindow: null }).handoff);
    expect(JSON.parse(reset!.markerContent).handoff).toBe(sized);
  });

  it('first message: restarts the native session with an empty handoff', async () => {
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id', { allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    const reset = (txCall?.args as { nativeContextReset?: { markerContent: string } }).nativeContextReset;
    expect(JSON.parse(reset!.markerContent)).toMatchObject({ handoff: '', consumed: false });
  });

  it('OLD message (user uuid missing) still commits, calls commitRewindFiles with empty userUuid', async () => {
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', 'sdk-msg-uuid-prior-asst');

    expect(txCalls.some((c) => c.name === 'rewind.commit')).toBe(true);
    expect(result.id).toBe('sess-1');
  });

  it('Claude Code on another computer: restores files from local savepoints and only truncates the conversation there', async () => {
    getSessionMetaMock.mockImplementation(async () => ({ sdkSessionId: 'sdk-uuid-old', agentDeviceId: 'device-b' }));
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([
      {
        commit: 'sc1', sessionId: 'sess-1', kind: 'after-edit', source: 'cindy', parentCount: 1,
        anchor: 'client-id', baselineCommit: 'base1', label: '本轮修改', time: '2026-10-06T00:00:00+08:00',
      },
    ]);
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]);
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(executeCodexFileRestorePlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'file-restore', repoRoot: '/repo', baselineCommit: 'base1' }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function), onCompensationError: expect.any(Function) }),
    );
    expect(commitRewindFilesMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', 'sdk-msg-uuid-prior-asst');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({ targetClientId: 'client-id', preserveMessageUuid: 'sdk-msg-uuid-prior-asst' });
    expect(result.id).toBe('sess-1');
  });

  it('Claude Code on another computer: previews the local savepoint plan instead of native checkpoints', async () => {
    getSessionMetaMock.mockImplementation(async () => ({ sdkSessionId: 'sdk-uuid-old', agentDeviceId: 'device-b' }));
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listSnapshotsMock.mockResolvedValueOnce([{ commit: 'sp1', sessionId: 'sess-1', kind: 'after-edit', source: 'legacy-xdt', branch: 'main', parentCount: 1, anchor: 'client-id' }]);
    gitExecMock.mockResolvedValueOnce({ stdout: '3\t1\tsrc/a.ts\n', stderr: '' });
    selectQueue.push([makeUserMessageRow()], [], [makeAssistantMessageRow()], [makeUserMessageRow()]);

    await expect(previewRewindAtMessage('sess-1', 'client-id')).resolves.toEqual({
      canRewind: true, filesChanged: ['src/a.ts'], insertions: 1, deletions: 3,
    });
    expect(previewRewindFilesMock).not.toHaveBeenCalled();
  });

  it('Claude Code on another computer: refuses a target that is no longer on the timeline', async () => {
    getSessionMetaMock.mockImplementation(async () => ({ sdkSessionId: 'sdk-uuid-old', agentDeviceId: 'device-b' }));
    selectQueue.push([makeUserMessageRow()], [], [makeAssistantMessageRow()], [makeUserMessageRow({ rowid: 99 })]);

    await expect(commitRewindAtMessage('sess-1', 'client-id')).rejects.toMatchObject({ code: 'MESSAGE_NOT_FOUND' });
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
  });

  it.each(['claude-code', 'pi'] as const)(
    '%s: rewinds to the latest steer row, including edit-last mode', async agent => {
      useFakeSession(agent);
      const steer = makeUserMessageRow({
        agentMeta: JSON.stringify({ delivery: 'steer', uuid: 'steer-uuid',
          transcriptParentUuid: 'sdk-msg-uuid-prior-asst' }),
      });
      for (const editing of [false, true]) {
        selectQueue.length = 0;
        txCalls.length = 0;
        commitRewindFilesMock.mockClear();
        commitRewindFilesMock.mockResolvedValue({ sdkSessionId: 'rewound-sdk' });
        selectQueue.push([steer]);
        if (editing) selectQueue.push([]);
        selectQueue.push([]);
        if (agent === 'claude-code') {
          selectQueue.push([makeAssistantMessageRow()]);
        } else {
          selectQueue.push([]);
          selectQueue.push([steer]);
        }
        selectQueue.push([makeSessionRow({ agentKind: agent === 'claude-code' ? 'cc' : agent })]);
        await commitRewindAtMessage('sess-1', 'client-id', editing ? { requireLatestUser: true } : undefined);
        if (agent === 'claude-code') {
          expect(commitRewindFilesMock).toHaveBeenCalledWith('steer-uuid', 'sdk-msg-uuid-prior-asst');
        } else {
          expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
        }
        expect(txCalls.find(call => call.name === 'rewind.commit')?.args).toMatchObject({
          targetClientId: 'client-id',
          targetCreatedAt: 3000,
          ...(editing ? { requireLatestUser: true } : {}),
        });
      }
    },
  );

  it('Codex: uses tail turn count and does not require prior assistant uuid', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'rollback-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([
      makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 }),
      makeUserMessageRow({ clientId: 'later-user', createdAt: 5000 }),
    ]);
    enqueueCodexClearGeneration();
    selectQueue.push([],
      [],
      [makeSessionRow({ agentKind: 'codex' })]);

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 2, rewindsToNativeThreadStart: true });
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({
      targetMessageId: 'msg-id',
      sdkSessionId: 'rollback-thread-id',
    });
    expect(setLastAssistantTranscriptUuidMock).not.toHaveBeenCalled();
    expect(result.id).toBe('sess-1');
  });

  it('Codex: passes the persisted native turn anchor before target for paginated-thread rewind (#4421)', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'fork-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      makeAssistantMessageRow({
        createdAt: 2500,
        agentMeta: JSON.stringify({
          turnCompleted: true,
          nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: 'codex-thread-old', id: 'turn-9' },
        }),
      }),
      makeUserMessageRow({ rowid: 8, clientId: 'earlier-user', createdAt: 2000 }),
    ]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, lastTurnId: 'turn-9' });
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).toMatchObject({
      sdkSessionId: 'fork-thread-id',
      nativeForkAnchorSessionMap: [['codex-thread-old', 'fork-thread-id']],
    });
  });

  it('Codex: does not request anchor remap when the thread id is unchanged (#4423)', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'codex-thread-old' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).not.toHaveProperty('nativeForkAnchorSessionMap');
  });

  it('Codex: falls back to the last model-output timestamp when no native anchor is persisted (#4421)', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'rollback-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      { role: 'error', content: '"boom"', agentMeta: null, createdAt: 2600 },
      makeAssistantMessageRow({ createdAt: 2500, agentMeta: null }),
      makeUserMessageRow({ rowid: 8, clientId: 'earlier-user', createdAt: 2000 }),
    ]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, forkAtTimestampMs: 2500 });
  });

  it('Codex: marks the native thread start when target is the first turn of the native thread (#4994)', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'rollback-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
    expect(txCalls.find((c) => c.name === 'rewind.commit')?.args).toMatchObject({
      expectedClearedAt: null,
    });
  });

  it('Codex: rechecks /clear generation before replacing the native thread (#4994)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([]);
    selectQueue.push([]);
    queryOneMock
      .mockResolvedValueOnce({ cleared_at: null, created_at: null })
      .mockResolvedValueOnce({ cleared_at: 4000, created_at: null });

    await expect(commitRewindAtMessage('sess-1', 'client-id')).rejects.toMatchObject({
      code: 'REWIND_UNSUPPORTED_HISTORY',
    });
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  const agentSwitchRow = (createdAt: number, fromAgentKind: 'cc' | 'codex', fromSdkSessionId: string) => ({
    role: 'agent_switch',
    content: JSON.stringify({ fromAgentKind, toAgentKind: fromAgentKind === 'cc' ? 'codex' : 'cc', fromSdkSessionId }),
    agentMeta: null,
    createdAt,
  });

  it('Codex: does not mark the thread start when an earlier turn has no recoverable boundary (#4994)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      { role: 'error', content: '"boom"', agentMeta: null, createdAt: 2600 },
      makeUserMessageRow({ rowid: 8, clientId: 'earlier-user', createdAt: 2000 }),
    ]);
    selectQueue.push([{ role: 'user', content: '', createdAt: 2000 }]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
  });

  it('Codex: rebuilds native context for the first turn after switching from another engine with prior history', async () => {
    useFakeSession('codex');
    listMessagesForAgentHandoffMock.mockResolvedValueOnce([
      { role: 'user', content: 'claude-side question', createdAt: 2000 },
      { role: 'assistant', content: 'claude-side reply', createdAt: 2500 },
    ]);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 9, createdAt: 2800 }]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 8 }]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex', sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).toMatchObject({
      targetClientId: 'client-id',
      nativeContextReset: expect.objectContaining({
        markerContent: expect.stringContaining('claude-side question'),
      }),
    });
  });

  it('Codex: rebuilds native context for the first turn after switching back with prior history', async () => {
    useFakeSession('codex');
    listMessagesForAgentHandoffMock.mockResolvedValueOnce([
      { role: 'user', content: 'codex earlier turn', createdAt: 2000 },
      { role: 'user', content: 'claude middle turn', createdAt: 2400 },
    ]);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 9, createdAt: 2800 }]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 7 }]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex', sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).toMatchObject({
      nativeContextReset: expect.objectContaining({
        markerContent: expect.stringContaining('claude middle turn'),
      }),
    });
  });

  it('Codex: withholds the thread-start marker when a prior switch boundary is unparseable (#4994)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 9, createdAt: 2800 }]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([{ role: 'agent_switch', content: '{not-json', agentMeta: null, createdAt: 2800 }]);
    selectQueue.push([{ role: 'agent_switch', content: '{not-json', createdAt: 2800 }]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
  });

  it('Codex: rebuilds native context when an earlier user turn precedes a switch with no fromSdkSessionId', async () => {
    useFakeSession('codex');
    listMessagesForAgentHandoffMock.mockResolvedValueOnce([
      { role: 'user', content: 'earlier user turn', createdAt: 2000 },
    ]);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 9, createdAt: 2800 }]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 8 }]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex', sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).toMatchObject({
      nativeContextReset: expect.objectContaining({
        markerContent: expect.stringContaining('earlier user turn'),
      }),
    });
  });

  it('Codex: marks the thread start when a pre-first-turn switch has no fromSdkSessionId and no earlier user turn', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'fresh-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([{ rowid: 9, createdAt: 2800 }]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([agentSwitchRow(2800, 'cc', '')]);
    selectQueue.push([agentSwitchRow(2800, 'cc', '')]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      rewindsToNativeThreadStart: true,
    });
  });

  it('Pi: executes rewind after lazy activation establishes a live session', async () => {
    fakeSession = undefined;
    await expect(
      commitRewindAtMessage('sess-1', 'client-id'),
    ).rejects.toMatchObject({ code: 'NO_LIVE_QUERY' });
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
    getSessionMock.mockClear();

    useFakeSession('pi');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'pi-session-rewound' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([]);
    selectQueue.push([
      makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 }),
      makeUserMessageRow({ clientId: 'later-user', createdAt: 5000 }),
    ]);
    selectQueue.push([makeSessionRow({ agentKind: 'pi', sdkSessionId: 'pi-session-rewound' })]);

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(getSessionMock).toHaveBeenCalledTimes(2);
    expect(getSessionMock).toHaveBeenLastCalledWith('sess-1');
    expect(commitRewindFilesMock).toHaveBeenCalledOnce();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 2 });
    expect(txCalls.find((call) => call.name === 'rewind.commit')?.args).toMatchObject({
      sessionId: 'sess-1',
      sdkSessionId: 'pi-session-rewound',
    });
    expect(result.id).toBe('sess-1');
  });

  it('drops the preview when the original anchor expires while waiting for Git', async () => {
    useFakeSession('codex');
    let current = true;
    detectCwdMock.mockImplementationOnce(async () => {
      await Promise.resolve();
      current = false;
      return { gitInstalled: false, isGitRepo: false, isInsideWorktree: false };
    });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [],
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    await expect(previewRewindAtMessage('sess-1', 'client-id', () => {
      if (!current) throw new Error('Preview anchor expired');
    })).rejects.toThrow('Preview anchor expired');
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('Codex: previews file rewind savepoints before commit (legacy numstat 方向对调)', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listSnapshotsMock.mockResolvedValueOnce([{ commit: 'sp1', sessionId: 'sess-1', kind: 'after-edit', source: 'legacy-xdt', branch: 'main', parentCount: 1, anchor: 'client-id' }]);
    gitExecMock.mockResolvedValueOnce({ stdout: '3\t1\tsrc/a.ts\n-\t-\tbin.dat\n', stderr: '' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);

    await expect(previewRewindAtMessage('sess-1', 'client-id')).resolves.toEqual({ canRewind: true, filesChanged: ['src/a.ts', 'bin.dat'], insertions: 1, deletions: 3 });
    expect(listShadowSavepointsMock).toHaveBeenCalledWith('/repo', 'sess-1');
  });

  it('Codex: previews shadow file-restore plan (numstat 不对调, untracked 新建文件删除计入)', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([
      {
        commit: 'sc1',
        sessionId: 'sess-1',
        kind: 'after-edit',
        source: 'cindy',
        parentCount: 1,
        anchor: 'client-id',
        baselineCommit: 'base1',
        label: '本轮修改',
        time: '2026-08-04T00:00:00+08:00',
      },
    ]);
    writeWorktreeTreeForPathsMock.mockResolvedValueOnce('wtree-sha');
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('--name-only')) {
        expect(Array.from(args)).toEqual(['diff', '--name-only', '--no-renames', '-z', 'base1', 'sc1']);
        return { stdout: ['src/a.ts', 'new-file.txt', ''].join('\0'), stderr: '' };
      }
      expect(Array.from(args)).toEqual([
        'diff', '--numstat', '--no-renames', '-z', 'wtree-sha', 'base1', '--',
        ':(literal)src/a.ts', ':(literal)new-file.txt',
      ]);
      return { stdout: ['2\t7\tsrc/a.ts', '0\t5\tnew-file.txt', ''].join('\0'), stderr: '' };
    });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);

    await expect(previewRewindAtMessage('sess-1', 'client-id')).resolves.toEqual({
      canRewind: true,
      filesChanged: ['src/a.ts', 'new-file.txt'],
      insertions: 2,
      deletions: 12,
    });
    expect(writeWorktreeTreeForPathsMock).toHaveBeenCalledWith('/repo', ['src/a.ts', 'new-file.txt']);
    expect(gitExecMock).toHaveBeenCalledTimes(2);
  });

  it('Codex: preview refuses file-restore when affected files are currently filtered', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([
      {
        commit: 'sc1',
        sessionId: 'sess-1',
        kind: 'after-edit',
        source: 'cindy',
        parentCount: 1,
        anchor: 'client-id',
        baselineCommit: 'base1',
        time: '2026-08-04T00:00:00+08:00',
      },
    ]);
    gitExecMock.mockImplementation(async (args: readonly string[]) => {
      if (args.includes('--name-only')) {
        return { stdout: ['big.bin', ''].join('\0'), stderr: '' };
      }
      throw new Error(`unexpected git call: ${args.join(' ')}`);
    });
    listUnprotectedPathsMock.mockResolvedValueOnce(['big.bin']);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);

    const preview = await previewRewindAtMessage('sess-1', 'client-id');

    expect(preview.canRewind).toBe(false);
    expect(preview.error).toContain('big.bin');
    expect(listUnprotectedPathsMock).toHaveBeenCalledWith('/repo', ['big.bin']);
    expect(writeWorktreeTreeForPathsMock).not.toHaveBeenCalled();
  });

  it('Codex: treats unborn Git histories as no-savepoints conversation-only rewind', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listSnapshotsMock.mockResolvedValueOnce([]);
    getHeadMock.mockRejectedValueOnce(new Error('unborn HEAD'));
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([],
      [],
      [makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(getHeadMock).not.toHaveBeenCalled();
    expect(executeCodexFileRewindPlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'conversation-only', fallbackReason: 'no-savepoints' }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function) }),
    );
    expect(executeCodexFileRestorePlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(writeWorktreeTreeForPathsMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
  });

  it('Codex commit: shadow 链被截断 → 降级 conversation-only(不做部分文件回退)', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce({
      entries: [
        {
          commit: 'sc1',
          sessionId: 'sess-1',
          kind: 'after-edit',
          source: 'cindy',
          parentCount: 1,
          anchor: 'client-id',
          baselineCommit: 'base1',
          label: '本轮修改',
          time: '2026-08-04T00:00:00+08:00',
        },
      ],
      truncated: true,
    });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([],
      [],
      [makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(executeCodexFileRewindPlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'conversation-only', fallbackReason: 'savepoint-history-truncated' }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function) }),
    );
    expect(executeCodexFileRestorePlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(writeWorktreeTreeForPathsMock).not.toHaveBeenCalled();
  });

  it('Codex: waits for pending snapshot writes before reading savepoints', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listSnapshotsMock.mockResolvedValueOnce([]);
    selectQueue.push(
      [makeUserMessageRow({ agentMeta: null })],
      [],
      [],
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );

    let release: (() => void) | undefined;
    const blocker = enqueueGitRepoWrite('/repo', () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
    );
    await waitFor(() => Boolean(release));

    const preview = previewRewindAtMessage('sess-1', 'client-id');
    await waitFor(() => detectCwdMock.mock.calls.length > 0);
    await new Promise((resolve) => setTimeout(resolve, 20));

    expect(listSnapshotsMock).not.toHaveBeenCalled();
    release?.();
    await blocker;
    await expect(preview).resolves.toEqual({
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });
    expect(listSnapshotsMock).toHaveBeenCalledOnce();
  });

  it('Codex: delegates thread rollback into the locked file rewind executor', async () => {
    useFakeSession('codex');
    const fileRewind = {
      repoRoot: '/repo', rollbackId: 'rb-1', protectRef: 'refs/xdt/pre-rollback/rb-1', rollbackCommit: 'rollback-commit', revertedCommits: [], skippedCommits: [],
    };
    executeCodexFileRewindPlanWithThreadRollbackMock.mockImplementationOnce(
      async (
        _plan: unknown,
        _sessionId: string,
        hooks: { commitThreadRollback: (execution: unknown) => Promise<unknown> },
      ) => ({
        fileRewind,
        threadRollback: await hooks.commitThreadRollback(fileRewind),
      }),
    );
    commitRewindFilesMock.mockRejectedValueOnce(new Error('thread rollback failed'));
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [
      makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 }),
    ]);
    enqueueCodexClearGeneration();
    selectQueue.push([], []);

    await expect(commitRewindAtMessage('sess-1', 'client-id')).rejects.toThrow('thread rollback failed');

    expect(executeCodexFileRewindPlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.anything(),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function), onCompensationError: expect.any(Function) }),
    );
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
  });

  it('Codex commit: shadow file-restore 计划分发给 restore 执行器', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([
      {
        commit: 'sc1',
        sessionId: 'sess-1',
        kind: 'after-edit',
        source: 'cindy',
        parentCount: 1,
        anchor: 'client-id',
        baselineCommit: 'base1',
        label: '本轮修改',
        time: '2026-08-04T00:00:00+08:00',
      },
    ]);
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'restore-thread-id' });
    selectQueue.push(
      [makeUserMessageRow({ agentMeta: null })],
      [],
      [],
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push(
      [],
      [],
      [makeSessionRow({ agentKind: 'codex' })],
    );

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(executeCodexFileRestorePlanWithThreadRollbackMock).toHaveBeenCalledTimes(1);
    expect(executeCodexFileRestorePlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({
        mode: 'file-restore',
        repoRoot: '/repo',
        baselineCommit: 'base1',
        restoreCommitsNewestFirst: [
          { commit: 'sc1', baselineCommit: 'base1', anchor: 'client-id', label: '本轮修改' },
        ],
      }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function), onCompensationError: expect.any(Function) }),
    );
    expect(executeCodexFileRewindPlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({ sdkSessionId: 'restore-thread-id' });
    expect(result.id).toBe('sess-1');
  });

  it('Codex commit keeps files when the durable journal contains a retry without a baseline', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([{
      commit: 'sc1', sessionId: 'sess-1', kind: 'after-edit', source: 'cindy', parentCount: 1,
      anchor: 'client-id', baselineCommit: 'base1', attemptId: 'old', label: 'old completed turn', time: '2026-10-26',
    }]);
    attemptJournal.read.mockResolvedValueOnce([{ id: 'old', anchor: 'client-id' }, { id: 'retry', anchor: 'client-id' }]);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([], [], [makeSessionRow({ agentKind: 'codex' })]);
    await commitRewindAtMessage('sess-1', 'client-id');
    expect(executeCodexFileRestorePlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(executeCodexFileRewindPlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'conversation-only', fallbackReason: 'savepoint-gap' }),
      'sess-1', expect.anything(),
    );
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
  });

  it('Codex commit: allowFileRestore=false skips file restore even if savepoints exist', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([
      {
        commit: 'sc1',
        sessionId: 'sess-1',
        kind: 'after-edit',
        source: 'cindy',
        parentCount: 1,
        anchor: 'client-id',
        baselineCommit: 'base1',
        label: '本轮修改',
        time: '2026-08-04T00:00:00+08:00',
      },
    ]);
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'conversation-thread-id' });
    selectQueue.push(
      [makeUserMessageRow({ agentMeta: null })],
      [],
      [],
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push(
      [],
      [],
      [makeSessionRow({ agentKind: 'codex' })],
    );

    await commitRewindAtMessage('sess-1', 'client-id', { allowFileRestore: false });

    expect(executeCodexFileRestorePlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(executeCodexFileRewindPlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(listShadowSavepointsMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
  });

  it('Codex commit: legacy file-rewind 计划仍分发给 revert 执行器', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listSnapshotsMock.mockResolvedValueOnce([
      { commit: 'sp1', sessionId: 'sess-1', kind: 'after-edit', source: 'legacy-xdt', branch: 'main', parentCount: 1, anchor: 'client-id' },
    ]);
    selectQueue.push(
      [makeUserMessageRow({ agentMeta: null })],
      [],
      [],
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push(
      [],
      [],
      [makeSessionRow({ agentKind: 'codex' })],
    );

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(executeCodexFileRewindPlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'file-rewind', revertCommitsNewestFirst: ['sp1'] }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function), onCompensationError: expect.any(Function) }),
    );
    expect(executeCodexFileRestorePlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
  });

  it('Codex commit: restore 执行器内 thread rollback 失败 → 错误传播, DB 事务不执行', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([
      {
        commit: 'sc1',
        sessionId: 'sess-1',
        kind: 'after-edit',
        source: 'cindy',
        parentCount: 1,
        anchor: 'client-id',
        baselineCommit: 'base1',
        label: '本轮修改',
        time: '2026-08-04T00:00:00+08:00',
      },
    ]);
    commitRewindFilesMock.mockRejectedValueOnce(new Error('thread rollback failed'));
    selectQueue.push(
      [makeUserMessageRow({ agentMeta: null })],
      [],
      [],
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push([], []);

    await expect(commitRewindAtMessage('sess-1', 'client-id')).rejects.toThrow('thread rollback failed');

    expect(executeCodexFileRestorePlanWithThreadRollbackMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
    expect(txCalls).toHaveLength(0);
  });
});
