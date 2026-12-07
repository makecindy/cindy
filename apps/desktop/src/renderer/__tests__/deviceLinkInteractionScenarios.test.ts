/**
 * deviceLinkInteractionScenarios.test.ts —— device-link「控制端交互往返」端到端集成(Tier 1)。
 * ---------------------------------------------------------------------------
 * 锁住「在远程会话上操作 agent 的交互特性」这条往返链路(过去要两台真机手测):
 *   被控端产生 interaction(permission / plan_review / ask_user_question)→ 经 push 推给
 *   控制端 → 控制端置 pending 卡片 → 用户响应 → `makerApiFor(sessionId).resolveInteraction`
 *   **按会话来源隧道**回被控端(`maker:resolve-interaction`)。
 *
 * 范式同 deviceLinkControllerScenarios:真实 makerChatStore + remoteProjectsStore +
 * makerTransport + initGlobalListeners,只在 `window.electronAPI.deviceLink.{invoke,onRemotePush}`
 * 注入忠实 FakeHost。node 环境,不引 RTL。
 *
 * 覆盖:permission allow/deny、plan approve(behavior=allow + editedPlan)/reject(deny + reason)、
 * ask(answers)、interaction-dismissed 清 pending、多请求并存、以及**本机会话零回归**
 * (未注册 origin → resolve 走本机 IPC,不经隧道)。
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { sharedTaskHostPeer } from '@cindy/device-link';
import { isRemoteSessionSticky } from '@/lib/makerTransport';
import { bindSharedTaskPushOwner, resetRemoteDataOwnerPushFence } from '@/lib/remoteDataOwnerPushFence';

import type { Session } from '@/lib/ccAgent.types';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

vi.mock('@/lib/messageService', () => ({
  list: vi.fn(async () => []),
  around: vi.fn(async () => []),
  create: vi.fn(async () => ({}) as unknown),
  updateContent: vi.fn(async () => ({}) as unknown),
}));
vi.mock('@/lib/sessionService', () => ({
  get: vi.fn(async () => {
    throw new Error('[NOT_FOUND] Session 不存在');
  }),
  update: vi.fn(async () => ({})),
  touchUserSend: vi.fn(async () => ({})),
}));
vi.mock('@/lib/sessionsBus', () => ({ emitPatch: vi.fn() }));
vi.mock('@/lib/userPromptStore', () => ({ getUserPrompt: () => '' }));
vi.mock('@/lib/imageRef', () => ({
  parseUserContent: vi.fn((c: string) => ({ text: c, images: [], files: [] })),
  stringifyUserContent: vi.fn((text: string) => text),
}));
vi.mock('@/lib/composerDraftStore', () => ({
  saveDraft: vi.fn(),
  setRemoteOptimisticAttachmentUrls: vi.fn(),
  plainTextToTiptapDoc: (s: string) => ({
    type: 'doc',
    content: [{ type: 'paragraph', content: [{ type: 'text', text: s }] }],
  }),
}));

import { makerChatStore } from '@/lib/makerChatStore';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import * as messageService from '@/lib/messageService';
import { getIssueConfirmDraft, saveIssueConfirmDraft } from '@/lib/issueConfirmDraftStore';

const TEST_OWNER_STAMP = { dataOwnerId: 'test-owner', ownerGeneration: 0 } as const;
type RemotePush = {
  deviceId: string;
  channel: string;
  payload: unknown;
  ownerStamp?: typeof TEST_OWNER_STAMP;
};
type ResolveCall = { requestId: string; decision: Record<string, unknown> };

/** 被控端内存替身:转发 interaction push,记录 resolve-interaction,并提供挂起交互快照。 */
function makeFakeHost(deviceId: string) {
  let pushCb: ((p: RemotePush) => void) | null = null;
  const resolved: ResolveCall[] = [];
  // 被控端「当前挂起交互」快照(maker:get-pending-interactions 返回它)。
  const pending = new Map<
    string,
    Array<{ request: Record<string, unknown>; persistId?: string }>
  >();

  const invoke = vi.fn(async (_d: string, channel: string, args: unknown[]) => {
    switch (channel) {
      case 'maker:resolve-interaction':
        resolved.push({
          requestId: args[0] as string,
          decision: args[1] as Record<string, unknown>,
        });
        return { accepted: true };
      case 'maker:get-pending-interactions':
        return pending.get(args[0] as string) ?? [];
      case 'local-db:messages:list':
        return [];
      case 'local-db:sessions:get':
        return { agentKind: 'cc', remoteHostId: null, sdkSessionId: null, fastMode: false };
      default:
        return null;
    }
  });

  return {
    deviceId,
    invoke,
    resolved,
    /** 被控端「已挂起」一条交互(不发 live push)—— 模拟控制端窗口在交互之后才打开的场景。 */
    seedPending(sessionId: string, request: Record<string, unknown>, persistId?: string): void {
      const arr = pending.get(sessionId) ?? [];
      arr.push({ request, persistId });
      pending.set(sessionId, arr);
    },
    clearPending(sessionId: string): void {
      pending.delete(sessionId);
    },
    registerPush(cb: (p: RemotePush) => void): () => void {
      pushCb = (push) => cb({ ...push, ownerStamp: push.ownerStamp ?? TEST_OWNER_STAMP });
      return () => {
        pushCb = null;
      };
    },
    /** 被控端产生 interaction → 推 maker:interaction-request(payload 形状对齐 main 广播)。 */
    hostInteraction(sessionId: string, request: Record<string, unknown>, persistId?: string): void {
      pushCb?.({
        deviceId,
        channel: 'maker:interaction-request',
        payload: { sessionId, request, persistId },
      });
    },
    /**
     * 被控端撤回 interaction → 推 maker:interaction-dismissed。
     * reason==='resolved'(被某端答了)时 main 会带上 decision(ask answers / plan behavior+reason),
     * 让对端 live 渲染「已回答」卡片;真·放弃(timeout / mode_changed / session_closed)不带。
     */
    hostDismiss(
      sessionId: string,
      requestId: string,
      reason = 'session_closed',
      decision?: unknown,
    ): void {
      pushCb?.({
        deviceId,
        channel: 'maker:interaction-dismissed',
        payload: { sessionId, requestId, reason, ...(decision !== undefined ? { decision } : {}) },
      });
    },
  };
}

type FakeHost = ReturnType<typeof makeFakeHost>;

/** window.electronAPI 桩:maker.* 本机响应通道用 vi.fn(校验「本机会话不经隧道」),deviceLink 接 FakeHost。 */
function stubElectronApi(host: FakeHost) {
  const fanOut = () => () => () => {};
  const localResolveInteraction = vi.fn(async () => ({ accepted: true }));
  const localSetPermissionMode = vi.fn(async () => {});
  const localSetFastMode = vi.fn(async () => {});
  const localGetPendingInteractions = vi.fn(
    async () =>
      [] as Array<{
        request: { kind: string; requestId: string; [key: string]: unknown };
        persistId?: string;
      }>,
  );
  (globalThis as { window?: unknown }).window = {
    electronAPI: {
      maker: {
        onEvent: fanOut(),
        onStatusChanged: fanOut(),
        onInputProjection: fanOut(),
        onInteractionRequest: fanOut(),
        onInteractionDismissed: fanOut(),
        resolveInteraction: localResolveInteraction,
        setPermissionMode: localSetPermissionMode,
        setFastMode: localSetFastMode,
        getPendingInteractions: localGetPendingInteractions,
        input: { getProjection: vi.fn(async (s: string) => emptyProjection(s)) },
      },
      localDb: { messages: { onCreated: fanOut() } },
      onUsageMessageTurnCost: fanOut(),
      deviceLink: {
        invoke: host.invoke,
        onRemotePush: (cb: (p: RemotePush) => void) => host.registerPush(cb),
        onStatusChanged: fanOut(),
        onPresenceChanged: fanOut(),
      },
    },
  };
  return {
    localResolveInteraction,
    localSetPermissionMode,
    localSetFastMode,
    localGetPendingInteractions,
  };
}

function emptyProjection(sessionId: string) {
  return {
    sessionId,
    pendingQueue: [],
    steeringQueueClientIds: [],
    queuePaused: false,
    queueExpanded: false,
    queueInteractionLocks: [],
    queueEditLocks: [],
    queueAbortPending: false,
    error: null,
    recovery: null,
    errorRetryText: null,
  };
}

// 单测里的宏任务刷新。fake timers 生效时改为推进 0ms（真实 setTimeout 在那
// 种模式下永不回调），否则退回真实 setTimeout(0)，这样同一份测试代码在两种
// 计时模式下都能用。
const flush = async () => {
  if (vi.isFakeTimers()) await vi.advanceTimersByTimeAsync(0);
  else await new Promise((r) => setTimeout(r, 0));
};
// permissionResponseInFlight 的防重窗口是 500ms，跨过它才能把「读完第二张卡
// 再批」当成一次新的用户手势而不是双击。用 fake timers 推进真实时间是不必
// 要的：engine 的 test-hygiene 门不允许单测里出现 ≥100ms 的真实等待。
const PERMISSION_GUARD_ADVANCE_MS = 560;

// Execute the hook's real edit callback with the real store and transport,
// without mounting unrelated hook effects or starting Electron.
function planEditor(sessionId: string) {
  const source = readFileSync(resolve(__dirname, '../hooks/useCCAgentChat.ts'), 'utf8');
  const ast = ts.createSourceFile('hook.ts', source, ts.ScriptTarget.ES2022, true);
  let callback = '';
  function visit(node: ts.Node): void {
    if (ts.isVariableDeclaration(node) && node.name.getText(ast) === 'updatePlanContent'
      && node.initializer && ts.isCallExpression(node.initializer)) {
      callback = node.initializer.arguments[0].getText(ast);
    }
    ts.forEachChild(node, visit);
  }
  visit(ast);
  if (!callback) throw new Error('Plan edit callback missing');
  const compiled = ts.transpileModule(`return (${callback});`, {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function('sessionId', 'makerChatStore', 'isRemoteSessionSticky', 'planWriteTimerRef', 'log', compiled)(
    sessionId, makerChatStore, isRemoteSessionSticky, { current: null }, { error: vi.fn() },
  ) as (requestId: string, path: string, content: string) => void;
}
const DEVICE_ID = 'dev-int-scn';
let n = 0;
const sid = () => `int-scn-${n++}`;

let host: FakeHost;
let local: ReturnType<typeof stubElectronApi>;

/** 注册一个远程会话(getSessionDeviceId 命中 → makerApiFor 走隧道)。 */
function openRemoteSession(): string {
  const s = sid();
  remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: s } as Session]);
  return s;
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setDataOwnerGeneration(TEST_OWNER_STAMP.dataOwnerId, TEST_OWNER_STAMP.ownerGeneration);
  host = makeFakeHost(DEVICE_ID);
  local = stubElectronApi(host);
  makerChatStore.initGlobalListeners();
});

afterEach(() => {
  // 用例里开了 fake timers 的（防重 guard 窗口那几条）必须在这里兜底还原，
  // 否则一次失败就会把假时钟泄漏给后面的用例。
  vi.useRealTimers();
  makerChatStore.__teardownGlobalListeners();
  resetRemoteDataOwnerPushFence();
  remoteProjectsStore.clear();
  delete (globalThis as { window?: unknown }).window;
  vi.clearAllMocks();
  dataOwnerTesting.reset();
});

