/**
 * claude-session-background-activity —— 「turn 已结束但该会话的 CC 子进程仍在
 * 调模型」的检测与广播(2026-07-13 假停止烧 token 事故的产品修复,方案:保留
 * 后台子任务,但必须对用户可见 + 可一键全停)。
 *
 * 背景:Claude Code 的后台子 agent 不跟随单个 turn 的生死 —— turn 报错 / 结束后
 * 它们继续在常驻子进程里跑、持续调 API 计费,而 UI 的运行状态只看 turn,用户
 * 看到「已停止」却在持续扣费。本模块以 loopback proxy 观察到的 per-session API
 * 活动为信号(代码确定性,规则 9),在「无 turn 在跑 + turn 结束之后仍有 API
 * 活动」时判定该会话存在后台活动,推给 renderer 显示横幅与「全部停止」入口
 * (全停 = host 调 maker.closeSession 杀常驻子进程,会话下次发消息自动续)。
 *
 * 判定式:active :=
 *      !turnRunning
 *   && lastTurnEndAt > 0                                    // 本次 app 生命周期内跑过 turn
 *   && lastActivityAt > lastTurnEndAt + TURN_END_GRACE_MS   // 排除 turn 自身收尾的余波
 *   && now - lastActivityAt <= ACTIVITY_WINDOW_MS           // 静默超窗自动熄灭
 *
 * sdkSessionId 粘滞缓存:rewind 重建(三件套)后活跃 handle 换新 sdkSessionId,
 * 而遗留子 agent 仍拿旧 id 发请求 —— resolver 只认当前活跃 id 会漏归因(正是
 * 事故里的形态),这里把解析成功过的映射记住(容量有限防无界),旧 id 请求仍能
 * 归到会话。
 *
 * 覆盖边界:仅本机 claude-code 会话(信号源是本机 loopback proxy)。SSH 远程
 * 工作区的 CC 进程与 proxy 都在远端,本模块观察不到;codex 无子 agent 概念,
 * 不在本期范围。
 *
 * 第二个信号源 —— 插件引擎(ACP,2026-11-20):有的外部 Agent 先回答 prompt(回合结束),
 * 再自己接着干活(推分支、建 PR、隔几分钟查一次 CI)。maker-core 把这段输出标成
 * turnScope:'background',回合结束时没报完成的工具调用也保持未完成
 * (agents/acp/translator.ts)。observePluginEngineEvent 据此点亮同一份状态,
 * 状态栏、任务列表、「全部停止」与归档守卫因此照常生效;从没有回合外工作的插件
 * 不会触发。判定在上式之外再并上两条(仍要求 !turnRunning && lastTurnEndAt > 0):
 *      engineActivityAt >= lastTurnEndAt && now - engineActivityAt <= ACTIVITY_WINDOW_MS
 *   || 有未完成的工具调用 && now - 该调用的 waitSince <= PLUGIN_ENGINE_OPEN_WORK_CAP_MS
 * (其中每个调用的 waitSince 独立锚定在其进入回合外等待的时刻,不受其他无关后台事件顺延,
 * 超时即逐出,不被后续新回合顺延或复活。)
 * 回合外事件本身就是确定信号,不需要 proxy 那段收尾宽限。插件引擎的这部分另外通知
 * Agent Island(setPluginEngineBackgroundWorkListener),其他设备与手机的任务列表也显示运行中;
 * 内置引擎不经过这条通知。
 *
 * 常驻服务不算工作(2026-11-26,#13004):Agent 用 `IsDaemon: true`(或 `pnpm dev` 这类
 * 长驻开发命令)起本地服务时,服务活着就一直不会报 completed。这类调用与 Claude Code 的
 * `backgroundCommandKind=service` 同类 —— 命令本身不会自己结束,回合结束后的「仍在工作」
 * 不能再靠它撑 31 分钟,否则每轮结束都重新点亮一次(见 isLongRunningPluginEngineTool)。
 */

import type { ResponseObserver } from '@cindy/anthropic-compat-proxy';
import { isTerminalAgentErrorEvent, type AgentEvent } from '@cindy/maker-core/events';
import { classifyBackgroundCommand } from '@cindy/maker-core/background-command-kind';
import { createLogger } from '../logger.js';

const log = createLogger('claude-bg-activity');

