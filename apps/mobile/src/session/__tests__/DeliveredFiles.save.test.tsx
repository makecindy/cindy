// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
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
  os: 'android',
  hasSave: true,
  saveFileAs: vi.fn(),
  present: vi.fn(),
  focused: true,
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
    announceForAccessibility: vi.fn(),
    announceForAccessibilityWithOptions: vi.fn(),
  },
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name?: string) => name === 'CindyIncomingShare' && mocks.hasSave
    ? { saveFileAs: mocks.saveFileAs }
    : null,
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
vi.mock('@/session/shareDeliveredFiles', () => ({ presentDeliveredFiles: mocks.present }));

const file: PayloadToolFile = {
  name: 'release.crx', title: 'release.crx', url: 'cindy-media://crx', size: 3, delivery: 'explicit',
};
const open = vi.fn();
const renderThumbnail = vi.fn((_file: PayloadToolFile, _size: number, fallback: ReactNode): ReactNode => fallback);
const saveLabel = (name: string) => text('files.browser.saveToPhone') + ' ' + name;
const shareLabel = (name: string) => text('files.browser.exportShare') + ' ' + name;
const cancelLabel = (name: string) => text('files.browser.cancelDownload') + ' ' + name;
const saveFailure = 'release.crx · ' + text('files.browser.saveFailed');

type Attempt = { url: string; name: string; signal: AbortSignal; finish(): void; fail(): void };
let attempts: Attempt[] = [];
let discarded: string[] = [];
let uninstall: () => void;

const attempt = (url: string) => attempts.findLast(entry => entry.url === url)!;

function tree(files: PayloadToolFile[] = [file]) {
  return <MessageHistoryActive.Provider value={mocks.focused}>
    <DeliveredFiles files={files} open={open} deviceId="mac" renderThumbnail={renderThumbnail} />
  </MessageHistoryActive.Provider>;
}

const press = (button: HTMLElement) => act(async () => { fireEvent.click(button); });
const later = (change: () => void) => act(async () => { change(); });

