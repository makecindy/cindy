// @vitest-environment jsdom
import React from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AutoDiagnosticsState, DiagnosticActionResult } from '@/debug/structuredDiagnostics';
import { i18n } from '@/i18n';
import {
  describeDiagnosticActionResult,
  formatAutoDiagnosticsStatus,
  formatDiagnosticsTime,
} from '@/settings/autoDiagnosticsStatus';

const runtime = vi.hoisted(() => ({
  state: null as unknown as AutoDiagnosticsState,
  setEnabled: vi.fn<(value: boolean) => Promise<boolean>>(),
  snapshot: vi.fn<() => Promise<DiagnosticActionResult>>(),
  upload: vi.fn<() => Promise<DiagnosticActionResult>>(),
  copy: vi.fn<(value: string) => Promise<boolean>>(),
}));

vi.mock('react-native', () => ({
  View: ({ children, testID }: React.PropsWithChildren<{ testID?: string }>) => <div data-testid={testID}>{children}</div>,
}));
vi.mock('expo-clipboard', () => ({ setStringAsync: (value: string) => runtime.copy(value) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children, testID }: React.PropsWithChildren<{ testID?: string }>) => <span data-testid={testID}>{children}</span>,
}));
vi.mock('@/session/SettingsGroupRows', () => ({
  useSettingsRowStyles: () => ({ row: {}, rowDetail: {} }),
  SettingsGroup: ({ children, footer, messages, testID, title }: React.PropsWithChildren<{
    footer?: string | null;
    messages?: ReadonlyArray<{ text: string; testID?: string } | null>;
    testID?: string;
    title?: string;
  }>) => (
    <section data-testid={testID}>
      <h2>{title}</h2>
      {children}
      <footer data-testid={`${testID}.footer`}>{footer}</footer>
      {messages?.filter(Boolean).map((message) => (
        <p data-testid={message!.testID} key={message!.testID}>{message!.text}</p>
      ))}
    </section>
  ),
  SettingsSwitchRow: ({ disabled, label, onValueChange, switchTestID, value }: {
    disabled?: boolean;
    label: string;
    onValueChange(value: boolean): void;
    switchTestID?: string;
    value: boolean;
  }) => (
    <button
      aria-checked={value}
      aria-label={label}
      data-testid={switchTestID}
      disabled={disabled}
      onClick={() => onValueChange(!value)}
      role="switch"
      type="button"
    />
  ),
  ActionInfoRow: ({ disabled, label, onPress, testID, value }: {
    disabled?: boolean;
    label: string;
    onPress?(): void;
    testID?: string;
    value?: string;
  }) => (
    <button data-testid={testID} disabled={disabled} onClick={onPress} type="button">
      {label}{value ? ` ${value}` : ''}
    </button>
  ),
}));
vi.mock('@/debug/mobileStructuredDiagnostics', () => ({
  useAutoDiagnosticsState: () => runtime.state,
  setAutoDiagnosticsEnabled: (value: boolean) => runtime.setEnabled(value),
  sendAutoDiagnosticsSnapshot: () => runtime.snapshot(),
  uploadStructuredDiagnosticRecord: () => runtime.upload(),
}));

const { AutoDiagnosticsGroup } = await import('@/settings/AutoDiagnosticsGroup');

function baseState(overrides: Partial<AutoDiagnosticsState> = {}): AutoDiagnosticsState {
  return {
    ready: true,
    configured: true,
    preferenceReadable: true,
    userOverride: null,
    defaultEnabled: false,
    enabled: false,
    online: true,
    pendingCount: 0,
    uploading: false,
    lastUploadedAt: null,
    lastUploadCode: null,
    ...overrides,
  };
}

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

beforeEach(async () => {
  await i18n.changeLanguage('zh-CN');
  runtime.state = baseState();
  runtime.setEnabled.mockReset().mockResolvedValue(true);
  runtime.snapshot.mockReset();
  runtime.upload.mockReset();
  runtime.copy.mockReset().mockResolvedValue(true);
});

afterEach(() => cleanup());