/** 活动静默窗:超过该时长没有任何 API 活动即视为后台任务已停。 */
const ACTIVITY_WINDOW_MS = 30_000;
/** turn 结束后的宽限:排除最后一笔主线请求的收尾字节被误判为后台活动。 */
const TURN_END_GRACE_MS = 2_500;
/** sdkSessionId → sessionId 粘滞缓存容量(防无界;单机会话数远小于此)。 */
const STICKY_CACHE_LIMIT = 512;
/** 响应流 onData 的记录节流:SSE 每 chunk 都进,毫秒级 set 也没必要。 */
const STREAM_TOUCH_THROTTLE_MS = 5_000;
/**
 * 后台命令结束 → CLI 自动续跑那一轮开始之间的空窗。期间保持「仍在工作」,任务列表不会先闪成
 * 已结束再亮回来;续跑没来时到点熄灭。
 */
const COMMAND_WORK_END_GRACE_MS = 5_000;
/**
 * 插件引擎留着未完成的工具调用时,最多亮这么久没有新动静。maker-core 在 30 分钟无动静时
 * 收尾这些调用(ACP_OPEN_TOOL_QUIET_CAP_MS),结果到达后按上面的静默窗熄灭;这里多留 1 分钟,
 * 只兜住另一台电脑上运行的引擎断开、收尾结果到不了的情况。
 */
const PLUGIN_ENGINE_OPEN_WORK_CAP_MS = 31 * 60_000;
/** 插件引擎回合外算作「在工作」的输出(状态类事件不算)。 */
const PLUGIN_ENGINE_WORK_EVENT_TYPES: ReadonlySet<string> = new Set([
  'text',
  'thinking',
  'tool_use',
  'tool_result',
  'tool_result_full',
]);
/**
 * 工具入参里表示「这次调用是常驻服务」的标记。Antigravity 的 run_command 用 `IsDaemon`,
 * 其他 ACP Agent 可能用 snake_case;键名匹配本身已够窄,值必须真的是布尔 true。
 */
const PLUGIN_ENGINE_DAEMON_FLAG_KEY = /^is_?daemon$/i;
/** 工具入参里承载命令行文本的键(大小写不敏感);只有这些键的值参与长驻命令分类。 */
const PLUGIN_ENGINE_COMMAND_KEYS: ReadonlySet<string> = new Set([
  'command',
  'commandline',
  'command_line',
  'cmd',
  'script',
]);

/**
 * 插件引擎的工具调用是不是「不会自己结束的常驻服务」(dev server / watcher / daemon)。
 *
 * 两条判据,与 Claude Code 的后台命令同口径(background-command-kind、#10786):
 *  1. Agent 在入参里显式标了常驻(`IsDaemon: true`)—— 服务活着就永远不会报 completed;
 *  2. 命令行本身是长驻开发服务(`pnpm dev`、`vite`、`docker compose up`…),即使没带标记。
 * 拿不准(入参不是对象、没有命令文本、命令拆不干净)一律按「会自己结束的工作」处理:
 * 宁可多亮一次运行中,也不让真实的构建/测试/等 CI 在任务列表里消失。
 */
export function isLongRunningPluginEngineTool(input: unknown): boolean {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return false;
  const fields = input as Record<string, unknown>;
  for (const [key, value] of Object.entries(fields)) {
    if (value === true && PLUGIN_ENGINE_DAEMON_FLAG_KEY.test(key)) return true;
  }
  for (const [key, value] of Object.entries(fields)) {
    if (typeof value !== 'string' || !PLUGIN_ENGINE_COMMAND_KEYS.has(key.toLowerCase())) continue;
    if (classifyBackgroundCommand(value) === 'service') return true;
  }
  return false;
}

interface EngineOpenToolEntry {
  /** 进入回合外等待的基准时刻;null = 仍在发起它的前台回合内运行(等该回合结束时钉为 lastTurnEndAt)。 */
  waitSince: number | null;
  /** 是否为独立 ACP 子代理(`acp:subagent`):不随主回合报错/取消结束,只随子代理终态或进程结束/释放清账。 */
  subagent: boolean;
}

