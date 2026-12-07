/**
 * claude-session-background-activity 单测 —— 锁四条核心语义:
 *  1. turn 结束后的 API 活动(超过宽限)才点亮;turn 期间 / 收尾余波不点亮;
 *  2. 静默超窗自动熄灭(定时器路径),期间持续活动则续档;
 *  3. sdkSessionId 粘滞缓存:rewind 换新 id 后,旧 id 的遗留子 agent 请求仍能归因;
 *  4. 重复 not-running 状态不得推后 turn 结束时刻(否则后台活动被永久掩盖)。
 *  5. 插件引擎回合外工作(回合外输出、回合结束仍未完成的工具调用)点亮同一份状态并通知
 *     Agent Island;没有回合外工作的插件不触发。
 *  6. 后台命令仍在工作:Claude Code 的任务快照与本机执行器(cindy_exec)的上报各记各的,任一为真即点亮。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentEvent } from '@cindy/maker-core/events';
import {
  clearClaudeSessionBackgroundActivity,
  clearPluginEngineBackgroundActivity,
  createClaudeSessionActivityResponseObserver,
  getClaudeSessionBackgroundActivity,
  hasWorkingBackgroundCommand,
  listActiveClaudeBackgroundActivitySessions,
  listClaudeBackgroundCommandWorkSessions,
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
    recordClaudeApiActivity(sdkId, sessionId); // turn 期间的主线流量(顺带建立粘滞映射)
    noteClaudeSessionTurnState(sessionId, false);
  }

  it('turn 结束后超过宽限的活动点亮;turn 期间与收尾余波不点亮', () => {
    const sid = 's1';
    noteClaudeSessionTurnState(sid, true);
    recordClaudeApiActivity('sdk-1', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false); // turn 期间

    noteClaudeSessionTurnState(sid, false);
    vi.advanceTimersByTime(1_000);
    recordClaudeApiActivity('sdk-1', sid); // 宽限内的收尾余波
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

    vi.advanceTimersByTime(TURN_END_GRACE_MS);
    recordClaudeApiActivity('sdk-1', sid); // 宽限之后仍有流量 = 后台任务
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    expect(broadcasts).toContainEqual({ sessionId: sid, active: true });
  });

  it('静默超窗自动熄灭并广播;持续活动续档', () => {
    const sid = 's2';
    runTurn(sid, 'sdk-2');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-2', sid);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

    // 持续活动:窗口过半再来一笔,不应熄灭
    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS / 2);
    recordClaudeApiActivity('sdk-2', sid);
    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS - 1_000);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

    // 静默到窗口之外 → 自动熄灭
    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 1_000);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    expect(broadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
  });

  it('粘滞缓存:rewind 换新 sdkSessionId 后,旧 id 的请求仍归因到会话', () => {
    const sid = 's3';
    runTurn(sid, 'sdk-old'); // sdk-old 在 turn 期间解析成功,进入粘滞缓存
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    // 遗留子 agent 拿旧 id 发请求,活跃会话表已换新 id → 解析返回 null
    recordClaudeApiActivity('sdk-old', null);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    // 从未解析成功过的 id:无从归因,不点亮任何会话
    recordClaudeApiActivity('sdk-unknown', null);
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });

  it('重复 not-running 边沿不推后 turn 结束时刻(后台活动不被掩盖)', () => {
    const sid = 's4';
    runTurn(sid, 'sdk-4');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    noteClaudeSessionTurnState(sid, false); // 重复 false:必须是 no-op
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

    // 再次结束 turn 并点亮,然后 clear(模拟 closeSession)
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

    // s-a 点亮,s-b 只跑 turn 未点亮 → 列表只含 s-a
    runTurn('s-a', 'sdk-a');
    runTurn('s-b', 'sdk-b');
    vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
    recordClaudeApiActivity('sdk-a', 's-a');
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual(['s-a']);

    // s-b 也点亮 → 两个都在
    recordClaudeApiActivity('sdk-b', 's-b');
    expect(new Set(listActiveClaudeBackgroundActivitySessions())).toEqual(new Set(['s-a', 's-b']));

    // clear s-a(closeSession)→ 只剩 s-b;s-b 静默超窗 → 空
    clearClaudeSessionBackgroundActivity('s-a');
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual(['s-b']);
    vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 1_000);
    expect(listActiveClaudeBackgroundActivitySessions()).toEqual([]);
  });

  // 插件引擎回合外工作(2026-11-20 Antigravity):回答完仍在推分支、建 PR、定时查 CI,
  // 任务里看不出在跑。最小失败输入:回合结束时还有一条没报完成的工具调用 —— 旧实现在
  // 回合结束时一律熄灭。从没有回合外工作的插件不得触发。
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

    // #13004 (unit): observePluginEngineEvent 接到补全的常驻命令输入后，两轮结束都应保持空闲。
    // 相邻用例仅覆盖普通工具的完成与超时，没有覆盖未返回结果的服务与真正工作并存。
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

    // #13004 / #13017:Antigravity 的 run_command 带 `IsDaemon: true` 起本地 dev server 时，
    // 服务活着就永远不报 completed，命令本身也不会自己结束。它与 Claude Code 的
    // `backgroundCommandKind=service` 同类：不能当成「Agent 还在跑，所以任务在运行中」。
    // 最小失败输入：回合结束时仍挂着一条 IsDaemon 的服务调用 —— 旧实现让它点亮 31 分钟，
    // 且每轮结束都重新计时。会自己结束的后台工作(构建、测试、等 CI)照旧点亮。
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

      // 没带常驻标记,但命令本身是长驻开发服务(与 CC 后台命令分类同一判据)。
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('vite', undefined, { command: 'vite --host 0.0.0.0' }));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      // 对照:同一个 Agent 里会自己结束的后台工作照旧点亮。
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('checks', undefined, { command: 'pnpm test:unit:related' }));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
    });

    // ACP 真实形态先发空入参的 tool_call，再用 tool_call_update 补齐入参：
    // 同一 toolUseId 会发两条 tool_use(第二条带 acpInputPatch)。第一条已经把 id 记进
    // engineOpenTools，补上常驻标记时只跳过新增是不够的，必须把那条 id 撤掉。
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

    // #13001: ACP `plan` / `plan_update` 翻译成带 `runtimeActivity: 'snapshot'` 的合成
    // `update_plan` tool_use，永远没有配对的 tool_result（与 maker-core 的 observeTurnControl
    // / observeToolLoop 同口径）。
    // 现有覆盖缺口：相邻用例只覆盖普通工具与常驻服务，没有覆盖展示用快照型 tool_use。
    // 最小失败输入：回合内发一条 `runtimeActivity: 'snapshot'` 的 `update_plan` 后结束回合。
    // tier: unit（纯内存状态机 + fake timers）。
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

      // 回合外发出的计划快照只按 30s 静默窗点亮，不会因为留在 engineOpenTools 而撑满 31 分钟。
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

    // 2026-12-02 回归(远程 ACP 会话中断 remote_agent_restarted 后在途 tool_use 永久滞留):
    // - 生产入口与可观察结果: observePluginEngineEvent + noteClaudeSessionTurnState;
    //   终态错误或取消/非 end_turn 的 done 结束后及后续正常回合结束都不得误亮「正在后台继续工作」。
    // - 现有覆盖缺口: 相邻用例只测了正常 tool_result 收口与常驻服务/快照过滤,未覆盖异常终态丢结果。
    // - 最小失败输入: 回合内 tool_use 后直接收到终态 error / cancelled done(无 tool_result),再结束回合。
    // - tier: unit(纯内存状态机与托管时钟)。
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

      // 后续任意正常回合结束也不得被旧在途调用重新点亮。
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('later-bash'));
      observePluginEngineEvent(sid, toolResult('later-bash'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    // 2026-12-02 回归(区分非终态/后台事件与空闲态远端终态断连):
    // - 生产入口与可观察结果: observePluginEngineEvent 对非终态 error、turnScope='background'
    //   的 done/error 保留进行中调用,而空闲态前台终态 error 立即熄灭后台活动。
    // - 现有覆盖缺口: 前一条表驱动只验证了前台终态清空,未覆盖不该误清的分支与空闲态断连。
    // - 最小失败输入: tool_use 后收 isTerminal:false 或 turnScope:'background' 的 done/error,
    //   以及空闲态刚出后台文本后收 remote_agent_closed。
    // - tier: unit。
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

      // 空闲态下远端进程异常退出:即使刚产生过后台文本输出,终态 error 也应立刻熄灭。
      observePluginEngineEvent(sid, { type: 'text', turnScope: 'background', data: { text: 'working' } });
      observePluginEngineEvent(sid, {
        type: 'error',
        data: { reason: 'remote_agent_closed', isTerminal: true },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    // 2026-12-02 回归(远程 ACP 连接释放旧进程时仅清插件引擎态,不误清本机 cindy_exec 后台命令与 CC proxy):
    // - 生产入口与可观察结果: clearPluginEngineBackgroundActivity 立即熄灭插件引擎后台活动与无执行器命令时的
    //   Agent Island,同时保留 noteExecutorBackgroundCommandWork(及对应的 Island 聚合态)与 CC proxy 活跃态。
    // - 现有覆盖缺口: clearClaudeSessionBackgroundActivity 会连带清空 executorCommandWork。
    // - 最小失败输入: 同时存在未完成 ACP 工具与本机 executorCommandWork / CC proxy 活动,调 clearPluginEngineBackgroundActivity。
    // - tier: unit。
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

      // 仅清插件引擎侧:状态栏熄灭,本机执行器命令工作态与 Agent Island 聚合态保持点亮。
      clearPluginEngineBackgroundActivity(sid);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);
      expect(island.at(-1)).toEqual({ sessionId: sid, active: true });

      // 无本机执行器命令时,clearPluginEngineBackgroundActivity 应同步熄灭 Agent Island。
      const sidOnlyEngine = 'acp-remote-reset-only-engine';
      noteClaudeSessionTurnState(sidOnlyEngine, true);
      observePluginEngineEvent(sidOnlyEngine, toolUse('remote-tool-2'));
      noteClaudeSessionTurnState(sidOnlyEngine, false);
      expect(island.at(-1)).toEqual({ sessionId: sidOnlyEngine, active: true });
      clearPluginEngineBackgroundActivity(sidOnlyEngine);
      expect(getClaudeSessionBackgroundActivity(sidOnlyEngine)).toBe(false);
      expect(island.at(-1)).toEqual({ sessionId: sidOnlyEngine, active: false });

      // CC proxy 活跃态不被 clearPluginEngineBackgroundActivity 误清。
      const sidProxy = 'cc-proxy-preserved';
      noteClaudeSessionTurnState(sidProxy, true);
      noteClaudeSessionTurnState(sidProxy, false);
      vi.advanceTimersByTime(TURN_END_GRACE_MS + 100);
      recordClaudeApiActivity('sdk-proxy-1', sidProxy);
      expect(getClaudeSessionBackgroundActivity(sidProxy)).toBe(true);
      clearPluginEngineBackgroundActivity(sidProxy);
      expect(getClaudeSessionBackgroundActivity(sidProxy)).toBe(true);
    });

    // 2026-12-02 回归(ACP 子代理 acp:subagent 变 idle 只发 tool_result_full 不发 tool_result):
    // - 生产入口与可观察结果: observePluginEngineEvent 收到 tool_result_full 时收口 engineOpenTools,
    //   避免子代理结束后回合落空仍持续点亮 31 分钟。
    // - 现有覆盖缺口: 相邻用例仅发送 tool_result,未覆盖只发 tool_result_full 的协议路径。
    // - 最小失败输入: tool_use('acp-subagent-1') → tool_result_full('acp-subagent-1') → 回合结束。
    // - tier: unit。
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

      // 子代理跨回合完成后,仅按 30s 静默窗熄灭,不撑满 31 分钟。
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

    // 2026-12-02 回归(陈旧未完成调用超时后未被逐出,后续新回合结束刷新 lastTurnEndAt 导致反复复活):
    // - 生产入口与可观察结果: 未完成调用的 31 分钟静默上限锚定在其自身进入回合外等待的时刻,
    //   既不会被中途短回合无限续命,超时逐出后也不会在后续新回合结束时重新点亮。
    // - 现有覆盖缺口: 相邻上限用例在 31 分钟熄灭后即结束,未验证中途短回合与超时后新回合。
    // - 最小失败输入: 回合 1 留未完成工具 → +10min 短回合 2 → 到 31min 应按原基准熄灭 → +50min 回合 3 不复活。
    // - tier: unit。
    it('未完成调用不被后续短回合无限续命,超时逐出后新回合结束不会复活', () => {
      const sid = 'acp-stale-cap';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('leaked-call'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // +10min 跑一轮无关短回合:不刷新 leaked-call 的 31 分钟截止基准。
      vi.advanceTimersByTime(10 * 60_000);
      noteClaudeSessionTurnState(sid, true);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
      vi.advanceTimersByTime(20_000);
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // 距离回合 1 结束满 31 分钟时即刻熄灭并逐出(无需再等 10 分钟)。
      vi.advanceTimersByTime(21 * 60_000 - 20_000 + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      // +20min 后再跑一轮正常回合:已逐出的 leaked-call 绝不再复活。
      vi.advanceTimersByTime(20 * 60_000);
      noteClaudeSessionTurnState(sid, true);
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      // 休眠/时钟跳变(offTimer 尚未触发)后直接进新回合:新回合启动前已超 31 分钟的旧调用同样被逐出。
      const sidSleep = 'acp-stale-clock-jump';
      noteClaudeSessionTurnState(sidSleep, true);
      observePluginEngineEvent(sidSleep, toolUse('before-sleep'));
      noteClaudeSessionTurnState(sidSleep, false);
      expect(getClaudeSessionBackgroundActivity(sidSleep)).toBe(true);
      vi.setSystemTime(Date.now() + 32 * 60_000);
      noteClaudeSessionTurnState(sidSleep, true);
      noteClaudeSessionTurnState(sidSleep, false);
      expect(getClaudeSessionBackgroundActivity(sidSleep)).toBe(false);

      // 多工具交叉过期:先发起的 tool-a 到 31 分钟逐出后,晚发起的 tool-b 仍按自身 waitSince 保持活跃。
      const sidMulti = 'acp-multi-tool-cap';
      noteClaudeSessionTurnState(sidMulti, true);
      observePluginEngineEvent(sidMulti, toolUse('tool-a'));
      noteClaudeSessionTurnState(sidMulti, false);
      vi.advanceTimersByTime(15 * 60_000);
      noteClaudeSessionTurnState(sidMulti, true);
      observePluginEngineEvent(sidMulti, toolUse('tool-b'));
      noteClaudeSessionTurnState(sidMulti, false);
      vi.advanceTimersByTime(17 * 60_000); // 距 tool-a 已 32min(过期),距 tool-b 仅 17min(仍活跃)
      expect(getClaudeSessionBackgroundActivity(sidMulti)).toBe(true);
      vi.advanceTimersByTime(14 * 60_000 + 100); // 距 tool-b 满 31min 后熄灭
      expect(getClaudeSessionBackgroundActivity(sidMulti)).toBe(false);
    });

    // 2026-12-03 回归(前台主回合报错/取消只结束主回合工具,不应清除仍在运行的独立 acp:subagent;
    // 只有进程/连接终态或子代理自身 tool_result_full 才清除独立子代理):
    // - 生产入口与可观察结果: 回合 1 遗留独立 acp:subagent 后,回合 2 触发主回合工具并因额度/请求报错
    //   或取消收尾时,主回合工具被清、独立子代理后台提示保留;进程退出/远端重启或 tool_result_full 后熄灭。
    // - 现有覆盖缺口: 上方终态清理用例仅覆盖主回合普通工具,未覆盖主回合失败与独立子代理共存场景。
    // - 最小失败输入: acp:subagent 运行中 → 新回合发普通 tool_use 并报 isTerminal:true 额度错误 → 回合结束。
    // - tier: unit。
    it('主回合报错或取消只清主回合工具、保留独立 acp:subagent;进程退出或子代理完成后才清账', () => {
      const sid = 'acp-subagent-survives-turn-error';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-live', toolName: 'acp:subagent', input: { name: 'Worker' } },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // 回合 2 遇到额度错误:只清本回合普通工具,保留上一回合仍在跑的独立子代理。
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('main-turn-tool'));
      observePluginEngineEvent(sid, {
        type: 'error',
        data: { message: 'quota exceeded', isTerminal: true },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // 回合 3 被用户取消:独立子代理依然保留。
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('cancelled-turn-tool'));
      observePluginEngineEvent(sid, {
        type: 'done',
        data: { status: 'cancelled', stopReason: 'cancelled' },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // 子代理收到 tool_result_full 后熄灭(说明主回合工具早已清理,不靠主回合工具撑着)。
      observePluginEngineEvent(sid, {
        type: 'tool_result_full',
        data: { toolUseId: 'acp-subagent-live', fullText: '', isError: false },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      // ACP 进程退出或远端重启(runtime 级终态)连同独立子代理一并清账。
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

    // 2026-12-03 回归(同一工具晚到的普通 acpInputPatch 不得重置已有 waitSince,也不得复活已过期工具):
    // - 生产入口与可观察结果: 跨回合等待 20 分钟的工具在新前台回合收到普通 acpInputPatch 后,
    //   仍按原 31 分钟基准熄灭;超时逐出后晚到的普通补参不会复活;常驻服务补参仍立即撤回。
    // - 现有覆盖缺口: 既有 acpInputPatch 用例仅验证常驻服务撤回,未验证普通补参对既有 waitSince 的保护。
    // - 最小失败输入: 回合 1 留工具 → +20min 新回合发普通 acpInputPatch → +11min 应按原基准熄灭。
    // - tier: unit。
    it('普通 acpInputPatch 保留既有等待起点、不顺延 31 分钟上限也不复活已逐出工具', () => {
      const sid = 'acp-patch-preserves-wait-since';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('long-tool'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // 等待 20 分钟后进入新前台回合,收到同一工具的普通补参(非服务)。
      vi.advanceTimersByTime(20 * 60_000);
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'long-tool', input: { command: 'pnpm test' }, acpInputPatch: true },
      });
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // 距最初进入回合外等待满 31 分钟即熄灭,而非被新回合重置后再等 31 分钟。
      vi.advanceTimersByTime(11 * 60_000 + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      // 已逐出后再来普通 acpInputPatch,不复活该工具。
      observePluginEngineEvent(sid, {
        type: 'tool_use',
        data: { toolUseId: 'long-tool', input: { command: 'pnpm test' }, acpInputPatch: true },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    });

    // 2026-12-03 回归(PR #15139 P1: session 级 engineActivityAt 不得顺延无关陈旧未完成调用的 31 分钟上限):
    // - 生产入口与可观察结果: 旧工具 A 遗留未收口期间,无关后台输出(text / 工具 B)跨越 A 的 31 分钟原截止时刻
    //   后结束时,A 已按自身 waitSince 到期逐出,仅在 B 的 30s 静默窗后即熄灭,不会被 A 再续亮 31 分钟;
    //   同时独立 acp:subagent 的 agent_task_update(running) 只刷新其自身上限、不刷新 A。
    // - 现有覆盖缺口: 上方多工具用例未在 A 过期前后穿插无关后台输出事件。
    // - 最小失败输入: A 遗留 → +20min/+35min 无关后台输出结束 → 30s 后断言 active === false。
    // - tier: unit。
    it('无关后台输出不顺延陈旧工具上限;独立子代理进度只刷新自身上限', () => {
      const sid = 'acp-unrelated-bg-no-extend';
      noteClaudeSessionTurnState(sid, true);
      observePluginEngineEvent(sid, toolUse('stale-tool-a'));
      noteClaudeSessionTurnState(sid, false);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // +20min: 无关后台工具 B 启动并发出后台文本输出(推动 session 级 engineActivityAt)。
      vi.advanceTimersByTime(20 * 60_000);
      observePluginEngineEvent(sid, toolUse('bg-tool-b', 'background'));
      observePluginEngineEvent(sid, {
        type: 'text',
        turnScope: 'background',
        data: { text: 'working on B', isFinal: true },
      });
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // +15min(距 A 已 35min,超过 A 原 31min 截止;距 B 仅 15min): B 结束。
      vi.advanceTimersByTime(15 * 60_000);
      observePluginEngineEvent(sid, toolResult('bg-tool-b', 'background'));
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);

      // B 结束后的 30s 静默窗过完即熄灭(A 已被按自身 waitSince 逐出,不得再撑 31 分钟)。
      vi.advanceTimersByTime(ACTIVITY_WINDOW_MS + 100);
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      // 独立子代理 B 持续上报 agent_task_update(running) 只刷新自身上限,不刷新陈旧工具 A。
      const sidSub = 'acp-subagent-own-progress';
      noteClaudeSessionTurnState(sidSub, true);
      observePluginEngineEvent(sidSub, toolUse('stale-tool-a'));
      observePluginEngineEvent(sidSub, {
        type: 'tool_use',
        data: { toolUseId: 'acp-subagent-b', toolName: 'acp:subagent', input: { name: 'LongWorker' } },
      });
      noteClaudeSessionTurnState(sidSub, false);
      expect(getClaudeSessionBackgroundActivity(sidSub)).toBe(true);

      // +20min: 子代理 B 上报 running 进度(仅刷新 B 的 waitSince 至 +20min;A 仍锚定在 0)。
      vi.advanceTimersByTime(20 * 60_000);
      observePluginEngineEvent(sidSub, {
        type: 'agent_task_update',
        data: { provider: 'acp', taskId: 'acp-subagent-b', status: 'running' },
      });

      // +15min(距起点 35min): A 已超 31min 逐出,B 距上次进度仅 15min 仍保持活跃。
      vi.advanceTimersByTime(15 * 60_000);
      expect(getClaudeSessionBackgroundActivity(sidSub)).toBe(true);

      // B 上报完成终态后立即熄灭(确认 A 已被逐出,不再继续点亮)。
      observePluginEngineEvent(sidSub, {
        type: 'agent_task_update',
        data: { provider: 'acp', taskId: 'acp-subagent-b', status: 'completed' },
      });
      expect(getClaudeSessionBackgroundActivity(sidSub)).toBe(false);
    });
  });

  // 「后台命令仍在工作」:回合收尾时测试、构建这类命令没跑完,任务列表要显示运行中而不是已结束
  // (与 Codex / Pi 命令没跑完回合就不结束一致)。长驻服务不算;只影响展示。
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
      // 种类未知(没见过启动它的命令)按工作算。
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

      noteClaudeSessionBackgroundCommandWork(sid, false); // 命令跑完,CLI 即将自动开新一轮
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS - 1);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);

      noteClaudeSessionTurnState(sid, true); // 续跑那一轮开始:运行态接管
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

    // 2026-12-02 回归(Antigravity 插件引擎经 cindy_exec 后台跑测试,回合先结束):Agent 在另一台电脑上
    // 运行的任务,后台命令在本机执行器里跑,工具调用立即返回、Agent 的任务表里没有它,修复前回合一结束
    // 任务就显示空闲。执行器的上报与 Claude Code 快照分开记:远程任务不读快照,本机快照报「没有」
    // 也盖不掉它。最小失败输入:回合内执行器报有 → 回合结束。
    it.each([
      ['插件引擎会话', 'acp'],
      ['远程 Claude Code 会话', 'claude-code'],
    ] as const)('%s:执行器上报的后台命令点亮,快照盖不掉,唤醒那一轮接上后让位', (_label, kind) => {
      const sid = `exec-${kind}`;
      noteClaudeSessionTurnState(sid, true);
      if (kind === 'acp') {
        // 插件引擎在回合内调用 cindy_exec 的 Bash:后台启动立即返回结果,没有未完成的工具调用。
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
      // 不是「仍在调模型」的后台子任务。
      expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);

      syncBackgroundCommandWork({ id: sid, agentDeviceId: 'other-computer', listBackgroundTasks: () => [] });
      noteClaudeSessionBackgroundCommandWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS * 2);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([sid]);

      // 命令退出:保持到唤醒那一轮开始,随后让位给运行态;那一轮结束后不再亮。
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
      // 执行器随任务关闭补来的熄灭不重建状态。
      noteExecutorBackgroundCommandWork(sid, 'new', false);
      expect(listClaudeBackgroundCommandWorkSessions()).toEqual([]);
      expect(workBroadcasts.at(-1)).toEqual({ sessionId: sid, active: false });
    });

    // 2026-12-05 回归（手机 / 跨设备列表与 Agent Island 感知本机与执行器工作类后台命令）：
    // - 依据：本机 Claude Code 后台工作命令（如卡住的 git status）或远程 cindy_exec 工作命令在回合结束后
    //   仍未退出时，Desktop 列表已由 commandWorkBroadcaster 点亮，但此前本机快照未通知 Agent Island，
    //   导致手机与跨设备将其归为待处理、点完成时又因后台任务仍活跃被宿主拒绝归档。
    // - 覆盖缺口：原用例断言本地 CC 快照不触发 pluginEngineListener。
    // - 最小失败输入：挂载 pluginEngineListener → noteClaudeSessionBackgroundCommandWork(true) → 回合结束。
    // - tier：unit（vi.useFakeTimers，无外部依赖）。
    it.each([
      ['本机 Claude Code 快照', 'local-cc', (sid: string, active: boolean) => noteClaudeSessionBackgroundCommandWork(sid, active)],
      ['本机执行器 cindy_exec', 'remote-exec-island', (sid: string, active: boolean) => noteExecutorBackgroundCommandWork(sid, 'exec-1', active)],
    ] as const)('%s后台工作命令同步通知 Agent Island，唤醒新回合平滑交接、超时静默熄灭', (_label, sid, setWork) => {
      const island: Array<[string, boolean, boolean]> = [];
      setPluginEngineBackgroundWorkListener((id, active, options) => island.push([id, active, options.turnStarting]));

      // 回合进行中不重复点亮；回合结束即点亮，续跑空窗内不闪断，新回合开始以 turnStarting: true 让位。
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

      // 无新回合到来时，续跑空窗到期后以 turnStarting: false 静默熄灭。
      setWork(sid, true);
      noteClaudeSessionTurnState(sid, false);
      setWork(sid, false);
      vi.advanceTimersByTime(COMMAND_WORK_END_GRACE_MS);
      expect(island.slice(-2)).toEqual([
        [sid, true, false],
        [sid, false, false],
      ]);

      // 关闭任务进程立即熄灭，不等续跑空窗。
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
    // 长流持续 onData:每次推进都在窗口内刷新,不熄灭
    for (let i = 0; i < 10; i += 1) {
      vi.advanceTimersByTime(10_000);
      sink?.onData?.(Buffer.from('data: {}\n'));
    }
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });

  // #8671: /context 卡片(getContextUsage,默认 detail:'full')让 CLI 对每类输入各发
  // 一笔 count_tokens 计量请求 —— 不生成 token、也不是后台子 agent 的采样流量。
  // 观察器与请求侧路由 transform(anthropic-compat-proxy-host)共用同一判据:这类
  // 探测不得点亮「后台子任务运行中」;真实 /v1/messages 采样仍照常点亮。URL 带
  // ?beta=true 是 SDK 实际发出的形态(providerUpstreamErrorObserver.test 已录),
  // 判据必须剥 query 后按后缀匹配。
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
    // 探测后立刻核查:若被误记为活动,此刻(宽限外的首笔)就会点亮。
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(false);
    expect(broadcasts).not.toContainEqual({ sessionId: sid, active: true });

    // 对照:同一时刻的真实采样请求照常建 sink 并点亮。
    const sink = observer({ ...ctx, url: '/v1/messages' });
    expect(sink).not.toBeNull();
    expect(getClaudeSessionBackgroundActivity(sid)).toBe(true);
  });
});
