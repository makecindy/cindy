// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { YearRecapGift } from '@/features/cc-agent/YearRecapGift';
import { RECAP_SUMMARY_SCOPE, recapSeason } from '@cindy/maker-shared/recap-invitation';
import { useUsageHistory } from '@/hooks/useUsageHistory';
import { YearRecapButton } from '../YearRecapButton';
import { recapThemes } from '../recapThemes';

const state = vi.hoisted(() => ({
  now: 0,
  activeDays: 7,
  syncing: false,
  refreshing: false,
  offline: false,
  confirm: vi.fn(async () => true),
  request: vi.fn(),
  details: vi.fn(),
  released: vi.fn(),
  draw: vi.fn(),
  noGpu: false,
  detailed: false,
}));
vi.mock('@/hooks/useWindowVisible', () => ({
  useVisibleNow: () => state.now,
  useWindowShown: () => true,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: state.confirm }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { year?: number; days?: number }) => key + (params?.year ?? params?.days ?? ''),
    i18n: { language: 'en' },
  }),
}));
function historyFor(device?: string) {
  return {
    devicesSyncing: state.syncing,
    devices: [
      { isSelf: true, status: 'ok' },
      {
        deviceId: 'other',
        name: 'Private laptop',
        status: state.offline ? 'offline' : 'ok',
        syncedAt: 1,
      },
    ],
    todayKey: '2027-01-02',
    modelDaily: state.detailed
      ? [
          ...Array.from({ length: 10 }, (_, i) => ({
            day: '2026-12-' + (10 + i),
            model: 'test-' + i,
            tokens: 90,
            agentKind: i % 2 ? 'pi' : 'codex',
          })),
          { day: '2027-01-01', model: 'test', tokens: 100, agentKind: 'codex' },
        ]
      : undefined,
    days: state.activeDays === 0
      ? []
      : [
          ...Array.from({ length: state.detailed ? 10 : state.activeDays }, (_, i) => ({
            day: '2026-12-' + (10 + i),
            tokens: state.detailed ? 90 : i === 0 && (device === 'all' || device === RECAP_SUMMARY_SCOPE) ? 300 : 100,
          })),
          { day: '2027-01-01', tokens: 100 },
        ],
  };
}

vi.mock('@/hooks/useUsageHistory', () => ({
  useUsageHistory: (request: { device?: string }) => {
    state.request(request);
    return { history: historyFor(request.device), refreshing: state.refreshing };
  },
}));
vi.mock('../recapMovie', () => ({
  createRecapMovie: async (
    _canvas: HTMLCanvasElement,
    _data: unknown,
    _portrait: boolean,
    theme: string,
    thumbnail = false,
  ) => {
    if (state.noGpu && ['pulse', 'prism', 'lanterns'].includes(theme)) throw new Error('WebGL unavailable');
    return { draw: state.draw, dispose: () => state.released(theme, thumbnail) };
  },
}));
const encoder = vi.hoisted(() => ({ encodeRecap: vi.fn(), downloadRecap: vi.fn() }));
vi.mock('../recapExport', () => encoder);
const invitation = 'usageHistory.recap.invite2026';

function waitForPreview() {
  return waitFor(() =>
    expect(
      (screen.getByRole('button', { name: 'usageHistory.recap.save' }) as HTMLButtonElement).disabled,
    ).toBe(false),
  );
}

beforeEach(() => {
  state.details.mockImplementation(async ({ device }) => historyFor(device));
  vi.stubGlobal('electronAPI', { maker: { usage: { getHistory: state.details } } });
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  state.activeDays = 7;
  state.syncing = state.refreshing = state.offline = false;
  state.request.mockClear();
  state.details.mockReset();
  state.confirm.mockReset();
  state.confirm.mockResolvedValue(true);
  state.released.mockClear();
  state.draw.mockClear();
  state.noGpu = false;
  state.detailed = false;
  encoder.encodeRecap.mockReset();
  encoder.downloadRecap.mockReset();
  localStorage.clear();
});

it('picks the prior year in early January and respects the local season boundaries', () => {
  expect(recapSeason(new Date(2026, 11, 14, 23, 59))).toBeNull();
  expect(recapSeason(new Date(2026, 11, 15))).toBe(2026);
  expect(recapSeason(new Date(2027, 0, 7, 23, 59))).toBe(2026);
  expect(recapSeason(new Date(2027, 0, 8))).toBeNull();
  expect(recapSeason(new Date(2027, 11, 31))).toBe(2027);
});

