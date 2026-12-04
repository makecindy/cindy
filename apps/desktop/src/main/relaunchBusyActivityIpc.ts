/**
 * relaunchBusyActivityIpc.ts — 「现在重启会打断什么」查询的 IPC 装配。
 * ---------------------------------------------------------------------------
 * 判定逻辑在 relaunchBusyActivity.ts(纯函数、零 Electron 依赖);这里只负责 handler 注册与
 * 授权边界。单独成文件是为了能按仓库既有的 *IpcBoundary 测试模式直接测 handler ——
 * bootstrap-electron.ts 那个模块 import 一次就会拉起整个 app 启动链,没法单测。
 *
 * sender 断言不是可选项:按 docs/dev-rules/electron-security-and-process-boundaries.md §5,
 * 新增 handler 不得以「旧代码没校验」为由省略 sender 验证。这个 handler 读的是全局会话 /
 * Claude / Ghost 活动态 —— 带 preload 的窗口被导航到不可信内容、WebView、子 frame 都能发
 * IPC,不校验就等于把「本机现在在跑什么」这类信息暴露给它们。
 *
 * blocking-activity 继续只回布尔。旧调用方若收到对象,会把 busy:false 的对象当成有活动。
 * 脱敏类别走另一条 channel,而且只含固定类别和已经可见的伙伴名。
 */

import { ipcMain } from 'electron';

import { summarizeRelaunchActivity, type RelaunchTurnFacts } from '../shared/relaunchActivitySummary.js';
import { createLogger } from './logger.js';
import { evaluateRelaunchBusyActivity, type RelaunchBusyActivitySources } from './relaunchBusyActivity.js';
import { assertTrustedAppRendererEvent } from './security/trustedAppRenderer.js';

export const RELAUNCH_BLOCKING_ACTIVITY_CHANNEL = 'update-relaunch:blocking-activity';
export const RELAUNCH_BLOCKING_SUMMARY_CHANNEL = 'update-relaunch:blocking-summary';

const log = createLogger('relaunch-activity');
let currentSources: (() => RelaunchBusyActivitySources) | undefined;
let currentDescribeTurns: (() => Promise<RelaunchTurnFacts | null>) | undefined;
let currentListInTurnSessionIds: (() => readonly string[]) | undefined;

export interface RelaunchActivityStatus {
  busy: boolean;
  activeTaskCount?: number;
  hasNonResumableBackgroundWork?: boolean;
}

/** Shared by local version switching; unknown activity must not permit a restart. */
export async function readRelaunchBlockingActivity() {
  return currentSources
    ? evaluateRelaunchBusyActivity(currentSources())
    : { busy: true, reasons: ['not-ready'] };
}

/**
 * Richer activity probe for the update dialog: reports how many agent turns are running
 * alongside whether non-resumable background work (Bash, generation, scheduler, subagents) is active.
 */
