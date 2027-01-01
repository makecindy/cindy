// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import en from '@/i18n/locales/en/files.json';
import message from '@/i18n/locales/en/message.json';
import { DeliveredFiles } from '@/session/DeliveredFiles';
import type { DownloadedFile } from '@/session/fileDownloadStore';
import { installFileDownloadHost, fileDownloads } from '@/session/fileDownloads';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';

const mocks = vi.hoisted(() => ({
  announce: vi.fn(),
  announceQueued: vi.fn(),
  os: 'ios',
  focused: true,
  present: vi.fn(),
  app: 'active',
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

const text = (key: string) => key.slice(key.indexOf('.') + 1).split('.')
  .reduce<unknown>((node, part) => (node as Record<string, unknown>)[part], key.startsWith('message.') ? message : en);

vi.mock('react-native', () => ({
  View: ({ children, testID }: PressableProps) => <div data-testid={testID}>{children}</div>,
  Pressable: ({ accessibilityLabel, accessibilityState, disabled, onPress, testID, children }: PressableProps) => (
    <button aria-busy={!!accessibilityState?.busy} aria-disabled={!!accessibilityState?.disabled} aria-label={accessibilityLabel}
      data-testid={testID} disabled={disabled} onClick={onPress}>{children}</button>
  ),
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1, absoluteFill: {} },
  Platform: { get OS() { return mocks.os; } },
  AccessibilityInfo: {
    announceForAccessibility: mocks.announce,
    get announceForAccessibilityWithOptions() { return mocks.os === 'web' ? undefined : mocks.announceQueued; },
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: text }) }));
vi.mock('react-native-svg', () => ({ default: () => null, Circle: () => null }));
vi.mock('@/platform/appForegroundState', () => ({ getEffectiveAppState: () => mocks.app }));
vi.mock('lucide-react-native', () => ({
  Share: () => null, Download: () => null, ChevronDown: () => null, ChevronUp: () => null, RotateCw: () => null, Square: () => null,
}));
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
vi.mock('@/session/nativeFileShare', () => ({ nativeFileShare: () => vi.fn() }));
vi.mock('@/session/nativeFileSave', () => ({ nativeFileSave: () => undefined }));
vi.mock('@/session/shareDeliveredFiles', () => ({ presentDeliveredFiles: mocks.present }));

const files: PayloadToolFile[] = [
  { title: 'report.pdf', url: 'cindy-media://a', size: 2048, delivery: 'explicit' },
  { title: '照片.png', url: 'cindy-media://b', delivery: 'explicit' },
];
const open = vi.fn();
const renderThumbnail = vi.fn((file: PayloadToolFile, _size: number, _fallback: ReactNode): ReactNode => <i data-testid="thumbnail">{file.url}</i>);
let shown = files;
const shareAll = en.browser.shareAll + ' (2)';
const failure = 'report.pdf · ' + en.browser.downloadFailed;
const rowShare = (name: string) => screen.getByRole('button', { name: en.browser.exportShare + ' ' + name });
const rowCancel = (name: string) => screen.getByRole('button', { name: en.browser.cancelDownload + ' ' + name });
const rowRetry = (name: string) => screen.getByRole('button', { name: en.preview.retry + ' ' + name });

type Attempt = { url: string; signal: AbortSignal; progress(loaded: number, total: number): void; finish(): void; fail(): void };
let attempts: Attempt[] = [];
let discarded: string[] = [];
let uninstall: () => void;
let page: ReturnType<typeof render>;

const attempt = (url: string) => attempts.findLast(entry => entry.url === url)!;
const names = (call = 0) => (mocks.present.mock.calls[call]![0] as DownloadedFile[]).map(file => file.name);

function tree() {
  return <MessageHistoryActive.Provider value={mocks.focused}>
    <DeliveredFiles files={shown} open={open} deviceId="mac" renderThumbnail={renderThumbnail} />
  </MessageHistoryActive.Provider>;
}

function show() {
  page = render(tree());
  return page;
}

async function refocus(focused: boolean) {
  mocks.focused = focused;
  await act(async () => { page.rerender(tree()); });
}

const press = (button: HTMLElement) => act(async () => { fireEvent.click(button); });
const later = (change: () => void) => act(async () => { change(); });

function announced(): string[] {
  return [...mocks.announce.mock.calls, ...mocks.announceQueued.mock.calls].map(call => String(call[0]));
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.os = 'ios';
  mocks.focused = true;
  mocks.app = 'active';
  mocks.present.mockReset().mockImplementation(async (_files, _cancelled, onPresent?: () => void) => { onPresent?.(); });
  shown = files;
  attempts = [];
  discarded = [];
  uninstall = installFileDownloadHost({
    isPermanent: () => true,
    onActivity: () => undefined,
    download: ({ url, name }, signal, progress) => new Promise((resolve, reject) => {
      attempts.push({
        url, signal, progress,
        finish: () => resolve({ uri: 'file:///' + name, name, mimeType: '', discard: () => { discarded.push(name); } }),
        fail: () => reject(new Error('boom')),
      });
    }),
  });
  fileDownloads.setConnected(true);
});

