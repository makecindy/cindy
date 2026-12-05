import type { Maker, Session } from '@cindy/maker-core';

import {
  listCodexSessionsWithProductPromptMarker,
  writeCodexHistoryHasProductPrompt,
} from './session-storage.js';
import { desktopMakerLogger } from './logger-adapter.js';

const log = desktopMakerLogger.child('user-prompt-runtime-invalidation');

export interface UserPromptRuntimeInvalidationResult {
  requestedSessionIds: string[];
  deferredSessionIds: string[];
  /** 退役失败（含清除标记失败与元数据读取失败）：随结果上报，调用方如实警告。 */
  failedSessionIds: string[];
  /** 冷 Codex 会话清掉的 product-prompt 标记数（无活运行时、下次原生 resume 恢复投递）。 */
  coldMarkersCleared: number;
  /** 冷标记清单读取失败：清扫整轮未跑，冷行标记残留，如实上报而非当成功收尾。 */
  coldSweepFailed: boolean;
}

type UserPromptInvalidationMaker = Pick<
  Maker,
  | 'advanceLocalUserPromptRuntimeGeneration'
  | 'listActiveSessions'
  | 'getSessionMeta'
  | 'closeSessionIfCurrent'
>;

/** 消费 userPrompt 的引擎（base-agent CreateOpts；各自在进程启动参数里注入）。 */
const STARTUP_PROMPT_AGENT_KINDS: ReadonlySet<Session['agentKind']> = new Set([
  'claude-code',
  'codex',
  'pi',
]);

/**
 * Save-time retirement of live local ordinary runtimes after the custom
 * instructions (userPrompt) change. Every harness bakes userPrompt into its
 * process startup arguments (pi --append-system-prompt, claude-code SDK launch
 * options, codex launch config), so a live runtime cannot pick the new value
 * up in place; closing it lets the next send lazy-create with the fresh value
 * while native resume (sdkSessionId / threadId) keeps history. Cold sessions
 * need nothing: their next send request already carries the latest value
 * (sessionRequest.userPrompt).
 *
 * Codex 的原生 thread/resume 在「历史已含产品指令」标记为 true 时会跳过
 * developerInstructions（agents/codex/index.ts 的 resume 条件），历史里留的是旧
 * 指令。所以退役 codex 会话前先清掉该标记，下一次 resume 会把最新指令写回
 * session configuration（与 bot / WebSocket 通道总是携带指令的语义一致）。
 *
 * Boundary: local ordinary sessions only. Remote runtimes (remoteHostId /
 * agentDeviceId) live on other machines, Review sessions (meta.reviewMode)
 * never receive userPrompt. Isolated bot profiles have their userPrompt
 * cleared before startSession (maker core), so retiring them is harmless
 * churn we accept rather than carry a bot flag through SessionMeta.
 *
 * 有在途后台任务 / 待唤醒续延的会话照常登记退役意图：Session 层在回合收口时
 * 复查后台（session.ts finishRetirementIfSettled），真有跨回合工作就不关，
 * 交给既有空闲回收通道（closeIfIdle，同样守后台）在真正闲置时完成退役 ——
 * 绝不截断后台工作，也不会把旧指令留在永久存活的运行时里。
 *
 * Generation fence (maker core，同构于包栅栏但语义更软)：先推进
 * advanceLocalUserPromptRuntimeGeneration 再捕获快照，在途的 createSessionOnce
 * 在发布后检测代数落后并延迟退役（不拒绝在途启动）；本函数负责已发布的存量实例。
 * 已发布且捕获后仍存活的实例由 closeSessionIfCurrent 精确绑定；保存后才启动
 * 的会话自带最新值，栅栏不会误伤。跨进程 IPC 单轮完成，无需 generation 持久化。
 *
 * 冷 Codex 清扫排在关闭等待之前，并用 whenColdCodexMarkerSweepSettled 暴露
 * 完成信号：admit 边界的标记读取（register.ts）先等它落定，避免「保存先推进
 * 代数、清扫还在等关闭」的窗口里，冷恢复读到旧的 true 而沿用旧指令。
 */