describe('device-link 远程交互往返 — permission', () => {
  it('远程确认失败只重查当前请求，不影响同一被控端的另一条确认', async () => {
    const failedSession = sid();
    const healthySession = sid();
    remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Mac A', [{ id: failedSession }, { id: healthySession }] as Session[]);
    const request = { kind: 'permission', requestId: 'failed-receipt', toolName: 'Read', input: {} };
    host.seedPending(failedSession, request);
    host.hostInteraction(failedSession, request);
    host.hostInteraction(healthySession, { ...request, requestId: 'healthy-receipt' });
    host.invoke.mockRejectedValueOnce(new Error('receipt lost'));
    makerChatStore.respondToPermission(failedSession, { behavior: 'allow' });
    makerChatStore.respondToPermission(healthySession, { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(failedSession).pendingPermission).toMatchObject({ submitting: false, submissionFailed: true });
    expect(makerChatStore.getSnapshot(healthySession).pendingPermission).toBeNull();
    expect(host.resolved.map((call) => call.requestId)).toEqual(['healthy-receipt']);
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'maker:get-pending-interactions', [failedSession]);
    expect(local.localResolveInteraction).not.toHaveBeenCalled();
    expect(local.localGetPendingInteractions).not.toHaveBeenCalled();
  });

  it('切换数据归属后，旧的确认回包不得修改当前卡片', async () => {
    const s = openRemoteSession();
    let resolveReceipt!: (value: { accepted: boolean }) => void;
    host.invoke.mockReturnValueOnce(new Promise((resolve) => { resolveReceipt = resolve; }));
    host.hostInteraction(s, { kind: 'permission', requestId: 'old-owner', toolName: 'Read', input: {} });
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    const pending = makerChatStore.getSnapshot(s).pendingPermission;
    setDataOwnerGeneration('new-owner', 1);
    resolveReceipt({ accepted: true });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBe(pending);
  });

  it('被控端 permission 请求 → 控制端置 pendingPermission → allow 经隧道回传', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'perm-1',
      toolName: 'Bash',
      input: { command: 'ls' },
    });
    await flush();

    const pending = makerChatStore.getSnapshot(s).pendingPermission;
    expect(pending?.requestId).toBe('perm-1');
    expect(pending?.toolName).toBe('Bash');

    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();

    // 经隧道回被控端(不走本机 IPC)。
    expect(host.resolved).toHaveLength(1);
    expect(host.resolved[0].requestId).toBe('perm-1');
    expect(host.resolved[0].decision).toMatchObject({ kind: 'permission', behavior: 'allow' });
    expect(local.localResolveInteraction).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
  });

  it('同一会话并行 permission 按 FIFO 展示和回传,不会丢掉先到的请求', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'parallel-first',
      toolName: 'Read',
      input: { file_path: '/outside/first.md' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'parallel-second',
      toolName: 'Read',
      input: { file_path: '/outside/second.md' },
    });
    await flush();

    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('parallel-first');

    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved[0]?.requestId).toBe('parallel-first');
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('parallel-second');

    // 这是两次独立的用户手势(读完第二张卡再批):必须等防重窗口结束,
    // 否则第二次响应会被当作双击重复输入挡下。
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual([
      'parallel-first',
      'parallel-second',
    ]);
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
  });

  it('duplicate permission response cannot authorize the promoted queue head', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'duplicate-first',
      toolName: 'Read',
      input: { file_path: '/first.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'duplicate-second',
      toolName: 'Read',
      input: { file_path: '/second.txt' },
    });
    await flush();

    // Two synchronous approval commands model a double-click / key repeat.
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    makerChatStore.respondToPermission(s, { behavior: 'deny', message: 'duplicate' });
    await flush();

    expect(host.resolved.map((item) => item.requestId)).toEqual(['duplicate-first']);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('duplicate-second');
  });

  it('双击第二击在 IPC 已 settle 后到达也不能误批推广后的新卡', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'async-double-first',
      toolName: 'Read',
      input: { file_path: '/first.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'async-double-second',
      toolName: 'Read',
      input: { file_path: '/second.txt' },
    });
    await flush();

    // 第一次点击:IPC 同步 handler 让 Promise 很快 settle(guard 已释放前
    // 的窗口由防重窗口覆盖)。第二次点击在 IPC settle 之后、防重窗口之内到达。
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush(); // 此刻 IPC 已 settle,但 guard 仍应保持(窗口未结束)
    makerChatStore.respondToPermission(s, { behavior: 'deny', message: 'double-click' });
    await flush();

    // 第二次输入被防重窗口挡下,只能批掉第一张卡,第二张卡仍挂起。
    expect(host.resolved.map((item) => item.requestId)).toEqual(['async-double-first']);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('async-double-second');

    // 防重窗口结束后,用户对新卡的正常批准仍可进行。
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual([
      'async-double-first',
      'async-double-second',
    ]);
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
  });

  it('dismissal 重新武装防重 guard:窗口内 A 的迟到输入不误批 B,窗口结束后 B 可正常响应', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'dismiss-guard-a',
      toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'dismiss-guard-b',
      toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    await flush();

    // 本端提交 A 后回程丢失,另一控制端解决 A → 被控端广播 dismissal 推进到 B。
    // main 在 resolve A 时同步广播 dismissal;若此刻清除 guard,双击第二击会
    // 读到刚推广的 B 并误批(security P1)。正确语义:重新武装窗口 —— 窗口内
    // A 的迟到输入仍被挡下,窗口结束后 B 的真实响应不受旧 RPC 阻塞。
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    host.hostDismiss(s, 'dismiss-guard-a', 'resolved', { behavior: 'allow' });
    await flush();

    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('dismiss-guard-b');

    // 窗口未结束(300ms):A 的迟到输入不得误批 B。
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual(['dismiss-guard-a']);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('dismiss-guard-b');

    // 窗口结束后:用户对 B 的真实响应送达(不等旧 RPC ~30s 超时)。
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual([
      'dismiss-guard-a',
      'dismiss-guard-b',
    ]);
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
  });

  it('失败回执在 A 撤回后到达时保留防重窗口，不误批已晋升的 B', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'rejected-dismissed-a',
      toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'rejected-dismissed-b',
      toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    await flush();

    let rejectReceipt!: (reason: Error) => void;
    host.invoke.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectReceipt = reject; }));
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();

    // Another controller resolves A, promoting B while A's invoke is pending.
    host.hostDismiss(s, 'rejected-dismissed-a', 'resolved', { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('rejected-dismissed-b');

    // A's delayed rejection must not release the guard protecting the promoted card.
    rejectReceipt(new Error('late receipt failure'));
    await flush();
    makerChatStore.respondToPermission(s, { behavior: 'deny', message: 'duplicate A input' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).not.toContain('rejected-dismissed-b');
    expect(makerChatStore.getSnapshot(s).pendingPermission).toMatchObject({
      requestId: 'rejected-dismissed-b',
      submitting: false,
    });

    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toContain('rejected-dismissed-b');
  });

  it('only the dismissed request can rearm an ordinary permission guard', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    let resolveA!: (value: { accepted: boolean }) => void;
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'guard-owner-a',
      toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'guard-queued-c',
      toolName: 'Read',
      input: { file_path: '/c.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'independent-app-b',
      toolName: 'MCP App: save',
      input: {},
      metadata: {
        mcpApp: { clientId: 'planner', serverId: 'custom', title: 'Planner', scope: 'once' },
      },
    });
    await flush();

    host.invoke.mockReturnValueOnce(new Promise((resolve) => { resolveA = resolve; }));
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();

    // B is independent of the ordinary FIFO. Its dismissal must not start a
    // timer that expires A's guard before A itself is dismissed.
    host.hostDismiss(s, 'independent-app-b', 'resolved', { behavior: 'allow' });
    await flush();
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);

    host.hostDismiss(s, 'guard-owner-a', 'resolved', { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('guard-queued-c');

    // A's dismissal owns a fresh 500ms window; duplicate input cannot approve C.
    makerChatStore.respondToPermission(s, { behavior: 'deny', message: 'late A input' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).not.toContain('guard-queued-c');
    expect(makerChatStore.getSnapshot(s).pendingPermission).toMatchObject({
      requestId: 'guard-queued-c',
      submitting: false,
    });

    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toContain('guard-queued-c');

    // The original in-flight response can settle after C without disturbing C.
    resolveA({ accepted: true });
    await flush();
  });

  it('releases an in-flight permission guard when Stop clears the card without a dismissal window', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    const request = {
      kind: 'permission',
      requestId: 'stop-cleared-guard',
      toolName: 'Read',
      input: { file_path: '/retry.txt' },
    };
    host.hostInteraction(s, request);
    await flush();

    let rejectReceipt!: (reason: Error) => void;
    host.invoke.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectReceipt = reject; }));
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();

    // Stop clears the local card but does not emit a permission dismissal.
    makerChatStore.stopSession(s);
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
    rejectReceipt(new Error('link dropped before host received the decision'));
    await flush();

    // The host still has A pending. Reconnect reconciliation must restore it,
    // and its retry must not be blocked by an unbounded reservation left by Stop.
    host.seedPending(s, request);
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('stop-cleared-guard');
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toContain('stop-cleared-guard');
  });

  it('permission deny 同样经隧道回传 behavior=deny', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'perm-2',
      toolName: 'Write',
      input: {},
    });
    await flush();
    makerChatStore.respondToPermission(s, { behavior: 'deny', message: '不允许' });
    await flush();
    expect(host.resolved[0]).toMatchObject({
      requestId: 'perm-2',
      decision: { kind: 'permission', behavior: 'deny', reason: '不允许' },
    });
  });

  it('authoritative permission snapshot replaces a stale displayed request after reconnect', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'stale-permission',
      toolName: 'Read',
      input: { file_path: '/stale.txt' },
    });
    await flush();

    // The renderer missed the dismissal for A. The host snapshot is now the
    // source of truth and contains only B, which must become the visible head.
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'fresh-permission',
      toolName: 'Read',
      input: { file_path: '/fresh.txt' },
    });
    await makerChatStore.reconcilePendingInteractions(s);

    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('fresh-permission');
    expect(makerChatStore.getSnapshot(s).pendingPermissionQueue).toEqual([]);
  });

  it('reconnect snapshot keeps MCP-app permissions out of the ordinary FIFO', async () => {
    const s = openRemoteSession();
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'app-snapshot-permission',
      toolName: 'MCP App: save',
      input: {},
      metadata: {
        mcpApp: { clientId: 'planner', serverId: 'custom', title: 'Planner', scope: 'once' },
      },
    });
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'model-snapshot-permission',
      toolName: 'Bash',
      input: { command: 'ls' },
    });
    await makerChatStore.reconcilePendingInteractions(s);

    // The app card must live in its own panel, not in the ordinary FIFO that
    // its receipt path never clears.
    const state = makerChatStore.getSnapshot(s);
    expect(state.pendingPermission?.requestId).toBe('model-snapshot-permission');
    expect(state.pendingPermissionQueue).toEqual([]);
    expect(state.pendingAppPermissions?.map((permission) => permission.requestId))
      .toEqual(['app-snapshot-permission']);

    makerChatStore.respondToPermission(s, { behavior: 'allow' }, 'app-snapshot-permission');
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAppPermissions).toEqual([]);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('model-snapshot-permission');
  });

  it('reconnect snapshot keeps the IM source and the Auto-review reason', async () => {
    const s = openRemoteSession();
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'snapshot-metadata',
      toolName: 'Bash',
      input: { command: 'ls' },
      metadata: {
        imSourceDescription: 'Telegram · 开发群',
        autoReviewUnavailable: true,
        autoReviewReason: 'The review gateway quota is exhausted.',
      },
    });
    await makerChatStore.reconcilePendingInteractions(s);

    // A later same-id live dispatch is deduped, so the snapshot is the only
    // chance to preserve these user-visible fields.
    expect(makerChatStore.getSnapshot(s).pendingPermission).toMatchObject({
      requestId: 'snapshot-metadata',
      sourceDescription: 'Telegram · 开发群',
      autoReviewUnavailable: true,
      autoReviewReason: 'The review gateway quota is exhausted.',
    });
  });

  // Bug #3101: a metadata-light reconnect snapshot can precede the full live app request.
  // Existing live request coverage starts from complete metadata and missed same-id enrichment.
  // Minimal failure: snapshot has only mcpApp metadata; later live request carries IM source and Auto-review reason.
  // tier: integration; real makerChatStore + device-link fake host + permission response wire.
  it('enriches a pending app permission from the later same-id live request without reopening submission', async () => {
    const s = openRemoteSession();
    const appRequest = (metadata: Record<string, unknown>) => ({
      kind: 'permission',
      requestId: 'app-metadata-race',
      toolName: 'MCP App: save',
      input: { draft: true },
      metadata,
    });
    const app = { clientId: 'planner', serverId: 'custom', title: 'Planner', scope: 'once' };
    host.seedPending(s, appRequest({ mcpApp: app }));
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingAppPermissions?.[0]).toMatchObject({
      requestId: 'app-metadata-race',
      mcpApp: app,
    });

    // A decision already in flight must stay submitted while metadata is enriched.
    host.invoke.mockReturnValueOnce(new Promise(() => {}));
    makerChatStore.respondToPermission(s, { behavior: 'allow' }, 'app-metadata-race');
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAppPermissions?.[0]?.submitting).toBe(true);

    host.hostInteraction(s, appRequest({
      mcpApp: app,
      imSourceDescription: 'Telegram · 开发群',
      autoReviewUnavailable: true,
      autoReviewReason: 'Auto-review quota is exhausted.',
    }));
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAppPermissions?.[0]).toMatchObject({
      requestId: 'app-metadata-race',
      sourceDescription: 'Telegram · 开发群',
      autoReviewUnavailable: true,
      autoReviewReason: 'Auto-review quota is exhausted.',
      submitting: true,
    });
  });

  it('reconnect snapshot preserves the displayed FIFO order instead of the host list order', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'fifo-head-a',
      toolName: 'Read',
      input: { file_path: '/fifo-a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'fifo-tail-b',
      toolName: 'Read',
      input: { file_path: '/fifo-b.txt' },
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('fifo-head-a');

    // The Host lists ordinary requests before bridge requests, so its snapshot
    // can be reversed while both requests are still pending.
    host.clearPending(s);
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'fifo-tail-b',
      toolName: 'Read',
      input: { file_path: '/fifo-b.txt' },
    });
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'fifo-head-a',
      toolName: 'Read',
      input: { file_path: '/fifo-a.txt' },
    });
    await makerChatStore.reconcilePendingInteractions(s);

    // Reordering would move the already-submitting A to the tail; if its
    // receipt then failed, it would promote back as an unanswerable head.
    const state = makerChatStore.getSnapshot(s);
    expect(state.pendingPermission?.requestId).toBe('fifo-head-a');
    expect(state.pendingPermissionQueue.map((permission) => permission.requestId))
      .toEqual(['fifo-tail-b']);
  });

  it('reconnect snapshot expires the guard of a removed app request within the gesture window', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    const appRequest = (requestId: string) => ({
      kind: 'permission',
      requestId,
      toolName: 'MCP App: save',
      input: {},
      metadata: {
        mcpApp: { clientId: 'planner', serverId: 'custom', title: 'Planner', scope: 'once' },
      },
    });
    host.hostInteraction(s, appRequest('app-guard-a'));
    host.hostInteraction(s, appRequest('app-guard-b'));
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAppPermissions?.map((p) => p.requestId))
      .toEqual(['app-guard-a', 'app-guard-b']);

    // A's receipt is lost while the Host has already answered A. B remains, so
    // the guard must expire on the short dedupe window, not the 15s receipt
    // timeout (app requests never appear in the ordinary FIFO).
    host.invoke.mockReturnValueOnce(new Promise(() => {}));
    makerChatStore.respondToPermission(s, { behavior: 'allow' }, 'app-guard-a');
    await flush();
    host.clearPending(s);
    host.seedPending(s, appRequest('app-guard-b'));
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingAppPermissions?.map((p) => p.requestId))
      .toEqual(['app-guard-b']);

    makerChatStore.respondToPermission(s, { behavior: 'allow' }, 'app-guard-b');
    await flush();
    expect(host.resolved).toEqual([]);

    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' }, 'app-guard-b');
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual(['app-guard-b']);
  });

  it('A 的迟到失败回执不清除 B 的防重 guard', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'late-failure-a',
      toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'late-failure-b',
      toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'late-failure-c',
      toolName: 'Read',
      input: { file_path: '/c.txt' },
    });
    await flush();

    // A's receipt stays unresolved while another controller dismisses A and
    // promotes B.
    let rejectA!: (error: Error) => void;
    host.invoke.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectA = reject; }));
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    host.hostDismiss(s, 'late-failure-a', 'resolved', { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('late-failure-b');

    // The dismissal window for A expires; the user then answers B.
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    let resolveB!: (value: { accepted: boolean }) => void;
    host.invoke.mockReturnValueOnce(new Promise((resolve) => { resolveB = resolve; }));
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved).toEqual([]);

    // A's invoke finally rejects. It owns neither B's in-flight entry nor its
    // dedupe window, so B's guard must stay armed.
    rejectA(new Error('late rejection'));
    await flush();

    // B is resolved by another controller and C is promoted. A late or
    // repeated approval gesture must not approve C inside the window.
    host.hostDismiss(s, 'late-failure-b', 'resolved', { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('late-failure-c');
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved).toEqual([]);

    // After the window, C remains actionable.
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual(['late-failure-c']);
    resolveB({ accepted: true });
    await flush();
  });

  it('reconnect snapshot A-B rearm guard: A delayed input does not approve B, then B actionable', async () => {
    vi.useFakeTimers();
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'reconnect-guard-a',
      toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    await flush();

    // A is in flight: the response guard is armed for the session.
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual(['reconnect-guard-a']);

    // Reconnect: the authoritative snapshot replaces A with B. The stale
    // displayed request must be dropped and B promoted.
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'reconnect-guard-b',
      toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    await makerChatStore.reconcilePendingInteractions(s);
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('reconnect-guard-b');

    // Within the gesture window, A's delayed double-click must NOT approve B.
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual(['reconnect-guard-a']);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('reconnect-guard-b');
    expect(makerChatStore.getSnapshot(s).pendingPermission?.submitting).toBeFalsy();

    // After the window, B's real response is delivered.
    await vi.advanceTimersByTimeAsync(PERMISSION_GUARD_ADVANCE_MS);
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(host.resolved.map((item) => item.requestId)).toEqual([
      'reconnect-guard-a',
      'reconnect-guard-b',
    ]);
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
  });
});

  it('accepted=false 时同样推进权限队列，不把 B 留在隐藏队列里', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'reject-guard-a', toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'reject-guard-b', toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('reject-guard-a');
    expect(makerChatStore.getSnapshot(s).pendingPermissionQueue.map((i) => i.requestId))
      .toEqual(['reject-guard-b']);

    // Host 认为 A 已被别的控制端解决或已超时，因此不收 A 的回执。
    host.invoke.mockResolvedValueOnce({ accepted: false });
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();

    // B 必须被提上来：轻量 UI 只读 pendingPermission，把它留在队列里会永远隐藏。
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('reject-guard-b');
    expect(makerChatStore.getSnapshot(s).pendingPermissionQueue).toEqual([]);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.submitting).toBeFalsy();
  });

  it('提交中到达的并行请求排到队尾，A 的失败回执仍把 A 留在队首可重试', async () => {
    const s = openRemoteSession();
    let rejectReceipt!: (error: Error) => void;
    host.invoke.mockReturnValueOnce(new Promise((_resolve, reject) => { rejectReceipt = reject; }));
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'superseded-head-a', toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('superseded-head-a');

    // 用户对 A 作答、回执尚未落地：A 处于 submitting。
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.submitting).toBe(true);

    // 并行请求 B 这时到达：A 的回执竞赛还没分出胜负，Host 的 pending map 里 A
    // 与 B 同时存在，所以 B 只能排到队尾，不能顶替 A —— 用 B 覆盖队首后，A 的
    // 失败回执会在对账前因队首不匹配直接返回，Host 仍在等的 A 就从控制端消失。
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'superseding-b', toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('superseded-head-a');
    expect(makerChatStore.getSnapshot(s).pendingPermissionQueue.map((i) => i.requestId))
      .toEqual(['superseding-b']);

    // A 的回执随后失败：Host 的 pending map 里 A、B 都还在，对账因此保住队首，
    // A 留在队首且可重试，B 仍在队尾等待。
    host.seedPending(s, {
      kind: 'permission', requestId: 'superseded-head-a', toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.seedPending(s, {
      kind: 'permission', requestId: 'superseding-b', toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    rejectReceipt(new Error('receipt lost'));
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('superseded-head-a');
    expect(makerChatStore.getSnapshot(s).pendingPermission?.submitting).toBeFalsy();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.submissionFailed).toBe(true);
    expect(makerChatStore.getSnapshot(s).pendingPermissionQueue.map((i) => i.requestId))
      .toEqual(['superseding-b']);
  });

  it('排队中的权限保留 IM 来源说明与自动审批故障原因', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'im-src-a', toolName: 'Read',
      input: { file_path: '/a.txt' },
      metadata: {
        imSourceDescription: '飞书群 · 机器人研发',
        autoReviewUnavailable: true, autoReviewReason: '群内无法自动审批',
      },
    });
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'im-src-b', toolName: 'Read',
      input: { file_path: '/b.txt' },
      metadata: {
        imSourceDescription: '飞书群 · 机器人研发',
        autoReviewUnavailable: true, autoReviewReason: '群内无法自动审批',
      },
    });
    await flush();
    const queued = makerChatStore.getSnapshot(s).pendingPermissionQueue[0];
    expect(queued?.requestId).toBe('im-src-b');
    // 入队时丢掉这两个字段，晋升成队首后就只剩通用故障文案。
    expect(queued?.sourceDescription).toBe('飞书群 · 机器人研发');
    expect(queued?.autoReviewReason).toBe('群内无法自动审批');

    // 晋升后仍必须带着来源说明。
    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('im-src-b');
    expect(makerChatStore.getSnapshot(s).pendingPermission?.sourceDescription)
      .toBe('飞书群 · 机器人研发');
    expect(makerChatStore.getSnapshot(s).pendingPermission?.autoReviewReason)
      .toBe('群内无法自动审批');
  });

  it('过期的 requestId 不会把当前卡片写进提交态', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'stale-guard-a', toolName: 'Read',
      input: { file_path: '/a.txt' },
    });
    host.hostInteraction(s, {
      kind: 'permission', requestId: 'stale-guard-b', toolName: 'Read',
      input: { file_path: '/b.txt' },
    });
    await flush();
    // A 被另一控制端解决，store 把队首推进到 B。
    host.hostDismiss(s, 'stale-guard-a', 'resolved', { behavior: 'allow' });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('stale-guard-b');

    // 旧 A 的 DOM / 硬件 effect 带着 capturedRequestId=A 迟到。
    makerChatStore.respondToPermission(s, { behavior: 'allow' }, 'stale-guard-a');
    await flush();

    // B 不能被 A 的迟到手势钉在 submitting 上，A 的身份也不能借 B 的卡片发出去。
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('stale-guard-b');
    expect(makerChatStore.getSnapshot(s).pendingPermission?.submitting).toBeFalsy();
    expect(host.resolved.some((item) => item.requestId === 'stale-guard-a')).toBe(false);
  });