afterEach(() => {
  cleanup();
  fileDownloads.clear();
  uninstall();
});

it('keeps every other file usable while one downloads, each with its own progress', async () => {
  show();
  await press(rowShare('report.pdf'));
  await later(() => attempt('cindy-media://a').progress(1024, 2048));
  expect(screen.getByText('50% · PDF · 2 KB')).toBeDefined();
  const other = rowShare('照片.png');
  expect(other.getAttribute('aria-disabled')).toBe('false');
  await press(other);
  expect(screen.getByText(en.browser.downloadWaiting + ' · PNG')).toBeDefined();
  expect(screen.getByText('50% · PDF · 2 KB')).toBeDefined();
  expect(screen.getByRole('button', { name: shareAll }).getAttribute('aria-disabled')).toBe('false');
});

it('never claims 0% before the position is known and shows a cancelled download where it stopped', async () => {
  show();
  await press(rowShare('report.pdf'));
  expect(screen.getByText(en.browser.footerConnecting + ' · PDF · 2 KB')).toBeDefined();
  await later(() => attempt('cindy-media://a').progress(1024, 2048));
  await press(rowCancel('report.pdf'));
  expect(screen.getByText('PDF · 2 KB')).toBeDefined();
  await press(rowShare('report.pdf'));
  expect(screen.getByText('50% · PDF · 2 KB')).toBeDefined();
});

it('asks for a picture of images and videos only', () => {
  shown = [
    ...files,
    { title: 'Trailer', name: 'clip.mp4', url: 'xdt-file://open?path=%2Fexports%2Fclip.mp4', delivery: 'explicit' },
    { title: 'Remote', name: 'far.mp4', url: 'xdt-file://open?path=%2Fexports%2Ffar.mp4&remoteHostId=host', delivery: 'explicit' },
  ];
  show();
  expect(renderThumbnail.mock.calls.map(([file]) => file.title)).toEqual(['照片.png', 'Trailer']);
});

it('opens the share sheet with the finished file and marks it as downloaded', async () => {
  show();
  await press(rowShare('report.pdf'));
  await later(() => attempt('cindy-media://a').finish());
  expect(names()).toEqual(['report.pdf']);
  expect(discarded).toEqual([]);
  expect(screen.getByText(en.browser.downloadReady + ' · PDF · 2 KB')).toBeDefined();
});

it('cancels only the tapped file', async () => {
  show();
  await press(rowShare('report.pdf'));
  await press(rowShare('照片.png'));
  await press(rowCancel('report.pdf'));
  expect(attempt('cindy-media://a').signal.aborted).toBe(true);
  expect(rowShare('report.pdf')).toBeDefined();
  expect(rowCancel('照片.png')).toBeDefined();
  expect(attempt('cindy-media://b').signal.aborted).toBe(false);
  expect(announced()).toEqual([]);
});