interface SessionActivityState {
  lastActivityAt: number;
  /** 最近一次 turn 结束时刻;0 = 本次 app 生命周期内还没跑完过 turn。 */
  lastTurnEndAt: number;
  turnRunning: boolean;
  active: boolean;
  offTimer: NodeJS.Timeout | null;
  /** 插件引擎最近一次回合外输出的时刻;0 = 没有。 */
  engineActivityAt: number;
  /**
   * 插件引擎已开始、还没报完成的工具调用: toolUseId → 等待起点与类型。
   * waitSince 超 PLUGIN_ENGINE_OPEN_WORK_CAP_MS 无动静后逐出,
   * 避免陈旧 ID 在后续新回合结束时被反复重新点亮 31 分钟。
   */
  engineOpenTools: Map<string, EngineOpenToolEntry>;
  /** 插件引擎本身（未完成工具 / turnScope:'background'）是否在回合外工作。 */
  engineActive: boolean;
  /** 本机执行器(cindy_exec)工作类后台命令在回合外运行中(含 5s 续跑空窗)。 */
  executorCommandWorkActive: boolean;
  /** 已通知 Agent Island 的聚合状态(engineActive || executorCommandWorkActive)。 */
  islandBackgroundWorkActive: boolean;
  /** 最近一次快照:该会话是否有仍在运行、会自己结束的后台命令(不含长驻服务)。 */
  commandWork: boolean;
  /** 本机执行器(cindy_exec)上报有仍会唤醒会话的后台命令的那些执行器(reporterId)。 */
  executorCommandWork: Set<string>;
  /** 已广播的「回合已结束但后台命令仍在工作」。 */
  commandWorkActive: boolean;
  commandWorkOffTimer: NodeJS.Timeout | null;
}

const states = new Map<string, SessionActivityState>();
/** 解析成功过的 sdkSessionId → xdt sessionId(插入序即 LRU 近似,超限删最老)。 */
const stickySdkToSession = new Map<string, string>();

let broadcaster: ((payload: { sessionId: string; active: boolean }) => void) | null = null;
let commandWorkBroadcaster: ((payload: { sessionId: string; active: boolean }) => void) | null =
  null;
type PluginEngineBackgroundWorkListener = (
  sessionId: string,
  active: boolean,
  options: { turnStarting: boolean },
) => void;
let pluginEngineListener: PluginEngineBackgroundWorkListener | null = null;

/** host 注入:插件引擎回合外工作开始 / 结束(给 Agent Island);null = 卸载。 */
export function setPluginEngineBackgroundWorkListener(fn: PluginEngineBackgroundWorkListener | null): void {
  pluginEngineListener = fn;
}

/** host(register 阶段)注入广播函数;null = 卸载(测试收尾用)。 */
export function setClaudeBackgroundActivityBroadcaster(
  fn: ((payload: { sessionId: string; active: boolean }) => void) | null,
): void {
  broadcaster = fn;
}

function ensureState(sessionId: string): SessionActivityState {
  let st = states.get(sessionId);
  if (!st) {
    st = {
      lastActivityAt: 0,
      lastTurnEndAt: 0,
      turnRunning: false,
      active: false,
      offTimer: null,
      engineActivityAt: 0,
      engineOpenTools: new Map(),
      engineActive: false,
      executorCommandWorkActive: false,
      islandBackgroundWorkActive: false,
      commandWork: false,
      executorCommandWork: new Set(),
      commandWorkActive: false,
      commandWorkOffTimer: null,
    };
    states.set(sessionId, st);
  }
  return st;
}

/** 单个未完成工具调用在回合外可撑住「后台活动」的截止时刻;仍在发起回合内(null)返回 0。 */
function openToolActiveUntil(waitSince: number | null): number {
  if (waitSince === null) return 0;
  return waitSince + PLUGIN_ENGINE_OPEN_WORK_CAP_MS;
}

/** 清理已超过静默上限的陈旧未完成工具调用,防止它们在后续新回合结束时再次点亮 31 分钟。 */
function pruneExpiredEngineOpenTools(st: SessionActivityState, now: number): void {
  if (st.engineOpenTools.size === 0) return;
  for (const [id, entry] of st.engineOpenTools) {
    if (entry.waitSince !== null && now > openToolActiveUntil(entry.waitSince)) {
      st.engineOpenTools.delete(id);
    }
  }
}

type EngineTerminalClearScope = 'none' | 'turn' | 'runtime';

/**
 * 判定插件引擎终态事件需要清理哪一层未完成调用:
 *  - 'runtime': ACP 进程或远程连接本身已结束/重启(`acp-agent-exited`、`remote_agent_restarted`、
 *    `remote_agent_closed` 或带 `remoteCloseReason` 的断连终态),主回合工具与独立子代理(`acp:subagent`)
 *    都已随进程终止,全部清账;
 *  - 'turn': 仅前台主回合异常/取消/非 `end_turn` 结束(如额度错误、请求错误、用户取消),
 *    `AcpUpdateTranslator.finish` 会结算主回合工具但 `AcpSession.finishTurn` 不会杀死独立子代理,
 *    因此只清主回合工具,保留仍在运行的 `acp:subagent`;
 *  - 'none': 后台回合事件(`turnScope === 'background'`)、非终态错误(`isTerminal: false` / `willRetry: true`)、
 *    正常 `done(stopReason === 'end_turn')` 等,不清空未完成调用。
 */
