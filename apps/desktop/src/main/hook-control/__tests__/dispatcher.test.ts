import { withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import { setSessionRouteLockImplementation, withSessionRouteLock } from '../../localDb/sessionRouteLock';
/**
 * dispatcher 单测: 注入假 runner / bindings / store, 覆盖协议语义的全部分支 ——
 * 幂等回放、别名白名单、binding 复用(同 key 同 session)、接管(sessionId 路径
 * 及其两种拒绝)、排队 FIFO、turn.end 回推与离线缓存补发。
 */

import path from 'node:path';
import { mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  Session,
  TurnDispatchRejectedError,
  type AgentEvent,
  type AgentSessionHandle,
  type Capabilities,
  type TurnContinuationState,
} from '@cindy/maker-core';
import { observeHookTurn } from '../turnObserver';
import {
  onChannelTurn,
  captureHostWakeRoute,
  channelTurnReservation,
  createChannelTurnObserver,
  hostWakeRouteFor,
  runHostWake,
  type HostWakeRoute,
} from '../../maker-ipc/channelTurnSignal';
import { bindRuntimeRecoveryNotice } from '../../im/shared/runtimeRecoveryNotice';
import { setMainLocale } from '../../i18n.desktop';

import {
  HOOK_FEATURE_MESSAGE_OPS,
  HOOK_FEATURE_IM_QUESTIONS,
  HOOK_FEATURE_SESSION_RESULT,
  HOOK_FEATURE_TELEGRAM_CARD_OPS,
  HOOK_FEATURE_TELEGRAM_QUESTION_OPS,
  HOOK_FEATURE_TELEGRAM_COMMANDS,
  HOOK_FEATURE_TELEGRAM_FINAL_OPS,
  HOOK_FEATURE_TELEGRAM_PROGRESS_OPS,
  HOOK_FEATURE_TURN_DELIVERY,
  HOOK_FEATURE_X_MEDIA_RELAY,
  HOOK_FEATURE_TURN_REOPEN,
  type HookMessage,
  type TaskDispatchPayload,
} from '@cindy/slack-hook-protocol';

import {
  buildHookSessionTitle,
  createHookDispatcher,
  normalizeTaskSource,
  type HookContinuationWatchRequest,
  type HookDispatcherDeps,
  type HookRunOutcome,
  type HookRunRequest,
  type HookSessionRunner,
  type PrepareWorktreeResult,
} from '../dispatcher';
import type { HookMediaStore } from '../../cindy-media/hookOutbox';
import type { HookBindingStore } from '../bindings';
import { isPathWithin } from '../paths';
import { createHookRequestLedger, type HookRequestLedger, type HookTerminalRecord } from '../requestLedger';
import type { HookConnectionConfig } from '../store';

const noopLog = { info: () => {}, warn: () => {} };

const WS_DIR = path.resolve('/repos/xdmaker');
const DIALOGUE_ROOT = path.resolve('/userdata/dialogues');

const CONFIG: HookConnectionConfig = {
  id: 'conn-1',
  name: 'my-hooks',
  url: 'wss://x',
  enabled: true,
  workspaces: { xdmaker: WS_DIR },
  createdAt: 0,
};

function dialogueDep() {
  const allocated: string[] = [];
  return {
    allocated,
    dep: {
      rootDir: () => DIALOGUE_ROOT,
      allocateDir: async (sessionId: string) => {
        const dir = path.join(DIALOGUE_ROOT, '2026-07-07', sessionId);
        allocated.push(dir);
        return dir;
      },
    },
  };
}

/** 内存 binding(与文件实现同语义: 只存 externalKey -> sessionId)。 */
function memoryBindings(): HookBindingStore {
  const map = new Map<string, string>();
  const k = (c: string, e: string): string => `${c}|${e}`;
  return {
    get: (c, e) => map.get(k(c, e)) ?? null,
    set: (c, e, s) => void map.set(k(c, e), s),
    remove: (c, e) => void map.delete(k(c, e)),
  };
}

function memoryTerminalLedger(): HookRequestLedger & { records: HookTerminalRecord[] } {
  const records: HookTerminalRecord[] = [];
  return {
    records,
    get(connectionId, requestId) {
      return (
        records.findLast(
          (record) => record.connectionId === connectionId && record.requestId === requestId,
        ) ?? null
      );
    },
    listPending(connectionId) {
      return records
        .filter((record) => record.connectionId === connectionId && record.delivery === 'pending')
        .sort((a, b) => a.completedAt - b.completedAt);
    },
    set(record) {
      const index = records.findIndex(
        (candidate) =>
          candidate.connectionId === record.connectionId &&
          candidate.requestId === record.requestId,
      );
      if (index >= 0) records.splice(index, 1);
      records.push(structuredClone(record));
      return true;
    },
    markSent(connectionId, requestId) {
      const record = records.findLast(
        (candidate) => candidate.connectionId === connectionId && candidate.requestId === requestId,
      );
      if (!record) return false;
      record.delivery = 'sent';
      return true;
    },
  };
}

/**
 * 可控假 runner: run 挂起直到测试显式 resolve —— 用于验证排队;
 * sessions 表模拟 inspect。
 */
function fakeRunner(opts?: { sessions?: Record<string, { workingDir: string; usable: boolean; companionOwned?: boolean }> }) {
  const sessions = opts?.sessions ?? {};
  const calls: HookRunRequest[] = [];
  const resolvers: Array<(o: HookRunOutcome) => void> = [];
  const busy = new Set<string>();
  const runner: HookSessionRunner = {
    isBusy: (id) => busy.has(id),
    inspect: async (id) => (sessions[id] ? { ...sessions[id] } : null),
    run: (req) => {
      calls.push(req);
      return new Promise<HookRunOutcome>((resolve) => resolvers.push(resolve));
    },
  };
  return {
    runner,
    calls,
    busy,
    /** 结束最早一个挂起的 run。 */
    finish(outcome?: Partial<HookRunOutcome>) {
      const r = resolvers.shift();
      if (!r) throw new Error('no pending run');
      r({ status: 'ok', finalText: 'done', errorMessage: null, durationMs: 5, ...outcome });
    },
    pendingCount: () => resolvers.length,
  };
}

/** 收集出帧的 send。 */
function collector(online = true) {
  const sent: HookMessage[] = [];
  let up = online;
  return {
    sent,
    setOnline: (v: boolean) => (up = v),
    send: (m: HookMessage): boolean => {
      if (!up) return false;
      sent.push(m);
      return true;
    },
    /** 最后一帧某类型的 payload。 */
    last<T extends HookMessage['type']>(type: T) {
      const hits = sent.filter((m) => m.type === type);
      return hits.length ? (hits[hits.length - 1] as Extract<HookMessage, { type: T }>) : null;
    },
    ofType<T extends HookMessage['type']>(type: T) {
      return sent.filter((m): m is Extract<HookMessage, { type: T }> => m.type === type);
    },
  };
}

function dispatch(overrides: Partial<TaskDispatchPayload> = {}): TaskDispatchPayload {
  return {
    requestId: 'req-1',
    externalKey: 'team-slack:C1:1.1',
    workspace: 'xdmaker',
    sessionId: null,
    prompt: '干活',
    ...overrides,
  };
}

/**
 * 官方 bot 的 ack 表情走 msg.op。用 Telegram 的 lane key + 触发消息 id 构造
 * 一条会真的产生表情的派发(Slack 的固件不带 source.triggerMessageId, 表情整体
 * 跳过)。
 */
function telegramDispatch(overrides: Partial<TaskDispatchPayload> = {}): TaskDispatchPayload {
  return dispatch({
    externalKey: 'telegram:group:bot:-100200:user-7:g1',
    source: { im: 'telegram', triggerMessageId: '55' },
    ...overrides,
  });
}

function reactionEmojis(sent: readonly HookMessage[]): string[] {
  return sent
    .filter((m) => m.type === 'msg.op')
    .map((m) => (m.payload as { action: { emoji?: string } }).action.emoji ?? '');
}

async function tick(times = 10): Promise<void> {
  for (let i = 0; i < times; i++) await Promise.resolve();
}

function makeDispatcher(overrides?: {
  getConnection?: HookDispatcherDeps['getConnection'];
  runner?: HookSessionRunner;
  bindings?: HookBindingStore;
  terminalLedger?: HookRequestLedger;
  mediaStore?: HookMediaStore;
  config?: HookConnectionConfig | null;
  prepareWorktree?: HookDispatcherDeps['prepareWorktree'];
  prepareWorktreeTimeoutMs?: HookDispatcherDeps['prepareWorktreeTimeoutMs'];
  buildContextPrefix?: HookDispatcherDeps['buildContextPrefix'];
  collectGroupHistoryImages?: HookDispatcherDeps['collectGroupHistoryImages'];
  dialogue?: HookDispatcherDeps['dialogue'];
  abortSession?: HookDispatcherDeps['abortSession'];
  archiveSessionRow?: HookDispatcherDeps['archiveSessionRow'];
  restoreArchivedSession?: HookDispatcherDeps['restoreArchivedSession'];
  subscribeUiContinuation?: HookDispatcherDeps['subscribeUiContinuation'];
  subscribeUiSessionIntervention?: HookDispatcherDeps['subscribeUiSessionIntervention'];
  subscribeUiTurnDispatching?: HookDispatcherDeps['subscribeUiTurnDispatching'];
  subscribeUiTurnUndispatched?: HookDispatcherDeps['subscribeUiTurnUndispatched'];
  subscribeChannelTurn?: HookDispatcherDeps['subscribeChannelTurn'];
  accountInitiallyActive?: boolean;
  resolveOwnerDisplayName?: HookDispatcherDeps['resolveOwnerDisplayName'];
  getLocale?: HookDispatcherDeps['getLocale'];
  log?: HookDispatcherDeps['log'];
}) {
  const bindings = overrides?.bindings ?? memoryBindings();
  const fr = fakeRunner();
  const runner = overrides?.runner ?? fr.runner;
  const d = createHookDispatcher({
    getConnection:
      overrides?.getConnection ??
      (() => (overrides?.config === undefined ? CONFIG : overrides.config)),
    bindings,
    terminalLedger: overrides?.terminalLedger,
    mediaStore: overrides?.mediaStore,
    runner,
    prepareWorktree: overrides?.prepareWorktree,
    prepareWorktreeTimeoutMs: overrides?.prepareWorktreeTimeoutMs,
    buildContextPrefix: overrides?.buildContextPrefix,
    collectGroupHistoryImages: overrides?.collectGroupHistoryImages,
    dialogue: overrides?.dialogue,
    abortSession: overrides?.abortSession,
    archiveSessionRow: overrides?.archiveSessionRow,
    restoreArchivedSession: overrides?.restoreArchivedSession,
    subscribeUiContinuation: overrides?.subscribeUiContinuation,
    subscribeUiSessionIntervention: overrides?.subscribeUiSessionIntervention,
    subscribeUiTurnDispatching: overrides?.subscribeUiTurnDispatching,
    subscribeUiTurnUndispatched: overrides?.subscribeUiTurnUndispatched,
    subscribeChannelTurn: overrides?.subscribeChannelTurn,
    accountInitiallyActive: overrides?.accountInitiallyActive,
    resolveOwnerDisplayName: overrides?.resolveOwnerDisplayName,
    getLocale: overrides?.getLocale,
    log: overrides?.log ?? noopLog,
  });
  return { d, bindings, fr };
}


// 这些用例断言中文控制文案：显式切到 zh-CN，结束后复位为 en。
beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => { setMainLocale('en'); setSessionRouteLockImplementation(null); });

describe('任务失败原因进主日志(issue #5912)', () => {
  it('runner 抛出路由不可用: 主日志记 requestId / 渠道 / 原因, turn.end 带同一 errorMessage', async () => {
    const message =
      'hook session route unavailable: selected provider "openai" cannot serve model "claude-test"。请在 设置 → IM 机器人 中为这个渠道的工作目录重新选择模型。';
    const runner: HookSessionRunner = {
      isBusy: () => false,
      inspect: async () => null,
      run: async () => {
        throw new Error(message);
      },
    };
    const log = { info: vi.fn(), warn: vi.fn() };
    const { d } = makeDispatcher({ runner, log });
    const c = collector();
    d.onConnected('conn-1', c.send);
    await d.handleDispatch('conn-1', dispatch({ requestId: 'req-route', source: { im: 'x' } }), c.send);
    await tick();

    expect(log.warn).toHaveBeenCalledWith(
      `hook task req-route failed: im=x via=throw reason=${message}`,
    );
    expect(c.last('turn.end')?.payload).toMatchObject({ status: 'error', errorMessage: message });
    d.dispose();
  });

  it('其它失败原因不原样进日志, 只记类别', async () => {
    const fr = fakeRunner();
    const log = { info: vi.fn(), warn: vi.fn() };
    const { d } = makeDispatcher({ runner: fr.runner, log });
    const c = collector();
    d.onConnected('conn-1', c.send);
    await d.handleDispatch('conn-1', dispatch({ requestId: 'req-other' }), c.send);
    await tick();
    fr.finish({ status: 'error', finalText: '', errorMessage: 'ENOENT /Users/someone/secret/path' });
    await tick();

    expect(log.warn).toHaveBeenCalledWith('hook task req-other failed: im=none via=outcome reason=unclassified');
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain('/Users/someone');
    d.dispose();
  });

  // Hook main logs must classify known structured maker-core failure reasons (such as
  // codex_reconnect_stalled and upstream-overload) instead of logging reason=unclassified,
  // while still blocking arbitrary paths or unknown strings from leaking into logs (unit tier).
  it.each([
    {
      requestId: 'req-stall',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'The model connection has been retrying for 120s without making progress; the turn was interrupted automatically.',
        errorReason: 'codex_reconnect_stalled',
      },
      expectedReason: 'codex_reconnect_stalled',
    },
    {
      requestId: 'req-overload-reason',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: '⚠️ 模型服务繁忙：上游暂时没有可用容量。',
        errorReason: 'upstream-overload',
      },
      expectedReason: 'upstream-overload',
    },
    {
      requestId: 'req-overload-upper',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'stream disconnected before completion',
        errorReason: 'UPSTREAM_OVERLOADED',
      },
      expectedReason: 'upstream-overload',
    },
    {
      requestId: 'req-overload-message-only',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'Selected model is at capacity. Please try a different model.',
      },
      expectedReason: 'upstream-overload',
    },
    {
      requestId: 'req-stall-message-only',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'The model connection has been retrying for 120s without making progress; the turn was interrupted automatically.',
      },
      expectedReason: 'codex_reconnect_stalled',
    },
    {
      requestId: 'req-session-closed-live',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'Session closed before the current turn delivered a terminal event',
      },
      expectedReason: 'session_closed_mid_turn',
    },
    {
      requestId: 'req-remote-offline-reason',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: '运行 Agent 的电脑「Cindy’s Mac mini」当前离线，这个任务暂时无法继续。',
        errorReason: 'remote_agent_offline',
      },
      expectedReason: 'remote_agent_offline',
    },
    {
      requestId: 'req-remote-share-paused-raw',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: '[REMOTE_AGENT_SHARE_PAUSED] owner paused share',
      },
      expectedReason: 'remote_agent_share_paused',
    },
    {
      requestId: 'req-unknown-reason',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'secret /Users/dash/private.txt',
        errorReason: 'custom/unsafe/reason',
      },
      expectedReason: 'unclassified',
    },
  ])('classifies hook failure log reason for $requestId -> $expectedReason', async ({ requestId, outcome, expectedReason }) => {
    const fr = fakeRunner();
    fr.runner.inspect = async () => ({ workingDir: '/repo', usable: true });
    const log = { info: vi.fn(), warn: vi.fn() };
    const { d } = makeDispatcher({ runner: fr.runner, log });
    const c = collector();
    d.onConnected('conn-1', c.send);
    await d.handleDispatch('conn-1', dispatch({ requestId, source: { im: 'feishu' } }), c.send);
    await tick();
    fr.finish(outcome);
    await tick();

    expect(log.warn).toHaveBeenCalledWith(
      `hook task ${requestId} failed: im=feishu via=outcome reason=${expectedReason}`,
    );
    expect(log.warn.mock.calls.flat().join('\n')).not.toContain('/Users/dash');
    d.dispose();
  });

  it('settles as cancelled when bound session is archived mid-turn', async () => {
    const fr = fakeRunner();
    const log = { info: vi.fn(), warn: vi.fn() };
    const { d } = makeDispatcher({ runner: fr.runner, log });
    const c = collector();
    d.onConnected('conn-1', c.send);
    await d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'req-archived-mid-turn', source: { im: 'telegram' } }),
      c.send,
    );
    await tick();
    const sid = fr.calls[0]!.sessionId;
    fr.runner.inspect = vi.fn(async () => ({ workingDir: '/repo', usable: false }));
    fr.finish({
      status: 'error',
      finalText: '',
      errorMessage: 'Session closed before the current turn delivered a terminal event',
    });
    await tick();

    const turnEnd = c.ofType('turn.end').find((m) => m.payload.requestId === 'req-archived-mid-turn');
    expect(turnEnd?.payload).toMatchObject({
      status: 'cancelled',
      errorMessage: null,
    });
    expect(log.warn).not.toHaveBeenCalledWith(expect.stringContaining('req-archived-mid-turn failed'));
    expect(fr.runner.inspect).toHaveBeenCalledWith(sid);
    d.dispose();
  });
});

describe('background results during normal turn delivery', () => {
  it.each(['telegram:dm:bot:user:g0', 'slack:T:C:1.2'])('%s observes the next turn before the previous run returns', async (externalKey) => {
    let signal!: Parameters<NonNullable<HookDispatcherDeps['subscribeChannelTurn']>>[0];
    const fr = fakeRunner();
    const watches: HookContinuationWatchRequest[] = [];
    fr.runner.watchContinuation = (req) => { watches.push(req); req.onClaim(); return vi.fn(); };
    const bindings = memoryBindings();
    bindings.findBySession = (sessionId) => bindings.get('conn-1', externalKey) === sessionId
      ? [{ connectionId: 'conn-1', externalKey }] : [];
    const { d } = makeDispatcher({ runner: fr.runner, bindings,
      subscribeChannelTurn: (cb) => { signal = cb; return vi.fn(); },
    });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_SESSION_RESULT]);
    await d.handleDispatch('conn-1', dispatch({ externalKey }), c.send);
    await tick();
    const req = fr.calls[0]!;
    signal(req.sessionId, req.workingDir, 'starting');
    expect(watches).toHaveLength(0);
    req.onTurnTerminal?.();
    signal(req.sessionId, req.workingDir, 'starting', 'other-task');
    expect(watches).toHaveLength(1);
    watches[0]!.onSettling?.();
    watches[0]!.onEnd({ status: 'ok', finalText: 'next result', errorMessage: null, durationMs: 1 });
    fr.finish({ finalText: 'original result' });
    await tick();
    expect(c.ofType('turn.end').map((frame) => [frame.payload.background, frame.payload.finalText]))
      .toEqual([[true, 'next result'], [undefined, 'original result']]);
    d.dispose();
  });
});

describe('harness wake-ups of an IM-bound task (real Session)', () => {
  /** Claude-like handle: the test pushes provider events, including turns no send started. */
  function wakeableSession(id: string) {
    const queue: Array<AgentEvent | null> = [];
    let waiter: ((event: AgentEvent | null) => void) | null = null;
    let running = false;
    const continuations = new Map<number, TurnContinuationState>();
    const push = (event: AgentEvent | null) => {
      if (!waiter) { queue.push(event); return; }
      const deliver = waiter;
      waiter = null;
      deliver(event);
    };
    const handle = {
      id: 'claude', agentKind: 'claude-code', model: 'm',
      send: vi.fn(async () => { running = true; }),
      steer: vi.fn(async () => {}),
      abort: vi.fn(async () => {}),
      close: vi.fn(async () => { running = false; push(null); }),
      isTurnRunning: () => running,
      setInteractionResolver() {},
      beginTurnContinuationWait: (continuationId?: number) =>
        continuationId === undefined ? null : continuations.get(continuationId) ?? null,
      async *events() {
        for (;;) {
          const next = queue.length > 0
            ? queue.shift() ?? null
            : await new Promise<AgentEvent | null>((resolve) => { waiter = resolve; });
          if (next === null) return;
          yield next;
        }
      },
    } as unknown as AgentSessionHandle;
    const logger = { ...noopLog, debug() {}, trace() {}, error() {}, fatal() {}, child() { return this; } };
    const session = new Session({ id, agentKind: 'claude-code', workDir: WS_DIR,
      handle, capabilities: {} as Capabilities, logger, turnStallMs: 0 });
    // Production wiring: maker-ipc/sessionTurnObserver.ts.
    session.setTurnLifecycleObserver({
      ...createChannelTurnObserver(session),
      onTerminal: () => undefined,
    });
    return {
      session,
      handle,
      continuations,
      /** One provider event; a terminal `done` without keepRunning flips the handle idle. */
      async emit(event: Partial<AgentEvent>, opts: { keepRunning?: boolean } = {}) {
        if (event.type !== 'done' || opts.keepRunning) running = true;
        else running = false;
        push({ source: 'claude-code', data: {}, ...event } as AgentEvent);
        await new Promise((resolve) => setTimeout(resolve, 0));
      },
    };
  }

  function hookSessionObserver(session: Session, onTurnTerminal?: () => void) {
    return observeHookTurn(session, {
      ...(onTurnTerminal ? { onTurnTerminal } : {}),
      onSilentStopSettled: () => () => {},
      log: noopLog,
    });
  }

  it.each(['telegram:group:bot:-100200:user-7:g1', 'slack:T:C:1.2'])(
    '%s keeps desktop-started background results in Cindy after a channel turn', async (externalKey) => {
    let live: ReturnType<typeof wakeableSession> | undefined;
    const run = vi.fn(async (req: HookRunRequest): Promise<HookRunOutcome> => {
      live = wakeableSession(req.sessionId);
      const observer = hookSessionObserver(live.session, req.onTurnTerminal);
      await live.session.send(req.prompt, { origin: { kind: 'user', surface: 'im' } });
      await observer.finished;
      return { status: 'ok', finalText: observer.finalText(), errorMessage: null, durationMs: 1 };
    });
    // Same shape as session-runner's watchContinuation: observe from the claim, settle on the turn end.
    const watchContinuation = vi.fn((req: HookContinuationWatchRequest) => {
      const observer = hookSessionObserver(live!.session, () => req.onSettling?.());
      req.onClaim();
      void observer.finished.then(
        () => req.onEnd({ status: 'ok', finalText: observer.finalText(), errorMessage: null, durationMs: 1 }),
        (error: unknown) => req.onEnd({ status: 'error', finalText: '', errorMessage: String(error), durationMs: 1 }),
      );
      return () => observer.stop();
    });
    const bindings = memoryBindings();
    bindings.findBySession = (sessionId) => bindings.get('conn-1', externalKey) === sessionId
      ? [{ connectionId: 'conn-1', externalKey }] : [];
    let signal!: Parameters<NonNullable<HookDispatcherDeps['subscribeChannelTurn']>>[0];
    const { d } = makeDispatcher({
      runner: { isBusy: () => false, inspect: async () => null, run, watchContinuation },
      bindings,
      // Production wiring: hook-control/ipc.ts.
      subscribeChannelTurn: (listener) => {
        signal = listener;
        return onChannelTurn((session, phase, source) => listener(session.id, session.workDir, phase, source));
      },
    });
    expect(signal).toBeDefined();
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_SESSION_RESULT]);
    const turnEnds = () => c.ofType('turn.end').map((frame) => [frame.payload.background ?? false, frame.payload.finalText]);
    try {
      d.handleDispatch('conn-1', dispatch({ externalKey }), c.send);
      await vi.waitFor(() => expect(live).toBeDefined());
      const h = live!;
      // The hook turn launches background agents and replies; the wake task claim keeps it open,
      // so the first wake-up belongs to the hook turn and is not sent a second time.
      await h.emit({ type: 'text', data: { text: 'Still working.', isFinal: true } }, { keepRunning: true });
      h.continuations.set(1, 'awaiting');
      await h.emit({ type: 'done', turnContinuationId: 1 }, { keepRunning: true });
      h.continuations.set(1, 'active');
      await h.emit({ type: 'text', data: { text: 'Agent A finished.', isFinal: true } }, { keepRunning: true });
      await h.emit({ type: 'done' });
      await vi.waitFor(() => expect(turnEnds()).toHaveLength(1));
      expect(turnEnds()[0]![0]).toBe(false);
      expect(turnEnds()[0]![1]).toContain('Agent A finished.');

      // Background subagent output while the task is idle is not a turn.
      await h.emit({ type: 'text', data: { text: 'subagent notes' }, agentMeta: { parentUuid: 'toolu_b' } });
      expect(watchContinuation).not.toHaveBeenCalled();

      // Claude wakes the session itself for each later task notification: no send, no hook request.
      for (const report of ['Agent B finished.', 'Final report.']) {
        await h.emit({ type: 'thinking', data: { text: 'task notification' } }, { keepRunning: true });
        await h.emit({ type: 'text', data: { text: report, isFinal: true } }, { keepRunning: true });
        await h.emit({ type: 'done' });
        await vi.waitFor(() => expect(turnEnds().at(-1)).toEqual([true, report]));
      }

      // Typed on the desktop: Session.send without other-task stamp stays in the app.
      await h.session.send('desktop question');
      await h.emit({ type: 'text', data: { text: 'desktop answer', isFinal: true } }, { keepRunning: true });
      await h.emit({ type: 'done' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(turnEnds()).toHaveLength(3);
      // Regression: a task created in Slack later runs tests from Cindy. Their completion
      // wakes the provider without Session.send; it must inherit the desktop destination.
      for (const report of ['Desktop test results.', 'Desktop final report.']) {
        await h.emit({ type: 'text', data: { text: report, isFinal: true } });
        await h.emit({ type: 'done' });
        expect(turnEnds()).toHaveLength(3);
      }
      // A failed channel send must not turn the previous desktop work into channel output.
      vi.mocked(h.handle.send).mockRejectedValueOnce(new TurnDispatchRejectedError('rejected'));
      await expect(h.session.send('rejected channel request', { origin: { kind: 'user', surface: 'im' } }))
        .resolves.toEqual({ accepted: false, reason: 'provider-rejected-before-dispatch' });
      await expect(h.session.send('failed channel request', {
        origin: { kind: 'user', surface: 'im' },
        beforeProviderStart: async () => { throw new Error('preflight failed'); },
      })).rejects.toThrow('preflight failed');
      await h.emit({ type: 'text', data: { text: 'More desktop results.', isFinal: true } });
      await h.emit({ type: 'done' });
      expect(turnEnds()).toHaveLength(3);

      // An actual new other-task request changes the destination again, including later wakes.
      await h.session.send('other task request', { onTurnReserved: channelTurnReservation(h.session, 'other-task') });
      await h.emit({ type: 'text', data: { text: 'Other task result.', isFinal: true } });
      await h.emit({ type: 'done' });
      await h.emit({ type: 'text', data: { text: 'Other task background result.', isFinal: true } });
      await h.emit({ type: 'done' });
      expect(turnEnds().slice(-2)).toEqual([[true, 'Other task result.'], [true, 'Other task background result.']]);
      expect(run).toHaveBeenCalledOnce();
      expect(c.ofType('turn.end').filter((frame) => frame.payload.background).every(
        (frame) => frame.payload.externalKey === externalKey && frame.payload.sessionId === h.session.id,
      )).toBe(true);
    } finally {
      d.dispose();
      await live?.session.close();
    }
  });

  // Regression (2026-12-05, official Telegram group): the turn asked the owner to sign in through an
  // input handoff and ended; the continuation Cindy sent after sign-in produced the result, which
  // stayed in Cindy. The route is captured as the handoff starts and outlives the runtime (the
  // continuation may cold-resume the task). It holds only while no app turn was dispatched since,
  // and only the host's own dispatch carries it: the same clientId typed elsewhere is an app turn.
  it('returns an input handoff continuation to the chat whose turn asked for it, and nothing else', async () => {
    const externalKey = 'telegram:group:bot:-100200:user-7:g1';
    let live: ReturnType<typeof wakeableSession> | undefined;
    const run = vi.fn(async (req: HookRunRequest): Promise<HookRunOutcome> => {
      live = wakeableSession(req.sessionId);
      const observer = hookSessionObserver(live.session, req.onTurnTerminal);
      await live.session.send(req.prompt, { origin: { kind: 'user', surface: 'im' } });
      await observer.finished;
      return { status: 'ok', finalText: observer.finalText(), errorMessage: null, durationMs: 1 };
    });
    let watchedEnds = 0;
    const watchContinuation = vi.fn((req: HookContinuationWatchRequest) => {
      const observer = hookSessionObserver(live!.session, () => req.onSettling?.());
      req.onClaim();
      void observer.finished.then(
        () => req.onEnd({ status: 'ok', finalText: observer.finalText(), errorMessage: null, durationMs: 1 }),
        (error: unknown) => req.onEnd({ status: 'error', finalText: '', errorMessage: String(error), durationMs: 1 }),
      ).finally(() => { watchedEnds += 1; });
      return () => observer.stop();
    });
    const bindings = memoryBindings();
    bindings.findBySession = (sessionId) => bindings.get('conn-1', externalKey) === sessionId
      ? [{ connectionId: 'conn-1', externalKey }] : [];
    const { d } = makeDispatcher({
      runner: { isBusy: () => false, inspect: async () => null, run, watchContinuation },
      bindings,
      subscribeChannelTurn: (listener) =>
        onChannelTurn((session, phase, source) => listener(session.id, session.workDir, phase, source)),
    });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_SESSION_RESULT]);
    const turnEnds = () => c.ofType('turn.end').map((frame) => [frame.payload.background ?? false, frame.payload.finalText]);
    // Production send boundary (idle direct send in register.ts; the queued path resolves the
    // same route from the item's receipt in makerSendTransaction).
    const send = (clientId: string, text: string, opts?: { origin: { kind: 'user'; surface: 'im' } }) =>
      live!.session.send(text, {
        ...opts,
        onTurnReserved: channelTurnReservation(live!.session, hostWakeRouteFor(live!.session.id, clientId)),
      });
    // register.ts inputHandoffContinuation: the host dispatch of the handoff's own input.
    const continueHandoff = (route: HostWakeRoute | undefined, requestId: string) => {
      const clientId = `input-handoff-result:${requestId}`;
      return runHostWake(route, live!.session.id, clientId, () => send(clientId, '[Input handoff ended] status=succeeded'));
    };
    const answer = async (text: string) => {
      await live!.emit({ type: 'text', data: { text, isFinal: true } }, { keepRunning: true });
      await live!.emit({ type: 'done' });
    };
    try {
      d.handleDispatch('conn-1', dispatch({ externalKey }), c.send);
      await vi.waitFor(() => expect(live).toBeDefined());
      const sessionId = live!.session.id;
      // The agent asks for the handoff during the chat's turn (input-handoff service launch).
      await live!.emit({ type: 'text', data: { text: 'Sign-in handoff started; I will continue once you are in.', isFinal: true } },
        { keepRunning: true });
      const asked = captureHostWakeRoute(sessionId);
      await live!.emit({ type: 'done' });
      await vi.waitFor(() => expect(turnEnds()).toEqual([[false, 'Sign-in handoff started; I will continue once you are in.']]));

      // The task's runtime was closed while the owner signed in; the continuation cold-resumes it.
      await live!.session.close();
      live = wakeableSession(sessionId);
      await continueHandoff(asked, 'r1');
      await answer('Juice-1 results.');
      await vi.waitFor(() => expect(turnEnds().at(-1)).toEqual([true, 'Juice-1 results.']));

      // The same id typed in the app is not the host's dispatch: it stays in Cindy, and as an
      // app turn it also keeps a later continuation there.
      const beforeAppTurn = captureHostWakeRoute(sessionId);
      await send('input-handoff-result:r2', 'typed in the app');
      await answer('app answer');
      await continueHandoff(beforeAppTurn, 'r2');
      await answer('after app turn');

      // A handoff asked for in an app turn stays there even if a chat turn came in meanwhile.
      const askedInApp = captureHostWakeRoute(sessionId);
      await send('chat-input', 'meanwhile in the chat', { origin: { kind: 'user', surface: 'im' } });
      await answer('chat answer');
      await continueHandoff(askedInApp, 'r3');
      await answer('desktop handoff result');

      await vi.waitFor(() => expect(watchedEnds).toBe(5));
      expect(turnEnds()).toEqual([
        [false, 'Sign-in handoff started; I will continue once you are in.'],
        [true, 'Juice-1 results.'],
      ]);
      expect(run).toHaveBeenCalledOnce();
    } finally {
      d.dispose();
      await live?.session.close();
    }
  });
});

