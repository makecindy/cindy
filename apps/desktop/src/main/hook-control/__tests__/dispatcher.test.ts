import { notifyTaskInboxAvailability } from '../../maker-ipc/task-event-inbox.js';
import { withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import { setSessionRouteLockImplementation, withSessionRouteLock } from '../../localDb/sessionRouteLock';

import path from 'node:path';
import { mkdirSync, mkdtempSync, rmSync, readFileSync, writeFileSync } from 'node:fs';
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
import { imText, imTextIn } from '../../im/shared/imText';
import { CompanionDispatchFailure } from '../companionDispatchFailure';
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
  makeTaskDispatch,
  parseHookMessage,
  serializeHookMessage,
  type HookMessage,
  type TaskDispatchPayload,
} from '@cindy/slack-hook-protocol';

import {
  buildHookSessionTitle,
  createHookDispatcher,
  MAX_SESSION_BUSY_DEFERRALS,
  normalizeTaskSource,
  sessionBusyBeforeDispatchOutcome,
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
    finish(outcome?: Partial<HookRunOutcome>) {
      const r = resolvers.shift();
      if (!r) throw new Error('no pending run');
      r({ status: 'ok', finalText: 'done', errorMessage: null, durationMs: 5, ...outcome });
    },
    pendingCount: () => resolvers.length,
  };
}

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
  onDemandWorktree?: boolean;
  isDirectWorkspace?: HookDispatcherDeps['isDirectWorkspace'];
  prepareWorktree?: HookDispatcherDeps['prepareWorktree'];
  prepareWorktreeTimeoutMs?: HookDispatcherDeps['prepareWorktreeTimeoutMs'];
  prepareWorktreeAckWaitMs?: HookDispatcherDeps['prepareWorktreeAckWaitMs'];
  buildContextPrefix?: HookDispatcherDeps['buildContextPrefix'];
  collectGroupHistoryImages?: HookDispatcherDeps['collectGroupHistoryImages'];
  dialogue?: HookDispatcherDeps['dialogue'];
  abortSession?: HookDispatcherDeps['abortSession'];
  archiveSessionRow?: HookDispatcherDeps['archiveSessionRow'];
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
    onDemandWorktree: overrides?.onDemandWorktree,
    isDirectWorkspace: overrides?.isDirectWorkspace,
    prepareWorktree: overrides?.prepareWorktree,
    prepareWorktreeTimeoutMs: overrides?.prepareWorktreeTimeoutMs,
    prepareWorktreeAckWaitMs: overrides?.prepareWorktreeAckWaitMs,
    buildContextPrefix: overrides?.buildContextPrefix,
    collectGroupHistoryImages: overrides?.collectGroupHistoryImages,
    dialogue: overrides?.dialogue,
    abortSession: overrides?.abortSession,
    archiveSessionRow: overrides?.archiveSessionRow,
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
      requestId: 'req-upstream-server-error',
      outcome: {
        status: 'error' as const,
        finalText: '',
        errorMessage: 'The upstream model service returned a server error.',
        errorReason: 'upstream-server-error',
      },
      expectedReason: 'upstream-server-error',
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
    session.setTurnLifecycleObserver({
      ...createChannelTurnObserver(session),
      onTerminal: () => undefined,
    });
    return {
      session,
      handle,
      continuations,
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
      await h.emit({ type: 'text', data: { text: 'Still working.', isFinal: true } }, { keepRunning: true });
      h.continuations.set(1, 'awaiting');
      await h.emit({ type: 'done', turnContinuationId: 1 }, { keepRunning: true });
      h.continuations.set(1, 'active');
      await h.emit({ type: 'text', data: { text: 'Agent A finished.', isFinal: true } }, { keepRunning: true });
      await h.emit({ type: 'done' });
      await vi.waitFor(() => expect(turnEnds()).toHaveLength(1));
      expect(turnEnds()[0]![0]).toBe(false);
      expect(turnEnds()[0]![1]).toContain('Agent A finished.');

      await h.emit({ type: 'text', data: { text: 'subagent notes' }, agentMeta: { parentUuid: 'toolu_b' } });
      expect(watchContinuation).not.toHaveBeenCalled();

      for (const report of ['Agent B finished.', 'Final report.']) {
        await h.emit({ type: 'thinking', data: { text: 'task notification' } }, { keepRunning: true });
        await h.emit({ type: 'text', data: { text: report, isFinal: true } }, { keepRunning: true });
        await h.emit({ type: 'done' });
        await vi.waitFor(() => expect(turnEnds().at(-1)).toEqual([true, report]));
      }

      await h.session.send('desktop question');
      await h.emit({ type: 'text', data: { text: 'desktop answer', isFinal: true } }, { keepRunning: true });
      await h.emit({ type: 'done' });
      await new Promise((resolve) => setTimeout(resolve, 10));
      expect(turnEnds()).toHaveLength(3);
      for (const report of ['Desktop test results.', 'Desktop final report.']) {
        await h.emit({ type: 'text', data: { text: report, isFinal: true } });
        await h.emit({ type: 'done' });
        expect(turnEnds()).toHaveLength(3);
      }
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
    const send = (clientId: string, text: string, opts?: { origin: { kind: 'user'; surface: 'im' } }) =>
      live!.session.send(text, {
        ...opts,
        onTurnReserved: channelTurnReservation(live!.session, hostWakeRouteFor(live!.session.id, clientId)),
      });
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
      await live!.emit({ type: 'text', data: { text: 'Sign-in handoff started; I will continue once you are in.', isFinal: true } },
        { keepRunning: true });
      const asked = captureHostWakeRoute(sessionId);
      await live!.emit({ type: 'done' });
      await vi.waitFor(() => expect(turnEnds()).toEqual([[false, 'Sign-in handoff started; I will continue once you are in.']]));

      await live!.session.close();
      live = wakeableSession(sessionId);
      await continueHandoff(asked, 'r1');
      await answer('Juice-1 results.');
      await vi.waitFor(() => expect(turnEnds().at(-1)).toEqual([true, 'Juice-1 results.']));

      const beforeAppTurn = captureHostWakeRoute(sessionId);
      await send('input-handoff-result:r2', 'typed in the app');
      await answer('app answer');
      await continueHandoff(beforeAppTurn, 'r2');
      await answer('after app turn');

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
      expect(noticeResult).not.toHaveBeenCalled();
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
  it.each([
    ['forced thread from the main chat', false, true, true],
    ['native topic with default settings', true, undefined, false],
    ['explicit in-place reply', false, false, false],
    ['main chat with default settings', false, undefined, false],
  ] as const)('passes the right Feishu placement to a dispatched turn (%s)', async (_label, inThread, replyInThread, inherits) => {
    const { d, fr } = makeDispatcher();
    const feishuGroup = {
      chatId: 'oc_group', chatMode: 'group' as const, mentioned: true, repliedToBot: false, inThread,
      ...(replyInThread === undefined ? {} : { replyInThread }),
    };
    d.handleDispatch('conn-1', dispatch({
      externalKey: `feishu:topic:cli_app:oc_group:${inThread ? 'om_root' : 'oc_group'}:ou_user:g1`,
      source: { im: 'feishu', triggerMessageId: 'om_trigger', feishuGroup },
    }), collector().send);
    await tick();

    expect(fr.calls[0]?.source?.feishuGroup).toEqual(feishuGroup);
    expect(fr.calls[0]?.feishuPlacementRequestId).toBe(inherits ? 'req-1' : undefined);
    fr.finish();
  });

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

  it('laneKind 派生: telegram group/topic、飞书话题、Discord 频道、企业微信群与钉钉群 externalKey → group, DM、Slack 与 TapTap → dm', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    const keys = [
      'telegram:group:bot:-900:9:g0',
      'telegram:topic:bot:-900:77:9:g0',
      'telegram:dm:bot:user:g0',
      'team-slack:C1:1.1',
      'feishu:topic:cli_app:oc_chat:om_root:ou_user:g0',
      'feishu:dm:cli_app:ou_user:g0',
      'discord:ch:100000000000000001:300000000000000003:200000000000000002:g0',
      'discord:dm:100000000000000001:200000000000000002:g0',
      'wecom:grp:aib-bot-1:wrchat-1:member-1:g0',
      'wecom:dm:aib-bot-1:member-1:g0',
      'dingtalk:grp:official:corp-1:cid1:staff-1:g0',
      'dingtalk:dm:dingrobot1:staff-1:g0',
      'taptap:thr:9001:10001:0123456789abcdef0123456789abcdef:g0',
    ];
    for (const [i, externalKey] of keys.entries()) {
      d.handleDispatch('conn-1', dispatch({ requestId: `req-lane-${i}`, externalKey }), c.send);
      await tick();
      fr.finish();
      await tick();
    }
    expect(fr.calls.map((call) => call.laneKind)).toEqual([
      'group', 'group', 'dm', 'dm', 'group', 'dm', 'group', 'dm', 'group', 'dm', 'group', 'dm', 'dm',
    ]);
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

    const MOVED_DIR = path.resolve('/repos/another-project');
    sessions[first] = { workingDir: MOVED_DIR, usable: true };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    const second = c.last('task.ack')!.payload.sessionId!;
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
    sessions[first] = { workingDir: path.resolve('/repos/another-project'), usable: true };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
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

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).toBe(first);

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
    const fr = fakeRunner();
    const config: HookConnectionConfig = { ...CONFIG, workspaces: { xdmaker: WS_DIR } };
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick();
    const first = c.last('task.ack')!.payload.sessionId!;
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });

    config.workspaces = { xdmaker: path.resolve('/repos/elsewhere') };

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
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

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(c.last('task.ack')!.payload).toMatchObject({ result: 'queued' });

    config.workspaces = {};
    fr.finish({ finalText: '第一条跑完了' });
    await tick();

    const ends = c.ofType('turn.end').map((m) => m.payload);
    const queued = ends.find((e) => e.requestId === 'req-2')!;
    expect(queued.status).toBe('error');
    expect(queued.errorMessage).toContain('已不属于任何项目');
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
    config.workspaces = {};
    release({ ok: false, message: 'no worktree' });
    await tick();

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

    config.workspaces = { xdmaker: path.resolve('/repos/elsewhere') };
    expect(ask(WS_DIR)).toBe(false);
    expect(ask(path.resolve('/repos/elsewhere'))).toBe(true);
    fr.finish();
  });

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

    sessions[second] = { workingDir: OTHER, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-3' }), c.send);
    await tick();
    expect(fr.calls[2]).toMatchObject({ isNew: true, workingDir: WS_DIR, workspaceAlias: 'xdmaker' });
    fr.finish();
  });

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

  it.each([null, 'previous'])('归档后同一绑定新建任务而非复活原任务（指定任务 %s）', async (sessionId) => {
    const bindings = memoryBindings();
    const message = telegramDispatch({ sessionId });
    bindings.set('conn-1', message.externalKey, 'previous');
    const previous = { workingDir: WS_DIR, usable: false };
    const fr = fakeRunner({ sessions: { previous } });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();
    d.handleDispatch('conn-1', message, c.send);
    await tick();
    expect(c.last('task.ack')!.payload.sessionId).not.toBe('previous');
    expect(fr.calls[0]).toMatchObject({ isNew: true });
    fr.finish();
    await tick();
  });

  it.each([
    { sessionId: 'takeover', usable: true },
    { sessionId: null, usable: false },
  ])('等待会话检查时取消，不接管也不新建任务（指定任务 $sessionId）', async ({ sessionId, usable }) => {
    const message = telegramDispatch({ sessionId });
    const bindings = memoryBindings();
    bindings.set('conn-1', message.externalKey, 'previous');
    const fr = fakeRunner();
    const info = { workingDir: WS_DIR, usable };
    let finishInspect!: (value: typeof info) => void;
    const inspect = vi.fn(() => new Promise<typeof info>((resolve) => { finishInspect = resolve; }));
    const { d } = makeDispatcher({ runner: { ...fr.runner, inspect }, bindings });
    const c = collector();

    d.handleDispatch('conn-1', message, c.send);
    await tick();
    expect(inspect).toHaveBeenCalledTimes(1);
    d.cancel('conn-1', message.requestId);
    finishInspect(info);
    await tick();

    expect(bindings.get('conn-1', message.externalKey)).toBe('previous');
    expect(fr.calls).toHaveLength(0);
    expect(c.ofType('task.ack')).toEqual([]);
    d.dispose();
  });

  it.each([
    { sessionId: 'other-task', workingDir: WS_DIR },
    { sessionId: null, workingDir: path.resolve('/outside-the-project') },
  ])('未绑定或已移出项目的归档任务同样创建新任务 ($sessionId)', async ({ sessionId, workingDir }) => {
    const bindings = memoryBindings();
    const message = telegramDispatch({ sessionId });
    bindings.set('conn-1', message.externalKey, 'previous');
    const archived = { workingDir, usable: false };
    const fr = fakeRunner({ sessions: { previous: archived, 'other-task': archived } });
    const { d } = makeDispatcher({ runner: fr.runner, bindings });
    const c = collector();
    d.handleDispatch('conn-1', message, c.send);
    await tick();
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

  it('子项目已从 IM 移除: 上级项目还在, 也不能接管或接着它的任务', async () => {
    const nested = path.join(WS_DIR, 'sub');
    const fr = fakeRunner({ sessions: { nested: { workingDir: nested, usable: true } } });
    const bindings = memoryBindings();
    bindings.set('conn-1', 'team-slack:C1:1.1', 'nested');
    const { d } = makeDispatcher({ runner: fr.runner, bindings, config: { ...CONFIG, removedProjectRoots: [nested] } });
    const c = collector();

    d.handleDispatch('conn-1', dispatch({ sessionId: 'nested', workspace: null }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'rejected', reason: 'workspace_not_allowed' });

    d.handleDispatch('conn-1', dispatch({ requestId: 'r2' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'accepted' });
    expect(fr.calls).toHaveLength(1);
    expect(fr.calls[0]).toMatchObject({ isNew: true, workingDir: WS_DIR });
  });

  it('rejects an explicit takeover of a private teammate session inside an allowed project', async () => {
    const fr = fakeRunner({ sessions: { buddy: { workingDir: WS_DIR, usable: true, companionOwned: true } } });
    const { d } = makeDispatcher({ runner: fr.runner, bindings: memoryBindings() });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ sessionId: 'buddy' }), c.send);
    await tick();
    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'rejected', reason: 'workspace_not_allowed' });
    expect(fr.calls).toHaveLength(0);
  });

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
    expect(fr.calls).toHaveLength(2);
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

  it.each(['timer', 'signal'] as const)('drains externally busy sessions in FIFO order via %s, then continues on completion', async (wake) => {
    vi.useFakeTimers();
    const fr = fakeRunner({ sessions: { existing: { workingDir: WS_DIR, usable: true } } });
    const { d, bindings } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    bindings.set('conn-1', 'team-slack:C1:1.1', 'existing');
    fr.busy.add('existing');
    try {
      d.handleDispatch('conn-1', dispatch({ requestId: 'a' }), c.send);
      await tick();
      d.handleDispatch('conn-1', dispatch({ requestId: 'b' }), c.send);
      await tick();
      expect(c.ofType('task.ack').map(m => m.payload)).toMatchObject([
        { requestId: 'a', sessionId: 'existing', result: 'queued', queuePosition: 0 },
        { requestId: 'b', sessionId: 'existing', result: 'queued', queuePosition: 1 },
      ]);
      await vi.advanceTimersByTimeAsync(2000);
      expect(fr.calls).toHaveLength(0);
      fr.busy.delete('existing');
      if (wake === 'signal') {
        notifyTaskInboxAvailability('existing');
        await vi.advanceTimersByTimeAsync(1);
      } else {
        await vi.advanceTimersByTimeAsync(2000);
      }
      expect(fr.calls).toHaveLength(1);
      fr.finish({ finalText: 'A' });
      await tick();
      expect(fr.calls).toHaveLength(2);
      fr.finish({ finalText: 'B' });
      await tick();
      expect(c.ofType('turn.end').map(m => [m.payload.requestId, m.payload.finalText])).toEqual([
        ['a', 'A'], ['b', 'B'],
      ]);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('coalesces a replayed queued request and removes only the cancelled message before waking', async () => {
    vi.useFakeTimers();
    const fr = fakeRunner({ sessions: { existing: { workingDir: WS_DIR, usable: true } } });
    const { d, bindings } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    bindings.set('conn-1', 'team-slack:C1:1.1', 'existing');
    fr.busy.add('existing');
    try {
      for (const requestId of ['a', 'b', 'a', 'c']) {
        d.handleDispatch('conn-1', dispatch({ requestId }), c.send);
        await tick();
      }
      expect(c.ofType('task.ack').map(m => [m.payload.requestId, m.payload.queuePosition])).toEqual([
        ['a', 0], ['b', 1], ['a', 0], ['c', 2],
      ]);
      d.cancel('conn-1', 'b');
      fr.busy.delete('existing');
      notifyTaskInboxAvailability('existing');
      await vi.advanceTimersByTimeAsync(1);
      expect(fr.calls).toHaveLength(1);
      fr.finish({ finalText: 'A' });
      await tick();
      expect(fr.calls).toHaveLength(2);
      fr.finish({ finalText: 'C' });
      await tick();
      expect(c.ofType('turn.end').map(m => [m.payload.requestId, m.payload.status])).toEqual([
        ['b', 'cancelled'], ['a', 'ok'], ['c', 'ok'],
      ]);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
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

    d.handleDispatch('conn-1', dispatch({ requestId: 'r1' }), c.send);
    d.handleDispatch('conn-1', dispatch({ requestId: 'r2' }), c.send);
    await tick(30);

    const acks = c.ofType('task.ack').map((m) => m.payload);
    expect(acks).toHaveLength(2);
    expect(acks[0]).toMatchObject({ requestId: 'r1', result: 'accepted' });
    expect(acks[1]).toMatchObject({ requestId: 'r2', result: 'queued' });
    expect(acks[1].sessionId).toBe(acks[0].sessionId);
    expect(fr.calls).toHaveLength(1);
    fr.finish();
    await tick();
    expect(fr.calls).toHaveLength(2);
    expect(fr.calls[1].sessionId).toBe(fr.calls[0].sessionId);
    fr.finish();
  });

  it('回归: 同 tick 同 requestId 重投 -> 只执行一次(in-flight 占位)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();

    d.handleDispatch('conn-1', dispatch(), c.send);
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick(6);

    expect(fr.calls).toHaveLength(1);
    expect(c.ofType('task.ack')).toHaveLength(1);
    fr.finish();
  });

  it('warns on a buffered Telegram upload after reconnect to a legacy server without persisting its bytes or token', async () => {
    const terminalLedger = memoryTerminalLedger();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();
    const upload = vi.fn(async () => '12345678-1234-1234-1234-123456789abc');
    d.onConnected('conn-1', c.send, ['telegram-upload-v1'], upload);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    await fr.calls[0]?.uploadAttachment?.('/tmp/demo.mp4');
    expect(upload).toHaveBeenCalledWith('/tmp/demo.mp4');
    c.setOnline(false);
    d.onDisconnected('conn-1');
    fr.finish({ finalText: 'done', attachments: [
      { name: 'demo.mp4', mimeType: 'video/mp4', dataBase64: '', telegramUploadId: await upload() },
    ] });
    await tick();
    expect(terminalLedger.records[0]?.turnEnd?.attachments).toBeUndefined();
    c.setOnline(true);
    d.onConnected('conn-1', c.send, []);
    expect(c.last('turn.end')?.payload.finalText).toContain('demo.mp4');
    expect(c.last('turn.end')?.payload.attachments).toBeUndefined();
  });

  it.each([true, false])('replays pending Telegram delivery once with usable attachments after losing upload support (ACK %s)', async (ack) => {
    const terminalLedger = memoryTerminalLedger();
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
    const c = collector();
    const id = '12345678-1234-1234-1234-123456789abc';
    const poster = { name: 'poster.png', mimeType: 'image/png', dataBase64: 'YWJj' };
    try {
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY, 'telegram-upload-v1'], async () => id);
      d.handleDispatch('conn-1', telegramDispatch(), c.send);
      await tick();
      fr.finish({ finalText: 'done', attachments: [
        poster, { name: 'demo.mp4', mimeType: 'video/mp4', dataBase64: '', telegramUploadId: id },
      ] });
      await tick();
      expect(c.last('turn.end')?.payload.attachments).toHaveLength(2);
      d.onDisconnected('conn-1');
      d.onConnected('conn-1', c.send, ack ? [HOOK_FEATURE_TURN_DELIVERY] : []);
      expect(c.ofType('turn.end')).toHaveLength(2);
      const replay = c.last('turn.end')?.payload;
      expect(replay?.attachments).toEqual([poster]);
      expect(replay?.finalText).toContain('done');
      expect(replay?.finalText).toContain('demo.mp4');
      expect(replay?.finalText).not.toContain('poster.png');
      expect(terminalLedger.records[0]?.delivery).toBe(ack ? 'pending' : 'sent');
    } finally {
      d.dispose();
    }
  });

  it('uses the uploader of the current connection for a run that began before a reconnect', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    const stale = Object.assign(vi.fn(async () => 'stale'), { maxBytes: 20 });
    const fresh = Object.assign(vi.fn(async () => 'fresh'), { maxBytes: 50 });
    d.onConnected('conn-1', c.send, ['telegram-upload-v1'], stale);
    d.handleDispatch('conn-1', telegramDispatch(), c.send);
    await tick();
    expect(fr.calls[0]?.uploadAttachment?.maxBytes).toBe(20);
    d.onConnected('conn-1', c.send, ['telegram-upload-v1'], fresh);
    expect(fr.calls[0]?.uploadAttachment?.maxBytes).toBe(50);
    await expect(fr.calls[0]?.uploadAttachment?.('/tmp/demo.mp4')).resolves.toBe('fresh');
    expect(stale).not.toHaveBeenCalled();
    d.onDisconnected('conn-1');
    await expect(fr.calls[0]?.uploadAttachment?.('/tmp/demo.mp4')).rejects.toThrow('UPLOAD_FAILED');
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
    d.onDisconnected('conn-1');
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

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      const afterHorizon = c.ofType('turn.end').length;
      expect(afterHorizon).toBeGreaterThan(1);
      expect(warnings.some((m) => m.includes('turn.end ACK retry abandoned'))).toBe(true);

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
      d.onConnected('conn-1', c.send, [HOOK_FEATURE_TURN_DELIVERY]);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick();
      fr.finish({ finalText: '隔日回复' });
      await tick();
      const beforeOutage = c.ofType('turn.end').length;
      expect(beforeOutage).toBeGreaterThanOrEqual(1);

      d.onDisconnected('conn-1');
      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      const beforeReconnect = c.ofType('turn.end').length;
      d.onConnected('conn-1', c.send, []);
      await tick();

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
        completedAt: 123_456,
      });
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner, terminalLedger });
      const c = collector();
      try {
        d.onConnected('conn-1', c.send, features);
        d.handleDispatch('conn-1', dispatch(), c.send);
        await tick();

        expect(c.ofType('task.ack')).toHaveLength(1);
        expect(fr.calls).toHaveLength(0);
        expect(c.ofType('turn.end')).toHaveLength(0);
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
      c.setOnline(false);
      fr.finish({ finalText: '隔日回复' });
      await tick();
      expect(c.ofType('turn.end')).toHaveLength(0);

      await vi.advanceTimersByTimeAsync(24 * 60 * 60_000 + 60_000);
      c.setOnline(true);
      d.onConnected('conn-1', c.send);
      await tick();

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
          expect(secondCollector.ofType('turn.end')).toHaveLength(1);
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
      expect(c.ofType('turn.end')).toHaveLength(1);

      let sendable = false;
      const downgraded: HookMessage[] = [];
      d.onConnected('conn-1', (message) => {
        if (!sendable) return false;
        downgraded.push(message);
        return true;
      });

      sendable = true;
      await vi.advanceTimersByTimeAsync(600_000);
      expect(downgraded).toHaveLength(0);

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

    expect(calls).toEqual([WS_DIR]);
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
    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r1', externalKey: 'team-slack:C1:a' }),
      c.send,
    );
    await tick();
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
    expect(c.ofType('task.ack').map((a) => a.payload.result)).toEqual(['accepted', 'accepted']);

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r3', externalKey: 'team-slack:C1:a' }),
      c.send,
    );
    await tick();
    expect(n).toBe(2);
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

    d.cancel('conn-1', 'r-hung');
    expect(firstSignal?.aborted).toBe(true);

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

      d.handleDispatch('conn-1', dispatch({ requestId: 'r-ok', externalKey: 'feishu:t2' }), c.send);
      await vi.advanceTimersByTimeAsync(0);
      expect(c.last('task.ack')!.payload).toMatchObject({ result: 'accepted', sessionId: 'wt-after-timeout' });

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

  it('慢速 worktree 超过 ack 等待窗口时先回 accepted 并持续上报进度，就绪后以同一 sessionId 启动', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      let resolvePrepare!: (res: PrepareWorktreeResult) => void;
      let capturedSessionId: string | undefined;
      let emitProgress: ((progress: { phase: 'cloning' | 'checkout' | 'refreshing'; percent?: number }) => void) | undefined;
      const { d, bindings } = makeDispatcher({
        runner: fr.runner,
        prepareWorktreeAckWaitMs: 20,
        prepareWorktree: async (_dir, options) => {
          capturedSessionId = options?.sessionId;
          emitProgress = options?.onProgress;
          return new Promise<PrepareWorktreeResult>((resolve) => {
            resolvePrepare = resolve;
          });
        },
      });
      const c = collector();

      d.handleDispatch(
        'conn-1',
        dispatch({ requestId: 'r-slow', externalKey: 'feishu:topic:slow-1', source: { im: 'feishu' } }),
        c.send,
      );
      await vi.advanceTimersByTimeAsync(25);

      expect(capturedSessionId).toEqual(expect.any(String));
      expect(c.last('task.ack')?.payload).toMatchObject({
        requestId: 'r-slow',
        result: 'accepted',
        sessionId: capturedSessionId,
      });
      expect(bindings.get('conn-1', 'feishu:topic:slow-1')).toBe(capturedSessionId);
      expect(fr.calls).toHaveLength(0);
      expect(c.ofType('turn.progress').map((frame) => frame.payload.text)).toEqual([
        imText('imBot.text.hook.dispatch.preparingWorktree'),
      ]);

      await vi.advanceTimersByTimeAsync(4_100);
      emitProgress?.({ phase: 'cloning', percent: 42 });
      expect(c.ofType('turn.progress').map((frame) => frame.payload.text)).toEqual([
        imText('imBot.text.hook.dispatch.preparingWorktree'),
        imText('imBot.text.hook.dispatch.preparingWorktreeProgress', { percent: 42 }),
      ]);

      const wt = path.join(WS_DIR, '.cindy-worktrees', 'slow-wt');
      resolvePrepare({
        ok: true,
        sessionId: capturedSessionId!,
        path: wt,
        cleanup: async () => {},
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(fr.calls).toHaveLength(1);
      expect(fr.calls[0]).toMatchObject({
        isNew: true,
        sessionId: capturedSessionId,
        workingDir: wt,
      });
      fr.finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it('worktree 持续上报进度时续期卡死超时；无进度卡死后仍超时回退共享目录', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      let resolveFirst!: (res: PrepareWorktreeResult) => void;
      let firstSessionId: string | undefined;
      let firstSignal: AbortSignal | undefined;
      let firstProgress: ((progress: { phase: 'cloning' | 'checkout' | 'refreshing'; percent?: number }) => void) | undefined;
      let secondSignal: AbortSignal | undefined;
      let calls = 0;
      const { d } = makeDispatcher({
        runner: fr.runner,
        prepareWorktreeAckWaitMs: 10,
        prepareWorktreeTimeoutMs: 50,
        prepareWorktree: async (_dir, options) => {
          calls += 1;
          if (calls === 1) {
            firstSessionId = options?.sessionId;
            firstSignal = options?.signal;
            firstProgress = options?.onProgress;
            return new Promise<PrepareWorktreeResult>((resolve) => {
              resolveFirst = resolve;
            });
          }
          secondSignal = options?.signal;
          return new Promise<PrepareWorktreeResult>(() => {});
        },
      });
      const c = collector();

      d.handleDispatch('conn-1', dispatch({ requestId: 'r-alive', externalKey: 'feishu:topic:alive' }), c.send);
      await vi.advanceTimersByTimeAsync(30);
      firstProgress?.({ phase: 'cloning', percent: 20 });
      await vi.advanceTimersByTimeAsync(30);
      firstProgress?.({ phase: 'cloning', percent: 55 });
      await vi.advanceTimersByTimeAsync(30);
      firstProgress?.({ phase: 'cloning', percent: 85 });
      expect(firstSignal?.aborted).toBe(false);

      const wt = path.join(WS_DIR, '.cindy-worktrees', 'alive-wt');
      resolveFirst({ ok: true, sessionId: firstSessionId!, path: wt, cleanup: async () => {} });
      await vi.advanceTimersByTimeAsync(0);
      expect(fr.calls[0]).toMatchObject({ isNew: true, sessionId: firstSessionId, workingDir: wt });
      fr.finish();
      await vi.advanceTimersByTimeAsync(0);

      d.handleDispatch('conn-1', dispatch({ requestId: 'r-stalled', externalKey: 'feishu:topic:stalled' }), c.send);
      await vi.advanceTimersByTimeAsync(150);
      expect(secondSignal?.aborted).toBe(true);
      expect(fr.calls[1]).toMatchObject({ isNew: true, workingDir: WS_DIR });
      fr.finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it('ack 后等待 worktree 期间收到 task.cancel 会中止创建、清理未落库绑定并回 cancelled', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const lateCleanup = vi.fn(async () => {});
      let seenSignal: AbortSignal | undefined;
      let resolvePrepare!: (res: PrepareWorktreeResult) => void;
      const { d, bindings } = makeDispatcher({
        runner: fr.runner,
        prepareWorktreeAckWaitMs: 10,
        prepareWorktree: async (_dir, options) => {
          seenSignal = options?.signal;
          return new Promise<PrepareWorktreeResult>((resolve) => {
            resolvePrepare = resolve;
          });
        },
      });
      const c = collector();

      d.handleDispatch('conn-1', dispatch({ requestId: 'r-stop', externalKey: 'feishu:topic:stop' }), c.send);
      await vi.advanceTimersByTimeAsync(15);
      expect(c.last('task.ack')?.payload.result).toBe('accepted');
      expect(seenSignal?.aborted).toBe(false);

      d.cancel('conn-1', 'r-stop');
      expect(seenSignal?.aborted).toBe(true);

      resolvePrepare({
        ok: true,
        sessionId: c.last('task.ack')!.payload.sessionId!,
        path: path.join(WS_DIR, '.cindy-worktrees', 'late-stop'),
        cleanup: lateCleanup,
      });
      await vi.advanceTimersByTimeAsync(0);

      expect(lateCleanup).toHaveBeenCalledTimes(1);
      expect(fr.calls).toHaveLength(0);
      expect(bindings.get('conn-1', 'feishu:topic:stop')).toBeNull();
      expect(c.last('turn.end')?.payload).toMatchObject({
        requestId: 'r-stop',
        status: 'cancelled',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('首条消息 ack 后等待 worktree 期间同 key 续发会复用排队；首条被取消时排队消息接管新建', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      let calls = 0;
      let resolveFirst!: (res: PrepareWorktreeResult) => void;
      const { d } = makeDispatcher({
        runner: fr.runner,
        prepareWorktreeAckWaitMs: 10,
        prepareWorktree: async (_dir, options) => {
          calls += 1;
          if (calls === 1) {
            return new Promise<PrepareWorktreeResult>((resolve) => {
              resolveFirst = resolve;
            });
          }
          return {
            ok: true,
            sessionId: options!.sessionId!,
            path: path.join(WS_DIR, '.cindy-worktrees', 'promoted-wt'),
            cleanup: async () => {},
          };
        },
      });
      const c = collector();

      d.handleDispatch(
        'conn-1',
        dispatch({ requestId: 'r-first', externalKey: 'feishu:topic:q1', prompt: 'first' }),
        c.send,
      );
      await vi.advanceTimersByTimeAsync(15);
      const sessionId = c.last('task.ack')!.payload.sessionId!;

      d.handleDispatch(
        'conn-1',
        dispatch({ requestId: 'r-second', externalKey: 'feishu:topic:q1', prompt: 'second' }),
        c.send,
      );
      await vi.advanceTimersByTimeAsync(0);
      expect(c.last('task.ack')?.payload).toMatchObject({
        requestId: 'r-second',
        result: 'queued',
        sessionId,
      });

      d.cancel('conn-1', 'r-first');
      resolveFirst({ ok: false, message: 'Worktree creation aborted' });
      await vi.advanceTimersByTimeAsync(0);

      expect(c.ofType('turn.end')[0]?.payload).toMatchObject({
        requestId: 'r-first',
        status: 'cancelled',
      });
      expect(fr.calls).toHaveLength(1);
      expect(fr.calls[0]).toMatchObject({
        isNew: true,
        sessionId,
        workingDir: path.join(WS_DIR, '.cindy-worktrees', 'promoted-wt'),
        prompt: 'second',
      });
      fr.finish();
    } finally {
      vi.useRealTimers();
    }
  });

  it('不同仓库的 worktree 预建互不队头阻塞', async () => {
    const repoB = path.resolve('/repos/other-fast-repo');
    const config = {
      ...CONFIG,
      workspaces: { xdmaker: WS_DIR, fast: repoB },
    };
    const fr = fakeRunner();
    let releaseRepoA!: () => void;
    const { d } = makeDispatcher({
      runner: fr.runner,
      config,
      prepareWorktree: async (dir, options) => {
        if (dir === WS_DIR) {
          await new Promise<void>((resolve) => {
            releaseRepoA = resolve;
          });
        }
        return {
          ok: true,
          sessionId: options?.sessionId ?? 'wt-fast',
          path: path.join(dir, '.cindy-worktrees', 'wt'),
          cleanup: async () => {},
        };
      },
    });
    const c = collector();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r-a', externalKey: 'feishu:topic:a', workspace: 'xdmaker' }),
      c.send,
    );
    await tick();

    d.handleDispatch(
      'conn-1',
      dispatch({ requestId: 'r-b', externalKey: 'feishu:topic:b', workspace: 'fast' }),
      c.send,
    );
    await tick();

    expect(c.ofType('task.ack').map((frame) => frame.payload.requestId)).toEqual(['r-b']);
    expect(fr.calls).toHaveLength(1);
    expect(fr.calls[0]?.workingDir).toBe(path.join(repoB, '.cindy-worktrees', 'wt'));

    releaseRepoA();
    await tick();
    expect(c.ofType('task.ack').map((frame) => frame.payload.requestId)).toEqual(['r-b', 'r-a']);
    fr.finish();
    fr.finish();
  });

  it('ack 后等待 worktree 期间 deactivateAccount 会中止创建、回收晚到 worktree 并干净 drain', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const lateCleanup = vi.fn(async () => {});
      let seenSignal: AbortSignal | undefined;
      let resolvePrepare!: (res: PrepareWorktreeResult) => void;
      const { d } = makeDispatcher({
        runner: fr.runner,
        prepareWorktreeAckWaitMs: 10,
        prepareWorktree: async (_dir, options) => {
          seenSignal = options?.signal;
          return new Promise<PrepareWorktreeResult>((resolve) => {
            resolvePrepare = resolve;
          });
        },
      });
      const c = collector();

      d.handleDispatch('conn-1', dispatch({ requestId: 'r-deact-post', externalKey: 'feishu:topic:d2' }), c.send);
      await vi.advanceTimersByTimeAsync(15);
      expect(c.last('task.ack')?.payload.result).toBe('accepted');

      const draining = d.deactivateAccount();
      expect(seenSignal?.aborted).toBe(true);
      resolvePrepare({
        ok: true,
        sessionId: c.last('task.ack')!.payload.sessionId!,
        path: path.join(WS_DIR, '.cindy-worktrees', 'late-deact'),
        cleanup: lateCleanup,
      });
      await draining;

      expect(lateCleanup).toHaveBeenCalledTimes(1);
      expect(fr.calls).toHaveLength(0);
    } finally {
      vi.useRealTimers();
    }
  });
});