it('goes on after leaving the task, shows the progress on return and opens no sheet behind the user', async () => {
  show();
  await press(rowShare('report.pdf'));
  page.unmount();
  expect(attempt('cindy-media://a').signal.aborted).toBe(false);
  await later(() => attempt('cindy-media://a').progress(1024, 2048));
  show();
  expect(screen.getByText('50% · PDF · 2 KB')).toBeDefined();
  await later(() => attempt('cindy-media://a').finish());
  expect(mocks.present).not.toHaveBeenCalled();
  expect(discarded).toEqual(['report.pdf']);
  expect(screen.getByText(en.browser.downloadReady + ' · PDF · 2 KB')).toBeDefined();
  await press(rowShare('report.pdf'));
  await later(() => attempt('cindy-media://a').finish());
  expect(names()).toEqual(['report.pdf']);
});

it.each(['background', 'blurred'])('leaves a file that finishes while %s one tap away', async where => {
  show();
  await press(rowShare('report.pdf'));
  if (where === 'background') mocks.app = 'background';
  else await refocus(false);
  await later(() => attempt('cindy-media://a').finish());
  expect(mocks.present).not.toHaveBeenCalled();
  expect(screen.getByText(en.browser.downloadReady + ' · PDF · 2 KB')).toBeDefined();
});

it('never opens a second sheet over the one in use', async () => {
  let close: () => void = () => undefined;
  mocks.present.mockImplementationOnce(() => new Promise<void>(resolve => { close = resolve; }));
  show();
  await press(rowShare('report.pdf'));
  await press(rowShare('照片.png'));
  await later(() => attempt('cindy-media://a').finish());
  await later(() => attempt('cindy-media://b').finish());
  expect(mocks.present).toHaveBeenCalledOnce();
  await later(() => close());
  await press(rowShare('照片.png'));
  await later(() => attempt('cindy-media://b').finish());
  expect(names(1)).toEqual(['照片.png']);
});

it('shares all files in one sheet after counting them in', async () => {
  show();
  await press(screen.getByRole('button', { name: shareAll }));
  await later(() => attempt('cindy-media://a').finish());
  expect(screen.getByRole('button', { name: en.browser.cancelDownload + ' (1/2)' })).toBeDefined();
  expect(mocks.present).not.toHaveBeenCalled();
  await later(() => attempt('cindy-media://b').finish());
  expect(names()).toEqual(['report.pdf', '照片.png']);
  expect(screen.getByRole('button', { name: shareAll })).toBeDefined();
});

it('cancels a batch without touching the download the user started before it', async () => {
  show();
  await press(rowShare('report.pdf'));
  await press(screen.getByRole('button', { name: shareAll }));
  await press(screen.getByRole('button', { name: en.browser.cancelDownload + ' (0/2)' }));
  expect(rowCancel('report.pdf')).toBeDefined();
  expect(rowShare('照片.png')).toBeDefined();
  expect(attempt('cindy-media://a').signal.aborted).toBe(false);
});

it('cancels a batch whose downloads were all started already and never shares them together', async () => {
  show();
  await press(rowShare('report.pdf'));
  await press(rowShare('照片.png'));
  await press(screen.getByRole('button', { name: shareAll }));
  await press(screen.getByRole('button', { name: en.browser.cancelDownload + ' (0/2)' }));
  expect(screen.getByRole('button', { name: shareAll })).toBeDefined();
  expect(rowCancel('report.pdf')).toBeDefined();
  await later(() => attempt('cindy-media://a').finish());
  await later(() => attempt('cindy-media://b').finish());
  expect(mocks.present.mock.calls.map(call => (call[0] as DownloadedFile[]).length)).toEqual([1, 1]);
});