export async function readRelaunchActivityStatus(): Promise<RelaunchActivityStatus> {
  if (!currentSources) return { busy: true };
  const sources = currentSources();
  const result = await evaluateRelaunchBusyActivity(sources);
  if (!result.busy) {
    return { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
  }
  let activeTaskCount: number | undefined;
  if (!result.reasons.includes('session-in-turn-probe-failed') && currentListInTurnSessionIds) {
    try {
      const unique = new Set<string>();
      for (const id of currentListInTurnSessionIds()) {
        if (typeof id === 'string' && id.length > 0) unique.add(id);
      }
      activeTaskCount = unique.size;
    } catch {
      activeTaskCount = undefined;
    }
  }
  let hasNonResumableBackgroundWork = result.reasons.some((reason) => reason !== 'session-in-turn');
  if (!hasNonResumableBackgroundWork) {
    try {
      hasNonResumableBackgroundWork = await sources.anySchedulerRunRunning();
    } catch {
      hasNonResumableBackgroundWork = true;
    }
  }
  // If the only in-turn session finished between evaluateRelaunchBusyActivity and listing
  // active session ids, re-check once so we neither report idle falsely nor claim background work.
  if (activeTaskCount === 0 && !hasNonResumableBackgroundWork) {
    const recheck = await evaluateRelaunchBusyActivity(sources);
    if (!recheck.busy) {
      return { busy: false, activeTaskCount: 0, hasNonResumableBackgroundWork: false };
    }
    return {
      busy: true,
      hasNonResumableBackgroundWork: recheck.reasons.some((reason) => reason !== 'session-in-turn'),
    };
  }
  return {
    busy: true,
    ...(activeTaskCount !== undefined ? { activeTaskCount } : {}),
    hasNonResumableBackgroundWork,
  };
}

/**
 * Restart-sensitive work other than model turns (background Bash, Claude/Ghost background
 * activity, Cindy slot jobs, PI Subagents, scheduler runs). Unknown counts as busy.
 */
export async function readRelaunchBackgroundActivity() {
  return currentSources
    ? evaluateRelaunchBusyActivity({ ...currentSources(), anySessionInTurn: () => false })
    : { busy: true, reasons: ['not-ready'] };
}

/**
 * 横幅延后轮询会反复问同一条探针,但不能把每次 busy 都打成 manual relaunch INFO。
 * Renderer 传入的 payload 不可信:只有精确 silent:true 才静默,其余一律按手动查询打日志。
 */
function isSilentBusyProbe(payload: unknown): boolean {
  if (payload == null || typeof payload !== 'object' || Array.isArray(payload)) return false;
  return (payload as { silent?: unknown }).silent === true;
}

async function readTurnFacts(reasons: readonly string[]): Promise<RelaunchTurnFacts | null> {
  if (!reasons.includes('session-in-turn') || !currentDescribeTurns) return null;
  try {
    return await currentDescribeTurns();
  } catch {
    return null;
  }
}

/**
 * 注册手动更新重启的阻断查询。
 *
 * sources 用工厂形态传入(而非直接给值):handler 每次被调用都要拿当时的跟踪器,
 * maker 会在 app session owner 边界被整体换掉,提前捕获会读到过期实例。
 */
export function registerRelaunchBusyActivityIpc(
  resolveSources: () => RelaunchBusyActivitySources,
  options?: {
    describeTurns?: () => Promise<RelaunchTurnFacts | null>;
    listInTurnSessionIds?: () => readonly string[];
    readPiActivityForBanner?: () => Promise<boolean>;
  },
): void {
  currentSources = resolveSources;
  currentDescribeTurns = options?.describeTurns;
  currentListInTurnSessionIds = options?.listInTurnSessionIds;
  // 幂等注册,不是防御性冗余:调用点(bootstrap-electron 的 registerMakerIpcsAfterSplash)
  // 在它之后还有会抛的初始化,而那个 try 的 catch 明写下次 splash retry 再尝试,重试时
  // makerIpcsRegistered 仍是 false —— 于是这行会被执行第二次。ipcMain.handle 对同一 channel
  // 第二次注册会抛 Attempted to register a second handler,那不只是本 handler 注册失败:
  // 异常会从这里穿出去,把排在它后面的全部 maker IPC 注册一起掀掉,而且每次重试都卡在
  // 同一行 —— 结果是 maker 链路永久不可用。先 remove 再 handle,让重复调用总是收敛到
  // 一个当前有效的 handler。
  ipcMain.removeHandler(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL);
  ipcMain.handle(RELAUNCH_BLOCKING_ACTIVITY_CHANNEL, async (event, payload) => {
    assertTrustedAppRendererEvent(event);
    const silent = isSilentBusyProbe(payload);
    if (silent && options?.readPiActivityForBanner) {
      // Periodic banner checks only choose when to show the prompt. The restart
      // button still checks Pi synchronously immediately after the scheduler read.
      try {
        if (await options.readPiActivityForBanner()) return true;
      } catch {
        return true;
      }
      return (await evaluateRelaunchBusyActivity({
        ...resolveSources(),
        anyPiSubagentRunning: () => false,
      })).busy;
    }
    const result = await evaluateRelaunchBusyActivity(resolveSources());
    if (result.busy && !silent) {
      log.info('manual relaunch has live activity', { reasons: result.reasons });
    }
    return result.busy;
  });

  ipcMain.removeHandler(RELAUNCH_BLOCKING_SUMMARY_CHANNEL);
  ipcMain.handle(RELAUNCH_BLOCKING_SUMMARY_CHANNEL, async (event) => {
    assertTrustedAppRendererEvent(event);
    const result = await evaluateRelaunchBusyActivity(resolveSources());
    if (result.busy) {
      log.info('manual relaunch has live activity', { reasons: result.reasons });
    }
    const summary = summarizeRelaunchActivity(result.reasons, await readTurnFacts(result.reasons));
    return {
      busy: result.busy,
      categories: summary.categories,
      companionNames: summary.companionNames,
    };
  });
}