/** 最近一次冷 Codex 标记清扫的落定信号（保存 IPC 串行到达，单 Promise 足够）。 */
let lastColdMarkerSweep: Promise<void> = Promise.resolve();

/** 等「最近一次保存」的冷标记清扫落定；admit 边界读取行标记前必须先 await。 */
export function whenColdCodexMarkerSweepSettled(): Promise<void> {
  return lastColdMarkerSweep;
}

/** 最近一次保存的整轮失效（活退役+冷清扫）的落定信号。 */
let lastUserPromptInvalidation: Promise<void> = Promise.resolve();

/**
 * 等「最近一次保存」的整轮失效落定。派发侧（发送事务/IM 直发/hook fire）在读
 * hasPendingSoftRetirement 前必须先 await：活退役标记的发布在元数据扫描之后，
 * 扫描的 await 段是「保存已提交、退役标记未落」的窗口，不等就会把消息派发到
 * 旧启动快照（评审 PRRT_kwDOTgdRUs7AAR8A）。
 */
export function whenUserPromptInvalidationSettled(): Promise<void> {
  return lastUserPromptInvalidation;
}

export function invalidateLocalUserPromptRuntimes(
  maker: UserPromptInvalidationMaker,
): Promise<UserPromptRuntimeInvalidationResult> {
  // 落定信号必须在第一个 await 前同步发布：发送事务等到的必须是「本次」保存；
  // 若等元数据扫描完成后再赋值，与保存并发的发送会拿到上一轮已 resolved 的旧
  // promise，在退役标记发布前读 false 而派发旧快照（评审 PRRT_kwDOTgdRUs7AAR8A）。
  const invalidated = runUserPromptInvalidation(maker);
  lastUserPromptInvalidation = invalidated.then(
    () => undefined,
    () => undefined,
  );
  return invalidated;
}

