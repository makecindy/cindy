// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearanceMotionContext } from '@/appearance/AppearanceMotionContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { toast } from '@/lib/toast';
import { UsageFireworksProvider, useUsageFireworks } from '../UsageFireworksProvider';
import { highestReachedMilestone, TOKEN_MILESTONES } from '../usageFireworkMilestones';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { info: vi.fn(() => 'toast'), dismiss: vi.fn() } }));

const first = TOKEN_MILESTONES[0];
const second = TOKEN_MILESTONES[1];
const third = TOKEN_MILESTONES[2];
describe('Firework milestones', () => {
  it('triggers on the exact threshold using all recorded days', () => {
    expect(highestReachedMilestone([{ tokens: first - 1 }])).toBe(0);
    expect(highestReachedMilestone([{ tokens: first - 1 }, { tokens: 1 }])).toBe(first);
    expect(highestReachedMilestone([{ tokens: first }, { tokens: second - first }])).toBe(second);
  });
});

type UsageListener = (value: unknown, stamp?: unknown) => void;

function setup() {
  const getHistory = vi.fn<() => Promise<unknown>>();
  const spendListeners = new Set<UsageListener>();
  const tokenListeners = new Set<UsageListener>();
  const subscribe = (listeners: Set<UsageListener>) => (listener: UsageListener) => {
    listeners.add(listener);
    return () => listeners.delete(listener);
  };
  const owner = 'account-a';
  const stamp = { dataOwnerId: owner, ownerGeneration: 7 };
  setDataOwnerGeneration(owner, stamp.ownerGeneration);
  vi.stubGlobal('electronAPI', {
    maker: { usage: {
      getHistory,
      onTodaySpendChanged: subscribe(spendListeners),
      onTodayTokensChanged: subscribe(tokenListeners),
    } },
  });

  const mount = (reduced = false) => render(
    <AppearanceMotionContext.Provider value={reduced}>
      <UsageFireworksProvider ownerId={owner} generation={stamp.ownerGeneration}>
        <Celebration />
      </UsageFireworksProvider>
    </AppearanceMotionContext.Provider>,
  );
  const notify = (ownerStamp = stamp) => {
    for (const listener of [...spendListeners, ...tokenListeners]) listener({}, ownerStamp);
  };
  return { getHistory, mount, notify, spendListeners, tokenListeners };
}

function Celebration() {
  const milestone = useUsageFireworks()?.celebration;
  return milestone ? <output aria-label="Celebrating">{milestone}</output> : null;
}

const history = (tokens: number) => ({ days: [{ tokens }], stale: false });

describe('desktop fireworks', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.spyOn(document, 'visibilityState', 'get').mockReturnValue('visible');
    localStorage.clear();
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    vi.restoreAllMocks();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    setDataOwnerGeneration(null);
  });

  it('sets an initial baseline quietly, coalesces notices, and plays only the highest new burst', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first));
    const view = mount();
    await act(async () => {});

    expect(getHistory).toHaveBeenCalledWith({ days: 'all', modelDays: 1, forceRefresh: true });
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();

    getHistory.mockResolvedValue(history(third));
    notify();
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

    expect(getHistory).toHaveBeenCalledTimes(2);
    expect(screen.getByLabelText('Celebrating').textContent).toBe(String(third));
    expect(toast.info).not.toHaveBeenCalled();

    view.unmount();
    mount();
    await act(async () => {});
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    getHistory.mockResolvedValue(history(first - 1));
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    getHistory.mockResolvedValue(history(third));
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
  });

  it('keeps the static notification when reduced motion is enabled', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first - 1));
    mount(true);
    await act(async () => {});

    getHistory.mockResolvedValue(history(first));
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(toast.info).toHaveBeenCalledExactlyOnceWith('usageFireworks.surprise');
  });

  it('ignores other-account notices and late results after an account switch', async () => {
    const { getHistory, mount, notify, spendListeners, tokenListeners } = setup();
    let resolve: (value: unknown) => void = () => {};
    getHistory.mockReturnValue(new Promise((done) => { resolve = done; }));
    const view = mount();
    notify({ dataOwnerId: 'account-b', ownerGeneration: 8 });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(getHistory).toHaveBeenCalledTimes(1);

    setDataOwnerGeneration('account-b', 8);
    await act(async () => { resolve(history(first)); });
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(localStorage.getItem('usageFireworks.v1.account-a')).toBeNull();
    view.unmount();
    expect(spendListeners.size + tokenListeners.size).toBe(0);
  });
});