describe('post-terminal runtime recovery delivery', () => {
  it.each([
    ['en', 'Pi extensions could not be refreshed. Restart Cindy before using Pi again.'],
    ['zh-CN', 'Pi 扩展未能完成刷新。请重启 Cindy 后再使用 Pi。'],
    ['zh-TW', 'Pi 擴充功能未能完成重新整理。請重新啟動 Cindy 後再使用 Pi。'],
    ['ja', 'Pi 拡張機能を更新できませんでした。Pi を再び使用する前に Cindy を再起動してください。'],
    ['ko', 'Pi 확장을 새로 고치지 못했습니다. Pi를 다시 사용하기 전에 Cindy를 다시 시작하세요.'],
  ] as const)('delivers localized %s recovery after the observer unsubscribes, without replay', async (locale, expected) => {
    setMainLocale(locale);
    let terminal!: () => void;
    const terminalReady = new Promise<void>(resolve => { terminal = resolve; });
    let end!: () => void;
    const ended = new Promise<void>(resolve => { end = resolve; });
    let failClose!: () => void;
    const closeReady = new Promise<void>(resolve => { failClose = resolve; });
    let running = false;
    const handle = {
      id: 'pi', agentKind: 'pi', model: 'm',
      send: vi.fn(async () => { running = true; }),
      close: vi.fn(async () => { await closeReady; throw new Error('exit unconfirmed'); }),
      isTurnRunning: () => running, setInteractionResolver() {},
      async *events() {
        await terminalReady;
        yield { type: 'text', source: 'pi', data: { text: 'saved result', isFinal: true } } as AgentEvent;
        running = false;
        yield { type: 'done', source: 'pi', data: { status: 'completed' } } as AgentEvent;
        await ended;
      },
    } as unknown as AgentSessionHandle;
    const logger = { ...noopLog, debug() {}, trace() {}, error() {}, fatal() {}, child() { return this; } };
    const session = new Session({ id: 'task', agentKind: 'pi', workDir: WS_DIR,
      handle, capabilities: {} as Capabilities, logger, turnStallMs: 0 });
    let delivery: Promise<boolean> | undefined;
    const noticeResult = vi.fn();
    const run = vi.fn(async (req: HookRunRequest): Promise<HookRunOutcome> => {
      const observer = observeHookTurn(session, { onSilentStopSettled: () => () => {}, log: noopLog });
      await session.send(req.prompt, { beforeProviderStart: () => {
        bindRuntimeRecoveryNotice(session, text => {
          delivery = req.onRuntimeRecovery!(text);
          void delivery.then(noticeResult);
          return delivery;
        }, noopLog);
      } });
      await session.closeAfterCurrentTurn({ failureEvent: () => ({ type: 'text', data: {
        text: 'restart-cindy-to-refresh-packages', isFinal: true,
      } }) });
      terminal();
      await observer.finished;
      return { status: 'ok', finalText: observer.finalText(), errorMessage: null, durationMs: 1 };
    });
    const { d } = makeDispatcher({ runner: { isBusy: () => false, inspect: async () => null, run } });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    try {
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await vi.waitFor(() => expect(c.ofType('turn.end')).toHaveLength(1));
      expect(c.ofType('turn.end')[0]?.payload).toMatchObject({ status: 'ok', finalText: 'saved result' });
      failClose();
      await vi.waitFor(() => expect(session.getStatus()).toBe('error'));
      const notices = c.ofType('msg.op').filter(m => m.payload.action.kind === 'send');
      expect(notices).toHaveLength(1);
      expect(notices[0]?.payload).toMatchObject({ scope: { externalKey: telegramDispatch().externalKey },
        action: { kind: 'send', text: expected } });
      expect(JSON.stringify(notices)).not.toContain('restart-cindy-to-refresh-packages');
      expect(notices[0]?.payload.requestId).toBeUndefined();
      expect(noticeResult).not.toHaveBeenCalled(); // Socket send is not channel delivery.
      d.onMessageOpResult({ opId: notices[0]!.payload.opId, ok: true, messageId: 'notice-1' });
      await expect(delivery).resolves.toBe(true);
      d.onMessageOpResult({ opId: notices[0]!.payload.opId, ok: true, messageId: 'notice-1' });
      expect(c.ofType('turn.end')).toHaveLength(1);
      expect(handle.send).toHaveBeenCalledOnce();
      expect(run).toHaveBeenCalledOnce();
    } finally {
      failClose();
      vi.mocked(handle.close).mockImplementation(async () => { end(); });
      await session.close().catch(() => session.close());
      d.dispose();
      setMainLocale('en');
    }
  });

  it.each(['unsupported', 'offline', 'account-changed', 'rejected', 'timeout'] as const)(
    'does not claim delivery or rewrite success when %s', async (failure) => {
      const { d, fr } = makeDispatcher();
      const c = collector();
      d.onConnected('conn-1', c.send, failure === 'unsupported' ? [] : [HOOK_FEATURE_MESSAGE_OPS]);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.finish();
      await tick();
      if (failure === 'offline') d.onDisconnected('conn-1');
      if (failure === 'account-changed') await d.deactivateAccount();
      if (failure === 'timeout') vi.useFakeTimers();
      try {
        const pending = fr.calls[0]!.onRuntimeRecovery!('restart-cindy-to-refresh-packages');
        const notice = c.ofType('msg.op').find(m => m.payload.action.kind === 'send');
        if (failure === 'rejected') d.onMessageOpResult({ opId: notice!.payload.opId, ok: false });
        if (failure === 'timeout') await vi.advanceTimersByTimeAsync(10_000);
        await expect(pending).resolves.toBe(false);
        expect(c.ofType('turn.end')).toHaveLength(1);
        expect(fr.calls).toHaveLength(1);
      } finally { d.dispose(); vi.useRealTimers(); }
    },
  );
});

describe('isPathWithin', () => {
  it('相等 / 子目录 / 外部路径', () => {
    expect(isPathWithin(WS_DIR, WS_DIR)).toBe(true);
    expect(isPathWithin(WS_DIR, path.join(WS_DIR, 'sub'))).toBe(true);
    expect(isPathWithin(WS_DIR, path.resolve('/repos/other'))).toBe(false);
    // 前缀相似但非子目录(/repos/xdmaker-evil)不放行
    expect(isPathWithin(WS_DIR, `${WS_DIR}-evil`)).toBe(false);
  });
});

describe('buildHookSessionTitle', () => {
  it('uses the same channel, readable subject and optional context for every lane', () => {
    expect(buildHookSessionTitle('Slack', ' 修一下\n登录页  的样式 ', 'Acme')).toBe('Slack · 修一下 登录页 的样式 · Acme');
    expect(buildHookSessionTitle('Slack', '检查登录页')).toBe('Slack · 检查登录页');
    expect(buildHookSessionTitle('Telegram', '继续发布', 'Release')).toBe('Telegram · 继续发布 · Release');
  });

  it('keeps readable context with an empty subject or a long message containing emoji', () => {
    expect(buildHookSessionTitle('Slack', '', 'Acme')).toBe('Slack · Acme');
    expect(buildHookSessionTitle('X', '  ')).toBe('X');
    expect(buildHookSessionTitle('Slack', '🐧'.repeat(80), 'Acme')).toBe('Slack · ' + '🐧'.repeat(25) + ' · Acme');
  });
});

describe('normalizeTaskSource', () => {
  it('excludes the X trigger from references without mutating the wire chain', () => {
    const current = { messageId: 'current', author: '@user', text: '@bot request' };
    const source = {
      im: 'x' as const, triggerMessageId: 'current', userText: 'request',
      threadContext: [current],
    };
    expect(normalizeTaskSource(source).threadContext).toEqual([]);
    expect(source.threadContext).toEqual([current]);
    expect(normalizeTaskSource({ ...source, userText: undefined }).threadContext).toEqual([current]);
    expect(normalizeTaskSource({ ...source, im: 'slack' }).threadContext).toEqual([current]);
    expect(normalizeTaskSource({ ...source, triggerMessageId: undefined }).threadContext).toEqual([current]);
    const legacy = { author: '@user', text: 'request' };
    expect(normalizeTaskSource({ ...source, threadContext: [legacy] }).threadContext).toEqual([legacy]);
  });

  it('bounds server-controlled display metadata before session persistence', async () => {
    const source = normalizeTaskSource({
      im: 'telegram',
      channelName: 'c'.repeat(200),
      teamId: 'i'.repeat(200),
      teamName: 'n'.repeat(200),
      userText: 'u'.repeat(20_100),
      threadContext: Array.from({ length: 55 }, (_, index) => ({
        author: `author-${index}-${'a'.repeat(140)}`,
        text: 't'.repeat(9_000),
        isBot: index === 5,
      })),
    });

    expect(source.channelName).toHaveLength(160);
    expect(source.teamId).toHaveLength(128);
    expect(source.teamName).toHaveLength(160);
    expect(source.userText).toHaveLength(20_000);
    expect(source.threadContext).toHaveLength(50);
    expect(source.threadContext?.[0]).toEqual({
      author: expect.any(String),
      text: expect.any(String),
      isBot: true,
    });
    expect(source.threadContext?.[0]?.author).toHaveLength(128);
    expect(source.threadContext?.[0]?.text).toHaveLength(8_256);
    expect(source.threadContext?.[1]).not.toHaveProperty('isBot');
  });

  it('passes only normalized source metadata to the runner', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({
        source: {
          im: 'telegram',
          channelName: 'c'.repeat(200),
          userText: 'u'.repeat(20_100),
        },
      }),
      c.send,
    );
    await tick();

    expect(fr.calls[0]?.source?.channelName).toHaveLength(160);
    expect(fr.calls[0]?.source?.userText).toHaveLength(20_000);
    expect(fr.calls[0]?.userText).toBe('u'.repeat(20_100));
    fr.finish();
  });

  it('takes the Auto-review reply target from the raw chain before display bounding', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    // A 51-ancestor X chain ending in the current request: display keeps the newest 50.
    const threadContext = [
      ...Array.from({ length: 51 }, (_, index) => ({ messageId: `m${index}`, author: `@a${index}`, text: `ancestor ${index}` })),
      { messageId: 'current', author: '@user', text: '@bot is this true?' },
    ];
    d.handleDispatch('conn-1', dispatch({
      source: { im: 'x', triggerMessageId: 'current', userText: 'is this true?', threadContext },
    }), c.send);
    await tick();

    expect(fr.calls[0]?.source?.threadContext).toHaveLength(50);
    expect(fr.calls[0]?.source?.threadContext?.at(-1)?.text).toBe('ancestor 50');
    expect(fr.calls[0]?.autoReviewReplyTarget).toEqual({ author: '@a50', text: 'ancestor 50' });
    fr.finish();
  });

  // laneKind 的唯一消费者是群轮次的 turn lease(见 session-runner);派生判据必须
  // 在正常派发与续跑观察两条路径上一致, 否则续跑轮会丢掉那层独占。
  it('laneKind 派生: telegram group/topic、飞书话题与 Discord 频道 externalKey → group, DM 与 Slack → dm', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    const keys = [
      'telegram:group:bot:-900:9:g0',
      'telegram:topic:bot:-900:77:9:g0',
      'telegram:dm:bot:user:g0',
      'team-slack:C1:1.1',
      // 官方飞书 / Lark: 群里一律在话题回复, 话题 lane 是多人可见的群轮次。
      'feishu:topic:cli_app:oc_chat:om_root:ou_user:g0',
      'feishu:dm:cli_app:ou_user:g0',
      // 官方 Discord: 服务器频道 / 子区的回复多人可见, 与群轮次同样需要 turn lease。
      'discord:ch:100000000000000001:300000000000000003:200000000000000002:g0',
      'discord:dm:100000000000000001:200000000000000002:g0',
    ];
    for (const [i, externalKey] of keys.entries()) {
      d.handleDispatch('conn-1', dispatch({ requestId: `req-lane-${i}`, externalKey }), c.send);
      await tick();
      fr.finish();
      await tick();
    }
    expect(fr.calls.map((call) => call.laneKind)).toEqual(['group', 'group', 'dm', 'dm', 'group', 'dm', 'group', 'dm']);
    expect(fr.calls[0]?.groupHistoryAccess).toEqual({
      access: 'lane',
      provider: 'telegram:9',
      lane: { provider: 'telegram:9', chatId: '-900', threadId: '' },
    });
    expect(fr.calls[1]?.groupHistoryAccess).toEqual({
      access: 'lane',
      provider: 'telegram:9',
      lane: { provider: 'telegram:9', chatId: '-900', threadId: '77' },
    });
    expect(fr.calls[2]?.groupHistoryAccess).toBeUndefined();
  });
});