function terminalClearScopeForPluginEngineEvent(
  event: AgentEvent,
  data: Record<string, unknown>,
): EngineTerminalClearScope {
  if (event.turnScope === 'background') return 'none';
  if (event.type === 'error') {
    if (!isTerminalAgentErrorEvent(event)) return 'none';
    const reason = typeof data.reason === 'string' ? data.reason : undefined;
    if (
      reason === 'acp-agent-exited'
      || reason === 'remote_agent_restarted'
      || reason === 'remote_agent_closed'
      || typeof data.remoteCloseReason === 'string'
    ) {
      return 'runtime';
    }
    return 'turn';
  }
  if (event.type === 'done') {
    const reason = typeof data.reason === 'string' ? data.reason : undefined;
    if (reason === 'remote_agent_restarted' || typeof data.remoteCloseReason === 'string') {
      return 'runtime';
    }
    if (data.status === 'cancelled') return 'turn';
    if (typeof data.stopReason === 'string' && data.stopReason.length > 0 && data.stopReason !== 'end_turn') {
      return 'turn';
    }
  }
  return 'none';
}

/** 插件引擎这两条单独能撑住「后台活动」到何时;0 = 撑不住。 */
function engineActiveUntil(st: SessionActivityState): number {
  let until = 0;
  if (st.engineActivityAt > 0 && st.engineActivityAt >= st.lastTurnEndAt) {
    until = st.engineActivityAt + ACTIVITY_WINDOW_MS;
  }
  for (const entry of st.engineOpenTools.values()) {
    const toolUntil = openToolActiveUntil(entry.waitSince);
    if (toolUntil > until) until = toolUntil;
  }
  return until;
}

/** 当前输入下「后台活动」保持到何时;0 = 现在就不成立。 */
function activeUntil(st: SessionActivityState): number {
  if (st.turnRunning || st.lastTurnEndAt <= 0) return 0;
  const proxyUntil =
    st.lastActivityAt > st.lastTurnEndAt + TURN_END_GRACE_MS
      ? st.lastActivityAt + ACTIVITY_WINDOW_MS
      : 0;
  return Math.max(proxyUntil, engineActiveUntil(st));
}

function shouldBeActive(st: SessionActivityState, now: number): boolean {
  return now <= activeUntil(st);
}

function setActive(
  sessionId: string,
  st: SessionActivityState,
  next: boolean,
  options: { turnStarting?: boolean; now?: number } = {},
): void {
  const now = options.now ?? Date.now();
  setEngineActive(
    sessionId,
    st,
    next && !st.turnRunning && st.lastTurnEndAt > 0 && now <= engineActiveUntil(st),
    options.turnStarting === true,
  );
  if (st.active === next) return;
  st.active = next;
  if (!next && st.offTimer) {
    clearTimeout(st.offTimer);
    st.offTimer = null;
  }
  log.info(next ? 'session background activity detected' : 'session background activity cleared', {
    sessionId,
  });
  try {
    broadcaster?.({ sessionId, active: next });
  } catch (err) {
    log.warn('background activity broadcast threw', { sessionId, error: String(err) });
  }
}

function syncIslandBackgroundWork(
  sessionId: string,
  st: SessionActivityState,
  turnStarting: boolean,
): void {
  const next = st.engineActive || st.executorCommandWorkActive;
  if (st.islandBackgroundWorkActive === next) return;
  st.islandBackgroundWorkActive = next;
  try {
    pluginEngineListener?.(sessionId, next, { turnStarting });
  } catch (err) {
    log.warn('plugin engine background work listener threw', { sessionId, error: String(err) });
  }
}

function setEngineActive(
  sessionId: string,
  st: SessionActivityState,
  next: boolean,
  turnStarting: boolean,
): void {
  if (st.engineActive === next) return;
  st.engineActive = next;
  syncIslandBackgroundWork(sessionId, st, turnStarting);
}

/**
 * active 期间按当前输入挂静默倒计时;每次重评都重挂 —— 未完成的工具调用结束后,
 * 熄灭时刻会从 31 分钟上限提前到静默窗。
 */
