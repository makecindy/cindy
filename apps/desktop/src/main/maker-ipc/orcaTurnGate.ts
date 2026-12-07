import {
  consumeDispatchClaimReminderForTurn,
  dispatchFactInTurn,
  findUnbackedDispatchClaim,
  resetDispatchClaimState,
  type LeadDispatchFact,
  type UnbackedDispatchClaim,
} from './orcaDispatchClaims.js';

const MAX_TRACKED_ENTRIES = 512;

/** 每个会话最近一次看到的事件代次：只用来发现「进入了新回合」，不当身份用。 */
const lastGeneration = new Map<string, number>();
/**
 * 宿主自己发的回合号：单调、跨实例不重复，是本模块唯一的回合身份。
 *
 * 不能拿事件代次当身份：实例重建后它从头数，同一个号会指向两个不同的回合。
 * 也不能拿收口文本当身份：连续两轮可以说同一句话，而那是两件不同的事。
 *
 * Stop hook 还可能在本轮事件到达前触发——那时宿主还没为这一回合开号，闸门按
 * 「没有回合身份就不判」放行，交给宿主 settle 那一侧用真实回合号判。
 */
const turnSeqBySession = new Map<string, number>();
/** 已经判过的回合号：一个回合只能有一个否决点，两个出口不能各判一次。 */
const handledBySession = new Map<string, Set<number>>();

/**
 * 每个事件都调一次：代次变了就是新回合，为它开一个新号。
 *
 * 号只增不减，跨实例也不重复，所以不需要在重建时清「已判」——新回合天然是新的号。
 * 实际 gen 相同（同一回合的后续事件）不开新号，否则一个回合会被判很多次。
 */
export function noteTurnEvent(sessionId: string, generation: number): void {
  if (lastGeneration.get(sessionId) === generation) return;
  lastGeneration.set(sessionId, generation);
  turnSeqBySession.set(sessionId, currentTurnSeq(sessionId) + 1);
}

/** 当前回合号；0 表示宿主还没见过这个会话的任何回合。 */
export function currentTurnSeq(sessionId: string): number {
  return turnSeqBySession.get(sessionId) ?? 0;
}

/** 标记这个回合已判过（结论是拦还是放都算）。 */
export function markTurnGateHandled(sessionId: string, turnSeq: number): void {
  const seen = handledBySession.get(sessionId) ?? new Set<number>();
  seen.add(turnSeq);
  handledBySession.set(sessionId, seen);
  while (seen.size > MAX_TRACKED_ENTRIES) {
    const oldest = seen.values().next();
    if (oldest.done) return;
    seen.delete(oldest.value);
  }
  while (handledBySession.size > MAX_TRACKED_ENTRIES) {
    const oldest = handledBySession.keys().next();
    if (oldest.done) return;
    handledBySession.delete(oldest.value);
  }
}

export function turnGateHandled(sessionId: string, turnSeq: number): boolean {
  return handledBySession.get(sessionId)?.has(turnSeq) ?? false;
}

/** 会话结束或重建时清账：账本永不清会被会话键一直占着内存。 */
export function forgetTurnGate(sessionId?: string): void {
  resetDispatchClaimState(sessionId);
  if (!sessionId) {
    lastGeneration.clear();
    turnSeqBySession.clear();
    handledBySession.clear();
    return;
  }
  lastGeneration.delete(sessionId);
  turnSeqBySession.delete(sessionId);
  handledBySession.delete(sessionId);
}

/**
 * 拦下收口时回灌给模型的说明。
 *
 * 两个分支的差别是「这一轮到底派没派出去」：
 * - 没派出去：给出两条出路——现在派，或者明说没派；
 * - 真派出去过、只是回执值写错：只能让它对照真凭据改说法，再叫它派一次就是重复派活。
 * 真凭据只写投递方式与 id，不替协议值编一个 wake_kind。
 */
function unbackedClaimReason(
  claim: UnbackedDispatchClaim,
  dispatchedThisTurn: LeadDispatchFact | undefined,
): string {
  const lines = [
    '[Orca host] You cited a dispatch result value the protocol never issues.',
    `You wrote \`${claim.label}=${claim.token}\`; no dispatch returns that value.`,
  ];
  if (dispatchedThisTurn) {
    const delivery =
      dispatchedThisTurn.delivery === 'queued'
        ? `queued as \`${dispatchedThisTurn.queuedMessageId ?? 'a queued message'}\``
        : 'delivered directly';
    lines.push(
      `This turn did dispatch: \`${dispatchedThisTurn.workerLabel}\` (\`${dispatchedThisTurn.dispatchId}\`, ${delivery}). Correct the wording to match that receipt; do not dispatch again.`,
    );
  } else {
    lines.push('Either dispatch now with send_to_worker, or say plainly that nothing was dispatched.');
  }
  return lines.join('\n');
}

/**
 * 收口闸门的唯一判定入口。返回 reason 表示不允许收口（引擎 Stop hook 会据此 block）；
 * 返回 undefined 表示放行。
 *
 * 两个出口共用这里的判定、上限与文案：
 * - Claude Code：注册在引擎自己的 Stop 里，和用户 hook 同场评估、一次续跑；
 * - Codex / pi：宿主 settle 里调（Codex 的 hooks 在 Cindy 下是关闭的，不存在叠加）。
 *
 * 归属一律按宿主自己发的回合号，不看文本、不看事件代次：
 * - 文本会重复，按文本归并会把第二轮漏掉；
 * - 事件代次可能滞后（Stop hook 先于本轮事件触发），按它归会把上一轮的派发当成本轮。
 * 没有回合号的调用不判：无法认领回合时静默放过，交给有真实回合号的出口。
 *
 * 判据只有一条：文本引用了协议根本不存在的派发结果值（L0 凭据层）。
 * 编号查不到不算证据——那不是值检查，是账本比对。
 */
export async function evaluateTurnGate(input: {
  leadSessionId: string;
  turnSeq: number;
  finalText: string | undefined;
}): Promise<string | undefined> {
  const text = input.finalText?.trim() ?? '';
  if (!text || input.turnSeq <= 0) return undefined;

  // 一个回合一个否决点：引擎侧判过，宿主 settle 不再判第二遍。
  if (turnGateHandled(input.leadSessionId, input.turnSeq)) return undefined;

  const claim = findUnbackedDispatchClaim(text);
  if (!claim) return undefined;

  markTurnGateHandled(input.leadSessionId, input.turnSeq);
  // 每个回合只提醒一次：第二次收口即便还写着同一个值也放行，不把会话卡在这里。
  if (!consumeDispatchClaimReminderForTurn(input.leadSessionId, input.turnSeq)) return undefined;
  return unbackedClaimReason(claim, dispatchFactInTurn(input.leadSessionId, input.turnSeq));
}
