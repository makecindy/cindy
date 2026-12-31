import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Session, type AgentSessionHandle } from '@cindy/maker-core';
import type { AgentEvent } from '@cindy/maker-core/events';
import {
  bindCodexSubagentActivity,
  clearClaudeSessionBackgroundActivity,
  clearPluginEngineBackgroundActivity,
  createClaudeSessionActivityResponseObserver,
  getClaudeSessionBackgroundActivity,
  getSessionBackgroundDisplayActivity,
  hasWorkingBackgroundCommand,
  listActiveClaudeBackgroundActivitySessions,
  listClaudeBackgroundCommandWorkSessions,
  listSessionBackgroundDisplayActivity,
  noteClaudeSessionBackgroundCommandWork,
  noteClaudeSessionTurnState,
  noteExecutorBackgroundCommandWork,
  observePluginEngineEvent,
  recordClaudeApiActivity,
  resetClaudeBackgroundActivityForTests,
  setClaudeBackgroundActivityBroadcaster,
  setClaudeBackgroundCommandWorkBroadcaster,
  setPluginEngineBackgroundWorkListener,
} from '../claude-session-background-activity.js';
import { syncBackgroundCommandWork } from '../claude-background-command-work-sync.js';

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));

const ACTIVITY_WINDOW_MS = 30_000;
const TURN_END_GRACE_MS = 2_500;
const PLUGIN_ENGINE_OPEN_WORK_CAP_MS = 31 * 60_000;