function armOffTimer(sessionId: string, st: SessionActivityState, now = Date.now()): void {
  if (st.offTimer) clearTimeout(st.offTimer);
  const delay = Math.max(50, activeUntil(st) - now + 50);
  st.offTimer = setTimeout(() => {
    st.offTimer = null;
    evaluate(sessionId, st);
  }, delay);
}

function evaluate(sessionId: string, st: SessionActivityState, now = Date.now()): void {
  pruneExpiredEngineOpenTools(st, now);
  const next = shouldBeActive(st, now);
  setActive(sessionId, st, next, { now });
  if (next) armOffTimer(sessionId, st, now);
}

/**
 * 插件引擎(ACP)任务的事件:记下未完成的工具调用与回合外输出,再重评。
 * 只给 agentKind === 'acp' 的任务调用;回合内的工具调用也要记,回合结束时仍未完成的
 * 那些就是 Agent 还在跑的工作。
 */
export function observePluginEngineEvent(sessionId: string, event: AgentEvent): void {
  const data =
    event.data && typeof event.data === 'object' ? (event.data as Record<string, unknown>) : {};
  const background = event.turnScope === 'background' && PLUGIN_ENGINE_WORK_EVENT_TYPES.has(event.type);
  const now = Date.now();
  let st = states.get(sessionId);
  if (st) pruneExpiredEngineOpenTools(st, now);
  if (event.type === 'tool_use' && typeof data.toolUseId === 'string' && data.toolUseId) {
    // 只记会自己结束的真实工具调用:
    //  1. 展示用快照(`runtimeActivity: 'snapshot'`,如 ACP `plan` / `plan_update` 合成的
    //     `update_plan`)永远没有配对的 `tool_result`,与 maker-core 的 observeTurnControl /
    //     observeToolLoop 同口径,不计入未完成调用;
    //  2. 常驻服务的未完成调用不代表 Agent 还在干活(见 isLongRunningPluginEngineTool),
    //     否则 `pnpm dev` 一停下来就点亮 31 分钟。
    // `input` 是 translator 经 parseMessageToolUse 拍平后的工具入参(maker-shared)。
    // ACP 会先发空入参的 tool_use、再用 tool_call_update 补齐同 id 的入参:补上的入参
    // 才带常驻标记时,先前已记下的 id 必须撤掉,否则服务照样点亮。
    if (data.runtimeActivity === 'snapshot' || isLongRunningPluginEngineTool(data.input)) {
      st?.engineOpenTools.delete(data.toolUseId);
    } else if (data.acpInputPatch === true) {
      // 补参事件只维持已登记调用的既有等待起点(常驻服务已在上方分支撤回),不重置计时、也不复活已逐出的旧调用。
      const existing = st?.engineOpenTools.get(data.toolUseId);
      if (existing && data.toolName === 'acp:subagent') existing.subagent = true;
    } else {
      st ??= ensureState(sessionId);
      const existing = st.engineOpenTools.get(data.toolUseId);
      if (existing) {
        if (data.toolName === 'acp:subagent') existing.subagent = true;
      } else {
        st.engineOpenTools.set(data.toolUseId, {
          waitSince: st.turnRunning ? null : now,
          subagent: data.toolName === 'acp:subagent',
        });
      }
    }
  } else if ((event.type === 'tool_result' || event.type === 'tool_result_full') && st) {
    // ACP 子代理(`acp:subagent`)变 idle 只发 `tool_result_full` 不发 `tool_result`,
    // 与 maker-core/session.ts 及 messagePersistBroadcaster 同口径,两类结果均视为收口。
    const ids = Array.isArray(data.toolUseIds) ? data.toolUseIds : [data.toolUseId];
    for (const id of ids) if (typeof id === 'string') st.engineOpenTools.delete(id);
  } else if (event.type === 'agent_task_update' && st && data.provider === 'acp' && typeof data.taskId === 'string') {
    // 独立 ACP 子代理的进度只刷新其自身的等待起点,不延长其他无关未完成调用的 31 分钟上限;
    // 子代理进入终态时直接收口。
    const entry = st.engineOpenTools.get(data.taskId);
    if (entry?.subagent) {
      if (data.status === 'running') {
        if (entry.waitSince !== null) entry.waitSince = now;
      } else if (data.status === 'completed' || data.status === 'failed' || data.status === 'stopped') {
        st.engineOpenTools.delete(data.taskId);
      }
    }
  } else if (st) {
    const clearScope = terminalClearScopeForPluginEngineEvent(event, data);
    if (clearScope === 'runtime') {
      st.engineOpenTools.clear();
      st.engineActivityAt = 0;
    } else if (clearScope === 'turn') {
      for (const [id, entry] of st.engineOpenTools) {
        if (!entry.subagent) st.engineOpenTools.delete(id);
      }
      if (st.engineOpenTools.size === 0) st.engineActivityAt = 0;
    }
  }
  if (background) {
    st ??= ensureState(sessionId);
    st.engineActivityAt = now;
  }
  if (st && !st.turnRunning) evaluate(sessionId, st, now);
}