describe('device-link 远程交互往返 — plan_review', () => {
  it('shared guest edits stay in memory and approval sends the edited plan to the host', async () => {
    const peer = sharedTaskHostPeer('plan-share', 'host');
    makerChatStore.__teardownGlobalListeners();
    host = makeFakeHost(peer);
    local = stubElectronApi(host);
    makerChatStore.initGlobalListeners();
    const s = sid();
    remoteProjectsStore.setDeviceSessions(peer, 'Host', [{ id: s } as Session]);
    bindSharedTaskPushOwner(peer, TEST_OWNER_STAMP.dataOwnerId);
    host.hostInteraction(s, { kind: 'plan_review', requestId: 'guest-plan', plan: 'Original', planFilePath: '/host/plan.md' });
    await flush();
    const write = vi.fn(async () => ({ success: true }));
    window.electronAPI.maker.writePlanFile = write;
    vi.useFakeTimers();
    try {
      const edit = planEditor(s);
      edit('guest-plan', '/host/plan.md', 'Edited');
      // A reconnect clears the mirror but must not turn a host path local.
      remoteProjectsStore.clear();
      edit('guest-plan', '/host/plan.md', 'Final draft');
      await vi.advanceTimersByTimeAsync(600);
      expect(write).not.toHaveBeenCalled();
      expect(makerChatStore.getSnapshot(s).pendingPlanReview?.plan).toBe('Final draft');
    } finally {
      vi.useRealTimers();
    }
    remoteProjectsStore.setDeviceSessions(peer, 'Host', [{ id: s } as Session]);
    makerChatStore.respondToPlanReview(s, 'guest-plan', true);
    await flush();
    expect(host.resolved).toEqual([{ requestId: 'guest-plan', decision: {
      kind: 'plan_review', behavior: 'allow', editedPlan: 'Final draft',
    } }]);
    expect(local.localResolveInteraction).not.toHaveBeenCalled();
  });

  it.each([false, true])('local autosave respects remote origin discovered during debounce: %s', async (becomesRemote) => {
    const s = sid();
    const write = vi.fn(async () => ({ success: true }));
    window.electronAPI.maker.writePlanFile = write;
    vi.useFakeTimers();
    try {
      const edit = planEditor(s);
      edit('local-plan', '/local/plan.md', 'First draft');
      edit('local-plan', '/local/plan.md', 'Final draft');
      if (becomesRemote) {
        remoteProjectsStore.setDeviceSessions(DEVICE_ID, 'Host', [{ id: s } as Session]);
      }
      await vi.advanceTimersByTimeAsync(600);
      if (becomesRemote) expect(write).not.toHaveBeenCalled();
      else {
        expect(write).toHaveBeenCalledTimes(1);
        expect(write).toHaveBeenCalledWith({ requestId: 'local-plan', planFilePath: '/local/plan.md', content: 'Final draft' });
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('plan approve → behavior=allow + editedPlan(用户当前 plan)', async () => {
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      {
        kind: 'plan_review',
        requestId: 'plan-1',
        plan: '# 计划\n步骤一',
        planFilePath: '/tmp/p.md',
      },
      'persist-plan-1',
    );
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPlanReview?.requestId).toBe('plan-1');

    makerChatStore.respondToPlanReview(s, 'plan-1', true);
    await flush();
    expect(host.resolved[0]).toMatchObject({
      requestId: 'plan-1',
      decision: { kind: 'plan_review', behavior: 'allow', editedPlan: '# 计划\n步骤一' },
    });
    expect(makerChatStore.getSnapshot(s).pendingPlanReview).toBeNull();
  });

  it('plan reject → behavior=deny + reason=feedback', async () => {
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      { kind: 'plan_review', requestId: 'plan-2', plan: 'x', planFilePath: '' },
      'persist-plan-2',
    );
    await flush();
    makerChatStore.respondToPlanReview(s, 'plan-2', false, '再想想边界条件');
    await flush();
    expect(host.resolved[0]).toMatchObject({
      requestId: 'plan-2',
      decision: { kind: 'plan_review', behavior: 'deny', reason: '再想想边界条件' },
    });
  });
});

describe('device-link Desktop-only 确认 — 控制端只读投影', () => {
  it('只读提示展示期间保留 ChatInput，不把控制端锁死', () => {
    const src = readFileSync(
      resolve(__dirname, '..', 'features', 'cc-agent', 'CCAgentSessionView.tsx'),
      'utf8',
    );
    const branchStart = src.indexOf('/* 互斥:控制端能终结的 pending interaction');
    const chatInput = src.indexOf('<ChatInput', branchStart);
    expect(branchStart).toBeGreaterThan(-1);
    expect(chatInput).toBeGreaterThan(branchStart);
    expect(src.slice(branchStart, chatInput)).not.toContain('pendingRemoteDesktopConfirmation');
  });

  it.each(['issue_confirm', 'rename_sessions_confirm', 'ghost_grant_confirm'] as const)(
    '%s live push 只建立不可操作状态，dismissal 后清除',
    async (kind) => {
      const s = openRemoteSession();
      const requestId = `opaque-${kind}`;

      host.hostInteraction(s, {
        kind,
        requestId,
      });
      await flush();

      const state = makerChatStore.getSnapshot(s);
      expect(state.pendingRemoteDesktopConfirmation).toEqual({ kind, requestId });
      expect(state.pendingIssueConfirm).toBeNull();
      expect(state.pendingRenameSessionsConfirm).toBeNull();
      expect(state.pendingGhostGrantConfirm).toBeNull();
      expect(host.resolved).toHaveLength(0);
      expect(local.localResolveInteraction).not.toHaveBeenCalled();

      host.hostDismiss(s, requestId, 'resolved');
      await flush();
      expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toBeNull();
    },
  );

  it('远程来源即使误带完整 payload 也不能获得可操作确认能力', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'issue_confirm',
      requestId: 'opaque-full-payload',
      draft: { title: '敏感标题', body: '敏感正文', type: 'bug' },
      env: { appVersion: '1', platform: 'darwin', arch: 'arm64', osVersion: '1' },
      submissionIdentity: { kind: 'platform', login: 'private' },
    });
    await flush();

    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toEqual({
      kind: 'issue_confirm',
      requestId: 'opaque-full-payload',
    });
    expect(makerChatStore.getSnapshot(s).pendingIssueConfirm).toBeNull();
  });

  it('并发确认按到达顺序排队，关闭任一项都不会丢失其余确认', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, { kind: 'issue_confirm', requestId: 'opaque-a' });
    host.hostInteraction(s, { kind: 'ghost_grant_confirm', requestId: 'opaque-b' });
    await flush();

    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toEqual({
      kind: 'issue_confirm',
      requestId: 'opaque-a',
    });

    host.hostDismiss(s, 'opaque-b', 'resolved');
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation?.requestId).toBe(
      'opaque-a',
    );

    host.hostInteraction(s, { kind: 'ghost_grant_confirm', requestId: 'opaque-b' });
    await flush();
    host.hostDismiss(s, 'opaque-a', 'resolved');
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toEqual({
      kind: 'ghost_grant_confirm',
      requestId: 'opaque-b',
    });
  });

  it('重连快照可重建多个只读状态，后续权威快照将其逐项收口', async () => {
    const s = openRemoteSession();
    host.seedPending(s, {
      kind: 'issue_confirm',
      requestId: 'opaque-snapshot-a',
    });
    host.seedPending(s, {
      kind: 'rename_sessions_confirm',
      requestId: 'opaque-snapshot-b',
    });

    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toEqual({
      kind: 'issue_confirm',
      requestId: 'opaque-snapshot-a',
    });

    host.clearPending(s);
    host.seedPending(s, {
      kind: 'rename_sessions_confirm',
      requestId: 'opaque-snapshot-b',
    });
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toEqual({
      kind: 'rename_sessions_confirm',
      requestId: 'opaque-snapshot-b',
    });

    host.clearPending(s);
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingRemoteDesktopConfirmation).toBeNull();
  });
});