describe('dispatcher 核心语义', () => {
  it('账号 ingress 未打开时丢弃派发，activate 后才开始处理', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, accountInitiallyActive: false });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    expect(c.sent).toEqual([]);
    expect(fr.calls).toEqual([]);

    d.activateAccount();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls).toHaveLength(1);
    fr.finish();
  });

  it('切账号会中止在途任务、清排队并丢弃旧代 turn.end，重新激活后恢复', async () => {
    const fr = fakeRunner();
    const aborted: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      abortSession: async (sessionId) => void aborted.push(sessionId),
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'old-running' }), c.send);
    await tick();
    const oldSessionId = c.last('task.ack')?.payload.sessionId;
    expect(oldSessionId).toBeTruthy();
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'old-queued', externalKey: 'team-slack:C1:1.1' }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({
      requestId: 'old-queued',
      result: 'queued',
    });

    const draining = d.deactivateAccount();
    let duplicateDrainSettled = false;
    const duplicateDrain = d.deactivateAccount().then(() => {
      duplicateDrainSettled = true;
    });
    await tick();
    expect(aborted).toEqual([oldSessionId]);
    expect(duplicateDrainSettled).toBe(false);
    fr.finish({ finalText: 'must not cross account boundary' });
    await Promise.all([draining, duplicateDrain]);
    expect(c.ofType('turn.end')).toHaveLength(0);
    expect(fr.calls).toHaveLength(1);

    d.handleDispatch('conn-1', dispatch({ requestId: 'still-closed' }), c.send);
    await tick();
    expect(fr.calls).toHaveLength(1);

    d.activateAccount();
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'new-account', externalKey: 'team-slack:C2:2.2' }),
      c.send,
    );
    await tick();
    expect(fr.calls).toHaveLength(2);
    fr.finish({ finalText: 'new account result' });
    await tick();
    expect(c.last('turn.end')?.payload).toMatchObject({
      requestId: 'new-account',
      finalText: 'new account result',
    });
  });

  it('切账号清排队时不提交未受理群游标，并为已 queued 任务补 cancelled 终态', async () => {
    const fr = fakeRunner();
    const rollbacks: string[] = [];
    let commitCount = 0;
    const { d } = makeDispatcher({
      runner: fr.runner,
      buildContextPrefix: async () => ({
        prefix: '<group_chat_context>背景</group_chat_context>',
        commit: async () => {
          commitCount += 1;
          const label = `commit-${commitCount}`;
          return {
            rollback: async () => {
              rollbacks.push(label);
            },
          };
        },
      }),
    });
    const c = collector();
    const externalKey = 'telegram:group:bot:-900:9:g0';

    d.handleDispatch('conn-1', dispatch({ requestId: 'running', externalKey }), c.send);
    await tick();
    await fr.calls[0]?.onProviderAccepted?.();
    d.handleDispatch('conn-1', dispatch({ requestId: 'queued-1', externalKey }), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch({ requestId: 'queued-2', externalKey }), c.send);
    await tick();

    expect(c.ofType('task.ack').map((message) => message.payload.result)).toEqual([
      'accepted',
      'queued',
      'queued',
    ]);
    const draining = d.deactivateAccount();
    fr.finish({ finalText: '旧账号任务' });
    await draining;

    expect(commitCount).toBe(1);
    expect(rollbacks).toEqual([]);
    expect(
      c.ofType('turn.end').map((message) => [message.payload.requestId, message.payload.status]),
    ).toEqual([
      ['queued-1', 'cancelled'],
      ['queued-2', 'cancelled'],
    ]);
  });

  it('收口期间的重新激活会被后到的关闭请求作废', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'old-account' }), c.send);
    await tick();
    expect(fr.calls).toHaveLength(1);

    const firstDrain = d.deactivateAccount();
    d.activateAccount();
    const finalDrain = d.deactivateAccount();
    fr.finish();
    await Promise.all([firstDrain, finalDrain]);

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'must-stay-closed', externalKey: 'team-slack:C2:2.2' }),
      c.send,
    );
    await tick();
    expect(fr.calls).toHaveLength(1);
    expect(c.ofType('task.ack').some((ack) => ack.payload.requestId === 'must-stay-closed')).toBe(
      false,
    );
  });

  it('新 key -> 新建 session, accepted, turn.end 带原样 externalKey', async () => {
    const fr = fakeRunner();
    const { d, bindings } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();

    const ack = c.last('task.ack');
    expect(ack?.payload).toMatchObject({ requestId: 'req-1', result: 'accepted' });
    const sessionId = ack!.payload.sessionId!;
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe(sessionId);
    expect(fr.calls[0]).toMatchObject({
      isNew: true,
      workingDir: WS_DIR,
      prompt: '干活',
      // 标题带 provider 名(externalKey 前缀), 不用 desktop 侧连接名;
      // 后半段用首条消息摘要(可读), 不再用"频道 ID:时间戳"
      title: 'Team-slack · 干活',
    });

    fr.finish({ finalText: '搞定了' });
    await tick();
    const end = c.last('turn.end');
    expect(end?.payload).toMatchObject({
      requestId: 'req-1',
      externalKey: 'team-slack:C1:1.1',
      sessionId,
      status: 'ok',
      finalText: '搞定了',
    });
  });

  it('preserves partial output alongside an error in the Telegram turn.end frame', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ source: { im: 'telegram', userText: 'hello' } }), c.send);
    await tick();
    fr.finish({ status: 'error', finalText: 'partial answer', errorMessage: '回复可能不完整' });
    await tick();
    expect(c.last('turn.end')?.payload).toMatchObject({
      status: 'error', finalText: 'partial answer', errorMessage: '回复可能不完整',
    });
  });

  it('X 新字段在展示截断前组装，runner 收到客户端 prompt 与原话元数据', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    const longText = 'a'.repeat(5000) + '末尾事实';
    d.handleDispatch('conn-1', dispatch({
      prompt: '旧服务端模板',
      source: {
        im: 'x', triggerMessageId: '2', userText: '查看 PR',
        xContext: { requesterId: 'u', requesterName: 'User', truncated: false },
        threadContext: [
          { messageId: '1', replyToMessageId: null, authorId: 'other', author: '@other', text: longText },
          { messageId: '2', replyToMessageId: '1', authorId: 'u', author: '@user', text: '@bot 查看 PR' },
        ],
      },
    }), c.send);
    await tick();
    expect(fr.calls[0]?.prompt).toContain('当前请求者：User（@user）');
    expect(fr.calls[0]?.prompt).toContain(longText);
    expect(fr.calls[0]?.prompt).not.toContain('旧服务端模板');
    expect(fr.calls[0]?.prompt.endsWith('[@user · 当前请求]\n查看 PR')).toBe(true);
    expect(fr.calls[0]?.source).toMatchObject({
      userText: '查看 PR', triggerMessageId: '2', xContext: { requesterId: 'u' },
    });
    expect(fr.calls[0]?.source?.threadContext).toEqual([
      expect.objectContaining({ messageId: '1', author: '@other', text: longText }),
    ]);
  });

  it('标题用 source.userText, 不吃 prompt 里 server 挂的 thread 上下文块', async () => {
    // server 会把 thread 上下文拼进 prompt(Slack 的 injectThreadContext 一直
    // 如此, X 也已接上)。按 prompt 前 24 字取标题的话, 整条 thread 派出来的
    // 会话标题全是 `[Team-slack] <thread_context> [@alice…`, 既看不出任务是
    // 什么, 同一 thread 里还条条雷同。
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({
        prompt:
          '<thread_context>\n[@alice] 为啥大厂都自研 agent\n</thread_context>\n\n以上仅供参考\n\n你来解释下这个问题',
        source: { im: 'x', userText: '你来解释下这个问题' },
      }),
      c.send,
    );
    await tick();

    expect(fr.calls[0]).toMatchObject({ title: 'X · 你来解释下这个问题' });
    // prompt 本身照旧整份交给 agent —— 上下文不能因为标题的取舍被砍掉
    expect(fr.calls[0]?.prompt).toContain('<thread_context>');
  });

  it('纯 @ 没有正文时只显示渠道', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ source: { im: 'x', userText: '   ' } }), c.send);
    await tick();

    expect(fr.calls[0]).toMatchObject({ title: 'X' });
  });

  it('同 key 第二次 dispatch 复用同一 session(铁律)', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    // 让 inspect 能看到这个 session(模拟已落库)
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    const second = c.last('task.ack')!.payload;
    expect(second.result).toBe('accepted');
    expect(second.sessionId).toBe(first);
    expect(fr.calls[1]).toMatchObject({ isNew: false, sessionId: first });
    fr.finish();
  });

  it('会话被移出工作目录映射 -> 断开绑定、静默换新对话, 不跟随到映射外', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    // 用户在桌面端把这条会话「移动到项目」, 目标目录不在工作目录映射里
    const MOVED_DIR = path.resolve('/repos/another-project');
    sessions[first] = { workingDir: MOVED_DIR, usable: true };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    const second = c.last('task.ack')!.payload.sessionId!;
    // 映射是唯一边界: 移出去就不再驱动它, 这条消息换新对话在映射内跑
    expect(second).not.toBe(first);
    expect(fr.calls[1]).toMatchObject({ isNew: true, workingDir: WS_DIR });
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe(second);

    fr.finish({ finalText: '新对话的回答' });
    await tick();
    expect(c.last('turn.end')!.payload.finalText).toBe('新对话的回答');
  });

  it('旧任务还在跑时被移出映射: 新消息不排进旧会话(快路径也过边界)', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    // 第一轮仍在执行(没有 fr.finish): session 落库并被用户移出映射
    sessions[first] = { workingDir: path.resolve('/repos/another-project'), usable: true };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    // 免检快路径只保「尚未落库」的窗口 —— 已落库的会话在跑也要过映射校验,
    // 否则这条消息会排进旧会话, 由 session meta 的 workDir 带到映射外执行
    const second = c.last('task.ack')!.payload.sessionId!;
    expect(second).not.toBe(first);
    expect(c.last('task.ack')!.payload.result).toBe('accepted');
    expect(fr.calls[1]).toMatchObject({ isNew: true, workingDir: WS_DIR });
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe(second);

    fr.finish();
    await tick();
    fr.finish();
    await tick();
  });

  it('inspect 瞬时失败(返回 null)不构成免检: 已落库的会话仍按边界处理', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    // 第二轮开着不收口, 让 first 留在 running 里
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).toBe(first);

    // 模拟 meta / DB 读取瞬时失败: inspect 也返回 null, 与"不存在"不可区分。
    // 免检窗口只认 awaitingPersist(本 dispatcher 新建且未落库), first 早已出局,
    // 所以这里必须 fail closed 而不是把消息排进 first。
    delete sessions[first];
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-3' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).not.toBe(first);

    fr.finish();
    await tick();
    fr.finish();
    await tick();
  });

  it('免检窗口内别名被改指: 未落库的会话也要重过映射校验, 不再免检', async () => {
    const bindings = memoryBindings();
    const fr = fakeRunner(); // sessions 恒空 -> inspect 一直返回 null(未落库)
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });

    // 第一轮还在 agent.startSession 里(没落库、没收口), 此时用户把别名改指走
    config.workspaces = { xdmaker: path.resolve('/repos/elsewhere') };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    // 只认 sessionId 的话这条会排进 first —— 而 first 建在已撤权的目录里
    expect(c.last('task.ack')!.payload.sessionId).not.toBe(first);

    fr.finish();
    await tick();
    fr.finish();
    await tick();
  });

  it('排队期间映射被撤权: drain 时不执行, 回一条说明而不是在已撤权目录里跑', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    sessions[first] = { workingDir: WS_DIR, usable: true };

    // 第一轮没收口时第二条进队列(此刻目录还在映射内, 校验通过)
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload).toMatchObject({ result: 'queued' });

    // 排队期间用户把这个目录从映射里删掉 —— 会话目录和 expectedWorkingDir 都
    // 没变, 只有"映射还认不认它"变了, 所以必须在开跑前重新查映射
    config.workspaces = {};
    fr.finish({ finalText: '第一条跑完了' });
    await tick();

    const ends = c.ofType('turn.end').map((m) => m.payload);
    const queued = ends.find((e) => e.requestId === 'req-2')!;
    expect(queued.status).toBe('error');
    expect(queued.errorMessage).toContain('已不属于任何项目');
    // 关键: 排队那条根本没进 runner
    expect(fr.calls).toHaveLength(1);
  });

  it('新建会话在定位与执行之间被撤权: 同样不执行(新建路径也走执行侧收口)', async () => {
    const fr = fakeRunner();
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    let release!: (v: PrepareWorktreeResult) => void;
    const { d } = makeDispatcher({
      runner: fr.runner,
      config,
      prepareWorktree: () =>
        new Promise<PrepareWorktreeResult>((resolve) => {
          release = resolve;
        }),
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    // 定位还卡在 worktree 预建上, 此时用户把这个目录从映射里删掉
    config.workspaces = {};
    release({ ok: false, message: 'no worktree' });
    await tick();

    // 新建路径没有 expectedWorkingDir, 但 workingDir 就是要跑的目录, 照样拦下
    expect(fr.calls).toHaveLength(0);
    const end = c.last('turn.end')!.payload;
    expect(end.status).toBe('error');
    expect(end.errorMessage).toContain('已不属于任何项目');
  });

  it('排队期间连接被停用: 目录还在映射里也不执行', async () => {
    const fr = fakeRunner({ sessions: {} });
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.result).toBe('queued');

    // 用户关掉了这条连接 —— 通道已切断, 排着的远端任务不能因为"目录还在映射里"就跑
    config.enabled = false;
    fr.finish();
    await tick();

    expect(fr.calls).toHaveLength(1);
    const queued = c
      .ofType('turn.end')
      .map((m) => m.payload)
      .find((e) => e.requestId === 'req-2')!;
    expect(queued.status).toBe('error');
  });

  it('执行前被拦下时回收预建的 worktree(不留孤儿)', async () => {
    const fr = fakeRunner();
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const cleanup = vi.fn(async () => undefined);
    let release!: (v: PrepareWorktreeResult) => void;
    const { d } = makeDispatcher({
      runner: fr.runner,
      config,
      prepareWorktree: () =>
        new Promise<PrepareWorktreeResult>((resolve) => {
          release = resolve;
        }),
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    config.workspaces = {};
    release({ ok: true, sessionId: 'wt-session', path: path.join(WS_DIR, 'wt'), cleanup });
    await tick();

    expect(fr.calls).toHaveLength(0);
    // worktree 已经建出来了却没有会话认领 —— 必须就地回收
    expect(cleanup).toHaveBeenCalledTimes(1);
  });

  it('isDirAuthorized 按当前映射回答, 供 runner 校验实际执行目录', async () => {
    const fr = fakeRunner();
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const ask = fr.calls[0].isDirAuthorized!;
    expect(ask(WS_DIR)).toBe(true);
    expect(ask(path.join(WS_DIR, 'sub'))).toBe(true);
    expect(ask(path.resolve('/repos/elsewhere'))).toBe(false);

    // 映射被改后同一个回调立刻反映新状态(runner 是在 await 之后才问的)
    config.workspaces = { xdmaker: path.resolve('/repos/elsewhere') };
    expect(ask(WS_DIR)).toBe(false);
    expect(ask(path.resolve('/repos/elsewhere'))).toBe(true);
    fr.finish();
  });

  // 2026-11-13 起复用要求任务就在这次点名的项目里(见下一条用例)。原先这里断言的是
  // 「inspect 期间把任务所在目录加回清单 -> 照旧复用」: 那时只要求任务在清单内任一目录里。
  // 现在即便它所在的目录此刻是清单里的另一个项目, 也不复用 —— 这次点名的是 xdmaker。
  it('inspect 期间任务所在目录成了清单里的另一个项目: 仍按点名的项目新建, 不接回旧任务', async () => {
    const bindings = memoryBindings();
    const OUTSIDE = path.resolve('/repos/another-project');
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {
      'bound-session': { workingDir: OUTSIDE, usable: true },
    };
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    let releaseInspect!: () => void;
    const calls: HookRunRequest[] = [];
    const runner: HookSessionRunner = {
      isBusy: () => false,
      inspect: async (id) => {
        await new Promise<void>((resolve) => {
          releaseInspect = resolve;
        });
        return sessions[id] ? { ...sessions[id] } : null;
      },
      run: async (req) => {
        calls.push(req);
        return { status: 'ok', finalText: 'done', errorMessage: null, durationMs: 1 };
      },
    };
    const { d } = makeDispatcher({ runner, bindings, config });
    const c = collector();
    bindings.set('conn-1', 'team-slack:C1:1.1', 'bound-session');

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    config.workspaces = { xdmaker: WS_DIR, other: OUTSIDE };
    releaseInspect();
    await tick();

    const created = c.last('task.ack')!.payload.sessionId;
    expect(created).not.toBe('bound-session');
    expect(calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR, workspaceAlias: 'xdmaker' });
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe(created);
  });

  // 回归(2026-11-13): 在 IM 里把会话从项目 A 切到项目 B 后, 服务端带同一个 externalKey
  // 派发(工作区改成 B), 旧任务还在 A 里、A 也还在清单内, 消息照旧进了 A 的旧任务 ——
  // 而机器人刚回过「已切换到 B」。最小失败输入: 两个项目 + 同 key 两次派发、第二次点名 B。
  it('IM 里切到另一个项目 -> 不复用旧项目里的任务, 在新项目新建', async () => {
    const bindings = memoryBindings();
    const OTHER = path.resolve('/repos/other-project');
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR, other: OTHER } };
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2', workspace: 'other' }), c.send);
    await tick();
    const second = c.last('task.ack')!.payload.sessionId!;
    expect(second).not.toBe(first);
    expect(fr.calls[1]).toMatchObject({ isNew: true, workingDir: OTHER, workspaceAlias: 'other' });
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe(second);
    fr.finish();
    await tick();

    // 切回原项目同理: 绑定已经指向 B 里的任务, 不会凭「A 也在清单内」被接回去。
    sessions[second] = { workingDir: OTHER, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-3' }), c.send);
    await tick();
    expect(fr.calls[2]).toMatchObject({ isNew: true, workingDir: WS_DIR, workspaceAlias: 'xdmaker' });
    fr.finish();
  });

  // 项目改名后(侧栏改名 / 升级前手填的别名), 服务端仍按旧名称派发。清单把旧名称补在现用
  // 名称之后(见 projectWorkspaces.lookupWorkspaces): 旧名称要能找到目录、复用同一个任务,
  // 且偏好按现用名称读 —— 否则改个名字就丢了这个项目的模型与权限设置。
  it('按改名前的旧名称派发 -> 找到同一个项目, 新任务与复用都报现用名称', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { 主仓库: WS_DIR, xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR, workspaceAlias: '主仓库' });
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2', workspace: '主仓库' }), c.send);
    await tick();
    expect(fr.calls[1]).toMatchObject({ isNew: false, sessionId: first, workspaceAlias: '主仓库' });
    fr.finish();
  });

  // PR #10291 review: 纯数字的旧名称在对象里恒排最前, 按目录反查名称不能靠键序。
  it('旧名称是纯数字时: 仍能按它派发, 报出的是现用名称', async () => {
    const fr = fakeRunner();
    const config: HookConnectionConfig = {
      ...CONFIG,
      workspaces: { reports: WS_DIR, '2025': WS_DIR },
      retiredWorkspaceNames: ['2025'],
    };
    const { d } = makeDispatcher({ runner: fr.runner, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ workspace: '2025' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.result).toBe('accepted');
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR, workspaceAlias: 'reports' });
    fr.finish();
  });

  it('在工作目录映射内换目录 -> 无感跟随复用(边界内的移动不受影响)', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    // 移到映射根下的子目录: 仍在边界内, 判定无状态所以直接复用
    const INSIDE = path.join(WS_DIR, 'packages', 'sub-project');
    sessions[first] = { workingDir: INSIDE, usable: true };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload).toMatchObject({ result: 'accepted', sessionId: first });
    expect(fr.calls[1]).toMatchObject({
      isNew: false, sessionId: first, workingDir: INSIDE, workspaceAlias: 'xdmaker',
    });

    fr.finish({ finalText: '在子目录里跑完了' });
    await tick();
    // 边界内的移动不打扰用户
    expect(c.last('turn.end')!.payload.finalText).toBe('在子目录里跑完了');
  });

  it('移出映射后再移回映射内 -> 恢复正常复用(绑定不留任何过期授权)', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();
    const OUTSIDE = path.resolve('/repos/another-project');

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    // 第一条消息后它就被移出映射: 绑定改指新对话
    sessions[first] = { workingDir: OUTSIDE, usable: true };
    fr.finish();
    await tick();

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    const second = c.last('task.ack')!.payload.sessionId!;
    expect(second).not.toBe(first);
    sessions[second] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    // 新对话在映射内, 此后照常复用
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-3' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload).toMatchObject({ result: 'accepted', sessionId: second });
    fr.finish();
  });

  it('工作目录映射被改(会话目录没变) -> 仍丢绑定静默重建', async () => {
    const bindings = memoryBindings();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    sessions[first] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    // 用户把别名改指到别的目录 = 撤销旧目录的 IM 访问, 旧会话不得继续被驱动
    config.workspaces = { xdmaker: path.resolve('/repos/elsewhere') };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    const second = c.last('task.ack')!.payload.sessionId!;
    expect(second).not.toBe(first);
    expect(fr.calls[1]).toMatchObject({
      isNew: true,
      workingDir: path.resolve('/repos/elsewhere'),
    });

    fr.finish({ finalText: '新会话的回答' });
    await tick();
    expect(c.last('turn.end')!.payload.finalText).toBe('新会话的回答');
  });

  it('存量绑定(带早期版本残留字段)照常判定: 在映射内即复用, 越界即重建', async () => {
    const reuse = memoryBindings();
    const fr1 = fakeRunner({ sessions: { 'old-session': { workingDir: WS_DIR, usable: true } } });
    const { d: d1 } = makeDispatcher({ runner: fr1.runner, bindings: reuse });
    const c1 = collector();
    reuse.set('conn-1', 'team-slack:C1:1.1', 'old-session');

    d1.handleDispatch('conn-1', dispatch(), c1.send);
    await tick();
    expect(c1.last('task.ack')!.payload.sessionId).toBe('old-session');
    fr1.finish({ finalText: '继续' });
    await tick();
    // 正常复用不打扰用户
    expect(c1.last('turn.end')!.payload.finalText).toBe('继续');

    const rebuild = memoryBindings();
    const OUTSIDE = path.resolve('/repos/another-project');
    const fr2 = fakeRunner({ sessions: { 'old-session': { workingDir: OUTSIDE, usable: true } } });
    const { d: d2 } = makeDispatcher({ runner: fr2.runner, bindings: rebuild });
    const c2 = collector();
    rebuild.set('conn-1', 'team-slack:C1:1.1', 'old-session');

    d2.handleDispatch('conn-1', dispatch(), c2.send);
    await tick();
    const sessionId = c2.last('task.ack')!.payload.sessionId!;
    expect(sessionId).not.toBe('old-session');
    expect(fr2.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });
    expect(rebuild.get('conn-1', 'team-slack:C1:1.1')).toBe(sessionId);
    fr2.finish();
  });

  it.each([null, 'previous'])('Done 后同一绑定接回原任务（指定任务 %s）', async (sessionId) => {
    const bindings = memoryBindings();
    const message = telegramDispatch({ sessionId });
    bindings.set('conn-1', message.externalKey, 'previous');
    const previous = { workingDir: WS_DIR, usable: false, resumableArchive: true };
    const fr = fakeRunner({ sessions: { previous } });
    const { d } = makeDispatcher({
      runner: fr.runner, bindings,
      restoreArchivedSession: async () => { previous.usable = true; },
    });
    const c = collector();
    d.handleDispatch('conn-1', message, c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).toBe('previous');
    expect(fr.calls[0]).toMatchObject({ sessionId: 'previous', isNew: false });
    fr.finish();
    await tick();
  });

  it.each([
    { sessionId: 'takeover', resumableArchive: false },
    { sessionId: null, resumableArchive: true },
  ])('等待会话检查时取消，不接管或恢复任务（指定任务 $sessionId）', async ({ sessionId, resumableArchive }) => {
    const message = telegramDispatch({ sessionId });
    const bindings = memoryBindings();
    bindings.set('conn-1', message.externalKey, 'previous');
    const fr = fakeRunner();
    const info = { workingDir: WS_DIR, usable: !resumableArchive, resumableArchive };
    let finishInspect!: (value: typeof info) => void;
    const inspect = vi.fn(() => new Promise<typeof info>((resolve) => { finishInspect = resolve; }));
    const restoreArchivedSession = vi.fn(async () => { info.usable = true; });
    const { d } = makeDispatcher({ runner: { ...fr.runner, inspect }, bindings, restoreArchivedSession });
    const c = collector();

    d.handleDispatch('conn-1', message, c.send);
    await tick();
    expect(inspect).toHaveBeenCalledTimes(1);
    d.cancel('conn-1', message.requestId);
    finishInspect(info);
    await tick();

    expect(bindings.get('conn-1', message.externalKey)).toBe('previous');
    expect(restoreArchivedSession).not.toHaveBeenCalled();
    expect(fr.calls).toHaveLength(0);
    expect(c.ofType('task.ack')).toEqual([]);
    d.dispose();
  });

  it.each([
    { sessionId: 'other-task', workingDir: WS_DIR },
    { sessionId: null, workingDir: path.resolve('/outside-the-project') },
  ])('未绑定或已移出项目的归档任务保持归档 ($sessionId)', async ({ sessionId, workingDir }) => {
    const bindings = memoryBindings();
    const message = telegramDispatch({ sessionId });
    bindings.set('conn-1', message.externalKey, 'previous');
    const archived = { workingDir, usable: false, resumableArchive: true };
    const fr = fakeRunner({ sessions: { previous: archived, 'other-task': archived } });
    const restoreArchivedSession = vi.fn(async () => { archived.usable = true; });
    const { d } = makeDispatcher({ runner: fr.runner, bindings, restoreArchivedSession });
    const c = collector();
    d.handleDispatch('conn-1', message, c.send);
    await tick();
    expect(restoreArchivedSession).not.toHaveBeenCalled();
    expect(fr.calls[0]).toMatchObject({ isNew: true });
    fr.finish();
    await tick();
  });

  // Unit regression: Done owns the existing route lock while cleanup removes the directory.
  // The next Telegram message must bind a fresh task, without reactivating the removed directory.
  it('Done 回收与新消息同时到达时，在恢复锁内重新检查目录', async () => {
    setSessionRouteLockImplementation(withSendToSessionLock);
    const bindings = memoryBindings();
    const message = telegramDispatch();
    bindings.set('conn-1', message.externalKey, 'archiving');
    const previous = { workingDir: WS_DIR, usable: false, resumableArchive: true };
    const fr = fakeRunner({ sessions: { archiving: previous } });
    const restoreArchivedSession = vi.fn(async () => { previous.usable = true; });
    const { d } = makeDispatcher({ runner: fr.runner, bindings, restoreArchivedSession });
    const c = collector();
    let finishCleanup!: () => void;
    let cleanupStarted!: () => void;
    const started = new Promise<void>((resolve) => { cleanupStarted = resolve; });
    const cleanup = withSessionRouteLock('archiving', async () => {
      cleanupStarted();
      await new Promise<void>((resolve) => { finishCleanup = resolve; });
      previous.resumableArchive = false;
    });
    await started;
    d.handleDispatch('conn-1', message, c.send);
    await tick();
    finishCleanup();
    await cleanup;
    await tick(30);
    expect(restoreArchivedSession).not.toHaveBeenCalled();
    expect(c.last('task.ack')!.payload.sessionId).not.toBe('archiving');
    expect(fr.calls[0]).toMatchObject({ isNew: true });
    fr.finish();
    await tick();
  });

  it('绑定的会话已删除 -> 静默重建, 不向渠道追加说明', async () => {
    const bindings = memoryBindings();
    const fr = fakeRunner({ sessions: { 'gone-session': { workingDir: WS_DIR, usable: false } } });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();
    bindings.set('conn-1', 'team-slack:C1:1.1', 'gone-session');

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).not.toBe('gone-session');

    fr.finish({ finalText: '新的回答' });
    await tick();
    expect(c.last('turn.end')!.payload.finalText).toBe('新的回答');
  });

  it('切账号期间异步定位失败也不回写旧代 rejected ack', async () => {
    let rejectInspect: ((reason: Error) => void) | undefined;
    const runner: HookSessionRunner = {
      isBusy: () => false,
      inspect: () =>
        new Promise((_resolve, reject) => {
          rejectInspect = reject;
        }),
      run: async () => ({
        status: 'ok',
        finalText: 'unused',
        errorMessage: null,
        durationMs: 0,
      }),
    };
    const { d } = makeDispatcher({ runner });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-inspect', sessionId: 'existing-session' }),
      c.send,
    );
    await tick();
    const draining = d.deactivateAccount();
    rejectInspect?.(new Error('old account DB closed'));
    await draining;

    expect(c.sent).toEqual([]);
  });

  it('externalKey 映射按账号指纹与 provider 隔离，同名 lane 不跨账号复用', async () => {
    const bindings = memoryBindings();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();
    const lane = dispatch({ externalKey: 'telegram:dm:bot:user:g0' });

    d.handleDispatch('slack:account-one:telegram', lane, c.send);
    await tick();
    const first = c.last('task.ack')?.payload.sessionId;
    expect(first).toBeTruthy();
    fr.finish();
    await tick();

    d.handleDispatch(
      'slack:account-two:telegram',
      { ...lane, requestId: 'req-account-two' },
      c.send,
    );
    await tick();
    const second = c.last('task.ack')?.payload.sessionId;
    expect(second).toBeTruthy();
    expect(second).not.toBe(first);
    expect(fr.calls).toHaveLength(2);
    fr.finish();
  });

  it('旧 literal Slack 映射仅在当前账号 DB 会话仍可用且在白名单内时迁移', async () => {
    const bindings = memoryBindings();
    bindings.set('slack', 'slack:C1:1.1', 'legacy-session');
    const fr = fakeRunner({
      sessions: { 'legacy-session': { workingDir: WS_DIR, usable: true } },
    });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('slack:account-one:slack', dispatch({ externalKey: 'slack:C1:1.1' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.sessionId).toBe('legacy-session');
    expect(fr.calls[0]).toMatchObject({ sessionId: 'legacy-session', isNew: false });
    expect(bindings.get('slack:account-one:slack', 'slack:C1:1.1')).toBe('legacy-session');
    expect(bindings.get('slack', 'slack:C1:1.1')).toBeNull();
    fr.finish();
  });

  it('Telegram 与失效/越界的旧 Slack 映射都不能继承旧账号 session', async () => {
    const bindings = memoryBindings();
    bindings.set('slack', 'shared-key', 'legacy-private-session');
    const fr = fakeRunner({
      sessions: {
        'legacy-private-session': {
          workingDir: path.resolve('/private/other-account'),
          usable: true,
        },
      },
    });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch(
      'slack:account-one:telegram',
      dispatch({ externalKey: 'shared-key', source: { im: 'telegram' } }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')?.payload.sessionId).not.toBe('legacy-private-session');
    expect(bindings.get('slack', 'shared-key')).toBe('legacy-private-session');
    fr.finish();
    await tick();

    d.handleDispatch(
      'slack:account-one:slack',
      dispatch({ requestId: 'slack-after-telegram', externalKey: 'shared-key' }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')?.payload.sessionId).not.toBe('legacy-private-session');
    expect(bindings.get('slack', 'shared-key')).toBeNull();
    fr.finish();
  });

  it('幂等: 同 requestId 重投只回放 ack, 不重跑', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();

    expect(c.ofType('task.ack')).toHaveLength(2);
    expect(c.ofType('task.ack')[0].payload).toEqual(c.ofType('task.ack')[1].payload);
    expect(fr.calls).toHaveLength(1);
    fr.finish();
  });

  it('未注册别名 rejected(unknown_workspace); 连接停用 rejected(disabled)', async () => {
    const { d } = makeDispatcher();
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ workspace: 'nope' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'rejected',
      reason: 'unknown_workspace',
    });

    const { d: d2 } = makeDispatcher({ config: { ...CONFIG, enabled: false } });
    const c2 = collector();
    d2.handleDispatch('conn-1', dispatch(), c2.send);
    await tick();
    expect(c2.last('task.ack')?.payload).toMatchObject({ result: 'rejected', reason: 'disabled' });
  });

  it('对象原型属性不能被当成已配置的 workspace 别名', async () => {
    const { d } = makeDispatcher();
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ workspace: 'constructor' }), c.send);
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'rejected',
      reason: 'unknown_workspace',
    });
  });

  it('接管: 可用 session 在白名单内则复用并重绑, 越界仍拒绝', async () => {
    const fr = fakeRunner({
      sessions: {
        'sess-in': { workingDir: path.join(WS_DIR, 'sub'), usable: true },
        'sess-out': { workingDir: path.resolve('/private/dir'), usable: true },
      },
    });
    const bindings = memoryBindings();
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'sess-in', workspace: null }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'accepted', sessionId: 'sess-in' });
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe('sess-in');
    fr.finish();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r2', sessionId: 'sess-out', workspace: null }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'rejected',
      reason: 'workspace_not_allowed',
    });
  });

  // PR #12405 (unit): a permitted directory may hold a teammate's private session.
  // The directory-only tests have no private session, so explicit takeover is exercised here.
  it('rejects an explicit takeover of a private teammate session inside an allowed project', async () => {
    const fr = fakeRunner({ sessions: { buddy: { workingDir: WS_DIR, usable: true, companionOwned: true } } });
    const { d } = makeDispatcher({ runner: fr.runner, bindings: memoryBindings() });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ sessionId: 'buddy' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'rejected', reason: 'workspace_not_allowed' });
    expect(fr.calls).toHaveLength(0);
  });

  // 回归 2026-12-03 (unit): 连接从伙伴收回后, 群会话线的绑定仍指着伙伴任务。旧实现拒单,
  // 而绑定不会自己消失, 该群此后每条 @ 都被拒。上一条只覆盖显式接管; 最小失败输入是
  // 「绑定指向 companionOwned 会话 + 不带 sessionId 的派发」。伙伴任务可用与已归档两种
  // 状态都不得被复用, 也不得成为新任务的交接来源。
  it.each([true, false])('a stale binding to a teammate session starts a new task instead of rejecting (usable=%s)', async usable => {
    const fr = fakeRunner({ sessions: { buddy: { workingDir: WS_DIR, usable, companionOwned: true } } });
    const bindings = memoryBindings();
    bindings.set('conn-1', 'team-slack:C1:1.1', 'buddy');
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ sessionId: null }), c.send);
    await tick();
    const ack = c.last('task.ack')?.payload;
    expect(ack).toMatchObject({ result: 'accepted', reason: null });
    expect(ack?.sessionId).not.toBe('buddy');
    expect(fr.calls).toHaveLength(1);
    expect(fr.calls[0]).toMatchObject({ sessionId: ack?.sessionId, isNew: true });
    expect(fr.calls[0]?.replacementOfSessionId ?? null).toBeNull();
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe(ack?.sessionId);
    fr.finish();
  });

  it('接管白名单按 inspect 完成后的当前映射判定', async () => {
    let currentConfig: HookConnectionConfig = CONFIG;
    const fr = fakeRunner({
      sessions: {
        'sess-in': { workingDir: path.join(WS_DIR, 'sub'), usable: true },
      },
    });
    const runner: HookSessionRunner = {
      ...fr.runner,
      inspect: async (id) => {
        const info = await fr.runner.inspect(id);
        currentConfig = {
          ...CONFIG,
          workspaces: { moved: path.resolve('/repos/moved') },
        };
        return info;
      },
    };
    const { d } = makeDispatcher({ runner, getConnection: () => currentConfig });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'sess-in', workspace: null }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'rejected',
      reason: 'workspace_not_allowed',
    });
  });

  it('连续携带同一失效 sessionId 时复用第一次替换出的 session 并排队', async () => {
    const dd = dialogueDep();
    const fr = fakeRunner();
    const externalKey = 'team-slack:C1:repeat-stale';
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-1', externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();
    const firstSessionId = fr.calls[0]?.sessionId;
    expect(firstSessionId).toBeTruthy();
    expect(fr.calls[0]).toMatchObject({ isNew: true, prompt: '干活' });
    expect(fr.calls[0]).not.toHaveProperty('replacementOfSessionId');

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-2', externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();

    expect(fr.calls).toHaveLength(1);
    expect(c.ofType('task.ack').map((message) => message.payload)).toEqual([
      expect.objectContaining({
        requestId: 'stale-1',
        result: 'accepted',
        sessionId: firstSessionId,
      }),
      expect.objectContaining({
        requestId: 'stale-2',
        result: 'queued',
        sessionId: firstSessionId,
      }),
    ]);

    fr.finish();
    await tick();
    expect(fr.calls).toHaveLength(2);
    expect(fr.calls[1]?.sessionId).toBe(firstSessionId);
    fr.finish();
  });

  it('首轮 replacement 未落库时显式带回 ACK sessionId: 复用同一任务并排队', async () => {
    const dd = dialogueDep();
    const fr = fakeRunner();
    const externalKey = 'team-slack:C1:ack-replacement';
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-first', externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();
    const replacementSessionId = c.last('task.ack')?.payload.sessionId;
    expect(replacementSessionId).toEqual(expect.any(String));
    expect(fr.calls).toHaveLength(1);

    // server 已接受首条 ACK，随后把 replacement id 当作显式目标带回；首轮仍在
    // agent.startSession、尚未落库，所以 inspect 会返回 null。
    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'replacement-follow-up',
        externalKey,
        sessionId: replacementSessionId,
        workspace: null,
      }),
      c.send,
    );
    await tick();

    expect(fr.calls).toHaveLength(1);
    expect(c.last('task.ack')?.payload).toMatchObject({
      requestId: 'replacement-follow-up',
      result: 'queued',
      sessionId: replacementSessionId,
    });

    fr.finish({ finalText: 'first done' });
    await tick();
    expect(fr.calls).toHaveLength(2);
    expect(fr.calls[1]?.sessionId).toBe(replacementSessionId);
    fr.finish({ finalText: 'follow-up done' });
  });

  it('首轮 replacement 未落库但目录已撤权: 显式带回 ACK sessionId 仍拒绝', async () => {
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const bindings = memoryBindings();
    const fr = fakeRunner();
    const externalKey = 'team-slack:C1:ack-replacement-revoked';
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-first', externalKey, sessionId: 'ghost' }),
      c.send,
    );
    await tick();
    const replacementSessionId = c.last('task.ack')?.payload.sessionId;
    expect(replacementSessionId).toEqual(expect.any(String));
    expect(fr.calls).toHaveLength(1);

    config.workspaces = {};
    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'replacement-revoked',
        externalKey,
        sessionId: replacementSessionId,
        workspace: null,
      }),
      c.send,
    );
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({
      requestId: 'replacement-revoked',
      result: 'rejected',
      reason: 'workspace_not_allowed',
    });
    expect(fr.calls).toHaveLength(1);
    expect(bindings.get('conn-1', externalKey)).toBe(replacementSessionId);
    fr.finish();
  });

  it('replacement 再次失效时仍从最初任务恢复原始需求，不把“再试试”当上下文', async () => {
    const dd = dialogueDep();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const bindings = memoryBindings();
    const externalKey = 'team-slack:C1:replacement-context';
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep, bindings });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'original',
        externalKey,
        sessionId: null,
        workspace: 'xdmaker',
        prompt: '检查支付回调失败的问题并修复',
      }),
      c.send,
    );
    await tick();
    const originalSessionId = fr.calls[0]?.sessionId;
    expect(originalSessionId).toBeTruthy();
    bindings.set('conn-1', externalKey, originalSessionId!);
    sessions[originalSessionId!] = { workingDir: WS_DIR, usable: false };
    fr.finish({ status: 'error', errorMessage: 'token expired' });
    await tick();

    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'retry',
        externalKey,
        sessionId: originalSessionId,
        workspace: null,
        prompt: '再试试',
      }),
      c.send,
    );
    await tick();

    expect(fr.calls[1]).toMatchObject({
      isNew: true,
      replacementOfSessionId: originalSessionId,
      replacementPrompt: '检查支付回调失败的问题并修复',
      prompt: '再试试',
    });
    const firstReplacementId = fr.calls[1]?.sessionId;
    expect(firstReplacementId).toBeTruthy();
    sessions[firstReplacementId!] = { workingDir: WS_DIR, usable: false };
    fr.finish({ status: 'error', errorMessage: 'models not ready' });
    await tick();

    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'retry-again',
        externalKey,
        sessionId: firstReplacementId,
        workspace: null,
        prompt: '再试一次',
      }),
      c.send,
    );
    await tick();

    expect(fr.calls[2]).toMatchObject({
      isNew: true,
      replacementOfSessionId: originalSessionId,
      replacementPrompt: '检查支付回调失败的问题并修复',
      prompt: '再试一次',
    });
    fr.finish();
  });

  it('显式失效目标不属于当前 lane 时不读取它的上下文', async () => {
    const dd = dialogueDep();
    const fr = fakeRunner({
      sessions: {
        'private-session': {
          workingDir: path.join(DIALOGUE_ROOT, '2026-07-07', 'private-session'),
          usable: false,
        },
      },
    });
    const externalKey = 'team-slack:C1:foreign-stale';
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'foreign-stale',
        externalKey,
        sessionId: 'private-session',
        workspace: null,
        prompt: '再试试',
      }),
      c.send,
    );
    await tick();

    expect(fr.calls[0]).toMatchObject({ isNew: true, prompt: '再试试' });
    expect(fr.calls[0]).not.toHaveProperty('replacementOfSessionId');
    expect(fr.calls[0]).not.toHaveProperty('replacementPrompt');
    fr.finish();
  });

  it('首轮 replacement 已落库且不可投递: 显式带回 ACK sessionId 时重新创建任务', async () => {
    const dd = dialogueDep();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const externalKey = 'team-slack:C1:ack-replacement-unusable';
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-first', externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();
    const replacementSessionId = c.last('task.ack')?.payload.sessionId;
    expect(replacementSessionId).toEqual(expect.any(String));
    sessions[replacementSessionId!] = {
      workingDir: path.join(DIALOGUE_ROOT, '2026-07-07', replacementSessionId!),
      usable: false,
    };

    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'replacement-unusable',
        externalKey,
        sessionId: replacementSessionId,
        workspace: null,
      }),
      c.send,
    );
    await tick();

    expect(fr.calls).toHaveLength(2);
    expect(fr.calls[1]?.sessionId).not.toBe(replacementSessionId);
    expect(fr.calls[1]).toMatchObject({ isNew: true });
    expect(c.last('task.ack')?.payload).toMatchObject({
      requestId: 'replacement-unusable',
      result: 'accepted',
      sessionId: fr.calls[1]?.sessionId,
    });

    fr.finish();
    fr.finish();
  });

  it('显式接管检查失败时拒绝且保留原 binding, 不静默创建替代任务', async () => {
    const dd = dialogueDep();
    const bindings = memoryBindings();
    const externalKey = 'team-slack:C1:inspect-error';
    bindings.set('conn-1', externalKey, 'existing-binding');
    const fr = fakeRunner();
    const runner: HookSessionRunner = {
      ...fr.runner,
      inspect: async () => {
        throw new Error('database unavailable');
      },
    };
    const { d } = makeDispatcher({ runner, bindings, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'inspect-error', externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({
      requestId: 'inspect-error',
      result: 'rejected',
      reason: 'invalid',
    });
    expect(bindings.get('conn-1', externalKey)).toBe('existing-binding');
    expect(fr.calls).toHaveLength(0);
  });

  it('同一消息线切换到另一个失效 sessionId 时创建新的替代 session', async () => {
    const dd = dialogueDep();
    const fr = fakeRunner();
    const externalKey = 'team-slack:C1:different-stale';
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-a', externalKey, sessionId: 'ghost-a', workspace: null }),
      c.send,
    );
    await tick();
    const firstSessionId = fr.calls[0]?.sessionId;
    expect(firstSessionId).toBeTruthy();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'stale-b', externalKey, sessionId: 'ghost-b', workspace: null }),
      c.send,
    );
    await tick();

    expect(fr.calls).toHaveLength(2);
    const secondSessionId = fr.calls[1]?.sessionId;
    expect(secondSessionId).toBeTruthy();
    expect(secondSessionId).not.toBe(firstSessionId);
    expect(c.ofType('task.ack').map((message) => message.payload)).toEqual([
      expect.objectContaining({
        requestId: 'stale-a',
        result: 'accepted',
        sessionId: firstSessionId,
      }),
      expect.objectContaining({
        requestId: 'stale-b',
        result: 'accepted',
        sessionId: secondSessionId,
      }),
    ]);

    fr.finish();
    fr.finish();
  });

  it('显式目标不存在且无可用提示时静默新建 chat，并替换当前及旧版 binding', async () => {
    const dd = dialogueDep();
    const bindings = memoryBindings();
    const externalKey = 'team-slack:C1:fresh';
    bindings.set('slack:account-one:slack', externalKey, 'unrelated-current');
    bindings.set('slack', externalKey, 'unrelated-legacy');
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, bindings, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch(
      'slack:account-one:slack',
      dispatch({ externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();
    const ack = c.last('task.ack')!.payload;
    expect(ack.result).toBe('accepted');
    expect(ack.sessionId).not.toBe('ghost');
    expect(ack.sessionId).not.toBe('unrelated-current');
    expect(bindings.get('slack:account-one:slack', externalKey)).toBe(ack.sessionId);
    expect(bindings.get('slack', externalKey)).toBeNull();
    expect(fr.calls[0]).toMatchObject({
      sessionId: ack.sessionId,
      isNew: true,
      workspaceKind: 'dialogue',
      workspaceAlias: 'chat',
    });
    expect(dd.allocated).toEqual([fr.calls[0].workingDir]);

    fr.finish({ finalText: 'fresh result' });
    await tick();
    expect(c.last('turn.end')?.payload.finalText).toBe('fresh result');
  });

  it('已归档项目任务只沿旧路径推断工作区，并从映射根创建新 worktree', async () => {
    const nestedRoot = path.join(WS_DIR, 'nested-project');
    const staleWorktree = path.join(nestedRoot, '.xdt-worktrees', 'archived-session');
    const freshWorktree = path.join(nestedRoot, '.xdt-worktrees', 'fresh-session');
    const config = {
      ...CONFIG,
      workspaces: { broad: WS_DIR, nested: nestedRoot },
    };
    const fr = fakeRunner({
      sessions: {
        'sess-dead': { workingDir: staleWorktree, usable: false },
      },
    });
    const prepareWorktree = vi.fn(async (dir: string): Promise<PrepareWorktreeResult> => ({
      ok: true,
      sessionId: 'fresh-session',
      path: path.join(dir, '.xdt-worktrees', 'fresh-session'),
      cleanup: async () => {},
    }));
    const { d } = makeDispatcher({ runner: fr.runner, config, prepareWorktree });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'sess-dead', workspace: null }), c.send);
    await tick();
    expect(prepareWorktree).toHaveBeenCalledWith(
      nestedRoot,
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'accepted',
      sessionId: 'fresh-session',
    });
    expect(fr.calls[0]).toMatchObject({
      isNew: true,
      workingDir: freshWorktree,
      workspaceAlias: 'nested',
    });
    expect(fr.calls[0].workingDir).not.toBe(staleWorktree);
    fr.finish();
  });

  it('已归档 dialogue 任务分配新的对话目录', async () => {
    const dd = dialogueDep();
    const staleDir = path.join(DIALOGUE_ROOT, '2026-07-01', 'sess-dead');
    const fr = fakeRunner({
      sessions: {
        'sess-dead': { workingDir: staleDir, usable: false },
      },
    });
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'sess-dead', workspace: 'xdmaker' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls[0]).toMatchObject({
      isNew: true,
      workspaceKind: 'dialogue',
      workspaceAlias: 'chat',
    });
    expect(fr.calls[0].workingDir).not.toBe(staleDir);
    expect(dd.allocated).toEqual([fr.calls[0].workingDir]);
    fr.finish();
  });

  it('显式目标不存在时可使用仍有效的 workspace 提示新建任务', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'ghost', workspace: 'xdmaker' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls[0]).toMatchObject({
      isNew: true,
      workingDir: WS_DIR,
      workspaceAlias: 'xdmaker',
    });
    fr.finish();
  });

  it('显式目标不存在且 workspace 提示无效时安全回退 chat', async () => {
    const dd = dialogueDep();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, dialogue: dd.dep });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'ghost', workspace: 'nope' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls[0]).toMatchObject({
      isNew: true,
      workspaceKind: 'dialogue',
      workspaceAlias: 'chat',
    });
    expect(isPathWithin(DIALOGUE_ROOT, fr.calls[0].workingDir)).toBe(true);
    fr.finish();
  });

  it('不可用目标在映射外时只回退受管 chat，绝不运行旧路径', async () => {
    const dd = dialogueDep();
    const staleDir = path.resolve('/private/archived-worktree');
    const fr = fakeRunner({
      sessions: {
        'sess-dead': { workingDir: staleDir, usable: false },
      },
    });
    const prepareWorktree = vi.fn();
    const { d } = makeDispatcher({
      runner: fr.runner,
      dialogue: dd.dep,
      prepareWorktree,
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'sess-dead', workspace: 'nope' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls[0]).toMatchObject({
      isNew: true,
      workspaceKind: 'dialogue',
      workspaceAlias: 'chat',
    });
    expect(fr.calls[0].workingDir).not.toBe(staleDir);
    expect(isPathWithin(DIALOGUE_ROOT, fr.calls[0].workingDir)).toBe(true);
    expect(prepareWorktree).not.toHaveBeenCalled();
    fr.finish();
  });

  it('旧宿主没有 dialogue 且无安全落点时保留 session_not_found 与原 binding', async () => {
    const bindings = memoryBindings();
    const externalKey = 'team-slack:C1:legacy-host';
    bindings.set('slack:account-one:slack', externalKey, 'unrelated-current');
    bindings.set('slack', externalKey, 'unrelated-legacy');
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();

    d.handleDispatch(
      'slack:account-one:slack',
      dispatch({ externalKey, sessionId: 'ghost', workspace: null }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'rejected',
      reason: 'session_not_found',
    });
    expect(bindings.get('slack:account-one:slack', externalKey)).toBe('unrelated-current');
    expect(bindings.get('slack', externalKey)).toBe('unrelated-legacy');
  });

  it('busy 排队: 第二条 queued(位置0), 第一条收口后自动 drain, FIFO', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'a' }), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch({ requestId: 'b' }), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch({ requestId: 'c' }), c.send);
    await tick();

    const acks = c.ofType('task.ack').map((m) => m.payload);
    expect(acks[0]).toMatchObject({ requestId: 'a', result: 'accepted' });
    expect(acks[1]).toMatchObject({ requestId: 'b', result: 'queued', queuePosition: 0 });
    expect(acks[2]).toMatchObject({ requestId: 'c', result: 'queued', queuePosition: 1 });
    expect(fr.calls).toHaveLength(1);

    fr.finish({ finalText: 'A' });
    await tick();
    expect(fr.calls).toHaveLength(2); // b 自动开跑
    fr.finish({ finalText: 'B' });
    await tick();
    expect(fr.calls).toHaveLength(3);
    fr.finish({ finalText: 'C' });
    await tick();

    const ends = c.ofType('turn.end').map((m) => m.payload);
    expect(ends.map((e) => [e.requestId, e.finalText])).toEqual([
      ['a', 'A'],
      ['b', 'B'],
      ['c', 'C'],
    ]);
  });

  it.each(['absent', 'empty', 'failed'] as const)(
    'does not classify user prompt tags as context when host prefix is %s',
    async (mode) => {
      const fr = fakeRunner();
      const { d } = makeDispatcher({
        runner: fr.runner,
        ...(mode === 'absent' ? {} : {
          buildContextPrefix: async () => {
            if (mode === 'failed') throw new Error('context unavailable');
            return { prefix: '', messageCount: 0, commit: () => undefined };
          },
        }),
      });
      const c = collector();
      const prompt = '<group_chat_context>\n[群里最近的消息]\n[A] user text\n</group_chat_context>\nquestion';
      d.handleDispatch('conn-1', dispatch({ prompt }), c.send);
      await tick();
      expect(fr.calls).toHaveLength(1);
      expect(fr.calls[0]?.prompt).toBe(prompt);
      expect(fr.calls[0]?.contextSnapshot).toEqual({});
      fr.finish({ finalText: 'done' });
      await tick();
    },
  );

  it('排队任务只在真正开始时 commit, 取消队列前项不丢后项上下文', async () => {
    const fr = fakeRunner();
    const committed: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      buildContextPrefix: async (payload) => ({
        prefix: '<group_chat_context>\n[群里最近的消息]\n[A] 背景\n第二行\n</group_chat_context>\n',
        messageCount: 1,
        commit: () => {
          committed.push(payload.requestId);
        },
      }),
    });
    const c = collector();
    const externalKey = 'telegram:group:bot:-900:9:g0';

    d.handleDispatch('conn-1', dispatch({ requestId: 'running', externalKey }), c.send);
    await tick();
    await fr.calls[0]?.onProviderAccepted?.();
    d.handleDispatch('conn-1', dispatch({ requestId: 'queued-a', externalKey }), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch({ requestId: 'queued-b', externalKey }), c.send);
    await tick();

    expect(committed).toEqual(['running']);
    d.cancel('conn-1', 'queued-a');
    await tick();
    expect(committed).toEqual(['running']);

    fr.finish({ finalText: 'running done' });
    await tick();
    expect(fr.calls).toHaveLength(2);
    await fr.calls[1]?.onProviderAccepted?.();
    expect(committed).toEqual(['running', 'queued-b']);
    for (const call of fr.calls) {
      expect(call.contextSnapshot).toEqual({ groupContext: '[A] 背景\n第二行', groupMessageCount: 1 });
      expect(call.prompt).toContain('[A] 背景\n第二行');
    }

    fr.finish({ finalText: 'queued b done' });
    await tick();
    expect(c.ofType('turn.end').map((m) => m.payload.requestId)).toEqual([
      'queued-a',
      'running',
      'queued-b',
    ]);
  });

  it('已出队但 provider 未受理的群任务在切账号时 cancelled 且不提交游标', async () => {
    const committed: string[] = [];
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      abortSession: async () => undefined,
      buildContextPrefix: async (payload) => ({
        prefix: '<group_chat_context>背景</group_chat_context>',
        commit: async () => {
          committed.push(payload.requestId);
        },
      }),
    });
    const c = collector();
    const externalKey = 'telegram:group:bot:-900:9:g0';

    d.handleDispatch('conn-1', dispatch({ requestId: 'running', externalKey }), c.send);
    await tick();
    await fr.calls[0]?.onProviderAccepted?.();
    d.handleDispatch('conn-1', dispatch({ requestId: 'queued-inflight', externalKey }), c.send);
    await tick();

    fr.finish({ finalText: 'running done' });
    await tick();
    expect(fr.calls).toHaveLength(2);
    expect(committed).toEqual(['running']);

    const draining = d.deactivateAccount();
    await tick();
    expect(
      c.ofType('turn.end').find((message) => message.payload.requestId === 'queued-inflight')
        ?.payload,
    ).toMatchObject({ status: 'cancelled' });

    fr.finish({ finalText: 'must not cross account boundary' });
    await draining;
    expect(committed).toEqual(['running']);
  });

  it('直达任务 provider 未受理前账号失效不提交游标，并补 cancelled 终态', async () => {
    const rollback = vi.fn(async () => undefined);
    const commit = vi.fn(async () => ({ rollback }));
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      abortSession: async () => undefined,
      buildContextPrefix: async () => ({
        prefix: '<group_chat_context>背景</group_chat_context>',
        commit,
      }),
    });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'not-accepted', externalKey: 'telegram:group:bot:-900:9:g0' }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls).toHaveLength(1);
    expect(commit).not.toHaveBeenCalled();

    const draining = d.deactivateAccount();
    fr.finish({ finalText: '旧账号任务' });
    await draining;

    expect(commit).not.toHaveBeenCalled();
    expect(rollback).not.toHaveBeenCalled();
    expect(
      c.ofType('turn.end').filter((message) => message.payload.requestId === 'not-accepted'),
    ).toHaveLength(1);
    expect(
      c.ofType('turn.end').find((message) => message.payload.requestId === 'not-accepted')?.payload,
    ).toMatchObject({ status: 'cancelled' });
  });

  it('直达任务只在 provider 受理后提交一次群游标', async () => {
    const commit = vi.fn(async () => undefined);
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      buildContextPrefix: async () => ({
        prefix: '<group_chat_context>背景</group_chat_context>',
        commit,
      }),
    });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'accepted-once', externalKey: 'telegram:group:bot:-900:9:g0' }),
      c.send,
    );
    await tick();
    expect(commit).not.toHaveBeenCalled();

    await fr.calls[0]?.onProviderAccepted?.();
    expect(commit).toHaveBeenCalledTimes(1);

    fr.finish({ finalText: 'done' });
    await tick();
    expect(c.last('turn.end')?.payload).toMatchObject({
      requestId: 'accepted-once',
      status: 'ok',
    });
  });

  it('provider 受理后的群游标持久化失败不反转任务，旧游标留待下次重带', async () => {
    const log = { info: vi.fn(), warn: vi.fn() };
    const commit = vi.fn(async () => {
      throw new Error('database is readonly');
    });
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      log,
      buildContextPrefix: async () => ({
        prefix: '<group_chat_context>背景</group_chat_context>',
        commit,
      }),
    });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'persist-failed', externalKey: 'telegram:group:bot:-900:9:g0' }),
      c.send,
    );
    await tick();
    await fr.calls[0]?.onProviderAccepted?.();

    expect(commit).toHaveBeenCalledTimes(1);
    expect(log.warn).toHaveBeenCalledWith(
      expect.stringContaining(
        'group context cursor commit failed after provider acceptance: requestId=persist-failed',
      ),
    );

    fr.finish({ finalText: '磁盘失败也要继续' });
    await tick();
    expect(c.last('turn.end')?.payload).toMatchObject({
      requestId: 'persist-failed',
      status: 'ok',
      finalText: '磁盘失败也要继续',
    });
  });

  it('官方群上下文含近期图片时自动补齐 contextImages 与说明块', async () => {
    const fr = fakeRunner();
    const imgPath = '/Users/alice/Library/Application Support/Cindy/cindy-media/blobs/abcd1234.jpg';
    const collectGroupHistoryImages = vi.fn(async () => ({
      images: [
        { absPath: imgPath, originalName: 'forwarded.jpg', mimeType: 'image/jpeg', author: 'Tom' },
      ],
      unavailable: [],
    }));
    const { d } = makeDispatcher({
      runner: fr.runner,
      buildContextPrefix: async () => ({
        prefix: '<group_chat_context>\n[群里最近的消息]\n[Tom] 10:00 [图片消息 #50] 转发图\n</group_chat_context>\n\n',
        messageCount: 1,
        imageMessages: [{ messageId: '50', threadId: '', author: 'Tom', sentAt: Date.now() - 5_000 }],
        triggerAuthor: 'Tom',
        triggerSentAt: Date.now(),
        commit: () => undefined,
      }),
      collectGroupHistoryImages,
    });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'official-hist-img', externalKey: 'telegram:group:bot:-900:9:g0' }),
      c.send,
    );
    await tick();

    expect(collectGroupHistoryImages).toHaveBeenCalledTimes(1);
    expect(fr.calls[0]?.contextImages).toEqual([
      { absPath: imgPath, originalName: 'forwarded.jpg', mimeType: 'image/jpeg', author: 'Tom' },
    ]);
    expect(fr.calls[0]?.prompt).toContain('<group_chat_attachments>');
    expect(fr.calls[0]?.prompt).toContain('forwarded.jpg（Tom）');
    expect(fr.calls[0]?.contextSnapshot?.groupContext).toContain('forwarded.jpg（Tom）');
    expect(fr.calls[0]?.contextSnapshot?.groupContext).not.toContain('group_chat_attachments');
    fr.finish({ finalText: '看到了' });
    await tick();
  });

  it('runner 失败 -> turn.end status=error 且 errorMessage 非空', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    fr.finish({ status: 'error', finalText: '', errorMessage: 'agent 崩了' });
    await tick();
    expect(c.last('turn.end')?.payload).toMatchObject({
      status: 'error',
      errorMessage: 'agent 崩了',
    });
  });

  it('回归: 同 tick 同 key 连发两条 -> 只开一个 session(第二条排队), 铁律不破', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    // 同一同步 tick 内连发(ws 同步 emit 场景) —— 修复前会各开一个新 session
    d.handleDispatch('conn-1', dispatch({ requestId: 'r1' }), c.send);
    d.handleDispatch('conn-1', dispatch({ requestId: 'r2' }), c.send);
    // 会话定位与受理链含多个微任务；多给几轮，不改变 FIFO 语义。
    await tick(30);

    const acks = c.ofType('task.ack').map((m) => m.payload);
    expect(acks).toHaveLength(2);
    expect(acks[0]).toMatchObject({ requestId: 'r1', result: 'accepted' });
    expect(acks[1]).toMatchObject({ requestId: 'r2', result: 'queued' });
    expect(acks[1].sessionId).toBe(acks[0].sessionId); // 同一个 session
    expect(fr.calls).toHaveLength(1);
    fr.finish();
    await tick();
    expect(fr.calls).toHaveLength(2); // r2 drain 后仍在同一 session
    expect(fr.calls[1].sessionId).toBe(fr.calls[0].sessionId);
    fr.finish();
  });

  it('回归: 同 tick 同 requestId 重投 -> 只执行一次(in-flight 占位)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    d.handleDispatch('conn-1', dispatch(), c.send); // ack 尚未回, 修复前会重跑
    await tick(6);

    expect(fr.calls).toHaveLength(1);
    expect(c.ofType('task.ack')).toHaveLength(1); // 重投被忽略, 首条 ack 即应答
    fr.finish();
  });

  it('回归: 完成后重建 dispatcher 再收到同 requestId -> 回放终态, 不重跑', async () => {
    const terminalLedger = memoryTerminalLedger();
    const firstRunner = fakeRunner();
    const first = makeDispatcher({ runner: firstRunner.runner, terminalLedger });
    const firstCollector = collector();

    first.d.handleDispatch('conn-1', dispatch(), firstCollector.send);
    await tick();
    firstRunner.finish({ finalText: '只执行一次' });
    await tick();
    expect(terminalLedger.records).toHaveLength(1);

    const secondRunner = fakeRunner();
    const second = makeDispatcher({ runner: secondRunner.runner, terminalLedger });
    const secondCollector = collector();
    second.d.handleDispatch('conn-1', dispatch(), secondCollector.send);
    await tick();

    expect(secondRunner.calls).toHaveLength(0);
    expect(secondCollector.sent.map((message) => message.type)).toEqual(['task.ack', 'turn.end']);
    expect(secondCollector.last('task.ack')?.payload).toMatchObject({
      requestId: 'req-1',
      result: 'accepted',
    });
    expect(secondCollector.last('turn.end')?.payload).toMatchObject({
      requestId: 'req-1',
      finalText: '只执行一次',
    });
  });

  it('durable outbox 仍 pending 时重投 -> 回放 ACK + turn.end 并标记 sent', async () => {
    const terminalLedger = memoryTerminalLedger();
    terminalLedger.set({
      connectionId: 'conn-1',
      requestId: 'pending-replay',
      ack: {
        requestId: 'pending-replay',
        result: 'accepted',
        reason: null,
        sessionId: 'session-pending-replay',
        queuePosition: null,
      },
      turnEnd: {
        requestId: 'pending-replay',
        externalKey: 'team-slack:C1:pending',
        sessionId: 'session-pending-replay',
        status: 'ok',
        finalText: '补发结果',
        errorMessage: null,
        usage: { durationMs: 1 },
      },
      delivery: 'pending',
      completedAt: Date.now(),
    });

    const runner = fakeRunner();
    const { d } = makeDispatcher({ runner: runner.runner, terminalLedger });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'pending-replay' }), c.send);
    await tick();

    expect(runner.calls).toHaveLength(0);
    expect(c.sent.map((message) => message.type)).toEqual(['task.ack', 'turn.end']);
    expect(terminalLedger.records[0]?.delivery).toBe('sent');
  });

  it('durable replay 的 markSent 失败时, 回退写入 sent 并保留 completedAt', async () => {
    const fr = fakeRunner();
    const stored = memoryTerminalLedger();
    const terminalLedger: HookRequestLedger = {
      get: stored.get,
      listPending: stored.listPending,
      set: stored.set,
      markSent: () => false,
    };
    // 本例测的是「回放时账目回退」, 这要求记录**还在投递时效内** —— 原先的 123_456
    // (≈1970)只是个占位值, 而 completedAt 现在是时效判据的输入, 过线的记录按设计
    // 只回放 ack、不发终稿(见「显式重投一份过线终稿」用例)。
    const completedAt = Date.now();
    stored.set({
      connectionId: 'conn-1',
      requestId: 'pending-replay-fallback',
      ack: {
        requestId: 'pending-replay-fallback',
        result: 'accepted',
        reason: null,
        sessionId: 'session-pending-replay-fallback',
        queuePosition: null,
      },
      turnEnd: {
        requestId: 'pending-replay-fallback',
        externalKey: 'team-slack:C1:pending-fallback',
        sessionId: 'session-pending-replay-fallback',
        status: 'ok',
        finalText: '回退结果',
        errorMessage: null,
        usage: { durationMs: 1 },
      },
      delivery: 'pending',
      completedAt,
    });

    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'pending-replay-fallback' }), c.send);
    await tick();

    expect(fr.calls).toHaveLength(0);
    expect(c.sent.map((message) => message.type)).toEqual(['task.ack', 'turn.end']);
    expect(stored.records).toHaveLength(1);
    expect(stored.records[0]).toMatchObject({
      requestId: 'pending-replay-fallback',
      delivery: 'sent',
      completedAt,
    });
  });

  it('durable replay 的 ACK 或 turn.end 发送失败时, 回退 pending 并在重连补发', async () => {
    for (const failedType of ['task.ack', 'turn.end'] as const) {
      const fr = fakeRunner();
      const stored = memoryTerminalLedger();
      const requestId = `replay-${failedType}`;
      stored.set({
        connectionId: 'conn-1',
        requestId,
        ack: {
          requestId,
          result: 'accepted',
          reason: null,
          sessionId: `session-${failedType}`,
          queuePosition: null,
        },
        turnEnd: {
          requestId,
          externalKey: `team-slack:C1:${failedType}`,
          sessionId: `session-${failedType}`,
          status: 'ok',
          finalText: '重连补发结果',
          errorMessage: null,
          usage: { durationMs: 1 },
        },
        delivery: 'sent',
        // 「重连补发」按定义要求记录仍在投递时效内; 过线记录不进补发路径。
        completedAt: Date.now(),
      });

      const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: stored });
      const sent: HookMessage[] = [];
      d.handleDispatch('conn-1', dispatch({ requestId }), (message) => {
        sent.push(message);
        return message.type !== failedType;
      });
      await tick();

      expect(fr.calls).toHaveLength(0);
      expect(sent.map((message) => message.type)).toEqual(
        failedType === 'task.ack' ? ['task.ack'] : ['task.ack', 'turn.end'],
      );
      expect(stored.records[0]?.delivery).toBe('pending');

      const reconnected = collector();
      d.onConnected('conn-1', reconnected.send);
      expect(reconnected.ofType('turn.end')).toHaveLength(1);
      expect(stored.records[0]?.delivery).toBe('sent');
    }
  });

  it('重建 dispatcher 时请求尚未终结 -> 没有 durable terminal, 仍允许恢复执行', async () => {
    const terminalLedger = memoryTerminalLedger();
    const firstRunner = fakeRunner();
    const first = makeDispatcher({ runner: firstRunner.runner, terminalLedger });
    const firstCollector = collector();

    first.d.handleDispatch('conn-1', dispatch(), firstCollector.send);
    await tick();
    expect(terminalLedger.records).toHaveLength(0);

    const secondRunner = fakeRunner();
    const second = makeDispatcher({ runner: secondRunner.runner, terminalLedger });
    const secondCollector = collector();
    second.d.handleDispatch('conn-1', dispatch(), secondCollector.send);
    await tick();

    expect(secondRunner.calls).toHaveLength(1);
    secondRunner.finish({ finalText: '恢复完成' });
    await tick();
  });

  it('排队任务取消后跨 dispatcher 重投 -> 回放 queued ack + cancelled 终态, 不重跑', async () => {
    const terminalLedger = memoryTerminalLedger();
    const firstRunner = fakeRunner();
    const first = makeDispatcher({ runner: firstRunner.runner, terminalLedger });
    const firstCollector = collector();

    first.d.handleDispatch('conn-1', dispatch({ requestId: 'running' }), firstCollector.send);
    await tick();
    first.d.handleDispatch('conn-1', dispatch({ requestId: 'queued' }), firstCollector.send);
    await tick();
    first.d.cancel('conn-1', 'queued');
    expect(terminalLedger.records).toHaveLength(1);

    const secondRunner = fakeRunner();
    const second = makeDispatcher({ runner: secondRunner.runner, terminalLedger });
    const secondCollector = collector();
    second.d.handleDispatch('conn-1', dispatch({ requestId: 'queued' }), secondCollector.send);
    await tick();

    expect(secondRunner.calls).toHaveLength(0);
    expect(secondCollector.last('task.ack')?.payload).toMatchObject({
      requestId: 'queued',
      result: 'queued',
      queuePosition: 0,
    });
    expect(secondCollector.last('turn.end')?.payload).toMatchObject({
      requestId: 'queued',
      status: 'cancelled',
    });
    firstRunner.finish();
    await tick();
  });

  it('terminal ledger 写失败不吞 turn.end, 仅降级为进程内去重', async () => {
    const warnings: string[] = [];
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      terminalLedger: {
        get: () => null,
        listPending: () => [],
        set: () => false,
        markSent: () => false,
      },
      log: { info: () => {}, warn: (message) => warnings.push(message) },
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    fr.finish({ finalText: '磁盘失败也要回答' });
    await tick();

    expect(c.last('turn.end')?.payload.finalText).toBe('磁盘失败也要回答');
    expect(warnings).toContain(
      'hook terminal request was not persisted; using in-memory dedupe only',
    );
  });

  it('rejected ACK 被 transport 接收后跨 dispatcher 持久回放', async () => {
    const terminalLedger = memoryTerminalLedger();
    const first = makeDispatcher({ config: null, terminalLedger });
    const firstCollector = collector();
    first.d.handleDispatch('conn-1', dispatch(), firstCollector.send);

    expect(firstCollector.last('task.ack')?.payload).toMatchObject({
      requestId: 'req-1',
      result: 'rejected',
      reason: 'disabled',
    });
    expect(terminalLedger.records).toHaveLength(1);

    const secondRunner = fakeRunner();
    const second = makeDispatcher({ runner: secondRunner.runner, terminalLedger });
    const secondCollector = collector();
    second.d.handleDispatch('conn-1', dispatch(), secondCollector.send);
    await tick();

    expect(secondRunner.calls).toHaveLength(0);
    expect(secondCollector.last('task.ack')?.payload.result).toBe('rejected');
  });

  it('队列溢出: 超过上限打回 rejected(invalid)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'run' }), c.send);
    await tick();
    for (let i = 0; i < 21; i++) {
      d.handleDispatch('conn-1', dispatch({ requestId: `q${i}` }), c.send);
      // 会话定位与受理链含多个微任务；多给几轮，不改变 FIFO 语义。
      await tick(30);
    }
    const acks = c.ofType('task.ack').map((m) => m.payload);
    const overflow = acks[acks.length - 1];
    expect(acks.filter((a) => a.result === 'queued')).toHaveLength(20);
    expect(overflow).toMatchObject({ requestId: 'q20', result: 'rejected', reason: 'invalid' });
    fr.finish();
  });

  it('onDisconnected 后不再写旧 socket，turn.end 在重连后按序补发', async () => {
    const fr = fakeRunner();
    const terminalLedger = memoryTerminalLedger();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    d.onDisconnected('conn-1'); // 收口前 transport 断线，旧 send 本身仍会返回 true
    fr.finish({ finalText: '离线结果' });
    await tick();
    expect(c.ofType('turn.end')).toHaveLength(0);
    expect(terminalLedger.records).toHaveLength(1);
    expect(terminalLedger.records[0]?.delivery).toBe('pending');

    const c2 = collector();
    d.onConnected('conn-1', c2.send);
    expect(c2.last('turn.end')?.payload).toMatchObject({ finalText: '离线结果' });
    expect(terminalLedger.records).toHaveLength(1);
    expect(terminalLedger.records[0]?.delivery).toBe('sent');
  });

  it('离线队列部分补发失败时只持久化 transport 已接收项, 下次重连继续剩余项', async () => {
    const fr = fakeRunner();
    const terminalLedger = memoryTerminalLedger();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'r1', externalKey: 'slack:C1:1' }), c.send);
    d.handleDispatch('conn-1', dispatch({ requestId: 'r2', externalKey: 'slack:C2:2' }), c.send);
    await tick();
    d.onDisconnected('conn-1');
    fr.finish({ finalText: 'one' });
    fr.finish({ finalText: 'two' });
    await tick();

    let attempts = 0;
    d.onConnected('conn-1', () => {
      attempts += 1;
      return attempts === 1;
    });
    expect(terminalLedger.records.map((record) => [record.requestId, record.delivery])).toEqual([
      ['r1', 'sent'],
      ['r2', 'pending'],
    ]);

    const retry = collector();
    d.onConnected('conn-1', retry.send);
    expect(retry.last('turn.end')?.payload).toMatchObject({ requestId: 'r2', finalText: 'two' });
    expect(terminalLedger.records.map((record) => [record.requestId, record.delivery])).toEqual([
      ['r1', 'sent'],
      ['r2', 'sent'],
    ]);
  });

  it('内存补发成功但 ledger 更新失败时, 同次重连不重复发送 durable 文本帧', async () => {
    const fr = fakeRunner();
    const stored = memoryTerminalLedger();
    const terminalLedger: HookRequestLedger = {
      get: stored.get,
      listPending: stored.listPending,
      set: stored.set,
      markSent: () => false,
    };
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    d.onDisconnected('conn-1');
    fr.finish({ finalText: '只补发一次' });
    await tick();

    const reconnected = collector();
    d.onConnected('conn-1', reconnected.send);

    expect(reconnected.ofType('turn.end')).toHaveLength(1);
    expect(reconnected.last('turn.end')?.payload.finalText).toBe('只补发一次');
  });

  it('durable outbox 补发后 markSent 失败时, 回退写入 sent 状态', async () => {
    const fr = fakeRunner();
    const stored = memoryTerminalLedger();
    const terminalLedger: HookRequestLedger = {
      get: stored.get,
      listPending: stored.listPending,
      set: stored.set,
      markSent: () => false,
    };
    stored.set({
      connectionId: 'conn-1',
      requestId: 'durable-retry',
      ack: {
        requestId: 'durable-retry',
        result: 'accepted',
        reason: null,
        sessionId: 'session-durable-retry',
        queuePosition: null,
      },
      turnEnd: {
        requestId: 'durable-retry',
        externalKey: 'slack:C1:durable-retry',
        sessionId: 'session-durable-retry',
        status: 'ok',
        finalText: 'durable retry',
        errorMessage: null,
        usage: { durationMs: 1 },
      },
      delivery: 'pending',
      completedAt: Date.now(),
    });

    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();
    d.onConnected('conn-1', c.send);

    expect(c.ofType('turn.end')).toHaveLength(1);
    expect(stored.records[0]?.delivery).toBe('sent');
  });

  // 分块转传只给声明能力的 X 连接: 发给旧 server 的新帧会被丢弃, 上传只能等到超时。
  // unit, 入口 handleDispatch。最小失败输入: 带能力的 welcome。
  it.each([
    ['x', [HOOK_FEATURE_X_MEDIA_RELAY], true],
    ['x', [], false],
    ['slack', [HOOK_FEATURE_X_MEDIA_RELAY], false],
  ])('只有声明能力的 X 连接才转传视频 (%s, %j)', async (im, features, expected) => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, features);
    d.handleDispatch('conn-1', dispatch({ source: { im } }), c.send);
    await tick();
    expect(typeof fr.calls[0]?.relayXVideo === 'function').toBe(expected);
  });

  // IM 轮次流程 §9：明确停止包含 Agent 结束后的上传；此前只 abort Agent，回执仍可能等 35 分钟。
  // 生产入口 cancel；最小失败输入：init 在途时 task.cancel。其他连接不能取消，取消后也不能重新开始上传。
  it('task.cancel immediately stops its video upload and prevents a late upload', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_X_MEDIA_RELAY]);
    d.handleDispatch('conn-1', dispatch({ source: { im: 'x' } }), c.send);
    await tick();
    const dir = mkdtempSync(path.join(tmpdir(), 'cindy-dispatch-relay-'));
    const file = path.join(dir, 'clip.mp4');
    writeFileSync(file, 'video');
    try {
      const relayVideo = fr.calls[0]!.relayXVideo!;
      const upload = relayVideo(file, 'video/mp4').catch((error: unknown) => error);
      await vi.waitFor(() => expect(c.ofType('x.media.init')).toHaveLength(1));
      d.cancel('other-connection', 'req-1');
      expect(c.ofType('x.media.abort')).toHaveLength(0);
      d.cancel('conn-1', 'req-1');
      expect(await upload).toMatchObject({ code: 'X_MEDIA_RELAY_CANCELLED' });
      expect(c.ofType('x.media.abort')).toHaveLength(1);
      await expect(relayVideo(file, 'video/mp4')).rejects.toMatchObject({ code: 'X_MEDIA_RELAY_CANCELLED' });
      expect(c.ofType('x.media.init')).toHaveLength(1);
      fr.finish();
      await tick();
      expect(c.ofType('turn.end').at(-1)?.payload).toMatchObject({ status: 'cancelled' });
    } finally {
      d.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // 断线只结束已开始的上传。Agent 还在生成时短暂断连，恢复后的首个上传必须仍可开始。
  it.each([true, false])('uses the current relay capability after reconnecting while the Agent was generating (%s)', async (supportsRelay) => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    const send = (message: HookMessage): boolean => {
      const accepted = c.send(message);
      if (message.type === 'x.media.init' || message.type === 'x.media.append' || message.type === 'x.media.finalize') {
        d.handleXMediaResult('conn-1', {
          uploadId: message.payload.uploadId,
          step: message.type === 'x.media.init' ? 'init' : message.type === 'x.media.append' ? 'append' : 'finalize',
          segmentIndex: message.type === 'x.media.append' ? message.payload.segmentIndex : null,
          mediaId: message.type === 'x.media.finalize' ? '700' : null, error: null,
        });
      }
      return accepted;
    };
    d.onConnected('conn-1', send, [HOOK_FEATURE_X_MEDIA_RELAY]);
    d.handleDispatch('conn-1', dispatch({ source: { im: 'x' } }), send);
    await tick();
    d.onDisconnected('conn-1');
    d.onConnected('conn-1', send, supportsRelay ? [HOOK_FEATURE_X_MEDIA_RELAY] : []);
    const dir = mkdtempSync(path.join(tmpdir(), 'cindy-dispatch-relay-'));
    const file = path.join(dir, 'clip.mp4');
    writeFileSync(file, 'video');
    try {
      const upload = fr.calls[0]!.relayXVideo!(file, 'video/mp4');
      if (supportsRelay) await expect(upload).resolves.toBe('700');
      else {
        await expect(upload).rejects.toMatchObject({ code: 'X_MEDIA_RELAY_OFFLINE' });
        expect(c.ofType('x.media.init')).toHaveLength(0);
        expect(c.ofType('x.media.abort')).toHaveLength(0);
      }
      fr.finish(supportsRelay ? { xMediaIds: ['700'] } : {});
      await tick();
      expect(c.ofType('turn.end').at(-1)?.payload).toMatchObject({ status: 'ok', ...(supportsRelay ? { xMediaIds: ['700'] } : {}) });
    } finally {
      d.dispose();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // media id 必须随终稿发回, 否则视频已上传但回帖不带它。
  it('turn.end 带上已转传的 media id, 断线时结束等待中的上传', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_X_MEDIA_RELAY]);
    d.handleDispatch('conn-1', dispatch({ source: { im: 'x' } }), c.send);
    await tick();
    const dir = mkdtempSync(path.join(tmpdir(), 'cindy-dispatch-relay-'));
    const file = path.join(dir, 'clip.mp4');
    writeFileSync(file, 'video');
    try {
      const upload = fr.calls[0]!.relayXVideo!(file, 'video/mp4').catch((error: unknown) => error);
      await vi.waitFor(() => expect(c.ofType('x.media.init')).toHaveLength(1));
      d.onDisconnected('conn-1');
      expect(await upload).toMatchObject({ code: 'X_MEDIA_RELAY_DISCONNECTED' });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_X_MEDIA_RELAY]);
    fr.finish({ finalText: '', xMediaIds: ['700'] });
    await tick();
    expect(c.ofType('turn.end').at(-1)?.payload).toMatchObject({ xMediaIds: ['700'] });
  });

  it('协商 delivery ACK 后，accepted 前按退避重放同一 turn.end，accepted 后停止并释放正文', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: '等待接管' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(10_000);
      expect(c.ofType('turn.end')).toHaveLength(2);
      expect(c.ofType('turn.end')[1]).toEqual(c.ofType('turn.end')[0]);

      d.handleTurnDelivery('conn-1', {
        requestId: 'req-1',
        state: 'accepted',
        attempt: 0,
        retryAt: null,
        error: null,
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(c.ofType('turn.end')).toHaveLength(2);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('ACK 退避重发超过投递时效后放弃，不再无限重发隔日结果', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const warnings: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      log: { info: () => {}, warn: (message: string) => warnings.push(message) },
    });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: '等待接管' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(1);

      // 一直不回 turn.delivery: 退避重发只有延迟上限、没有次数上限, 所以时效是
      // 唯一的收口条件。
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      const afterHorizon = c.ofType('turn.end').length;
      expect(afterHorizon).toBeGreaterThan(1);
      expect(warnings.some((m) => m.includes('turn.end ACK retry abandoned'))).toBe(true);

      // 过线后彻底停手。
      await vi.advanceTimersByTimeAsync(6 * 60 * 60_000);
      expect(c.ofType('turn.end')).toHaveLength(afterHorizon);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('重连时能力降级回落也受投递时效约束，不绕过 ACK 缓冲的清扫', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const warnings: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      log: { info: () => {}, warn: (message: string) => warnings.push(message) },
    });
    const c = collector();
    try {
      // 先在 ACK 世界里攒一条我方主动的待回执帧。
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: '隔日回复' });
      await tick();
      const beforeOutage = c.ofType('turn.end').length;
      expect(beforeOutage).toBeGreaterThanOrEqual(1);

      // 断线跨过时效, 重连后落到**不再宣告 ACK 能力**的老实例上(滚动发布降级)。
      d.onDisconnected('conn-1');
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      const beforeReconnect = c.ofType('turn.end').length;
      d.onConnected('conn-1', c.send, []);
      await tick();

      // 降级分支是直接 send() 的, 不经过 sendPendingDelivery 的守卫 —— 所以时效
      // 必须在取帧入口就把它清掉。
      expect(c.ofType('turn.end')).toHaveLength(beforeReconnect);
      expect(warnings.some((m) => m.includes('ACK buffer entry dropped'))).toBe(true);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it.each([
    ['ACK server', [HOOK_FEATURE_TURN_DELIVERY]],
    ['非 ACK server', [] as string[]],
  ])(
    '%s 显式重投一份过线终稿: 只回放 ack, 不发终稿, 也不把记录改回 pending',
    async (_name, features) => {
      const terminalLedger = memoryTerminalLedger();
      terminalLedger.records.push({
        connectionId: 'conn-1',
        requestId: 'req-1',
        ack: {
          requestId: 'req-1',
          result: 'accepted',
          reason: null,
          sessionId: 'session-stale-replay',
          queuePosition: null,
        },
        turnEnd: {
          requestId: 'req-1',
          externalKey: 'team-slack:C1:stale-replay',
          sessionId: 'session-stale-replay',
          status: 'ok',
          finalText: '早已过时的结果',
          errorMessage: null,
          usage: { durationMs: 1 },
        },
        delivery: 'sent',
        completedAt: 123_456, // ≈1970: 远超时效
      });
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
      const c = collector();
      try {
        d.onConnected('conn-1', c.send, features);
        d.handleDispatch('conn-1', dispatch(), c.send);
        await tick();

        // ack 照回放: server 由此知道这个 requestId 受理并处理过, 不会再叫 Agent。
        expect(c.ofType('task.ack')).toHaveLength(1);
        expect(fr.calls).toHaveLength(0);
        // 终稿过线, 一律不发 —— 规则对 server 的索取同样成立, 没有豁免。
        expect(c.ofType('turn.end')).toHaveLength(0);
        // 也不能把它改回 pending: 那会让下次重连的持久出箱再判一次过期, 白留垃圾。
        expect(terminalLedger.records[0]?.delivery).toBe('sent');
      } finally {
        d.dispose();
      }
    },
  );

  it('离线缓冲里超过投递时效的 turn.end 重连时丢弃，不因进程是否重启而分叉', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const warnings: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      log: { info: () => {}, warn: (message: string) => warnings.push(message) },
    });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      c.setOnline(false); // 连接掉了, 但进程没重启 —— 帧留在内存缓冲里
      fr.finish({ finalText: '隔日回复' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      c.setOnline(true);
      d.onConnected('conn-1', c.send);
      await tick();

      // 重启过的进程会走持久出箱、被时效挡住; 没重启的这条内存路径必须同样挡住。
      expect(c.ofType('turn.end')).toHaveLength(0);
      expect(warnings.some((m) => m.includes('buffered turn.end dropped'))).toBe(true);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('ACK server 断线期间完成的 turn.end 在重连后进入 ACK 缓冲，retrying 也视为已接管', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const first = collector();
    const second = collector();
    try {
      d.onConnected('conn-1', first.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), first.send);
      await tick();
      d.onDisconnected('conn-1');
      fr.finish({ finalText: '离线完成' });
      await tick();
      expect(first.ofType('turn.end')).toHaveLength(0);

      d.onConnected('conn-1', second.send, [HOOK_FEATURE_TURN_DELIVERY]);
      expect(second.ofType('turn.end')).toHaveLength(1);
      d.handleTurnDelivery('conn-1', {
        requestId: 'req-1',
        state: 'retrying',
        attempt: 1,
        retryAt: Date.now() + 60_000,
        error: { code: 'X_UNAVAILABLE', message: 'retrying', retryable: true },
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(second.ofType('turn.end')).toHaveLength(1);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it.each(['delivered', 'failed'] as const)('终态 %s 也会释放待重放正文', async (state) => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: '终态确认' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(1);

      d.handleTurnDelivery('conn-1', {
        requestId: 'req-1',
        state,
        attempt: 1,
        retryAt: null,
        error:
          state === 'failed'
            ? { code: 'X_REQUEST_REJECTED', message: 'rejected', retryable: false }
            : null,
      });
      await vi.advanceTimersByTimeAsync(120_000);
      expect(c.ofType('turn.end')).toHaveLength(1);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('ACK 模式下账本保持 pending, 收到回执才收口为 sent', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const terminalLedger = memoryTerminalLedger();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: 'ACK 账本收口' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(1);
      expect(terminalLedger.records[0]?.delivery).toBe('pending');

      d.handleTurnDelivery('conn-1', {
        requestId: 'req-1',
        state: 'accepted',
        attempt: 0,
        retryAt: null,
        error: null,
      });
      expect(terminalLedger.records[0]?.delivery).toBe('sent');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(c.ofType('turn.end')).toHaveLength(1);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  // #6447: direct ledger tests missed dispatcher stripping media before persistence.
  // Unit with a temporary ledger: offline X completion -> fresh dispatcher -> exact bytes + ACK.
  it.each([['x', 'image/png'], ['x', 'video/mp4'], ['telegram', 'image/png']] as const)(
    '%s 离线 %s 回复恢复遵循渠道附件约定, 回执后停止补发', async (provider, mimeType) => {
      vi.useFakeTimers();
      const firstRunner = fakeRunner();
      const directory = mkdtempSync(path.join(tmpdir(), 'hook-media-recovery-'));
      const mediaStore: HookMediaStore = {
        prepare: vi.fn(async () => [{ url: `cindy-media://blobs/${'a'.repeat(64)}.mp4`,
          refId: 'outbox-pin', name: 'clip.mp4', mimeType, bytes: 6 * 1024 * 1024 }]),
        restore: vi.fn(async (turn) => ({ ...turn, attachments })),
        release: vi.fn(async () => {}), prune: vi.fn(async () => {}),
      };
      const openLedger = () => createHookRequestLedger({ filePath: path.join(directory, 'ledger.json'),
        log: noopLog, releaseMedia: mediaStore.release });
      const terminalLedger = openLedger();
      const attachments = [{
        mimeType,
        name: mimeType === 'video/mp4' ? 'clip.mp4' : 'shot.png',
        dataBase64: Buffer.alloc(mimeType === 'video/mp4' ? 6 * 1024 * 1024 : 32, 7).toString('base64'),
      }];
      const first = makeDispatcher({ runner: firstRunner.runner, terminalLedger, mediaStore });
      const firstCollector = collector();
      let secondDispatcher: ReturnType<typeof makeDispatcher>['d'] | undefined;
      try {
        first.d.onConnected('conn-1', firstCollector.send, [HOOK_FEATURE_TURN_DELIVERY]);
        first.d.handleDispatch('conn-1', dispatch({ source: { im: provider } }), firstCollector.send);
        await tick();
        firstCollector.setOnline(false);
        firstRunner.finish({ finalText: '重启前完成', attachments });
        await tick();
        expect(terminalLedger.get('conn-1', 'req-1')?.delivery).toBe('pending');
        expect(readFileSync(path.join(directory, 'ledger.json'), 'utf8')).not.toContain('dataBase64');
        first.d.dispose();

        const secondRunner = fakeRunner();
        const restoredLedger = openLedger();
        const second = makeDispatcher({ runner: secondRunner.runner, terminalLedger: restoredLedger, mediaStore });
        secondDispatcher = second.d;
        const secondCollector = collector();
        second.d.onConnected('conn-1', secondCollector.send, [HOOK_FEATURE_TURN_DELIVERY]);
        await tick();
        expect(secondRunner.calls).toHaveLength(0);
        expect(secondCollector.ofType('turn.end')).toHaveLength(1);
        expect(secondCollector.last('turn.end')?.payload).toMatchObject({
          requestId: 'req-1',
          finalText: '重启前完成',
        });
        const restoredAttachments = secondCollector.last('turn.end')?.payload.attachments;
        if (provider === 'x') {
          expect(restoredAttachments).toHaveLength(1);
          expect(restoredAttachments?.[0]?.mimeType).toBe(mimeType);
          expect(restoredAttachments?.[0]?.dataBase64 === attachments[0]!.dataBase64).toBe(true);
        } else {
          expect(restoredAttachments).toBeUndefined();
        }
        // 回执到达前账本保持 pending; 回执后收口, 停止重放。
        expect(restoredLedger.get('conn-1', 'req-1')?.delivery).toBe('pending');
        second.d.handleTurnDelivery('conn-1', {
          requestId: 'req-1',
          state: 'accepted',
          attempt: 0,
          retryAt: null,
          error: null,
        });
        expect(restoredLedger.get('conn-1', 'req-1')?.delivery).toBe('sent');
        expect(restoredLedger.get('conn-1', 'req-1')?.media).toBeUndefined();
        if (provider === 'x') {
          expect(mediaStore.release).toHaveBeenCalledTimes(1);
          second.d.handleDispatch('conn-1', dispatch({ source: { im: provider } }), secondCollector.send);
          await tick();
          expect(secondCollector.ofType('turn.end')).toHaveLength(1); // no text-only duplicate
        }
        await vi.advanceTimersByTimeAsync(120_000);
        expect(secondCollector.ofType('turn.end')).toHaveLength(1);
        second.d.dispose();
      } finally {
        first.d.dispose();
        secondDispatcher?.dispose();
        rmSync(directory, { recursive: true, force: true });
        vi.useRealTimers();
      }
    },
  );

  it('同 socket 能力降级且回落发送失败 -> 旧退避 timer 被缴械, 不再向老 server 重放', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: '降级前完成' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(1); // ACK 世代已发送并武装退避 timer

      // 同一 socket 上 welcome 重新协商为无 ACK(refreshHello), 不经过
      // onDisconnected; 回落补发这一次恰好发送失败。
      let sendable = false;
      const downgraded: HookMessage[] = [];
      d.onConnected('conn-1', (message) => {
        if (!sendable) return false;
        downgraded.push(message);
        return true;
      });

      // 旧 timer 若未被缴械, 到点会经 sendFns 向老 server 重放 turn.end。
      sendable = true;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(downgraded).toHaveLength(0);

      // 条目仍保留, 下次重连按当次协商结果正常收口。
      const recovered = collector();
      d.onConnected('conn-1', recovered.send);
      expect(recovered.ofType('turn.end')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(600_000);
      expect(recovered.ofType('turn.end')).toHaveLength(1);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('ACK 模式重投终态 -> 回放经 ACK 缓冲退避重发, 账本保持 pending 直到回执', async () => {
    vi.useFakeTimers();
    const terminalLedger = memoryTerminalLedger();
    terminalLedger.set({
      connectionId: 'conn-1',
      requestId: 'req-1',
      ack: {
        requestId: 'req-1',
        result: 'accepted',
        reason: null,
        sessionId: 'session-ack-replay',
        queuePosition: null,
      },
      turnEnd: {
        requestId: 'req-1',
        externalKey: 'team-slack:C1:ack-replay',
        sessionId: 'session-ack-replay',
        status: 'ok',
        finalText: '重投回放结果',
        errorMessage: null,
        usage: { durationMs: 1 },
      },
      delivery: 'sent',
      // 本例测的是「回放帧走 ACK 缓冲并按退避重发」, 需要记录仍在时效内。
      completedAt: Date.now(),
    });
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      expect(fr.calls).toHaveLength(0);
      expect(c.ofType('task.ack')).toHaveLength(1);
      expect(c.ofType('turn.end')).toHaveLength(1);
      // server 重投说明它没有持久收据: 即使旧记录是 sent 也降回 pending。
      expect(terminalLedger.records[0]?.delivery).toBe('pending');

      await vi.advanceTimersByTimeAsync(10_000);
      expect(c.ofType('turn.end')).toHaveLength(2);

      d.handleTurnDelivery('conn-1', {
        requestId: 'req-1',
        state: 'accepted',
        attempt: 0,
        retryAt: null,
        error: null,
      });
      expect(terminalLedger.records[0]?.delivery).toBe('sent');
      await vi.advanceTimersByTimeAsync(120_000);
      expect(c.ofType('turn.end')).toHaveLength(2);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });
});

describe('worktree 并发隔离(prepareWorktree)', () => {
  it('账号切换发生在异步预建期间时回收 worktree，且不写旧代 binding/ack', async () => {
    const fr = fakeRunner();
    const cleanup = vi.fn().mockResolvedValue(undefined);
    let resolvePrepare:
      | ((value: {
          ok: true;
          sessionId: string;
          path: string;
          cleanup: () => Promise<void>;
        }) => void)
      | undefined;
    const { d, bindings } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: () =>
        new Promise((resolve) => {
          resolvePrepare = resolve;
        }),
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    expect(resolvePrepare).toBeTypeOf('function');
    const draining = d.deactivateAccount();
    resolvePrepare?.({
      ok: true,
      sessionId: 'stale-worktree',
      path: path.join(WS_DIR, '.xdt-worktrees', 'stale'),
      cleanup,
    });
    await draining;

    expect(cleanup).toHaveBeenCalledTimes(1);
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBeNull();
    expect(c.ofType('task.ack')).toHaveLength(0);
    expect(fr.calls).toHaveLength(0);
  });

  it('新建会话: 预建成功 -> 用 worktree 的 sessionId 与路径, binding 记同一 id', async () => {
    const fr = fakeRunner();
    const wt = path.join(WS_DIR, '.xdt-worktrees', 'wt-1');
    const calls: string[] = [];
    const { d, bindings } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async (dir) => {
        calls.push(dir);
        return { ok: true, sessionId: 'wt-session-1', path: wt, cleanup: async () => {} };
      },
    });
    const c = collector();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();

    expect(calls).toEqual([WS_DIR]); // 以别名目录为 base 解析
    const ack = c.last('task.ack')!.payload;
    expect(ack.result).toBe('accepted');
    expect(ack.sessionId).toBe('wt-session-1');
    expect(bindings.get('conn-1', 'team-slack:C1:1.1')).toBe('wt-session-1');
    expect(fr.calls[0]).toMatchObject({ isNew: true, sessionId: 'wt-session-1', workingDir: wt });
    fr.finish();
  });

  it('预建失败 -> 回退共享工作区目录, 照常派发', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async () => ({ ok: false, message: 'not a git repo' }),
    });
    const c = collector();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.result).toBe('accepted');
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });
    fr.finish();
  });

  it('worktree 路径越界(不在别名目录内)-> 回退共享目录 + 回收孤儿 worktree', async () => {
    const fr = fakeRunner();
    const cleanup = vi.fn().mockResolvedValue(undefined);
    const { d } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async () => ({
        ok: true,
        sessionId: 'escaped',
        path: path.resolve('/repos/elsewhere/.xdt-worktrees/x'),
        cleanup,
      }),
    });
    const c = collector();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).not.toBe('escaped');
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });
    expect(cleanup).toHaveBeenCalledTimes(1);
    fr.finish();
  });

  it('同 key 复用不再预建; 不同 key 各得独立 worktree(并发隔离本体)', async () => {
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    let n = 0;
    const { d } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async () => {
        n += 1;
        return {
          ok: true,
          sessionId: `wt-s-${n}`,
          path: path.join(WS_DIR, '.xdt-worktrees', `wt-${n}`),
          cleanup: async () => {},
        };
      },
    });
    const c = collector();
    // thread A 开场
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r1', externalKey: 'team-slack:C1:a' }),
      c.send,
    );
    await tick();
    // thread B 开场(A 还在跑)—— 并发, 各自 worktree
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r2', externalKey: 'team-slack:C1:b' }),
      c.send,
    );
    await tick();
    expect(n).toBe(2);
    expect(fr.calls[0]).toMatchObject({
      sessionId: 'wt-s-1',
      workingDir: path.join(WS_DIR, '.xdt-worktrees', 'wt-1'),
    });
    expect(fr.calls[1]).toMatchObject({
      sessionId: 'wt-s-2',
      workingDir: path.join(WS_DIR, '.xdt-worktrees', 'wt-2'),
    });
    // 两个都 accepted(不同 session 真并发, 不互相排队)
    expect(c.ofType('task.ack').map((a) => a.payload.result)).toEqual(['accepted', 'accepted']);

    // thread A 续写: 复用绑定 session, 不再预建
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r3', externalKey: 'team-slack:C1:a' }),
      c.send,
    );
    await tick();
    expect(n).toBe(2); // 未新增预建
    expect(c.last('task.ack')!.payload).toMatchObject({ result: 'queued', sessionId: 'wt-s-1' });
    fr.finish();
    fr.finish();
  });

  it('task.cancel 在预建 worktree 期间立刻中止 signal、不复活执行并释放后续任务', async () => {
    const fr = fakeRunner();
    const lateCleanup = vi.fn(async () => {});
    let firstSignal: AbortSignal | undefined;
    let resolveFirst!: (res: PrepareWorktreeResult) => void;
    let calls = 0;
    const { d, bindings } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async (_dir, options) => {
        calls += 1;
        if (calls === 1) {
          firstSignal = options?.signal;
          return new Promise<PrepareWorktreeResult>((resolve) => {
            resolveFirst = resolve;
          });
        }
        return {
          ok: true,
          sessionId: 'wt-second',
          path: path.join(WS_DIR, '.xdt-worktrees', 'wt-second'),
          cleanup: async () => {},
        };
      },
    });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r-hung', externalKey: 'feishu:chat-1:msg-1' }),
      c.send,
    );
    await tick();
    expect(firstSignal).toBeDefined();
    expect(firstSignal?.aborted).toBe(false);

    // 服务端 40s 超时发来 task.cancel
    d.cancel('conn-1', 'r-hung');
    expect(firstSignal?.aborted).toBe(true);

    // 模拟底层 git-multibox 在被 kill 后晚到返回（哪怕误返回成功也不能复活或泄漏 worktree）
    resolveFirst({
      ok: true,
      sessionId: 'wt-late',
      path: path.join(WS_DIR, '.xdt-worktrees', 'wt-late'),
      cleanup: lateCleanup,
    });
    await tick();

    expect(c.ofType('task.ack')).toEqual([]);
    expect(fr.calls).toHaveLength(0);
    expect(lateCleanup).toHaveBeenCalledTimes(1);
    expect(bindings.get('conn-1', 'feishu:chat-1:msg-1')).toBeNull();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r-hung', externalKey: 'feishu:chat-1:msg-1' }),
      c.send,
    );
    await tick();
    expect(calls).toBe(1);
    expect(c.ofType('task.ack')).toEqual([]);
    expect(fr.calls).toHaveLength(0);

    // 后续新任务不被 worktreeChain 堵死，可正常拿到新 worktree
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r-next', externalKey: 'feishu:chat-2:msg-2' }),
      c.send,
    );
    await tick();
    expect(c.last('task.ack')!.payload).toMatchObject({ result: 'accepted', sessionId: 'wt-second' });
    expect(fr.calls).toHaveLength(1);
    fr.finish();
  });

  it('task.cancel 取消排队等待 worktreeChain 的任务时不会再触发其 prepareWorktree', async () => {
    const fr = fakeRunner();
    let releaseFirst!: () => void;
    const calledFor: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async (dir) => {
        calledFor.push(dir);
        if (calledFor.length === 1) {
          await new Promise<void>((resolve) => {
            releaseFirst = resolve;
          });
        }
        return {
          ok: true,
          sessionId: `wt-${calledFor.length}`,
          path: path.join(dir, '.xdt-worktrees', `wt-${calledFor.length}`),
          cleanup: async () => {},
        };
      },
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'r-1', externalKey: 'feishu:k1' }), c.send);
    await tick();
    d.handleDispatch('conn-1', dispatch({ requestId: 'r-2', externalKey: 'feishu:k2' }), c.send);
    await tick();

    // r-2 还在等 r-1 释放 worktreeChain 时被取消
    d.cancel('conn-1', 'r-2');
    releaseFirst();
    await tick();

    expect(calledFor).toHaveLength(1);
    expect(c.ofType('task.ack').map((m) => m.payload.requestId)).toEqual(['r-1']);
    expect(fr.calls).toHaveLength(1);
    fr.finish();
  });

  it('prepareWorktree 超时后自动中止、回退共享目录并释放 worktreeChain', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const lateCleanup = vi.fn(async () => {});
      let firstSignal: AbortSignal | undefined;
      let resolveLate!: (res: PrepareWorktreeResult) => void;
      let calls = 0;
      const { d } = makeDispatcher({
        runner: fr.runner,
        prepareWorktreeTimeoutMs: 30,
        prepareWorktree: async (_dir, options) => {
          calls += 1;
          if (calls === 1) {
            firstSignal = options?.signal;
            // 刻意不响应 signal，验证兜底 detachGrace 也能释放链并回收晚到结果
            return new Promise<PrepareWorktreeResult>((resolve) => {
              resolveLate = resolve;
            });
          }
          return {
            ok: true,
            sessionId: 'wt-after-timeout',
            path: path.join(WS_DIR, '.xdt-worktrees', 'wt-after-timeout'),
            cleanup: async () => {},
          };
        },
      });
      const c = collector();

      d.handleDispatch('conn-1', dispatch({ requestId: 'r-timeout', externalKey: 'feishu:t1' }), c.send);
      await vi.advanceTimersByTimeAsync(150);

      expect(firstSignal?.aborted).toBe(true);
      expect(c.ofType('task.ack')).toHaveLength(1);
      expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });

      // 后续任务可正常建 worktree，不再被永久堵死
      d.handleDispatch('conn-1', dispatch({ requestId: 'r-ok', externalKey: 'feishu:t2' }), c.send);
      await vi.advanceTimersByTimeAsync(0);
      expect(c.last('task.ack')!.payload).toMatchObject({ result: 'accepted', sessionId: 'wt-after-timeout' });

      // 超时脱离后的晚到结果会被自动回收
      resolveLate({
        ok: true,
        sessionId: 'wt-orphan',
        path: path.join(WS_DIR, '.xdt-worktrees', 'wt-orphan'),
        cleanup: lateCleanup,
      });
      await vi.advanceTimersByTimeAsync(0);
      expect(lateCleanup).toHaveBeenCalledTimes(1);
      fr.finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it('deactivateAccount 会中止正在预建 worktree 的请求而不会无限卡死 drain', async () => {
    const fr = fakeRunner();
    let seenSignal: AbortSignal | undefined;
    const { d } = makeDispatcher({
      runner: fr.runner,
      prepareWorktree: async (_dir, options) => {
        seenSignal = options?.signal;
        return new Promise<PrepareWorktreeResult>((resolve) => {
          options?.signal?.addEventListener(
            'abort',
            () => resolve({ ok: false, message: 'Worktree creation aborted' }),
            { once: true },
          );
        });
      },
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ requestId: 'r-deact', externalKey: 'feishu:d1' }), c.send);
    await tick();
    expect(seenSignal?.aborted).toBe(false);

    await d.deactivateAccount();
    expect(seenSignal?.aborted).toBe(true);
    expect(c.ofType('task.ack')).toEqual([]);
    expect(fr.calls).toHaveLength(0);
  });
});

