// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import en from '@/i18n/locales/en/files.json';
import { DeliveredFiles } from '@/session/DeliveredFiles';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';

const mocks = vi.hoisted(() => ({
  announce: vi.fn(),
  announceQueued: vi.fn(),
  os: 'ios',
  focused: true,
  share: vi.fn(),
}));

type PressableProps = {
  accessibilityLabel?: string;
  accessibilityState?: { disabled?: boolean; busy?: boolean };
  disabled?: boolean;
  onPress?: () => void;
  style?: unknown;
  testID?: string;
  children?: ReactNode;
};

function resolvedStyle(style: PressableProps['style']): unknown[] {
  const value = typeof style === 'function' ? (style as (state: { pressed: boolean }) => unknown)({ pressed: false }) : style;
  return [value].flat(3).filter(entry => !!entry);
}

const text = (key: string) => key.slice(key.indexOf('.') + 1).split('.')
  .reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], en);

vi.mock('react-native', () => ({
  View: ({ children, testID }: PressableProps) => <div data-testid={testID}>{children}</div>,
  Pressable: ({ accessibilityLabel, accessibilityState, disabled, onPress, style, testID, children }: PressableProps) => (
    <button aria-busy={!!accessibilityState?.busy} aria-disabled={!!accessibilityState?.disabled} aria-label={accessibilityLabel}
      data-style={JSON.stringify(resolvedStyle(style))} data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>
  ),
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  Platform: { get OS() { return mocks.os; } },
  AccessibilityInfo: {
    announceForAccessibility: mocks.announce,
    get announceForAccessibilityWithOptions() { return mocks.os === 'web' ? undefined : mocks.announceQueued; },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: text }) }));
vi.mock('lucide-react-native', () => ({ Share: () => null }));
vi.mock('@/components/FileTypeIcon', () => ({ FileTypeIcon: ({ name }: { name: string }) => <i data-testid="icon">{name}</i> }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityLiveRegion }: { children?: ReactNode; accessibilityLiveRegion?: string }) => (
    <span data-live={accessibilityLiveRegion}>{children}</span>
  ),
}));
vi.mock('@/theme', () => ({
  fontWeight: { medium: '500' },
  iconSize: { sm: 16, md: 20, lg: 24 },
  iconStroke: { regular: 1.5 },
  lineHeight: { body: 20, caption: 16 },
  radius: { container: 12 },
  spacing: { xs: 4, sm: 8, md: 12 },
  typeScale: { body: 15, caption: 12 },
  useTheme: () => ({ colors: { border: '#cccccc', errorText: '#cc0000', surfaceElevated: '#ffffff', textPrimary: '#000000', textSecondary: '#555555' } }),
}));
vi.mock('@/session/remoteMedia', () => ({ formatRemoteMediaSize: () => '' }));
vi.mock('@/session/nativeFileShare', () => ({ nativeFileShare: () => vi.fn() }));
vi.mock('@/session/shareDeliveredFiles', () => ({ shareDeliveredFiles: mocks.share }));

const files: PayloadToolFile[] = [
  { title: 'report.pdf', url: 'cindy-media://a', size: 2048, delivery: 'explicit' },
  { title: '照片.png', url: 'cindy-media://b', delivery: 'explicit' },
];
const resolve = vi.fn();
const open = vi.fn();
const renderThumbnail = vi.fn((file: PayloadToolFile, _size: number, _fallback: ReactNode): ReactNode => <i data-testid="thumbnail">{file.url}</i>);
let shown = files;
const shareAll = en.browser.shareAll + ' (2)';
const failure = 'report.pdf · ' + en.browser.shareFailed;
const exporting = en.browser.exporting + ' 1/2';

let page: ReturnType<typeof render>;

function tree() {
  return <MessageHistoryActive.Provider value={mocks.focused}>
    <DeliveredFiles files={shown} open={open} resolve={resolve} renderThumbnail={renderThumbnail} />
  </MessageHistoryActive.Provider>;
}

function show() {
  page = render(tree());
  return page;
}

async function flushEffects() {
  await act(async () => { page.rerender(tree()); });
}