/**
 * 判定一笔代理 URL 是否为上下文用量探测(count_tokens 计量端点)。
 *
 * /context 卡片走 SDK getContextUsage(默认 detail:'full'),CLI 会对每类输入各发
 * 一笔 POST /v1/messages/count_tokens(带 ?beta=true query)。这类计量请求不生成
 * token、也不是后台子 agent 的采样流量,却同样带 cc 会话标头穿过 proxy —— 计入
 * 活动的话,用户查一次 /context 就会点亮「后台子任务运行中」横幅(#8671)。
 *
 * 判据与 provider-upstream-error-observer 的 isCountTokensUrl 同源:剥掉 query
 * 后按后缀匹配。真实的 /v1/messages 采样(含上游不支持 count_tokens 时 CLI 可能
 * 的极小计量回退)不受影响,仍照常记为活动。
 */
export function isClaudeContextUsageProbeUrl(url: string): boolean {
  return url.split('?', 1)[0].endsWith('/count_tokens');
}

/**
 * proxy 侧记录一笔该 sdkSessionId 的 API 活动。resolvedSessionId 为 host 用
 * 当前活跃会话表反解的结果(null = 当前解析不到,尝试粘滞缓存兜底)。
 */
export function recordClaudeApiActivity(sdkSessionId: string, resolvedSessionId: string | null): void {
  let sessionId = resolvedSessionId;
  if (sessionId) {
    if (!stickySdkToSession.has(sdkSessionId)) {
      stickySdkToSession.set(sdkSessionId, sessionId);
      if (stickySdkToSession.size > STICKY_CACHE_LIMIT) {
        const oldest = stickySdkToSession.keys().next().value;
        if (oldest !== undefined) stickySdkToSession.delete(oldest);
      }
    }
  } else {
    sessionId = stickySdkToSession.get(sdkSessionId) ?? null;
  }
  if (!sessionId) return;
  const st = ensureState(sessionId);
  st.lastActivityAt = Date.now();
  evaluate(sessionId, st);
}

/**
 * host 的 turn 运行态边沿(register 的 status/isRunning 事件处接线)。
 * 只在真实边沿更新 lastTurnEndAt —— 重复的 not-running 状态若反复推后
 * lastTurnEndAt,后台活动会被永久掩盖。
 */
export function noteClaudeSessionTurnState(sessionId: string, running: boolean): void {
  const st = ensureState(sessionId);
  if (st.turnRunning === running) return;
  const now = Date.now();
  if (running) {
    // 休眠/时钟跳变下 offTimer 可能尚未触发:新回合开始前先逐出已超上限的陈旧工具。
    pruneExpiredEngineOpenTools(st, now);
    st.turnRunning = true;
    // turn 期间的 API 活动是正常主线流量,后台横幅熄灭。
    setActive(sessionId, st, false, { turnStarting: true, now });
  } else {
    st.turnRunning = false;
    st.lastTurnEndAt = now;
    // 只为本回合新遗留的未完成工具(null)锚定等待起点;更早回合遗留的保持原起点,不被顺延。
    for (const entry of st.engineOpenTools.values()) {
      if (entry.waitSince === null) entry.waitSince = now;
    }
    // turn 刚结束:此刻的 lastActivityAt 必然 ≤ lastTurnEndAt,proxy 信号不会立即误亮;
    // 之后若仍有请求进来(后台子 agent),record 路径会重新评估点亮。插件引擎回合结束时
    // 仍有未完成的工具调用则立即点亮(Agent 还在跑它们)。
    evaluate(sessionId, st, now);
  }
  evaluateCommandWork(sessionId, st);
}

