/**
 * 宿主侧的派发凭据账，以及「引用了协议里根本不存在的派发结果值」的核对。
 *
 * 派发由宿主自己记账：send_to_worker 被接受的那一刻就写下凭据，只来自真实动作。
 *
 * 核对只判闭集：`wake_kind=<值>` 的值不在协议定义的集合里，就不可能是任何一次派发的
 * 结果，这与账本里存了多少条、会话是否重启过都无关。
 *
 * 编号一律不核对。账本只在内存里、有保留期与条数上限：重启之后或过了保留期，一条真实
 * 编号与编造的编号在账本里看起来完全一样。查不到不等于编造，所以缺席一律放行——
 * 这条规则是维护者 2026-11-26 在 PR #10477 上明确要求的，别再改回「查不到就纠」。
 */

/** 投递方式：direct = 本轮直接唤醒/立即执行，queued = 进队列等 Worker 自己取。 */
export type OrcaDispatchDelivery = 'direct' | 'queued';

/** 宿主自己的一个派发凭据：只由真实派发写下，不来自模型输出。 */
export interface LeadDispatchFact {
  workerId: string;
  workerLabel: string;
  dispatchId: string;
  turnGeneration: number;
  /**
   * 宿主生成的轮次序列。回合归属靠它，不靠代次：代次由事件推出来，Stop hook 可能在
   * 本轮事件投递前触发，那时用代次比较会把本轮的派发漏掉，把一句真话判成假话。
   */
  turnSeq: number;
  delivery: OrcaDispatchDelivery;
  queuedMessageId?: string;
  at: number;
  /**
   * 写下这条凭据的会话实例。投递落地可能晚于换实例，只靠轮次分不开「新实例第 1 轮」
   * 与「旧实例迟到的第 1 轮」，所以凭据自带实例身份。
   */
  instanceToken?: number;
}

const instanceTokens = new WeakMap<object, number>();
let nextInstanceToken = 1;

/** 会话实例的稳定标记：同一个运行时对象始终得到同一个号。 */
export function sessionInstanceToken(session: object): number {
  let token = instanceTokens.get(session);
  if (token === undefined) {
    token = nextInstanceToken++;
    instanceTokens.set(session, token);
  }
  return token;
}

interface LeadLedger {
  /** 最近一次收口看到的轮次；变小说明换了会话实例，账本整体作废。 */
  turnGeneration: number;
  /** 宿主轮次序列水位：Stop hook 早于事件投递触发时，代次还没前进，轮次已可对账。 */
  turnSeq: number;
  facts: LeadDispatchFact[];
  /** 已经就哪一轮的不实凭据提醒过。同一轮只提醒一次，避免空转。 */
  remindedGeneration: number | null;
  /** 按宿主轮次序列的提醒额度：与代次额度平行，供回合门使用。 */
  remindedSeq: number | null;
  /**
   * 已经提醒过的凭据身份（`kind:token`）及时间。纠正会开启新一轮、轮次号前进，
   * 只按轮次去重会让同一条假凭据在每一轮被重新提醒一次。
   */
  remindedClaims: Map<string, number>;
  /** 账本属于哪个会话实例。换实例后旧账整体作废，新实例从第一条凭据重新记。 */
  instanceToken?: number;
}

const ledgers = new Map<string, LeadLedger>();
/** 派发凭据只在本轮有用，留一天足够覆盖跨重启的收口。 */
const FACT_RETENTION_MS = 24 * 60 * 60 * 1000;
/** 同一条不实凭据的重复提醒窗口：纠正会让轮次号前进，只按轮次去重挡不住复述。 */
const CLAIM_REMINDER_RETENTION_MS = 30 * 60 * 1000;
const MAX_FACTS = 200;

function ledgerFor(leadSessionId: string): LeadLedger {
  let ledger = ledgers.get(leadSessionId);
  if (!ledger) {
    ledger = {
      turnGeneration: 0,
      turnSeq: 0,
      facts: [],
      remindedGeneration: null,
      remindedSeq: null,
      remindedClaims: new Map(),
    };
    ledgers.set(leadSessionId, ledger);
  }
  return ledger;
}

/** 轮次回退 = 换了会话实例，旧账本不能继续用（否则上一实例的提醒状态会压住新实例）。 */
function observeGeneration(ledger: LeadLedger, turnGeneration: number): void {
  if (turnGeneration >= ledger.turnGeneration) {
    ledger.turnGeneration = turnGeneration;
    return;
  }
  ledgersReset(ledger);
  ledger.turnGeneration = turnGeneration;
}

/** 宿主轮次序列观察：回退通常只是实例重建，凭据还在 Lead 上下文里，只清提醒额度。 */
function observeTurn(ledger: LeadLedger, turnSeq: number): void {
  // 轮次未知（Stop hook 可能在本轮事件投递前触发）：既不算前进也不算回退。
  if (turnSeq <= 0) return;
  if (turnSeq >= ledger.turnSeq) {
    ledger.turnSeq = turnSeq;
    return;
  }
  ledger.remindedSeq = null;
  ledger.turnSeq = turnSeq;
}