describe('device-link 远程 fastMode 持久化', () => {
  it('setFastMode 隧道失败时 reject 给调用方,避免草稿默认误同步', async () => {
    const s = openRemoteSession();
    const err = new Error('[REMOTE] relay down');
    host.invoke.mockImplementationOnce(
      async (deviceId: string, channel: string, args: unknown[]) => {
        expect(deviceId).toBe(DEVICE_ID);
        expect(channel).toBe('maker:set-fast-mode');
        expect(args).toEqual([s, true]);
        throw err;
      },
    );

    await expect(makerChatStore.setFastMode(s, true)).rejects.toThrow('relay down');
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'maker:set-fast-mode', [s, true]);
    expect(makerChatStore.getSnapshot(s).fastMode).toBe(false);
  });

  it('已捕获 deviceId 在 session origin 消失后仍固定走远程 Fast 隧道', async () => {
    const s = openRemoteSession();
    remoteProjectsStore.clear();

    await makerChatStore.setFastMode(s, true, DEVICE_ID);

    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'maker:set-fast-mode', [s, true]);
    expect(local.localSetFastMode).not.toHaveBeenCalled();
    expect(makerChatStore.getSnapshot(s).fastMode).toBe(true);
  });
});

describe('device-link 远程交互往返 — ask_user_question', () => {
  it('ask 请求 → 控制端置 pendingAskUser → answers 经隧道回传', async () => {
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      {
        kind: 'ask_user_question',
        requestId: 'ask-1',
        questions: [
          {
            question: '用哪个库?',
            header: 'lib',
            options: [{ label: 'A', description: '' }],
            multiSelect: false,
          },
        ],
      },
      'persist-ask-1',
    );
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe('ask-1');

    makerChatStore.answerUserQuestion(s, 'ask-1', { '用哪个库?': 'A' });
    await flush();
    expect(host.resolved[0]).toMatchObject({
      requestId: 'ask-1',
      decision: { kind: 'ask_user_question', answers: { '用哪个库?': 'A' } },
    });
    expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
  });

  // F1:远程会话答 ask 不再 dead-write 控制端本机 DB(被控端在 RESOLVE_INTERACTION 权威落库)。
  it('远程答 ask → 不调本机 messageService.updateContent(避免写控制端空库丢答案)', async () => {
    (messageService.updateContent as ReturnType<typeof vi.fn>).mockClear();
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      {
        kind: 'ask_user_question',
        requestId: 'ask-f1',
        questions: [
          {
            question: 'X?',
            header: 'h',
            options: [{ label: 'A', description: '' }],
            multiSelect: false,
          },
        ],
      },
      'persist-ask-f1',
    );
    await flush();
    makerChatStore.answerUserQuestion(s, 'ask-f1', { 'X?': 'A' });
    await flush();
    expect(messageService.updateContent).not.toHaveBeenCalled(); // 远程跳过本机写
    expect(host.resolved.find((r) => r.requestId === 'ask-f1')?.decision).toMatchObject({
      kind: 'ask_user_question',
      answers: { 'X?': 'A' },
    });
  });
});

describe('device-link 远程交互 — dismissed / 顺序 / 本机零回归', () => {
  it('interaction-dismissed push → 清掉对应 pending 卡片(无需控制端响应)', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'perm-d',
      toolName: 'Bash',
      input: {},
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('perm-d');

    host.hostDismiss(s, 'perm-d', 'mode_changed_to_bypassPermissions');
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission).toBeNull();
    expect(host.resolved).toHaveLength(0); // dismissed 不触发响应回传
  });

  // 对端(另一控制端 / 被控端自己)解决交互后,被控端 main 广播 INTERACTION_DISMISSED('resolved')
  // → 本端面板必须收敛清掉(本轮修复:resolve handler 现在会广播 dismissed)。覆盖 ask / plan。
  it('对端解决 ask(带 answers)→ 本端清 pendingAskUser + 卡片转 answered 并填答案(非 expired)', async () => {
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      {
        kind: 'ask_user_question',
        requestId: 'ask-other',
        questions: [
          {
            question: 'X?',
            header: 'h',
            options: [{ label: 'A', description: '' }],
            multiSelect: false,
          },
        ],
      },
      'persist-ask-other',
    );
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe('ask-other');

    // 对端答了 → 被控端 resolve handler 广播 dismissed('resolved') 并带上 answers。
    host.hostDismiss(s, 'ask-other', 'resolved', {
      kind: 'ask_user_question',
      answers: { 'X?': 'A' },
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
    const askMsg = makerChatStore
      .getSnapshot(s)
      .messages.find((m) => m.askUserRequestId === 'ask-other');
    expect(askMsg?.askUserStatus).toBe('answered'); // 与答题端一致,而非 expired
    expect(askMsg?.askUserAnswers).toEqual({ 'X?': 'A' });

    // #7144: replaying a close through the real remote-push subscription must
    // not hide the already answered history row. Pending expiry is tested below.
    host.hostDismiss(s, 'ask-other', 'server_request_resolved');
    await flush();
    expect(makerChatStore.getSnapshot(s).messages.find(
      (m) => m.askUserRequestId === 'ask-other',
    )).toBe(askMsg);
    expect(askMsg?.askUserStatus).toBe('answered');
  });

  it('对端 dismiss 但无 decision(真·放弃 / 老被控端)→ ask 仍标 expired(兜底)', async () => {
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      {
        kind: 'ask_user_question',
        requestId: 'ask-noamt',
        questions: [
          {
            question: 'X?',
            header: 'h',
            options: [{ label: 'A', description: '' }],
            multiSelect: false,
          },
        ],
      },
      'persist-ask-noamt',
    );
    await flush();
    host.hostDismiss(s, 'ask-noamt', 'session_closed'); // 无 decision
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
    const askMsg = makerChatStore
      .getSnapshot(s)
      .messages.find((m) => m.askUserRequestId === 'ask-noamt');
    expect(askMsg?.askUserStatus).toBe('expired');
  });

  it('对端解决 plan(reject+feedback)→ 本端清 pendingPlanReview + 卡片转 revised 带 feedback', async () => {
    const s = openRemoteSession();
    host.hostInteraction(
      s,
      { kind: 'plan_review', requestId: 'plan-other', plan: '# P', planFilePath: '' },
      'persist-plan-other',
    );
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPlanReview?.requestId).toBe('plan-other');

    host.hostDismiss(s, 'plan-other', 'resolved', {
      kind: 'plan_review',
      behavior: 'deny',
      reason: '改一下范围',
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPlanReview).toBeNull();
    const planMsg = makerChatStore
      .getSnapshot(s)
      .messages.find((m) => m.planReviewRequestId === 'plan-other');
    expect(planMsg?.planReviewStatus).toBe('revised'); // 与答题端一致,而非 expired
    expect(planMsg?.planReviewFeedback).toBe('改一下范围');
  });

  it('多会话各自的 interaction 互不串台,resolve 命中正确 requestId', async () => {
    const s1 = openRemoteSession();
    const s2 = openRemoteSession();
    host.hostInteraction(s1, {
      kind: 'permission',
      requestId: 'p-s1',
      toolName: 'Bash',
      input: {},
    });
    host.hostInteraction(s2, {
      kind: 'permission',
      requestId: 'p-s2',
      toolName: 'Write',
      input: {},
    });
    await flush();
    expect(makerChatStore.getSnapshot(s1).pendingPermission?.requestId).toBe('p-s1');
    expect(makerChatStore.getSnapshot(s2).pendingPermission?.requestId).toBe('p-s2');

    makerChatStore.respondToPermission(s2, { behavior: 'allow' });
    await flush();
    expect(host.resolved).toHaveLength(1);
    expect(host.resolved[0].requestId).toBe('p-s2');
    expect(makerChatStore.getSnapshot(s1).pendingPermission?.requestId).toBe('p-s1'); // s1 仍待处理
  });

  it('本机会话零回归:未注册 origin → resolve 走本机 IPC,不经隧道', async () => {
    const s = sid(); // 不注册进 remoteProjectsStore → 本机
    // 直接喂一个本机 interaction-request(模拟本机 onInteractionRequest 行为,共用同一 reducer)。
    host.hostInteraction(s, {
      kind: 'permission',
      requestId: 'local-perm',
      toolName: 'Bash',
      input: {},
    });
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('local-perm');

    makerChatStore.respondToPermission(s, { behavior: 'allow' });
    await flush();
    expect(local.localResolveInteraction).toHaveBeenCalledWith(
      'local-perm',
      expect.objectContaining({ kind: 'permission', behavior: 'allow' }),
    );
    expect(host.resolved).toHaveLength(0); // 本机会话不经隧道
  });
});

