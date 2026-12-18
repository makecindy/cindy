// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AppearanceMotionContext } from '@/appearance/AppearanceMotionContext';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { TokenAchievementsCard } from '../TokenAchievementsCard';
import { toast } from '@/lib/toast';
import { UsageFireworksProvider, useUsageFireworks } from '../UsageFireworksProvider';
import { tokenMilestoneProgress, TOKEN_MILESTONES } from '../usageFireworkMilestones';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { tokens: string }) => options ? key + ' ' + options.tokens : key,
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/lib/toast', () => ({ toast: { info: vi.fn(() => 'toast'), dismiss: vi.fn() } }));

const first = TOKEN_MILESTONES[0];
const second = TOKEN_MILESTONES[1];
const previousDay = '2026-12-14';
const today = '2026-12-15';

describe('Token milestone progress', () => {
  it('uses the first date at the exact threshold, including out-of-order history', () => {
    expect(tokenMilestoneProgress([{ day: today, tokens: first - 1 }]).reached).toBe(0);
    expect(tokenMilestoneProgress([
      { day: today, tokens: second - first }, { day: previousDay, tokens: first },
    ])).toEqual({ total: second, reached: second, unlocked: { [first]: previousDay, [second]: today } });
  });
});

type UsageListener = (value: unknown, stamp?: unknown) => void;

type HistoryOptions = { days: 1 | 'all'; device?: 'all' | 'local' };