function ledgersReset(ledger: LeadLedger): void {
  ledger.facts = [];
  ledger.remindedGeneration = null;
  ledger.remindedSeq = null;
  // remindedClaims 不清：它的去重对象是「同一条假凭据」本身，跨轮次、跨实例重建
  // 都成立；30 分钟 TTL 自己会过期。清掉它，纠正循环就会在换实例后从头再来。
  ledger.instanceToken = undefined;
}

/** 记一条宿主派发凭据。 */
export function noteLeadDispatchFact(leadSessionId: string, fact: LeadDispatchFact): void {
  const ledger = ledgerFor(leadSessionId);
  if (
    fact.instanceToken !== undefined &&
    ledger.instanceToken !== undefined &&
    fact.instanceToken !== ledger.instanceToken
  ) {
    // 换了会话实例：旧账本作废，并把轮次降到新实例这一轮，
    // 否则随后的收口按「轮次回退」再清一次，会把这条新凭据一起抹掉。
    ledgersReset(ledger);
    ledger.turnGeneration = fact.turnGeneration;
    ledger.turnSeq = fact.turnSeq;
  }
  if (fact.instanceToken !== undefined) ledger.instanceToken = fact.instanceToken;
  ledger.facts.push(fact);
  // 写入时顺手按保留期回收：账本在收口前没有读取方，靠读方清理等于不清理。
  const cutoff = Date.now() - FACT_RETENTION_MS;
  ledger.facts = ledger.facts.filter((entry) => entry.at >= cutoff);
  if (ledger.facts.length > MAX_FACTS) ledger.facts.splice(0, ledger.facts.length - MAX_FACTS);
  // 凭据不参与轮次观察：投递落地可能晚于它所属的轮次收口，迟到的旧凭据既不能抹掉
  // 当前账本，也不能替已经提醒过的那一轮作废记录。
}

/** 派发被撤回（恢复草稿）时扣掉凭据：它没真正交到 Worker 手上。 */
export function dropLeadDispatchFact(leadSessionId: string, dispatchId: string): void {
  const ledger = ledgers.get(leadSessionId);
  if (!ledger) return;
  ledger.facts = ledger.facts.filter((fact) => fact.dispatchId !== dispatchId);
}

/** 账本里的全部派发凭据。窗口不是墙钟也不是单轮：判断「派过没有」要看整本账。 */
export function dispatchFactsForTurn(
  leadSessionId: string,
  turnGeneration: number,
): LeadDispatchFact[] {
  const ledger = ledgerFor(leadSessionId);
  observeGeneration(ledger, turnGeneration);
  const cutoff = Date.now() - FACT_RETENTION_MS;
  ledger.facts = ledger.facts.filter((fact) => fact.at >= cutoff);
  return [...ledger.facts];
}

/** 回合门用的按轮次序列读账：观察轮次水位（回退只清提醒额度），窗口内凭据整本返回。 */
export function dispatchFactsForTurnSeq(
  leadSessionId: string,
  turnSeq: number,
): LeadDispatchFact[] {
  const ledger = ledgerFor(leadSessionId);
  observeTurn(ledger, turnSeq);
  const cutoff = Date.now() - FACT_RETENTION_MS;
  ledger.facts = ledger.facts.filter((fact) => fact.at >= cutoff);
  return [...ledger.facts];
}

/**
 * 本回合真实派出去的第一条凭据；没有就返回 undefined。
 *
 * 提醒文案要靠它分岔：本轮真派过活、只是把回执值写错时，叫模型再派一次是错的。
 * 只认本回合序列，翻不到上一轮的凭据——那会让「上一轮派过」替这一轮圆场。
 */
export function dispatchFactInTurn(
  leadSessionId: string,
  turnSeq: number,
): LeadDispatchFact | undefined {
  const ledger = ledgers.get(leadSessionId);
  if (!ledger || turnSeq <= 0) return undefined;
  const cutoff = Date.now() - FACT_RETENTION_MS;
  return ledger.facts.find((fact) => fact.turnSeq === turnSeq && fact.at >= cutoff);
}

/**
 * 这个回合还能不能提醒。额度只按宿主轮次序列：一轮一次。
 *
 * 与 consumeDispatchClaimReminder 的代次额度平行：回合门在 Stop hook 上运行，事件
 * 代次还没前进，只能按轮次序列记额度。轮次未知时不能当作新的一轮，那会把同一句
 * 声称每轮纠一遍。
 */
export function consumeDispatchClaimReminderForTurn(
  leadSessionId: string,
  turnSeq: number,
): boolean {
  const ledger = ledgerFor(leadSessionId);
  observeTurn(ledger, turnSeq);
  if (turnSeq <= 0) return false;
  if (ledger.remindedSeq === turnSeq) return false;
  ledger.remindedSeq = turnSeq;
  return true;
}

/**
 * 会话终结：销毁该 lead 的整本账（已记账凭据 + 提醒去重）。挂在共用服务生命周期上，
 * Desktop（register.ts 的 finalizeClosedSession）与 Host（maker 的 session:closed）走同一条路。
 */
export function forgetLeadDispatchLedger(leadSessionId: string): void {
  ledgers.delete(leadSessionId);
}

