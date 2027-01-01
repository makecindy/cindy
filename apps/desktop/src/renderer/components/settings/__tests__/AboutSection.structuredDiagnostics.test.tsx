// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StructuredDiagnosticsStatusPayload } from '../../../../shared/logUpload';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    i18n: { language: 'en' },
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));

vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), info: vi.fn() } }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalAuthUser: () => null }));
vi.mock('@/features/bots/chatInviteQueue', () => ({ requestPublicGroup: vi.fn() }));
vi.mock('@/hooks/useAutoUpdateSettings', () => ({ useAutoUpdateSettings: () => ({ state: { loading: false } }) }));
vi.mock('@/hooks/useAnalyticsSettings', () => ({ useAnalyticsSettings: () => ({ state: { loading: false } }) }));
vi.mock('@/hooks/useLogUploadSettings', () => ({ useLogUploadSettings: () => ({ state: { loading: false } }) }));
vi.mock('@/hooks/useExperimentalFeatures', () => ({ useExperimentalFlag: () => ({ enabled: false, setEnabled: vi.fn() }) }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({ useConfirmDialog: () => ({ confirm: vi.fn() }) }));
vi.mock('@/components/log-support/LogSupportActions', () => ({ OpenLogsRow: () => null, UploadLogsRow: () => null }));
vi.mock('../PiKernelVersionRow', () => ({ PiKernelVersionRow: () => null }));

import { CrashAutoUploadToggleView, StructuredDiagnosticsStatusSummary } from '../AboutSection';

function status(overrides: Partial<StructuredDiagnosticsStatusPayload> = {}): StructuredDiagnosticsStatusPayload {
  return {
    targetConfigured: true,
    enabled: true,
    pendingCount: 0,
    uploading: false,
    lastUploadedAt: null,
    lastBatchId: null,
    lastError: null,
    ...overrides,
  };
}

afterEach(() => cleanup());

describe('StructuredDiagnosticsStatusSummary', () => {
  it('shows pending count and that nothing was sent yet', () => {
    render(<StructuredDiagnosticsStatusSummary status={status({ pendingCount: 2 })} locale="en" />);
    expect(screen.getByText(/status\.pending \{"count":2\} · settings\.about\.logUpload\.status\.noUploads/)).toBeTruthy();
  });

  it('shows the last batch and a waiting-for-network hint after a failure', () => {
    render(
      <StructuredDiagnosticsStatusSummary
        status={status({ pendingCount: 1, lastError: 'network', lastUploadedAt: Date.now(), lastBatchId: 'BATCH0000001' })}
        locale="en"
      />,
    );
    const text = screen.getByText(/status\.awaitingNetwork/).textContent ?? '';
    expect(text).toContain('"batchId":"BATCH0000001"');
  });

  it('shows uploading instead of the empty state while a batch is in flight', () => {
    render(<StructuredDiagnosticsStatusSummary status={status({ uploading: true })} locale="en" />);
    const text = screen.getByText(/status\.uploading/).textContent ?? '';
    expect(text).not.toContain('noUploads');
  });
});

describe('CrashAutoUploadToggleView', () => {
  const baseProps = {
    enabled: true,
    disabled: false,
    resetting: false,
    handleReset: async () => undefined,
    handleToggle: async () => undefined,
  };

  it('explains the pre-release default until the user chooses', () => {
    render(<CrashAutoUploadToggleView {...baseProps} customized={false} defaultSource="beta" />);
    expect(screen.getByText('settings.about.logUpload.crashAutoPrereleaseDefault')).toBeTruthy();
  });

  it('does not present an unknown setting as enabled or disabled', () => {
    render(<CrashAutoUploadToggleView {...baseProps} customized={false} readable={false} defaultSource="beta" />);
    expect(screen.getByText('settings.about.logUpload.crashAutoReadFailed')).toBeTruthy();
    expect(screen.queryByRole('switch')).toBeNull();
    expect(screen.queryByText('settings.about.logUpload.crashAutoPrereleaseDefault')).toBeNull();
  });

  it('uses the regular description on stable or after a choice and renders the status footer', () => {
    render(
      <CrashAutoUploadToggleView
        {...baseProps}
        customized
        defaultSource="canary"
        footer={<div data-testid="diag-footer" />}
      />,
    );
    expect(screen.getByText('settings.about.logUpload.crashAutoDescription')).toBeTruthy();
    expect(screen.getByTestId('diag-footer')).toBeTruthy();
    expect(screen.getByRole('switch', { name: 'settings.about.logUpload.crashAutoLabel' })).toBeTruthy();
  });
});
