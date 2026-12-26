// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { AutoCreationSection } from '../AutoCreationSection';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }) }));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('updates visible usage after settlement, expiry and foreground return, then stops when collapsed', async () => {
  vi.useFakeTimers();
  const defaults = { daily: 80, hostDaily: 160 };
  const row = { windowMs: 600_000, limit: 10, remaining: 0, inFlight: 1, nextAt: null as number | null };
  const autoCreation = vi.fn(async () => ({ ...defaults, defaults, sessions: [], caller: null, host: [{ ...row }] }));
  vi.stubGlobal('electronAPI', { dialog: { autoCreation } });
  await act(async () => { render(<AutoCreationSection />); });
  const toggle = screen.getByText('settings.autoCreation.usage');
  await act(async () => { fireEvent.click(toggle); });
  expect(screen.getByText('settings.autoCreation.pending')).toBeTruthy();
  row.inFlight = 0;
  row.nextAt = Date.now() + 3_500;
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(screen.queryByText('settings.autoCreation.pending')).toBeNull();
  row.remaining = 1;
  row.nextAt = null;
  await act(() => vi.advanceTimersByTimeAsync(500));
  expect(screen.getByText('1 / 10')).toBeTruthy();
  row.remaining = 2;
  await act(async () => { window.dispatchEvent(new Event('focus')); });
  expect(screen.getByText('2 / 10')).toBeTruthy();
  const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(true);
  autoCreation.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(autoCreation).not.toHaveBeenCalled();
  hidden.mockReturnValue(false);
  autoCreation.mockRejectedValueOnce(new Error('unavailable'));
  await act(async () => { document.dispatchEvent(new Event('visibilitychange')); });
  expect(screen.getByText('settings.autoCreation.error')).toBeTruthy();
  expect(screen.getByText('2 / 10')).toBeTruthy();
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(screen.queryByText('settings.autoCreation.error')).toBeNull();
  autoCreation.mockRejectedValueOnce(new Error('save failed'));
  await act(async () => { fireEvent.click(screen.getByText('settings.autoCreation.off')); });
  expect(autoCreation).toHaveBeenLastCalledWith({ daily: null, sessionId: undefined });
  await act(() => vi.advanceTimersByTimeAsync(3_000));
  expect(screen.queryByText('settings.autoCreation.error')).not.toBeNull();
  fireEvent.click(toggle);
  autoCreation.mockClear();
  await act(() => vi.advanceTimersByTimeAsync(6_000));
  expect(autoCreation).not.toHaveBeenCalled();
});