it('stops preparing the shared sheet when the batch is cancelled after the downloads finished', async () => {
  let cancelled: () => boolean = () => false;
  let closeSheet: () => void = () => undefined;
  mocks.present.mockImplementationOnce((_files, isCancelled: () => boolean) => {
    cancelled = isCancelled;
    return new Promise<void>(resolve => { closeSheet = resolve; });
  });
  show();
  await press(screen.getByRole('button', { name: shareAll }));
  await later(() => attempt('cindy-media://a').finish());
  await later(() => attempt('cindy-media://b').finish());
  expect(cancelled()).toBe(false);
  await press(screen.getByRole('button', { name: en.browser.cancelDownload + ' (2/2)' }));
  expect(cancelled()).toBe(true);
  await later(closeSheet);
});

it.each([
  { os: 'ios', spoken: [failure] },
  { os: 'android', spoken: [] },
  { os: 'web', spoken: [] },
])('reports a failed download on its own row on $os and retries just that file', async ({ os, spoken }) => {
  mocks.os = os;
  show();
  await press(rowShare('report.pdf'));
  await later(() => attempt('cindy-media://a').fail());
  expect(screen.getByText(en.browser.downloadFailed + ' · PDF · 2 KB').getAttribute('data-live')).toBe('polite');
  expect(announced()).toEqual(spoken);
  await press(rowRetry('report.pdf'));
  expect(screen.queryByText(en.browser.downloadFailed, { exact: false })).toBeNull();
  expect(attempts.map(entry => entry.url)).toEqual(['cindy-media://a', 'cindy-media://a']);
  await later(() => attempt('cindy-media://a').fail());
  expect(announced()).toEqual([...spoken, ...spoken]);
});

it('stays silent while the route is blurred at the failure and does not replay it on return', async () => {
  show();
  await press(rowShare('report.pdf'));
  await refocus(false);
  await later(() => attempt('cindy-media://a').fail());
  await refocus(true);
  expect(announced()).toEqual([]);
});

it('says so when the share sheet itself cannot open', async () => {
  mocks.present.mockRejectedValueOnce(new Error('boom'));
  show();
  await press(rowShare('report.pdf'));
  await later(() => attempt('cindy-media://a').finish());
  expect(screen.getByText(en.browser.shareFailed).getAttribute('data-live')).toBe('polite');
  expect(announced()).toEqual([en.browser.shareFailed]);
  expect(discarded).toEqual(['report.pdf']);
});

it('explains a pause and shows how far the download got', async () => {
  show();
  await press(rowShare('report.pdf'));
  await later(() => attempt('cindy-media://a').progress(1024, 2048));
  uninstall();
  uninstall = installFileDownloadHost({ isPermanent: () => false, onActivity: () => undefined, download: () => new Promise(() => {}) });
  await later(() => { fileDownloads.setConnected(false); attempt('cindy-media://a').fail(); });
  expect(screen.getByText('50% · ' + en.browser.downloadPaused)).toBeDefined();
  await later(() => fileDownloads.setConnected(true));
  expect(screen.getByText('50% · PDF · 2 KB')).toBeDefined();
});

it('offers no download without a computer to get the file from', () => {
  render(<DeliveredFiles files={files} open={open} renderThumbnail={renderThumbnail} />);
  expect(screen.queryByRole('button', { name: /^Export \/ Share / })).toBeNull();
  expect(screen.queryByRole('button', { name: shareAll })).toBeNull();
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
  fireEvent.click(screen.getByRole('button', { name: message.richAnswer.showLess }));
  expect(screen.getAllByTestId('thumbnail')).toHaveLength(5);
});

it.each([
  { size: 66633489, detail: 'MP4 · 63.5 MB' },
  { size: 210 * 1024 ** 2, detail: 'MP4 · 210 MB' },
  { size: 8 * 1024 ** 3, detail: 'MP4 · 8 GB' },
])('shows the delivered format and size for $detail', ({ size, detail }) => {
  shown = [{ ...files[0]!, name: 'trailer.mp4', title: 'Trailer', size }, files[1]!];
  show();
  expect(screen.getByText(detail)).toBeTruthy();
});