function setup() {
  const getHistory = vi.fn<(options: HistoryOptions) => Promise<unknown>>();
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
        <TokenAchievementsCard />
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

const history = (tokens: number, peerVersion = 1, older = 0) => ({
  todayKey: today,
  peerVersion,
  days: [...(older ? [{ day: previousDay, tokens: older }] : []), { day: today, tokens }],
});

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

  it('loads all-device history quietly, shows progress, and celebrates the highest live unlock', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(30_000_000, 1, second));
    const view = mount();
    await act(async () => {});

    expect(getHistory).toHaveBeenCalledWith({ days: 'all', modelDays: 1, device: 'all', forceRefresh: true });
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(screen.getAllByText('Dec 14, 2026')).toHaveLength(2);
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe('230000000');
    expect(screen.getByText('usageHistory.achievements.remaining 270,000,000')).toBeTruthy();

    const billion = TOKEN_MILESTONES[3];
    getHistory.mockResolvedValue(history(billion - second));
    notify();
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

    expect(getHistory).toHaveBeenCalledTimes(4);
    expect(getHistory).toHaveBeenLastCalledWith({ days: 1, modelDays: 1, device: 'local', forceRefresh: true });
    expect(screen.getByLabelText('Celebrating').textContent).toBe(String(billion));
    expect(screen.getAllByText('Dec 15, 2026')).toHaveLength(2);
    expect(toast.info).not.toHaveBeenCalled();

    view.unmount();
    getHistory.mockResolvedValue(history(first - 1));
    mount();
    await act(async () => {});
    getHistory.mockResolvedValue(history(billion));
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
  });

  it('reconciles a local increment that lands between baseline reads', async () => {
    const { getHistory, mount } = setup();
    const snapshots = [
      history(first - 1),
      history(first - 1),
      history(first),
      history(first),
    ];
    getHistory.mockImplementation(async () => snapshots.shift() ?? history(first));
    mount();
    await act(async () => {});

    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(first));
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
  });

  it('keeps the aggregate history paired with the latest local checkpoint', async () => {
    const { getHistory, mount, notify } = setup();
    const snapshots = [
      history(first - 3),
      history(first - 3),
      history(first - 3),
      history(first - 2),
      history(first - 2),
      history(first - 1),
      history(first - 1),
      history(first),
      history(first),
      history(first),
    ];
    getHistory.mockImplementation(async () => snapshots.shift() ?? history(first));
    mount();
    await act(async () => {});

    await act(async () => { await vi.advanceTimersByTimeAsync(302_000); });
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(first));
  });

  it('carries live intent through a full-history sync retry', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first - 1));
    mount();
    await act(async () => {});

    getHistory.mockResolvedValue({ ...history(first - 1), stale: true, devicesSyncing: true });
    await act(async () => { await vi.advanceTimersByTimeAsync(300_000); });
    notify();
    getHistory.mockResolvedValue(history(first));
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });

    expect(screen.getByLabelText('Celebrating').textContent).toBe(String(first));
  });

  it('recomputes dates from peer backfill and neither celebrates nor replays those tiers', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first));
    mount();
    await act(async () => {});
    expect(screen.getByText('Dec 15, 2026')).toBeTruthy();

    getHistory.mockImplementation(async ({ device }) => device === 'all'
      ? history(first, 2, second)
      : history(first, 2));
    await act(async () => { await vi.advanceTimersByTimeAsync(62_000); });
    expect(getHistory.mock.calls.map(([options]) => options.device)).toEqual(['local', 'all', 'local', 'local']);
    expect(screen.getAllByText('Dec 15, 2026')).toHaveLength(1);
    expect(screen.queryByText('Dec 14, 2026')).toBeNull();
    expect(screen.queryByLabelText('Celebrating')).toBeNull();

    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
  });

  it.each([false, true])('keeps a live unlock during a background read with reduced motion = %s', async (reduced) => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first - 1));
    mount(reduced);
    await act(async () => {});

    const read = Promise.withResolvers<unknown>();
    getHistory.mockReturnValueOnce(read.promise).mockResolvedValue(history(first));
    await act(async () => { await vi.advanceTimersByTimeAsync(62_000); });
    expect(getHistory).toHaveBeenCalledTimes(4);
    notify();
    await act(async () => { read.resolve(history(first)); });
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

    expect(getHistory).toHaveBeenCalledTimes(5);
    if (reduced) {
      expect(screen.queryByLabelText('Celebrating')).toBeNull();
      expect(toast.info).toHaveBeenCalledExactlyOnceWith('usageHistory.achievements.unlocked 100,000,000', { icon: 'star', duration: 4_000 });
    } else {
      expect(screen.getByLabelText('Celebrating').textContent).toBe(String(first));
      expect(toast.info).not.toHaveBeenCalled();
    }
  });

  it('reconciles local backfill with an unchanged peer version and corrects unlock dates quietly', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first));
    mount();
    await act(async () => {});
    expect(screen.getByText('Dec 15, 2026')).toBeTruthy();

    getHistory.mockImplementation(async ({ days }) => days === 'all'
      ? history(first, 1, second)
      : history(first));
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });
    expect(getHistory.mock.calls.map(([options]) => options.device)).toEqual(['local', 'all', 'local', 'local']);

    await act(async () => { await vi.advanceTimersByTimeAsync(302_000); });
    const devices = getHistory.mock.calls.map(([options]) => options.device);
    expect(devices.filter((device) => device === 'all')).toHaveLength(2);
    expect(devices.at(-1)).toBe('local');
    expect(screen.getAllByText('Dec 14, 2026')).toHaveLength(2);
    expect(screen.queryByText('Dec 15, 2026')).toBeNull();
    expect(screen.getByRole('progressbar').getAttribute('aria-valuenow')).toBe(String(first + second));
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps a remote tier quiet during history reconciliation (remote tier = %s)', async (crossesLiveTier) => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(10));
    mount();
    await act(async () => {});

    const fullRead = Promise.withResolvers<unknown>();
    const currentTokens = crossesLiveTier ? second - first + 10 : 10;
    getHistory.mockImplementation(({ days }) => days === 'all'
      ? fullRead.promise
      : Promise.resolve(history(currentTokens)));
    await act(async () => { await vi.advanceTimersByTimeAsync(302_000); });
    expect(getHistory).toHaveBeenCalledWith({ days: 'all', modelDays: 1, device: 'all', forceRefresh: true });

    notify();
    await act(async () => { fullRead.resolve(history(currentTokens, 1, first - 10)); });
    expect(screen.getAllByText('Dec 15, 2026')).toHaveLength(crossesLiveTier ? 2 : 1);
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
  });

  it('keeps checking while the initial device sync is pending and unlocks history quietly', async () => {
    const { getHistory, mount } = setup();
    getHistory.mockResolvedValue({ ...history(first), stale: true, devicesSyncing: true });
    mount();
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    expect(getHistory).toHaveBeenCalled();
    expect(screen.queryByRole('progressbar')).toBeNull();
    getHistory.mockResolvedValue(history(first));
    await act(async () => { await vi.advanceTimersByTimeAsync(5_000); });

    expect(getHistory).toHaveBeenCalled();
    expect(screen.getByText('Dec 15, 2026')).toBeTruthy();
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
  });

  it.each([false, true])('celebrates the first live unlock after midnight with reduced motion = %s', async (reduced) => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first - 1));
    mount(reduced);
    await act(async () => {});

    const tomorrow = '2026-12-16';
    const newDay = { day: tomorrow, tokens: 1 };
    getHistory.mockResolvedValueOnce({ todayKey: tomorrow, peerVersion: 1, days: [newDay], devicesSyncing: true });
    getHistory.mockImplementation(async ({ days }) => ({
      todayKey: tomorrow,
      peerVersion: 1,
      days: days === 'all' ? [{ day: today, tokens: first - 1 }, newDay] : [newDay],
    }));
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(4_000); });

    expect(getHistory.mock.calls.map(([options]) => options.days)).toEqual([1, 'all', 1, 1, 1, 1, 'all', 1]);
    expect(screen.getByText('Dec 16, 2026')).toBeTruthy();
    if (reduced) {
      expect(screen.queryByLabelText('Celebrating')).toBeNull();
      expect(toast.info).toHaveBeenCalledExactlyOnceWith('usageHistory.achievements.unlocked 100,000,000', { icon: 'star', duration: 4_000 });
    } else {
      expect(screen.getByLabelText('Celebrating').textContent).toBe(String(first));
      expect(toast.info).not.toHaveBeenCalled();
    }
  });

  it('treats a rollover with peer backfill as history even if a live notice was queued', async () => {
    const { getHistory, mount, notify } = setup();
    getHistory.mockResolvedValue(history(first - 1));
    mount();
    await act(async () => {});

    const tomorrow = '2026-12-16';
    const newDay = { day: tomorrow, tokens: 1 };
    getHistory.mockResolvedValue({ todayKey: tomorrow, peerVersion: 1, days: [newDay], devicesSyncing: true });
    notify();
    await act(async () => { await vi.advanceTimersByTimeAsync(6_000); });

    getHistory.mockImplementation(async ({ days }) => ({
      todayKey: tomorrow,
      peerVersion: days === 'all' ? 2 : 1,
      days: days === 'all' ? [{ day: today, tokens: first }, newDay] : [newDay],
    }));
    await act(async () => { await vi.advanceTimersByTimeAsync(2_000); });

    expect(screen.getByText('Dec 15, 2026')).toBeTruthy();
    expect(screen.queryByLabelText('Celebrating')).toBeNull();
    expect(toast.info).not.toHaveBeenCalled();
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
    expect(toast.info).toHaveBeenCalledExactlyOnceWith('usageHistory.achievements.unlocked 100,000,000', { icon: 'star', duration: 4_000 });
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
