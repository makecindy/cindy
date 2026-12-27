// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PayloadToolFile } from '@cindy/maker-shared/payload-summary';
import en from '@/i18n/locales/en/files.json';
import message from '@/i18n/locales/en/message.json';
import { DeliveredFiles } from '@/session/DeliveredFiles';
import { MessageHistoryActive } from '@/session/messageHistoryActivity';

const mocks = vi.hoisted(() => ({
  focused: true,
  hasSave: true,
  saveFileAs: vi.fn(),
  stageSave: vi.fn(),
  discard: vi.fn(),
  shareDeliveredFiles: vi.fn(),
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
  StyleSheet: { create: (value: unknown) => value, hairlineWidth: 1 },
  Platform: { OS: 'android' },
  AccessibilityInfo: {
    announceForAccessibility: vi.fn(),
    announceForAccessibilityWithOptions: vi.fn(),
  },
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: () => mocks.hasSave
    ? { saveFileAs: mocks.saveFileAs }
    : { shareFiles: vi.fn() },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: text }) }));
vi.mock('lucide-react-native', () => ({ Share: () => null, Download: () => null, ChevronDown: () => null, ChevronUp: () => null }));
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
vi.mock('@/session/shareDeliveredFiles', () => ({
  shareDeliveredFiles: mocks.shareDeliveredFiles,
  stageDeliveredFileForSave: mocks.stageSave,
}));

const file: PayloadToolFile = {
  name: 'release.crx', title: 'release.crx', url: 'cindy-media://crx', size: 3, delivery: 'explicit',
};
const resolve = vi.fn();
const open = vi.fn();
const renderThumbnail = vi.fn((_file: PayloadToolFile, _size: number, fallback: ReactNode): ReactNode => fallback);
const saveLabel = (name: string) => text('files.browser.saveToPhone') + ' ' + name;
const shareLabel = (name: string) => text('files.browser.exportShare') + ' ' + name;
const saveFailure = 'release.crx · ' + text('files.browser.saveFailed');

function tree() {
  return <MessageHistoryActive.Provider value={mocks.focused}>
    <DeliveredFiles files={[file]} open={open} resolve={resolve} renderThumbnail={renderThumbnail} />
  </MessageHistoryActive.Provider>;
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.focused = true;
  mocks.hasSave = true;
  mocks.saveFileAs.mockReset().mockResolvedValue('saved');
  mocks.shareDeliveredFiles.mockReset().mockResolvedValue(undefined);
  mocks.stageSave.mockReset().mockResolvedValue({
    uri: 'file:///cache/remote-media-share/save-1/release.crx',
    name: 'release.crx',
    mimeType: 'application/octet-stream',
    discard: mocks.discard,
  });
});

afterEach(cleanup);

it('saves the delivered original with its name and MIME through the Android bridge and cleans up the staged copy', async () => {
  render(tree());
  const button = screen.getByRole('button', { name: saveLabel('release.crx') });
  await act(async () => { fireEvent.click(button); });

  await waitFor(() => expect(mocks.discard).toHaveBeenCalledOnce());
  expect(mocks.stageSave).toHaveBeenCalledOnce();
  expect(mocks.stageSave).toHaveBeenCalledWith(file, resolve, expect.any(AbortSignal), expect.any(Function));
  expect(mocks.saveFileAs).toHaveBeenCalledExactlyOnceWith(
    'file:///cache/remote-media-share/save-1/release.crx',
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
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: shareLabel('release.crx') })); });
  expect(mocks.shareDeliveredFiles).toHaveBeenCalledOnce();
  expect(mocks.shareDeliveredFiles.mock.calls[0]![0]).toEqual([file]);
});

it('treats cancelling the system save picker as a no-op without an error', async () => {
  mocks.saveFileAs.mockResolvedValueOnce('cancelled');
  render(tree());
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: saveLabel('release.crx') })); });
  await waitFor(() => expect(mocks.discard).toHaveBeenCalledOnce());
  expect(mocks.saveFileAs).toHaveBeenCalledOnce();
  expect(screen.queryByText(saveFailure)).toBeNull();
});

it('reports a real save failure and still cleans up the staged copy', async () => {
  mocks.saveFileAs.mockRejectedValueOnce(new Error('disk full'));
  render(tree());
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: saveLabel('release.crx') })); });
  expect(await screen.findByText(saveFailure)).toBeDefined();
  expect(screen.getByText(saveFailure).getAttribute('data-live')).toBe('polite');
  await waitFor(() => expect(mocks.discard).toHaveBeenCalledOnce());
});