describe('task.cancel(/stop)', () => {
  it('排队中的任务: 摘除并立即回 turn.end(cancelled)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'r1', externalKey: 'slack:C1:a' }), c.send);
    await tick();
    // 同 key 第二条排队
    d.handleDispatch('conn-1', dispatch({ requestId: 'r2', externalKey: 'slack:C1:a' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload).toMatchObject({ requestId: 'r2', result: 'queued' });

    d.cancel('conn-1', 'r2');
    await tick();
    const ends = c.ofType('turn.end');
    expect(ends).toHaveLength(1);
    expect(ends[0].payload).toMatchObject({
      requestId: 'r2',
      status: 'cancelled',
      errorMessage: null,
    });

    // r1 正常收口, 且不受 r2 取消影响
    fr.finish();
    await tick();
    expect(c.ofType('turn.end').map((e) => e.payload.requestId)).toEqual(['r2', 'r1']);
    expect(fr.pendingCount()).toBe(0);
  });

  it('执行中的任务: abortSession 被调, 收口结果改写为 cancelled', async () => {
    const fr = fakeRunner();
    const aborted: string[] = [];
    const bindings = memoryBindings();
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      abortSession: async (sessionId) => {
        aborted.push(sessionId);
        // 模拟 abort 后 runner 以 error 收口(SDK 中断常见形态)
        fr.finish({ status: 'error', errorMessage: 'interrupted', finalText: '部分产出' });
      },
      log: noopLog,
    });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'r1', externalKey: 'slack:C1:a' }), c.send);
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId as string;

    d.cancel('conn-1', 'r1');
    await tick();
    expect(aborted).toEqual([sessionId]);
    const end = c.last('turn.end')!.payload;
    // 对上游统一报 cancelled(abort 导致的 error 不是真错误), errorMessage 必须为 null
    expect(end).toMatchObject({
      requestId: 'r1',
      status: 'cancelled',
      errorMessage: null,
      finalText: '部分产出',
    });
  });

  it('不同 provider 的相同 requestId 各自取消，不会中断另一条任务', async () => {
    const fr = fakeRunner();
    const aborted: string[] = [];
    const { d } = makeDispatcher({
      runner: fr.runner,
      abortSession: async (sessionId) => void aborted.push(sessionId),
    });
    const slack = collector();
    const telegram = collector();
    const requestId = 'provider-shared-request-id';

    d.handleDispatch(
      'account:slack',
      dispatch({ requestId, externalKey: 'slack:C1:root' }),
      slack.send,
    );
    d.handleDispatch(
      'account:telegram',
      dispatch({ requestId, externalKey: 'telegram:dm:bot:user:g0' }),
      telegram.send,
    );
    await tick();

    const slackSessionId = slack.last('task.ack')?.payload.sessionId;
    const telegramSessionId = telegram.last('task.ack')?.payload.sessionId;
    expect(slackSessionId).toEqual(expect.any(String));
    expect(telegramSessionId).toEqual(expect.any(String));
    expect(slackSessionId).not.toBe(telegramSessionId);

    d.cancel('account:slack', requestId);
    await tick();
    expect(aborted).toEqual([slackSessionId]);

    fr.finish({ finalText: 'slack stopped' });
    fr.finish({ finalText: 'telegram done' });
    await tick();
    expect(slack.last('turn.end')?.payload).toMatchObject({
      requestId,
      status: 'cancelled',
    });
    expect(telegram.last('turn.end')?.payload).toMatchObject({
      requestId,
      status: 'ok',
    });
  });

  it('未知 / 已收口的 requestId: 静默忽略', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'r1', externalKey: 'slack:C1:a' }), c.send);
    await tick();
    fr.finish();
    await tick();
    expect(() => d.cancel('conn-1', 'r1')).not.toThrow(); // 已收口
    expect(() => d.cancel('conn-1', 'nope')).not.toThrow(); // 未知
    expect(c.ofType('turn.end')).toHaveLength(1); // 没有额外帧
  });
});

