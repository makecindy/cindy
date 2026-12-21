import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { AuthApiError } from '@cindy/auth-client';
import { nextDeletionPollDelayMs } from '@/auth/accountDeletionPoll';

const routeSource = ts.createSourceFile('login.tsx', readFileSync(resolve(process.cwd(), 'app/(auth)/login.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let pollEffect: ts.ArrowFunction | undefined;
function visit(node: ts.Node) {
  if (ts.isCallExpression(node) && node.expression.getText(routeSource) === 'useEffect') {
    const setup = node.arguments[0];
    if (setup && ts.isArrowFunction(setup) && setup.getText(routeSource).includes('getAccountDeletionStatus')) pollEffect = setup;
  }
  ts.forEachChild(node, visit);
}
visit(routeSource);
if (!pollEffect) throw new Error('Missing production account-deletion poll effect');
const compiledEffect = ts.transpileModule('const mount = ' + pollEffect.getText(routeSource) + ';', { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

type AppStateListener = (state: string) => void;
const pendingStatus: () => Promise<unknown> = async () => ({ status: 'pending' });

function mountPollEffect(options: { appState?: string; status?: () => Promise<unknown> } = {}) {
  const listeners = new Set<AppStateListener>();
  const appState = { current: options.appState ?? 'active' };
  const subscribe = vi.fn((listener: AppStateListener) => {
    listeners.add(listener);
    return { remove: () => { listeners.delete(listener); } };
  });
  const getAccountDeletionStatus = vi.fn(options.status ?? pendingStatus);
  const clearAccountDeletionReceipt = vi.fn(async () => undefined);
  const setAccountDeletionStatus = vi.fn();
  const bindings = {
    auth: { initialized: true, isAuthenticated: false, accountDeletionReceipt: 'receipt', getAccountDeletionStatus, clearAccountDeletionReceipt },
    setAccountDeletionStatus,
    additionalAccount: false,
    AuthApiError,
    getEffectiveAppState: () => appState.current,
    subscribeAppForegroundState: subscribe,
    nextDeletionPollDelayMs,
  };
  const mount: () => () => void = new Function(...Object.keys(bindings), compiledEffect + '\nreturn mount;')(...Object.values(bindings));
  const unmount = mount();
  return {
    unmount,
    getAccountDeletionStatus,
    clearAccountDeletionReceipt,
    setAccountDeletionStatus,
    subscribe,
    get listenerCount() { return listeners.size; },
    emit(state: string) {
      appState.current = state;
      for (const listener of [...listeners]) listener(state);
    },
  };
}

const HOUR = 60 * 60_000;
const BACKOFF_SCHEDULE = [30_000, 30_000, 300_000, 300_000, 1_800_000, 1_800_000];

describe('nextDeletionPollDelayMs', () => {
  it('keeps the first polls at 30 s, then backs off to 5 min and settles at 30 min', () => {
    expect([0, 1, 2, 3, 4, 5, 6, 120].map(nextDeletionPollDelayMs)).toEqual([
      30_000, 30_000, 30_000, 300_000, 300_000, 1_800_000, 1_800_000, 1_800_000,
    ]);
  });

  it('never shortens the delay as the poll count grows', () => {
    const delays = Array.from({ length: 60 }, (_, pollCount) => nextDeletionPollDelayMs(pollCount));
    expect(delays).toEqual([...delays].sort((a, b) => a - b));
  });
});

describe('login account-deletion status poll', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('does not request the status while in the background on mount, then re-checks once on foreground', async () => {
    const poll = mountPollEffect({ appState: 'background' });
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(poll.getAccountDeletionStatus).not.toHaveBeenCalled();
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.unmount();
  });

  it('pauses the timer in the background and resumes with a fresh request when the app returns', async () => {
    const poll = mountPollEffect();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('inactive');
    poll.emit('background');
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('inactive');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(3);
    poll.unmount();
  });

  it('does not add a request when the app only passes through inactive', async () => {
    const poll = mountPollEffect();
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(10_000);
    poll.emit('inactive');
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
  });

  it('does not overlap the foreground re-check with a request still in flight', async () => {
    let requests = 0;
    let releaseFirst: (value: unknown) => void = () => undefined;
    const firstResponse = new Promise<unknown>((resolve) => { releaseFirst = resolve; });
    const poll = mountPollEffect({ status: () => {
      requests += 1;
      return requests === 1 ? firstResponse : Promise.resolve({ status: 'pending' });
    } });
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('background');
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    releaseFirst({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    expect(poll.setAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
  });

  it('backs off from 30 s to 5 min and then 30 min instead of polling every 30 s', async () => {
    const delays: number[] = [];
    let lastRequestAt: number | undefined;
    const poll = mountPollEffect({ status: async () => {
      const now = Date.now();
      if (lastRequestAt !== undefined) delays.push(now - lastRequestAt);
      lastRequestAt = now;
      return { status: 'pending' };
    } });
    await vi.advanceTimersByTimeAsync(72 * 60_000);
    expect(delays).toEqual(BACKOFF_SCHEDULE);
    poll.unmount();
  });

  it('clears the pending poll and removes the foreground listener on unmount', async () => {
    const poll = mountPollEffect();
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.subscribe).toHaveBeenCalledTimes(1);
    expect(poll.subscribe).toHaveBeenCalledWith(expect.any(Function));
    poll.unmount();
    expect(poll.listenerCount).toBe(0);
    await vi.advanceTimersByTimeAsync(HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    poll.emit('active');
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
  });

  it('clears the receipt and stops once the server reports the deletion was cancelled', async () => {
    let requests = 0;
    const poll = mountPollEffect({ status: async () => ({ status: ++requests === 1 ? 'pending' : 'cancelled' }) });
    await vi.advanceTimersByTimeAsync(0);
    expect(poll.setAccountDeletionStatus).toHaveBeenLastCalledWith({ status: 'pending' });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.clearAccountDeletionReceipt).toHaveBeenCalledTimes(1);
    expect(poll.setAccountDeletionStatus).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    poll.unmount();
  });

  it('shows the completed status and stops polling', async () => {
    let requests = 0;
    const poll = mountPollEffect({ status: async () => ({ status: ++requests === 1 ? 'processing' : 'completed' }) });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.setAccountDeletionStatus).toHaveBeenLastCalledWith({ status: 'completed' });
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(2);
    expect(poll.clearAccountDeletionReceipt).not.toHaveBeenCalled();
    poll.unmount();
  });

  it('stops on an invalid receipt or a malformed response', async () => {
    const invalidReceipt = mountPollEffect({ status: async () => { throw new AuthApiError('ACCOUNT_DELETION_RECEIPT_INVALID', 401, 'invalid receipt'); } });
    await vi.advanceTimersByTimeAsync(0);
    expect(invalidReceipt.clearAccountDeletionReceipt).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(invalidReceipt.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    invalidReceipt.unmount();

    const malformed = mountPollEffect({ status: async () => { throw new AuthApiError('INVALID_RESPONSE', 502, 'malformed'); } });
    await vi.advanceTimersByTimeAsync(0);
    expect(malformed.setAccountDeletionStatus).toHaveBeenLastCalledWith(null);
    await vi.advanceTimersByTimeAsync(2 * HOUR);
    expect(malformed.getAccountDeletionStatus).toHaveBeenCalledTimes(1);
    malformed.unmount();
  });

  it('keeps polling after an ordinary network failure', async () => {
    let requests = 0;
    const poll = mountPollEffect({ status: async () => {
      requests += 1;
      if (requests === 2) throw new Error('offline');
      return { status: 'pending' };
    } });
    await vi.advanceTimersByTimeAsync(0);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.setAccountDeletionStatus).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(poll.getAccountDeletionStatus).toHaveBeenCalledTimes(3);
    poll.unmount();
  });
});
