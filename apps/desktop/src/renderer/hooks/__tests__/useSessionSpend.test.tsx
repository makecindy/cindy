// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '@/lib/ccAgent.types';
import type { RegionalMoney } from '../../../shared/regionalMoney';

type SpendPayload = Parameters<
  Parameters<typeof window.electronAPI.onUsageSessionSpendChanged>[0]
>[0];

const mocks = vi.hoisted(() => ({
  remote: false,
  getSession: vi.fn<(sessionId: string) => Promise<Session>>(),
}));

vi.mock('@/lib/makerTransport', () => ({
  getSessionFor: mocks.getSession,
  isRemoteSessionSticky: () => mocks.remote,
}));

import { useSessionSpend } from '../useSessionSpend';

interface SpendProps {
  money: RegionalMoney | null;
  costUsd: number | null;
}

const spendListeners = new Set<(payload: SpendPayload) => void>();
const originalElectronAPI = Object.getOwnPropertyDescriptor(window, 'electronAPI');

function usd(amount: number): RegionalMoney {
  return { amount, currency: 'USD', approximate: false, kind: 'actual-cost' };
}

function cny(amount: number): RegionalMoney {
  return { amount, currency: 'CNY', approximate: false, kind: 'actual-cost' };
}

function spendRow(money: RegionalMoney): Session {
  return { id: 's1', totalMoney: money, totalCostUsd: money.amount } as Session;
}

function deferredSession(): { promise: Promise<Session>; resolve: (session: Session) => void } {
  let resolve!: (session: Session) => void;
  const promise = new Promise<Session>((next) => {
    resolve = next;
  });
  return { promise, resolve };
}

async function renderSpend(initialProps: SpendProps) {
  const view = renderHook(
    ({ money, costUsd }: SpendProps) => useSessionSpend('s1', money, costUsd),
    { initialProps },
  );
  await act(async () => {});
  return view;
}

function emitSpend(payload: SpendPayload): void {
  act(() => {
    for (const listener of spendListeners) listener(payload);
  });
}

beforeEach(() => {
  mocks.remote = false;
  mocks.getSession.mockReset();
  spendListeners.clear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      onUsageSessionSpendChanged: (listener: (payload: SpendPayload) => void) => {
        spendListeners.add(listener);
        return () => {
          spendListeners.delete(listener);
        };
      },
    },
  });
});

afterEach(() => {
  cleanup();
  if (originalElectronAPI) Object.defineProperty(window, 'electronAPI', originalElectronAPI);
  else Reflect.deleteProperty(window, 'electronAPI');
});

describe('useSessionSpend on a remote session', () => {
  beforeEach(() => {
    mocks.remote = true;
  });

  it('follows initialMoney as later turns update the same session', async () => {
    mocks.getSession.mockResolvedValue(spendRow(usd(1)));
    const view = await renderSpend({ money: usd(1), costUsd: 1 });
    expect(view.result.current).toEqual([usd(1)]);

    view.rerender({ money: usd(2), costUsd: 2 });
    expect(view.result.current).toEqual([usd(2)]);

    view.rerender({ money: usd(3.5), costUsd: 3.5 });
    expect(view.result.current).toEqual([usd(3.5)]);
    expect(mocks.getSession).toHaveBeenCalledTimes(1);
  });

  it('follows initialCostUsd when it is the only field that changes', async () => {
    mocks.getSession.mockResolvedValue({ id: 's1', totalMoney: cny(8), totalCostUsd: 1 } as Session);
    const view = await renderSpend({ money: cny(8), costUsd: 1 });
    expect(view.result.current).toEqual([cny(8), usd(1)]);

    view.rerender({ money: cny(8), costUsd: 2 });
    expect(view.result.current).toEqual([cny(8), usd(2)]);
  });

  it('keeps a later turn when the opening read resolves with an older total', async () => {
    const read = deferredSession();
    mocks.getSession.mockReturnValue(read.promise);
    const view = await renderSpend({ money: usd(1), costUsd: 1 });

    view.rerender({ money: usd(2), costUsd: 2 });
    await act(async () => {
      read.resolve(spendRow(usd(1)));
    });

    expect(view.result.current).toEqual([usd(2)]);
  });

  it('keeps the opening read when the row is replaced without a spend change', async () => {
    mocks.getSession.mockResolvedValue(spendRow(usd(2)));
    const view = await renderSpend({ money: usd(1), costUsd: 1 });
    expect(view.result.current).toEqual([usd(2)]);

    view.rerender({ money: usd(1), costUsd: 1 });
    expect(view.result.current).toEqual([usd(2)]);
  });
});

describe('useSessionSpend on a local session', () => {
  it('does not fall back to stale initial props after a local push', async () => {
    mocks.getSession.mockResolvedValue(spendRow(usd(1)));
    const view = await renderSpend({ money: usd(1), costUsd: 1 });

    emitSpend({ sessionId: 's1', totalMoney: usd(3), totalCostUsd: 3 });
    expect(view.result.current).toEqual([usd(3)]);

    view.rerender({ money: usd(2), costUsd: 2 });
    expect(view.result.current).toEqual([usd(3)]);
  });
});