describe('options 透传(model/effort/agentKind/permissionMode)', () => {
  it('dispatch options 原样进 HookRunRequest; 缺省为 null', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.handleDispatch(
      'conn-1',
      dispatch({
        requestId: 'r1',
        externalKey: 'slack:C1:a',
        options: {
          model: 'claude-opus-4-8',
          effort: 'high',
          agentKind: 'claude-code',
          permissionMode: 'ask',
        },
      }),
      c.send,
    );
    await tick();
    expect(fr.calls[0]).toMatchObject({
      model: 'claude-opus-4-8',
      effort: 'high',
      agentKind: 'claude-code',
      permissionMode: 'ask',
    });
    d.handleDispatch('conn-1', dispatch({ requestId: 'r2', externalKey: 'slack:C1:b' }), c.send);
    await tick();
    expect(fr.calls[1]).toMatchObject({
      model: null,
      effort: null,
      agentKind: null,
      permissionMode: null,
    });
    fr.finish();
    fr.finish();
  });
});

describe('session.archive(/new 换代归档旧代会话)', () => {
  it('creates and binds a blank new task before archiving the previous generation', async () => {
    const previousId = 'old-session';
    const previousKey = 'telegram:dm:bot:user:g1';
    const nextKey = 'telegram:dm:bot:user:g2';
    const bindings = memoryBindings();
    bindings.set('conn-1', previousKey, previousId);
    const calls: HookRunRequest[] = [];
    const runner: HookSessionRunner = {
      isBusy: () => false,
      inspect: async (id) => (id === previousId ? { workingDir: WS_DIR, usable: true } : null),
      run: async (req) => {
        calls.push(req);
        return { status: 'ok', finalText: '', errorMessage: null, durationMs: 1 };
      },
    };
    const archived: string[] = [];
    const { d } = makeDispatcher({
      bindings,
      runner,
      archiveSessionRow: async (id) => void archived.push(id),
    });

    const result = await d.createSession('conn-1', {
      previousExternalKey: previousKey,
      externalKey: nextKey,
      workspace: 'xdmaker',
      options: { agentKind: 'pi', model: 'grok-4.6', permissionMode: 'bypassPermissions' },
      source: { im: 'telegram', userText: '' },
    });

    expect(result.sessionId).not.toBe(previousId);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({
      sessionId: result.sessionId,
      isNew: true,
      createOnly: true,
      agentKind: 'pi',
      model: 'grok-4.6',
      permissionMode: 'bypassPermissions',
    });
    expect(bindings.get('conn-1', nextKey)).toBe(result.sessionId);
    expect(bindings.get('conn-1', previousKey)).toBeNull();
    expect(archived).toEqual([previousId]);
  });

  it('安全接管旧 Slack 命名空间映射；跨白名单映射只清理不归档', async () => {
    const safeSession = 'legacy-safe';
    const unsafeSession = 'legacy-unsafe';
    const safeKey = 'slack:dm:T1:U1:g1';
    const unsafeKey = 'slack:dm:T1:U1:g2';
    const fr = fakeRunner({
      sessions: {
        [safeSession]: { workingDir: WS_DIR, usable: true },
        [unsafeSession]: { workingDir: path.resolve('/repos/other'), usable: true },
      },
    });
    const bindings = memoryBindings();
    bindings.set('slack', safeKey, safeSession);
    bindings.set('slack', unsafeKey, unsafeSession);
    const archived: string[] = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      archiveSessionRow: async (sessionId) => void archived.push(sessionId),
      log: noopLog,
    });

    d.handleSessionArchive('slack:account-fingerprint:slack', safeKey);
    d.handleSessionArchive('slack:account-fingerprint:slack', unsafeKey);
    await tick();

    expect(archived).toEqual([safeSession]);
    expect(bindings.get('slack', safeKey)).toBeNull();
    expect(bindings.get('slack', unsafeKey)).toBeNull();
  });

  it('有绑定: 归档 session 行并清绑定', async () => {
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const bindings = memoryBindings();
    const archived: string[] = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      archiveSessionRow: async (sessionId) => void archived.push(sessionId),
      log: noopLog,
    });
    const c = collector();
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r1', externalKey: 'slack:dm:U1:g1' }),
      c.send,
    );
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId as string;
    sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    fr.finish();
    await tick();

    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    expect(archived).toEqual([sessionId]);
    expect(bindings.get('conn-1', 'slack:dm:U1:g1')).toBeNull();
  });

  it('turn 还在跑但已落库时被移出映射: /new 也不归档(不走 awaitingPersist 捷径)', async () => {
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const bindings = memoryBindings();
    const archived: string[] = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      archiveSessionRow: async (sessionId) => void archived.push(sessionId),
      log: noopLog,
    });
    const c = collector();
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r1', externalKey: 'slack:dm:U1:g1' }),
      c.send,
    );
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId as string;
    // 关键: turn 没收口, 所以 awaitingPersist 里还留着它 —— 但它已经落库, 且
    // 已被移出映射。捷径必须只在"真查不到"时才用。
    sessions[sessionId] = { workingDir: path.resolve('/repos/elsewhere'), usable: true };

    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    expect(archived).toEqual([]);
    expect(bindings.get('conn-1', 'slack:dm:U1:g1')).toBeNull();
    fr.finish();
  });

  it('会话已被移出映射: /new 只清绑定, 不归档那个本地会话', async () => {
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const bindings = memoryBindings();
    const archived: string[] = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      archiveSessionRow: async (sessionId) => void archived.push(sessionId),
      log: noopLog,
    });
    const c = collector();
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r1', externalKey: 'slack:dm:U1:g1' }),
      c.send,
    );
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId as string;
    fr.finish();
    await tick();
    // 用户把它移到映射外 —— 远端已经无权驱动它, 也就无权归档它 / 触发它的
    // worktree 清理
    sessions[sessionId] = { workingDir: path.resolve('/repos/elsewhere'), usable: true };

    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    expect(archived).toEqual([]);
    // 绑定还是要清: 下条消息本就该开新会话
    expect(bindings.get('conn-1', 'slack:dm:U1:g1')).toBeNull();
  });

  it('无绑定: 幂等 no-op; 归档失败(行不存在)只吞不抛', async () => {
    const fr = fakeRunner();
    const bindings = memoryBindings();
    bindings.set('conn-1', 'slack:dm:U1:g2', 'sess-gone');
    const archiveCalls: string[] = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      archiveSessionRow: async (sessionId) => {
        archiveCalls.push(sessionId);
        throw new Error('[NOT_FOUND] Session 不存在');
      },
      log: noopLog,
    });
    // 无绑定 key: 不触发归档
    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    expect(archiveCalls).toEqual([]);
    // 有绑定但会话查不到(行已不存在): 无从确认它还在映射内, 就不对它动手 ——
    // 反正 archiveSessionRow 也只会 NOT_FOUND。绑定照清, 幂等目的达到。
    d.handleSessionArchive('conn-1', 'slack:dm:U1:g2');
    await tick();
    expect(archiveCalls).toEqual([]);
    expect(bindings.get('conn-1', 'slack:dm:U1:g2')).toBeNull();
  });

  it('与同 key dispatch 串行: 归档能看到在途派发刚落下的绑定', async () => {
    const fr = fakeRunner();
    const bindings = memoryBindings();
    const archived: string[] = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      archiveSessionRow: async (sessionId) => void archived.push(sessionId),
      log: noopLog,
    });
    const c = collector();
    // 同 tick 连发: dispatch(会新建会话落绑定)后紧跟 archive —— serializeByKey
    // 保证 archive 排在定位之后, 不会因绑定尚未落下而漏归档
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r1', externalKey: 'slack:dm:U1:g1' }),
      c.send,
    );
    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId as string;
    expect(archived).toEqual([sessionId]);
    expect(bindings.get('conn-1', 'slack:dm:U1:g1')).toBeNull();
    fr.finish();
  });
});

