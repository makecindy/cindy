// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCN from '../../../i18n/locales/zh-CN/common.json';

const mocks = vi.hoisted(() => ({
  getLogUploadSettings: vi.fn(),
  uploadLogsNow: vi.fn(),
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({ toast: { success: mocks.success, error: mocks.error } }));

import { DiagnosticUploadButton } from '../DiagnosticUploadButton';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zhCN } },
    interpolation: { escapeValue: false },
  });
});

beforeEach(() => {
  vi.clearAllMocks();
  mocks.getLogUploadSettings.mockResolvedValue({
    targetConfigured: true,
    privacyConsentAccepted: true,
    crashAutoUploadEnabled: false,
    crashAutoUploadCustomized: false,
    manualUploadAvailable: true,
    manualUploadConsentRequired: false,
  });
  mocks.uploadLogsNow.mockResolvedValue({ uploadCode: 'CN-1234-5678', recordCount: 9 });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      getLogUploadSettings: mocks.getLogUploadSettings,
      onLogUploadSettingsChange: () => () => {},
      uploadLogsNow: mocks.uploadLogsNow,
    },
  });
});

afterEach(cleanup);

describe('DiagnosticUploadButton', () => {
  it('renders upload button when manual upload is available and shows returned code', async () => {
    render(<DiagnosticUploadButton compact />);
    const button = await screen.findByRole('button', {
      name: zhCN.settings.about.logUpload.uploadButton,
    });
    fireEvent.click(button);
    await waitFor(() => expect(mocks.uploadLogsNow).toHaveBeenCalledOnce());
    expect((await screen.findByRole('status')).textContent).toContain('CN-1234-5678');
  });

  it('renders inline alert when upload fails without relying on toast container', async () => {
    mocks.uploadLogsNow.mockRejectedValueOnce(new Error('[LOG_UPLOAD_BUSY] busy'));
    render(<DiagnosticUploadButton compact />);
    const button = await screen.findByRole('button', {
      name: zhCN.settings.about.logUpload.uploadButton,
    });
    fireEvent.click(button);
    expect((await screen.findByRole('alert')).textContent).toBe(
      zhCN.settings.about.logUpload.errorBusy,
    );
  });

  it('renders nothing when manual upload is unavailable', async () => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: false,
      privacyConsentAccepted: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: false,
      manualUploadAvailable: false,
      manualUploadConsentRequired: false,
    });
    render(<DiagnosticUploadButton />);
    await waitFor(() => expect(mocks.getLogUploadSettings).toHaveBeenCalledOnce());
    expect(screen.queryByRole('button')).toBeNull();
  });

  it('degrades silently when electronAPI log-upload methods are absent', () => {
    Object.defineProperty(window, 'electronAPI', { configurable: true, value: {} });
    const { container } = render(<DiagnosticUploadButton />);
    expect(container.firstChild).toBeNull();
  });
});
