// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import type { ReactNode } from 'react';
import { I18nextProvider } from 'react-i18next';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL } from '@cindy/device-link';
import devices from '@/i18n/locales/zh-CN/devices.json';
import { clearSessionImportCache, SessionImportSheet } from '@/session/SessionImportSheet';

const link = vi.hoisted(() => ({ invoke: vi.fn(), openLink: vi.fn(async () => {}) }));
vi.mock('react-native', () => ({
  Platform: { OS: 'android' },
  View: ({ children }: { children?: ReactNode }) => <div>{children}</div>,
  Pressable: ({
    children, disabled, onPress, accessibilityRole, accessibilityLabel, accessibilityState,
  }: {
    children: ReactNode; disabled?: boolean; onPress(): void; accessibilityRole?: string;
    accessibilityLabel?: string; accessibilityState?: { checked?: boolean };
  }) => (
    <button type="button" role={accessibilityRole} aria-label={accessibilityLabel} aria-checked={accessibilityState?.checked}
      disabled={disabled} onClick={onPress}>{children}</button>
  ),
  StyleSheet: { create: (styles: object) => styles, hairlineWidth: 1 },
}));
vi.mock('react-native-svg', () => ({ default: () => null, G: () => null, Path: () => null }));
vi.mock('lucide-react-native', () => ({
  Check: () => null, CircleCheck: () => null, CircleX: () => null, Clock: () => null, TriangleAlert: () => null,
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children?: ReactNode }) => <span>{children}</span>,
  TextInput: () => null,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionButton: ({ action }: {
    action: { label: string; testID?: string; disabled?: boolean; onPress(): void };
  }) => <button type="button" data-testid={action.testID} disabled={action.disabled} onClick={action.onPress}>{action.label}</button>,
}));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {} }),
  useThemedStyles: () => ({}),
}));
vi.mock('@/session/CompanionSheet', () => ({
  CompanionSheet: ({ children, footer, visible }: { children: ReactNode; footer?: ReactNode; visible?: boolean }) =>
    visible ? <section>{children}{footer}</section> : null,
}));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => link }));
vi.mock('@/auth/authOwnerGeneration', () => ({
  getMobileAuthOwner: () => ({ accountKey: 'synthetic', generation: 1, switching: false }),
  isMobileAuthOwnerCurrent: () => true,
  subscribeMobileAuthOwner: () => () => undefined,
}));
vi.mock('@/device-link/selfHostedRelayRouting', () => ({
  getActiveSelfHostedRelay: () => null,
  getSelfHostedRelayRouteGeneration: () => 1,
  subscribeSelfHostedRelayRoute: () => () => undefined,
}));
vi.mock('@/session/mobileColdStartCache', () => ({ coldStartRelayKey: () => 'synthetic-relay' }));

const sourceJob = (harness: 'codex' | 'cc' | 'pi', overrides: {
  status?: string; mode?: string; issue?: string;
} = {}) => ({
  key: harness + (overrides.status ?? '') + (overrides.mode ?? ''), status: 'ready', step: null, messagesWritten: 2,
  source: harness === 'cc' ? 'claude' : harness, title: 'Imported ' + harness + (overrides.status ?? '') + (overrides.mode ?? ''),
  mode: 'native', harness, issue: null as string | null,
  sessionId: 'synthetic-session-' + harness + (overrides.status ?? '') + (overrides.mode ?? ''),
  ...overrides,
});