describe('turn.progress 进度快照', () => {
  it('execute 给 runner 注入 onProgress, 调用即发 turn.progress 帧(带本任务 requestId)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const onProgress = fr.calls[0].onProgress;
    expect(onProgress).toBeTypeOf('function');

    onProgress!('⚙️ 第 1 步 · 3s\n> ▸ Bash pnpm test');
    const frames = c.ofType('turn.progress');
    expect(frames).toHaveLength(1);
    expect(frames[0].payload).toEqual({
      requestId: 'req-1',
      text: '⚙️ 第 1 步 · 3s\n> ▸ Bash pnpm test',
    });

    fr.finish();
    await tick();
  });

  it('连接离线时进度帧直接丢弃(不缓存不补发, 与 turn.end 的离线缓存相反)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    c.setOnline(false);
    fr.calls[0].onProgress!('进行中…');
    expect(c.ofType('turn.progress')).toHaveLength(0);

    // 收口后重连: 只补发 turn.end, 不出现任何积压的 progress
    fr.finish();
    await tick();
    c.setOnline(true);
    d.onConnected('conn-1', c.send);
    expect(c.ofType('turn.progress')).toHaveLength(0);
    expect(c.ofType('turn.end')).toHaveLength(1);
  });
});

describe('interaction.decision 路由', () => {
  it('归属校验通过 -> 调 resolveInteraction; 未知/他连接的 requestId 忽略', async () => {
    const fr = fakeRunner();
    const bindings = memoryBindings();
    const resolved: Array<{ interactionId: string; buttonId: string }> = [];
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings,
      runner: fr.runner,
      resolveInteraction: (interactionId, buttonId) => {
        resolved.push({ interactionId, buttonId });
        return true;
      },
      log: noopLog,
    });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();

    // 执行中的任务: 决策放行
    d.handleInteractionDecision('conn-1', {
      requestId: 'req-1',
      interactionId: 'int-1',
      buttonId: 'ask:0',
    });
    expect(resolved).toEqual([{ interactionId: 'int-1', buttonId: 'ask:0' }]);

    // 其它连接冒充 / 未知任务: 忽略
    d.handleInteractionDecision('conn-evil', {
      requestId: 'req-1',
      interactionId: 'int-1',
      buttonId: 'ask:0',
    });
    d.handleInteractionDecision('conn-1', {
      requestId: 'req-nope',
      interactionId: 'int-2',
      buttonId: 'ask:0',
    });
    expect(resolved).toHaveLength(1);

    // 收口后: runningByRequest 已清, 迟到决策忽略
    fr.finish();
    await tick();
    d.handleInteractionDecision('conn-1', {
      requestId: 'req-1',
      interactionId: 'int-1',
      buttonId: 'ask:0',
    });
    expect(resolved).toHaveLength(1);
  });

  it('execute 注入 onInteraction/onInteractionCancel, 调用即发对应帧', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const req = fr.calls[0];
    req.onInteraction!({
      interactionId: 'int-1',
      kind: 'ask_user_question',
      title: '❓ 问题',
      body: '',
      buttons: [{ id: 'ask:0', label: 'A', style: 'default' }],
    });
    req.onInteractionCancel!('int-1', '等待超时');

    const reqFrame = c.last('interaction.request');
    expect(reqFrame?.payload).toMatchObject({ requestId: 'req-1', interactionId: 'int-1' });
    const cancelFrame = c.last('interaction.cancel');
    expect(cancelFrame?.payload).toEqual({
      requestId: 'req-1',
      interactionId: 'int-1',
      reason: '等待超时',
    });
    fr.finish();
  });
});

describe('内置「对话」伪目录(chat 保留别名)', () => {
  it('chat 新建: 分配对话目录、不做 worktree、workspaceKind=dialogue、ack accepted', async () => {
    const dd = dialogueDep();
    const prepareWorktree = vi.fn();
    const { d, fr } = makeDispatcher({ dialogue: dd.dep, prepareWorktree });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ workspace: 'chat' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    expect(fr.calls).toHaveLength(1);
    const req = fr.calls[0];
    expect(req.isNew).toBe(true);
    expect(req.workspaceKind).toBe('dialogue');
    expect(dd.allocated).toEqual([req.workingDir]);
    expect(isPathWithin(DIALOGUE_ROOT, req.workingDir)).toBe(true);
    expect(prepareWorktree).not.toHaveBeenCalled();
    fr.finish();
  });

  it('chat 同 externalKey 复用同 session(重校验容忍对话根内路径)', async () => {
    const dd = dialogueDep();
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const { d } = makeDispatcher({ dialogue: dd.dep, runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'r1', workspace: 'chat' }), c.send);
    await tick();
    const first = fr.calls[0];
    fr.finish();
    await tick();
    // 会话已落库(inspect 可查), workingDir 在对话根内
    sessions[first.sessionId] = { workingDir: first.workingDir, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'r2', workspace: 'chat' }), c.send);
    await tick();
    expect(fr.calls).toHaveLength(2);
    expect(fr.calls[1].sessionId).toBe(first.sessionId);
    expect(fr.calls[1].isNew).toBe(false);
    fr.finish();
  });

  it('接管对话根内的会话: 白名单外但在 dialogues 根内 -> 放行', async () => {
    const dd = dialogueDep();
    const fr = fakeRunner({
      sessions: {
        'sess-dlg': {
          workingDir: path.join(DIALOGUE_ROOT, '2026-07-01', 'sess-dlg'),
          usable: true,
        },
      },
    });
    const { d } = makeDispatcher({ dialogue: dd.dep, runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ workspace: null, sessionId: 'sess-dlg' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload.result).toBe('accepted');
    fr.finish();
  });

  it('dispatcher 创建后切换 owner 时按新的对话根校验接管会话', async () => {
    const signedOutRoot = path.resolve('/userdata/cindy-no-session/123/dialogues');
    const cloudRoot = path.resolve('/userdata/owners/cloud-a/dialogues');
    let activeRoot = signedOutRoot;
    const fr = fakeRunner({
      sessions: {
        'sess-cloud': {
          workingDir: path.join(cloudRoot, '2026-07-22', 'sess-cloud'),
          usable: true,
        },
      },
    });
    const { d } = makeDispatcher({
      dialogue: {
        rootDir: () => activeRoot,
        allocateDir: async (sessionId) => path.join(activeRoot, '2026-07-22', sessionId),
      },
      runner: fr.runner,
    });
    activeRoot = cloudRoot;

    const c = collector();
    d.handleDispatch('conn-1', dispatch({ workspace: null, sessionId: 'sess-cloud' }), c.send);
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'accepted',
      sessionId: 'sess-cloud',
    });
    fr.finish();
  });

  it('未注入 dialogue dep: chat 别名按 unknown_workspace 拒绝(旧行为默认)', async () => {
    const { d } = makeDispatcher();
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ workspace: 'chat' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({
      result: 'rejected',
      reason: 'unknown_workspace',
    });
  });
});

