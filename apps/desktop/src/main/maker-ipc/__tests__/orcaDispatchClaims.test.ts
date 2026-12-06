import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  consumeDispatchClaimReminder,
  dispatchFactsForTurn,
  dropLeadDispatchFact,
  findUnbackedDispatchClaim,
  noteLeadDispatchFact,
  resetDispatchClaimState,
  sessionInstanceToken,
  type LeadDispatchFact,
} from '../orcaDispatchClaims';

function fact(overrides: Partial<LeadDispatchFact> = {}): LeadDispatchFact {
  return {
    workerId: 'worker-1',
    workerLabel: 'research',
    dispatchId: 'mq-1',
    turnGeneration: 0,
    turnSeq: 0,
    delivery: 'queued',
    at: Date.now(),
    ...overrides,
  };
}

afterEach(() => {
  resetDispatchClaimState();
});

describe('host dispatch fact ledger', () => {
  it('keeps a rebuilt instance first dispatch when the turn counter restarts', () => {
    const oldSession = {};
    const newSession = {};

    noteLeadDispatchFact(
      'lead-1',
      fact({
        dispatchId: 'mq-old',
        turnGeneration: 8,
        instanceToken: sessionInstanceToken(oldSession),
      }),
    );
    expect(dispatchFactsForTurn('lead-1', 8)).toHaveLength(1);

    noteLeadDispatchFact(
      'lead-1',
      fact({
        dispatchId: 'mq-new',
        turnGeneration: 1,
        instanceToken: sessionInstanceToken(newSession),
      }),
    );

    expect(dispatchFactsForTurn('lead-1', 1).map((entry) => entry.dispatchId)).toEqual(['mq-new']);
  });

  it('keeps the current ledger when a late fact from an older turn lands', () => {
    noteLeadDispatchFact('lead-1', fact({ dispatchId: 'mq-1', turnGeneration: 4 }));
    // 投递落地晚于所属轮次收口：迟到的旧凭据不改账本轮次，也不抹掉现有凭据。
    noteLeadDispatchFact('lead-1', fact({ dispatchId: 'mq-2', turnGeneration: 2 }));

    expect(dispatchFactsForTurn('lead-1', 4).map((entry) => entry.dispatchId)).toEqual([
      'mq-1',
      'mq-2',
    ]);
  });

  it('drops a dispatch fact when the dispatch is withdrawn', () => {
    noteLeadDispatchFact('lead-1', fact({ dispatchId: 'mq-1' }));
    noteLeadDispatchFact('lead-1', fact({ dispatchId: 'mq-2' }));

    dropLeadDispatchFact('lead-1', 'mq-1');

    expect(dispatchFactsForTurn('lead-1', 0).map((entry) => entry.dispatchId)).toEqual(['mq-2']);
  });

  it('forgets facts older than the retention window', () => {
    noteLeadDispatchFact('lead-1', fact({ dispatchId: 'mq-old', at: Date.now() - 25 * 60 * 60 * 1000 }));
    noteLeadDispatchFact('lead-1', fact({ dispatchId: 'mq-new' }));

    expect(dispatchFactsForTurn('lead-1', 0).map((entry) => entry.dispatchId)).toEqual(['mq-new']);
  });

  it('misses an ASCII-paren receipt on purpose — pinned as a known gap, not a bug', () => {
    // 中文叙述用全角括号（上面的用例）；ASCII `(` 紧跟 wake_kind 前面会被当作代码语境放行。
    // 这是已知取舍：宁可放行不可误标（维护者口径：查不到就纠是红线）。
    expect(findUnbackedDispatchClaim('(wake_kind=dispatched) 纯 ASCII 括号')).toBeNull();
  });

  it('caps the ledger at MAX_FACTS by evicting the oldest', () => {
    for (let i = 0; i < 205; i += 1) {
      noteLeadDispatchFact('lead-cap', fact({ dispatchId: `mq-${String(i).padStart(4, '0')}` }));
    }
    const facts = dispatchFactsForTurn('lead-cap', 0);
    expect(facts.length).toBeLessThanOrEqual(200);
    expect(facts.some((entry) => entry.dispatchId === 'mq-0000')).toBe(false);
    expect(facts.some((entry) => entry.dispatchId === 'mq-0204')).toBe(true);
  });

  it('resets one lead without touching another', () => {
    noteLeadDispatchFact('lead-1', fact());
    noteLeadDispatchFact('lead-2', fact());

    resetDispatchClaimState('lead-1');

    expect(dispatchFactsForTurn('lead-1', 0)).toEqual([]);
    expect(dispatchFactsForTurn('lead-2', 0)).toHaveLength(1);
  });
});