it('reopens a one-day recap at the start after closing its final chapter', async () => {
  state.detailed = true;
  function UsageEntry() {
    const { history, refreshing } = useUsageHistory({ device: 'all' });
    if (!history) return null;
    const days = history.days.filter(({ day }) => day.startsWith('2027-'));
    return <YearRecapButton history={{ ...history, days }} device="all" refreshing={refreshing} />;
  }
  render(<UsageEntry />);
  const open = () => fireEvent.click(screen.getByText('usageHistory.recap.watch2027'));
  open();
  await waitForPreview();
  const last = screen.getByLabelText('3 · usageHistory.recap.oneDay');
  fireEvent.click(last);
  expect(last.getAttribute('aria-current')).toBe('step');
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  open();
  await waitForPreview();
  expect(screen.getByLabelText('1 · usageHistory.recap.oneDay').getAttribute('aria-current')).toBe('step');
});

it('waits for seven active dates in the invited year, excluding January usage', async () => {
  state.now = new Date(2027, 0, 2).getTime();
  state.activeDays = 6;
  const view = render(<YearRecapGift owner="threshold" />);
  await waitFor(() => expect(state.request).toHaveBeenCalled());
  expect(screen.queryByText(invitation)).toBeNull();
  state.activeDays = 7;
  view.rerender(<YearRecapGift owner="threshold" />);
  expect(await screen.findByText(invitation)).toBeTruthy();
});

it('keeps the original invitation available after declining and opens the recap after agreeing', async () => {
  state.now = new Date(2026, 11, 21).getTime();
  state.confirm.mockResolvedValueOnce(false);
  render(<YearRecapGift owner="consent" />);
  const ticket = await screen.findByText(invitation);
  expect(state.details).not.toHaveBeenCalled();
  fireEvent.click(ticket);
  expect(state.confirm).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(localStorage.length).toBe(0);
  expect(state.details).not.toHaveBeenCalled();
  fireEvent.click(ticket);
  await waitForPreview();
  expect(state.confirm).toHaveBeenCalledTimes(2);
  expect(state.details).toHaveBeenCalledExactlyOnceWith({
    device: 'all', days: 'all', modelDays: 'all', forceRefresh: true,
  });
});