describe('turn.reopen: 失败任务在桌面端被续跑后接回原消息', () => {
  /**
   * 可控续跑观察器: 记录 watch 请求, 由测试驱动 claim / progress / end。
   * sessions 是可变的 —— 测试可在首轮之后把会话登记进去, 让后续 dispatch 走
   * 「binding 复用同一个 session」而不是查不到重建。
   */
  function continuationRunner() {
    const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
    const fr = fakeRunner({ sessions });
    const watches: HookContinuationWatchRequest[] = [];
    const cancels: number[] = [];
    const runner: HookSessionRunner = {
      ...fr.runner,
      watchContinuation: (req) => {
        watches.push(req);
        const index = watches.length - 1;
        // 真实 runner 现在**立即认领**: 归属已由 clientId 在 dispatch 前确认, 不再等
        // 首个事件来猜这一轮是不是目标轮(见 uiContinuationSignal)。fixture 照此模拟,
        // 否则用例会测一个生产上不存在的"已挂未认领"中间态。
        req.onClaim();
        return () => cancels.push(index);
      },
    };
    return {
      ...fr,
      runner,
      sessions,
      watches,
      cancels,
      latest: () => watches[watches.length - 1],
    };
  }

  /**
   * 信号源: 模拟 coordinator 侧那四条通道。
   *
   * 归属键是 clientId —— 续跑意图(fire)与"那条消息即将 dispatch"(dispatchTurn)必须带
   * 同一个 clientId 才算同一轮, 这正是本 PR 用来替掉"首个事件 + isBusy 快照"的东西。
   */
  function signalSource() {
    const retryListeners = new Set<(sessionId: string, clientId: string) => void>();
    const dispatchListeners = new Set<(sessionId: string, clientId: string) => void>();
    const undispatchListeners = new Set<(sessionId: string, clientId: string) => void>();
    const interveners = new Set<(sessionId: string) => void>();
    return {
      subscribe: ((listener) => {
        retryListeners.add(listener);
        return () => retryListeners.delete(listener);
      }) as NonNullable<HookDispatcherDeps['subscribeUiContinuation']>,
      subscribeIntervention: ((listener) => {
        interveners.add(listener);
        return () => interveners.delete(listener);
      }) as NonNullable<HookDispatcherDeps['subscribeUiSessionIntervention']>,
      subscribeDispatching: ((listener) => {
        dispatchListeners.add(listener);
        return () => dispatchListeners.delete(listener);
      }) as NonNullable<HookDispatcherDeps['subscribeUiTurnDispatching']>,
      subscribeUndispatched: ((listener) => {
        undispatchListeners.add(listener);
        return () => undispatchListeners.delete(listener);
      }) as NonNullable<HookDispatcherDeps['subscribeUiTurnUndispatched']>,
      /** 模拟"桌面端在这个任务里做了与续跑无关的事"。 */
      intervene: (sessionId: string) => {
        for (const l of [...interveners]) l(sessionId);
      },
      /** 用户点了重试 —— 只是意图, 还没确定是哪一轮。 */
      fire: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...retryListeners]) l(sessionId, clientId);
      },
      /** 那条消息即将 vendor dispatch —— 归属在这一刻成立。 */
      dispatchTurn: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...dispatchListeners]) l(sessionId, clientId);
      },
      /** 那条消息落库了却没能 dispatch。 */
      undispatchTurn: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...undispatchListeners]) l(sessionId, clientId);
      },
      /**
       * 走完整一轮续跑: 意图 + 归属确认。绝大多数用例只关心"续跑接上了没有",
       * 用它即可; 只有专门验证两阶段语义的用例才分开调 fire / dispatchTurn。
       */
      retry: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...retryListeners]) l(sessionId, clientId);
        for (const l of [...dispatchListeners]) l(sessionId, clientId);
      },
      /** 当前订阅数 —— 用于直接断言 dispose 真的退订了。 */
      listenerCount: () => retryListeners.size,
    };
  }

  /** 绝大多数用例只关心"同一轮", 用同一个 clientId 即可。 */
  const DEFAULT_RETRY_CLIENT_ID = 'retry-client-id';

  const REOPEN_FEATURES = [HOOK_FEATURE_TURN_REOPEN];

  /** 跑一个 hook 任务并让它以失败收口, 返回环境与那一轮的 sessionId。 */
  async function failOneTask(opts?: { features?: readonly string[] }) {
    const cr = continuationRunner();
    const sig = signalSource();
    const c = collector();
    const { d } = makeDispatcher({
      runner: cr.runner,
      subscribeUiContinuation: sig.subscribe,
      subscribeUiSessionIntervention: sig.subscribeIntervention,
      subscribeUiTurnDispatching: sig.subscribeDispatching,
      subscribeUiTurnUndispatched: sig.subscribeUndispatched,
    });
    d.onConnected('conn-1', c.send, opts?.features ?? REOPEN_FEATURES);
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId!;
    cr.finish({ status: 'error', finalText: '', errorMessage: 'boom' });
    await tick();
    expect(c.last('turn.end')!.payload.status).toBe('error');
    return { cr, sig, c, d, sessionId };
  }

  it('续跑信号 -> turn.reopen(新 requestId + reopenOf) -> 进度与结果都走新 id', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();

    // 意图到达时**还不**挂观察、不发帧: 归属要等那条消息真的要 dispatch 才成立。
    sig.fire(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);

    // 归属确认(clientId 对得上)-> 挂观察 + 立即认领 + 发 reopen。
    sig.dispatchTurn(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(cr.latest().sessionId).toBe(sessionId);
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    const reopen = c.last('turn.reopen')!.payload;
    expect(reopen.reopenOf).toBe('req-1');
    expect(reopen.requestId).not.toBe('req-1');
    expect(reopen.externalKey).toBe('team-slack:C1:1.1');
    expect(reopen.sessionId).toBe(sessionId);
    expect(reopen.reason).toBe('user-continued');

    cr.latest().onProgress('干到一半了');
    expect(c.last('turn.progress')!.payload).toEqual({
      requestId: reopen.requestId,
      text: '干到一半了',
    });

    cr.latest().onEnd({
      status: 'ok',
      finalText: '这次成了',
      errorMessage: null,
      durationMs: 12,
    });
    const end = c.ofType('turn.end').at(-1)!.payload;
    expect(end.requestId).toBe(reopen.requestId);
    expect(end.status).toBe('ok');
    expect(end.finalText).toBe('这次成了');
    // 原 requestId 的那条 turn.end 仍然只有一条(server 侧幂等语义不变)。
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === 'req-1')).toHaveLength(1);
  });

  it('server 没宣告 turn-reopen 能力时完全不启用(不记账, 信号空转)', async () => {
    const { cr, sig, c, sessionId } = await failOneTask({ features: [] });
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('只有 error 收口才记账: ok 与 cancelled 都不接回', async () => {
    for (const outcome of [
      { status: 'ok' as const, finalText: 'done', errorMessage: null },
      { status: 'error' as const, finalText: '', errorMessage: 'x' }, // cancelled 走 cancel() 改写
    ]) {
      const cr = continuationRunner();
      const sig = signalSource();
      const c = collector();
      const { d } = makeDispatcher({ runner: cr.runner, subscribeUiContinuation: sig.subscribe });
      d.onConnected('conn-1', c.send, REOPEN_FEATURES);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      const sessionId = c.last('task.ack')!.payload.sessionId!;
      if (outcome.status === 'error') {
        // 用户按了停止 -> 上游看到的是 cancelled, 不该被当成"失败等续跑"。
        d.cancel('conn-1', 'req-1');
      }
      cr.finish({ ...outcome, durationMs: 1 });
      await tick();
      sig.retry(sessionId);
      await tick();
      expect(c.ofType('turn.reopen')).toHaveLength(0);
      expect(cr.watches).toHaveLength(0);
    }
  });

  it('同 session 又来了新的 hook 任务 -> 撤销在观察的续跑并作废记账', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    // 让后续 dispatch 沿 binding 落回同一个任务(否则 inspect 查不到会重建)。
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    // 新任务接管这条消息线: 旧观察器必须被撤销, 否则新 turn 的事件会被当成
    // 续跑的继续, 把上一条渠道消息改写成不相干的内容。
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(cr.cancels).toEqual([0]);

    // 记账也作废: 再来一次续跑信号不会重开旧消息。
    cr.finish({ status: 'error', finalText: '', errorMessage: 'again' });
    await tick();
    sig.retry(sessionId);
    await tick();
    // 新一轮(req-2)自己失败后重新记账, 于是这次接回的是 req-2 那条消息。
    expect(cr.watches).toHaveLength(2);
    expect(c.ofType('turn.reopen').at(-1)!.payload.reopenOf).toBe('req-2');
  });

  it('接管导致的撤销不留新记账(否则续跑会把用户带回一条过期消息)', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    sig.retry(sessionId);
    await tick();

    // 新任务接管 -> 撤销续跑。撤销的收口是 error, 但这条消息线已经归新任务了。
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(cr.cancels).toEqual([0]);

    // 新任务成功收口 -> 全程没有任何"等着被续跑"的东西。
    cr.finish({ status: 'ok', finalText: '这次好了', errorMessage: null });
    await tick();
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('目标那条消息始终没能 dispatch -> 不发任何帧, 记账还回去让下次重试还能接上', async () => {
    // 取消 / 派发失败(凭证切换被放弃、队列被清等)。渠道那条消息**没被改写过**, 所以
    // 记账仍然有效 —— 不还回去, 回流就永久丢了, 而这正是本能力要修的症状。
    // 这里也是"慢启动"的收口方式: 意图可以等任意长时间(远端 SSH 重连、凭证切换都在
    // dispatch 之前), 不再有任何固定窗口会把它提前判死。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);

    sig.undispatchTurn(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(0);
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId !== 'req-1')).toHaveLength(0);

    // 记账已还回去: 用户再点一次重试, 照样能接上。
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('新任务接管导致的撤销不还记账(那条消息线已交给别人)', async () => {
    // 与"目标轮没能 dispatch"那条的区别: 那条该还记账(用户马上会再点重试), 这条不该
    // (消息线已经交给新任务, 还了会让之后的续跑信号把用户带回一条过期消息)。
    // 撤销后 runner 按契约收口 —— 已认领的走 onEnd, 而它不得据此重新登记。
    const { cr, sig, c, d, sessionId } = await failOneTask();
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(cr.cancels).toEqual([0]);
    cr.watches[0]!.onEnd({
      status: 'error',
      finalText: '',
      errorMessage: 'hook continuation cancelled',
      durationMs: 1,
    });
    await tick();

    // 新任务成功收口后再来一次续跑信号: 不该有任何"等着被续跑"的记账复活。
    cr.finish({ status: 'ok', finalText: '这次好了', errorMessage: null });
    await tick();
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
  });

  it('续跑又失败 -> 允许再续一次, reopenOf 指向上一轮的新 id(成链)', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    const firstReopen = c.last('turn.reopen')!.payload.requestId;
    cr.latest().onEnd({
      status: 'error',
      finalText: '',
      errorMessage: '又崩了',
      durationMs: 3,
    });
    await tick();

    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(2);
    const secondReopen = c.ofType('turn.reopen').at(-1)!.payload;
    expect(secondReopen.reopenOf).toBe(firstReopen);
    expect(secondReopen.requestId).not.toBe(firstReopen);
  });

  it('认领后连接断开 -> 续跑轮的 turn.end 不缓存不补发, 也不再登记可续跑', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    const reopened = c.last('turn.reopen')!.payload.requestId;
    const endsBefore = c.ofType('turn.end').length;

    // 映射已装上、渠道消息已改成进行中, 此时断连: server 侧会做孤儿收口并解绑
    // 这一轮的 requestId, 所以迟到的 turn.end 只会被当未知 id 丢弃。
    d.onDisconnected('conn-1');
    cr.latest().onEnd({ status: 'error', finalText: '', errorMessage: '又崩了', durationMs: 3 });
    await tick();
    expect(c.ofType('turn.end')).toHaveLength(endsBefore);

    // 重连不得把它补发出来(普通任务才走 sendOrBuffer 的断线补发)。
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    await tick();
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === reopened)).toHaveLength(0);

    // 也不得再登记可续跑: 那条记账的 reopenOf 已被 server 解绑, 再发只会被忽略。
    const reopensBefore = c.ofType('turn.reopen').length;
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(reopensBefore);
  });

  it('续跑轮可被 /stop 精确取消(新 requestId 已登记为在执行的任务)', async () => {
    const aborted: string[] = [];
    const cr = continuationRunner();
    const sig = signalSource();
    const c = collector();
    const { d } = makeDispatcher({
      runner: cr.runner,
      subscribeUiContinuation: sig.subscribe,
      subscribeUiTurnDispatching: sig.subscribeDispatching,
      subscribeUiTurnUndispatched: sig.subscribeUndispatched,
      abortSession: async (id) => void aborted.push(id),
    });
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId!;
    cr.finish({ status: 'error', finalText: '', errorMessage: 'boom' });
    await tick();

    sig.retry(sessionId);
    await tick();
    const requestId = c.last('turn.reopen')!.payload.requestId;

    d.cancel('conn-1', requestId);
    expect(aborted).toEqual([sessionId]);
    cr.latest().onEnd({
      status: 'error',
      finalText: '',
      errorMessage: 'aborted',
      durationMs: 2,
    });
    const end = c.ofType('turn.end').at(-1)!.payload;
    expect(end.requestId).toBe(requestId);
    expect(end.status).toBe('cancelled');
    expect(end.errorMessage).toBeNull();
  });

  it('目录已被移出工作目录映射 -> 不接回(与执行前的映射收口同一道判定)', async () => {
    const cr = continuationRunner();
    const sig = signalSource();
    const c = collector();
    let config: HookConnectionConfig | null = CONFIG;
    const d = createHookDispatcher({
      getConnection: () => config,
      bindings: memoryBindings(),
      runner: cr.runner,
      subscribeUiContinuation: sig.subscribe,
      log: noopLog,
    });
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId!;
    cr.finish({ status: 'error', finalText: '', errorMessage: 'boom' });
    await tick();

    config = { ...CONFIG, workspaces: {} };
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('别的 turn 先跑起来也不会被误认(clientId 对不上就不认领)', async () => {
    // 这条锁的是本 PR 最核心的保证。观察器是会话级的、分不清事件属于哪条用户消息,
    // 所以归属**不能**靠"首个事件"或 isBusy 快照去猜 —— 绕过 coordinator 的路径
    // (silent-stop 自动续跑)照样能直接 session.send, 任何快照都拦不住它。
    // 现在归属键是 clientId: 对不上就连观察器都不挂, 于是结构上不可能被误认。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();

    // 会话里先跑起来的是**另一条**消息(clientId 不同)。
    sig.dispatchTurn(sessionId, 'some-unrelated-client-id');
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);

    // 而且它同时作废了意图与记账: 与 enqueue 侧同一条规则 —— 这个任务被无关内容推进过,
    // 就不再把任何结果接回那条旧消息。哪怕目标那条随后真的 dispatch 也不接。
    // 取舍是明确的: 这里判错的代价是"渠道消息停在失败上"(本能力之前的状态), 反过来
    // 放行则是"把无关输出写进用户那条消息", 后者是真的错。
    sig.dispatchTurn(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('会话正忙也不再是拒绝理由(归属由 clientId 保证, 不靠忙闲快照)', async () => {
    // 旧实现用 isBusy 拒绝, 那既拦不住绕过 coordinator 的 turn, 又会把"排队后才跑"
    // 的合法续跑误杀。远端慢启动尤其常见: 点重试时会话可能仍在收尾上一轮。
    const { cr, sig, c, sessionId } = await failOneTask();
    cr.busy.add(sessionId);
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('断连后能力快照即失效 -> 不再为这条连接白挂观察器', async () => {
    // serverFeatures 只在握手时权威。断连后不清, supportsReopen 会拿上一次的快照
    // 继续放行: 观察器照挂、记账照消耗, 而 sendFns 早已删掉 —— 帧根本发不出去,
    // 白挂一个要空转 2 分钟才退场的监听, 且这条消息线的续跑机会被无谓吃掉。
    const { cr, sig, d, sessionId } = await failOneTask();
    d.onDisconnected('conn-1');
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
  });

  it('已认领的续跑轮在其连接断开时被撤掉 -> 重连后不再用 stale id 发帧', async () => {
    // 断连是续跑回流的终局: server 此刻收口那条消息并解绑这一轮的 requestId。
    // 观察器若活到重连后, progress / turn.end 会带着已解绑的 id 发到新 socket
    // (dispatchId 在重连间稳定, 所以真发得出去), 更糟的是 error 收口还会把这个
    // stale id 登记成下一轮的 reopenOf。
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    const reopened = c.last('turn.reopen')!.payload.requestId;
    expect(cr.cancels).toHaveLength(0);

    d.onDisconnected('conn-1');
    // 撤销即收口 -> 观察器被取消(cancels 记录了它)。
    expect(cr.cancels).toHaveLength(1);

    // 重连后即使那一轮还想发东西, 也不该再有帧带着 stale id 出去。
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    cr.latest().onProgress('迟到的进度');
    cr.latest().onEnd({ status: 'error', finalText: '', errorMessage: '又崩了', durationMs: 3 });
    await tick();
    expect(c.ofType('turn.progress').filter((m) => m.payload.requestId === reopened)).toHaveLength(
      0,
    );
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === reopened)).toHaveLength(0);

    // 也不该把这个已被 server 解绑的 id 记成下一轮的 reopenOf。
    const reopensBefore = c.ofType('turn.reopen').length;
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(reopensBefore);
  });

  it('中间跑过无关的桌面 turn -> 记账作废, 之后的重试不再改写渠道原消息', async () => {
    // 记账只按 sessionId 记, 而普通桌面 turn 不经本模块。没有这条作废, 用户在跑过
    // 别的 turn 之后点重试, 观察器会把那个无关 turn 的输出写进渠道那条旧消息。
    // isBusy 守卫挡不住它: 点重试时会话并不忙。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.intervene(sessionId);
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('续跑本身的原文重发不会自我作废(信号先于发送事务)', async () => {
    // coordinator 是在 drain **之前**同步发重试信号的, 所以真正的续跑先认领(记账
    // 已消耗), 随后那条原文消息落到"无关介入"通道时只是 no-op。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    // 模拟零产出重试重发的原文走到发送事务。
    sig.intervene(sessionId);
    cr.latest().onProgress('干活中');
    await tick();
    expect(c.ofType('turn.progress')).toHaveLength(1);
  });

  it('还在等 dispatch 时来了无关消息 -> 意图作废, 之后那条 dispatch 也不再接上', async () => {
    // "重试哪一轮"与"渠道消息对应哪一轮"是两件事: 用户跑过无关 turn 之后点重试,
    // 重试的是那个无关 turn, 不该把它的输出写进渠道那条旧消息。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();

    sig.intervene(sessionId);
    await tick();
    // 意图已作废: 即使那条消息随后真的 dispatch 了, 也不该挂观察、不该发帧。
    sig.dispatchTurn(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('意图死在落库之前 -> 记账留着, 用户再点一次仍然接得上', async () => {
    // 被意识钩挡掉 / 落库失败 / 排队被丢的那条消息, 既走不到 dispatching 也不会发
    // undispatched(它压根没跨过持久化边界)。记账若在记意图时就被转移走, 这类静默失败
    // 会把它吃掉, 之后谁也接不回来 —— 所以记账要留到 claim 帧真的发出才作废。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId, 'client-blocked');
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);

    // 用户再点一次(是条新消息, 于是新 clientId)。
    sig.retry(sessionId, 'client-second');
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('失败登记之前就进队的无关消息 -> 它 dispatch 时作废记账', async () => {
    // 那条消息在 hook turn 还没收口时就 enqueue 了, 介入信号在"记账还不存在"时发过一次
    // 就不再发第二次。只靠 enqueue 侧作废会漏掉它, 于是它跑完之后用户点重试, 会把这个
    // 无关 turn 的输出写进渠道那条旧消息。dispatch 侧同样观测"会话被推进"即可关掉。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.dispatchTurn(sessionId, 'unrelated-client');
    await tick();

    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('已认领的那一轮被别的 dispatch 顶掉 -> 就地收口, 不挂到硬超时', async () => {
    // coordinator 的派发边界(activeTurn 非空或 isTurnRunning)不放行任何并发 dispatch,
    // 插话走 steer 也不发这条信号 —— 所以"另一条用户轮居然 dispatch 了"等价于"我们这一轮
    // 已经不是活跃轮"。正常收口的话观察器早在终态事件上 settle 并出表了, 还在表里就说明它
    // 是被 Stop 之类抢在 vendor dispatch 与收口检查之间顶掉的, 而 coordinator 那条路径不发
    // undispatched。不就地收口, 渠道消息会停在"进行中"直到 1 小时硬超时。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    const reopened = c.ofType('turn.reopen')[0]?.payload.requestId;
    expect(reopened).toBeTruthy();

    sig.dispatchTurn(sessionId, 'unrelated-client');
    await tick();
    expect(cr.cancels).toHaveLength(1);

    // 撤销让 runner 以"已取消"收口, 那条 turn.end 必须真的发出去(连接还在)。
    cr.latest().onEnd({
      status: 'error',
      finalText: '',
      errorMessage: '被顶掉了',
      durationMs: 5,
    });
    await tick();
    const ends = c.ofType('turn.end').filter((m) => m.payload.requestId === reopened);
    expect(ends).toHaveLength(1);
    expect(ends[0]?.payload.status).toBe('error');

    // 这条消息线已经交给别人了 -> 不再记待续跑, 之后的重试不该再改写它。
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('claim 帧发不出去 -> 撤观察、留记账, 且一帧都不带这个未认领的 requestId 出去', async () => {
    // WS 已进 CLOSING 但 onDisconnected 还没到时, send 返回 false。此时:
    //   - 不能"只是不认领": runner 那边按契约认为认领发生过, 不会再给第二次机会,
    //     观察器留着就要挂到 1 小时硬超时 —— 所以要撤;
    //   - 记账必须留着: 渠道那条消息此刻仍是原来的失败态, 没被改写过;
    //   - 一帧都不能带这个 requestId 出去: server 从没把消息挂到它上面。
    // 用户那一轮**照常跑**: 回流是增强, 不是关键路径(信号 fan-out 吞掉监听方异常,
    // 结构上就不可能让它 abort 掉 pre-vendor dispatch)。
    const { cr, sig, c, sessionId } = await failOneTask();
    c.setOnline(false);
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(0);
    expect(cr.cancels).toContain(0);

    // 记账还在: 连接恢复后再点一次重试就能接上。
    c.setOnline(true);
    sig.retry(sessionId, 'retry-client-2');
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('附件收集期间排在后面的桌面消息 dispatch -> 不算顶替, 成功结果照样如实收口', async () => {
    // 成功那一路要先异步收集出站附件, onEnd 因此晚于"停止观察"。这段时间里若还把这一轮
    // 算作"在观察", 排在后面的桌面消息一 dispatch 就会命中顶替判定 —— 而它其实已经跑完了。
    // runner 在 settle 的同步段就发 onSettling, dispatcher 据此摘账, 于是「表里还有这一轮」
    // 严格等价于「它仍在观察」, 顶替判定的前提才成立。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
    const reopened = c.last('turn.reopen')!.payload.requestId;

    // 观察结束(附件还在收集中), 随后排在后面的那条桌面消息 dispatch。
    cr.watches[0]!.onSettling?.();
    sig.dispatchTurn(sessionId, 'queued-after-client');
    await tick();
    // 关键断言: 它没被当成"被顶掉"而撤销。少了 onSettling 这一步, 这里会记下一次撤销
    // (log 里也会留一条 superseded), 即对一轮**已经跑完**的续跑做无谓的撤销记账。
    expect(cr.cancels).toHaveLength(0);

    // 迟到的成功收口如实发出去 —— 不是 cancelled, 也没被撤掉。
    cr.watches[0]!.onEnd({
      status: 'ok',
      finalText: '续跑的结果',
      errorMessage: null,
      durationMs: 12,
    });
    await tick();
    const ends = c.ofType('turn.end').filter((m) => m.payload.requestId === reopened);
    expect(ends).toHaveLength(1);
    expect(ends[0]!.payload.status).toBe('ok');
    expect(ends[0]!.payload.finalText).toBe('续跑的结果');
  });

  it('turn 跑到一半断连 -> 失败收口仍记待续跑(重连后点重试接得上)', async () => {
    // 失败的 turn.end 走 sendOrBuffer, 重连后补发, 渠道里确实会显示失败。但收口那一刻
    // 连接已断、能力快照已被 onDisconnected 清掉, 若在那时才查能力就不会记待续跑 ——
    // 用户点重试便接不回来。能力要在**接活时**取快照。
    const cr = continuationRunner();
    const sig = signalSource();
    const c = collector();
    const { d } = makeDispatcher({
      runner: cr.runner,
      subscribeUiContinuation: sig.subscribe,
      subscribeUiSessionIntervention: sig.subscribeIntervention,
      subscribeUiTurnDispatching: sig.subscribeDispatching,
      subscribeUiTurnUndispatched: sig.subscribeUndispatched,
    });
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId!;

    // turn 跑到一半 socket 断了, 然后它以失败收口(turn.end 进缓存)。
    d.onDisconnected('conn-1');
    cr.finish({ status: 'error', finalText: '', errorMessage: 'boom' });
    await tick();

    // 重连(dispatchId 稳定, 同一个 connectionId): 缓存的失败被补发。
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    await tick();
    expect(c.last('turn.end')!.payload.status).toBe('error');

    // 现在点重试 —— 记账在, 能接上。
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('迟到的收口只删自己那一轮, 不把后来注册的那一轮从表里抹掉', async () => {
    // 成功收口要先异步收集出站附件, 所以 onEnd 可能落在"本轮已被接管、用户又续了一次、
    // 新一轮已注册"之后。按 sessionId 无条件删就会把**新**那一轮抹掉 —— 它的观察器于是
    // 躲过断连与后续接管的撤销, 拿已被 server 解绑的 requestId 继续发帧。
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);

    // 新 hook 任务接管(第一轮的 onEnd 还压在附件收集里没发出来)。
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-take-over', prompt: '新任务' }), c.send);
    await tick();
    expect(cr.cancels).toContain(0);
    cr.finish({ status: 'error', finalText: '', errorMessage: '又失败了' });
    await tick();

    // 用户又续了一次 -> 第二轮注册。
    sig.retry(sessionId, 'retry-client-2');
    await tick();
    expect(cr.watches).toHaveLength(2);

    // 第一轮那条迟到的成功收口现在才到。
    cr.watches[0]!.onEnd({
      status: 'ok',
      finalText: '早先那轮的结果',
      errorMessage: null,
      durationMs: 9,
    });
    await tick();

    // 第二轮必须还在表里 —— 断连时它得能被撤掉。
    d.onDisconnected('conn-1');
    expect(cr.cancels).toContain(1);
  });

  it('新 hook 任务接管时清掉在等的意图(迟到的重试不能改写已过期的消息)', async () => {
    // 意图记下后还没 dispatch(远端冷启动 / 凭证切换都在 dispatch 之前), 这时同一会话来了
    // 新 hook 任务。它接管了消息线, 那条意图自带的 entry 已经过期 —— 不清掉的话, 新任务失败
    // 登记自己的记账之后, 那条迟到的重试会匹配上陈旧意图, 拿已被 server 解绑的旧 reopenOf
    // 去认领, 还顺带把新记账删掉。
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();

    // 同一 externalKey 的新 hook 任务跑起来, 并同样以失败收口 -> 记账换成它的 requestId。
    // (让 inspect 看见这个 session, 第二条派发才会落到同一个任务上。)
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-take-over', prompt: '新任务' }), c.send);
    await tick();
    cr.finish({ status: 'error', finalText: '', errorMessage: '又失败了' });
    await tick();

    // 那条迟到的重试终于 dispatch —— 不该认领任何东西。
    const reopensBefore = c.ofType('turn.reopen').length;
    sig.dispatchTurn(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(reopensBefore);
    expect(cr.watches).toHaveLength(0);
  });

  it('已认领的续跑轮不因无关消息被撤(它已在往渠道写, 后来的消息只会排队)', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    sig.intervene(sessionId);
    expect(cr.cancels).toHaveLength(0);
    cr.latest().onProgress('续跑进度');
    await tick();
    expect(c.ofType('turn.progress')).toHaveLength(1);
  });

  it('认领后才发现没能 dispatch -> 撤掉观察并按失败收口(不挂到硬超时)', async () => {
    // dispatching 信号发在 vendor dispatch **之前**, 之后仍有会失败的环节(Stop 抢在
    // 持久化之后、pre-vendor hook 抛错)。那一轮压根没跑起来, 但渠道消息已被改成
    // "进行中" —— 必须撤掉观察让它按失败收口。
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
    expect(cr.cancels).toHaveLength(0);

    const reopened = c.last('turn.reopen')!.payload.requestId;
    sig.undispatchTurn(sessionId);
    await tick();
    expect(cr.cancels).toHaveLength(1);

    // 连接还在 -> 撤销后的收口帧**必须发得出去**, 否则渠道那条消息停在假的"进行中"
    // 直到 1 小时硬超时。(只有连接已断才静默, 那时 server 已做过孤儿收口。)
    cr.latest().onEnd({
      status: 'error',
      finalText: '',
      errorMessage: 'hook continuation cancelled',
      durationMs: 1,
    });
    await tick();
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === reopened)).toHaveLength(1);

    // 且记账还回去了: 这一轮压根没跑起来, 用户马上会再点一次重试。
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(2);
  });

  it('undispatched 的 clientId 对不上时不动已认领的那一轮', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    sig.undispatchTurn(sessionId, 'some-other-client-id');
    await tick();
    expect(cr.cancels).toHaveLength(0);
  });

  it('dispose() 退订信号源(不只是清记账)', async () => {
    // 直接断言订阅数, 不看下游行为: dispose 同时清了 pendingReopens, 只看
    // "有没有起观察" 的话, 即使退订漏了也照样为 0 —— 那样这条锁就是假的。
    const cr = continuationRunner();
    const sig = signalSource();
    const c = collector();
    const { d } = makeDispatcher({ runner: cr.runner, subscribeUiContinuation: sig.subscribe });
    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    expect(sig.listenerCount()).toBe(1);
    d.dispose();
    expect(sig.listenerCount()).toBe(0);
  });
});

describe('官方 bot ack 表情(msg.op)', () => {
  it('排队的任务也要给 👀 —— 用户分不清是在排队还是丢了', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    // 生产上由 manager 在连接/绑定确认后 hydrate; 未就绪时一帧不发(见下面的用例)。
    d.setEmojiReactionsMode('minimal');

    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'first' }), c.send);
    await tick();
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'queued-one' }), c.send);
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'queued' });
    // 第一条已经处理中，第二条仍显示排队。
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/), '👀']);
  });

  // 线上飞书每轮日志都有 `:ack` / `:processing-fallback` / `:final failed: UNSUPPORTED_PARAMETERS`:
  // 飞书服务端也宣告 msg-op-v1(用于电脑排版的进度与终稿), 但表情由它自己打、不接桌面端的 react。
  it('飞书任务不发表情操作 —— 只有官方 Telegram 服务端执行它们', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.setEmojiReactionsMode('minimal');

    d.handleDispatch('conn-1', dispatch({
      externalKey: 'feishu:dm:app:ou_user:g1',
      source: { im: 'feishu', triggerMessageId: 'om_trigger' },
    }), c.send);
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'accepted' });
    expect(c.sent.filter((m) => m.type === 'msg.op'
      && (m.payload as { action: { kind?: string } }).action.kind === 'react')).toEqual([]);
  });

  it('排队中被取消 → 👀 换成终态, 不永远挂着「在做」', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    // 生产上由 manager 在连接/绑定确认后 hydrate; 未就绪时一帧不发(见下面的用例)。
    d.setEmojiReactionsMode('minimal');

    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'running' }), c.send);
    await tick();
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'to-cancel' }), c.send);
    await tick();
    d.cancel('conn-1', 'to-cancel');
    await tick();

    // 取消排队任务时清掉它的状态，不影响正在执行的任务。
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/), '👀', '']);
  });

  it('账号停用: 已打 👀 而终态没人发的任务, 停用时撤销那个 👀', async () => {
    // 账号停用时普通队列不发终态是**既有** teardown 语义(本 PR 不动出站路径)。
    // 但 👀 是本 PR 打上去的 —— 运行中的任务因代次失效跳过收口、排队任务被直接
    // 清, 它们的消息会永远显示在处理中。停用时对这些欠账发**撤销**(空串),
    // 不装终态(任务没跑完, 👍 是撒谎)。
    // 旧断言钉的是「表情数 == turn.end 数」—— 那正是把欠账一笔勾销的错误不变量。
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    // 生产上由 manager 在连接/绑定确认后 hydrate; 未就绪时一帧不发(见下面的用例)。
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'running' }), c.send);
    await tick();
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'queued' }), c.send);
    await tick();
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/), '👀']); // 两条各一个在册

    const draining = d.deactivateAccount();
    await tick();
    // 两个 👀 都被撤销(空串), 没有任何一个被装成终态。
    const after = reactionEmojis(c.sent).slice(3);
    expect(after).toEqual(['', '']);

    // HookRunOutcome 只有 ok / error 两态, 取消由 dispatcher 侧改写。
    fr.finish({ status: 'ok' });
    await draining;
  });

  it('断线时的终态表情进待补发队列, 重连后补上', async () => {
    // 直接跳过的话那条消息会永远挂着 👀, 而重连补发拿不到任何东西可补。
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const online = collector();
    d.onConnected('conn-1', online.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'offline-final' }), online.send);
    await tick();
    expect(reactionEmojis(online.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/)]);

    d.onDisconnected('conn-1');
    fr.finish({ status: 'ok' });
    await tick();

    const reconnected = collector();
    d.onConnected('conn-1', reconnected.send, [HOOK_FEATURE_MESSAGE_OPS]);
    await tick();
    expect(reactionEmojis(reconnected.sent)).toEqual(['']);
  });

  it('老 server 没宣告 msg-op-v1 → 一帧 msg.op 都不发', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send); // 不带 features
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'no-cap' }), c.send);
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);
  });

  it('server 没下发触发消息 id → 跳过, 不猜一个 id', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    // 生产上由 manager 在连接/绑定确认后 hydrate; 未就绪时一帧不发(见下面的用例)。
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', dispatch({ requestId: 'no-trigger' }), c.send);
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);
  });

  it('档位还没 hydrate → 一帧不发, 不拿基线先斩后奏', async () => {
    // 连接就绪与「用户选的档位到达」之间有一段空窗。这段时间里按 minimal 发,
    // 关掉表情的用户每次重启都会又被打一次 —— 那正是本 PR 要修的 bug。
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'not-hydrated' }), c.send);
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);

    // 空窗期收口的任务也一帧不发 —— 没打过 👀 就没有要收的东西。
    fr.finish({ status: 'ok' });
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);

    // 档位落定后, 后续任务照常。
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'hydrated' }), c.send);
    await tick();
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/)]);
  });

  it('账号切换后档位打回未知 —— 不拿上一位用户的选择顶上', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'first-owner' }), c.send);
    await tick();
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/)]);

    const draining = d.deactivateAccount();
    fr.finish({ status: 'ok' });
    await draining;
    // manager 在停用时 reset 成未知(null); 新用户的值到达前一帧不发。
    d.setEmojiReactionsMode(null);
    d.activateAccount();
    const next = collector();
    d.onConnected('conn-2', next.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.handleDispatch('conn-2', telegramDispatch({ requestId: 'second-owner' }), next.send);
    await tick();
    expect(next.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);
  });
});

describe('官方 Telegram 进度消息由客户端渲染(telegram-progress-ops-v1)', () => {
  const PROGRESS_FEATURES = [HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_PROGRESS_OPS];
  const progressOps = (sent: readonly HookMessage[]) =>
    sent.filter(
      (m): m is Extract<HookMessage, { type: 'msg.op' }> =>
        m.type === 'msg.op' && m.payload.purpose === 'turn-progress',
    );

  it('未协商: 只发 turn.progress, 一帧进度 msg.op 都没有(行为与旧版相同)', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = collector();
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.calls[0].onProgress!('**工作中**');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(c.ofType('turn.progress')).toHaveLength(1);
      expect(progressOps(c.sent)).toHaveLength(0);
      fr.finish();
      await tick();
    } finally {
      vi.useRealTimers();
    }
  });

  it('协商后: turn.progress 照发(续 lease), 进度消息首帧 send、后续 edit, done 冲刷排在 turn.end 之前', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = collector();
      d.onConnected('conn-1', c.send, PROGRESS_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      const onProgress = fr.calls[0].onProgress!;

      onProgress('**工作中**');
      expect(c.ofType('turn.progress')).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_500);
      const [first] = progressOps(c.sent);
      expect(first.payload).toMatchObject({
        requestId: 'req-1',
        scope: { externalKey: 'telegram:group:bot:-100200:user-7:g1' },
        action: { kind: 'send', tier: 'html', text: '<b>工作中</b>' },
      });
      d.onMessageOpResult({ opId: first.payload.opId, ok: true, messageId: '700' });
      await tick();

      // 最后一帧还在 1.5s 尾沿窗口里就收口: 终稿栅栏同步冲刷, wire 上先于 turn.end。
      onProgress('**工作中**\n\n最后一帧');
      fr.finish();
      await tick();
      const lastEdit = c.sent.findIndex(
        (m) => m.type === 'msg.op' && m.payload.purpose === 'turn-progress' && m.payload.action.kind === 'edit',
      );
      const end = c.sent.findIndex((m) => m.type === 'turn.end');
      expect(lastEdit).toBeGreaterThan(-1);
      expect(lastEdit).toBeLessThan(end);
      expect((c.sent[lastEdit] as Extract<HookMessage, { type: 'msg.op' }>).payload.action).toMatchObject({
        kind: 'edit',
        messageId: '700',
      });

      // 收口后迟到的进度帧 / 节流定时器不再产出任何进度 op。
      const count = progressOps(c.sent).length;
      onProgress('迟到');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(progressOps(c.sent)).toHaveLength(count);
    } finally {
      vi.useRealTimers();
    }
  });

  it('跨轮不串消息: 下一轮从新的 send 开始, opId 按各自 requestId 派生', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = collector();
      d.onConnected('conn-1', c.send, PROGRESS_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch({ requestId: 'r-a' }), c.send);
      await tick();
      fr.calls[0].onProgress!('第一轮');
      await vi.advanceTimersByTimeAsync(1_500);
      const a = progressOps(c.sent)[0];
      d.onMessageOpResult({ opId: a.payload.opId, ok: true, messageId: '1' });
      fr.finish();
      await tick();

      d.handleDispatch('conn-1', telegramDispatch({ requestId: 'r-b' }), c.send);
      await tick();
      fr.calls[1].onProgress!('第二轮');
      await vi.advanceTimersByTimeAsync(1_500);
      const b = progressOps(c.sent).filter((m) => m.payload.requestId === 'r-b');
      expect(b).toHaveLength(1);
      expect(b[0].payload.action.kind).toBe('send');
      expect(b[0].payload.opId.startsWith('r-b:')).toBe(true);
      // 上一轮的迟到回执不会被这一轮认领。
      d.onMessageOpResult({ opId: a.payload.opId, ok: true, messageId: '1' });
      fr.calls[1].onProgress!('第二轮继续');
      await vi.advanceTimersByTimeAsync(1_500);
      expect(progressOps(c.sent).filter((m) => m.payload.requestId === 'r-b')).toHaveLength(1);
      fr.finish();
      await tick();
    } finally {
      vi.useRealTimers();
    }
  });

  it('Slack 任务即使连接宣告了能力也不走进度 op', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = collector();
      d.onConnected('conn-1', c.send, PROGRESS_FEATURES);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.calls[0].onProgress!('slack 进度');
      await vi.advanceTimersByTimeAsync(5_000);
      expect(progressOps(c.sent)).toHaveLength(0);
      fr.finish();
      await tick();
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('official IM question capability', () => {
  it.each(['slack', 'feishu', 'lark'])('%s keeps an async question answerable after turn.end', async im => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_IM_QUESTIONS]);
    d.handleDispatch('conn-1', dispatch({ source: { im, userText: 'hello' } }), c.send);
    await tick();
    let settle!: (value: import('@cindy/maker-core').InteractionDecision) => void;
    const answer = vi.fn();
    await fr.calls[0].onQuestion!({ kind: 'ask_user_question', requestId: 'question', delivery: 'async',
      questions: [{ question: 'Which format?', options: [{ label: 'PDF' }] }] },
    { answer, settled: new Promise(resolve => { settle = resolve; }) });
    fr.finish();
    await tick(40);
    const card = c.ofType('interaction.request')[0];
    expect(card.payload.questionMode).toBe('async');
    expect(c.sent.indexOf(card)).toBeLessThan(c.sent.findIndex(m => m.type === 'turn.end'));
    d.handleInteractionDecision('conn-1', { requestId: card.payload.requestId,
      interactionId: card.payload.interactionId, buttonId: card.payload.buttons[0].id });
    await tick();
    expect(answer).toHaveBeenCalledWith({ kind: 'ask_user_question', answers: { 'Which format?': 'PDF' } });
    settle(answer.mock.calls[0][0]);
    await tick();
    expect(c.ofType('interaction.cancel')[0]?.payload.interactionId).toBe(card.payload.interactionId);
  });

  it('keeps generic questions disabled for a server without the capability', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, []);
    d.handleDispatch('conn-1', dispatch({ source: { im: 'slack' } }), c.send);
    await tick();
    expect(fr.calls[0].onQuestion).toBeUndefined();
    fr.finish();
    await tick();
    expect(c.ofType('interaction.request')).toHaveLength(0);
  });
});