describe('device-link 失效问题与计划收口', () => {
  const ask = {
    kind: 'ask_user_question', requestId: 'stale-ask',
    questions: [{ question: 'X?', header: 'h', options: [{ label: 'A' }], multiSelect: false }],
  };
  const plan = { kind: 'plan_review', requestId: 'stale-plan', plan: '# Plan', planFilePath: '' };

  it.each(['rejected', 'lost', 'timeout', 'snapshot', 'push'] as const)(
    '%s 后同一计划保留本地编辑，再次批准发送草稿', async (trigger) => {
      vi.useFakeTimers();
      try {
        const s = openRemoteSession();
        host.hostInteraction(s, plan, 'persist-edited-plan');
        host.seedPending(s, plan, 'persist-edited-plan');
        makerChatStore.updatePendingPlanReviewContent(s, plan.requestId, '# My edited plan');
        makerChatStore.setPlanViewerState(s, 'edit');
        if (trigger === 'snapshot') await makerChatStore.reconcilePendingInteractions(s);
        else if (trigger === 'push') host.hostInteraction(s, plan, 'persist-edited-plan');
        else {
          if (trigger === 'rejected') host.invoke.mockResolvedValueOnce({ accepted: false });
          if (trigger === 'lost') host.invoke.mockRejectedValueOnce(new Error('receipt lost'));
          if (trigger === 'timeout') host.invoke.mockImplementationOnce(() => new Promise(() => {}));
          makerChatStore.respondToPlanReview(s, plan.requestId, true);
          await vi.advanceTimersByTimeAsync(trigger === 'timeout' ? 15_001 : 0);
        }
        const state = makerChatStore.getSnapshot(s);
        expect(state.pendingPlanReview?.plan).toBe('# My edited plan');
        expect(state.planViewerState).toBe('edit');
        expect(state.lastExpandedPlanViewerState).toBe('edit');
        expect(state.messages.find(m => m.planReviewRequestId === plan.requestId)?.planReviewPlan).toBe('# My edited plan');
        makerChatStore.respondToPlanReview(s, plan.requestId, true);
        await vi.advanceTimersByTimeAsync(0);
        expect(host.resolved).toEqual([{ requestId: plan.requestId, decision: {
          kind: 'plan_review', behavior: 'allow', editedPlan: '# My edited plan',
        } }]);
        expect(makerChatStore.getSnapshot(s).pendingPlanReview).toBeNull();
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('本机重查保留收起的编辑草稿，新请求不会继承草稿或显示状态', async () => {
    const s = sid();
    local.localGetPendingInteractions.mockResolvedValue([{ request: plan, persistId: 'local-plan' }]);
    await makerChatStore.reconcilePendingInteractions(s);
    makerChatStore.updatePendingPlanReviewContent(s, plan.requestId, '# Local draft');
    makerChatStore.setPlanViewerState(s, 'edit');
    makerChatStore.setPlanViewerState(s, 'minimized');
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s)).toMatchObject({
      pendingPlanReview: { plan: '# Local draft' }, planViewerState: 'minimized', lastExpandedPlanViewerState: 'edit',
    });
    local.localGetPendingInteractions.mockResolvedValue([{ request: { ...plan, requestId: 'new-plan', plan: '# New plan' }, persistId: 'new-plan' }]);
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s)).toMatchObject({
      pendingPlanReview: { requestId: 'new-plan', plan: '# New plan' }, planViewerState: 'expanded', lastExpandedPlanViewerState: 'expanded',
    });
    expect(makerChatStore.getSnapshot(s).messages.find(m => m.planReviewRequestId === plan.requestId)?.planReviewStatus).toBe('expired');
  });

  it('重连后的空快照清掉错过撤回通知的卡片、草稿和历史待回答状态', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, ask, 'persist-stale-ask');
    host.hostInteraction(s, plan, 'persist-stale-plan');
    makerChatStore.setAskUserDraft(s, { requestId: ask.requestId, currentIndex: 0, answers: { 'X?': 'A' } });
    makerChatStore.setAskUserViewerState(s, 'minimized');
    makerChatStore.setPlanViewerState(s, 'minimized');

    await makerChatStore.reconcilePendingInteractions(s);

    const state = makerChatStore.getSnapshot(s);
    expect(state.pendingAskUser).toBeNull();
    expect(state.pendingPlanReview).toBeNull();
    expect(state.askUserDraft).toBeNull();
    expect(state.askUserViewerState).toBe('expanded');
    expect(state.planViewerState).toBe('expanded');
    expect(state.messages.find(m => m.askUserRequestId === ask.requestId)?.askUserStatus).toBe('expired');
    expect(state.messages.find(m => m.planReviewRequestId === plan.requestId)?.planReviewStatus).toBe('expired');
    expect(host.resolved).toEqual([]);
  });

  it.each(['rejected', 'lost'] as const)('%s 回执后重查主机，过期问题不再卡住跳过', async (failure) => {
    const s = openRemoteSession();
    host.hostInteraction(s, ask, 'persist-stale-ask');
    if (failure === 'rejected') host.invoke.mockResolvedValueOnce({ accepted: false });
    else host.invoke.mockRejectedValueOnce(new Error('receipt lost'));

    makerChatStore.answerUserQuestion(s, ask.requestId, { 'X?': '' });
    await flush();

    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'maker:get-pending-interactions', [s]);
    expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
    expect(makerChatStore.getSnapshot(s).messages.find(m => m.askUserRequestId === ask.requestId)?.askUserStatus).toBe('expired');
    expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'maker:resolve-interaction')).toHaveLength(1);
    expect(local.localResolveInteraction).not.toHaveBeenCalled();
  });

  it('计划拒绝回执也重查并清掉失效确认', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, plan, 'persist-stale-plan');
    host.invoke.mockResolvedValueOnce({ accepted: false });
    makerChatStore.respondToPlanReview(s, plan.requestId, true);
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPlanReview).toBeNull();
    expect(makerChatStore.getSnapshot(s).messages.find(m => m.planReviewRequestId === plan.requestId)?.planReviewStatus).toBe('expired');
  });

  it.each(['pending', 'unreachable'] as const)('主机 %s 时保留问题和草稿，可再次提交', async (hostState) => {
    const s = openRemoteSession();
    host.hostInteraction(s, ask, 'persist-stale-ask');
    host.seedPending(s, ask, 'persist-stale-ask');
    const draft = { requestId: ask.requestId, currentIndex: 0, answers: { 'X?': 'A' } };
    makerChatStore.setAskUserDraft(s, draft);
    host.invoke.mockResolvedValueOnce({ accepted: false });
    if (hostState === 'unreachable') host.invoke.mockRejectedValueOnce(new Error('offline'));
    makerChatStore.answerUserQuestion(s, ask.requestId, draft.answers);
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe(ask.requestId);
    expect(makerChatStore.getSnapshot(s).askUserDraft).toEqual(draft);
    makerChatStore.answerUserQuestion(s, ask.requestId, draft.answers);
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
    expect(host.resolved).toHaveLength(1);
  });

  it('旧快照不能删除读取期间新到的问题或覆盖已回答的历史', async () => {
    const s = openRemoteSession();
    host.hostInteraction(s, ask, 'persist-stale-ask');
    let finish!: () => void;
    host.invoke.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve([]); }));
    const reconcile = makerChatStore.reconcilePendingInteractions(s);
    host.hostDismiss(s, ask.requestId, 'resolved', { kind: 'ask_user_question', answers: { 'X?': 'A' } });
    const nextAsk = { ...ask, requestId: 'next-ask' };
    host.hostInteraction(s, nextAsk, 'persist-next-ask');
    finish();
    await reconcile;
    expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe(nextAsk.requestId);
    host.seedPending(s, nextAsk, 'persist-next-ask');
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).messages.find(m => m.askUserRequestId === ask.requestId)).toMatchObject({ askUserStatus: 'answered', askUserAnswers: { 'X?': 'A' } });
  });

  it('提交和重查都无响应时恢复可提交状态，迟到快照不能删除新问题', async () => {
    vi.useFakeTimers();
    try {
      const s = openRemoteSession();
      host.hostInteraction(s, ask, 'persist-stale-ask');
      let finish!: () => void;
      host.invoke.mockImplementationOnce(() => new Promise(() => {}));
      host.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
      makerChatStore.answerUserQuestion(s, ask.requestId, { 'X?': '' });
      await vi.advanceTimersByTimeAsync(30_001);
      expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe(ask.requestId);
      makerChatStore.answerUserQuestion(s, ask.requestId, { 'X?': 'A' });
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
      const nextAsk = { ...ask, requestId: 'after-timeout' };
      host.hostInteraction(s, nextAsk, 'persist-after-timeout');
      finish();
      await vi.advanceTimersByTimeAsync(0);
      expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe(nextAsk.requestId);
      expect(host.invoke.mock.calls.filter(([, channel]) => channel === 'maker:resolve-interaction')).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('本机也按成功快照收口，不向其它设备发请求', async () => {
    const s = sid();
    local.localGetPendingInteractions.mockResolvedValueOnce([{ request: ask }]);
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe(ask.requestId);
    await makerChatStore.reconcilePendingInteractions(s);
    expect(makerChatStore.getSnapshot(s).pendingAskUser).toBeNull();
    expect(host.invoke).not.toHaveBeenCalled();
  });
});

describe('device-link 交互快照重建 — 窗口在交互挂起之后才打开(无 live push)', () => {
  it('本机 issue_confirm:无 push → 快照重建确认卡，重复重放保留用户草稿', async () => {
    const s = sid();
    local.localGetPendingInteractions.mockResolvedValue([
      {
        request: {
          kind: 'issue_confirm',
          requestId: 'issue-mid',
          draft: { title: '原始标题', body: '原始正文', type: 'bug' },
          env: {
            appVersion: '0.1.23',
            platform: 'darwin',
            arch: 'arm64',
            osVersion: '25.0',
            region: 'cn',
          },
          submissionIdentity: { kind: 'platform', login: 'cindy-issue' },
          suggestedPublicName: '当前昵称',
        },
      },
    ]);

    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingIssueConfirm?.requestId).toBe('issue-mid');
    expect(local.localGetPendingInteractions).toHaveBeenCalledWith(s);
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'maker:get-pending-interactions', [s]);

    saveIssueConfirmDraft(s, 'issue-mid', {
      title: '用户编辑后的标题',
      body: '用户编辑后的正文',
      type: 'feature',
      publicName: '匿名',
    });
    await makerChatStore.reconcilePendingInteractions(s);
    expect(getIssueConfirmDraft(s, 'issue-mid')).toMatchObject({
      title: '用户编辑后的标题',
      body: '用户编辑后的正文',
      type: 'feature',
      publicName: '匿名',
    });
    makerChatStore.purgeSession(s);
  });

  it('兼容旧 Main 已固定的 GitHub 身份，不静默丢弃确认卡', async () => {
    const s = sid();
    local.localGetPendingInteractions.mockResolvedValue([
      {
        request: {
          kind: 'issue_confirm',
          requestId: 'issue-legacy-github',
          draft: { title: '旧版标题', body: '旧版正文', type: 'bug' },
          env: {
            appVersion: '0.1.33',
            platform: 'win32',
            arch: 'x64',
            osVersion: '10.0',
          },
          submissionIdentity: { kind: 'github-user', login: 'legacy-user' },
        },
      },
    ]);

    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();

    expect(makerChatStore.getSnapshot(s).pendingIssueConfirm).toMatchObject({
      requestId: 'issue-legacy-github',
      submissionIdentity: { kind: 'github-user', login: 'legacy-user' },
    });
    expect(makerChatStore.getSnapshot(s).pendingIssueConfirm?.githubUserIdentity).toBeUndefined();
    expect(makerChatStore.getSnapshot(s).pendingIssueConfirm?.suggestedPublicName).toBeUndefined();
    makerChatStore.purgeSession(s);
  });

  it('permission:被控端已挂起 + 不发 push → ensureInitialMessages 后重建 pendingPermission', async () => {
    const s = openRemoteSession();
    host.seedPending(s, {
      kind: 'permission',
      requestId: 'perm-mid',
      toolName: 'Bash',
      input: { command: 'ls' },
    });
    // 关键:不调 host.hostInteraction(不发 live push)—— 模拟新窗口错过了那条实时推送。
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(host.invoke).toHaveBeenCalledWith(DEVICE_ID, 'maker:get-pending-interactions', [s]);
    expect(makerChatStore.getSnapshot(s).pendingPermission?.requestId).toBe('perm-mid');
  });

  it('ask_user_question:无 push → 快照重建 pendingAskUser', async () => {
    const s = openRemoteSession();
    host.seedPending(
      s,
      {
        kind: 'ask_user_question',
        requestId: 'ask-mid',
        questions: [
          {
            question: 'X?',
            header: 'h',
            options: [{ label: 'A', description: '' }],
            multiSelect: false,
          },
        ],
      },
      'persist-ask-mid',
    );
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingAskUser?.requestId).toBe('ask-mid');
  });

  it('plan_review:无 push → 快照重建 pendingPlanReview', async () => {
    const s = openRemoteSession();
    host.seedPending(
      s,
      { kind: 'plan_review', requestId: 'plan-mid', plan: '# P', planFilePath: '' },
      'persist-plan-mid',
    );
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(makerChatStore.getSnapshot(s).pendingPlanReview?.requestId).toBe('plan-mid');
  });

  it('去重:同 requestId 重复喂 ask(push + 快照重建)→ messages 里该 ask 仍只有 1 条', async () => {
    const s = openRemoteSession();
    const ask = {
      kind: 'ask_user_question',
      requestId: 'ask-dup',
      questions: [
        {
          question: 'X?',
          header: 'h',
          options: [{ label: 'A', description: '' }],
          multiSelect: false,
        },
      ],
    };
    host.hostInteraction(s, ask, 'persist-ask-dup'); // live push 建 1 条
    await flush();
    host.hostInteraction(s, ask, 'persist-ask-dup'); // 重复(模拟快照重建再喂一次)
    await flush();
    const askMsgs = makerChatStore
      .getSnapshot(s)
      .messages.filter((m) => m.role === 'ask_user' && m.askUserRequestId === 'ask-dup');
    expect(askMsgs).toHaveLength(1);
    expect(askMsgs[0].askUserStatus).toBe('pending');
  });

  it('本机会话:快照重建走本机 IPC(getPendingInteractions),不经隧道', async () => {
    const s = sid(); // 未注册 → 本机
    makerChatStore.ensureInitialMessages(s);
    await flush();
    await flush();
    expect(local.localGetPendingInteractions).toHaveBeenCalledWith(s);
    expect(host.invoke).not.toHaveBeenCalledWith(DEVICE_ID, 'maker:get-pending-interactions', [s]);
  });
});

