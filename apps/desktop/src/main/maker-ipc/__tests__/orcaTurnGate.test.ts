import { beforeEach, describe, expect, it } from 'vitest';

import { noteLeadDispatchFact, resetDispatchClaimState } from '../orcaDispatchClaims.js';
import {
  currentTurnSeq,
  evaluateTurnGate,
  forgetTurnGate,
  markTurnGateHandled,
  noteTurnEvent,
  turnGateHandled,
} from '../orcaTurnGate.js';


beforeEach(() => {
  forgetTurnGate();
  resetDispatchClaimState();
});

describe('turn numbering', () => {
  it('opens a new turn number when the engine generation advances', () => {
    noteTurnEvent('lead-1', 1);
    expect(currentTurnSeq('lead-1')).toBe(1);
    noteTurnEvent('lead-1', 2);
    expect(currentTurnSeq('lead-1')).toBe(2);
  });

  it('keeps the same number for later events of the same turn', () => {
    // 一个回合会产生很多事件；每来一个就开新号会让同一回合被判很多次。
    noteTurnEvent('lead-1', 7);
    noteTurnEvent('lead-1', 7);
    noteTurnEvent('lead-1', 7);
    expect(currentTurnSeq('lead-1')).toBe(1);
  });

  it('never reuses a number after the instance restarts counting', () => {
    // 引擎侧代次会从 1 重数；宿主这里只增不减，否则新会话的第 1 回合会继承
    // 旧会话第 1 回合的「已判」标记而静默放过。
    noteTurnEvent('lead-1', 5);
    noteTurnEvent('lead-1', 1);
    expect(currentTurnSeq('lead-1')).toBe(2);
    expect(turnGateHandled('lead-1', 1)).toBe(false);
  });

  it('reports 0 for a session the host has never seen', () => {
    expect(currentTurnSeq('nobody')).toBe(0);
  });
});

describe('claimed-turn bookkeeping', () => {
  it('marks one turn once and leaves the next turn unmarked', () => {
    markTurnGateHandled('lead-1', 1);
    expect(turnGateHandled('lead-1', 1)).toBe(true);
    expect(turnGateHandled('lead-1', 2)).toBe(false);
  });

  it('forgets one session without touching another', () => {
    markTurnGateHandled('lead-1', 1);
    markTurnGateHandled('lead-2', 1);
    forgetTurnGate('lead-1');
    expect(turnGateHandled('lead-1', 1)).toBe(false);
    expect(turnGateHandled('lead-2', 1)).toBe(true);
  });
});

describe('evaluateTurnGate: 凭据层', () => {
  it('flags a wake_kind the protocol never issues', async () => {
    const reason = await evaluateTurnGate({
      leadSessionId: 'lead-1',
      turnSeq: 1,
      finalText: '已交付，`wake_kind=teleported`。',
    });
    expect(reason).toContain('You cited a dispatch result value the protocol never issues');
    expect(reason).toContain('teleported');
  });

  it('never judges a dispatch id, however unknown it is', async () => {
    // 凭据账只在内存里且有保留上限：重启或过期后，一条真实编号与编造的完全一样，
    // 所以编号本身不能当证据。这条守住「不核对编号」的裁决。
    const reason = await evaluateTurnGate({
      leadSessionId: 'lead-1',
      turnSeq: 1,
      finalText: '已派出（dispatch_id: d-999999，queued_message_id: q-888888）。',
    });
    expect(reason).toBeUndefined();
  });

  it('accepts a wake_kind the protocol does issue', async () => {
    const reason = await evaluateTurnGate({
      leadSessionId: 'lead-1',
      turnSeq: 1,
      finalText: '到了，`wake_kind=resumed`。',
    });
    expect(reason).toBeUndefined();
  });

  it('does not re-wake for the same fabricated value', async () => {
    const params = {
      leadSessionId: 'lead-1',
      turnSeq: 1,
      finalText: '`wake_kind=teleported`',
    };
    expect(await evaluateTurnGate(params)).toBeDefined();
    expect(await evaluateTurnGate(params)).toBeUndefined();
  });

  it('wakes again when the next turn cites another fabricated value', async () => {
    expect(
      await evaluateTurnGate({
        leadSessionId: 'lead-1',
        turnSeq: 1,
        finalText: '`wake_kind=teleported`',
      }),
    ).toBeDefined();
    expect(
      await evaluateTurnGate({
        leadSessionId: 'lead-1',
        turnSeq: 2,
        finalText: '`wake_kind=wormholed`',
      }),
    ).toBeDefined();
  });

  it('asks for a wording fix instead of a second dispatch when this turn already dispatched', async () => {
    noteLeadDispatchFact('lead-1', {
      workerId: 'worker-1',
      workerLabel: 'developer2',
      dispatchId: 'dispatch-1',
      turnGeneration: 1,
      turnSeq: 1,
      delivery: 'queued',
      queuedMessageId: 'queued-1',
      at: Date.now(),
    });

    const reason = await evaluateTurnGate({
      leadSessionId: 'lead-1',
      turnSeq: 1,
      finalText: '`wake_kind=dispatched`',
    });

    // 本轮真派过活：只能对照凭据改说法，再叫它派一次就是重复派活。
    expect(reason).toContain('This turn did dispatch');
    expect(reason).toContain('dispatch-1');
    expect(reason).toContain('do not dispatch again');
    expect(reason).not.toContain('Either dispatch now');
  });

  it('still offers both ways out when the dispatch receipt belongs to another turn', async () => {
    noteLeadDispatchFact('lead-1', {
      workerId: 'worker-1',
      workerLabel: 'developer2',
      dispatchId: 'dispatch-1',
      turnGeneration: 1,
      turnSeq: 1,
      delivery: 'direct',
      at: Date.now(),
    });

    const reason = await evaluateTurnGate({
      leadSessionId: 'lead-1',
      turnSeq: 2,
      finalText: '`wake_kind=dispatched`',
    });

    // 上一轮派过不能替这一轮圆场：本轮没派就还是两条出路。
    expect(reason).toContain('Either dispatch now');
    expect(reason).not.toContain('This turn did dispatch');
  });
});

describe('evaluateTurnGate: 回合号', () => {
  it('needs a real turn number to judge anything', async () => {
    // 拿不到回合号 = 宿主还没见过这一回合：无法认领就不要下结论。
    const reason = await evaluateTurnGate({
      leadSessionId: 'lead-1',
      turnSeq: 0,
      finalText: '已派给 developer2 了。',
    });
    expect(reason).toBeUndefined();
  });
});