describe('官方 Telegram 终稿 / 交互卡 / 命令菜单由客户端发布', () => {
  type OpMessage = Extract<HookMessage, { type: 'msg.op' }>;
  const ALL_FEATURES = [
    HOOK_FEATURE_MESSAGE_OPS,
    HOOK_FEATURE_TELEGRAM_PROGRESS_OPS,
    HOOK_FEATURE_TELEGRAM_FINAL_OPS,
    HOOK_FEATURE_TELEGRAM_CARD_OPS,
    HOOK_FEATURE_TELEGRAM_COMMANDS,
  ];
  const ops = (sent: readonly HookMessage[], purpose?: string) =>
    sent.filter((m): m is OpMessage => m.type === 'msg.op' && (purpose === undefined || m.payload.purpose === purpose));

  /**
   * 带自动回执的连接: 每发一帧 msg.op 就在下一个微任务里按 responder 回执(模拟服务端)。
   * responder 返回 null = 不回执。onSend 在帧交出时同步回调(用来抓"那一刻"的账本)。
   */
  function respondingCollector(
    d: ReturnType<typeof makeDispatcher>['d'],
    responder: (payload: OpMessage['payload']) => Record<string, unknown> | null,
    onSend?: (m: HookMessage) => void,
  ) {
    const c = collector();
    let id = 500;
    const send = (m: HookMessage): boolean => {
      const ok = c.send(m);
      onSend?.(m);
      if (ok && m.type === 'msg.op') {
        const result = responder(m.payload);
        if (result) {
          queueMicrotask(() =>
            d.onMessageOpResult({ opId: m.payload.opId, ok: true, messageId: String(id++), ...result } as never),
          );
        }
      }
      return ok;
    };
    return { ...c, send };
  }

  // Real dispatcher lifecycle: buttons remain routed after turn.end.
  it('keeps question buttons usable after draining and turn.end', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, [...ALL_FEATURES, HOOK_FEATURE_TELEGRAM_QUESTION_OPS]);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    let settle!: (value: import('@cindy/maker-core').InteractionDecision) => void;
    const answer = vi.fn();
    const controls = { answer, settled: new Promise<import('@cindy/maker-core').InteractionDecision>(r => { settle = r; }) };
    const request = { kind: 'ask_user_question' as const, requestId: 'question', delivery: 'async' as const,
      questions: [{ question: 'Which format?', options: [{ label: 'PDF' }] }] };
    const sent = fr.calls[0].onQuestion!(request, controls);
    fr.finish({ finalText: 'Other work is done' });
    await sent;
    await tick(40);
    const notice = ops(c.sent, 'turn-notice')[0];
    expect(notice.payload).toMatchObject({ requestId: 'req-1',
      scope: { externalKey: telegramDispatch().externalKey }, action: { kind: 'send', tier: 'html' } });
    expect(c.sent.indexOf(notice)).toBeLessThan(c.sent.findIndex(m => m.type === 'turn.end'));
    const buttonId = (notice.payload.action as { buttons: { token: string }[][] }).buttons[0][0].token;
    d.handleInteractionDecision('conn-1', { requestId: 'req-1', interactionId: notice.payload.interactionId!, buttonId });
    await tick();
    expect(answer).toHaveBeenCalledWith({ kind: 'ask_user_question', answers: { 'Which format?': 'PDF' } });
    settle(answer.mock.calls[0][0]);
    await tick();
    expect(ops(c.sent, 'turn-notice').at(-1)?.payload).toMatchObject({ interactionClosed: true, action: { kind: 'edit', buttons: [] } });
    const count = ops(c.sent, 'turn-notice').length;
    await fr.calls[0].onQuestion!(request, controls);
    expect(ops(c.sent, 'turn-notice')).toHaveLength(count);
  });

  it('does not publish a queued async question after the account changes', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, [...ALL_FEATURES, HOOK_FEATURE_TELEGRAM_QUESTION_OPS]);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    const sent = fr.calls[0].onQuestion!({ kind: 'ask_user_question', requestId: 'question',
      questions: [{ question: 'Private question' }] }, { answer: vi.fn(), settled: new Promise(() => {}) });
    const rejected = expect(sent).rejects.toThrow('channel unavailable');
    const drained = d.deactivateAccount();
    fr.finish();
    await drained;
    await rejected;
    expect(ops(c.sent, 'turn-notice')).toHaveLength(0);
  });

  it('does not enable asynchronous notice sends on a legacy server', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, ALL_FEATURES);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    expect(fr.calls[0].onQuestion).toBeUndefined();
    fr.finish();
    await tick(40);
    expect(ops(c.sent, 'turn-notice')).toHaveLength(0);
  });

  it('协商终稿: 先写持久出箱、再经 msg.op 发布, 最后 turn.end 带 clientFinal.complete', async () => {
    const ledger = memoryTerminalLedger();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: ledger });
    let ledgerAtFirstFinal: HookTerminalRecord | null | undefined;
    const c = respondingCollector(
      d,
      (p) => (p.action.kind === 'send' && p.action.tier === 'rich' ? { ok: false, channelErrorCode: 400, error: 'rich' } : {}),
      (m) => {
        if (m.type === 'msg.op' && m.payload.purpose === 'turn-final' && ledgerAtFirstFinal === undefined) {
          ledgerAtFirstFinal = ledger.get('conn-1', 'req-1');
        }
      },
    );
    d.onConnected('conn-1', c.send, ALL_FEATURES);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    fr.finish({ finalText: '**答案**' });
    await tick(40);

    // 发布前出箱里已经有一份「交回服务端」版本的 turn.end(不带 clientFinal)。
    expect(ledgerAtFirstFinal?.delivery).toBe('pending');
    expect(ledgerAtFirstFinal?.turnEnd?.clientFinal).toBeUndefined();
    const finals = ops(c.sent, 'turn-final');
    expect(finals.map((m) => m.payload.action.kind)).toEqual(['send', 'send']);
    const endIndex = c.sent.findIndex((m) => m.type === 'turn.end');
    expect(endIndex).toBeGreaterThan(c.sent.indexOf(finals[finals.length - 1]));
    const end = c.last('turn.end')!.payload;
    expect(end.clientFinal).toEqual({ complete: true });
    expect(ledger.get('conn-1', 'req-1')?.turnEnd?.clientFinal).toEqual({ complete: true });
  });

  // 规则: 官方飞书 / Lark 与官方 Telegram 走同一套协商与收口(im-turn-flow.md「官方飞书 / Lark」),
  // 排版用个人飞书 bot 的卡片。入口: 真实 dispatcher 的 handleDispatch → turn.end; 此前飞书任务
  // 不建载体, 这条分支没有覆盖。最小输入: 一轮带过程记录的成功任务; unit。
  it.each([
    ['协商了电脑排版', ['msg-op-v1', 'feishu-progress-ops-v1', 'feishu-final-ops-v1'], true],
    ['服务端没有宣告电脑排版', [], false],
  ] as const)('官方飞书: %s', async (_name, features, clientRenders) => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, [...features]);
    d.handleDispatch(
      'conn-1',
      dispatch({ externalKey: 'feishu:dm:cli_app:ou_alice:g1', source: { im: 'feishu' } }),
      c.send,
    );
    await tick();
    fr.finish({
      finalText: '**答案**',
      process: { title: '过程记录 · 1 项 · 3s', lines: ['✓ 读取 a.ts'] },
    });
    await tick(40);

    const end = c.last('turn.end')!.payload;
    expect(end.finalText).toBe('**答案**');
    expect(end).not.toHaveProperty('process');
    if (!clientRenders) {
      expect(ops(c.sent)).toHaveLength(0);
      expect(end.clientFinal).toBeUndefined();
      return;
    }
    const finals = ops(c.sent, 'turn-final');
    expect(finals).toHaveLength(1);
    expect(finals[0].payload).toMatchObject({ finalPart: 0, action: { kind: 'send' } });
    const action = finals[0].payload.action;
    const card = JSON.parse(action.kind === 'send' ? action.text : '{}') as {
      body: { elements: Array<{ tag: string; content?: string }> };
    };
    expect(card.body.elements.map((element) => element.tag)).toEqual(['collapsible_panel', 'markdown']);
    expect(card.body.elements[1].content).toBe('**答案**');
    expect(c.sent.findIndex((m) => m.type === 'turn.end')).toBeGreaterThan(c.sent.indexOf(finals[0]));
    expect(end.clientFinal).toEqual({ complete: true });
  });

  // 规则: 共享官方 Bot 群聊由客户端经 msg.op 直发时附带所属用户署名（私聊不加），且交回服务端的
  // turn.end.finalText 保持无署名原文防双署名。入口: createHookDispatcher → handleDispatch；unit。
  it.each([
    ['telegram-group', 'telegram:group:bot:-100:42:g1', 'telegram', true],
    ['telegram-dm', 'telegram:dm:bot:42:g1', 'telegram', false],
    ['feishu-group', 'feishu:topic:cli_app:oc_chat:om_root:ou_alice:g1', 'feishu', true],
    ['feishu-dm', 'feishu:dm:cli_app:ou_alice:g1', 'feishu', false],
  ] as const)('共享官方 Bot 群聊署名经 dispatcher 接线(%s)', async (_label, externalKey, im, expectSigned) => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({
      runner: fr.runner,
      resolveOwnerDisplayName: () => '@Dash',
      getLocale: () => 'zh-CN',
    });
    const c = respondingCollector(d, () => ({}));
    const features =
      im === 'feishu'
        ? ['msg-op-v1', 'feishu-progress-ops-v1', 'feishu-final-ops-v1']
        : ALL_FEATURES;
    d.onConnected('conn-1', c.send, [...features]);
    d.handleDispatch('conn-1', dispatch({ externalKey, source: { im } }), c.send);
    await tick();
    if (im === 'telegram') {
      await fr.calls[0]!.onRuntimeRecovery!('需要协助输入');
    }
    fr.finish({ finalText: '任务已完成' });
    await tick(40);

    // turn.end.finalText 始终保持无署名原文（避免交回服务端时双署名）
    const end = c.last('turn.end')!.payload;
    expect(end.finalText).toBe('任务已完成');
    expect(end.clientFinal).toEqual({ complete: true });

    const finalOp = ops(c.sent, 'turn-final')[0]!;
    const finalText = finalOp.payload.action.kind === 'send' ? finalOp.payload.action.text : '';
    if (expectSigned) {
      expect(finalText).toContain('— Dash 的 Cindy');
      expect(finalText).not.toContain('@Dash');
    } else {
      expect(finalText).not.toContain('Dash 的 Cindy');
    }

    if (im === 'telegram') {
      const recoveryOp = c.sent.find(
        (m): m is Extract<typeof m, { type: 'msg.op' }> =>
          m.type === 'msg.op' && m.payload.purpose === undefined,
      );
      const recoveryText =
        recoveryOp?.payload.action.kind === 'send' ? recoveryOp.payload.action.text : '';
      if (expectSigned) {
        expect(recoveryText).toBe('需要协助输入\n\n— Dash 的 Cindy');
      } else {
        expect(recoveryText).toBe('需要协助输入');
      }
    }
  });

  it('客户端终稿没有完整确认 → turn.end 带 clientFinal.complete=false(服务端照旧发布)', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = respondingCollector(d, (p) => (p.purpose === 'turn-final' ? null : {}));
      d.onConnected('conn-1', c.send, ALL_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.finish({ finalText: '答案' });
      await vi.advanceTimersByTimeAsync(3 * 31_000) // 首发 + 2 次原样重发各等满回执超时;
      await tick(20);
      const end = c.last('turn.end')!.payload;
      expect(end.clientFinal).toEqual({ complete: false });
    } finally {
      vi.useRealTimers();
    }
  });

  // 2026-10-27 长期 pending 回归：经真实 dispatcher 验证小时级 429 后完整正文
  // 进入既有出箱交接，且下一轮能执行；已有未知回执用例不覆盖长退避。unit 假时钟。
  // 2026-12-03：退避本身越过 120 秒交接期限时不再把期限等满，收口后立即交回。
  it('终稿退避越过交接期限时立即交回完整正文、释放同任务队列，不重跑已完成轮次', async () => {
    vi.useFakeTimers();
    const ledger = memoryTerminalLedger();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: ledger });
    try {
      const c = respondingCollector(d, (p) =>
        p.requestId === 'req-1' && p.purpose === 'turn-final'
          ? { ok: false, channelErrorCode: 429, retryAfterMs: 3_600_000 }
          : {},
      );
      d.onConnected('conn-1', c.send, ALL_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      d.handleDispatch('conn-1', telegramDispatch({ requestId: 'req-2' }), c.send);
      await tick();
      expect(c.last('task.ack')?.payload.result).toBe('queued');
      fr.finish({ finalText: '已经生成的完整答案' });
      // 不推进时钟: 交回不得等满 120 秒期限。
      await tick(40);
      expect(c.last('turn.end')?.payload).toMatchObject({
        requestId: 'req-1',
        finalText: '已经生成的完整答案',
        clientFinal: { complete: false },
      });
      expect(ledger.get('conn-1', 'req-1')?.delivery).toBe('sent');
      expect(fr.calls).toHaveLength(2);
      fr.finish({ finalText: '第二轮答案' });
      await tick(40);
      expect(c.ofType('turn.end').map((m) => m.payload.requestId)).toEqual(['req-1', 'req-2']);
      await vi.advanceTimersByTimeAsync(3_600_000);
      expect(fr.calls).toHaveLength(2);
      expect(ops(c.sent, 'turn-final').filter((m) => m.payload.requestId === 'req-1')).toHaveLength(1);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('持久出箱写不进兜底帧: 不走客户端终稿, turn.end 交给服务端照旧发布', async () => {
    const ledger = memoryTerminalLedger();
    const set = ledger.set.bind(ledger);
    // 发布前那次 pending 写入失败(磁盘满 / 锁冲突), 之后的写入照常。
    let failNext = true;
    ledger.set = (record) => {
      if (failNext && record.delivery === 'pending') {
        failNext = false;
        return false;
      }
      return set(record);
    };
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: ledger });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, ALL_FEATURES);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    fr.finish({ finalText: '答案' });
    await tick(20);
    expect(ops(c.sent, 'turn-final')).toHaveLength(0);
    const end = c.last('turn.end')!.payload;
    expect(end.clientFinal).toBeUndefined();
    expect(end.finalText).toBe('答案');
  });

  it('带附件的成功轮次不走客户端终稿: 不发 turn-final, turn.end 原样带附件交给服务端', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, ALL_FEATURES);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    fr.finish({
      finalText: '答案',
      attachments: [{ name: 'a.png', mimeType: 'image/png', dataBase64: 'AAAA' }],
    });
    await tick(20);
    expect(ops(c.sent, 'turn-final')).toHaveLength(0);
    const end = c.last('turn.end')!.payload;
    expect(end.clientFinal).toBeUndefined();
    expect(end.attachments).toHaveLength(1);
  });

  it('发布客户端终稿期间重连: 不重放出箱里的兜底 turn.end, 发布结束后才发正式帧', async () => {
    vi.useFakeTimers();
    try {
      const ledger = memoryTerminalLedger();
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: ledger });
      const c = respondingCollector(d, (p) => (p.purpose === 'turn-final' ? null : {}));
      d.onConnected('conn-1', c.send, ALL_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.finish({ finalText: '答案' });
      await tick(20);
      expect(ops(c.sent, 'turn-final').length).toBeGreaterThan(0);
      expect(ledger.get('conn-1', 'req-1')?.delivery).toBe('pending');

      const reconnected = respondingCollector(d, (p) => (p.purpose === 'turn-final' ? null : {}));
      d.onConnected('conn-1', reconnected.send, ALL_FEATURES);
      await tick(20);
      expect(reconnected.sent.filter((m) => m.type === 'turn.end')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(3 * 31_000) // 首发 + 2 次原样重发各等满回执超时;
      await tick(20);
      const ends = reconnected.sent.filter((m) => m.type === 'turn.end');
      expect(ends).toHaveLength(1);
      expect((ends[0] as Extract<HookMessage, { type: 'turn.end' }>).payload.clientFinal).toEqual({
        complete: false,
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('失败 / NO_REPLY / 未协商终稿能力: 不发 turn-final, turn.end 不带 clientFinal(行为与旧版相同)', async () => {
    for (const [features, outcome] of [
      [ALL_FEATURES, { status: 'error' as const, finalText: '', errorMessage: 'boom' }],
      [ALL_FEATURES, { finalText: 'NO_REPLY' }],
      [[HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_PROGRESS_OPS], { finalText: '答案' }],
    ] as const) {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = respondingCollector(d, () => ({}));
      d.onConnected('conn-1', c.send, [...features]);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.finish(outcome);
      await tick(20);
      expect(ops(c.sent, 'turn-final')).toHaveLength(0);
      expect(c.last('turn.end')!.payload.clientFinal).toBeUndefined();
    }
  });

  it('协商卡片: 用个人 bot 同一渲染经 msg.op 发卡(短按钮成对), 收口编辑清键盘并先于 turn.end; 不发 interaction.request', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, ALL_FEATURES);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    const req = fr.calls[0];
    req.onInteraction!({
      interactionId: 'i-1',
      kind: 'permission',
      title: '🔐 权限请求: Bash',
      body: '工具: `Bash`',
      buttons: [
        { id: 'perm:allow', label: '允许一次', style: 'primary' },
        { id: 'perm:always', label: '本任务总是允许', style: 'default' },
        { id: 'perm:deny', label: '拒绝', style: 'danger' },
      ],
    });
    await tick();
    const [open] = ops(c.sent, 'interaction-card');
    expect(open.payload).toMatchObject({ interactionId: 'i-1', requestId: 'req-1' });
    expect(open.payload.action).toMatchObject({
      kind: 'send',
      tier: 'html',
      text: '<b>🔐 权限请求: Bash</b>\n\n工具: <code>Bash</code>',
      // 与个人 bot 同一排布: label ≤12 字的两两并排。
      buttons: [
        [
          { token: 'perm:allow', label: '允许一次' },
          { token: 'perm:always', label: '本任务总是允许' },
        ],
        [{ token: 'perm:deny', label: '拒绝' }],
      ],
    });
    expect(c.ofType('interaction.request')).toHaveLength(0);

    req.onInteractionCancel!('i-1', '等待授权超时, 已拒绝该权限请求');
    fr.finish();
    await tick(30);
    const close = ops(c.sent, 'interaction-card').find((m) => m.payload.interactionClosed === true)!;
    expect(close.payload.action).toMatchObject({ kind: 'edit', buttons: [] });
    expect(c.sent.indexOf(close)).toBeLessThan(c.sent.findIndex((m) => m.type === 'turn.end'));
    expect(c.ofType('interaction.cancel')).toHaveLength(0);
  });

  it('发布客户端终稿期间服务端重投同一 task.dispatch: 只回放 ack, 不发兜底 turn.end', async () => {
    vi.useFakeTimers();
    try {
      const ledger = memoryTerminalLedger();
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: ledger });
      const c = respondingCollector(d, (p) => (p.purpose === 'turn-final' ? null : {}));
      d.onConnected('conn-1', c.send, ALL_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.finish({ finalText: '答案' });
      await tick(20);
      expect(ledger.get('conn-1', 'req-1')?.delivery).toBe('pending');
      const acksBefore = c.ofType('task.ack').length;

      // 服务端没收到最初的 ack, 重投同一个 requestId。
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick(20);
      expect(c.ofType('task.ack').length).toBe(acksBefore + 1);
      expect(c.ofType('turn.end')).toHaveLength(0);
      expect(fr.calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(3 * 31_000);
      await tick(20);
      const ends = c.ofType('turn.end');
      expect(ends).toHaveLength(1);
      expect(ends[0].payload.clientFinal).toEqual({ complete: false });
    } finally {
      vi.useRealTimers();
    }
  });

  it('终稿已发、卡片还在 drain 时重连: 仍不重放兜底帧, 正式 turn.end 带 clientFinal.complete', async () => {
    vi.useFakeTimers();
    try {
      const ledger = memoryTerminalLedger();
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner, terminalLedger: ledger });
      // 卡片收口编辑不回执 → drain 要等满上限; 终稿段正常确认。
      const responder = (p: OpMessage['payload']) =>
        p.purpose === 'interaction-card' && p.interactionClosed ? null : {};
      const c = respondingCollector(d, responder);
      d.onConnected('conn-1', c.send, ALL_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      const req = fr.calls[0];
      req.onInteraction!({
        interactionId: 'i-1',
        kind: 'permission',
        title: '🔐 权限请求: Bash',
        body: '工具: `Bash`',
        buttons: [{ id: 'perm:allow', label: '允许一次', style: 'primary' }],
      });
      await tick();
      req.onInteractionCancel!('i-1', '已处理');
      fr.finish({ finalText: '答案' });
      await tick(20);
      expect(ops(c.sent, 'turn-final').length).toBeGreaterThan(0);
      expect(c.ofType('turn.end')).toHaveLength(0);

      const reconnected = respondingCollector(d, responder);
      d.onConnected('conn-1', reconnected.send, ALL_FEATURES);
      await tick(20);
      expect(reconnected.ofType('turn.end')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(6_000);
      await tick(20);
      const ends = reconnected.ofType('turn.end');
      expect(ends).toHaveLength(1);
      expect(ends[0].payload.clientFinal).toEqual({ complete: true });
    } finally {
      vi.useRealTimers();
    }
  });

  it('drain 超时后仍在途的卡片操作: 换账号重连后不经新账号的同名连接发出', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      // 发卡撞 429, 要退避 20s: 这一轮收口时 drain(5s)等不到它。
      const c = respondingCollector(d, (p) =>
        p.purpose === 'interaction-card'
          ? { ok: false, channelErrorCode: 429, retryAfterMs: 20_000, error: 'Too Many Requests' }
          : {},
      );
      d.onConnected('conn-1', c.send, ALL_FEATURES);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.calls[0].onInteraction!({
        interactionId: 'i-1',
        kind: 'permission',
        title: '🔐 权限请求: Bash',
        body: '工具: `Bash`',
        buttons: [{ id: 'perm:allow', label: '允许一次', style: 'primary' }],
      });
      await tick();
      expect(ops(c.sent, 'interaction-card')).toHaveLength(1);
      fr.finish();
      await vi.advanceTimersByTimeAsync(6_000);
      await tick(20);
      expect(c.ofType('turn.end')).toHaveLength(1);

      await d.deactivateAccount();
      d.activateAccount();
      const next = respondingCollector(d, () => ({}));
      d.onConnected('conn-1', next.send, ALL_FEATURES);
      await vi.advanceTimersByTimeAsync(20_000);
      await tick(20);
      expect(ops(next.sent, 'interaction-card')).toHaveLength(0);
      expect(next.ofType('interaction.request')).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });

  it('卡片 op 被明确拒绝 → 回落 interaction.request, 收口也走 interaction.cancel', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, (p) =>
      p.purpose === 'interaction-card' ? { ok: false, channelErrorCode: 400, error: "can't parse entities" } : {},
    );
    d.onConnected('conn-1', c.send, ALL_FEATURES);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    const req = fr.calls[0];
    req.onInteraction!({ interactionId: 'i-2', kind: 'ask_user_question', title: '❓ 选哪个', body: 'x', buttons: [] });
    await tick(20);
    expect(c.ofType('interaction.request')).toHaveLength(1);
    req.onInteractionCancel!('i-2', '超时');
    await tick(20);
    expect(c.ofType('interaction.cancel')).toHaveLength(1);
    fr.finish();
    await tick(20);
  });

  it('命令菜单: 握手宣告 telegram-commands-v1 才下发 provider.commands.set', () => {
    const menus = [{ languageCode: null, commands: [{ command: 'new', description: 'New task' }] }];
    const fr = fakeRunner();
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings: memoryBindings(),
      runner: fr.runner,
      telegramCommandMenus: () => menus,
      log: noopLog,
    });
    const without = collector();
    d.onConnected('conn-1', without.send, [HOOK_FEATURE_MESSAGE_OPS]);
    expect(without.ofType('provider.commands.set')).toHaveLength(0);
    const withMenu = collector();
    d.onConnected('conn-1', withMenu.send, [HOOK_FEATURE_TELEGRAM_COMMANDS]);
    expect(withMenu.last('provider.commands.set')?.payload).toEqual({ provider: 'telegram', menus });
  });
});

describe('渠道 /stop 走统一明确停止', () => {
  it('task.cancel 调 stopSessionExplicitly(与桌面 Stop 同一套清理), 不再直接 abort', async () => {
    const fr = fakeRunner();
    const abortSession = vi.fn(async () => undefined);
    const stopSessionExplicitly = vi.fn(async () => undefined);
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings: memoryBindings(),
      runner: fr.runner,
      abortSession,
      stopSessionExplicitly,
      log: noopLog,
    });
    const c = collector();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const sessionId = fr.calls[0].sessionId;
    d.cancel('conn-1', 'req-1');
    expect(stopSessionExplicitly).toHaveBeenCalledWith(sessionId);
    expect(abortSession).not.toHaveBeenCalled();
    fr.finish({ status: 'error', finalText: '', errorMessage: 'aborted' });
    await tick();
    expect(c.last('turn.end')?.payload.status).toBe('cancelled');
  });

  it('账号边界的中止不是用户喊停: 仍走 abortSession(不暂停 Goal)', async () => {
    const fr = fakeRunner();
    const abortSession = vi.fn(async () => undefined);
    const stopSessionExplicitly = vi.fn(async () => undefined);
    const d = createHookDispatcher({
      getConnection: () => CONFIG,
      bindings: memoryBindings(),
      runner: fr.runner,
      abortSession,
      stopSessionExplicitly,
      log: noopLog,
    });
    const c = collector();
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const deactivated = d.deactivateAccount();
    await tick();
    expect(abortSession).toHaveBeenCalledWith(fr.calls[0].sessionId);
    expect(stopSessionExplicitly).not.toHaveBeenCalled();
    fr.finish();
    await deactivated;
  });
});

// Official X companion routing: an authenticated dispatch uses only the host's
// public lane, never the supplied private session. Revocation also stops queued
// work. Ordinary workspace tests have no companion binding (unit).
describe('official X companion assignment', () => {
  it('routes to the companion lane and rejects queued work after unbinding', async () => {
    const config = { ...CONFIG, id: 'account:x', workspaces: {}, companionBotId: 'bot-one' as string | null };
    const fake = fakeRunner();
    const out = collector();
    const resolver = vi.fn(async () => ({ sessionId: 'public-lane', workingDir: '/companion/home' }));
    const dispatcher = createHookDispatcher({ getConnection: () => config, bindings: memoryBindings(),
      runner: fake.runner, resolveCompanionTarget: resolver, log: noopLog });
    const payload = dispatch({ externalKey: 'x:thread:principal', source: { im: 'x' }, sessionId: 'private-chat' });
    dispatcher.handleDispatch(config.id, payload, out.send);
    await tick(30);
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0]).toMatchObject({ sessionId: 'public-lane', companionBotId: 'bot-one', isNew: false });
    expect(fake.calls[0].isDirAuthorized?.('/companion/home')).toBe(true);
    expect(fake.calls[0].isDirAuthorized?.('/another/private/path')).toBe(false);
    dispatcher.handleDispatch(config.id, { ...payload, requestId: 'req-2' }, out.send);
    await tick(30);
    config.companionBotId = null;
    expect(fake.calls[0].isDirAuthorized?.('/companion/home')).toBe(false);
    fake.finish();
    await tick(60);
    expect(fake.calls).toHaveLength(1);
    expect(out.ofType('turn.end').some(frame => frame.payload.requestId === 'req-2' && frame.payload.status === 'error')).toBe(true);
    dispatcher.dispose();
  });
  it('does not fall back to ordinary tasks when the assigned companion is unavailable', async () => {
    const fake = fakeRunner();
    const out = collector();
    const dispatcher = createHookDispatcher({
      getConnection: () => ({ ...CONFIG, companionBotId: 'missing-bot' }), bindings: memoryBindings(),
      runner: fake.runner, resolveCompanionTarget: async () => { throw new Error('Companion unavailable'); }, log: noopLog,
    });
    dispatcher.handleDispatch('account:x', dispatch({ source: { im: 'x' }, externalKey: 'x:thread:principal' }), out.send);
    await tick(30);
    expect(fake.calls).toHaveLength(0);
    expect(out.last('task.ack')?.payload.result).toBe('rejected');
    dispatcher.dispose();
  });
  // 2026-11-24: 其它官方渠道也能交给伙伴。落点按连接所属的渠道取(resolver 收到 provider),
  // 来源渠道与连接不符的派发拒收, 不落进伙伴的专线(unit)。
  it.each(['telegram', 'feishu', 'discord', 'slack'] as const)(
    'routes a %s dispatch to the companion lane of that channel',
    async (provider) => {
      const config = { ...CONFIG, id: `account:${provider}`, workspaces: {}, companionBotId: 'bot-one' };
      const fake = fakeRunner();
      const out = collector();
      const resolver = vi.fn(async () => ({ sessionId: 'companion-lane', workingDir: '/companion/home' }));
      const dispatcher = createHookDispatcher({ getConnection: () => config, bindings: memoryBindings(),
        runner: fake.runner, resolveCompanionTarget: resolver, log: noopLog });
      dispatcher.handleDispatch(config.id, dispatch({ externalKey: `${provider}:dm:principal`, source: { im: provider } }), out.send);
      await tick(30);
      expect(resolver).toHaveBeenCalledWith('bot-one', `${provider}:dm:principal`, undefined, provider);
      expect(fake.calls[0]).toMatchObject({ sessionId: 'companion-lane', companionBotId: 'bot-one', isNew: false });
      dispatcher.handleDispatch(config.id, dispatch({ requestId: 'req-other', externalKey: 'x:thread:principal', source: { im: 'x' } }), out.send);
      await tick(30);
      expect(fake.calls).toHaveLength(1);
      expect(resolver).toHaveBeenCalledTimes(1);
      fake.finish();
      await tick(30);
      dispatcher.dispose();
    },
  );
});