// ─── 接线源不变式:锁住远程交互的「收」与「发」两半,防像 orca 那样静默退化 ───────────────
describe('远程交互接线不变式', () => {
  const R = resolve(__dirname, '..');
  // Windows CRLF 检出下 \n 字面量断言会失配,统一归一化成 LF 再断言。
  const read = (rel: string) => readFileSync(resolve(R, rel), 'utf8').replace(/\r\n/g, '\n');

  it('makerChatStore 远程 push switch 消费 interaction-request / interaction-dismissed(否则远程卡片不显示)', () => {
    const src = read('lib/makerChatStore.ts');
    expect(src).toContain("case 'maker:interaction-request':");
    expect(src).toContain("case 'maker:interaction-dismissed':");
  });

  it('makerChatStore 的 resolve 全经 makerApiFor 按来源路由,不直连本机 maker.resolveInteraction', () => {
    const src = read('lib/makerChatStore.ts');
    expect(src).toContain('makerApiFor(sessionId)');
    expect(src).toContain('.resolveInteraction(');
    // 直连本机会让远程会话的响应错发到控制端本机(无 pending resolver)→ 远程交互卡死。
    expect(src).not.toContain('electronAPI.maker.resolveInteraction');
  });

  it('makerChatStore 不向 device-link 远程 session 透传本地 Maker Memory 开关;SSH 跟随全局设置', () => {
    const src = read('lib/makerChatStore.ts');
    expect(src).toContain('const deviceLinkRemote = isRemoteSessionSticky(sessionId);');
    // 该表达式可能被 prettier 折成多行:先把空白折叠成单空格,只锁 token 序列。
    // SSH remote 与本地同语义 (memory 按 hostId+远端路径 scope 存本机),
    // 不再出现 ssh 强制 false 的三元;device-link 仍整体省略该字段。
    expect(src.replace(/\s+/g, ' ')).toContain(
      '...(deviceLinkRemote ? {} : { makerMemoryEnabled: getMakerMemoryEnabled() })',
    );
    expect(src).not.toContain('sshRemote ? false');
  });

  it('context usage 对 SSH 跟随全局 Maker Memory 设置,对 device-link 仍省略', () => {
    const src = read('features/cc-agent/CCAgentSessionView.tsx');
    expect(src.replace(/\s+/g, ' ')).toContain(
      '...(remoteDeviceId ? {} : { makerMemoryEnabled: getMakerMemoryEnabled() })',
    );
    expect(src).not.toContain('makerMemoryEnabled: session.remoteHostId ? false');
  });

  it('ChatInput 的 setPermissionMode 远程经隧道(makerApiFor),本机才走本机 IPC', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    expect(src).toContain('makerApiFor(sessionId).setPermissionMode');
    const runtimeSet = src.indexOf(
      'await window.electronAPI.maker.setPermissionMode(sessionId, newMode);',
    );
    const persistSet = src.indexOf(
      'await sessionService.update(sessionId, { permissionMode: newMode });',
    );
    expect(runtimeSet).toBeGreaterThan(-1);
    expect(persistSet).toBe(-1);
    expect(src).not.toContain(
      'await window.electronAPI.maker.setPermissionMode(sessionId, previousMode);',
    );
    expect(src).toContain('requiresFullAccessConfirmation(previousMode, newMode)');
    expect(src).toContain('if (!confirmed) return;');
    expect(src).toContain("toast.error(t('newChat.chatInput.permissionSwitchFailed'))");
  });

  it('ChatInput 的 Fast 草稿默认同步必须等 onFastModeChange 成功后才执行', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const helperStart = src.indexOf('const persistFastModeChange');
    expect(helperStart).toBeGreaterThan(-1);
    const helperBody = src.slice(helperStart, helperStart + 800);
    expect(helperBody).toContain('await onFastModeChange?.(enabled, options?.remoteDeviceId);');
    expect(helperBody).toContain('return true;');
    expect(helperBody).toContain('catch (err)');
    expect(helperBody).toContain('if (!options?.silent) {');
    expect(helperBody).toContain('return false;');

    const start = src.indexOf('const handleFastModeChange');
    expect(start).toBeGreaterThan(-1);
    // 窗口覆盖:函数头部的切换意图拦截块(session-agent-switch 意图制)之后
    // 才是本用例断言的 persist→memory→draft 顺序,取 2200 字符保证包住全体。
    const body = src.slice(start, start + 2200);
    expect(body).toContain('const persisted = await persistFastModeChange(enabled, {');
    expect(body).toContain('remoteDeviceId: sourceRemoteDeviceId');
    expect(body.indexOf('if (!persisted) return false;')).toBeLessThan(
      body.indexOf('syncSessionDraftModelPrefs'),
    );
    expect(body.indexOf('if (!persisted) return false;')).toBeLessThan(
      body.indexOf('modelMemory?.setFast'),
    );
    expect(body.indexOf('modelMemory?.setFast')).toBeLessThan(
      body.indexOf('syncSessionDraftModelPrefs'),
    );
  });

  it('ModelSelector 当前模型 Fast 编辑不能先写 modelMemory 镜像', () => {
    const src = read('components/new-chat/ModelSelector.tsx');
    const start = src.indexOf('const handleEditFast =');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 1000);
    const activeBranch = body.indexOf('if (editingIsActive) {');
    const onFastModeChange = body.indexOf('void onFastModeChange?.(enabled);');
    const elseBranch = body.indexOf('} else {', onFastModeChange);
    const modelMemorySetFast = body.indexOf('modelMemory?.setFast', elseBranch);
    expect(activeBranch).toBeGreaterThan(-1);
    expect(onFastModeChange).toBeGreaterThan(activeBranch);
    expect(elseBranch).toBeGreaterThan(onFastModeChange);
    expect(modelMemorySetFast).toBeGreaterThan(elseBranch);
    expect(body.slice(activeBranch, elseBranch)).not.toContain('modelMemory?.setFast');
  });

  it('ChatInput 远程切模型优先原子提交 model/effort/fast,旧 host 才走兼容链', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const start = src.indexOf('if (sourceRemoteDeviceId) {');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 4400);
    const atomic = body.indexOf('effort: atomicEffort,', body.indexOf('useAtomicSelection'));
    const fallback = body.indexOf('if (!useAtomicSelection) {');
    const persist = body.indexOf('fastPersisted = await persistFastModeChange(restoredFast, {');
    const sync = body.indexOf('syncSessionDraftModelPrefs(');
    expect(atomic).toBeGreaterThan(-1);
    expect(fallback).toBeGreaterThan(atomic);
    expect(persist).toBeGreaterThan(
      body.indexOf('await remoteMaker.setEffort(sessionId, newEffort);'),
    );
    expect(persist).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(-1);
    expect(persist).toBeLessThan(sync);
    expect(body.slice(persist, sync)).not.toContain('return;');
    expect(body.slice(persist, sync)).not.toContain('if (fastPersisted)');
    expect(body.slice(sync, sync + 300)).toContain('fast: fastPersisted ? restoredFast : fastMode');
  });

  it('ChatInput 远程切来源优先原子提交选择快照,旧 host 才走兼容链', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const start = src.indexOf('if (sessionId && sourceRemoteDeviceId)');
    const end = src.indexOf('// 把这次切换后落定的 (model, effort)', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    const atomic = body.indexOf('effort: remoteAtomicEffort,', body.indexOf('useAtomicSelection'));
    const fallback = body.indexOf('if (!useAtomicSelection) {');
    const persist = body.indexOf('fastPersisted = await persistFastModeChange(restoredFast, {');
    const sync = body.indexOf('syncSessionDraftModelPrefs(');
    const finalize = body.indexOf('onModelDidChange?.(targetModel);');
    expect(atomic).toBeGreaterThan(-1);
    expect(fallback).toBeGreaterThan(atomic);
    expect(persist).toBeGreaterThan(
      body.indexOf('await remoteMaker.setEffort(sessionId, targetEffort);'),
    );
    expect(persist).toBeGreaterThan(-1);
    expect(sync).toBeGreaterThan(-1);
    expect(body.slice(persist, sync)).not.toContain('return;');
    expect(body.slice(persist, sync)).not.toContain('if (fastPersisted)');
    expect(body.slice(sync, sync + 400)).toContain('fast: fastPersisted ? restoredFast : fastMode');
    expect(persist).toBeLessThan(sync);
    expect(finalize).toBeGreaterThan(sync);
  });

  it('已有任务换模会打选模标记,只改思考档 / Fast 不会', () => {
    const chatInputSrc = read('components/new-chat/ChatInput.tsx');
    const syncStart = chatInputSrc.indexOf('const syncSessionDraftModelPrefs');
    const syncEnd = chatInputSrc.indexOf('const persistFastModeChange', syncStart);
    expect(syncStart).toBeGreaterThan(-1);
    expect(syncEnd).toBeGreaterThan(syncStart);
    const syncBody = chatInputSrc.slice(syncStart, syncEnd);
    expect(syncBody).toContain('patchVendorPrefsPreservingModelChoice');
    expect(syncBody).toMatch(
      /markModelChoice\s*\?\s*patchVendorPrefs\s*:\s*patchVendorPrefsPreservingModelChoice/,
    );
    expect(syncBody).toContain('opts.markModelChoice === true');
    expect(syncBody).toContain('markModelChoice');
    expect(syncBody).toContain('{ model: modelId, providerId: activeProviderId ?? null }');
    expect(syncBody).not.toContain(': { model: modelId }');
    expect(syncBody).toContain(
      'opts.remoteDeviceId ?? getSessionDeviceId(sessionId) ?? deviceLinkDeviceId',
    );
    expect(syncBody).toContain(".invoke(remoteDeviceId, 'maker:apply-new-maker-draft-pref'");

    expect(chatInputSrc).toContain('markModelChoice: true');
    expect(chatInputSrc).toContain('agentKind: targetAgentKind');

    const appSrc = read('App.tsx');
    expect(appSrc).toContain(
      'markModelChoice === false ? patchVendorPrefsPreservingModelChoice : patchVendorPrefs',
    );
    expect(appSrc).toContain('model: modelId');
    expect(appSrc).not.toContain('markModelChoice === false ? {} : { model: modelId }');

    const draftSrc = read('state/newMakerDraft.ts');
    expect(draftSrc).toContain('if (!opts.markModelChoice && modelChosen[vendor] === true)');
    expect(draftSrc).toContain('delete nextPatch.model');
    expect(draftSrc).toContain('delete nextPatch.providerId');
    expect(draftSrc).toContain('if (incomingModel !== savedModel)');
    expect(draftSrc).toContain('delete nextPatch.effort');

    const newMakerDraftRouteSrc = read('features/cc-agent/NewMakerDraftRoute.tsx');
    const pushActiveStart = newMakerDraftRouteSrc.indexOf('const pushActiveDraftPref');
    expect(pushActiveStart).toBeGreaterThan(-1);
    // 切到函数体结束(catch 兜底那一行)再断言,别按固定字符数截 —— 注释一长就漏断言。
    const pushActiveEnd = newMakerDraftRouteSrc.indexOf('.catch(() => {});', pushActiveStart);
    expect(pushActiveEnd).toBeGreaterThan(pushActiveStart);
    const pushActiveBody = newMakerDraftRouteSrc.slice(pushActiveStart, pushActiveEnd);
    expect(pushActiveBody).toContain('active: true');
    expect(pushActiveBody).toContain('markModelChoice: false');
  });

  it('外部 session effort patch 必须在 layout commit 时对齐 cache 并抢占旧 runtime', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const start = src.indexOf('const effortChangeCoordinatorRef');
    const end = src.indexOf('// 优先级: 外部 store', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    expect(body).toContain('useLayoutEffect(() => {');
    expect(body).toContain('adoptExternalEffort(');
    expect(body).toContain('window.electronAPI.maker.setEffort(targetSessionId, effort)');
  });

  it('远程 model/provider 收尾必须把已捕获 deviceId 传给草稿偏好同步', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const modelStart = src.indexOf('const performModelChange = useCallback(');
    const modelEnd = src.indexOf('const handleModelChange = useCallback(', modelStart);
    const providerStart = src.indexOf('const performProviderChange = useCallback(');
    const providerEnd = src.indexOf('const handleProviderChange = useCallback(', providerStart);
    expect(modelStart).toBeGreaterThan(-1);
    expect(modelEnd).toBeGreaterThan(modelStart);
    expect(providerStart).toBeGreaterThan(-1);
    expect(providerEnd).toBeGreaterThan(providerStart);
    const modelBody = src.slice(modelStart, modelEnd);
    const providerBody = src.slice(providerStart, providerEnd);
    expect(modelBody).toContain('remoteDeviceId: sourceRemoteDeviceId');
    expect(modelBody).toContain('onEffortDidChange?.(newEffort, sessionId, sourceRemoteDeviceId)');
    expect(modelBody).toMatch(
      /confirmModelSwitchContextGuard\(\s*newModelId,\s*sourceRemoteDeviceId,\s*effectiveSourceId,/,
    );
    expect(modelBody).toMatch(
      /persistFastModeChange\(restoredFast,\s*\{[\s\S]*?remoteDeviceId: sourceRemoteDeviceId/,
    );
    expect(providerBody).toContain('remoteDeviceId: sourceRemoteDeviceId');
    expect(providerBody).toContain(
      'onEffortDidChange?.(targetEffort, sessionId, sourceRemoteDeviceId)',
    );
    expect(providerBody).toMatch(
      /confirmModelSwitchContextGuard\(\s*reconciledModelId,\s*sourceRemoteDeviceId/,
    );
    expect(providerBody).toMatch(
      /persistFastModeChange\(restoredFast,\s*\{[\s\S]*?remoteDeviceId: sourceRemoteDeviceId/,
    );
  });

  it('Fast 持久化与草稿同步必须复用捕获 deviceId', () => {
    const chatInputSrc = read('components/new-chat/ChatInput.tsx');
    const persistStart = chatInputSrc.indexOf('const persistFastModeChange = useCallback(');
    const persistEnd = chatInputSrc.indexOf(
      'const handleFastModeChange = useCallback(',
      persistStart,
    );
    const handleStart = persistEnd;
    const handleEnd = chatInputSrc.indexOf('/**\n   * 切模型前的上下文容量护栏', handleStart);
    expect(persistStart).toBeGreaterThan(-1);
    expect(persistEnd).toBeGreaterThan(persistStart);
    expect(handleEnd).toBeGreaterThan(handleStart);
    expect(chatInputSrc.slice(persistStart, persistEnd)).toContain(
      'onFastModeChange?.(enabled, options?.remoteDeviceId)',
    );
    expect(chatInputSrc.slice(handleStart, handleEnd)).toMatch(
      /syncSessionDraftModelPrefs\(\s*modelId,\s*\{ effort, fast: enabled \},\s*\{ remoteDeviceId: sourceRemoteDeviceId \}/,
    );

    const hookSrc = read('hooks/useCCAgentChat.ts');
    expect(hookSrc).toContain(
      'makerChatStore.setFastMode(sessionId, enabled, sourceRemoteDeviceId)',
    );
    const storeSrc = read('lib/makerChatStore.ts');
    const setFastStart = storeSrc.indexOf('async function setFastMode(');
    const setFastEnd = storeSrc.indexOf('async function setPlanMode(', setFastStart);
    expect(setFastStart).toBeGreaterThan(-1);
    expect(setFastEnd).toBeGreaterThan(setFastStart);
    const setFastBody = storeSrc.slice(setFastStart, setFastEnd);
    expect(setFastBody).toContain(
      'const remoteDeviceId = sourceRemoteDeviceId ?? getStickySessionDeviceId(sessionId);',
    );
    expect(setFastBody).toContain('makerApiForDevice(remoteDeviceId)');
  });

  it('effort 回调必须追踪 sticky deviceId 并向父级保留远程 scope', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const effortStart = src.indexOf('const handleEffortChange = useCallback(');
    const effortEnd = src.indexOf('// per-session 来源切换', effortStart);
    expect(effortStart).toBeGreaterThan(-1);
    expect(effortEnd).toBeGreaterThan(effortStart);
    const effortBody = src.slice(effortStart, effortEnd);
    expect(effortBody).toContain('onEffortDidChange?.(newEffort, sessionId, remoteDeviceId)');
    expect(effortBody).toMatch(/\[\s*activeModel,\s*sessionId,\s*deviceLinkDeviceId,/);

    const sessionViewSrc = read('features/cc-agent/CCAgentSessionView.tsx');
    const callbackStart = sessionViewSrc.indexOf('const handleEffortDidChange = useCallback(');
    const callbackEnd = sessionViewSrc.indexOf(
      'const handlePermissionModeDidChange',
      callbackStart,
    );
    expect(callbackStart).toBeGreaterThan(-1);
    expect(callbackEnd).toBeGreaterThan(callbackStart);
    const callbackBody = sessionViewSrc.slice(callbackStart, callbackEnd);
    expect(callbackBody).toContain('sourceRemoteDeviceId?: string');
    expect(callbackBody).toContain(
      'if (sourceRemoteDeviceId || getSessionDeviceId(targetSessionId)) return;',
    );
  });

  it('同模型 provider task 必须在 lane 内读取最新 committed effort', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const providerStart = src.indexOf('const performProviderChange = useCallback(');
    const sameModelStart = src.indexOf('// 同模型只切来源', providerStart);
    const applyEnd = src.indexOf(
      'await applyModelAndEffort(activeModel, targetEffort);',
      sameModelStart,
    );
    expect(providerStart).toBeGreaterThan(-1);
    expect(sameModelStart).toBeGreaterThan(providerStart);
    expect(applyEnd).toBeGreaterThan(sameModelStart);
    const body = src.slice(sameModelStart, applyEnd);
    expect(body).toContain('getCommittedEffort(sessionId) ?? activeEffort');
    expect(body).toContain('fallbackEffort: committedActiveEffort');
  });

  it('device-link draft active Fast 写穿必须带当前 effort,避免目标 model 继承旧 effort', () => {
    const src = read('features/cc-agent/NewMakerDraftRoute.tsx');
    const start = src.indexOf('const pushActiveDraftPref');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('.catch(() => {});', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    const activeEffort = body.indexOf('const activeEffort =');
    const payloadEffort = body.indexOf(
      '...(activeEffort !== undefined ? { effort: activeEffort } : {})',
    );
    expect(activeEffort).toBeGreaterThan(-1);
    // 没有显式目标(既有的 effort / fast 编辑入口)时仍回落当前 dlSel / seed 的档。
    expect(body).toMatch(/dlSel\?\.effort \?\? deviceLinkInitial\?\.effort/);
    expect(payloadEffort).toBeGreaterThan(activeEffort);
  });

  /**
   * 选中一行时的写穿必须用**本次 selection 的目标值**,不能读闭包里的旧运行配置:
   * `setDlSel` 尚未提交、跨引擎时 `switchVendor` 还在途,读闭包会把 B 的 effort / Fast
   * 以 active:true 写到 A 的偏好上(跨引擎连 agent 都是旧的)。
   */
  it('device-link draft 选中一行的写穿按目标 (agent, provider, model) 走,不读闭包旧值', () => {
    const src = read('features/cc-agent/NewMakerDraftRoute.tsx');

    // 1) pushActiveDraftPref 接收显式目标,且目标优先于当前状态。
    const pushStart = src.indexOf('const pushActiveDraftPref');
    const pushEnd = src.indexOf('.catch(() => {});', pushStart);
    expect(pushStart).toBeGreaterThan(-1);
    const pushBody = src.slice(pushStart, pushEnd);
    expect(pushBody).toContain('target?: {');
    expect(pushBody).toContain(
      'const model = target?.modelId ?? dlSel?.model ?? deviceLinkInitial?.model;',
    );
    expect(pushBody).toContain('agent: target?.agent ?? capabilityAgentKind');
    expect(pushBody).toMatch(/providerId: target\s*\r?\n?\s*\?\s*\(target\.providerId \?\? ''\)/);
    // 给了目标就**只**认目标的档 —— 不许再回落到上一个模型的 dlSel.effort。
    expect(pushBody).toMatch(/target\s*\r?\n?\s*\?\s*target\.effort/);

    // 2) handleUnifiedDraftSelect 的远程分支按本次 selection 传目标(跨引擎按目标 vendor 算 agent)。
    const selStart = src.indexOf('const handleUnifiedDraftSelect');
    expect(selStart).toBeGreaterThan(-1);
    const selEnd = src.indexOf('// ─── 用户改 workingDir', selStart);
    expect(selEnd).toBeGreaterThan(selStart);
    const selBody = src.slice(selStart, selEnd);
    const pushCall = selBody.indexOf('pushActiveDraftPref(');
    expect(pushCall).toBeGreaterThan(-1);
    const pushCallBody = selBody.slice(pushCall, selEnd);
    expect(pushCallBody).toContain(
      'agent: dbToMakerAgentKind(normalizeDbAgentKind(selection.vendor))',
    );
    expect(pushCallBody).toContain('providerId: selection.providerId');
    expect(pushCallBody).toContain('modelId: selection.modelId');
  });

  it('App active Fast-only 写穿不能改 lastByVendor model/effort 配对', () => {
    const src = read('App.tsx');
    const start = src.indexOf('if (active) {');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 700);
    expect(body).toContain(
      'const shouldPatchActiveModel = markModelChoice !== false || effort !== undefined;',
    );
    expect(body).toContain('if (shouldPatchActiveModel) {');
  });

  it('跨窗口 worktree 写穿只合并目标字段，main 镜像读取共享持久快照', () => {
    const src = read('App.tsx');
    expect(src).toContain('const draft = getDraftForOwnerPreferenceSync(owner.dataOwnerId);');
    expect(src).toContain('setWorktreePreference(worktreeEnabled === true);');
    expect(src).not.toContain('patchDraft({ worktreeEnabled: worktreeEnabled === true });');
  });

  it('本地切来源恢复 Fast 时必须写入目标 provider 的 session memory', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const handleStart = src.indexOf('const handleFastModeChange');
    expect(handleStart).toBeGreaterThan(-1);
    const handleBody = src.slice(handleStart, handleStart + 2200);
    expect(handleBody).toContain('memoryProviderId = effectiveSourceId');
    expect(handleBody).toContain(
      'modelMemory?.setFast(currentModelAgentKind, memoryProviderId, modelId, enabled)',
    );

    const applyStart = src.indexOf('const applyModelAndEffort = async');
    expect(applyStart).toBeGreaterThan(-1);
    const applyBody = src.slice(applyStart, applyStart + 5200);
    expect(applyBody).toContain('modelMemory?.setFast(');
    expect(applyBody).toMatch(
      /modelMemory\?\.setFast\(\s*currentModelAgentKind,\s*newProviderId,\s*modelId,\s*restoredFast,?\s*\)/,
    );
  });

  it('ChatInput 本地切来源把完整选择交给 main 原子落定后再更新 UI', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const start = src.indexOf('const applyModelAndEffort = async (modelId: string, eff: Effort)');
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('const handleNavigateToProviders', start);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    const runtimeGate = body.indexOf('await setModelWithFinalWindowConfirmation(');
    const atomicSelection = body.indexOf('effort: atomicEffort,', runtimeGate);
    const atomicFast = body.indexOf('fastMode: restoredFast,', atomicSelection);
    const applyUi = body.indexOf('applyProviderSelection();');
    expect(runtimeGate).toBeGreaterThan(-1);
    expect(atomicSelection).toBeGreaterThan(runtimeGate);
    expect(atomicFast).toBeGreaterThan(atomicSelection);
    expect(applyUi).toBeGreaterThan(-1);
    expect(atomicSelection).toBeLessThan(applyUi);
    expect(body).not.toContain('await sessionService.update(sessionId, {');
  });

  it('ChatInput 本地只切模型把完整选择交给 main 原子落定后再更新 UI', () => {
    const src = read('components/new-chat/ChatInput.tsx');
    const start = src.indexOf('const performModelChange = useCallback(');
    const end = src.indexOf('const handleModelChange = useCallback(', start);
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const body = src.slice(start, end);
    const runtimeGate = body.indexOf('await setModelWithFinalWindowConfirmation(');
    const atomicSelection = body.indexOf('effort: atomicEffort,', runtimeGate);
    const atomicFast = body.indexOf('fastMode: atomicFast,', atomicSelection);
    const applyUi = body.indexOf('onModelDidChange?.(newModelId)');
    expect(runtimeGate).toBeGreaterThan(-1);
    expect(atomicSelection).toBeGreaterThan(runtimeGate);
    expect(atomicFast).toBeGreaterThan(atomicSelection);
    expect(applyUi).toBeGreaterThan(-1);
    expect(atomicSelection).toBeLessThan(applyUi);
    expect(body).not.toContain('await sessionService.update(sessionId, {');
  });

  // 多端收敛核心:resolve interaction 必须广播 INTERACTION_DISMISSED,否则其它 renderer
  // (被控端自己 + 其它控制端 + 多窗口)面板卡住(真机实测的「两端点了不同步」)。
  it('main RESOLVE_INTERACTION handler 解决后广播 dismissed(dismissRendererInteraction)', () => {
    const src = readFileSync(resolve(__dirname, '../../main/maker-ipc/register.ts'), 'utf8');
    // handler 可以只委托 helper,但 helper 必须负责 resolved 广播和权威落库。
    // 截取窗口用下一个语法边界而非固定字符数:handler/helper 体量会随入参校验、
    // 注释增长,固定窗口会在无行为回归时误报(#329 曾把调用挤出 1000 字符窗口)。
    const handlerMatch = /ipcMain\.handle\(\s*MAKER_INVOKE\.RESOLVE_INTERACTION/.exec(src);
    const handlerStart = handlerMatch?.index ?? -1;
    expect(handlerStart).toBeGreaterThan(-1);
    const handlerEnd = src.indexOf('ipcMain.handle(', handlerStart + 1);
    const handlerBody = src.slice(handlerStart, handlerEnd === -1 ? undefined : handlerEnd);
    expect(handlerBody).toContain('resolvePendingInteraction(');
    const helperStart = src.indexOf('function resolvePendingInteraction');
    expect(helperStart).toBeGreaterThan(-1);
    // 顶层函数体内嵌套块都有缩进,列首 '\n}' 即 helper 自己的闭括号。
    const helperEnd = src.indexOf('\n}', helperStart);
    expect(helperEnd).toBeGreaterThan(-1);
    const body = src.slice(helperStart, helperEnd);
    expect(body).toContain('resolver.resolve(');
    expect(body).toContain('dismissRendererInteraction(');
    // F1:resolve 后被控端权威落库 ask/plan answered 状态。
    expect(body).toContain('persistInteractionDecision(');
    const persistStart = src.indexOf('function persistInteractionDecision');
    expect(persistStart).toBeGreaterThan(-1);
    const persistEnd = src.indexOf('\n}', persistStart);
    expect(persistEnd).toBeGreaterThan(-1);
    expect(src.slice(persistStart, persistEnd)).toContain('onInteractionResolved(');
  });

  // ── 全面审查批量修复(F1–F7)接线不变式:每条都是真机踩过 / 审查确认的「会话级直连未路由 /
  //    状态变更未广播收敛」家族残留,锁住防回归 ──────────────────────────────────────────
  const mainSrc = (rel: string) => readFileSync(resolve(__dirname, '../../main', rel), 'utf8');

  it.each(['answerUserQuestion', 'respondToPlanReview', 'cancelPlanReview', 'submitPlanReviewDecision'])(
    'F1: %s 本地远程都只由 main 落库，避免迟到提交覆盖权威决定', (name) => {
    const src = read('lib/makerChatStore.ts');
    const start = src.indexOf(`function ${name}(`);
    expect(start).toBeGreaterThan(-1);
    const end = src.indexOf('\nfunction ', start + 1);
    expect(src.slice(start, end === -1 ? undefined : end)).not.toContain('messageService');
  });

  it('F2: fork IPC handler 广播 sessions:created(否则 fork 会话在被控端/其它控制端不出现)', () => {
    const src = mainSrc('maker-ipc/fork.ts');
    expect(src).toContain('broadcastSessionCreated(session.id)');
    expect(src).toContain('emitSessionCreated');
    const helper = mainSrc('localDb/ipc/sessionCreatedBroadcast.ts');
    expect(helper).toContain("tapWindowBroadcast('local-db:sessions:created'");
  });

  it('F3: schedule / project-automation 的 broadcast 补 tapWindowBroadcast(否则远程不回流)', () => {
    for (const f of ['maker-ipc/schedule.ts', 'maker-ipc/project-automation.ts']) {
      const src = mainSrc(f);
      const start = src.indexOf('function broadcast(');
      expect(start, f).toBeGreaterThan(-1);
      expect(src.slice(start, start + 400), f).toContain('tapWindowBroadcast(channel, payload)');
    }
  });

  it('F6: scheduler 新会话在首条消息落库后广播 created 给 device-link 列表订阅者', () => {
    const runnerSrc = mainSrc('scheduler-host/runner.ts');
    const hostSrc = mainSrc('scheduler-host/index.ts');
    expect(runnerSrc).toContain('this.deps.onSessionCreated?.(session.id)');
    expect(hostSrc).toContain('onSessionCreated: broadcastSessionCreated');
  });

  it('F7: 周期 sessions:list 是有界窗口，只能 merge，不能截断远程分片', () => {
    const src = read('features/device-link/useDeviceLinkRemoteProjects.ts');
    expect(src).toContain("snapshotMode: 'merge'");
    expect(src).toContain("coalescingMode: 'weak'");
  });

  it('F8: 周期对账从实际 link status 启动，且状态 push 不被迟到快照覆盖', () => {
    const src = read('features/device-link/useDeviceLinkRemoteProjects.ts');
    expect(src).toContain('let linkOnline: boolean | null = null');
    expect(src).toContain("if (!linkStatusPushSeen) linkOnline = state.linkStatus === 'online'");
    expect(src).toContain('linkStatusPushSeen = true');
    // debounce 排队后仍按该目标的实时可读链路判断；健康直连无需等 relay 恢复。
    expect(src).toContain('if (!disposed && peerReadable(deviceId) && eligible.has(deviceId))');
  });

  it('F4: extraDirs 的本地/远程持久化均由 Main 会话事务拥有', () => {
    const src = read('features/cc-agent/CCAgentSessionView.tsx');
    const start = src.indexOf('handleExtraDirsChange');
    expect(start).toBeGreaterThan(-1);
    const body = src.slice(start, start + 1_000);
    expect(body).toContain('applyDirectoryGrantUpdate');
    expect(body).toContain('setExtraDirs');
    expect(body).not.toContain('persist:');

    const main = mainSrc('maker-ipc/register.ts');
    const transactionStart = main.indexOf('export function applyDirectoryGrants(');
    expect(transactionStart).toBeGreaterThan(-1);
    const transactionEnd = main.indexOf('export async function applyLibraryReadonlyExtraDir(', transactionStart);
    expect(transactionEnd).toBeGreaterThan(transactionStart);
    const transaction = main.slice(transactionStart, transactionEnd);
    expect(transaction).toContain('withSendToSessionLock(sessionId');
    expect(transaction).toContain('persist: (patch) => persistSessionFields(sessionId, patch)');
  });

  it('F5: loadAroundMessage 经 aroundMessagesFor 路由(远程隧道,不查控制端空库)', () => {
    const src = read('lib/makerChatStore.ts');
    expect(src).toContain('aroundMessagesFor(sessionId, messageId, view?.getSnapshot().ready ? { radius: 0 } : opts)');
  });

  it('F7: dispatch handleSubscriptionFrame 拒绝 legacy "*"(只 link-open 可订全量)', () => {
    const src = mainSrc('device-link/dispatch.ts');
    const predicateStart = src.indexOf('function isRemoteSubscriptionTopic');
    expect(predicateStart).toBeGreaterThan(-1);
    const predicate = src.slice(predicateStart, predicateStart + 500);
    expect(predicate).toContain("if (value === 'sessions') return true");
    expect(predicate).toContain("if (value.startsWith('session:'))");
    expect(predicate).toContain('return parseFsWatchTopic(value) !== null');

    const start = src.indexOf('function handleSubscriptionFrame');
    expect(start).toBeGreaterThan(-1);
    expect(src.slice(start, src.indexOf("const name = resolveControllerName", start))).toContain('o.topics.filter(isRemoteSubscriptionTopic)');
  });
});