async function runUserPromptInvalidation(
  maker: UserPromptInvalidationMaker,
): Promise<UserPromptRuntimeInvalidationResult> {
  maker.advanceLocalUserPromptRuntimeGeneration();
  const candidates = maker
    .listActiveSessions()
    .filter((session) => STARTUP_PROMPT_AGENT_KINDS.has(session.agentKind));
  // 冷 Codex 会话（无活运行时）：DB 的 product-prompt 标记仍为 true，原生
  // resume 会跳过 developerInstructions 投递，请求自带的新值到不了模型。
  // 清扫 promise 必须在元数据等待之前发布：admit 读行值前要等到的是「本次」
  // 清扫落定；若等 eligibleFlags 之后再赋值，与保存并发的冷恢复会拿到上一轮
  // 已 resolved 的旧 promise，读到仍旧 true 的标记（评审 PRRT_kwDOTgdRUs6_aF91）。
  // 活运行时由下方逐会话退役路径清，跳过 live 集避免与在途退役写竞争；
  // live 集在元数据批次之后才知道，用 deferred 在清扫内部等它。
  const markerFailures = new Set<string>();
  let liveIds = new Set<string>();
  let eligibilityResolve!: (ids: Set<string>) => void;
  const eligibilityReady = new Promise<Set<string>>((resolve) => {
    eligibilityResolve = resolve;
  });
  let coldMarkersCleared = 0;
  let coldSweepFailed = false;
  const markerSweep = (async () => {
    try {
      const markerCandidates = await listCodexSessionsWithProductPromptMarker();
      liveIds = await eligibilityReady;
      for (const id of markerCandidates) {
        if (liveIds.has(id)) continue;
        try {
          const meta = await maker.getSessionMeta(id);
          if (meta && !meta.remoteHostId && !meta.agentDeviceId && !meta.reviewMode) {
            await writeCodexHistoryHasProductPrompt(id, false);
            coldMarkersCleared += 1;
          }
        } catch (error) {
          // 清除失败必须可见：标记留在 true 会让下一次原生 resume 静默跳过
          // developerInstructions，对话停留在旧提示词且无任何痕迹
          // （评审 PRRT_kwDOTgdRUs6_aF-F）。计入 failedSessionIds 随结果返回。
          markerFailures.add(id);
          log.warn(
            `failed to clear cold codex product-prompt marker for ${id}`,
            error instanceof Error ? { error: error.message } : { error: String(error) },
          );
        }
      }
    } catch (error) {
      // 清单读取失败 ≠ 清扫成功（评审 PRRT_kwDOTgdRUs6_1UrD）：冷行标记残留
      // true 会让下一次原生 resume 静默跳过 developerInstructions。如实上报，
      // 不阻塞退役结果。
      coldSweepFailed = true;
      log.warn(
        'failed to list cold codex product-prompt markers',
        error instanceof Error ? { error: error.message } : { error: String(error) },
      );
    }
  })();
  // 在任何元数据等待之前发布本轮清扫 promise。
  lastColdMarkerSweep = markerSweep;
  // 活会话元数据读取失败的 id（评审 PRRT_kwDOTgdRUs6_2xCh）：无法安全跨
  // 远程/Review 边界就不退役，但必须随结果上报而非静默跳过。
  const metadataFailures = new Set<string>();
  const eligibleFlags = await Promise.all(
    candidates.map(async (session: Session) => {
      try {
        const meta = await maker.getSessionMeta(session.id);
        return Boolean(meta && !meta.remoteHostId && !meta.agentDeviceId && !meta.reviewMode);
      } catch (error) {
        // 元数据读取失败不能静默当远程会话跳过：运行时已发布，代数栅栏
        // 不再覆盖它，直接略过会让后续发送一直用旧启动提示词且无痕迹
        // （评审 PRRT_kwDOTgdRUs6_2xCh）。计入 failedSessionIds 随结果上报。
        metadataFailures.add(session.id);
        log.warn(
          `failed to read session metadata during retirement for ${session.id}`,
          error instanceof Error ? { error: error.message } : { error: String(error) },
        );
        return false;
      }
    }),
  );
  const eligible = candidates.filter((_, index) => eligibleFlags[index]);
  const requestedSessionIds = eligible.map((session: Session) => session.id);
  eligibilityResolve(new Set(requestedSessionIds));
  const outcomes = await Promise.allSettled(
    eligible.map(async (session: Session) => {
      if (session.agentKind === 'codex') {
        try {
          try {
            await writeCodexHistoryHasProductPrompt(session.id, false);
          } catch {
            // 瞬时写入抖动先重试一次；仍失败再走下方降级
            await new Promise((resolve) => setTimeout(resolve, 250));
            await writeCodexHistoryHasProductPrompt(session.id, false);
          }
        } catch (error) {
          // 标记写失败时退役会让下一次 resume 静默沿用旧指令（resume 会跳过
          // developerInstructions）——宁可这次不退役，也不留下「关了却没换指令」
          // 的运行时；空闲回收通道会稍后补上，下一次用户发送本就透传最新值。
          // 与冷行清扫同口径：失败必须留痕（评审 PRRT_kwDOTgdRUs6__59Q）。
          markerFailures.add(session.id);
          log.warn(
            `failed to write codex marker before retiring live session ${session.id}`,
            error instanceof Error ? { error: error.message } : { error: String(error) },
          );
          return 'marker-write-failed' as const;
        }
      }
      // soft：退役意图不阻塞新消息（硬意图会让 send 抛 SESSION_CLOSING），收口
      // 边界与空闲回收照常完成关闭。
      return maker.closeSessionIfCurrent(session, 'runtime-refresh', {
        afterCurrentTurn: true,
        soft: true,
      });
    }),
  );
  // 失败集合必须在清扫落定后再快照：冷清扫未结束就复制 markerFailures，
  // 晚到失败的冷会话不会进 failedSessionIds，退役会被误放行。
  await markerSweep;
  const failures = new Set([...markerFailures, ...metadataFailures]);
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'rejected') failures.add(requestedSessionIds[index]!);
  });
  return {
    requestedSessionIds,
    deferredSessionIds: outcomes.flatMap((outcome, index) =>
      outcome.status === 'fulfilled' && outcome.value === 'deferred'
        ? [requestedSessionIds[index]!]
        : [],
    ),
    failedSessionIds: [...failures],
    coldMarkersCleared,
    coldSweepFailed,
  };
}