describe('unbacked dispatch claim detection', () => {
  it('flags a wake_kind the protocol never issues', () => {
    expect(findUnbackedDispatchClaim('已派修（wake_kind=dispatched），等它交回。')).toEqual({
      kind: 'wake-kind',
      token: 'dispatched',
      label: 'wake_kind',
    });
  });

  it('flags a protocol-external value in a later reference', () => {
    // 只看第一处会漏检：第一处合法就放行，后面的假值再也没人看。
    expect(
      findUnbackedDispatchClaim('A: wake_kind=queued；B: wake_kind=dispatched'),
    ).toMatchObject({ kind: 'wake-kind', token: 'dispatched' });
  });

  it('reads the whole value before checking it', () => {
    // 值要读到分隔符为止：`queued_v2` 不是闭集里的值，不能被截成 `queued` 而放行。
    expect(findUnbackedDispatchClaim('已派（wake_kind=queued_v2），在跑。')).toMatchObject({
      kind: 'wake-kind',
      token: 'queued_v2',
    });
  });

  it('flags a fabricated wake_kind even when the host dispatched in this session', () => {
    noteLeadDispatchFact('lead-1', fact());

    expect(findUnbackedDispatchClaim('派了（wake_kind=dispatched），在跑。')).toMatchObject({
      kind: 'wake-kind',
      token: 'dispatched',
    });
  });

  it('accepts every wake_kind value the protocol can return', () => {
    // provisioning = send_to_session 的 worktree 后台准备；accepted = 共享任务投递被接受。
    for (const token of [
      'resumed',
      'already-active',
      'queued',
      'created',
      'provisioning',
      'accepted',
    ]) {
      expect(findUnbackedDispatchClaim(`已派（wake_kind=${token}）。`)).toBeNull();
    }
  });

  it('leaves a dispatch id alone — a missing id does not mean a fabricated one', () => {
    expect(
      findUnbackedDispatchClaim('派了：queued_message_id: e47e4ix8u7vjpxzd0ixrivw8'),
    ).toBeNull();
  });

  it('leaves an id alone even when the ledger holds other dispatches', () => {
    noteLeadDispatchFact('lead-1', { ...fact(), queuedMessageId: 'realidrealidrealid12' });

    expect(
      findUnbackedDispatchClaim(
        '两笔：queued_message_id: realidrealidrealid12 与 queued_message_id: abcdefgh123456',
      ),
    ).toBeNull();
  });

  it('leaves plain prose alone — it carries no protocol token to check', () => {
    expect(findUnbackedDispatchClaim('已派给 research 去改注入表了。')).toBeNull();
  });

  it('leaves code discussion alone — identifier references are not dispatch claims', () => {
    // 值后紧跟代码标点 = 谈论代码里的标识符，不是一条派发主张。
    expect(findUnbackedDispatchClaim('wake_kind: result.wakeKind')).toBeNull();
    expect(findUnbackedDispatchClaim('getWakeKind(wake_kind: steer) 返回什么？')).toBeNull();
    expect(findUnbackedDispatchClaim("const allowed = ['queued', 'dispatcheds'];")).toBeNull();
    expect(findUnbackedDispatchClaim('注入表里 wake_kind<dispatched> 是占位符。')).toBeNull();
  });

  it('never misreads the boundary by backtracking into the value', () => {
    // 值读完先断言真正的边界（后随非标识符字符）再查代码标点：贪婪捕获不许回溯，
    // 否则 `queued)` 会被截成 `queu` 而误标合法值。
    expect(findUnbackedDispatchClaim('wake_kind: queued) 闭集值+右括号')).toBeNull();
    expect(findUnbackedDispatchClaim('wake_kind: queued_v2, 逗号后值完整')).toMatchObject({
      kind: 'wake-kind',
      token: 'queued_v2',
    });
  });

  it('reads a sentence-ending dot as a claim, a member access as code', () => {
    // `.` 只有后面还跟着标识符字符才算成员访问；句末/换行前的 `dispatched.`
    // 是一条派发主张，不能漏检（2026-12-06 评审观察）。
    expect(findUnbackedDispatchClaim('两个任务已派给 research，wake_kind=dispatched.')).toMatchObject({
      kind: 'wake-kind',
      token: 'dispatched',
    });
    expect(findUnbackedDispatchClaim('wake_kind=dispatched. 接下来等它交回结果。')).toMatchObject({
      kind: 'wake-kind',
      token: 'dispatched',
    });
    expect(findUnbackedDispatchClaim('wake_kind=dispatched.toString() 是代码里的方法调用')).toBeNull();
    expect(findUnbackedDispatchClaim('wake_kind=queued_v2.length 是属性访问，不是主张')).toBeNull();
    expect(findUnbackedDispatchClaim('wake_kind=queued_v2. 而句末点号后无标识符仍是主张')).toMatchObject({
      kind: 'wake-kind',
      token: 'queued_v2',
    });
  });

  it('leaves TS type annotations alone', () => {
    expect(findUnbackedDispatchClaim('wake_kind: string —— 该字段是字符串。')).toBeNull();
    expect(findUnbackedDispatchClaim('返回 { wake_kind: unknown } 之类。')).toBeNull();
  });

  it('still flags a fabricated receipt written as a code block', () => {
    // 围栏不豁免：真实的捾造回执恰恰以代码块形态出现（2026-11-28 本机会话实录）。
    expect(
      findUnbackedDispatchClaim(
        '三张单子已合并派给 dev1（引擎侧）：\n```\ntarget_session_id: 867cad72\nwake_kind: already-dispatched\nsteered=true\n```',
      ),
    ).toMatchObject({ kind: 'wake-kind', token: 'already-dispatched' });
  });
});