describe('claude-session-background-activity', () => {
  let broadcasts: Array<{ sessionId: string; active: boolean }>;

  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-13T12:00:00Z'));
    broadcasts = [];
    setClaudeBackgroundActivityBroadcaster((p) => broadcasts.push(p));
  });

  afterEach(() => {
    resetClaudeBackgroundActivityForTests();
    vi.useRealTimers();
  });

  function runTurn(sessionId: string, sdkId: string): void {
    noteClaudeSessionTurnState(sessionId, true);
    recordClaudeApiActivity(sdkId, sessionId);
    noteClaudeSessionTurnState(sessionId, false);
  }

  it('turn 结束后超过宽限的活动点亮;turn 期间与收尾余波不点亮', () => {
    const sid = 's1';
    noteClaudeSessionTurnState(sid, true);
    recordClaudeApiActivity('sdk-1', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

    noteClaudeSessionTurnState(sid, false);
    vi.advanceTimersByTime(1_000);
    recordClaudeApiActivity('sdk-1', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

    vi.advanceTimersByTime(TURN_END_GRACE_MS);
    recordClaudeApiActivity('sdk-1', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    expect(broadcasts).toContainEqual({ sessionId: sid, active: true });
  });

  it('静默超窗自动熄灭并广播;持续活动续档', () => {
    const sid = 's2';
    runTurn(sid, 'sdk-2');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-2', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS / 2);
    recordClaudeApiActivity('sdk-2', sid);
    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS - 1_000);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 1_000);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    expect(broadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
  });

  it('粘滞缓存:rewind 换新 sdkSessionId 后,旧 id 的请求仍归因到会话', () => {
    const sid = 's3';
    runTurn(sid, 'sdk-old');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-old', null);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    recordClaudeApiActivity('sdk-unknown', null);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });

  it('重复 not-running 边沿不推后 turn 结束时刻(后台活动不被掩盖)', () => {
    const sid = 's4';
    runTurn(sid, 'sdk-4');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    noteClaudeSessionTurnState(sid, false);
    recordClaudeApiActivity('sdk-4', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });

  it('新 turn 开始立即熄灭;clear 清账并广播熄灭', () => {
    const sid = 's5';
    runTurn(sid, 'sdk-5');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-5', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

    noteClaudeSessionTurnState(sid, true);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    expect(broadcasts.at(-1)).toEqual({ sessionId: sid, active: false });

    noteClaudeSessionTurnState(sid, false);
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-5', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    clearClaudeSessionBackgroundActivity(sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    expect(broadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
  });

  it('活跃会话列表:只含 active 会话,熄灭 / clear 后移出', () => {
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual([]);

    runTurn('s-a', 'sdk-a');
    runTurn('s-b', 'sdk-b');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-a', 's-a');
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual(['s-a']);

    recordClaudeApiActivity('sdk-b', 's-b');
    expect(new Set(listActiveClaudeBackgroundActivitySessions())).toEqual(new Set(['s-a', 's-b']));

    clearClaudeSessionBackgroundActivity('s-a');
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual(['s-b']);
    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 1_000);
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual([]);
  });

  describe('插件引擎回合外工作', () => {
    let island: Array<[string, boolean, boolean]>;
    const toolUse = (id: string, turnScope?: 'background', input?: unknown): AgentEvent =>
      ({
        type: 'tool_use',
        data: { toolUseId: id, toolName: 'run_command', ...(input === undefined ? {} : { input }) },
        ...(turnScope ? { turnScope } : {}),
      });
    const toolResult = (id: string, turnScope?: 'background'): AgentEvent =>
      ({ type: 'tool_result', data: { toolUseIds: [id] }, ...(turnScope ? { turnScope } : {}) });

    beforeEach(() => {
      island = [];
      setPluginEngineBackgroundWorkListener((id, active, options) => island.push([id, active, options.turnStarting]));
    });

    it.each([
      { IsDaemon: true, CommandLine: 'custom-server' },
      { CommandLine: 'pnpm dev' },
    ])('常驻服务不跨回合占用运行状态，仍接收后台结果 %o', (input) => {
      const sid = 'service';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('dev'));
      observePluginEngineEvent(sid, {
        type: 'tool_use', data: { toolUseId: 'dev', input, acpKind: 'execute', acpInputPatch: true },
      });
      noteClaudeSessionTurnState(sid, false);
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionTurnState(sid, false);
      expect(island).toEqual([]);

      observePluginEngineEvent(sid, {
        type: 'tool_use', data: { toolUseId: 'build', acpKind: 'execute', input: { command: 'pnpm build' } },
        turnScope: 'background',
      });
      observePluginEngineEvent(sid, toolResult('dev', 'background'));
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      observePluginEngineEvent(sid, toolResult('build', 'background'));
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it('回合结束仍有未完成的工具调用立即点亮,结果到达后按静默窗熄灭;没有回合外工作不触发', () => {
      noteClaudeSessionTurnState('quiet', true);
      observePluginEngineEvent('quiet', toolUse('read'));
      observePluginEngineEvent('quiet', toolResult('read'));
      noteClaudeSessionTurnState('quiet', false);
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS * 2);
      expect(getClaudeSessionBackgroundActivity('quiet')).toBe(false);

      const sid = 'agy';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('commit'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      expect(broadcasts).toEqual([{ sessionId: sid, active: true }]);
      expect(island).toEqual([[sid, true, false]]);

      vi.advanceTimersByTime(21_000);
      observePluginEngineEvent(sid, toolResult('commit', 'background'));
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS - 1_000);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      vi.advanceTimersByTime(1_100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(island.at(-1)).toEqual([sid, false, false]);
    });

    it('常驻服务不点亮:IsDaemon 标记与长驻命令都按服务算,真实后台工作仍点亮', () => {
      const sid = 'agy-daemon';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(
        sid,
        toolUse('dev', undefined, { CommandLine: 'unset HTTPS_PROXY && pnpm dev', IsDaemon: true }),
      );
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(island).toEqual([]);

      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('vite', undefined, { command: 'vite --host 0.0.0.0' }));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('checks', undefined, { command: 'pnpm test:unit:related' }));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    });

    it('先缺参后补上常驻标记时撤掉已记录的调用', () => {
      const sid = 'agy-late-daemon';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('dev'));
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: {
          toolUseId: 'dev',
          toolName: 'run_command',
          input: { CommandLine: 'pnpm dev', IsDaemon: true },
          acpInputPatch: true,
        },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(island).toEqual([]);
    });

    it('展示用快照(runtimeActivity: snapshot)不计入未完成调用，不误亮后台工作', () => {
      const sid = 'agy-plan-snapshot';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: {
          toolUseId: 'plan:acp-1-plan-1',
          toolName: 'update_plan',
          runtimeActivity: 'snapshot',
          input: { plan: [{ step: 'Check logs', status: 'completed' }] },
        },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(broadcasts).toEqual([]);
      expect(island).toEqual([]);

      observePluginEngineEvent(sid, {
        type: 'tool_use',
        turnScope: 'background',
        data: {
          toolUseId: 'plan:acp-1-plan-2',
          toolName: 'update_plan',
          runtimeActivity: 'snapshot',
          input: { plan: [{ step: 'Push branch', status: 'in_progress' }] },
        },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it('回合外输出点亮、新回合让位;只剩等待中的调用时最多亮到上限', () => {
      const sid = 'agy';
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionTurnState(sid, false);
      observePluginEngineEvent(sid, { type: 'text', turnScope: 'background', data: { text: 'Pushing.', isFinal: true } });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      noteClaudeSessionTurnState(sid, true);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(island).toEqual([[sid, true, false], [sid, false, true]]);

      noteClaudeSessionTurnState(sid, false);
      observePluginEngineEvent(sid, toolUse('wait-for-ci', 'background'));
      vi.advanceTimersByTime(31 * 60_000 - 1_000);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      vi.advanceTimersByTime(1_100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it.each([
      ['远端断连重启终态 error', { type: 'error', data: { reason: 'remote_agent_restarted', isTerminal: true } } as AgentEvent],
      ['无 stopReason 的取消 done', { type: 'done', data: { status: 'cancelled' } } as AgentEvent],
      ['非 end_turn 的 done', { type: 'done', data: { status: 'completed', stopReason: 'max_tokens' } } as AgentEvent],
      ['远端重启伴随 done', { type: 'done', data: { reason: 'remote_agent_restarted' } } as AgentEvent],
    ])('%s 清空在途未完成调用,本轮与后续新回合均不误亮后台工作', (_label, terminalEvent) => {
      const sid = 'acp-interrupted';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('read-inflight'));
      observePluginEngineEvent(sid, terminalEvent);
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(broadcasts).toEqual([]);
      expect(island).toEqual([]);

      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('later-bash'));
      observePluginEngineEvent(sid, toolResult('later-bash'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it('非终态与后台 scope 的 error/done 保留未完成调用;空闲态终态 error 立即熄灭', () => {
      const sid = 'acp-non-terminal-vs-idle-crash';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('still-working'));
      observePluginEngineEvent(sid, {
        type: 'error',
        data: { message: 'auto-review unavailable', isTerminal: false },
      });
      observePluginEngineEvent(sid, {
        type: 'error',
        turnScope: 'background',
        data: { message: 'bg notice', isTerminal: true },
      });
      observePluginEngineEvent(sid, {
        type: 'done',
        turnScope: 'background',
        data: { status: 'cancelled' },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      observePluginEngineEvent(sid, { type: 'text', turnScope: 'background', data: { text: 'working' } });
      observePluginEngineEvent(sid, {
        type: 'error',
        data: { reason: 'remote_agent_closed', isTerminal: true },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it('clearPluginEngineBackgroundActivity 清空插件引擎遗留态且保留本机执行器后台命令与 CC proxy', () => {
      const island: Array<{ sessionId: string; active: boolean }> = [];
      setPluginEngineBackgroundWorkListener((sessionId, active) => island.push({ sessionId, active }));

      const sid = 'acp-remote-reset';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('remote-tool'));
      noteExecutorBackgroundCommandWork(sid, 'exec-1', true);
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      expect(island.at(-1)).toEqual({ sessionId: sid, active: true });

      clearPluginEngineBackgroundActivity(sid);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      expect(island.at(-1)).toEqual({ sessionId: sid, active: true });

      const sidOnlyEngine = 'acp-remote-reset-only-engine';
      noteClaudeSessionTurnState(sidOnlyEngine, true);
      observePluginEngineEvent(sidOnlyEngine, toolUse('remote-tool-2'));
      noteClaudeSessionTurnState(sidOnlyEngine, false);
      expect(island.at(-1)).toEqual({ sessionId: sidOnlyEngine, active: true });
      clearPluginEngineBackgroundActivity(sidOnlyEngine);
      expect(getClaudeSessionBackgroundActivity(sidOnlyEngine)).toBe(false);
      expect(island.at(-1)).toEqual({ sessionId: sidOnlyEngine, active: false });

      const sidProxy = 'cc-proxy-preserved';
      noteClaudeSessionTurnState(sidProxy, true);
      noteClaudeSessionTurnState(sidProxy, false);
      vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
      recordClaudeApiActivity('sdk-proxy-1', sidProxy);
      expect(getClaudeSessionBackgroundActivity(sidProxy)).toBe(true);
      clearPluginEngineBackgroundActivity(sidProxy);
      expect(getClaudeSessionBackgroundActivity(sidProxy)).toBe(true);
    });

    it('tool_result_full 收口未完成调用(覆盖 ACP 子代理),不再误亮 31 分钟', () => {
      const sid = 'acp-subagent';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-1', toolName: 'acp:subagent', input: { name: 'Reviewer' } },
      });
      observePluginEngineEvent(sid, {
        type: 'tool_result_full',
        data: { toolUseId: 'acp-subagent-1', fullText: '', isError: false },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-2', toolName: 'acp:subagent', input: { name: 'Reviewer 2' } },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
      observePluginEngineEvent(sid, {
        type: 'tool_result_full',
        turnScope: 'background',
        data: { toolUseId: 'acp-subagent-2', fullText: '', isError: false },
      });
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it('未完成调用不被后续短回合无限续命,超时逐出后新回合结束不会复活', () => {
      const sid = 'acp-stale-cap';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('leaked-call'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(10 * 60_000);
      noteClaudeSessionTurnState(sid, true);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      vi.advanceTimersByTime(20_000);
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(21 * 60_000 - 20_000 + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      vi.advanceTimersByTime(20 * 60_000);
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      const sidSleep = 'acp-stale-clock-jump';
      noteClaudeSessionTurnState(sidSleep, true);
      observePluginEngineEvent(sidSleep, toolUse('before-sleep'));
      noteClaudeSessionTurnState(sidSleep, false);
      expect(getClaudeSessionBackgroundActivity(sidSleep)).toBe(true);
      vi.setSystemTime(Date.now() + 32 * 60_000);
      noteClaudeSessionTurnState(sidSleep, true);
      noteClaudeSessionTurnState(sidSleep, false);
      expect(getClaudeSessionBackgroundActivity(sidSleep)).toBe(false);

      const sidMulti = 'acp-multi-tool-cap';
      noteClaudeSessionTurnState(sidMulti, true);
      observePluginEngineEvent(sidMulti, toolUse('tool-a'));
      noteClaudeSessionTurnState(sidMulti, false);
      vi.advanceTimersByTime(15 * 60_000);
      noteClaudeSessionTurnState(sidMulti, true);
      observePluginEngineEvent(sidMulti, toolUse('tool-b'));
      noteClaudeSessionTurnState(sidMulti, false);
      vi.advanceTimersByTime(17 * 60_000);
      expect(getClaudeSessionBackgroundActivity(sidMulti)).toBe(true);
      vi.advanceTimersByTime(14 * 60_000 + 100);
      expect(getClaudeSessionBackgroundActivity(sidMulti)).toBe(false);
    });

    it('主回合报错或取消只清主回合工具、保留独立 acp:subagent;进程退出或子代理完成后才清账', () => {
      const sid = 'acp-subagent-survives-turn-error';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-live', toolName: 'acp:subagent', input: { name: 'Worker' } },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('main-turn-tool'));
      observePluginEngineEvent(sid, {
        type: 'error',
        data: { message: 'quota exceeded', isTerminal: true },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('cancelled-turn-tool'));
      observePluginEngineEvent(sid, {
        type: 'done',
        data: { status: 'cancelled', stopReason: 'cancelled' },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      observePluginEngineEvent(sid, {
        type: 'tool_result_full',
        data: { toolUseId: 'acp-subagent-live', fullText: '', isError: false },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      const sidExited = 'acp-subagent-cleared-on-runtime-exit';
      noteClaudeSessionTurnState(sidExited, true);
      observePluginEngineEvent(sidExited, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-dead', toolName: 'acp:subagent', input: { name: 'Worker' } },
      });
      noteClaudeSessionTurnState(sidExited, false);
      expect(getClaudeSessionBackgroundActivity(sidExited)).toBe(true);

      noteClaudeSessionTurnState(sidExited, true);
      observePluginEngineEvent(sidExited, {
        type: 'error',
        data: { reason: 'acp-agent-exited', isTerminal: true },
      });
      noteClaudeSessionTurnState(sidExited, false);
      expect(getClaudeSessionBackgroundActivity(sidExited)).toBe(false);
    });

    it('普通 acpInputPatch 保留既有等待起点、不顺延 31 分钟上限也不复活已逐出工具', () => {
      const sid = 'acp-patch-preserves-wait-since';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('long-tool'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(20 * 60_000);
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'long-tool', input: { command: 'pnpm test' }, acpInputPatch: true },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(11 * 60_000 + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'long-tool', input: { command: 'pnpm test' }, acpInputPatch: true },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    it('无关后台输出不顺延陈旧工具上限;独立子代理进度只刷新自身上限', () => {
      const sid = 'acp-unrelated-bg-no-extend';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('stale-tool-a'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(20 * 60_000);
      observePluginEngineEvent(sid, toolUse('bg-tool-b', 'background'));
      observePluginEngineEvent(sid, {
        type: 'text',
        turnScope: 'background',
        data: { text: 'working on B', isFinal: true },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(15 * 60_000);
      observePluginEngineEvent(sid, toolResult('bg-tool-b', 'background'));
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      const sidSub = 'acp-subagent-own-progress';
      noteClaudeSessionTurnState(sidSub, true);
      observePluginEngineEvent(sidSub, toolUse('stale-tool-a'));
      observePluginEngineEvent(sidSub, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-b', toolName: 'acp:subagent', input: { name: 'LongWorker' } },
      });
      noteClaudeSessionTurnState(sidSub, false);
      expect(getClaudeSessionBackgroundActivity(sidSub)).toBe(true);

      vi.advanceTimersByTime(20 * 60_000);
      observePluginEngineEvent(sidSub, {
        type: 'agent_task_update',
        data: { provider: 'acp', taskId: 'acp-subagent-b', status: 'running' },
      });

      vi.advanceTimersByTime(15 * 60_000);
      expect(getClaudeSessionBackgroundActivity(sidSub)).toBe(true);

      observePluginEngineEvent(sidSub, {
        type: 'agent_task_update',
        data: { provider: 'acp', taskId: 'acp-subagent-b', status: 'completed' },
      });
      expect(getClaudeSessionBackgroundActivity(sidSub)).toBe(false);
    });
  });

  describe('Codex 原生子代理仍在运行', () => {
    function runtime(id: string, initial = false) {
      let active = initial;
      let listener: (event: AgentEvent) => void;
      const unsubscribe = vi.fn();
      const hasRunningSubagents = vi.fn(() => active);
      const session = {
        id, agentKind: 'codex' as const, agentDeviceId: null, remoteHostId: null,
        hasRunningSubagents,
        onEvent(fn: (event: AgentEvent) => void) {
          listener = fn;
          return unsubscribe;
        },
        onStatusChange() {
          return vi.fn();
        },
      };
      const dispose = bindCodexSubagentActivity(session);
      return {
        dispose, unsubscribe, hasRunningSubagents,
        emit(next: boolean, event: AgentEvent) {
          active = next;
          listener(event);
        },
      };
    }

    const task = (taskId: string, status: 'running' | 'completed' | 'failed' | 'stopped'): AgentEvent => ({
      type: 'agent_task_update',
      source: 'codex',
      data: { provider: 'codex', taskId, status },
      turnScope: 'background',
    });

    it('主轮结束后按实际子代理状态展示，最后一个结束才熄灭，不参与后台唤醒', () => {
      const sid = 'codex-main';
      const rt = runtime(sid);
      noteClaudeSessionTurnState(sid, true);
      rt.emit(true, task('agent-a', 'running'));
      rt.emit(true, task('agent-b', 'running'));
      noteClaudeSessionTurnState(sid, false);
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      expect(broadcasts).toEqual([{ sessionId: sid, active: true }]);
      rt.emit(true, task('agent-a', 'completed'));
      vi.advanceTimersByTime(PLUGIN_ENGINE_OPEN_WORK_CAP_MS + ACTIVITY_WINDOW_MS);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(listActiveClaudeBackgroundActivitySessions()).toEqual([]);
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      rt.emit(false, task('agent-b', 'failed'));
      expect(listSessionBackgroundDisplayActivity()).toEqual([]);
      expect(broadcasts).toEqual([
        { sessionId: sid, active: true },
        { sessionId: sid, active: false },
      ]);
      rt.dispose();
    });

    it('派生工具先返回完成时使用仍在运行的子线程，忽略没有运行实例的迟到更新', () => {
      const sid = 'codex-rebind';
      const rt = runtime(sid);
      rt.emit(false, task('unbound', 'running'));
      rt.emit(false, { type: 'tool_use', source: 'codex', data: { toolUseId: 'terminal', toolName: 'Bash' } });
      expect(broadcasts).toEqual([]);
      rt.emit(true, task('spawn', 'completed'));
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      rt.emit(false, task('rebound', 'stopped'));
      rt.emit(false, task('spawn', 'running'));
      expect(listSessionBackgroundDisplayActivity()).toEqual([]);
      expect(broadcasts).toHaveLength(2);
      rt.emit(true, task('resumed', 'running'));
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      rt.dispose();
    });

    it('只剩原生子代理时重新打开会话，单条快照与列表和推送保持一致', () => {
      const sid = 'codex-reopen';
      const rt = runtime(sid);
      expect(getSessionBackgroundDisplayActivity(sid)).toBe(false);
      rt.emit(true, task('agent-a', 'running'));
      noteClaudeSessionTurnState(sid, false);
      rt.emit(true, task('agent-a', 'running'));
      expect(broadcasts).toEqual([{ sessionId: sid, active: true }]);
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      expect(getSessionBackgroundDisplayActivity(sid)).toBe(true);
      expect(getSessionBackgroundDisplayActivity('other')).toBe(false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      rt.emit(false, task('agent-a', 'completed'));
      expect(broadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
      expect(listSessionBackgroundDisplayActivity()).toEqual([]);
      expect(getSessionBackgroundDisplayActivity(sid)).toBe(false);
      rt.dispose();
    });

    it('重新绑定时读取快照，旧实例解绑后不影响新实例', () => {
      const sid = 'codex-recover';
      const previous = runtime(sid, true);
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      previous.dispose();
      expect(previous.unsubscribe).toHaveBeenCalledOnce();
      expect(listSessionBackgroundDisplayActivity()).toEqual([]);
      const current = runtime(sid, true);
      previous.emit(false, task('stale', 'stopped'));
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      clearClaudeSessionBackgroundActivity(sid);
      current.dispose();
      current.emit(true, task('late', 'running'));
      expect(listSessionBackgroundDisplayActivity()).toEqual([]);
      expect(broadcasts.map(b => b.active)).toEqual([true, false, true, false]);
    });

    it('关闭失败进入错误状态时清除子代理展示标记', async () => {
      const sid = 'codex-close-error';
      const logger = {
        trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {},
        child() { return this; },
      };
      const handle = {
        id: 'thread',
        agentKind: 'codex' as const,
        model: 'gpt-test',
        send: vi.fn(async () => {}),
        setInteractionResolver: vi.fn(),
        hasRunningSubagents: vi.fn(() => true),
        close: vi.fn(async () => {
          throw new Error('ThreadUnsubscribe rejected');
        }),
        async *events() {},
      } as unknown as AgentSessionHandle;
      const session = new Session({
        id: sid,
        agentKind: 'codex',
        workDir: '/unused',
        handle,
        capabilities: {} as never,
        logger,
        turnStallMs: 0,
      });
      const dispose = bindCodexSubagentActivity(session);
      try {
        expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
        await expect(session.close()).rejects.toThrow('ThreadUnsubscribe rejected');
        expect(session.getStatus()).toBe('error');
        expect(session.hasRunningSubagents()).toBe(false);
        expect(getSessionBackgroundDisplayActivity(sid)).toBe(false);
        expect(listSessionBackgroundDisplayActivity()).toEqual([]);
        expect(broadcasts).toEqual([
          { sessionId: sid, active: true },
          { sessionId: sid, active: false },
        ]);
      } finally {
        dispose();
      }
    });

    it('与 Claude 后台活动合并展示，任一方仍在就不熄灭', () => {
      const sid = 'mixed';
      runTurn(sid, 'sdk-mixed');
      vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
      recordClaudeApiActivity('sdk-mixed', sid);
      const rt = runtime(sid, true);
      expect(broadcasts).toEqual([{ sessionId: sid, active: true }]);
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 1_000);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(listSessionBackgroundDisplayActivity()).toEqual([sid]);
      expect(broadcasts).toEqual([{ sessionId: sid, active: true }]);
      rt.emit(false, task('agent-a', 'completed'));
      expect(broadcasts).toEqual([
        { sessionId: sid, active: true },
        { sessionId: sid, active: false },
      ]);
      rt.dispose();
    });
  });

  describe('后台命令仍在工作', () => {
    const COMMAND_WORK_END_GRACE_MS = 5_000;
    let workBroadcasts: Array<{ sessionId: string; active: boolean }>;

    beforeEach(() => {
      workBroadcasts = [];
      setClaudeBackgroundCommandWorkBroadcaster((p) => workBroadcasts.push(p));
    });

    it('只把会自己结束的后台命令算作工作,长驻服务与其他任务类型不算', () => {
      expect(
        hasWorkingBackgroundCommand([
          { taskType: 'local_bash', backgroundCommandKind: 'service' },
          { taskType: 'local_agent' },
        ]),
      ).toBe(false);
      expect(hasWorkingBackgroundCommand([{ taskType: 'local_bash', backgroundCommandKind: 'work' }])).toBe(true);
      expect(hasWorkingBackgroundCommand([{ taskType: 'local_bash' }])).toBe(true);
    });

    it('回合在跑时不点亮;回合结束而命令仍在工作才点亮,新回合开始即让位', () => {
      const sid = 'w1';
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionBackgroundCommandWork(sid, true);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);

      noteClaudeSessionTurnState(sid, false);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      expect(workBroadcasts).toEqual([{ sessionId: sid, active: true }]);

      noteClaudeSessionTurnState(sid, true);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      expect(workBroadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
    });

    it('命令结束后保持到自动续跑的那一轮接上,中间不闪成已结束', () => {
      const sid = 'w2';
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionBackgroundCommandWork(sid, true);
      noteClaudeSessionTurnState(sid, false);

      noteClaudeSessionBackgroundCommandWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS - 1);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);

      noteClaudeSessionTurnState(sid, true);
      expect(workBroadcasts).toEqual([
        { sessionId: sid, active: true },
        { sessionId: sid, active: false },
      ]);
    });

    it('续跑没来时到点熄灭;关闭任务进程立即熄灭', () => {
      const sid = 'w3';
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionBackgroundCommandWork(sid, true);
      noteClaudeSessionTurnState(sid, false);
      noteClaudeSessionBackgroundCommandWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);

      noteClaudeSessionBackgroundCommandWork(sid, true);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      clearClaudeSessionBackgroundActivity(sid);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      expect(workBroadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
    });

    it.each([
      ['插件引擎会话', 'acp'],
      ['远程 Claude Code 会话', 'claude-code'],
    ] as const)('%s:执行器上报的后台命令点亮,快照盖不掉,唤醒那一轮接上后让位', (_label, kind) => {
      const sid = `exec-${kind}`;
      noteClaudeSessionTurnState(sid, true);
      if (kind === 'acp') {
        observePluginEngineEvent(sid, {
          type: 'tool_use',
          data: { toolUseId: 'bash', toolName: 'mcp__cindy_exec__Bash', input: { command: 'pnpm test', run_in_background: true } },
        });
        observePluginEngineEvent(sid, { type: 'tool_result', data: { toolUseIds: ['bash'] } });
      }
      noteExecutorBackgroundCommandWork(sid, 'executor-1', true);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      noteClaudeSessionTurnState(sid, false);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      expect(workBroadcasts).toEqual([{ sessionId: sid, active: true }]);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      syncBackgroundCommandWork({ id: sid, agentDeviceId: 'other-computer', listBackgroundTasks: () => [] });
      noteClaudeSessionBackgroundCommandWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS * 2);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);

      noteExecutorBackgroundCommandWork(sid, 'executor-1', false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS - 1);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionTurnState(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      expect(workBroadcasts).toEqual([
        { sessionId: sid, active: true },
        { sessionId: sid, active: false },
      ]);
    });

    it('同一任务先后两个执行器:旧执行器的熄灭不盖掉新执行器;都没有了到点熄灭,关闭任务立即清账', () => {
      const sid = 'exec-two';
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionTurnState(sid, false);
      noteExecutorBackgroundCommandWork(sid, 'old', true);
      noteExecutorBackgroundCommandWork(sid, 'new', true);
      noteExecutorBackgroundCommandWork(sid, 'old', false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      noteExecutorBackgroundCommandWork(sid, 'new', false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);

      noteExecutorBackgroundCommandWork(sid, 'new', true);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      clearClaudeSessionBackgroundActivity(sid);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      noteExecutorBackgroundCommandWork(sid, 'new', false);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      expect(workBroadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
    });

    it.each([
      ['本机 Claude Code 快照', 'local-cc', (sid: string, active: boolean) => noteClaudeSessionBackgroundCommandWork(sid, active)],
      ['本机执行器 cindy_exec', 'remote-exec-island', (sid: string, active: boolean) => noteExecutorBackgroundCommandWork(sid, 'exec-1', active)],
    ] as const)('%s后台工作命令同步通知 Agent Island，唤醒新回合平滑交接、超时静默熄灭', (_label, sid, setWork) => {
      const island: Array<[string, boolean, boolean]> = [];
      setPluginEngineBackgroundWorkListener((id, active, options) => island.push([id, active, options.turnStarting]));

      noteClaudeSessionTurnState(sid, true);
      setWork(sid, true);
      expect(island).toEqual([]);
      noteClaudeSessionTurnState(sid, false);
      expect(island).toEqual([[sid, true, false]]);

      setWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS - 1);
      expect(island).toEqual([[sid, true, false]]);
      noteClaudeSessionTurnState(sid, true);
      expect(island).toEqual([
        [sid, true, false],
        [sid, false, true],
      ]);

      setWork(sid, true);
      noteClaudeSessionTurnState(sid, false);
      setWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS);
      expect(island.slice(-2)).toEqual([
        [sid, true, false],
        [sid, false, false],
      ]);

      setWork(sid, true);
      expect(island.at(-1)).toEqual([sid, true, false]);
      clearClaudeSessionBackgroundActivity(sid);
      expect(island.at(-1)).toEqual([sid, false, false]);
    });
  });

  it('响应观察器:带会话标头才建 sink,onData 节流刷新活动', () => {
    const sid = 's6';
    runTurn(sid, 'sdk-6');
    const observer = createClaudeSessionActivityResponseObserver(() => sid);
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/v1/messages',
      upstreamBase: 'https://up',
      status: 200,
      responseHeaders: {},
      requestBody: Buffer.alloc(0),
    };
    expect(observer({ ...ctx, requestHeaders: {} })).toBeNull();

    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    const sink = observer({ ...ctx, requestHeaders: { 'x-claude-code-session-id': 'sdk-6' } });
    expect(sink).not.toBeNull();
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(10_000);
      sink?.onData?.(Buffer.from('data: {}\n'));
    }
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });

  it('count_tokens 用量探测不点亮横幅;真实采样仍点亮', () => {
    const sid = 's7';
    runTurn(sid, 'sdk-7');
    const observer = createClaudeSessionActivityResponseObserver(() => sid);
    const ctx = {
      reqId: 1,
      method: 'POST',
      url: '/v1/messages/count_tokens?beta=true',
      upstreamBase: 'https://up',
      status: 200,
      responseHeaders: {},
      requestBody: Buffer.alloc(0),
      requestHeaders: { 'x-claude-code-session-id': 'sdk-7' },
    };
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    expect(observer(ctx)).toBeNull();
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    expect(broadcasts).not.toContainEqual({ sessionId: sid, active: true });

    const sink = observer({ ...ctx, url: '/v1/messages' });
    expect(sink).not.toBeNull();
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });
});
