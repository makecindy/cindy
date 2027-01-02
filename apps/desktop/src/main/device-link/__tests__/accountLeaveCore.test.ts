import { afterEach, describe, expect, it, vi } from 'vitest';
import { bindLoginLeave, createAccountLeaveGuard } from '../accountLeaveCore.js';

function setup() {
  const state = { owner: 'D:1', running: true };
  const guard = createAccountLeaveGuard(() => state.owner, () => state.running);
  const document = new AbortController();
  const source = document.signal;
  const preview = () => guard.preview({ leaveAction: 'switch', accountKey: 'B' }, source);
  const proof = () => ({ sharedExecutionConfirmed: true, sharedExecutionReceipt: preview().sharedExecutionReceipt });
  const start = (options: unknown) => guard.start('switch', options, source, 'B');
  return { guard, state, document, source, preview, proof, start };
}

afterEach(() => vi.useRealTimers());

describe('shared execution confirmation', () => {
  it('returns only the impact and a random receipt, never authorizing another action, device or window', () => {
    const { guard, source, proof, start } = setup();
    const pair = proof();
    expect(pair.sharedExecutionReceipt).toMatch(/^[0-9a-f-]{36}$/);
    expect(() => guard.preview({ leaveAction: 'logout' })).toThrow();
    expect(() => guard.start('switch', pair, undefined, 'B')).toThrow();
    expect(() => guard.start('switch', pair, new AbortController().signal, 'B')).toThrow();
    expect(() => guard.start('switch', pair, source, 'C')).toThrow();
    expect(() => guard.start('logout', pair, source)).toThrow();
    expect(() => guard.start('add-account', pair, source)).toThrow();
    expect(() => setup().start(pair)).toThrow();
    expect(() => start({ sharedExecutionConfirmed: true })).toThrow();
    expect(() => start({ sharedExecutionReceipt: pair.sharedExecutionReceipt })).toThrow();
    expect(() => start({ ...pair, sharedExecutionConfirmed: 'true' })).toThrow();
    expect(() => start({ ...pair, sharedExecutionReceipt: 'invalid' })).toThrow();
    expect(() => start({ interruptConfirmed: true })).toThrow(/RUNNING_TURNS/);
  });

  it('consumes once even on failed submission, while the same operation can recheck before dispatch stops', async () => {
    const { proof, start } = setup();
    const pair = proof();
    const checks: string[] = [];
    const run = async () => {
      const check = start(pair);
      checks.push('entered');
      await Promise.resolve();
      check();
      checks.push('rechecked');
      throw new Error('failed');
    };
    const results = await Promise.allSettled([run(), run()]);
    expect(results.map(result => result.status === 'rejected' && result.reason.message)).toEqual(['failed', 'AUTH_FLOW_SUPERSEDED']);
    expect(checks).toEqual(['entered', 'rechecked']);
    expect(() => start(pair)).toThrow();
  });

  it('expires, replaces and rejects stale receipts even when the new account has no shared work', () => {
    vi.useFakeTimers();
    const { guard, state, document, proof, start } = setup();
    const old = proof();
    const fresh = proof();
    expect(() => start(old)).toThrow();
    vi.advanceTimersByTime(120_001);
    expect(() => start(fresh)).toThrow();
    const before = proof();
    state.owner = 'D:3';
    state.running = false;
    expect(() => start(before)).toThrow();
    const check = start({});
    state.running = true;
    expect(() => check()).toThrow(/RUNNING_TURNS/);
    const after = proof();
    document.abort();
    expect(() => start(after)).toThrow();
    expect(() => guard.preview({ leaveAction: 'logout' }, document.signal)).toThrow();
  });

  it('invalidates an outstanding add-account preview on cancellation or a new login', () => {
    const { guard, state, source } = setup();
    const issue = () => ({ sharedExecutionConfirmed: true,
      sharedExecutionReceipt: guard.preview({ leaveAction: 'add-account' }, source).sharedExecutionReceipt });
    const cancelled = issue();
    guard.cancelAdd();
    expect(() => guard.start('add-account', cancelled, source)).toThrow();
    const old = issue();
    state.running = false;
    guard.start('add-account', {});
    expect(() => guard.start('add-account', old, source)).toThrow();
  });

  it('expires the bound login even while its document remains active', () => {
    vi.useFakeTimers();
    const { guard, source } = setup();
    const ticket = guard.preview({ leaveAction: 'add-account' }, source);
    const login = bindLoginLeave(1, guard.start('add-account', {
      sharedExecutionConfirmed: true, sharedExecutionReceipt: ticket.sharedExecutionReceipt,
    }, source));
    vi.advanceTimersByTime(299_999);
    expect(login.accepts(source)).toBe(true);
    login.check!();
    vi.advanceTimersByTime(1);
    expect(login.accepts(source)).toBe(false);
    expect(() => login.check!()).toThrow(/AUTH_FLOW_SUPERSEDED/);
  });

  it.each(['owner', 'document', 'expired'])('retains the final %s check after resetting approval', change => {
    vi.useFakeTimers();
    const { guard, state, source, document } = setup();
    const preview = guard.preview({ leaveAction: 'add-account' }, source);
    const binding = bindLoginLeave(1, guard.start('add-account', {
      sharedExecutionConfirmed: true, sharedExecutionReceipt: preview.sharedExecutionReceipt,
    }, source));
    binding.invalidate();
    const commit = binding.check!;
    expect(commit).toThrow(/RUNNING_TURNS_CONFIRMATION_REQUIRED/);
    state.running = false;
    expect(commit).not.toThrow();
    if (change === 'owner') state.owner = 'D:3';
    if (change === 'document') document.abort();
    if (change === 'expired') vi.advanceTimersByTime(300_001);
    expect(commit).toThrow(/AUTH_FLOW_SUPERSEDED/);
  });

  it('does not share confirmations between distinct provider instances', () => {
    const { state, guard, source } = setup();
    state.running = false;
    expect(guard.preview({ leaveAction: 'logout' }, source)).toEqual({ accounts: [], mutationAllowed: false });
    expect(() => guard.start('logout', {})).not.toThrow();
    expect(() => setup().guard.start('logout', {})).toThrow(/RUNNING_TURNS/);
  });
});