it('opens the invited year even after a January session, and remembers opening for that owner', async () => {
  state.now = new Date(2027, 0, 2).getTime();
  const view = render(<YearRecapGift owner="alpha" />);
  expect(await screen.findByText('usageHistory.recap.daysTogether7')).toBeTruthy();
  fireEvent.click(await screen.findByText(invitation));
  expect((await screen.findByRole('heading')).textContent).toBe('usageHistory.recap.watch2026');
  await waitForPreview();
  fireEvent.click(screen.getByLabelText('3 · usageHistory.recap.fewDays'));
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
  expect(screen.getByTitle('usageHistory.recap.dismissHint')).toBe(
    screen.getByRole('button', { name: 'titleBar.close' }),
  );
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  expect(screen.queryByText(invitation)).toBeNull();
  view.rerender(<YearRecapGift owner="gamma" />);
  expect(await screen.findByText(invitation)).toBeTruthy();
  view.rerender(<YearRecapGift owner="beta" />);
  expect(screen.queryByText(invitation)).toBeNull();
});
it('counts only active dates in the invited year and withholds counts for partial histories', async () => {
  state.now = new Date(2027, 0, 3).getTime();
  state.detailed = true;
  const view = render(<YearRecapGift owner="new-year" />);
  expect(await screen.findByText('usageHistory.recap.daysTogether10')).toBeTruthy();
  state.offline = true;
  view.rerender(<YearRecapGift owner="new-year" />);
  expect(screen.queryByText(/usageHistory.recap.daysTogether/)).toBeNull();
  expect(screen.getByText('usageHistory.recap.title')).toBeTruthy();
  expect(view.container.textContent).not.toContain('Private laptop');
});
it('skips missing years and empty histories', async () => {
  state.now = new Date(2025, 11, 29).getTime();
  const view = render(<YearRecapGift owner="delta" />);
  expect(screen.queryByRole('button')).toBeNull();
  state.now = new Date(2026, 11, 29).getTime();
  state.activeDays = 0;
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
  await waitForPreview();
  const click = (key: string) =>
    fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.' + key }));
  click('vinyl');
  click('landscape');
  click('music');
  await waitForPreview();
  click('save');
  await waitFor(() => expect(encoder.encodeRecap).toHaveBeenCalledTimes(1));
  expect(encoder.encodeRecap).toHaveBeenCalledWith(
    expect.objectContaining({
      data: expect.objectContaining({ year: 2026, total: 900 }),
      source: expect.stringContaining('usageHistory.device.all'),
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

it('waits for peer sync before offering the same all-device scope as usage history', async () => {
  state.now = new Date(2026, 11, 23).getTime();
  state.refreshing = true;
  const view = render(<YearRecapGift owner="merged" />);
  await waitFor(() =>
    expect(state.request).toHaveBeenCalledWith(
      expect.objectContaining({
        userId: 'merged',
        device: RECAP_SUMMARY_SCOPE,
        days: 'all',
      }),
    ),
  );
  expect(screen.queryByText(invitation)).toBeNull();
  state.refreshing = false;
  state.syncing = true;
  view.rerender(<YearRecapGift owner="merged" />);
  expect(screen.queryByText(invitation)).toBeNull();
  state.syncing = false;
  view.rerender(<YearRecapGift owner="merged" />);
  fireEvent.click(await screen.findByText(invitation));
  await waitForPreview();
  expect(screen.getByText('usageHistory.device.all')).toBeTruthy();
  expect(screen.queryByText('usageHistory.device.partial')).toBeNull();
  state.syncing = true;
  view.rerender(<YearRecapGift owner="merged" />);
  expect(screen.getByRole('dialog')).toBeTruthy();
});

it('marks an offline peer in both the preview and the frozen export without naming it', async () => {
  state.now = new Date(2026, 11, 23).getTime();
  state.offline = true;
  encoder.encodeRecap.mockResolvedValue({ name: 'preview.mp4' });
  const view = render(<YearRecapGift owner="pending" />);
  fireEvent.click(await screen.findByText(invitation));
  expect(await screen.findByText('usageHistory.device.partial')).toBeTruthy();
  state.offline = false;
  view.rerender(<YearRecapGift owner="pending" />);
  await waitForPreview();
  fireEvent.click(screen.getByText('usageHistory.recap.save'));
  await waitFor(() => expect(encoder.downloadRecap).toHaveBeenCalledTimes(1));
  const { source, data } = encoder.encodeRecap.mock.calls[0][0];
  expect(source).toContain('usageHistory.device.all');
  expect(source).toContain('usageHistory.recap.partial');
  expect(source).not.toContain('Private laptop');
  expect(data.total).toBe(900);
});

it('releases thumbnail and player scenes when switching and closing', async () => {
  state.now = new Date(2026, 11, 20).getTime();
  const view = render(<YearRecapGift owner="scene-switch" />);
  fireEvent.click(await screen.findByText(invitation));
  const select = (theme: string) => fireEvent.click(screen.getByText('usageHistory.recap.' + theme));
  await waitFor(() => expect(state.released).toHaveBeenCalledWith('pulse', true));
  select('pulse');
  await waitFor(() => expect(state.released).toHaveBeenCalledWith('mountains', false));
  select('prism');
  await waitFor(() => expect(state.released).toHaveBeenCalledWith('pulse', false));
  select('lanterns');
  await waitFor(() => expect(state.released).toHaveBeenCalledWith('prism', false));
  view.unmount();
  expect(state.released).toHaveBeenCalledWith('lanterns', false);
});
it('keeps the four canvas themes usable without WebGL', async () => {
  state.noGpu = true;
  state.now = new Date(2026, 11, 20).getTime();
  render(<YearRecapGift owner="cpu-only" />);
  fireEvent.click(await screen.findByText(invitation));
  await waitForPreview();
  await waitFor(() => expect(screen.queryByText('usageHistory.recap.prism')).toBeNull());
  expect(screen.queryByText('usageHistory.recap.pulse')).toBeNull();
  expect(screen.queryByText('usageHistory.recap.lanterns')).toBeNull();
  for (const theme of ['mountains', 'orbit', 'train', 'vinyl']) {
    expect(screen.getByText('usageHistory.recap.' + theme)).toBeTruthy();
  }
});

it('exports the full ranking and rolling timeline in every visual theme', async () => {
  state.detailed = true;
  state.now = new Date(2026, 11, 19).getTime();
  encoder.encodeRecap.mockResolvedValue({ name: 'preview.mp4' });
  render(<YearRecapGift owner="all-themes" />);
  fireEvent.click(await screen.findByText(invitation));
  await waitForPreview();
  for (const [i, theme] of recapThemes.entries()) {
    fireEvent.click(screen.getByText('usageHistory.recap.' + theme));
    const save = () => screen.getByRole('button', { name: 'usageHistory.recap.save' }) as HTMLButtonElement;
    await waitFor(() => expect(save().disabled).toBe(false));
    fireEvent.click(save());
    await waitFor(() => expect(encoder.downloadRecap).toHaveBeenCalledTimes(i + 1));
    const [options] = encoder.encodeRecap.mock.calls[i];
    expect(options.theme).toBe(theme);
    expect(options.data.story.models).toHaveLength(10);
    expect(options.scenes).toEqual(
      expect.arrayContaining(
        ['models', 'timeline', 'engines', 'pair', 'end'].map((kind) =>
          expect.objectContaining({ chapter: expect.objectContaining({ kind }) }),
        ),
      ),
    );
  }
});

it('keeps the inspected date across theme changes and applies pointer gestures in canvas coordinates', async () => {
  state.detailed = true;
  state.now = new Date(2026, 11, 19).getTime();
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe = vi.fn();
      unobserve = vi.fn();
      disconnect = vi.fn();
    },
  );
  render(<YearRecapGift owner="inspect-date" />);
  fireEvent.click(await screen.findByText(invitation));
  await waitForPreview();
  fireEvent.click(screen.getByLabelText(/^3 · usageHistory.recap./));
  const main = await screen.findByTitle('usageHistory.recap.scrub.story');
  await waitForPreview();
  const capture = vi.fn();
  Object.defineProperty(main, 'setPointerCapture', { value: capture });
  vi.spyOn(main, 'getBoundingClientRect').mockReturnValue(new DOMRect(10, 10, 200, 250));
  const point = (type: string, x: number, y: number) =>
    fireEvent(main, new MouseEvent(type, { clientX: x, clientY: y, bubbles: true, button: 0 }));
  const value = () => Number(screen.getByRole('slider').getAttribute('aria-valuenow'));
  point('pointerdown', 42, 151);
  expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toContain('90 tokens');
  point('pointermove', 197, 151);
  point('pointerup', 197, 151);
  expect(capture).toHaveBeenCalled();
  const end = value();
  expect(end).toBeGreaterThan(0);
  expect(screen.getByRole('slider').getAttribute('aria-valuetext')).toBe('2026-12-31');
  fireEvent.click(screen.getByText('usageHistory.recap.pulse'));
  await screen.findByTitle('usageHistory.recap.scrub.pulse');
  await waitForPreview();
  expect(value()).toBe(end);
  point('pointerdown', 90, 168);
  expect(value()).toBe(0);
  point('pointercancel', 90, 168);
  point('pointermove', 90, 60);
  expect(value()).toBe(0);
});

function mockClipboard() {
  const write = vi.fn(async ([item]: Array<{ contents: Record<string, Promise<Blob>> }>) => {
    await item.contents['image/png'];
  });
  vi.stubGlobal(
    'ClipboardItem',
    class {
      constructor(public contents: Record<string, Promise<Blob>>) {}
    },
  );
  const previous = Object.getOwnPropertyDescriptor(navigator, 'clipboard');
  Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { write } });
  return {
    write,
    restore: () => {
      if (previous) Object.defineProperty(navigator, 'clipboard', previous);
      else Reflect.deleteProperty(navigator, 'clipboard');
    },
  };
}

it('copies the final poster from the cover without changing the player or including peer names', async () => {
  state.detailed = true;
  state.now = new Date(2026, 11, 20).getTime();
  const clipboard = mockClipboard();
  try {
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((callback) =>
      callback(new Blob(['poster'], { type: 'image/png' })),
    );
    render(<YearRecapGift owner="poster" />);
    fireEvent.click(await screen.findByText(invitation));
    await waitForPreview();
    const cover = screen.getByLabelText(/^1 · usageHistory.recap./);
    expect(cover.getAttribute('aria-current')).toBe('step');
    state.released.mockClear();
    fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.poster' }));
    await screen.findByText('chat.shareImage.copied');
    expect(clipboard.write).toHaveBeenCalledOnce();
    expect(state.released).toHaveBeenCalledWith('story', false);
    expect(cover.getAttribute('aria-current')).toBe('step');
    const last = state.draw.mock.calls.find(([frame]) => frame.chapter?.kind === 'end');
    expect(last?.[3]).toContain('usageHistory.device.all');
    expect(last?.[3]).not.toContain('Private laptop');
    fireEvent.click(screen.getByText('usageHistory.recap.train'));
    await waitForPreview();
    expect(screen.queryByText('chat.shareImage.copied')).toBeNull();
  } finally {
    clipboard.restore();
  }
});
it('releases the offscreen poster and can retry when PNG encoding fails', async () => {
  state.now = new Date(2026, 11, 20).getTime();
  const clipboard = mockClipboard();
  try {
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob')
      .mockImplementationOnce((callback) => callback(null))
      .mockImplementationOnce((callback) => callback(new Blob(['poster'], { type: 'image/png' })));
    render(<YearRecapGift owner="poster-retry" />);
    fireEvent.click(await screen.findByText(invitation));
    await waitForPreview();
    state.released.mockClear();
    const copy = () => fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.poster' }));
    copy();
    await screen.findByText('usageHistory.recap.copyFailed');
    expect(state.released).toHaveBeenCalledWith('mountains', false);
    copy();
    await screen.findByText('chat.shareImage.copied');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(clipboard.write).toHaveBeenCalledTimes(2);
  } finally {
    clipboard.restore();
  }
});