// ── 后台命令仍在工作 ─────────────────────────────────────────────────────────
// 后台命令(run_in_background 的 Bash)不调模型,上面的 proxy 信号永远看不到它;回合也不等它
// (长驻服务不能把回合挂住)。但「跑测试、构建」这类会自己结束的命令没跑完时任务其实没做完:
// CLI 会在它结束后自动开新一轮。这里把「回合已结束 + 仍有这类命令在跑」广播给任务列表,
// 显示为运行中,与 Codex / Pi(命令没跑完回合就不结束)一致。只影响展示:不改回合边界、
// 完成提醒、发送排队与停止语义。长驻服务(backgroundCommandKind=service)不计。
//
// 第二个来源 —— 本机执行器(cindy_exec,2026-12-02):Agent 在另一台电脑上运行的任务(插件引擎、远程
// Claude Code 等),run_in_background 的 Bash 在本机执行器里跑,工具调用立即返回,Agent 自己的任务表里
// 没有它;命令退出后由执行器唤醒会话续跑(backgroundJobWakeup.ts)。执行器按本机进程事件上报「仍会唤醒
// 会话的命令有没有」(noteExecutorBackgroundCommandWork),与上面的快照分开记,两者任一为真即算在工作。
// 命令在本机运行,断线、让出名额、连回都不影响它的终态;执行器关闭与会话关闭各自清账。

/** 后台任务快照里是否有仍在运行、会自己结束的后台命令。种类未知按工作算。 */
export function hasWorkingBackgroundCommand(
  tasks: ReadonlyArray<{ taskType?: string; backgroundCommandKind?: 'work' | 'service' }>,
): boolean {
  return tasks.some(
    (task) => task.taskType === 'local_bash' && task.backgroundCommandKind !== 'service',
  );
}

function setCommandWorkActive(
  sessionId: string,
  st: SessionActivityState,
  next: boolean,
  turnStarting = false,
): void {
  if (st.commandWorkOffTimer) {
    clearTimeout(st.commandWorkOffTimer);
    st.commandWorkOffTimer = null;
  }
  const nextExecutorWork = next && st.executorCommandWork.size > 0;
  if (st.executorCommandWorkActive !== nextExecutorWork) {
    st.executorCommandWorkActive = nextExecutorWork;
    syncIslandBackgroundWork(sessionId, st, turnStarting);
  }
  if (st.commandWorkActive === next) return;
  st.commandWorkActive = next;
  try {
    commandWorkBroadcaster?.({ sessionId, active: next });
  } catch (err) {
    log.warn('background command work broadcast threw', { sessionId, error: String(err) });
  }
}

function hasCommandWork(st: SessionActivityState): boolean {
  return st.commandWork || st.executorCommandWork.size > 0;
}

function evaluateCommandWork(sessionId: string, st: SessionActivityState): void {
  if (st.turnRunning) {
    // 回合在跑:列表本来就显示运行中,这一层让位。
    setCommandWorkActive(sessionId, st, false, true);
    return;
  }
  if (hasCommandWork(st)) {
    setCommandWorkActive(sessionId, st, true, false);
    return;
  }
  if (!st.commandWorkActive || st.commandWorkOffTimer) return;
  st.commandWorkOffTimer = setTimeout(() => {
    st.commandWorkOffTimer = null;
    if (st.turnRunning || !hasCommandWork(st)) setCommandWorkActive(sessionId, st, false, st.turnRunning);
  }, COMMAND_WORK_END_GRACE_MS);
}

/** host(register 阶段)注入「后台命令仍在工作」的广播函数;null = 卸载。 */
export function setClaudeBackgroundCommandWorkBroadcaster(
  fn: ((payload: { sessionId: string; active: boolean }) => void) | null,
): void {
  commandWorkBroadcaster = fn;
}

/**
 * 会话后台任务表变化、或回合收尾时,用该会话的权威快照刷新一次。调用方传的是
 * hasWorkingBackgroundCommand(session.listBackgroundTasks()) 的结果,不靠事件自己配对。
 */
export function noteClaudeSessionBackgroundCommandWork(sessionId: string, hasWork: boolean): void {
  const existing = states.get(sessionId);
  if (!existing && !hasWork) return;
  const st = existing ?? ensureState(sessionId);
  st.commandWork = hasWork;
  evaluateCommandWork(sessionId, st);
}

/**
 * 本机执行器(cindy_exec)上报:它那里有没有仍在运行、退出时会唤醒会话的后台命令。每次给的是该执行器的
 * 当前结论(启动、退出、被结束、停止回合、执行器关闭时各报一次);reporterId 区分同一任务先后的执行器,
 * 旧执行器关闭时的熄灭不会盖掉新执行器的点亮。命令结束后同样保留续跑空窗,唤醒那一轮开始即让位。
 */