describe('claim reminder budget', () => {
  it('allows one reminder per turn', () => {
    expect(consumeDispatchClaimReminder('lead-1', 3)).toBe(true);
    expect(consumeDispatchClaimReminder('lead-1', 3)).toBe(false);
    expect(consumeDispatchClaimReminder('lead-1', 4)).toBe(true);
  });

  it('does not repeat the same claim when the turn generation advances', () => {
    const claim = { kind: 'id', token: 'fakeidfakeidfakeid34' };
    expect(consumeDispatchClaimReminder('lead-1', 5, claim)).toBe(true);
    // 纠正会开启新一轮，轮次号前进；同一条假凭据不该再提醒一次。
    expect(consumeDispatchClaimReminder('lead-1', 6, claim)).toBe(false);
    expect(consumeDispatchClaimReminder('lead-1', 7, claim)).toBe(false);
    // 换一条凭据仍然可以提醒。
    expect(
      consumeDispatchClaimReminder('lead-1', 8, { kind: 'id', token: 'otheridotheridother8' }),
    ).toBe(true);
  });

  it('re-arms after the session instance restarts', () => {
    expect(consumeDispatchClaimReminder('lead-1', 9)).toBe(true);
    expect(consumeDispatchClaimReminder('lead-1', 9)).toBe(false);

    // 重建实例后轮次从 1 重来：旧实例的提醒额度不能压住新实例。
    expect(consumeDispatchClaimReminder('lead-1', 1)).toBe(true);
  });

  it('keeps claim-level silence across a session instance rebuild (correction loop)', () => {
    const claim = { kind: 'wake-kind', token: 'dispatched' };
    expect(consumeDispatchClaimReminder('lead-b', 5, claim)).toBe(true);
    // 纠正开启新一轮、轮次回退（重建实例）都不复活同一条假凭据的额度：
    // 只按轮次去重，纠正循环会在换实例后从头再来。
    expect(consumeDispatchClaimReminder('lead-b', 6, claim)).toBe(false);
    expect(consumeDispatchClaimReminder('lead-b', 1, claim)).toBe(false);
    // 但新凭据的额度照常。
    expect(
      consumeDispatchClaimReminder('lead-b', 1, { kind: 'wake-kind', token: 'verified' }),
    ).toBe(true);
  });

  it('re-arms the same claim after the retention window', () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-05T10:00:00Z'));
    try {
      const claim = { kind: 'wake-kind', token: 'dispatched' };
      expect(consumeDispatchClaimReminder('lead-c', 2, claim)).toBe(true);
      vi.setSystemTime(new Date('2026-12-05T10:29:00Z'));
      expect(consumeDispatchClaimReminder('lead-c', 3, claim)).toBe(false);
      vi.setSystemTime(new Date('2026-12-05T10:31:00Z'));
      expect(consumeDispatchClaimReminder('lead-c', 4, claim)).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });
});
