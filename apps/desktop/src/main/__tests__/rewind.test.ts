/**
 * rewind.test.ts
 * ---------------------------------------------------------------------------
 * 单元测试 commitRewindAtMessage (主代码: maker-orchestration/rewind.ts):
 *   - happy path: 调 maker session.commitRewindFiles(userUuid, priorAsstUuid)
 *     + 软删 messages + 重置 sessions
 *   - SESSION_RUNNING 守卫 (session.isTurnRunning() = true)
 *   - NO_LIVE_QUERY 守卫 (maker.getSession() = undefined)
 *   - 目标之前没有可续接的回复 → 只回滚文件、关闭会话、事务清原生会话并留交接
 *   - 老消息 user uuid 缺失 → 仍调 commitRewindFiles 但 userUuid='', maker 内部跳过
 *     SDK 文件回滚, forkSession=true 在下次 send 时兜底
 *   - commitRewindFiles 抛错 → DB tx 不跑 (commitRewindFiles 内部已经 try/catch
 *     SDK 子任务, 真要抛说明业务级错误, 应当传播)
 *
 * Stage 2 C2 后: SDK 调用 (rewindFiles / close query / pendingRewindTo) 全部封装在
 * maker-core ClaudeCodeAgent.handle 里, 本测试 mock maker session 即可,
 * 不必 mock SDK Query 或 agentManager 内部状态。
 */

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

// ── mock(在被测模块 import 前 hoist) ─────────────────────────────────────

// Local rewind reuses fork's history helpers, but must not initialize the entire
// device-link host in this unit fixture (#6563 CI import hook timeout).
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
  withRehydrateCloseSuppressed: (_sessionId: string, fn: () => Promise<unknown>) => fn(),
}));

const listMessagesForAgentHandoffMock = vi.fn();
vi.mock('../localDb/ipc/messages.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../localDb/ipc/messages.js')>()),
  listMessagesForAgentHandoff: listMessagesForAgentHandoffMock,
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
  // 真实实现返回 { entries, truncated };mock 站点允许直接给数组(默认不截断),
  // 截断用例返回完整对象。
  listShadowSavepoints: async (...args: unknown[]) => {
    const value = await listShadowSavepointsMock(...args);
    return Array.isArray(value) ? { entries: value, truncated: false } : value;
  },
  listUnprotectedPaths: listUnprotectedPathsMock,
  writeWorktreeTreeForPaths: writeWorktreeTreeForPathsMock,
  // 单测里不需要真实拆块: preview 的 pathspec 数量远小于命令行上限。
  chunkPathspecArgs: (pathspecs: readonly string[]) =>
    pathspecs.length > 0 ? [Array.from(pathspecs)] : [],
}));

vi.mock('../worktree/gitExec', () => ({ gitExec: gitExecMock }));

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
  // biome-ignore lint/suspicious/noThenProperty: Drizzle query chains are intentionally thenable in this mock.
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

// Load once after the mock instances exist; cold compilation is not a per-case hook.
const { commitRewindAtMessage, previewRewindAtMessage } = await import('../maker-orchestration/rewind');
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
  // restore default fake Session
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

// ── helpers ────────────────────────────────────────────────────────────────

