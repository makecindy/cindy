// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { YearRecapGift } from '@/features/cc-agent/YearRecapGift';
import { recapSeason } from '../recapThemes';

const state = vi.hoisted(() => ({ now: 0, empty: false }));
vi.mock('@/hooks/useWindowVisible', () => ({ useVisibleNow: () => state.now, useWindowShown: () => true }));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { year?: number }) => key + (params?.year ?? ''),
    i18n: { language: 'en' },
  }),
}));
vi.mock('@/hooks/useUsageHistory', () => ({
  useUsageHistory: () => ({
    history: {
      todayKey: '2027-01-02',
      days: state.empty
        ? []
        : [
            { day: '2026-12-18', tokens: 900 },
            { day: '2027-01-01', tokens: 100 },
          ],
    },
    refreshing: false,
  }),
}));
vi.mock('../recapMovie', () => ({ createRecapMovie: async () => ({ draw: vi.fn() }) }));
const encoder = vi.hoisted(() => ({ encodeRecap: vi.fn(), downloadRecap: vi.fn() }));
vi.mock('../recapExport', () => encoder);
const invitation = 'usageHistory.recap.invite2026';

beforeEach(() => {
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  state.empty = false;
  localStorage.clear();
});

it('picks the prior year in early January and respects the local season boundaries', () => {
  expect(recapSeason(new Date(2026, 11, 14, 23, 59))).toBeNull();
  expect(recapSeason(new Date(2026, 11, 15))).toBe(2026);
  expect(recapSeason(new Date(2027, 0, 7, 23, 59))).toBe(2026);
  expect(recapSeason(new Date(2027, 0, 8))).toBeNull();
  expect(recapSeason(new Date(2027, 11, 31))).toBe(2027);
});
it('opens the invited year even after a January session, and remembers opening for that owner', async () => {
  state.now = new Date(2027, 0, 2).getTime();
  const view = render(<YearRecapGift owner="alpha" />);
  fireEvent.click(await screen.findByText(invitation));
  expect(screen.getByRole('heading').textContent).toBe('usageHistory.recap.watch2026');
  fireEvent.click(screen.getByLabelText('5 · usageHistory.recap.title'));
  expect(screen.getByRole('dialog').textContent).toContain('900 tokens');
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  view.unmount();
  render(<YearRecapGift owner="alpha" />);
  expect(screen.queryByText(invitation)).toBeNull();
});
it('allows dismissal without opening and keeps a separate choice per account', async () => {
  state.now = new Date(2026, 11, 19).getTime();
  const view = render(<YearRecapGift owner="beta" />);
  await screen.findByText(invitation);
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  expect(screen.queryByText(invitation)).toBeNull();
  view.rerender(<YearRecapGift owner="gamma" />);
  expect(await screen.findByText(invitation)).toBeTruthy();
  view.rerender(<YearRecapGift owner="beta" />);
  expect(screen.queryByText(invitation)).toBeNull();
});
it('skips missing years and empty histories', async () => {
  state.now = new Date(2025, 11, 29).getTime();
  const view = render(<YearRecapGift owner="delta" />);
  expect(screen.queryByRole('button')).toBeNull();
  state.now = new Date(2026, 11, 29).getTime();
  state.empty = true;
  view.rerender(<YearRecapGift owner="delta" />);
  expect(screen.queryByRole('button')).toBeNull();
});

it('cancels a pending export and saves only the new one with the selected settings', async () => {
  state.now = new Date(2026, 11, 19).getTime();
  const file = { name: 'Cindy-2026-vinyl.mp4' };
  encoder.encodeRecap
    .mockImplementationOnce(
      ({ signal }: { signal: AbortSignal }) =>
        new Promise((resolve) => {
          signal.addEventListener('abort', () => resolve(file), { once: true });
        }),
    )
    .mockResolvedValueOnce(file);
  render(<YearRecapGift owner="export" />);
  fireEvent.click(await screen.findByText(invitation));
  const click = (key: string) =>
    fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.' + key }));
  click('vinyl');
  click('landscape');
  click('music');
  await waitFor(() =>
    expect(
      (screen.getByText('usageHistory.recap.save').closest('button') as HTMLButtonElement).disabled,
    ).toBe(false),
  );
  click('save');
  await waitFor(() => expect(encoder.encodeRecap).toHaveBeenCalledTimes(1));
  expect(encoder.encodeRecap).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ year: 2026, total: 900 }),
      theme: 'vinyl',
      portrait: false,
      music: false,
    }),
  );
  fireEvent.click(screen.getByRole('button', { name: /usageHistory.recap.cancel/ }));
  await screen.findByText('usageHistory.recap.save');
  expect(encoder.downloadRecap).not.toHaveBeenCalled();
  click('save');
  await waitFor(() => expect(encoder.downloadRecap).toHaveBeenCalledWith(file));
  expect(encoder.downloadRecap).toHaveBeenCalledTimes(1);
});