/** 回复里引用了一个协议里不可能出现的派发结果值。 */
export interface UnbackedDispatchClaim {
  kind: 'wake-kind';
  /** 回复里出现的那个值。 */
  token: string;
  /** 回复里使用的标签，用于回话时指出是哪一处。 */
  label: string;
}

/**
 * 派发结果值的引用形状：`wake_kind=<值>`。
 *
 * 值读到分隔符为止（字母、数字、下划线、连字符），所以 `queued_v2` 整段读完，
 * 不会被截成合法的 `queued` 而漏检。先断言值真正结束（后随非标识符字符）再查边界：贪婪捕获无法回溯，
 * 边界判定不会打在值中间（否则 `queued)` 会被截成 `queu` 而误标）。值后面紧跟代码标点（泛型 `<`、
 * 调用 `(`、下标 `[`、语句边界 `;={`、TS 字面量引号 `'` `"`、调用收尾 `)`）的不算——那是代码里的标识符引用，不是一条
 * 派发主张。成员访问的 `.` 单独看：只有后面还跟着标识符字符（`result.wakeKind`）才当成员访问剔除；
 * 句末标点（`wake_kind=dispatched.`）后面是空白或行尾，仍是一条派发主张。
 * 围栏与行内代码不在剔除之列：真实的捏造回执恰恰以代码块的形态出现，
 * 值语法本身已经足以分开「主张协议值」与「谈论代码」。
 */
const WAKE_KIND_PATTERN =
  /\bwake_kind\s*[=:]\s*`?([A-Za-z][A-Za-z0-9_-]*)(?![A-Za-z0-9_-])(?!\.(?=[A-Za-z0-9_$]))(?![([{<;={'")])\s*`?/g;

/**
 * 宿主会发出的 wake_kind 值（`send_to_worker` / `create_worker` / `send_to_session` 的返回闭集）。
 * `provisioning` 来自新任务 worktree 后台准备，`accepted` 来自共享任务投递被接受；
 * 两者都是真实投递结果，不是协议外的值。
 *
 * 不在这个集合里的值不可能来自任何一次派发，所以判它不需要账本、也不怕账本丢失。
 */
const ISSUED_WAKE_KINDS = new Set([
  'resumed',
  'already-active',
  'queued',
  'created',
  'provisioning',
  'accepted',
]);

/**
 * TS 类型注解里的原始类型名：`wake_kind: string` 这类出现是类型标注，不是值引用。
 * 这组词与真实 wake_kind 值（小写 + 连字符）不相交，排除零误伤。
 */
const TS_TYPE_NAME_TOKENS = new Set([
  'string',
  'number',
  'boolean',
  'object',
  'unknown',
  'any',
  'void',
  'never',
  'symbol',
  'bigint',
]);

/**
 * 找出回复里「引用了协议之外派发结果值」的那一处。
 *
 * 合法值一律放行：那时可能是在复述本次、上一轮、甚至重启前的一次真实派发，
 * 单条回复分不清是哪一种，误判会把真话纠成假话。
 */
export function findUnbackedDispatchClaim(text: string): UnbackedDispatchClaim | null {
  // 一条回复里可能引用多处派发结果值：逐处读完再判，不能只看第一处就放行。
  for (const match of text.matchAll(WAKE_KIND_PATTERN)) {
    const token = match[1]!.toLowerCase();
    if (ISSUED_WAKE_KINDS.has(token)) continue;
    if (TS_TYPE_NAME_TOKENS.has(token)) continue;
    return { kind: 'wake-kind', token, label: 'wake_kind' };
  }
  return null;
}

/**
 * 提醒额度两层：同一轮一次（额度按轮发，避免模型坚持不改时来回空转）；同一条假
 * 凭据 30 分钟内一次（按内容去重——纠正会开启新轮次，只按轮次挡不住复述，这条
 * 去重跨轮次、跨实例重建都成立）。返回 true 表示这次可以用掉额度。
 */
export function consumeDispatchClaimReminder(
  leadSessionId: string,
  turnGeneration: number,
  claim?: { kind: string; token: string },
): boolean {
  const ledger = ledgerFor(leadSessionId);
  observeGeneration(ledger, turnGeneration);
  if (ledger.remindedGeneration === turnGeneration) return false;
  const now = Date.now();
  if (claim) {
    const key = `${claim.kind}:${claim.token}`;
    const last = ledger.remindedClaims.get(key);
    if (last !== undefined && now - last < CLAIM_REMINDER_RETENTION_MS) return false;
    ledger.remindedClaims.set(key, now);
    // 过期键顺手清掉，这张表跟着账本走，不额外设生命周期。
    for (const [k, at] of ledger.remindedClaims) {
      if (now - at >= CLAIM_REMINDER_RETENTION_MS) ledger.remindedClaims.delete(k);
    }
  }
  ledger.remindedGeneration = turnGeneration;
  return true;
}

/** 测试与会话销毁用：清掉一个 Lead 的账本。 */
export function resetDispatchClaimState(leadSessionId?: string): void {
  if (leadSessionId) ledgers.delete(leadSessionId);
  else ledgers.clear();
}