async function waitFor(condition: () => boolean): Promise<void> {
  for (let i = 0; i < 20; i += 1) {
    if (condition()) return;
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  throw new Error('condition was not met');
}

function enqueueCodexClearGeneration(clearedAt: number | null = null): void {
  // loadCodexRewindNativeBoundary 在原生边界查询前读 sessions.clearedAt。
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

// ── tests ──────────────────────────────────────────────────────────────────

describe('commitRewindAtMessage', () => {
  // Unit regression #9801 / xA5M: production Desktop admission and the native
  // restart path. Existing first-message cases had no admitting task to retire.
  // Closing only this approved self rewind must still commit its history once.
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

  // Unit: native completion can race owner/install revocation. Existing clear-generation
  // cases do not fence tool approval; an expired scope must leave persisted history intact.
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
    selectQueue.push([makeUserMessageRow()]);                  // target user msg
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow()]);             // prior assistants asc
    selectQueue.push([makeSessionRow({ contextTokens: 0, contextWindow: 0 })]); // post-update select

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    // 段 1: 委托 maker session 一次性做完 SDK 副作用 (rewindFiles + close + 设标记)
    expect(commitRewindFilesMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith(
      'sdk-msg-uuid-target',       // userUuid
      'sdk-msg-uuid-prior-asst',   // priorAssistantUuid
    );
    // 提交关闭旧 Query、后台命令随之终止,任务表被不带事件地清空:提交之后必须刷新
    // 「后台命令仍在工作」,否则任务列表会一直显示已不存在的命令在跑,直到下次发送。
    expect(syncBackgroundCommandWorkMock).toHaveBeenCalledExactlyOnceWith(fakeSession);
    expect(syncBackgroundCommandWorkMock.mock.invocationCallOrder[0]).toBeGreaterThan(
      commitRewindFilesMock.mock.invocationCallOrder[0]!,
    );

    // 段 2: 事务已封装为具名 tx — messages.rewind_at + sessions reset 在 worker 侧执行。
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
    expect(remotePush.mock.calls.filter(([channel]) => channel === 'local-db:messages:deleted')).toEqual([
      ['local-db:messages:deleted', {
        sessionId: 'sess-1',
        clientId: 'client-id',
        clientIds: ['client-id', 'assistant-client-id'],
      }],
    ]);

    expect(result.id).toBe('sess-1');
  });

  it('requireLatestUser: SDK 副作用前发现更新的可见 user 消息 → REWIND_TARGET_NOT_LATEST,SDK 与 DB 均未执行', async () => {
    selectQueue.push([makeUserMessageRow()]);              // target user msg
    selectQueue.push([{ id: 'msg-newer' }]);               // 前置校验:存在更新的 user 行

    await expect(
      commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true }),
    ).rejects.toMatchObject({ code: 'REWIND_TARGET_NOT_LATEST' });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls.length).toBe(0);
  });

  it('requireLatestUser: target 仍最新 → 标志透传进 rewind.commit 事务参数(worker 临界区内最终断言)', async () => {
    selectQueue.push([makeUserMessageRow()]);              // target user msg
    selectQueue.push([]);                                  // 前置校验:无更新 user 行
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow()]);         // visible assistants
    selectQueue.push([makeSessionRow()]);                  // post-update select

    await commitRewindAtMessage('sess-1', 'client-id', { requireLatestUser: true });

    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    if (!txCall) throw new Error('缺少 rewind.commit tx 调用');
    expect(txCall.args).toMatchObject({ requireLatestUser: true });
    expect(remotePush.mock.calls.filter(([channel]) => channel === 'local-db:messages:deleted')).toEqual([]);
  });

  // 测试价值：验证 requireLatestUser 前置守卫跳过隐藏续跑（[UI_ACTION_TRIGGER]、autoResume）、
  // 已答异步提问与子代理内部 user 行，允许编辑第一条可见消息重发；同时出现更新的真实可见 user 行仍拒绝；
  // 此前 targetHasNewerVisibleUserMessage 未过滤 content/agentMeta 且 .limit(1) 截断；
  // 生产入口 commitRewindAtMessage(..., { requireLatestUser: true })；最小失败输入为目标后存在隐藏续跑 user 行；tier: unit。
  it('requireLatestUser: 目标之后仅有隐藏续跑/自动续跑/子代理 user 行时放行，有真实可见 user 行才拒', async () => {
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([
      { rowid: 11, clientId: 'cont-1', content: JSON.stringify({ text: '[UI_ACTION_TRIGGER] Continue.' }), agentMeta: null },
      { rowid: 12, clientId: 'auto-1', content: '继续', agentMeta: JSON.stringify({ autoResume: true }) },
      { rowid: 13, clientId: 'question-reply:answered:q1', content: 'yes', agentMeta: null },
      { rowid: 14, clientId: 'sub-1', content: 'sub task', agentMeta: JSON.stringify({ parentUuid: 'toolu_01ABCDEF' }) },
    ]);
    selectQueue.push([]); // agent_switch 边界守卫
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
    selectQueue.push([]);                                  // 前置校验通过
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([makeUserMessageRow({ createdAt: 3000 })]); // target user msg
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow({ createdAt: 3001 })]); // prior assistant persisted after target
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

  // Standard regression: a secondary account's real transcript must also beat stale DB ancestry.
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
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
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow()]);
    selectQueue.push([makeSessionRow()]);

    // 轮 40-w4-t13:DB 事务失败必须上抛(fail-closed)—— SDK 侧 rewind 已把运行态
    // 切到新身份, 静默吞掉会让调用方误以为成功, 重启后恢复错分支(运行态与
    // 持久化分叉)。断言:reject + 不 advance anchor。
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
    // 首条消息发出就停掉、再发第二条：第二条之前没有 Claude 回复可作续接点。
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]); // target without transcript parent
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([]); // prior assistants — empty
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]); // post-update select
    listMessagesForAgentHandoffMock.mockResolvedValue([
      { clientId: 'stopped-id', role: 'user', content: { text: '先前被停掉的问题' }, createdAt: 2000, agentMeta: null, toolUseId: null },
    ]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(listMessagesForAgentHandoffMock).toHaveBeenCalledWith('sess-1', 2000, undefined, 'replay', { createdAt: 3000, rowid: 10 });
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
    // 重建后的第一条消息：重建前的 assistant 仍可见，但它的 uuid 不在当前原生会话里。
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow({ createdAt: 2500 })]); // 重建前的 assistant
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
    selectQueue.push([{ agentKind: 'cc', sdkSessionId: null }]); // 脱离会话判定
    selectQueue.push([makeUserMessageRow()]);
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([]); // prior assistants
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).toMatchObject({ nativeContextReset: expect.any(Object) });
  });

  it('first message: restarts the native session with an empty handoff', async () => {
    selectQueue.push([makeUserMessageRow({
      agentMeta: JSON.stringify({ uuid: 'sdk-msg-uuid-target', sdkSessionId: 'sdk-uuid-old' }),
    })]);
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([]); // prior assistants — empty
    selectQueue.push([makeSessionRow({ sdkSessionId: null })]);

    await commitRewindAtMessage('sess-1', 'client-id', { allowFileRestore: false });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(closeSessionMock).toHaveBeenCalledWith('sess-1');
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    const reset = (txCall?.args as { nativeContextReset?: { markerContent: string } }).nativeContextReset;
    expect(JSON.parse(reset!.markerContent)).toMatchObject({ handoff: '', consumed: false });
  });

  it('OLD message (user uuid missing) still commits, calls commitRewindFiles with empty userUuid', async () => {
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);  // target with NULL agent_meta
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow()]);                 // prior assistants
    selectQueue.push([makeSessionRow()]);                          // post-update select

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    // 老消息无 user uuid → 仍调 commitRewindFiles, 但 userUuid='' 让 maker 内部
    // 跳过 SDK 文件回滚 (forkSession=true CLI 端兜底), pendingRewindTo 仍设上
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
    selectQueue.push([makeUserMessageRow()]); // target user msg
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeAssistantMessageRow()]); // prior assistants
    selectQueue.push([makeUserMessageRow()]); // target 及之后的 user 时间线
    selectQueue.push([makeSessionRow()]); // post-update select

    const result = await commitRewindAtMessage('sess-1', 'client-id');

    expect(executeCodexFileRestorePlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'file-restore', repoRoot: '/repo', baselineCommit: 'base1' }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function), onCompensationError: expect.any(Function) }),
    );
    // 那台没有本机的文件检查点：空 userUuid 只截断对话。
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

  // Characterization of the pre-existing steer rewind path. The renderer edit
  // entry uses the same operation with requireLatestUser, and only re-sends
  // that user row. The fixture records the actual adapter arguments and DB cutoff.
  // Rule: rewind.native boundary; minimal history: head plus one consumed steer;
  // tier: unit, no live vendor process.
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
        if (editing) selectQueue.push([]); // latest visible user check
        selectQueue.push([]); // agent boundary
        if (agent === 'claude-code') {
          selectQueue.push([makeAssistantMessageRow()]);
        } else {
          selectQueue.push([steer]); // only the steer row at or after cutoff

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
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]); // target user
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([
      makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 }),
      makeUserMessageRow({ clientId: 'later-user', createdAt: 5000 }),
    ]); // Codex tail turns
    enqueueCodexClearGeneration();
    selectQueue.push([], // Codex 原生边界行(#4421):无锚点
      [], // 线程第一轮判定:时间线上 target 之前没有 user 行
      [makeSessionRow({ agentKind: 'codex' })]); // post-update select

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
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]); // target user
    selectQueue.push([]); // agent_switch 边界守卫:无边界
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]); // Codex tail turns
    enqueueCodexClearGeneration();
    selectQueue.push([
      // desc 顺序:最近的在前。上一轮 assistant 带已完成 turn 的原生锚点。
      makeAssistantMessageRow({
        createdAt: 2500,
        agentMeta: JSON.stringify({
          turnCompleted: true,
          nativeForkAnchor: { agentKind: 'codex', kind: 'turn', sdkSessionId: 'codex-thread-old', id: 'turn-9' },
        }),
      }),
      makeUserMessageRow({ rowid: 8, clientId: 'earlier-user', createdAt: 2000 }),
    ]); // Codex 原生边界行
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]); // post-update select

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, lastTurnId: 'turn-9' });
    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    // 换出新 thread:保留消息的原生锚点在同一事务里重映射到新 thread。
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
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([]);
    selectQueue.push([]); // 线程第一轮判定
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    const txCall = txCalls.find((c) => c.name === 'rewind.commit');
    expect(txCall?.args).not.toHaveProperty('nativeForkAnchorSessionMap');
  });

  it('Codex: 目标在 context_rebuild 边界之前 → REWIND_UNSUPPORTED_HISTORY,SDK 与 DB 均未执行 (#4423)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]); // target user msg
    // 边界守卫命中(context_rebuild 行 rewind_at 固定非 NULL,守卫对它豁免可见性过滤)。
    selectQueue.push([{ rowid: 11 }]);

    await expect(commitRewindAtMessage('sess-1', 'client-id')).rejects.toMatchObject({
      code: 'REWIND_UNSUPPORTED_HISTORY',
    });
    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });

  it('Codex: falls back to the last model-output timestamp when no native anchor is persisted (#4421)', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'rollback-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      // 旧数据:assistant 无 nativeForkAnchor;error 行不算真实输出。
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
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([]); // target 之前没有任何行
    selectQueue.push([]); // 时间线上也没有属于当前线程的 user 行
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
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([]); // target 之前没有任何行
    selectQueue.push([]); // 时间线上也没有属于当前线程的 user 行
    queryOneMock.mockResolvedValueOnce({ cleared_at: 4000, created_at: null });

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
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      // 上一轮失败:只有 error 行,没有锚点也没有真实输出时间。
      { role: 'error', content: '"boom"', agentMeta: null, createdAt: 2600 },
      makeUserMessageRow({ rowid: 8, clientId: 'earlier-user', createdAt: 2000 }),
    ]);
    selectQueue.push([{ role: 'user', content: '', createdAt: 2000 }]); // 时间线:当前线程已有更早的 user
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    // 不能把前面的轮次当成不存在:交给 maker-core 按「无可用边界」明确失败,而不是换空线程。
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
  });

  it('Codex: marks the thread start for the first turn after switching from another engine (#4994)', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'fresh-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      agentSwitchRow(2800, 'cc', 'claude-sdk'),
      makeAssistantMessageRow({ createdAt: 2500 }),
      makeUserMessageRow({ rowid: 8, clientId: 'claude-user', createdAt: 2000 }),
    ]);
    selectQueue.push([
      { role: 'user', content: '', createdAt: 2000 },
      agentSwitchRow(2800, 'cc', 'claude-sdk'),
    ]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', {
      tailTurnsToDrop: 1,
      rewindsToNativeThreadStart: true,
    });
    expect(txCalls.find((c) => c.name === 'rewind.commit')?.args).toMatchObject({
      sdkSessionId: 'fresh-thread-id',
    });
  });

  it('Codex: keeps earlier turns of a resumed parked thread out of the thread-start marker (#4994)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      // 切回停泊的同一条 Codex 线程;旧数据没有锚点。
      agentSwitchRow(2800, 'cc', 'claude-sdk'),
      makeUserMessageRow({ rowid: 7, clientId: 'claude-user', createdAt: 2400 }),
      agentSwitchRow(2200, 'codex', 'codex-thread-old'),
      makeAssistantMessageRow({ createdAt: 2100, agentMeta: null }),
      makeUserMessageRow({ rowid: 5, clientId: 'codex-user', createdAt: 2000 }),
    ]);
    selectQueue.push([
      { role: 'user', content: '', createdAt: 2000 },
      agentSwitchRow(2200, 'codex', 'codex-thread-old'),
      { role: 'user', content: '', createdAt: 2400 },
      agentSwitchRow(2800, 'cc', 'claude-sdk'),
    ]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
  });

  it('Codex: withholds the thread-start marker when a prior switch boundary is unparseable (#4994)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([{ role: 'agent_switch', content: '{not-json', agentMeta: null, createdAt: 2800 }]);
    selectQueue.push([{ role: 'agent_switch', content: '{not-json', createdAt: 2800 }]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
  });

  it('Codex: withholds the thread-start marker when an earlier user turn precedes a switch with no fromSdkSessionId (#4994)', async () => {
    useFakeSession('codex');
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
    selectQueue.push([]);
    selectQueue.push([makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([
      agentSwitchRow(2800, 'cc', ''),
      makeUserMessageRow({ rowid: 8, clientId: 'earlier-user', createdAt: 2000 }),
    ]);
    selectQueue.push([
      { role: 'user', content: '', createdAt: 2000 },
      agentSwitchRow(2800, 'cc', ''),
    ]);
    selectQueue.push([makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1 });
  });

  it('Codex: marks the thread start when a pre-first-turn switch has no fromSdkSessionId and no earlier user turn', async () => {
    useFakeSession('codex');
    commitRewindFilesMock.mockResolvedValueOnce({ sdkSessionId: 'fresh-thread-id' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })]);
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

  it('Codex: previews file rewind savepoints before commit (legacy numstat 方向对调)', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listSnapshotsMock.mockResolvedValueOnce([{ commit: 'sp1', sessionId: 'sess-1', kind: 'after-edit', source: 'legacy-xdt', branch: 'main', parentCount: 1, anchor: 'client-id' }]);
    gitExecMock.mockResolvedValueOnce({ stdout: '3\t1\tsrc/a.ts\n-\t-\tbin.dat\n', stderr: '' });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);

    // legacy revert 预览: numstat 是正向 diff, 回退方向的 insertions/deletions 要对调。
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
        // affected = diff(baselineCommit, after-edit commit)
        expect(Array.from(args)).toEqual(['diff', '--name-only', '--no-renames', '-z', 'base1', 'sc1']);
        return { stdout: ['src/a.ts', 'new-file.txt', ''].join('\0'), stderr: '' };
      }
      // W 树 → 基线树, 方向即回退方向。new-file.txt 是本轮新建的 untracked 文件:
      // 基线里不存在 → 记 5 行删除。
      expect(Array.from(args)).toEqual([
        'diff', '--numstat', '--no-renames', '-z', 'wtree-sha', 'base1', '--',
        ':(literal)src/a.ts', ':(literal)new-file.txt',
      ]);
      return { stdout: ['2\t7\tsrc/a.ts', '0\t5\tnew-file.txt', ''].join('\0'), stderr: '' };
    });
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);

    // 数字不对调: insertions=Σadded, deletions=Σdeleted (含 untracked 新建文件的 5 行删除)。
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
    // 受影响文件当前处于安全过滤范围:预览必须拒绝,且不把字节写进对象库。
    listUnprotectedPathsMock.mockResolvedValueOnce(['big.bin']);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);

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
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([], // Codex 原生边界行(#4421):无锚点
      [], // 线程第一轮判定:时间线上 target 之前没有 user 行
      [makeSessionRow({ agentKind: 'codex' })]);

    await commitRewindAtMessage('sess-1', 'client-id');

    expect(getHeadMock).not.toHaveBeenCalled();
    expect(executeCodexFileRewindPlanWithThreadRollbackMock).toHaveBeenCalledWith(
      expect.objectContaining({ mode: 'conversation-only', fallbackReason: 'no-savepoints' }),
      'sess-1',
      expect.objectContaining({ commitThreadRollback: expect.any(Function) }),
    );
    // conversation-only 不进 restore 执行器, 也不动任何文件相关 git 操作。
    expect(executeCodexFileRestorePlanWithThreadRollbackMock).not.toHaveBeenCalled();
    expect(writeWorktreeTreeForPathsMock).not.toHaveBeenCalled();
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
  });

  it('Codex commit: shadow 链被截断 → 降级 conversation-only(不做部分文件回退)', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    // 截断窗口内仍能看到可入选的 after-edit,但历史不完整 → 不得据此部分回退。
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
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
    enqueueCodexClearGeneration();
    selectQueue.push([], // Codex 原生边界行(#4421):无锚点
      [], // 线程第一轮判定:时间线上 target 之前没有 user 行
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
      [], // agent_switch 边界守卫:无边界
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
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [
      makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 }),
    ]);
    enqueueCodexClearGeneration();
    selectQueue.push([], []); // 无锚点 + 线程第一轮判定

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
      [], // agent_switch 边界守卫:无边界
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push(
      [], // Codex 原生边界行(#4421):无锚点
      [], // 线程第一轮判定:时间线上 target 之前没有 user 行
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

  // #7259 follow-up, unit production commit entry: the old completion must not
  // produce a file operation when the same message has an unrecorded retry.
  it('Codex commit keeps files when the durable journal contains a retry without a baseline', async () => {
    useFakeSession('codex');
    detectCwdMock.mockResolvedValueOnce({ gitInstalled: true, isGitRepo: true, repoRoot: '/repo', isInsideWorktree: false });
    listShadowSavepointsMock.mockResolvedValueOnce([{
      commit: 'sc1', sessionId: 'sess-1', kind: 'after-edit', source: 'cindy', parentCount: 1,
      anchor: 'client-id', baselineCommit: 'base1', attemptId: 'old', label: 'old completed turn', time: '2026-10-26',
    }]);
    attemptJournal.read.mockResolvedValueOnce([{ id: 'old', anchor: 'client-id' }, { id: 'retry', anchor: 'client-id' }]);
    selectQueue.push([makeUserMessageRow({ agentMeta: null })], [], [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })]);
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
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push(
      [],
      [], // 线程第一轮判定:时间线上 target 之前没有 user 行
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
      [], // agent_switch 边界守卫:无边界
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push(
      [], // Codex 原生边界行(#4421):无锚点
      [], // 线程第一轮判定:时间线上 target 之前没有 user 行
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
      [], // agent_switch 边界守卫:无边界
      [makeUserMessageRow({ clientId: 'client-id', createdAt: 3000 })],
    );
    enqueueCodexClearGeneration();
    selectQueue.push([], []); // 无锚点 + 线程第一轮判定

    await expect(commitRewindAtMessage('sess-1', 'client-id')).rejects.toThrow('thread rollback failed');

    expect(executeCodexFileRestorePlanWithThreadRollbackMock).toHaveBeenCalledTimes(1);
    expect(commitRewindFilesMock).toHaveBeenCalledWith('', '', { tailTurnsToDrop: 1, rewindsToNativeThreadStart: true });
    expect(txCalls).toHaveLength(0);
  });

  it('目标在 agent_switch 边界之前 → REWIND_UNSUPPORTED_HISTORY,SDK 与 DB 均未执行', async () => {
    selectQueue.push([makeUserMessageRow()]);   // target user msg
    selectQueue.push([{ rowid: 11 }]);   // agent_switch 边界守卫:同毫秒也按插入顺序识别

    await expect(
      commitRewindAtMessage('sess-1', 'client-id'),
    ).rejects.toMatchObject({ code: 'REWIND_UNSUPPORTED_HISTORY' });

    expect(commitRewindFilesMock).not.toHaveBeenCalled();
    expect(txCalls).toHaveLength(0);
  });
});
