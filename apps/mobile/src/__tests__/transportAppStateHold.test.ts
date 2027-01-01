import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { BACKGROUND_STOP_GRACE_MS } from '@/device-link/backgroundConnection';
import {
  backgroundTransfersHeld, holdBackgroundTransfers, onBackgroundTransfersReleased,
} from '@/device-link/backgroundTransferHold';
import { observeTransportAppState } from '@/device-link/transportAppState';

const app = vi.hoisted(() => ({ state: 'active', change: (_state: string) => {} }));
vi.mock('@/platform/appForegroundState', () => ({
  getEffectiveAppState: () => app.state,
  subscribeAppForegroundState: (listener: (state: string) => void) => {
    app.change = listener;
    return { remove() {} };
  },
}));

const observe = () => {
  const available = vi.fn();
  const stop = observeTransportAppState(available, undefined, {
    isHeld: backgroundTransfersHeld, onReleased: onBackgroundTransfersReleased,
  });
  available.mockClear();
  return { available, stop };
};

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

it('still stops shortly after leaving the app when nothing is downloading', () => {
  const { available, stop } = observe();
  app.change('background');
  vi.advanceTimersByTime(BACKGROUND_STOP_GRACE_MS);
  expect(available).toHaveBeenCalledExactlyOnceWith(false);
  stop();
});

it('stays up while a download holds it and stops as soon as the last one lets go', () => {
  const { available, stop } = observe();
  const releases = [holdBackgroundTransfers(), holdBackgroundTransfers()];
  app.change('background');
  vi.advanceTimersByTime(60_000);
  releases[0]!();
  releases[0]!();
  expect(available).not.toHaveBeenCalled();
  releases[1]!();
  expect(available).toHaveBeenCalledExactlyOnceWith(false);
  stop();
});

it('keeps the running transfer when the user comes back', () => {
  const { available, stop } = observe();
  const release = holdBackgroundTransfers();
  app.change('background');
  vi.advanceTimersByTime(60_000);
  app.change('active');
  release();
  expect(available.mock.calls).toEqual([[true]]);
  stop();
});