describe('auto diagnostics status line', () => {
  it('summarises pending, offline and last upload state on one line', () => {
    const time = () => '14:02';
    expect(formatAutoDiagnosticsStatus(baseState(), t, time)).toBe('暂无待发送的诊断');
    expect(formatAutoDiagnosticsStatus(baseState({ uploading: true, pendingCount: 2 }), t, time)).toBe('正在发送…');
    expect(formatAutoDiagnosticsStatus(baseState({ pendingCount: 3, online: false }), t, time)).toBe('3 条待发送 · 等待联网后自动补发');
    expect(formatAutoDiagnosticsStatus(baseState({ lastUploadedAt: 1, lastUploadCode: 'CN-ABCD-EFGH' }), t, time))
      .toBe('最近上传 14:02 · #CN-ABCD-EFGH');
    expect(formatAutoDiagnosticsStatus(baseState({ pendingCount: 1, lastUploadedAt: 1 }), t, time)).toBe('1 条待发送 · 最近上传 14:02');
  });

  it('describes every action outcome', () => {
    expect(describeDiagnosticActionResult({ kind: 'uploaded', uploadCode: 'CN-ABCD-EFGH' }, t, true)).toBe('已发送，反馈编号 #CN-ABCD-EFGH 已复制');
    expect(describeDiagnosticActionResult({ kind: 'uploaded', uploadCode: null }, t, false)).toBe('已发送');
    const expected = {
      'queued-offline': '网络不可用，联网后会自动补发。',
      'queued-retry': '暂未发送成功，稍后会自动重试。',
      offline: '网络不可用，请联网后重试。',
      unconfigured: '当前版本未配置诊断上传。',
      'consent-required': '需先同意隐私政策才能上传诊断。',
      'consent-unknown': '暂时无法确认隐私授权状态，请稍后重试。',
      'auth-pending': '正在确认登录状态，请稍后重试。',
      busy: '正在发送，请稍候。',
      disabled: '请先开启自动发送崩溃与异常诊断。',
      failed: '发送失败，请稍后重试。',
    } as const;
    for (const [kind, text] of Object.entries(expected)) {
      expect(describeDiagnosticActionResult({ kind: kind as keyof typeof expected }, t, false)).toBe(text);
    }
  });

  it('shows only the time for today and the date otherwise', () => {
    const formatters = { time: () => 'TIME', dateTime: () => 'DATE' };
    const now = new Date(2026, 11, 10, 15, 0).getTime();
    expect(formatDiagnosticsTime(new Date(2026, 11, 10, 9, 0).getTime(), 'zh-CN', now, formatters)).toBe('TIME');
    expect(formatDiagnosticsTime(new Date(2026, 11, 9, 9, 0).getTime(), 'zh-CN', now, formatters)).toBe('DATE');
  });
});

describe('AutoDiagnosticsGroup', () => {
  it('shows the switch and manual upload while auto diagnostics are off', () => {
    render(<AutoDiagnosticsGroup />);
    expect(screen.getByText('诊断与问题反馈')).toBeTruthy();
    expect(screen.getByTestId('settings.autoDiagnostics.toggle').getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('settings.autoDiagnostics.status')).toBeNull();
    expect(screen.queryByTestId('settings.autoDiagnostics.snapshot')).toBeNull();
    expect(screen.getByTestId('settings.autoDiagnostics.upload').hasAttribute('disabled')).toBe(false);
    expect(screen.getByTestId('settings.autoDiagnostics.footer').textContent).toContain('不会上传对话内容');
  });

  it('shows the live status line and snapshot action while enabled', async () => {
    runtime.state = baseState({ enabled: true, pendingCount: 2, online: false });
    runtime.snapshot.mockResolvedValue({ kind: 'queued-offline' });
    render(<AutoDiagnosticsGroup />);
    expect(screen.getByTestId('settings.autoDiagnostics.status').textContent).toBe('2 条待发送 · 等待联网后自动补发');
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings.autoDiagnostics.snapshot'));
    });
    expect(runtime.snapshot).toHaveBeenCalledTimes(1);
    expect(screen.getByTestId('settings.autoDiagnostics.message').textContent).toBe('网络不可用，联网后会自动补发。');
  });

  it('confirms turning diagnostics off and reports save failures', async () => {
    runtime.state = baseState({ enabled: true });
    render(<AutoDiagnosticsGroup />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings.autoDiagnostics.toggle'));
    });
    expect(runtime.setEnabled).toHaveBeenCalledWith(false);
    expect(screen.getByTestId('settings.autoDiagnostics.message').textContent).toBe('已关闭，手机上待发送的诊断已清空。');
    runtime.setEnabled.mockResolvedValueOnce(false);
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings.autoDiagnostics.toggle'));
    });
    expect(screen.getByTestId('settings.autoDiagnostics.message').textContent).toBe('设置未能保存，重启后可能恢复原值。');
  });

  it('uploads diagnostics, copies the reference code and shows it', async () => {
    runtime.upload.mockResolvedValue({ kind: 'uploaded', uploadCode: 'CN-ABCD-EFGH' });
    render(<AutoDiagnosticsGroup />);
    await act(async () => {
      fireEvent.click(screen.getByTestId('settings.autoDiagnostics.upload'));
    });
    expect(runtime.copy).toHaveBeenCalledWith('CN-ABCD-EFGH');
    expect(screen.getByTestId('settings.autoDiagnostics.message').textContent).toBe('已发送，反馈编号 #CN-ABCD-EFGH 已复制');
  });

  it('degrades safely when the build has no upload target', () => {
    runtime.state = baseState({ configured: false });
    render(<AutoDiagnosticsGroup />);
    expect(screen.getByTestId('settings.autoDiagnostics.toggle').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('settings.autoDiagnostics.upload').hasAttribute('disabled')).toBe(true);
    expect(screen.getByTestId('settings.autoDiagnostics.footer').textContent).toBe('当前版本未配置诊断上传。');
  });
});
