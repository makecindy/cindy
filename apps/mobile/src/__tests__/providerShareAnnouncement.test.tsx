// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import ProviderShareLinkScreen from '../../app/provider-share';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { receiveProviderShareLinkIntent } from '@/device-link/providerShareLinkIntent';

const mocks = vi.hoisted(() => ({
  announce: vi.fn(),
  announceQueued: vi.fn(),
  os: 'ios',
  focused: true,
  view: { kind: 'loading' } as Record<string, unknown>,
}));

vi.mock('react-native', () => ({
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  ScrollView: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  StyleSheet: { create: (value: unknown) => value },
  Platform: { get OS() { return mocks.os; } },
  AccessibilityInfo: {
    announceForAccessibility: mocks.announce,
    announceForAccessibilityWithOptions: mocks.announceQueued,
  },
}));
vi.mock('react-native-safe-area-context', () => ({
  SafeAreaView: ({ children }: { children?: ReactNode }) => <main>{children}</main>,
}));
vi.mock('expo-router', () => ({
  useRouter: () => ({}),
  useIsFocused: () => mocks.focused,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, params?: Record<string, string>) => {
  if (params) return `${key} ${JSON.stringify(params)}`;
  return key;
} }) }));
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, accessibilityLiveRegion }: { children?: ReactNode; accessibilityLiveRegion?: string }) => (
    <span data-live={accessibilityLiveRegion}>{children}</span>
  ),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: { action: { label: string } }) => <button>{action.label}</button>,
}));
vi.mock('@/platform/chrome/SimpleStackHeader', () => ({
  SimpleStackHeader: ({ title }: { title: string }) => <h1>{title}</h1>,
  simpleScrollInsetProps: {},
  simpleScrollScreenSafeAreaEdges: () => [],
}));
vi.mock('@/session/messageActions', () => ({ writeClipboardText: vi.fn() }));
vi.mock('lucide-react-native', () => ({ Laptop: () => null }));
vi.mock('@/utils/backGuard', () => ({ goBackGuarded: vi.fn() }));
vi.mock('@/provider-share/useProviderShareInvitation', () => ({
  useProviderShareInvitation: () => ({ view: mocks.view, select: vi.fn(), accept: vi.fn(), retry: vi.fn() }),
}));

const incomingShare = 'https://relay.example.test/provider-share/join#' + 'A'.repeat(43);
const computer = { deviceId: 'studio', name: 'Mac Studio' };
const loading = { kind: 'loading' };
const preview = { kind: 'preview', owner: 'River', provider: 'Anthropic', computer };
const pending = { kind: 'pending', code: '1234', computer, requestId: 'req-1', deadline: 0, allowed: () => true };
const approved = { kind: 'approved', computer };
const failed = { kind: 'failed' };
const invalid = { kind: 'invalid' };
const PENDING_TEXT = 'providerShare.link.pending {"code":"1234"}';
const APPROVED_TEXT = 'providerShare.link.approved {"device":"Mac Studio"}';
const FAILED_TEXT = 'providerShare.manage.loadFailed';
const INVALID_TEXT = 'providerShare.link.invalid';

function announced(): string[] {
  return [...mocks.announce.mock.calls, ...mocks.announceQueued.mock.calls].map(call => String(call[0]));
}

async function openScreen() {
  setMobileAuthOwner('test-account');
  receiveProviderShareLinkIntent(incomingShare);
  const page = render(<ProviderShareLinkScreen />);
  await act(async () => {});
  return page;
}

async function show(page: ReturnType<typeof render>, view: Record<string, unknown>) {
  mocks.view = view;
  await act(async () => { page.rerender(<ProviderShareLinkScreen />); });
}

beforeEach(() => {
  vi.clearAllMocks();
  mocks.os = 'ios';
  mocks.focused = true;
  mocks.view = loading;
});

afterEach(() => {
  cleanup();
  setMobileAuthOwner(null);
});

it('stays silent on the first render and announces a later status change once on iOS', async () => {
  mocks.view = pending;
  const page = await openScreen();
  const status = await screen.findByText(PENDING_TEXT);
  expect(status.getAttribute('data-live')).toBe('polite');
  expect(announced()).toEqual([]);
  await show(page, pending);
  expect(announced()).toEqual([]);
  await show(page, approved);
  expect(screen.getByText(APPROVED_TEXT).getAttribute('data-live')).toBe('polite');
  expect(mocks.announceQueued).toHaveBeenCalledTimes(1);
  expect(mocks.announceQueued).toHaveBeenCalledWith(APPROVED_TEXT, { queue: true });
  expect(mocks.announce).not.toHaveBeenCalled();
  await show(page, approved);
  expect(mocks.announceQueued).toHaveBeenCalledTimes(1);
});

it('announces the status that appears after a loading or preview state', async () => {
  const page = await openScreen();
  await screen.findByText('shared.syncing');
  expect(announced()).toEqual([]);
  await show(page, preview);
  await screen.findByText('providerShare.link.heading {"owner":"River","provider":"Anthropic"}');
  expect(screen.queryByText(PENDING_TEXT)).toBeNull();
  await show(page, pending);
  expect(screen.getByText(PENDING_TEXT)).toBeDefined();
  expect(mocks.announceQueued).toHaveBeenCalledExactlyOnceWith(PENDING_TEXT, { queue: true });
  expect(mocks.announce).not.toHaveBeenCalled();
});

it('announces the same status again after the screen left that status in between', async () => {
  mocks.view = failed;
  const page = await openScreen();
  await screen.findByText(FAILED_TEXT);
  expect(announced()).toEqual([]);
  await show(page, loading);
  await screen.findByText('shared.syncing');
  await show(page, failed);
  expect(screen.getByText(FAILED_TEXT)).toBeDefined();
  expect(mocks.announceQueued).toHaveBeenCalledExactlyOnceWith(FAILED_TEXT, { queue: true });
});

it('stays silent while another route covers the screen and does not replay the missed status on return', async () => {
  mocks.view = pending;
  const page = await openScreen();
  await screen.findByText(PENDING_TEXT);
  mocks.focused = false;
  await show(page, pending);
  await show(page, approved);
  expect(screen.getByText(APPROVED_TEXT)).toBeDefined();
  expect(announced()).toEqual([]);
  mocks.focused = true;
  await show(page, approved);
  expect(announced()).toEqual([]);
  await show(page, invalid);
  expect(screen.getByText(INVALID_TEXT)).toBeDefined();
  expect(mocks.announceQueued).toHaveBeenCalledExactlyOnceWith(INVALID_TEXT, { queue: true });
  expect(mocks.announce).not.toHaveBeenCalled();
});

it('keeps the polite live region on Android and leaves the announcement to it', async () => {
  mocks.os = 'android';
  mocks.view = pending;
  const page = await openScreen();
  expect((await screen.findByText(PENDING_TEXT)).getAttribute('data-live')).toBe('polite');
  await show(page, approved);
  expect(screen.getByText(APPROVED_TEXT).getAttribute('data-live')).toBe('polite');
  expect(mocks.announce).not.toHaveBeenCalled();
  expect(mocks.announceQueued).not.toHaveBeenCalled();
});