export function noteExecutorBackgroundCommandWork(
  sessionId: string,
  reporterId: string,
  hasWork: boolean,
): void {
  const existing = states.get(sessionId);
  if (!existing && !hasWork) return;
  const st = existing ?? ensureState(sessionId);
  if (hasWork) st.executorCommandWork.add(reporterId);
  else st.executorCommandWork.delete(reporterId);
  evaluateCommandWork(sessionId, st);
}

/** 当前「回合已结束但后台命令仍在工作」的全部会话 id(renderer 任务列表挂载时的初始快照)。 */
export function listClaudeBackgroundCommandWorkSessions(): string[] {
  const ids: string[] = [];
  for (const [sessionId, st] of states) {
    if (st.commandWorkActive) ids.push(sessionId);
  }
  return ids;
}

/**
 * 仅清空插件引擎(ACP)侧的未完成调用与回合外活动态,不触碰本机 cindy_exec 后台命令与 CC proxy。
 * 供远程 ACP 连接被远端重启、闲置收回或连接池让出名额释放远端进程时调用:此时本地会话句柄未关闭、
 * 空闲态下也不会有终态事件流经 sessionEventDelivery,但旧远端进程上的调用已不可能再回报结果。
 */
export function clearPluginEngineBackgroundActivity(sessionId: string): void {
  const st = states.get(sessionId);
  if (!st) return;
  st.engineOpenTools.clear();
  st.engineActivityAt = 0;
  if (!st.turnRunning) evaluate(sessionId, st);
}

/** 会话进程被关闭 / 会话被删除时清账(广播熄灭;插件引擎未完成的工具调用随进程结束)。 */
export function clearClaudeSessionBackgroundActivity(sessionId: string): void {
  const st = states.get(sessionId);
  if (!st) return;
  setActive(sessionId, st, false);
  if (st.offTimer) {
    clearTimeout(st.offTimer);
    st.offTimer = null;
  }
  // 进程已关,后台命令随之结束:不等续跑空窗,立即熄灭。
  st.commandWork = false;
  st.executorCommandWork.clear();
  setCommandWorkActive(sessionId, st, false);
  states.delete(sessionId);
}

/** renderer 初始查询用快照。 */
export function getClaudeSessionBackgroundActivity(sessionId: string): boolean {
  return states.get(sessionId)?.active === true;
}

/** 当前处于后台活动态的全部会话 id(renderer 侧边栏挂载时的初始快照)。 */
export function listActiveClaudeBackgroundActivitySessions(): string[] {
  const ids: string[] = [];
  for (const [sessionId, st] of states) {
    if (st.active) ids.push(sessionId);
  }
  return ids;
}

/** 测试收尾:清空全部状态与定时器。 */
export function resetClaudeBackgroundActivityForTests(): void {
  for (const [sessionId, st] of states) {
    if (st.offTimer) clearTimeout(st.offTimer);
    if (st.commandWorkOffTimer) clearTimeout(st.commandWorkOffTimer);
    void sessionId;
  }
  states.clear();
  stickySdkToSession.clear();
  broadcaster = null;
  commandWorkBroadcaster = null;
  pluginEngineListener = null;
}

/**
 * 组合进 cc loopback proxy 的响应观察器:请求头带 x-claude-code-session-id 的
 * 响应,按节流刷新该会话的活动时刻 —— 覆盖「一笔长 SSE 跨过 turn 结束点仍在
 * 吐字」的场景(事故现场正是遗留子 agent 的长流)。零 body 解析,只摸时间戳。
 * count_tokens 用量探测不算活动(#8671,判据同 isClaudeContextUsageProbeUrl)。
 */
export function createClaudeSessionActivityResponseObserver(
  resolveSessionId: (sdkSessionId: string) => string | null,
): ResponseObserver {
  return ({ requestHeaders, url }) => {
    if (isClaudeContextUsageProbeUrl(url)) return null;
    const sdkSessionId = requestHeaders['x-claude-code-session-id'];
    if (!sdkSessionId) return null;
    let lastTouch = 0;
    const touch = (): void => {
      const now = Date.now();
      if (now - lastTouch < STREAM_TOUCH_THROTTLE_MS) return;
      lastTouch = now;
      recordClaudeApiActivity(sdkSessionId, resolveSessionId(sdkSessionId));
    };
    touch();
    return { onData: touch, onEnd: touch, onError: touch };
  };
}