beforeEach(() => {
  vi.clearAllMocks();
  mocks.os = 'android';
  mocks.hasSave = true;
  mocks.focused = true;
  mocks.app = 'active';
  mocks.saveFileAs.mockReset().mockResolvedValue('saved');
  mocks.present.mockReset().mockImplementation(async (_files, _cancelled, onPresent?: () => void) => { onPresent?.(); });
  attempts = [];
  discarded = [];
  uninstall = installFileDownloadHost({
    isPermanent: () => true,
    onActivity: () => undefined,
    download: ({ url, name }, signal) => new Promise((resolve, reject) => {
      attempts.push({
        url, name, signal,
        finish: () => resolve({
          uri: 'file:///cache/remote-media-share/delivery-1/' + name,
          name,
          mimeType: 'application/octet-stream',
          discard: () => { discarded.push(name); },
        }),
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

it('saves the delivered original with its name and MIME through the Android bridge and cleans up the staged copy', async () => {
  render(tree());
  await press(screen.getByRole('button', { name: saveLabel('release.crx') }));
  expect(attempt('cindy-media://crx').name).toBe('release.crx');
  await later(() => attempt('cindy-media://crx').finish());
  await waitFor(() => expect(discarded).toEqual(['release.crx']));
  expect(mocks.saveFileAs).toHaveBeenCalledExactlyOnceWith(
    'file:///cache/remote-media-share/delivery-1/release.crx',
    'release.crx',
    'application/octet-stream',
  );
  expect(screen.queryByText(saveFailure)).toBeNull();
});

it('hides the save entry on native packages without the bridge while keeping single-file sharing', async () => {
  mocks.hasSave = false;
  render(tree());
  expect(screen.queryByRole('button', { name: saveLabel('release.crx') })).toBeNull();
  expect(screen.getByRole('button', { name: shareLabel('release.crx') })).toBeDefined();
  await press(screen.getByRole('button', { name: shareLabel('release.crx') }));
  await later(() => attempt('cindy-media://crx').finish());
  await waitFor(() => expect(mocks.present).toHaveBeenCalledOnce());
  expect((mocks.present.mock.calls[0]![0] as DownloadedFile[]).map(item => item.name)).toEqual(['release.crx']);
  expect(mocks.saveFileAs).not.toHaveBeenCalled();
});

it('treats cancelling the system save picker as a no-op without an error', async () => {
  mocks.saveFileAs.mockResolvedValueOnce('cancelled');
  render(tree());
  await press(screen.getByRole('button', { name: saveLabel('release.crx') }));
  await later(() => attempt('cindy-media://crx').finish());
  await waitFor(() => expect(discarded).toEqual(['release.crx']));
  expect(mocks.saveFileAs).toHaveBeenCalledOnce();
  expect(screen.queryByText(saveFailure)).toBeNull();
});

it('reports a real save failure and still cleans up the staged copy', async () => {
  mocks.saveFileAs.mockRejectedValueOnce(new Error('disk full'));
  render(tree());
  await press(screen.getByRole('button', { name: saveLabel('release.crx') }));
  await later(() => attempt('cindy-media://crx').finish());
  expect(await screen.findByText(saveFailure)).toBeDefined();
  expect(screen.getByText(saveFailure).getAttribute('data-live')).toBe('polite');
  await waitFor(() => expect(discarded).toEqual(['release.crx']));
});

it('keeps only the saved row busy while two delivered files share a name', async () => {
  const duplicates: PayloadToolFile[] = [
    { ...file, url: 'cindy-media://first' },
    { ...file, url: 'cindy-media://second' },
  ];
  let finishSave!: (value: string) => void;
  mocks.saveFileAs.mockImplementationOnce(() => new Promise(resolve => { finishSave = resolve; }));
  render(tree(duplicates));
  const saves = () => screen.getAllByRole('button', { name: saveLabel('release.crx') });
  await press(saves()[0]!);
  await later(() => attempt('cindy-media://first').finish());
  await waitFor(() => expect(mocks.saveFileAs).toHaveBeenCalledOnce());
  expect(saves().map(button => button.getAttribute('aria-busy'))).toEqual(['true', 'false']);
  await act(async () => { finishSave('saved'); });
  await waitFor(() => expect(saves().map(button => button.getAttribute('aria-busy'))).toEqual(['false', 'false']));
  expect(discarded).toEqual(['release.crx']);
});

it('treats an unknown native save outcome as a failure instead of success', async () => {
  mocks.saveFileAs.mockResolvedValueOnce('unknown');
  render(tree());
  await press(screen.getByRole('button', { name: saveLabel('release.crx') }));
  await later(() => attempt('cindy-media://crx').finish());
  expect(await screen.findByText(saveFailure)).toBeDefined();
  await waitFor(() => expect(discarded).toEqual(['release.crx']));
});

it('treats cancelling the shared download as a no-op without opening the picker', async () => {
  render(tree());
  await press(screen.getByRole('button', { name: saveLabel('release.crx') }));
  await press(screen.getByRole('button', { name: cancelLabel('release.crx') }));
  expect(attempt('cindy-media://crx').signal.aborted).toBe(true);
  expect(mocks.saveFileAs).not.toHaveBeenCalled();
  expect(screen.queryByText(saveFailure)).toBeNull();
});

it('leaves a failed download on its own row instead of reporting a save failure', async () => {
  render(tree());
  await press(screen.getByRole('button', { name: saveLabel('release.crx') }));
  await later(() => attempt('cindy-media://crx').fail());
  expect(screen.getByText(text('files.browser.downloadFailed') + ' · CRX · 3 B')).toBeDefined();
  expect(screen.queryByText(saveFailure)).toBeNull();
  expect(mocks.saveFileAs).not.toHaveBeenCalled();
});