async function refocus(focused: boolean) {
  mocks.focused = focused;
  await flushEffects();
}

function failShare() {
  mocks.share.mockImplementation(async (_selection, _resolve, _signal, progress: (index: number) => void) => {
    progress(0);
    throw new Error('boom');
  });
}

async function shareEverything() {
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  const line = await screen.findByText(failure);
  await flushEffects();
  return line;
}

function announced(): string[] {
  return [...mocks.announce.mock.calls, ...mocks.announceQueued.mock.calls].map(call => String(call[0]));
}

function rowShareButtons(): HTMLElement[] {
  return screen.getAllByRole('button', { name: /^Export \/ Share / });
}

function dimmed(button: HTMLElement): boolean {
  const entries = JSON.parse(button.getAttribute('data-style') ?? '[]') as { opacity?: number }[];
  return entries.some(entry => typeof entry?.opacity === 'number' && entry.opacity < 1);
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.os = 'ios';
  mocks.focused = true;
  mocks.share.mockReset();
  shown = files;
});

afterEach(cleanup);

it('announces a failed share once on iOS with the failure text', async () => {
  failShare();
  show();
  await shareEverything();
  expect(mocks.announceQueued).toHaveBeenCalledExactlyOnceWith(failure, { queue: true });
  expect(mocks.announce).not.toHaveBeenCalled();
});

it('puts the failure line in a polite live region', async () => {
  failShare();
  show();
  expect((await shareEverything()).getAttribute('data-live')).toBe('polite');
});

