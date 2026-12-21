// @vitest-environment jsdom
import React from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { YearRecapGift } from '@/features/cc-agent/YearRecapGift';
import { recapSeason } from '@cindy/maker-shared/recap-invitation';
import { YearRecapButton } from '../YearRecapButton';
import { recapThemes } from '../recapThemes';

const state = vi.hoisted(() => ({
  edition: 'global',
  language: 'en',
  now: 0,
  activeDays: 7,
  offline: false,
  local: vi.fn(),
  remote: vi.fn(),
  directory: vi.fn(),
  released: vi.fn(),
  draw: vi.fn(),
  noGpu: false,
  detailed: false,
}));
vi.mock('@/hooks/useWindowVisible', () => ({
  useVisibleNow: () => state.now,
  useWindowShown: () => true,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { year?: number; days?: number }) => key + (params?.year ?? params?.days ?? ''),
    i18n: { language: state.language },
  }),
}));
vi.mock('../../../../../shared/brandRegion', () => ({ get CURRENT_CINDY_REGION() { return state.edition; } }));
vi.mock('@/lib/gzipBase64', () => ({ gunzipBase64ToText: async (text: string) => text }));

function usage(throughDay: string, remote: boolean) {
  const modelRows = Array.from({ length: remote ? Math.min(1, state.activeDays) : state.detailed ? 10 : state.activeDays }, (_, i) => ({
    day: '2026-12-' + (10 + i),
    model: state.detailed ? 'test-' + i : 'test',
    inputTokens: state.detailed ? remote ? 0 : 90 : remote ? 200 : 100,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheCreateTokens: 0,
    agentKind: state.detailed && i % 2 ? 'pi' : 'codex',
  }));
  return { format: 'recap-usage-rows-v1', throughDay, rowsGz: JSON.stringify({ modelRows }) };
}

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
  vi.setSystemTime(new Date(2027, 0, 2));
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  state.directory.mockImplementation(async () => ({ devices: [
    { deviceId: 'local-computer', name: 'This Mac', online: true, isSelf: true },
    { deviceId: 'other', name: 'Private laptop', online: !state.offline, isSelf: false,
      controlEnabled: true, remoteControlEnabled: true, platform: 'macos' },
  ] }));
  state.local.mockImplementation(async (through: string) => usage(through, false));
  state.remote.mockImplementation(async (_device: string, _channel: string, [through]: [string]) => usage(through, true));
  vi.stubGlobal('electronAPI', { deviceLink: { listDevices: state.directory, invoke: state.remote },
    maker: { usage: { getRecapRows: state.local } }, openExternal: vi.fn() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  state.activeDays = 7;
  state.edition = 'global';
  state.language = 'en';
  vi.useRealTimers();
  state.offline = false;
  state.local.mockReset();
  state.remote.mockReset();
  state.directory.mockReset();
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

async function chooseAndGenerate(entry = invitation, choice = 'agree') {
  fireEvent.click(await screen.findByText(entry));
  fireEvent.click(await screen.findByRole('button', { name: 'usageHistory.recap.consent.' + choice }));
}

it('opens the invitation without a usage read and lets the user defer it', async () => {
  state.now = new Date(2027, 0, 2).getTime();
  render(<YearRecapGift owner="defer" />);
  const card = await screen.findByText(invitation);
  expect(state.directory).not.toHaveBeenCalled();
  fireEvent.click(card);
  await screen.findByText('Private laptop');
  expect(state.local).not.toHaveBeenCalled();
  expect(state.remote).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.consent.later' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(state.remote).not.toHaveBeenCalled();
});

it('reads the local database only after the user generates a local recap', async () => {
  render(<YearRecapButton owner="owner" device="local" />);
  fireEvent.click(screen.getByText('usageHistory.recap.watch2026'));
  expect(state.local).not.toHaveBeenCalled();
  fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.consent.generate' }));
  await waitForPreview();
  expect(state.local).toHaveBeenCalledWith('2026-12-31');
  expect(state.directory).not.toHaveBeenCalled();
  expect(state.remote).not.toHaveBeenCalled();
});

it.each([
  ['cn', 'en', '年度回顾隐私说明', '心动网络股份有限公司', 'cindy.cn', 'cindy.app'],
  ['global', 'zh-CN', 'Year in Review Privacy Notice', 'XD Entertainment Pte. Ltd.', 'cindy.app', 'cindy.cn'],
])('shows the %s notice with a %s interface', (edition, language, title, controller, domain, other) => {
  state.edition = edition;
  state.language = language;
  render(<YearRecapButton owner="owner" device="local" />);
  fireEvent.click(screen.getByText('usageHistory.recap.watch2026'));
  fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.consent.notice' }));
  expect(screen.getByRole('heading', { name: title })).toBeTruthy();
  const dialog = screen.getByRole('dialog');
  expect(dialog.textContent).toContain(controller);
  expect(dialog.textContent).toContain('privacy@' + domain);
  expect(dialog.textContent).not.toContain('privacy@' + other);
  fireEvent.click(screen.getByRole('button', { name: /Cindy (隐私政策|Privacy Policy)/ }));
  expect(window.electronAPI.openExternal).toHaveBeenCalledWith('https://' + domain + '/privacy/index.html');
  expect(state.local).not.toHaveBeenCalled();
});

it('reuses the same consent and resets it on withdrawal', async () => {
  render(<YearRecapButton owner="owner" device="all" />);
  await chooseAndGenerate('usageHistory.recap.watch2026');
  await waitForPreview();
  expect(state.remote).toHaveBeenCalledWith('other', 'maker:usage:recap-rows', ['2026-12-31']);
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  await chooseAndGenerate('usageHistory.recap.watch2026', 'generate');
  await waitForPreview();
  fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.consent.manage' }));
  fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.consent.withdraw' }));
  expect(screen.queryByRole('dialog')).toBeNull();
  fireEvent.click(screen.getByText('usageHistory.recap.watch2026'));
  await screen.findByRole('button', { name: 'usageHistory.recap.consent.agree' });
  expect(state.remote).toHaveBeenCalledTimes(2);
});

it('requires consent for a newly listed computer and reads only the selected computers', async () => {
  render(<YearRecapButton owner="owner" device="all" />);
  await chooseAndGenerate('usageHistory.recap.watch2026');
  await waitForPreview();
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  const original = await state.directory();
  state.directory.mockResolvedValue({ devices: [...original.devices, {
    deviceId: 'third', name: 'Third computer', online: true, isSelf: false,
    controlEnabled: true, remoteControlEnabled: true, platform: 'linux',
  }] });
  fireEvent.click(screen.getByText('usageHistory.recap.watch2026'));
  await screen.findByRole('button', { name: 'usageHistory.recap.consent.agree' });
  fireEvent.click(screen.getByRole('checkbox', { name: 'Third computer' }));
  fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.consent.generate' }));
  await waitForPreview();
  expect(state.remote.mock.calls.map(([id]) => id)).toEqual(['other', 'other']);
});

it('allows invitation dismissal without reading use and keeps it separate per account', async () => {
  state.now = new Date(2026, 11, 19).getTime();
  const view = render(<YearRecapGift owner="beta" />);
  await screen.findByText(invitation);
  fireEvent.click(screen.getByRole('button', { name: 'titleBar.close' }));
  expect(screen.queryByText(invitation)).toBeNull();
  view.rerender(<YearRecapGift owner="gamma" />);
  expect(await screen.findByText(invitation)).toBeTruthy();
  view.rerender(<YearRecapGift owner="beta" />);
  expect(screen.queryByText(invitation)).toBeNull();
  expect(state.local).not.toHaveBeenCalled();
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
  await chooseAndGenerate();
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
      source: expect.stringContaining('usageHistory.recap.consent.computers'),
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

it('marks offline sources in the rendered and exported recap', async () => {
  state.now = new Date(2026, 11, 23).getTime();
  state.offline = true;
  encoder.encodeRecap.mockResolvedValue({ name: 'preview.mp4' });
  render(<YearRecapGift owner="pending" />);
  await chooseAndGenerate();
  await waitForPreview();
  expect(screen.getByText(/usageHistory.recap.partial/)).toBeTruthy();
  fireEvent.click(screen.getByText('usageHistory.recap.save'));
  await waitFor(() => expect(encoder.downloadRecap).toHaveBeenCalledTimes(1));
  const { source, data } = encoder.encodeRecap.mock.calls[0][0];
  expect(source).toContain('usageHistory.recap.partial');
  expect(source).not.toContain('Private laptop');
  expect(data.total).toBe(700);
  expect(state.remote).not.toHaveBeenCalled();
});

it('releases thumbnail and player scenes when switching and closing', async () => {
  state.now = new Date(2026, 11, 20).getTime();
  const view = render(<YearRecapGift owner="scene-switch" />);
  await chooseAndGenerate();
  const select = (theme: string) => fireEvent.click(screen.getByText('usageHistory.recap.' + theme));
  await waitFor(() => expect(state.released).toHaveBeenCalledWith('pulse', true));
  select('pulse');
  await waitFor(() => expect(state.released).toHaveBeenCalledWith('story', false));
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
  await chooseAndGenerate();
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
  await chooseAndGenerate();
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
  await chooseAndGenerate();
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
    await chooseAndGenerate();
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
    expect(last?.[3]).toContain('usageHistory.recap.consent.computers');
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
    await chooseAndGenerate();
    await waitForPreview();
    state.released.mockClear();
    const copy = () => fireEvent.click(screen.getByRole('button', { name: 'usageHistory.recap.poster' }));
    copy();
    await screen.findByText('usageHistory.recap.copyFailed');
    expect(state.released).toHaveBeenCalledWith('story', false);
    copy();
    await screen.findByText('chat.shareImage.copied');
    expect(screen.queryByRole('alert')).toBeNull();
    expect(clipboard.write).toHaveBeenCalledTimes(2);
  } finally {
    clipboard.restore();
  }
});
