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
    expect(
      findUnbackedDispatchClaim('A: wake_kind=queued；B: wake_kind=dispatched'),
    ).toMatchObject({ kind: 'wake-kind', token: 'dispatched' });
  });

  it('reads the whole value before checking it', () => {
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
    expect(findUnbackedDispatchClaim('wake_kind: result.wakeKind')).toBeNull();
    expect(findUnbackedDispatchClaim('getWakeKind(wake_kind: steer) 返回什么？')).toBeNull();
    expect(findUnbackedDispatchClaim("const allowed = ['queued', 'dispatcheds'];")).toBeNull();
    expect(findUnbackedDispatchClaim('注入表里 wake_kind<dispatched> 是占位符。')).toBeNull();
  });

  it('never misreads the boundary by backtracking into the value', () => {
    expect(findUnbackedDispatchClaim('wake_kind: queued) 闭集值+右括号')).toBeNull();
    expect(findUnbackedDispatchClaim('wake_kind: queued_v2, 逗号后值完整')).toMatchObject({
      kind: 'wake-kind',
      token: 'queued_v2',
    });
  });

  it('reads a sentence-ending dot as a claim, a member access as code', () => {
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
    expect(consumeDispatchClaimReminder('lead-1', 6, claim)).toBe(false);
    expect(consumeDispatchClaimReminder('lead-1', 7, claim)).toBe(false);
    expect(
      consumeDispatchClaimReminder('lead-1', 8, { kind: 'id', token: 'otheridotheridother8' }),
    ).toBe(true);
  });

  it('re-arms after the session instance restarts', () => {
    expect(consumeDispatchClaimReminder('lead-1', 9)).toBe(true);
    expect(consumeDispatchClaimReminder('lead-1', 9)).toBe(false);

    expect(consumeDispatchClaimReminder('lead-1', 1)).toBe(true);
  });

  it('keeps claim-level silence across a session instance rebuild (correction loop)', () => {
    const claim = { kind: 'wake-kind', token: 'dispatched' };
    expect(consumeDispatchClaimReminder('lead-b', 5, claim)).toBe(true);
    expect(consumeDispatchClaimReminder('lead-b', 6, claim)).toBe(false);
    expect(consumeDispatchClaimReminder('lead-b', 1, claim)).toBe(false);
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