async function importCannedRows(items: ReturnType<typeof sourceJob>[]) {
  const i18n = createInstance();
  await i18n.init({
    lng: 'zh-CN', resources: { 'zh-CN': { translation: { devices } } },
    interpolation: { escapeValue: false },
  });
  const candidates = items.map(({ key, source, title }) => ({
    key, source, title, group: 'dialogue', groupName: 'Synthetic', dialogue: true, updatedAt: 1, archived: false,
    sizeBytes: 1, missingDir: false, unsupported: false,
  }));
  link.invoke.mockImplementation(async (_device: string, channel: string, args: [{ ref?: { id: string } }]) => {
    if (channel === REMOTE_RESOURCE_GET_CHANNEL) {
      const data = args[0]?.ref?.id === 'scan'
        ? { kind: 'scan', total: candidates.length, hiddenTotal: 0, candidates }
        : { kind: 'job', requestId: 'previous', status: 'done', items: [] };
      return { blocks: [{ primitive: 'session-import', data }] };
    }
    if (channel === REMOTE_RESOURCE_INVOKE_CHANNEL) {
      return { result: { kind: 'job', requestId: 'synthetic-import', status: 'done', items } };
    }
    throw new Error('Unexpected synthetic import request');
  });
  const close = vi.fn(), open = vi.fn();
  render(<I18nextProvider i18n={i18n}>
    <SessionImportSheet visible online deviceId="synthetic-computer" deviceName="Computer" onClose={close} onOpenSession={open} />
  </I18nextProvider>);
  await screen.findByRole('checkbox', { name: candidates[0]!.title });
  for (const candidate of candidates) fireEvent.click(screen.getByRole('checkbox', { name: candidate.title }));
  fireEvent.click(screen.getByTestId('sessionImport.start'));
  await screen.findByText(i18n.t('devices.sessionImport.resultTitle', {
    count: items.filter(({ status }) => status === 'ready' || status === 'action').length,
  }));
  return { i18n, close, open };
}

afterEach(() => {
  cleanup();
  clearSessionImportCache();
  link.invoke.mockReset();
  link.openLink.mockClear();
});

describe('Android Codex import continuation label', () => {
  it('reports import success without claiming an unverified Codex continuation and opens the same task', async () => {
    const row = { ...sourceJob('codex'), title: 'Meeting notes' };
    const { open, close } = await importCannedRows([row]);
    const action = screen.getByRole('button', { name: /Meeting notes.*Codex/ });
    expect(within(action).getByText('已导入。Codex 能否原样续做取决于电脑上的供应商配置。')).toBeDefined();
    expect(screen.queryByText('1 个可以继续')).toBeNull();
    expect(screen.queryByText('可以继续，用 Codex 原样接着做')).toBeNull();
    fireEvent.click(action);
    expect(open).toHaveBeenCalledExactlyOnceWith(row.sessionId);
    expect(close).toHaveBeenCalledOnce();
    expect(link.invoke.mock.calls.map(call => call[1])).toEqual([
      REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_GET_CHANNEL, REMOTE_RESOURCE_INVOKE_CHANNEL,
    ]);
  });

  it('counts only other ready continuations and preserves their labels and action state', async () => {
    const codex = sourceJob('codex'), claude = sourceJob('cc'), pi = sourceJob('pi');
    const handoff = sourceJob('codex', { mode: 'handoff' });
    const needsFolder = sourceJob('codex', { status: 'action', issue: 'missing-dir' });
    const failed = sourceJob('codex', { status: 'failed', issue: 'read-failed' });
    const { open } = await importCannedRows([codex, claude, pi, handoff, needsFolder, failed]);
    expect(screen.getByText('3 个可以继续')).toBeDefined();
    expect(screen.queryByText('4 个可以继续')).toBeNull();
    expect(screen.getByText('可以继续，用 Claude Code 原样接着做')).toBeDefined();
    expect(screen.getByText('可以继续，用 Pi 原样接着做')).toBeDefined();
    expect(screen.getByText('可以继续，由 Codex 接着做，可随时换')).toBeDefined();
    expect(screen.getByText('原文件夹已不存在，请在电脑上选一个文件夹继续')).toBeDefined();
    expect(screen.getByText('没导入成功：原记录文件读不出来')).toBeDefined();
    expect((screen.getByText(needsFolder.title).closest('button') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByText(failed.title).closest('button') as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /Imported codexhandoff/ }));
    expect(open).toHaveBeenCalledExactlyOnceWith(handoff.sessionId);
  });
});