it('keeps the polite live region on the progress line', async () => {
  mocks.share.mockImplementation((_selection, _resolve, _signal, progress: (index: number) => void) => {
    progress(0);
    return new Promise<void>(() => {});
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  expect((await screen.findByText(exporting)).getAttribute('data-live')).toBe('polite');
});

it('announces again when a retry fails after the failure line cleared', async () => {
  failShare();
  show();
  await shareEverything();
  await shareEverything();
  expect(mocks.announceQueued).toHaveBeenCalledTimes(2);
  expect(mocks.announceQueued).toHaveBeenLastCalledWith(failure, { queue: true });
  expect(mocks.announce).not.toHaveBeenCalled();
});

it('stays silent while the route is blurred at the failure and does not replay it on return', async () => {
  failShare();
  show();
  await refocus(false);
  expect((await shareEverything()).getAttribute('data-live')).toBe('polite');
  expect(announced()).toEqual([]);
  await refocus(true);
  expect(announced()).toEqual([]);
  await shareEverything();
  expect(announced()).toEqual([failure]);
});

it('keeps the polite live region on Android and leaves the announcement to it', async () => {
  mocks.os = 'android';
  failShare();
  show();
  expect((await shareEverything()).getAttribute('data-live')).toBe('polite');
  expect(announced()).toEqual([]);
});

it('does not call the announce API on web, where it does not exist and the live region works', async () => {
  mocks.os = 'web';
  failShare();
  show();
  expect((await shareEverything()).getAttribute('data-live')).toBe('polite');
  expect(announced()).toEqual([]);
});

it('marks the row share buttons disabled and busy while exporting and keeps them dimmed', async () => {
  let finish!: () => void;
  mocks.share.mockImplementation((_selection, _resolve, _signal, progress: (index: number) => void) => {
    progress(0);
    return new Promise<void>(resolvePromise => { finish = resolvePromise; });
  });
  show();
  expect(rowShareButtons()).toHaveLength(2);
  expect(screen.queryByRole('button', { busy: true })).toBeNull();
  for (const button of rowShareButtons()) {
    expect(button.getAttribute('aria-busy')).toBe('false');
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(dimmed(button)).toBe(false);
  }
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  await screen.findByText(exporting);
  expect(screen.queryByRole('button', { name: shareAll })).toBeNull();
  for (const button of rowShareButtons()) {
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    expect(dimmed(button)).toBe(true);
  }
  await act(async () => { finish(); });
  expect(await screen.findByRole('button', { name: shareAll })).toBeDefined();
  expect(screen.queryByText(exporting)).toBeNull();
  expect(screen.queryByRole('button', { busy: true })).toBeNull();
  for (const button of rowShareButtons()) {
    expect(button.getAttribute('aria-busy')).toBe('false');
    expect(button.getAttribute('aria-disabled')).toBe('false');
    expect(dimmed(button)).toBe(false);
  }
});

it('makes no announcement when the share succeeds', async () => {
  let finish!: () => void;
  mocks.share.mockImplementation((_selection, _resolve, _signal, progress: (index: number) => void) => {
    progress(0);
    return new Promise<void>(resolvePromise => { finish = resolvePromise; });
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  await screen.findByText(exporting);
  await act(async () => { finish(); });
  expect(await screen.findByRole('button', { name: shareAll })).toBeDefined();
  expect(screen.queryByText(exporting)).toBeNull();
  await flushEffects();
  expect(announced()).toEqual([]);
});

it('makes no announcement when the card unmounts before the share settles', async () => {
  mocks.share.mockImplementation((_selection, _resolve, signal: AbortSignal, progress: (index: number) => void) => {
    progress(0);
    return new Promise<void>((_resolvePromise, reject) => { signal.addEventListener('abort', () => reject(new Error('aborted'))); });
  });
  const page = show();
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  await screen.findByText(exporting);
  page.unmount();
  await act(async () => {});
  expect(announced()).toEqual([]);
});

it('hides file transfer progress at native handoff without allowing a duplicate, even after a late progress event', async () => {
  let handoff!: () => void;
  let finish!: () => void;
  mocks.share.mockImplementation((_files, _resolve, _signal, progress, present) => {
    progress(0, 0.5);
    handoff = () => { present(); progress(0, 1); };
    return new Promise<void>(done => { finish = done; });
  });
  show();
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  await screen.findByText(exporting + ' · 50%');
  act(handoff);
  expect(screen.queryByText(en.browser.exporting, { exact: false })).toBeNull();
  expect(screen.queryByRole('button', { name: shareAll })).toBeNull();
  for (const button of rowShareButtons()) {
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
  }
  expect(mocks.share).toHaveBeenCalledOnce();
  await act(async () => { finish(); });
  expect(await screen.findByRole('button', { name: shareAll })).toBeDefined();
});

it('swaps the file icon for a thumbnail on picture rows only, in delivery order', () => {
  show();
  const rows = screen.getAllByTestId('message.delivery.open');
  expect(rows.map(row => row.getAttribute('aria-label'))).toEqual(['report.pdf', '照片.png']);
  expect(within(rows[0]!).getByTestId('icon').textContent).toBe('report.pdf');
  expect(within(rows[0]!).queryByTestId('thumbnail')).toBeNull();
  expect(within(rows[1]!).getByTestId('thumbnail').textContent).toBe('cindy-media://b');
  expect(within(rows[1]!).queryByTestId('icon')).toBeNull();
  fireEvent.click(rows[1]!);
  expect(open).toHaveBeenCalledExactlyOnceWith(files[1]);
});

it('gives a thumbnail the file icon to fall back to', () => {
  renderThumbnail.mockImplementationOnce((_file, _size, fallback) => fallback);
  show();
  expect(screen.getAllByTestId('icon').map(icon => icon.textContent)).toEqual(['report.pdf', '照片.png']);
});

it('recognises a picture by its file name when the title has no extension', () => {
  shown = [{ title: '前后对比', name: 'compare.jpg', url: 'cindy-media://c', delivery: 'explicit' }];
  show();
  expect(screen.getByTestId('thumbnail').textContent).toBe('cindy-media://c');
});

it('keeps long deliveries collapsed to five rows until expanded', () => {
  shown = Array.from({ length: 7 }, (_, index) => ({ title: index + '.png', url: 'cindy-media://' + index, delivery: 'explicit' as const }));
  show();
  expect(screen.getAllByTestId('thumbnail')).toHaveLength(5);
  fireEvent.click(screen.getByRole('button', { name: en.browser.showAll }));
  expect(screen.getAllByTestId('thumbnail')).toHaveLength(7);
});

it.each(['all', 'single'] as const)('shows preparation immediately for %s sharing before any progress callback', async (selection) => {
  let report!: (index: number, fraction?: number) => void;
  let present!: () => void;
  let finish!: () => void;
  mocks.share.mockImplementation((_files, _resolve, signal: AbortSignal, progress, onPresent) => {
    report = progress;
    present = onPresent;
    return new Promise<void>((resolvePromise, reject) => {
      finish = resolvePromise;
      if (signal.aborted) reject(new Error('aborted'));
      else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
    });
  });
  show();
  fireEvent.click(selection === 'all' ? screen.getByRole('button', { name: shareAll }) : rowShareButtons()[0]!);
  expect(screen.getByText(en.browser.exporting)).toBeDefined();
  expect(screen.queryByText(exporting)).toBeNull();
  expect(screen.queryByRole('button', { name: shareAll })).toBeNull();
  for (const button of rowShareButtons()) {
    expect(button.getAttribute('aria-busy')).toBe('true');
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
  }
  fireEvent.click(screen.getAllByTestId('message.delivery.open')[1]!);
  expect(open).toHaveBeenCalledExactlyOnceWith(files[1]);
  await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledOnce());
  act(() => report(0, 0.5));
  const count = selection === 'all' ? 2 : 1;
  expect(screen.getByText(en.browser.exporting + ' 1/' + count + ' · 50%')).toBeDefined();
  act(present);
  expect(screen.queryByText(en.browser.exporting, { exact: false })).toBeNull();
  for (const button of rowShareButtons()) {
    expect(button.getAttribute('aria-disabled')).toBe('true');
    fireEvent.click(button);
  }
  expect(mocks.share).toHaveBeenCalledOnce();
  await act(async () => { finish(); });
  expect(screen.getByRole('button', { name: shareAll })).toBeDefined();
  expect(screen.queryByRole('button', { busy: true })).toBeNull();
});

it('clears the preparation state and permits retry when sharing fails before the first progress event', async () => {
  let rejectShare!: (error: Error) => void;
  mocks.share.mockImplementation((_files, _resolve, signal: AbortSignal) => new Promise<void>((_resolvePromise, reject) => {
    rejectShare = reject;
    if (signal.aborted) reject(new Error('aborted'));
    else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  show();
  fireEvent.click(rowShareButtons()[0]!);
  expect(screen.getByText(en.browser.exporting)).toBeDefined();
  await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledOnce());
  await act(async () => { rejectShare(new Error('preparation failed')); });
  expect(await screen.findByText(failure)).toBeDefined();
  expect(screen.queryByText(en.browser.exporting, { exact: false })).toBeNull();
  expect(screen.getByRole('button', { name: shareAll })).toBeDefined();
  expect(screen.queryByRole('button', { busy: true })).toBeNull();
  expect(mocks.announceQueued).toHaveBeenCalledExactlyOnceWith(failure, { queue: true });
  mocks.share.mockResolvedValueOnce(undefined);
  fireEvent.click(rowShareButtons()[0]!);
  expect(screen.getByText(en.browser.exporting)).toBeDefined();
  await screen.findByRole('button', { name: shareAll });
  expect(mocks.share).toHaveBeenCalledTimes(2);
  expect(screen.queryByText(failure)).toBeNull();
});

it('aborts without a failure announcement when unmounted during preparation before any progress event', async () => {
  let pendingSignal: AbortSignal | undefined;
  mocks.share.mockImplementation((_files, _resolve, signal: AbortSignal) => new Promise<void>((_resolvePromise, reject) => {
    pendingSignal = signal;
    if (signal.aborted) reject(new Error('aborted'));
    else signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
  }));
  const page = show();
  fireEvent.click(screen.getByRole('button', { name: shareAll }));
  expect(screen.getByText(en.browser.exporting)).toBeDefined();
  await vi.waitFor(() => expect(mocks.share).toHaveBeenCalledOnce());
  await act(async () => { page.unmount(); });
  expect(pendingSignal?.aborted).toBe(true);
  expect(announced()).toEqual([]);
});