describe('task.cancel(/stop)', () => {
  it('排队中的任务: 摘除并立即回 turn.end(cancelled)', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.handleDispatch('conn-1', dispatch({ requestId: 'r1', externalKey: 'slack:C1:a' }), c.send);
    await tick();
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
    expect(() => d.cancel('conn-1', 'r1')).not.toThrow();
    expect(() => d.cancel('conn-1', 'nope')).not.toThrow();
    expect(c.ofType('turn.end')).toHaveLength(1);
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
    sessions[sessionId] = { workingDir: path.resolve('/repos/elsewhere'), usable: true };

    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    expect(archived).toEqual([]);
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
    d.handleSessionArchive('conn-1', 'slack:dm:U1:g1');
    await tick();
    expect(archiveCalls).toEqual([]);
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

    d.handleInteractionDecision('conn-1', {
      requestId: 'req-1',
      interactionId: 'int-1',
      buttonId: 'ask:0',
    });
    expect(resolved).toEqual([{ interactionId: 'int-1', buttonId: 'ask:0' }]);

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

  describe('断线期间没发出去的审批卡片', () => {
    const CARD = {
      interactionId: 'int-1',
      kind: 'permission',
      title: '🔐 权限请求: Bash',
      body: '工具: `Bash`',
      buttons: [{ id: 'perm:allow', label: '允许一次', style: 'primary' as const }],
    };

    async function runningTask(payload = dispatch(), features?: string[]) {
      const { d, fr } = makeDispatcher({ abortSession: async () => {} });
      const c = collector();
      d.onConnected('conn-1', c.send, features);
      d.handleDispatch('conn-1', payload, c.send);
      await tick();
      return { d, fr, c, req: fr.calls[0] };
    }

    function reconnect(d: ReturnType<typeof makeDispatcher>['d'], features?: string[]) {
      const next = collector();
      d.onConnected('conn-1', next.send, features);
      return next;
    }

    it('重连后补发一次, 再断再连不重发, 收口照常发 interaction.cancel', async () => {
      const { d, fr, c, req } = await runningTask();
      d.onDisconnected('conn-1');
      req.onInteraction!(CARD);
      expect(c.ofType('interaction.request')).toHaveLength(0);

      const second = reconnect(d);
      expect(second.ofType('interaction.request').map((m) => m.payload)).toEqual([
        { requestId: 'req-1', ...CARD },
      ]);
      d.onDisconnected('conn-1');
      const third = reconnect(d);
      expect(third.ofType('interaction.request')).toHaveLength(0);
      req.onInteractionCancel!('int-1', '等待超时');
      expect(third.ofType('interaction.cancel')).toHaveLength(1);
      fr.finish();
      await tick();
    });

    it('连断两次才连稳: 发送失败的卡片继续保留, 总共只送达一张', async () => {
      const { d, c, req } = await runningTask();
      c.setOnline(false);
      req.onInteraction!(CARD);
      d.onDisconnected('conn-1');
      d.onConnected('conn-1', () => false);
      d.onDisconnected('conn-1');
      const next = reconnect(d);
      d.onConnected('conn-1', next.send);
      expect(next.ofType('interaction.request')).toHaveLength(1);
      expect(c.ofType('interaction.request')).toHaveLength(0);
    });

    it('连接正常时已送达的卡片, 重连后不再发', async () => {
      const { d, c, req } = await runningTask();
      req.onInteraction!(CARD);
      expect(c.ofType('interaction.request')).toHaveLength(1);
      d.onDisconnected('conn-1');
      expect(reconnect(d).ofType('interaction.request')).toHaveLength(0);
    });

    it.each(['已处理或超时', '任务取消', '任务结束', '换账号', '停用或解绑连接', '停用后才产生'])(
      '%s: 重连后不补发',
      async (reason) => {
        const { d, fr, req } = await runningTask();
        if (reason === '停用后才产生') d.onDisconnected('conn-1', true);
        else d.onDisconnected('conn-1');
        req.onInteraction!(CARD);
        if (reason === '已处理或超时') req.onInteractionCancel!('int-1', '已处理');
        if (reason === '任务取消') d.cancel('conn-1', 'req-1');
        if (reason === '任务结束') {
          fr.finish();
          await tick();
        }
        if (reason === '换账号') {
          const drained = d.deactivateAccount();
          fr.finish();
          await drained;
          d.activateAccount();
        }
        if (reason === '停用或解绑连接') d.onDisconnected('conn-1', true);
        const next = reconnect(d);
        await tick();
        expect(next.ofType('interaction.request')).toHaveLength(0);
        expect(next.ofType('interaction.cancel')).toHaveLength(0);
      },
    );

    it('Telegram 协商卡片: 离线产生的补发一张; 已发出但结果不明的不补发', async () => {
      const features = [HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_CARD_OPS];
      const { d, c, req } = await runningTask(telegramDispatch(), features);
      const cards = (sent: HookMessage[]) =>
        sent.filter((m) => m.type === 'interaction.request'
          || (m.type === 'msg.op' && m.payload.purpose === 'interaction-card'));
      req.onInteraction!({ ...CARD, interactionId: 'int-unknown' });
      await tick();
      expect(cards(c.sent)).toHaveLength(1);
      d.onDisconnected('conn-1');
      req.onInteraction!(CARD);
      await tick(30);
      const next = reconnect(d, features);
      await tick(30);
      expect(cards(next.sent).map((m) => (m.payload as { interactionId?: string }).interactionId)).toEqual(['int-1']);
    });

    const question = (requestId: string) => ({ kind: 'ask_user_question' as const, requestId,
      questions: [{ question: 'Which format?', options: [{ label: 'PDF' }] }] });

    it.each(['slack', 'feishu', 'telegram'])('%s 提问: 断两次后补发一张且可回答, 已在电脑端回答的不补发', async (im) => {
      const features = im === 'telegram'
        ? [HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_QUESTION_OPS] : [HOOK_FEATURE_IM_QUESTIONS];
      const { d, c, req } = await runningTask(
        im === 'telegram' ? telegramDispatch() : dispatch({ source: { im } }), features);
      const shown = (sent: HookMessage[]) => sent.flatMap((m) => {
        if (m.type === 'interaction.request') return [{ id: m.payload.interactionId, button: m.payload.buttons[0].id }];
        if (m.type !== 'msg.op' || m.payload.purpose !== 'turn-notice') return [];
        const action = m.payload.action as { buttons: { token: string }[][] };
        return [{ id: m.payload.interactionId!, button: action.buttons[0][0].token }];
      });
      const answer = vi.fn();
      let settleAnswered!: (value: import('@cindy/maker-core').InteractionDecision) => void;
      d.onDisconnected('conn-1');
      void req.onQuestion!(question('q-open'), { answer, settled: new Promise(() => {}) }).catch(() => undefined);
      void req.onQuestion!(question('q-answered'), { answer: vi.fn(),
        settled: new Promise((resolve) => { settleAnswered = resolve; }) }).catch(() => undefined);
      await tick();
      settleAnswered({ kind: 'ask_user_question', answers: { 'Which format?': 'PDF' } });
      await tick();
      d.onDisconnected('conn-1');
      const next = reconnect(d, features);
      await tick(30);
      expect(shown(c.sent)).toHaveLength(0);
      expect(shown(next.sent)).toHaveLength(1);
      expect(next.ofType('interaction.cancel')).toHaveLength(0);
      const [card] = shown(next.sent);
      d.handleInteractionDecision('conn-1', { requestId: 'req-1', interactionId: card.id, buttonId: card.button });
      await tick();
      expect(answer).toHaveBeenCalledWith({ kind: 'ask_user_question', answers: { 'Which format?': 'PDF' } });
      d.onDisconnected('conn-1');
      const last = reconnect(d, features);
      await tick(30);
      expect(shown(last.sent)).toHaveLength(0);
    });

    it.each(['停用后重新启用', '换账号', '任务取消'])('提问 %s: 重连后不补发', async (reason) => {
      const features = [HOOK_FEATURE_IM_QUESTIONS];
      const { d, fr, req } = await runningTask(dispatch({ source: { im: 'slack' } }), features);
      d.onDisconnected('conn-1');
      void req.onQuestion!(question('q-1'), { answer: vi.fn(), settled: new Promise(() => {}) }).catch(() => undefined);
      await tick();
      if (reason === '停用后重新启用') d.onDisconnected('conn-1', true);
      if (reason === '任务取消') d.cancel('conn-1', 'req-1');
      if (reason === '换账号') {
        const drained = d.deactivateAccount();
        fr.finish();
        await drained;
        d.activateAccount();
      }
      const next = reconnect(d, features);
      await tick(30);
      expect(next.ofType('interaction.request')).toHaveLength(0);
    });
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
      intervene: (sessionId: string) => {
        for (const l of [...interveners]) l(sessionId);
      },
      fire: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...retryListeners]) l(sessionId, clientId);
      },
      dispatchTurn: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...dispatchListeners]) l(sessionId, clientId);
      },
      undispatchTurn: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...undispatchListeners]) l(sessionId, clientId);
      },
      retry: (sessionId: string, clientId = DEFAULT_RETRY_CLIENT_ID) => {
        for (const l of [...retryListeners]) l(sessionId, clientId);
        for (const l of [...dispatchListeners]) l(sessionId, clientId);
      },
      listenerCount: () => retryListeners.size,
    };
  }

  const DEFAULT_RETRY_CLIENT_ID = 'retry-client-id';

  const REOPEN_FEATURES = [HOOK_FEATURE_TURN_REOPEN];

  async function failOneTask(opts?: {
    features?: readonly string[];
    dispatchOverrides?: Partial<TaskDispatchPayload>;
  }) {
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
    d.handleDispatch('conn-1', dispatch(opts?.dispatchOverrides), c.send);
    await tick();
    const sessionId = c.last('task.ack')!.payload.sessionId!;
    cr.finish({ status: 'error', finalText: '', errorMessage: 'boom' });
    await tick();
    expect(c.last('turn.end')!.payload.status).toBe('error');
    return { cr, sig, c, d, sessionId };
  }

  it('续跑信号 -> turn.reopen(新 requestId + reopenOf) -> 进度与结果都走新 id', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();

    sig.fire(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);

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
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === 'req-1')).toHaveLength(1);
  });

  it.each([true, false])('官方飞书续跑保留 Markdown 兼容帧并按协商显示计划面板 (%s)', async (negotiated) => {
    vi.useFakeTimers();
    try {
      const { cr, sig, c, d, sessionId } = await failOneTask({
        features: [...REOPEN_FEATURES, HOOK_FEATURE_MESSAGE_OPS, ...(negotiated ? ['feishu-progress-ops-v1'] : [])],
        dispatchOverrides: { externalKey: 'feishu:dm:cli_app:ou_user:g1', source: { im: 'feishu' } },
      });
      sig.retry(sessionId);
      await tick();
      const { requestId } = c.last('turn.reopen')!.payload;
      const watch = cr.latest();
      const textWithoutPlan = '⚙️ 工作中 · 1 项 · 3s\n> ▸ 读取 a.ts';
      const plan = {
        title: '0/1 · 执行核对',
        items: [{ content: '执行核对', status: 'in_progress' as const }],
      };
      const text = '**0/1 · 执行核对**\n◉ **执行核对**\n\n---\n' + textWithoutPlan;
      const progressOps = () => c.ofType('msg.op').filter((op) =>
        op.payload.requestId === requestId && op.payload.purpose === 'turn-progress',
      );
      const cardElements = (action: ReturnType<typeof progressOps>[number]['payload']['action']) => {
        if (action.kind !== 'send' && action.kind !== 'edit') throw new Error('expected a card action');
        return (JSON.parse(action.text) as {
          body: { elements: Array<{ tag: string; expanded?: boolean; content?: string }> };
        }).body.elements;
      };

      watch.onProgress(text, { textWithoutPlan, plan });
      expect(c.last('turn.progress')?.payload).toEqual({ requestId, text });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(progressOps()).toHaveLength(negotiated ? 1 : 0);
      if (negotiated) {
        const [first] = progressOps();
        expect(first.payload.action.kind).toBe('send');
        expect(cardElements(first.payload.action)).toEqual([
          expect.objectContaining({ tag: 'collapsible_panel', expanded: true }),
          expect.objectContaining({ tag: 'markdown', content: textWithoutPlan }),
        ]);
        d.onMessageOpResult({ opId: first.payload.opId, ok: true, messageId: '700' });
        await tick();
      }

      watch.onProgress(textWithoutPlan, { textWithoutPlan, plan: null });
      expect(c.last('turn.progress')?.payload).toEqual({ requestId, text: textWithoutPlan });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(progressOps()).toHaveLength(negotiated ? 2 : 0);
      if (negotiated) {
        const [, edit] = progressOps();
        expect(edit.payload.action.kind).toBe('edit');
        expect(cardElements(edit.payload.action)).toEqual([
          expect.objectContaining({ tag: 'markdown', content: textWithoutPlan }),
        ]);
        d.onMessageOpResult({ opId: edit.payload.opId, ok: true, messageId: '700' });
      }
      watch.onSettling?.();
      watch.onProgress(text, { textWithoutPlan, plan });
      expect(c.ofType('turn.progress')).toHaveLength(2);
      watch.onEnd({ status: 'ok', finalText: '核对完成', errorMessage: null, durationMs: 1 });
      await tick();
      expect(c.last('turn.end')?.payload.requestId).toBe(requestId);
    } finally {
      vi.useRealTimers();
    }
  });

  it('official Telegram continuation removes a plan-only frame through the negotiated carrier', async () => {
    vi.useFakeTimers();
    try {
      const { cr, sig, c, d, sessionId } = await failOneTask({
        features: [...REOPEN_FEATURES, HOOK_FEATURE_MESSAGE_OPS, HOOK_FEATURE_TELEGRAM_PROGRESS_OPS],
        dispatchOverrides: { externalKey: 'telegram:dm:bot:user:g0', source: { im: 'telegram' } },
      });
      sig.retry(sessionId);
      await tick();
      const { requestId } = c.last('turn.reopen')!.payload;
      const watch = cr.latest();
      const plan = {
        title: '检查文件',
        items: [{ content: '检查文件', status: 'in_progress' as const }],
      };
      const progressOps = () => c.ofType('msg.op').filter((op) =>
        op.payload.requestId === requestId && op.payload.purpose === 'turn-progress',
      );
      watch.onProgress('检查文件', { textWithoutPlan: '', plan });
      await vi.advanceTimersByTimeAsync(1_500);
      const [first] = progressOps();
      expect(first.payload.action).toMatchObject({ kind: 'send', text: '检查文件' });
      d.onMessageOpResult({ opId: first.payload.opId, ok: true, messageId: '701' });
      await tick();

      watch.onProgress('', { textWithoutPlan: '', plan: null });
      expect(c.last('turn.progress')?.payload).toEqual({ requestId, text: '' });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(progressOps()).toHaveLength(2);
      const [, edit] = progressOps();
      expect(edit.payload.action).toMatchObject({ kind: 'edit', messageId: '701', text: '…' });
      d.onMessageOpResult({ opId: edit.payload.opId, ok: true, messageId: '701' });
      await tick();
      watch.onSettling?.();
      watch.onProgress('迟到计划', { textWithoutPlan: '', plan });
      await vi.advanceTimersByTimeAsync(1_500);
      expect(progressOps()).toHaveLength(2);
      watch.onEnd({ status: 'ok', finalText: '', errorMessage: null, durationMs: 1 });
      await tick();
    } finally {
      vi.useRealTimers();
    }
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
      { status: 'error' as const, finalText: '', errorMessage: 'x' },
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
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(cr.cancels).toEqual([0]);

    cr.finish({ status: 'error', finalText: '', errorMessage: 'again' });
    await tick();
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(2);
    expect(c.ofType('turn.reopen').at(-1)!.payload.reopenOf).toBe('req-2');
  });

  it('接管导致的撤销不留新记账(否则续跑会把用户带回一条过期消息)', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    sig.retry(sessionId);
    await tick();

    d.handleDispatch('conn-1', dispatch({ requestId: 'req-2' }), c.send);
    await tick();
    expect(cr.cancels).toEqual([0]);

    cr.finish({ status: 'ok', finalText: '这次好了', errorMessage: null });
    await tick();
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('目标那条消息始终没能 dispatch -> 不发任何帧, 记账还回去让下次重试还能接上', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);

    sig.undispatchTurn(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(0);
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId !== 'req-1')).toHaveLength(0);

    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('新任务接管导致的撤销不还记账(那条消息线已交给别人)', async () => {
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

    d.onDisconnected('conn-1');
    cr.latest().onEnd({ status: 'error', finalText: '', errorMessage: '又崩了', durationMs: 3 });
    await tick();
    expect(c.ofType('turn.end')).toHaveLength(endsBefore);

    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    await tick();
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === reopened)).toHaveLength(0);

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
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();

    sig.dispatchTurn(sessionId, 'some-unrelated-client-id');
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);

    sig.dispatchTurn(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('会话正忙也不再是拒绝理由(归属由 clientId 保证, 不靠忙闲快照)', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    cr.busy.add(sessionId);
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('断连后能力快照即失效 -> 不再为这条连接白挂观察器', async () => {
    const { cr, sig, d, sessionId } = await failOneTask();
    d.onDisconnected('conn-1');
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
  });

  it('已认领的续跑轮在其连接断开时被撤掉 -> 重连后不再用 stale id 发帧', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    const reopened = c.last('turn.reopen')!.payload.requestId;
    expect(cr.cancels).toHaveLength(0);

    d.onDisconnected('conn-1');
    expect(cr.cancels).toHaveLength(1);

    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    cr.latest().onProgress('迟到的进度');
    cr.latest().onEnd({ status: 'error', finalText: '', errorMessage: '又崩了', durationMs: 3 });
    await tick();
    expect(c.ofType('turn.progress').filter((m) => m.payload.requestId === reopened)).toHaveLength(
      0,
    );
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === reopened)).toHaveLength(0);

    const reopensBefore = c.ofType('turn.reopen').length;
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(reopensBefore);
  });

  it('中间跑过无关的桌面 turn -> 记账作废, 之后的重试不再改写渠道原消息', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.intervene(sessionId);
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('续跑本身的原文重发不会自我作废(信号先于发送事务)', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);

    sig.intervene(sessionId);
    cr.latest().onProgress('干活中');
    await tick();
    expect(c.ofType('turn.progress')).toHaveLength(1);
  });

  it('还在等 dispatch 时来了无关消息 -> 意图作废, 之后那条 dispatch 也不再接上', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();

    sig.intervene(sessionId);
    await tick();
    sig.dispatchTurn(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('意图死在落库之前 -> 记账留着, 用户再点一次仍然接得上', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.fire(sessionId, 'client-blocked');
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);

    sig.retry(sessionId, 'client-second');
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('失败登记之前就进队的无关消息 -> 它 dispatch 时作废记账', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.dispatchTurn(sessionId, 'unrelated-client');
    await tick();

    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(0);
    expect(c.ofType('turn.reopen')).toHaveLength(0);
  });

  it('已认领的那一轮被别的 dispatch 顶掉 -> 就地收口, 不挂到硬超时', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    const reopened = c.ofType('turn.reopen')[0]?.payload.requestId;
    expect(reopened).toBeTruthy();

    sig.dispatchTurn(sessionId, 'unrelated-client');
    await tick();
    expect(cr.cancels).toHaveLength(1);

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

    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('claim 帧发不出去 -> 撤观察、留记账, 且一帧都不带这个未认领的 requestId 出去', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    c.setOnline(false);
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(0);
    expect(cr.cancels).toContain(0);

    c.setOnline(true);
    sig.retry(sessionId, 'retry-client-2');
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('附件收集期间排在后面的桌面消息 dispatch -> 不算顶替, 成功结果照样如实收口', async () => {
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
    const reopened = c.last('turn.reopen')!.payload.requestId;

    cr.watches[0]!.onSettling?.();
    sig.dispatchTurn(sessionId, 'queued-after-client');
    await tick();
    expect(cr.cancels).toHaveLength(0);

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

    d.onDisconnected('conn-1');
    cr.finish({ status: 'error', finalText: '', errorMessage: 'boom' });
    await tick();

    d.onConnected('conn-1', c.send, REOPEN_FEATURES);
    await tick();
    expect(c.last('turn.end')!.payload.status).toBe('error');

    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);
    expect(c.ofType('turn.reopen')).toHaveLength(1);
  });

  it('迟到的收口只删自己那一轮, 不把后来注册的那一轮从表里抹掉', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(cr.watches).toHaveLength(1);

    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-take-over', prompt: '新任务' }), c.send);
    await tick();
    expect(cr.cancels).toContain(0);
    cr.finish({ status: 'error', finalText: '', errorMessage: '又失败了' });
    await tick();

    sig.retry(sessionId, 'retry-client-2');
    await tick();
    expect(cr.watches).toHaveLength(2);

    cr.watches[0]!.onEnd({
      status: 'ok',
      finalText: '早先那轮的结果',
      errorMessage: null,
      durationMs: 9,
    });
    await tick();

    d.onDisconnected('conn-1');
    expect(cr.cancels).toContain(1);
  });

  it('新 hook 任务接管时清掉在等的意图(迟到的重试不能改写已过期的消息)', async () => {
    const { cr, sig, c, d, sessionId } = await failOneTask();
    sig.fire(sessionId);
    await tick();

    cr.sessions[sessionId] = { workingDir: WS_DIR, usable: true };
    d.handleDispatch('conn-1', dispatch({ requestId: 'req-take-over', prompt: '新任务' }), c.send);
    await tick();
    cr.finish({ status: 'error', finalText: '', errorMessage: '又失败了' });
    await tick();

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
    const { cr, sig, c, sessionId } = await failOneTask();
    sig.retry(sessionId);
    await tick();
    expect(c.ofType('turn.reopen')).toHaveLength(1);
    expect(cr.cancels).toHaveLength(0);

    const reopened = c.last('turn.reopen')!.payload.requestId;
    sig.undispatchTurn(sessionId);
    await tick();
    expect(cr.cancels).toHaveLength(1);

    cr.latest().onEnd({
      status: 'error',
      finalText: '',
      errorMessage: 'hook continuation cancelled',
      durationMs: 1,
    });
    await tick();
    expect(c.ofType('turn.end').filter((m) => m.payload.requestId === reopened)).toHaveLength(1);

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
    d.setEmojiReactionsMode('minimal');

    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'first' }), c.send);
    await tick();
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'queued-one' }), c.send);
    await tick();

    expect(c.last('task.ack')?.payload).toMatchObject({ result: 'queued' });
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/), '👀']);
  });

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
    d.setEmojiReactionsMode('minimal');

    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'running' }), c.send);
    await tick();
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'to-cancel' }), c.send);
    await tick();
    d.cancel('conn-1', 'to-cancel');
    await tick();

    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/), '👀', '']);
  });

  it('账号停用: 已打 👀 而终态没人发的任务, 停用时撤销那个 👀', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'running' }), c.send);
    await tick();
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'queued' }), c.send);
    await tick();
    expect(reactionEmojis(c.sent)).toEqual(['👀', expect.stringMatching(/^(🤔|🤓|✍)$/), '👀']);

    const draining = d.deactivateAccount();
    await tick();
    const after = reactionEmojis(c.sent).slice(3);
    expect(after).toEqual(['', '']);

    fr.finish({ status: 'ok' });
    await draining;
  });

  it('断线时的终态表情进待补发队列, 重连后补上', async () => {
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
    d.onConnected('conn-1', c.send);
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'no-cap' }), c.send);
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);
  });

  it('server 没下发触发消息 id → 跳过, 不猜一个 id', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.setEmojiReactionsMode('minimal');
    d.handleDispatch('conn-1', dispatch({ requestId: 'no-trigger' }), c.send);
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);
  });

  it('档位还没 hydrate → 一帧不发, 不拿基线先斩后奏', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = collector();
    d.onConnected('conn-1', c.send, [HOOK_FEATURE_MESSAGE_OPS]);
    d.handleDispatch('conn-1', telegramDispatch({ requestId: 'not-hydrated' }), c.send);
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);

    fr.finish({ status: 'ok' });
    await tick();
    expect(c.sent.filter((m) => m.type === 'msg.op')).toHaveLength(0);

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

  it('官方飞书进度带 plan 元数据时在 msg.op 卡片里拆成独立展开面板，turn.progress 仍带完整 Markdown', async () => {
    vi.useFakeTimers();
    try {
      const fr = fakeRunner();
      const { d } = makeDispatcher({ runner: fr.runner });
      const c = collector();
      d.onConnected('conn-1', c.send, [
        HOOK_FEATURE_MESSAGE_OPS,
        'feishu-progress-ops-v1',
        'feishu-final-ops-v1',
      ]);
      d.handleDispatch(
        'conn-1',
        dispatch({
          externalKey: 'feishu:dm:cli_app:ou_user:g1',
          source: { im: 'feishu' },
        }),
        c.send,
      );
      await tick();
      const plan = {
        title: '1/2 · 执行核对',
        items: [
          { content: '准备环境', status: 'completed' as const },
          { content: '执行核对', status: 'in_progress' as const },
        ],
      };
      fr.calls[0].onProgress!(
        '**1/2 · 执行核对**\n☑ 准备环境\n◉ **执行核对**\n\n---\n⚙️ 工作中 · 1 项 · 3s\n> ▸ 读取 a.ts',
        {
          textWithoutPlan: '⚙️ 工作中 · 1 项 · 3s\n> ▸ 读取 a.ts',
          plan,
        },
      );
      expect(c.ofType('turn.progress')[0]?.payload.text).toContain('☑ 准备环境');
      await vi.advanceTimersByTimeAsync(1_500);

      const [op] = progressOps(c.sent);
      expect(op).toBeDefined();
      const action = op!.payload.action as { kind: 'send'; text: string };
      const card = JSON.parse(action.text) as { body: { elements: Array<{ tag: string; expanded?: boolean; content?: string }> } };
      expect(card.body.elements.map((el) => el.tag)).toEqual(['collapsible_panel', 'markdown']);
      expect(card.body.elements[0]?.expanded).toBe(true);
      expect(card.body.elements[1]?.content).toBe('⚙️ 工作中 · 1 项 · 3s\n> ▸ 读取 a.ts');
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

  it('官方飞书仅有计划时也通过 dispatcher 终稿门禁', async () => {
    const fr = fakeRunner();
    const { d } = makeDispatcher({ runner: fr.runner });
    const c = respondingCollector(d, () => ({}));
    d.onConnected('conn-1', c.send, ['msg-op-v1', 'feishu-progress-ops-v1', 'feishu-final-ops-v1']);
    d.handleDispatch(
      'conn-1',
      dispatch({ externalKey: 'feishu:dm:cli_app:ou_alice:g1', source: { im: 'feishu' } }),
      c.send,
    );
    await tick();
    fr.finish({
      finalText: '',
      process: {
        title: '过程记录 · 1/1 · 1 项 · 1s',
        lines: [],
        plan: { title: '1/1 · 计划步骤', items: [{ content: '计划步骤', status: 'pending' }] },
      },
    });
    await tick(40);

    expect(ops(c.sent, 'turn-final')).toHaveLength(1);
    expect(c.last('turn.end')!.payload.clientFinal).toEqual({ complete: true });
  });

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
      await vi.advanceTimersByTimeAsync(3 * 31_000)
      await tick(20);
      const end = c.last('turn.end')!.payload;
      expect(end.clientFinal).toEqual({ complete: false });
    } finally {
      vi.useRealTimers();
    }
  });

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

      await vi.advanceTimersByTimeAsync(3 * 31_000)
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
  it.each(['telegram', 'feishu', 'discord', 'wecom', 'dingtalk', 'taptap', 'slack'] as const)(
    'routes a %s dispatch to the companion lane of that channel',
    async (provider) => {
      const config = { ...CONFIG, id: `account:${provider}`, workspaces: {}, companionBotId: 'bot-one' };
      const fake = fakeRunner();
      const out = collector();
      const resolver = vi.fn(async () => ({ sessionId: 'companion-lane', workingDir: '/companion/home' }));
      const dispatcher = createHookDispatcher({ getConnection: () => config, bindings: memoryBindings(),
        runner: fake.runner, resolveCompanionTarget: resolver, log: noopLog });
      dispatcher.handleDispatch(config.id, dispatch({
        externalKey: `${provider}:dm:principal`, source: { im: provider },
        ...(provider === 'slack' ? { workspace: 'chat', sessionId: null } : {}),
      }), out.send);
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

describe('durable Hook input', () => {
  it('does not acknowledge or invoke the runner before durable binding and claim', async () => {
    const { d, fr } = makeDispatcher();
    const c = collector();
    let finishBind!: (value: boolean) => void;
    let finishClaim!: (value: boolean) => void;
    const ticket = {
      phase: 'pending' as const,
      bindTarget: vi.fn(() => new Promise<boolean>(resolve => { finishBind = resolve; })),
      claim: vi.fn(() => new Promise<boolean>(resolve => { finishClaim = resolve; })),
      settle: vi.fn(async () => true),
    };
    try {
      d.handleDispatch('conn-1', dispatch({ requestId: 'durable-input' }), c.send, undefined, undefined, ticket);
      await tick(40);
      expect(ticket.bindTarget).toHaveBeenCalledOnce();
      expect(c.last('task.ack')).toBeNull();
      expect(fr.calls).toHaveLength(0);
      finishBind(true);
      await tick(40);
      expect(c.last('task.ack')?.payload.result).toBe('accepted');
      expect(ticket.claim).toHaveBeenCalledOnce();
      expect(fr.calls).toHaveLength(0);
      finishClaim(true);
      await tick(40);
      expect(fr.calls).toHaveLength(1);
      fr.finish();
      await tick(40);
      expect(ticket.settle).toHaveBeenCalledOnce();
    } finally { d.dispose(); }
  });

  it('requeues an unstarted claim when the terminal seal loses authorization', async () => {
    const { d, fr } = makeDispatcher();
    const c = collector();
    const ticket = {
      phase: 'pending' as const, inputClientId: 'durable-client',
      bindTarget: vi.fn(async () => true), claim: vi.fn(async () => true), settle: vi.fn(async () => true),
      needsSeal: true, sealClaim: vi.fn(async () => false), requeueUnstarted: vi.fn(async () => true),
    };
    try {
      d.handleDispatch('conn-1', dispatch({ requestId: 'unstarted-requeue' }), c.send, undefined, undefined, ticket);
      await tick(40);
      expect(fr.calls).toHaveLength(1);
      fr.finish({ status: 'error', errorMessage: 'provider startup failed' });
      await tick(40);
      expect(ticket.requeueUnstarted).toHaveBeenCalledOnce();
      expect(ticket.settle).not.toHaveBeenCalled();
    } finally { d.dispose(); }
  });

  it('does not redirect a recovered message when its task binding changed', async () => {
    const { d, fr, bindings } = makeDispatcher();
    const payload = dispatch({ requestId: 'old-target', sessionId: 'old-task' });
    bindings.set('conn-1', payload.externalKey, 'replacement-task');
    const c = collector();
    const ticket = {
      phase: 'pending' as const, expectedTarget: { sessionId: 'old-task', isNew: false },
      bindTarget: vi.fn(async () => true), claim: vi.fn(async () => true), settle: vi.fn(async () => true),
    };
    try {
      d.handleDispatch('conn-1', payload, c.send, undefined, undefined, ticket);
      await tick(40);
      expect(c.last('task.ack')?.payload).toMatchObject({ result: 'rejected', reason: 'session_not_found' });
      expect(bindings.get('conn-1', payload.externalKey)).toBe('replacement-task');
      expect(fr.calls).toHaveLength(0);
      expect(ticket.claim).not.toHaveBeenCalled();
    } finally { d.dispose(); }
  });

  it('never executes a previously claimed input after restart without terminal proof', async () => {
    const { d, fr } = makeDispatcher();
    const c = collector();
    const ticket = { phase: 'claimed' as const, bindTarget: vi.fn(async () => true), claim: vi.fn(async () => true), settle: vi.fn(async () => true) };
    try {
      d.handleDispatch('conn-1', dispatch({ requestId: 'uncertain-input' }), c.send, undefined, undefined, ticket);
      await tick(30);
      expect(fr.calls).toHaveLength(0);
      expect(ticket.claim).not.toHaveBeenCalled();
      expect(c.last('task.ack')?.payload.result).toBe('rejected');
    } finally { d.dispose(); }
  });
});

describe('官方渠道交给伙伴但伙伴不能接活', () => {
  const MODEL_KEY = 'imBot.text.hook.dispatch.companionModelUnavailable';
  const companionPayload = (provider: string, source: Record<string, unknown> = {}) =>
    provider === 'telegram'
      ? telegramDispatch({ source: { im: 'telegram', triggerMessageId: '55', ...source } })
      : dispatch({ externalKey: `${provider}:dm:principal`, source: { im: provider, ...source } });
  const fromWire = (payload: TaskDispatchPayload): TaskDispatchPayload => {
    const parsed = parseHookMessage(serializeHookMessage(makeTaskDispatch(payload)));
    if (!parsed.ok || parsed.message.type !== 'task.dispatch') throw new Error('dispatch frame rejected');
    return parsed.message.payload;
  };
  function companionDispatcher(provider: string, failure: unknown, terminalLedger?: HookRequestLedger) {
    const fake = fakeRunner();
    const resolver = vi.fn(async () => { throw failure; });
    const config = { ...CONFIG, id: `account:${provider}`, workspaces: {}, companionBotId: 'bot-one' };
    const dispatcher = createHookDispatcher({ getConnection: () => config, bindings: memoryBindings(),
      runner: fake.runner, resolveCompanionTarget: resolver, terminalLedger, log: noopLog });
    return { dispatcher, fake, resolver, connectionId: config.id };
  }

  it.each(['slack', 'telegram', 'feishu', 'discord'])(
    '%s 先受理再以绑定用户的语言说明原因, 不带模型与会话标识',
    async (provider) => {
      const { dispatcher, fake, connectionId } = companionDispatcher(provider,
        new CompanionDispatchFailure('model-unavailable', 'Nova', new Error('codex 当前没有已连接的供应商提供模型 "byok-example/model-a"')));
      const out = collector();
      dispatcher.handleDispatch(connectionId, fromWire(companionPayload(provider, { ownerLocale: 'ja' })), out.send);
      await tick(30);
      expect(fake.calls).toHaveLength(0);
      expect(out.sent.map(m => m.type).filter(t => t !== 'msg.op')).toEqual(['task.ack', 'turn.end']);
      expect(out.last('task.ack')?.payload).toEqual({
        requestId: 'req-1', result: 'accepted', reason: null, sessionId: 'companion-unavailable:req-1', queuePosition: null,
      });
      const end = out.last('turn.end')?.payload;
      expect(end).toMatchObject({ requestId: 'req-1', sessionId: null, status: 'error', finalText: '' });
      expect(end?.errorMessage).toBe(imTextIn('ja', MODEL_KEY, { name: 'Nova' }));
      expect(end?.errorMessage).not.toBe(imTextIn('zh-CN', MODEL_KEY, { name: 'Nova' }));
      expect(end?.errorMessage).not.toMatch(/byok-example|model-a|companion-unavailable/);
      dispatcher.dispose();
    },
  );

  it.each([
    { reason: 'model-unavailable', name: 'Nova', ownerLocale: undefined, key: MODEL_KEY },
    { reason: 'no-model', name: 'Nova', ownerLocale: 'tlh', key: 'imBot.text.hook.dispatch.companionNoModel' },
    { reason: 'companion-unavailable', name: null, ownerLocale: 42, key: 'imBot.text.hook.dispatch.companionUnavailable' },
  ] as const)('$reason: 缺少或认不出 ownerLocale 时用主进程语言', async ({ reason, name, ownerLocale, key }) => {
    const { dispatcher, connectionId } = companionDispatcher('slack', new CompanionDispatchFailure(reason, name));
    const out = collector();
    const wire = ownerLocale === undefined ? companionPayload('slack') : companionPayload('slack', { ownerLocale });
    dispatcher.handleDispatch(connectionId, fromWire(wire), out.send);
    await tick(30);
    expect(out.last('turn.end')?.payload.errorMessage).toBe(imTextIn('zh-CN', key, { name }));
    dispatcher.dispose();
  });

  it.each([
    { provider: 'x', failure: new CompanionDispatchFailure('model-unavailable', 'Nova') },
    { provider: 'slack', failure: new Error('Companion workspace is unavailable') },
  ])('$provider 上的 $failure.message 仍拒单 invalid', async ({ provider, failure }) => {
    const { dispatcher, connectionId } = companionDispatcher(provider, failure);
    const out = collector();
    dispatcher.handleDispatch(connectionId, companionPayload(provider), out.send);
    await tick(30);
    expect(out.sent.map(m => m.type)).toEqual(['task.ack']);
    expect(out.last('task.ack')?.payload).toMatchObject({ result: 'rejected', reason: 'invalid', sessionId: null });
    dispatcher.dispose();
  });

  it('Telegram 表情从受理收尾为失败, 终态写入真实账本, 重启后带合成会话重投只回放终态', async () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'hook-companion-ledger-'));
    const openLedger = () => createHookRequestLedger({ filePath: path.join(directory, 'ledger.json'), log: noopLog });
    try {
      const first = companionDispatcher('telegram', new CompanionDispatchFailure('no-model', 'Nova'), openLedger());
      const out = collector();
      first.dispatcher.onConnected(first.connectionId, out.send, [HOOK_FEATURE_MESSAGE_OPS]);
      first.dispatcher.setEmojiReactionsMode('minimal');
      first.dispatcher.handleDispatch(first.connectionId, companionPayload('telegram'), out.send);
      await tick(30);
      expect(reactionEmojis(out.sent)).toEqual(['👀', '👎']);
      const ack = out.last('task.ack')!.payload;
      const end = out.last('turn.end')!.payload;
      expect(openLedger().get(first.connectionId, 'req-1')).toMatchObject({ ack, turnEnd: end, delivery: 'sent' });
      first.dispatcher.dispose();

      const second = companionDispatcher('telegram', new Error('must not resolve again'), openLedger());
      const replay = collector();
      second.dispatcher.handleDispatch(second.connectionId,
        fromWire({ ...companionPayload('telegram'), sessionId: ack.sessionId, workspace: null }), replay.send);
      await tick(30);
      expect(second.resolver).not.toHaveBeenCalled();
      expect(second.fake.calls).toHaveLength(0);
      expect(replay.sent.map(m => m.type)).toEqual(['task.ack', 'turn.end']);
      expect(replay.last('task.ack')?.payload).toEqual(ack);
      expect(replay.last('turn.end')?.payload).toEqual(end);
      expect(end).toMatchObject({ sessionId: null, status: 'error' });
      second.dispatcher.dispose();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it.each([
    { reason: 'no-model', name: 'Nova', ownerLocale: 'ja', key: 'imBot.text.hook.dispatch.companionNoModel' },
    { reason: 'companion-unavailable', name: null, ownerLocale: 'en', key: 'imBot.text.hook.dispatch.companionUnavailable' },
    { reason: 'model-unavailable', name: 'Nova', ownerLocale: 'ja', key: MODEL_KEY },
  ] as const)('Telegram /new 建任务遇到伙伴不能接活 ($reason) 也给出本地化说明, 不暴露内部原因', async ({ reason, name, ownerLocale, key }) => {
    const failure = reason === 'model-unavailable'
      ? new CompanionDispatchFailure(reason, name, new Error('codex 当前没有已连接的供应商提供模型 "byok-example/model-a"'))
      : new CompanionDispatchFailure(reason, name);
    const { dispatcher, resolver, connectionId } = companionDispatcher('telegram', failure);
    const error = await dispatcher.createSession(connectionId, {
      previousExternalKey: 'telegram:dm:bot:user:g1',
      externalKey: 'telegram:dm:bot:user:g2',
      workspace: 'xdmaker',
      source: { im: 'telegram', userText: '', ownerLocale },
    }).catch((err: unknown) => err);
    expect(resolver).toHaveBeenCalledTimes(1);
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toBe(imTextIn(ownerLocale, key, { name }));
    expect((error as Error).message).not.toMatch(/companion no-model|companion-unavailable|companion model-unavailable|byok-example|model-a/);
    dispatcher.dispose();
  });
});

describe('会话被其他来源占用时 hook 任务等待空闲而不报失败', () => {
  const LIVE = 'sess-live';
  const KEY = 'team-slack:C1:1.1';

  function liveSessionDispatcher(abortSession = vi.fn(async () => undefined)) {
    const bindings = memoryBindings();
    bindings.set('conn-1', KEY, LIVE);
    const fr = fakeRunner({ sessions: { [LIVE]: { workingDir: WS_DIR, usable: true } } });
    const { d } = makeDispatcher({ runner: fr.runner, bindings, abortSession });
    const c = collector();
    d.onConnected('conn-1', c.send);
    return { d, fr, c, abortSession };
  }

  it.each(['outcome', 'throw', 'persisted'] as const)(
    '发送前撞上 SESSION_RUNNING (%s) 不发 error turn.end，会话空闲后同一请求重跑一次',
    async (via) => {
      vi.useFakeTimers();
      const bindings = memoryBindings();
      bindings.set('conn-1', KEY, LIVE);
      const calls: HookRunRequest[] = [];
      let attempts = 0;
      const busy = new Set<string>();
      const runner: HookSessionRunner = {
        isBusy: (id) => busy.has(id),
        inspect: async () => ({ workingDir: WS_DIR, usable: true }),
        run: async (req) => {
          calls.push(req);
          attempts += 1;
          if (attempts === 1) {
            busy.add(LIVE);
            if (via === 'throw') {
              throw Object.assign(new Error(`SESSION_RUNNING: Session ${LIVE} is already running a turn`), {
                code: 'SESSION_RUNNING',
              });
            }
            if (via === 'persisted') return { ...sessionBusyBeforeDispatchOutcome(0), busyRetryInputId: 'input-1' };
            return sessionBusyBeforeDispatchOutcome(0);
          }
          return { status: 'ok', finalText: '接上了', errorMessage: null, durationMs: 1 };
        },
      };
      const { d } = makeDispatcher({ runner, bindings });
      const c = collector();
      const ticket = { phase: 'pending' as const, inputClientId: 'durable-client', bindTarget: vi.fn(async () => true), claim: vi.fn(async () => true), settle: vi.fn(async () => true) };
      try {
        d.onConnected('conn-1', c.send);
        d.handleDispatch('conn-1', dispatch(), c.send, undefined, undefined, ticket);
        await tick(30);
        expect(c.last('task.ack')?.payload).toMatchObject({ result: 'accepted', sessionId: LIVE });
        expect(calls).toHaveLength(1);
        expect(c.ofType('turn.end')).toHaveLength(0);

        await vi.advanceTimersByTimeAsync(10_000);
        expect(calls).toHaveLength(1);
        expect(c.ofType('turn.end')).toHaveLength(0);

        busy.delete(LIVE);
        await vi.advanceTimersByTimeAsync(2_000);
        await tick(30);
        expect(calls).toHaveLength(2);
        expect(ticket.claim).toHaveBeenCalledTimes(1);
        expect(ticket.settle).toHaveBeenCalledTimes(1);
        expect(calls.map(call => call.inputClientId)).toEqual(['durable-client', 'durable-client']);
        expect(calls[1].busyRetryInputId).toBe(via === 'persisted' ? 'input-1' : undefined);
        expect(calls[1]).toMatchObject({ sessionId: LIVE, isNew: false, prompt: calls[0].prompt });
        const ends = c.ofType('turn.end').map((m) => m.payload);
        expect(ends).toHaveLength(1);
        expect(ends[0]).toMatchObject({ requestId: 'req-1', status: 'ok', finalText: '接上了', errorMessage: null });
      } finally {
        d.dispose();
        vi.useRealTimers();
      }
    },
  );

  it('上一条收口时会话已被别处占用，排队的下一条等空闲再开跑', async () => {
    vi.useFakeTimers();
    const { d, fr, c } = liveSessionDispatcher();
    try {
      d.handleDispatch('conn-1', dispatch({ requestId: 'a' }), c.send);
      await tick(30);
      d.handleDispatch('conn-1', dispatch({ requestId: 'b' }), c.send);
      await tick(30);
      expect(c.ofType('task.ack').map((m) => m.payload.result)).toEqual(['accepted', 'queued']);

      fr.busy.add(LIVE);
      fr.finish({ finalText: 'A' });
      await tick(30);
      expect(fr.calls).toHaveLength(1);

      await vi.advanceTimersByTimeAsync(6_000);
      expect(fr.calls).toHaveLength(1);

      fr.busy.delete(LIVE);
      await vi.advanceTimersByTimeAsync(2_000);
      await tick(30);
      expect(fr.calls).toHaveLength(2);
      fr.finish({ finalText: 'B' });
      await tick(30);
      expect(c.ofType('turn.end').map((m) => [m.payload.requestId, m.payload.status])).toEqual([
        ['a', 'ok'],
        ['b', 'ok'],
      ]);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('等待期间取消只撤掉本条，不去停正在占用会话的那一轮', async () => {
    vi.useFakeTimers();
    const { d, fr, c, abortSession } = liveSessionDispatcher();
    try {
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick(30);
      fr.busy.add(LIVE);
      fr.finish(sessionBusyBeforeDispatchOutcome(0));
      await tick(30);

      d.cancel('conn-1', 'req-1');
      await tick(30);
      fr.busy.delete(LIVE);
      await vi.advanceTimersByTimeAsync(4_000);

      expect(fr.calls).toHaveLength(1);
      expect(abortSession).not.toHaveBeenCalled();
      expect(c.ofType('turn.end').map((m) => m.payload)).toEqual([
        expect.objectContaining({ requestId: 'req-1', status: 'cancelled', errorMessage: null }),
      ]);
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });

  it('provider 已受理后才撞上会话占用时照常收口，不重跑同一条消息', async () => {
    const bindings = memoryBindings();
    bindings.set('conn-1', KEY, LIVE);
    const calls: HookRunRequest[] = [];
    const runner: HookSessionRunner = {
      isBusy: () => false,
      inspect: async () => ({ workingDir: WS_DIR, usable: true }),
      run: async (req) => {
        calls.push(req);
        await req.onProviderAccepted?.();
        return sessionBusyBeforeDispatchOutcome(0);
      },
    };
    const { d } = makeDispatcher({ runner, bindings });
    const c = collector();
    d.onConnected('conn-1', c.send);
    d.handleDispatch('conn-1', dispatch(), c.send);
    await tick(30);
    expect(calls).toHaveLength(1);
    expect(c.ofType('turn.end').map((m) => [m.payload.requestId, m.payload.status])).toEqual([['req-1', 'error']]);
    d.dispose();
  });

  it('会话持续拒收超过上限后按本地化文案失败，不外露 SESSION_RUNNING', async () => {
    vi.useFakeTimers();
    const bindings = memoryBindings();
    bindings.set('conn-1', KEY, LIVE);
    let attempts = 0;
    const runner: HookSessionRunner = {
      isBusy: () => false,
      inspect: async () => ({ workingDir: WS_DIR, usable: true }),
      run: async () => {
        attempts += 1;
        return sessionBusyBeforeDispatchOutcome(0);
      },
    };
    const { d } = makeDispatcher({ runner, bindings });
    const c = collector();
    try {
      d.onConnected('conn-1', c.send);
      d.handleDispatch('conn-1', dispatch(), c.send);
      await tick(30);
      for (let i = 0; i < MAX_SESSION_BUSY_DEFERRALS; i += 1) {
        expect(c.ofType('turn.end')).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(2_000);
        await tick(30);
      }
      expect(attempts).toBe(MAX_SESSION_BUSY_DEFERRALS + 1);
      const ends = c.ofType('turn.end').map((m) => m.payload);
      expect(ends).toHaveLength(1);
      expect(ends[0]).toMatchObject({
        requestId: 'req-1',
        status: 'error',
        errorMessage: imText('imBot.text.hook.run.sessionBusyUndelivered'),
      });
      expect(ends[0].errorMessage).not.toContain('SESSION_RUNNING');
    } finally {
      d.dispose();
      vi.useRealTimers();
    }
  });
});

describe('on-demand official project dispatch', () => {
  it('keeps a Feishu group in its non-Git P4 workspace without a read-only query', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-p4-'));
    writeFileSync(path.join(root, '.p4config'), 'P4CLIENT=test');
    const { dep } = dialogueDep();
    const { d, fr } = makeDispatcher({
      config: { ...CONFIG, workspaces: { xdmaker: root } },
      dialogue: dep, onDemandWorktree: true,
      prepareWorktree: async () => ({ ok: false, message: 'not a git repo' }),
    });
    try {
      await d.handleDispatch('conn-1', dispatch({
        externalKey: 'feishu:topic:cli_app:oc_chat:om_root:ou_user:g1', source: { im: 'feishu' },
      }), collector().send);
      await vi.waitFor(() => expect(fr.calls).toHaveLength(1));
      expect(fr.calls[0]).toMatchObject({ laneKind: 'group', workingDir: root });
      expect(fr.calls[0].projectAccess).toBeUndefined();
    } finally {
      if (fr.pendingCount()) fr.finish();
      await d.deactivateAccount();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('hands a queued follow-up to the isolated checkout and never retries the writable project root', async () => {
    const { isIdleInImDispatchers } = await import('../../worktree/imActivity.js');
    const root = mkdtempSync(path.join(tmpdir(), 'hook-project-'));
    const checkout = path.join(root, '.cindy-worktrees', 'change');
    writeFileSync(path.join(root, '.git'), 'gitdir: example');
    const cleanup = vi.fn(async () => {});
    const prepareWorktree = vi.fn<NonNullable<HookDispatcherDeps['prepareWorktree']>>(async (_dir, options) =>
      ({ ok: true, path: checkout, sessionId: options!.sessionId!, cleanup }));
    const { dep } = dialogueDep();
    const { d, fr } = makeDispatcher({ config: { ...CONFIG, workspaces: { xdmaker: root } },
      dialogue: dep, onDemandWorktree: true, prepareWorktree });
    try {
      expect(isIdleInImDispatchers('unrelated-task')).toBe(true);
      const c = collector();
      await d.handleDispatch('conn-1', dispatch({ prompt: 'please edit' }), c.send);
      await vi.waitFor(() => expect(fr.calls).toHaveLength(1));
      const access = fr.calls[0].projectAccess!;
      await d.handleDispatch('conn-1', dispatch({ requestId: 'follow-up', prompt: 'what changed?' }), c.send);
      await vi.waitFor(() => expect(c.ofType('task.ack')).toHaveLength(2));
      expect(isIdleInImDispatchers(fr.calls[0].sessionId)).toBe(false);
      const prepared = await access.prepare();
      access.activated(prepared.path);
      fr.finish();
      await vi.waitFor(() => expect(fr.calls).toHaveLength(2));
      expect(fr.calls[1]).toMatchObject({ workingDir: checkout, sessionId: fr.calls[0].sessionId, isNew: false });
      expect(fr.calls[1].projectAccess).toBeUndefined();
      expect(prepareWorktree).toHaveBeenCalledTimes(1);
      expect(cleanup).not.toHaveBeenCalled();
      fr.finish();
    } finally {
      if (fr.pendingCount()) fr.finish();
      await d.deactivateAccount();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('keeps a mapped Git subdirectory read-only if the checkout falls outside the allowed project', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-project-'));
    const project = path.join(root, 'subtree');
    mkdirSync(project);
    mkdirSync(path.join(root, '.git'));
    const cleanup = vi.fn(async () => {});
    const { dep } = dialogueDep();
    const { d, fr } = makeDispatcher({ config: { ...CONFIG, workspaces: { xdmaker: project } },
      dialogue: dep, onDemandWorktree: true, prepareWorktree: async (_root, opts) =>
        ({ ok: true, sessionId: opts!.sessionId!, path: path.join(root, 'other'), cleanup }) });
    try {
      await d.handleDispatch('conn-1', dispatch(), collector().send);
      await vi.waitFor(() => expect(fr.calls).toHaveLength(1));
      expect(fr.calls[0].projectAccess?.root).toBe(project);
      await expect(fr.calls[0].projectAccess!.prepare()).rejects.toThrow();
      expect(cleanup).toHaveBeenCalledTimes(1);
    } finally {
      if (fr.pendingCount()) fr.finish();
      await d.deactivateAccount();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('logs the underlying failure reason when on-demand worktree preparation fails', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-project-'));
    mkdirSync(path.join(root, '.git'));
    const warn = vi.fn();
    const { dep } = dialogueDep();
    const { d, fr } = makeDispatcher({
      config: { ...CONFIG, workspaces: { xdmaker: root } },
      dialogue: dep,
      onDemandWorktree: true,
      log: { info: () => {}, warn },
      prepareWorktree: async () => ({ ok: false, message: 'Worktree creation timed out after 300000ms' }),
    });
    try {
      await d.handleDispatch('conn-1', dispatch(), collector().send);
      await vi.waitFor(() => expect(fr.calls).toHaveLength(1));
      await expect(fr.calls[0].projectAccess!.prepare()).rejects.toThrow(
        imText('imBot.text.hook.dispatch.worktreeRetry'),
      );
      expect(warn).toHaveBeenCalledWith(expect.stringContaining('Worktree creation timed out after 300000ms'));
    } finally {
      if (fr.pendingCount()) fr.finish();
      await d.deactivateAccount();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('reuses the same binding for ten queries without creating a checkout and rejects an obsolete request', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-project-'));
    try {
      writeFileSync(path.join(root, '.git'), 'gitdir: example');
      const sessions: Record<string, { workingDir: string; usable: boolean }> = {};
      const fr = fakeRunner({ sessions });
      const { dep } = dialogueDep();
      const prepareWorktree = vi.fn();
      const { d, bindings } = makeDispatcher({ runner: fr.runner, config: { ...CONFIG, workspaces: { xdmaker: root } },
        dialogue: dep, onDemandWorktree: true, prepareWorktree });
      const c = collector();
      for (let index = 0; index < 10; index++) {
        await d.handleDispatch('conn-1', dispatch({ requestId: 'query-' + index, prompt: 'check again' }), c.send);
        await vi.waitFor(() => expect(fr.calls.length).toBe(index + 1));
        const req = fr.calls[index];
        expect(req.sessionId).toBe(fr.calls[0].sessionId);
        expect(req.isNew).toBe(index === 0);
        expect(req.projectAccess?.root).toBe(root);
        sessions[req.sessionId] = { workingDir: root, usable: true };
        fr.finish();
        await tick();
      }
      bindings.remove('conn-1', 'team-slack:C1:1.1');
      await expect(fr.calls[0].projectAccess!.prepare()).rejects.toThrow();
      expect(prepareWorktree).not.toHaveBeenCalled();
      await d.deactivateAccount();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('skips on-demand read-only mode and worktree creation when a Git project opts into direct mode', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'hook-direct-'));
    try {
      mkdirSync(path.join(root, '.git'));
      let direct = true;
      const sessions: Record<string, { workingDir: string; usable: boolean; directWorkspace?: boolean }> = {};
      const fr = fakeRunner({ sessions });
      const prepareWorktree = vi.fn();
      const { d } = makeDispatcher({
        runner: fr.runner,
        config: { ...CONFIG, workspaces: { xdmaker: root } },
        dialogue: dialogueDep().dep,
        onDemandWorktree: true,
        isDirectWorkspace: (alias) => alias === 'xdmaker' && direct,
        prepareWorktree,
      });
      await d.handleDispatch('conn-1', dispatch({ requestId: 'direct-1', prompt: 'run local script' }), collector().send);
      await vi.waitFor(() => expect(fr.calls).toHaveLength(1));
      expect(fr.calls[0].workingDir).toBe(root);
      expect(fr.calls[0].projectAccess).toBeUndefined();
      expect(prepareWorktree).not.toHaveBeenCalled();
      sessions[fr.calls[0].sessionId] = { workingDir: root, usable: true, directWorkspace: true };
      fr.finish();
      await tick();

      direct = false;
      await d.handleDispatch('conn-1', dispatch({ requestId: 'direct-2', prompt: 'follow up' }), collector().send);
      await vi.waitFor(() => expect(fr.calls).toHaveLength(2));
      expect(fr.calls[1].workingDir).toBe(root);
      expect(fr.calls[1].projectAccess).toBeUndefined();
      expect(prepareWorktree).not.toHaveBeenCalled();
      fr.finish();
      await d.deactivateAccount();
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

it('keeps only live inbox bindings for mapped worktrees, project queries and ordinary dialogues', async () => {
  const bindings = memoryBindings();
  bindings.findBySession = () => [{ connectionId: CONFIG.id, externalKey: 'conversation' }];
  let current = CONFIG;
  const getConnection = vi.fn(() => current);
  const { d } = makeDispatcher({ bindings, getConnection, dialogue: dialogueDep().dep });
  const bound = (workingDir: string, projectDir?: string) =>
    d.hasBoundFeishuTask?.(CONFIG.id, 'session-id', { workingDir, projectDir });
  const scratch = path.join(DIALOGUE_ROOT, '2026-07-07', 'session-id');
  const checkout = path.join(WS_DIR, '.cindy-worktrees', 'example');
  expect(bound(scratch, WS_DIR)).toBe(true);
  expect(bound(scratch)).toBe(true);
  expect(bound(checkout, WS_DIR)).toBe(true);
  expect(getConnection).toHaveBeenCalledTimes(1);
  await Promise.resolve();
  current = { ...CONFIG, workspaces: { ...CONFIG.workspaces, parent: path.dirname(WS_DIR) }, retiredWorkspaceNames: ['xdmaker'] };
  expect(bound(scratch, WS_DIR)).toBe(false);
  expect(bound(scratch)).toBe(true);
  expect(bound(checkout, WS_DIR)).toBe(false);
  await Promise.resolve();
  current = { ...CONFIG, enabled: false };
  expect(bound(scratch)).toBe(false);
});
