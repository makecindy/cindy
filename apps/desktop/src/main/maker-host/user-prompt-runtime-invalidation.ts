import type { Maker, Session } from '@cindy/maker-core';

import {
  listCodexSessionsWithProductPromptMarker,
  writeCodexHistoryHasProductPrompt,
} from './session-storage.js';

export interface UserPromptRuntimeInvalidationResult {
  requestedSessionIds: string[];
  deferredSessionIds: string[];
  failedSessionIds: string[];
  /** 冷 Codex 会话清掉的 product-prompt 标记数（无活运行时、下次原生 resume 恢复投递）。 */
  coldMarkersCleared: number;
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
 */
export async function invalidateLocalUserPromptRuntimes(
  maker: UserPromptInvalidationMaker,
): Promise<UserPromptRuntimeInvalidationResult> {
  maker.advanceLocalUserPromptRuntimeGeneration();
  const candidates = maker
    .listActiveSessions()
    .filter((session) => STARTUP_PROMPT_AGENT_KINDS.has(session.agentKind));
  const eligibleFlags = await Promise.all(
    candidates.map(async (session: Session) => {
      try {
        const meta = await maker.getSessionMeta(session.id);
        return Boolean(meta && !meta.remoteHostId && !meta.agentDeviceId && !meta.reviewMode);
      } catch {
        // Unknown metadata cannot safely cross the remote / Review boundary.
        return false;
      }
    }),
  );
  const eligible = candidates.filter((_, index) => eligibleFlags[index]);
  const requestedSessionIds = eligible.map((session: Session) => session.id);
  const markerFailures = new Set<string>();
  const outcomes = await Promise.allSettled(
    eligible.map(async (session: Session) => {
      if (session.agentKind === 'codex') {
        try {
          await writeCodexHistoryHasProductPrompt(session.id, false);
        } catch {
          // 标记写失败时退役会让下一次 resume 静默沿用旧指令（resume 会跳过
          // developerInstructions）—— 宁可这次不退役，也不留下「关了却没换指令」
          // 的运行时；空闲回收通道会稍后补上，下一次用户发送本就透传最新值。
          markerFailures.add(session.id);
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
  const failures = new Set(markerFailures);
  outcomes.forEach((outcome, index) => {
    if (outcome.status === 'rejected') failures.add(requestedSessionIds[index]!);
  });
  // 冷 Codex 会话（无活运行时）：DB 的 product-prompt 标记仍为 true，原生
  // resume 会跳过 developerInstructions 投递，请求自带的新值到不了模型 ——
  // 保存时同批清标记（活运行时由上方退役路径清，同值幂等；跳过 live 集
  // 避免与在途退役写竞争）。
  let coldMarkersCleared = 0;
  try {
    const liveIds = new Set(requestedSessionIds);
    const candidates = await listCodexSessionsWithProductPromptMarker();
    for (const id of candidates) {
      if (liveIds.has(id)) continue;
      try {
        const meta = await maker.getSessionMeta(id);
        if (meta && !meta.remoteHostId && !meta.agentDeviceId && !meta.reviewMode) {
          await writeCodexHistoryHasProductPrompt(id, false);
          coldMarkersCleared += 1;
        }
      } catch { /* 边界未知不越界 */ }
    }
  } catch { /* 标记清扫失败不阻塞退役结果 */ }
  return {
    requestedSessionIds,
    deferredSessionIds: outcomes.flatMap((outcome, index) =>
      outcome.status === 'fulfilled' && outcome.value === 'deferred'
        ? [requestedSessionIds[index]!]
        : [],
    ),
    failedSessionIds: requestedSessionIds.filter((id) => failures.has(id)),
    coldMarkersCleared,
  };
}
