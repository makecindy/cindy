// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import i18next from 'i18next';
import { initReactI18next } from 'react-i18next';
import zhCN from '../../../i18n/locales/zh-CN/common.json';

const mocks = vi.hoisted(() => ({
  auth: { canEnterApp: false, isInitializing: false, isAuthenticated: false, mode: 'signed-out' },
  db: { localDbGateStatus: 'pending', coverHeld: false, startupTarget: 'splash' as string },
  env: { status: 'passed' },
  handoff: {
    brandStageMounted: false,
    phase: 'done',
    branch: null as string | null,
    panelRevealed: true,
    startSignals: {
      brandAssetsReady: true,
      splashExited: true,
      splashExitCompleted: true,
      loginPanelMounted: false,
    },
  },
  reportStartupGateStall: vi.fn(),
  error: vi.fn(),
  success: vi.fn(),
  openLogsDir: vi.fn(),
  previewManualLogUpload: vi.fn(),
  uploadLogsNow: vi.fn(),
  acceptManualLogUploadConsent: vi.fn(),
  openExternal: vi.fn(),
  getLogUploadSettings: vi.fn(),
  writeText: vi.fn(),
  requestPublicGroup: vi.fn(),
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => mocks.auth,
  useOptionalAuthUser: () => (mocks.auth.isAuthenticated ? { id: 'user-1' } : null),
}));
vi.mock('@/features/bots/chatInviteQueue', () => ({
  requestPublicGroup: mocks.requestPublicGroup,
}));
vi.mock('@/contexts/AppShellCoverContext', () => ({ useAppShellCover: () => mocks.db }));
vi.mock('@/contexts/EnvCheckContext', () => ({ useEnvCheck: () => mocks.env }));
vi.mock('@/contexts/LoginHandoffContext', () => ({ useLoginHandoff: () => mocks.handoff }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.error, success: mocks.success } }));

import { StartupLogSupport } from '../StartupLogSupport';
import { UploadLogsRow } from '../LogSupportActions';
import { LEGAL_TERMS_VERSION } from '../../../../shared/legalTermsVersion';
import { parseStartupGateStallSnapshot } from '../../../../shared/startupGateStall';

beforeAll(async () => {
  await i18next.use(initReactI18next).init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zhCN } },
    interpolation: { escapeValue: false },
  });
});
beforeEach(() => {
  vi.clearAllMocks();
  mocks.auth.canEnterApp = false;
  mocks.auth.isInitializing = false;
  mocks.auth.isAuthenticated = false;
  mocks.auth.mode = 'signed-out';
  mocks.db.localDbGateStatus = 'pending';
  mocks.db.coverHeld = false;
  mocks.db.startupTarget = 'splash';
  mocks.env.status = 'passed';
  mocks.handoff.brandStageMounted = false;
  mocks.handoff.phase = 'done';
  mocks.handoff.branch = null;
  mocks.handoff.panelRevealed = true;
  mocks.handoff.startSignals.loginPanelMounted = false;
  mocks.openLogsDir.mockResolvedValue({ success: true });
  mocks.previewManualLogUpload.mockResolvedValue({
    previewToken: 'preview-tok-1',
    generatedAtMs: 1733054400000,
    meta: {
      userId: 'user-1',
      deviceId: 'dev-123',
      appVersion: '0.1.150',
      region: 'cn',
      platform: 'linux',
      arch: 'arm64',
      osVersion: '7.0.0',
      uiLanguage: 'zh-CN',
    },
    stats: {
      kept: 2,
      droppedBySource: 5,
      droppedByCap: 0,
      lookbackDays: 2,
      filesRead: 1,
    },
    records: [
      {
        ts: '2026-12-01T10:00:00.000Z',
        level: 'INFO',
        src: 'main',
        scope: 'lifecycle',
        msg: 'app ready [REDACTED]',
      },
      {
        ts: '2026-12-01T10:05:00.000Z',
        level: 'ERROR',
        src: 'main',
        scope: 'updater',
        msg: 'manifest fetch timeout',
      },
    ],
  });
  mocks.uploadLogsNow.mockResolvedValue({ uploadCode: 'ABCD-EFGH', recordCount: 3 });
  mocks.openExternal.mockResolvedValue({ success: true });
  mocks.acceptManualLogUploadConsent.mockReset();
  mocks.writeText.mockResolvedValue(undefined);
  mocks.getLogUploadSettings.mockResolvedValue({
    targetConfigured: true,
    privacyConsentAccepted: true,
    manualUploadAvailable: true,
    manualUploadConsentRequired: false,
    crashAutoUploadEnabled: false,
    crashAutoUploadCustomized: false,
  });
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      openLogsDir: mocks.openLogsDir,
      previewManualLogUpload: mocks.previewManualLogUpload,
      uploadLogsNow: mocks.uploadLogsNow,
      acceptManualLogUploadConsent: mocks.acceptManualLogUploadConsent,
      openExternal: mocks.openExternal,
      getLogUploadSettings: mocks.getLogUploadSettings,
      onLogUploadSettingsChange: () => () => {},
      reportStartupGateStall: mocks.reportStartupGateStall,
    },
  });
  Object.defineProperty(navigator, 'clipboard', {
    configurable: true,
    value: { writeText: mocks.writeText },
  });
});
afterEach(cleanup);

function openSupport() {
  render(<StartupLogSupport />);
  fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.title }));
}

describe('startup log support', () => {
  it('opens local logs while signed out even if upload settings never resolve', async () => {
    mocks.getLogUploadSettings.mockReturnValue(new Promise(() => {}));
    openSupport();
    fireEvent.click(screen.getByRole('button', { name: zhCN.settings.about.openLogsDir }));
    await waitFor(() => expect(mocks.openLogsDir).toHaveBeenCalledOnce());
    expect(mocks.uploadLogsNow).not.toHaveBeenCalled();
  });

  it('keeps local logs usable when the upload target is unavailable', async () => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: false,
      privacyConsentAccepted: true,
      manualUploadAvailable: false,
    });
    openSupport();
    await waitFor(() => expect(mocks.getLogUploadSettings).toHaveBeenCalledOnce());
    expect(
      (
        screen.getByRole('button', {
          name: zhCN.settings.about.logUpload.uploadButton,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: zhCN.settings.about.openLogsDir }));
    expect(mocks.openLogsDir).toHaveBeenCalledOnce();
  });

  it('only enables the unchanged upload button after explicit inline consent in About', async () => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: true,
      privacyConsentAccepted: false,
      manualUploadAvailable: false,
      manualUploadConsentRequired: true,
    });
    mocks.acceptManualLogUploadConsent.mockResolvedValue({
      targetConfigured: true,
      privacyConsentAccepted: false,
      manualUploadAvailable: true,
      manualUploadConsentRequired: false,
    });
    render(<UploadLogsRow />);
    const upload = screen.getByRole<HTMLButtonElement>('button', { name: '上传' });
    const policy = await screen.findByRole('link', { name: '《隐私政策》' });
    const accept = screen.getByRole('button', { name: '同意' });
    expect(upload.disabled).toBe(true);
    fireEvent.click(policy);
    expect(mocks.openExternal).toHaveBeenCalledOnce();
    expect(mocks.acceptManualLogUploadConsent).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(accept);
    });
    expect(upload.disabled).toBe(false);
    expect(document.activeElement).toBe(upload);
    expect(screen.queryByRole('button', { name: '同意' })).toBeNull();
    expect(mocks.acceptManualLogUploadConsent).toHaveBeenCalledExactlyOnceWith(LEGAL_TERMS_VERSION);
    expect(mocks.uploadLogsNow).not.toHaveBeenCalled();
    fireEvent.click(upload);
    expect((await screen.findByRole('status')).textContent).toContain('ABCD-EFGH');
    expect(mocks.uploadLogsNow).toHaveBeenCalledExactlyOnceWith();
  });

  it('offers the official feedback group shortcut after log upload when signed in', async () => {
    mocks.auth.isAuthenticated = true;
    render(<UploadLogsRow />);
    const upload = screen.getByRole<HTMLButtonElement>('button', { name: '上传' });
    await waitFor(() => expect(upload.disabled).toBe(false));
    fireEvent.click(upload);
    expect((await screen.findByRole('status')).textContent).toContain('ABCD-EFGH');
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.openOfficialGroup }));
    expect(mocks.requestPublicGroup).toHaveBeenCalledExactlyOnceWith('cindy');
  });

  it('does not show the consent action for already-consented users in About', async () => {
    render(<UploadLogsRow />);
    const upload = screen.getByRole<HTMLButtonElement>('button', { name: '上传' });
    await waitFor(() => expect(upload.disabled).toBe(false));
    expect(screen.queryByRole('button', { name: '同意' })).toBeNull();
    expect(screen.queryByRole('link')).toBeNull();
    fireEvent.click(upload);
    await waitFor(() => expect(mocks.uploadLogsNow).toHaveBeenCalledExactlyOnceWith());
    expect(mocks.acceptManualLogUploadConsent).not.toHaveBeenCalled();
  });

  it.each([false, true])('keeps the startup dialog unchanged with a manual-only grant of %s', async (manualUploadAvailable) => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: true,
      privacyConsentAccepted: false,
      manualUploadAvailable,
      manualUploadConsentRequired: !manualUploadAvailable,
    });
    openSupport();
    await screen.findByText(zhCN.settings.about.logUpload.unavailableNoConsent);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '上传' }).disabled).toBe(true);
    expect(screen.queryByRole('button', { name: '同意' })).toBeNull();
  });

  it('keeps upload disabled and consent retryable if saving fails', async () => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: true,
      manualUploadAvailable: false,
      manualUploadConsentRequired: true,
    });
    mocks.acceptManualLogUploadConsent.mockRejectedValue(new Error('write failed'));
    render(<UploadLogsRow />);
    const accept = await screen.findByRole<HTMLButtonElement>('button', { name: '同意' });
    fireEvent.click(accept);
    await waitFor(() => expect(mocks.error).toHaveBeenCalledWith(zhCN.settings.about.logUpload.saveFailed));
    expect(accept.disabled).toBe(false);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: '上传' }).disabled).toBe(true);
    expect(mocks.uploadLogsNow).not.toHaveBeenCalled();
  });

  it('keeps upload disabled when main cannot verify the consent record', async () => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: true,
      privacyConsentAccepted: false,
      manualUploadAvailable: false,
      manualUploadConsentRequired: false,
    });
    render(<UploadLogsRow />);
    await waitFor(() => expect(screen.queryByText(
      zhCN.settings.about.logUpload.unavailableNotConfigured,
    )).toBeNull());
    expect(screen.queryByText(zhCN.settings.about.logUpload.errorFailed)).toBeNull();
    expect(screen.queryByRole('button', { name: '同意' })).toBeNull();
    const upload = screen.getByRole('button', { name: zhCN.settings.about.logUpload.uploadButton });
    expect((upload as HTMLButtonElement).disabled).toBe(true);
  });

  it('shows a selectable upload code even when clipboard copying fails', async () => {
    mocks.writeText.mockRejectedValue(new Error('clipboard unavailable'));
    openSupport();
    const upload = screen.getByRole('button', { name: zhCN.settings.about.logUpload.uploadButton });
    await waitFor(() => expect((upload as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(upload);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('ABCD-EFGH'));
    expect(mocks.error).not.toHaveBeenCalled();
    expect(mocks.uploadLogsNow).toHaveBeenCalledExactlyOnceWith();
  });

  it('reports an upload error and leaves the local log action available', async () => {
    mocks.uploadLogsNow.mockRejectedValue(new Error('[LOG_UPLOAD_EMPTY] empty'));
    openSupport();
    const upload = screen.getByRole('button', { name: zhCN.settings.about.logUpload.uploadButton });
    await waitFor(() => expect((upload as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(upload);
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith(zhCN.settings.about.logUpload.errorEmpty),
    );
    fireEvent.click(screen.getByRole('button', { name: zhCN.settings.about.openLogsDir }));
    expect(mocks.openLogsDir).toHaveBeenCalledOnce();
  });

  it('retains the upload code after closing and reopening without a working clipboard', async () => {
    mocks.writeText.mockRejectedValue(new Error('clipboard unavailable'));
    openSupport();
    const upload = screen.getByRole('button', { name: zhCN.settings.about.logUpload.uploadButton });
    await waitFor(() => expect((upload as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(upload);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('ABCD-EFGH'));
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.close }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.title }));
    });
    expect(screen.getByRole('status').textContent).toContain('ABCD-EFGH');
  });

  it('keeps a pending upload and its eventual code across dialog dismissal', async () => {
    let finish!: (result: { uploadCode: string; recordCount: number }) => void;
    mocks.uploadLogsNow.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      }),
    );
    mocks.writeText.mockRejectedValue(new Error('clipboard unavailable'));
    openSupport();
    const upload = screen.getByRole('button', { name: zhCN.settings.about.logUpload.uploadButton });
    await waitFor(() => expect((upload as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(upload);
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.close }));
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.title }));
    await waitFor(() => expect(mocks.getLogUploadSettings).toHaveBeenCalledTimes(2));
    expect(
      (
        screen.getByRole('button', {
          name: zhCN.settings.about.logUpload.uploadButton,
        }) as HTMLButtonElement
      ).disabled,
    ).toBe(true);
    expect(mocks.uploadLogsNow).toHaveBeenCalledOnce();
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.close }));
    await act(async () => {
      finish({ uploadCode: 'LATE-CODE', recordCount: 1 });
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.title }));
    });
    expect(screen.getByRole('status').textContent).toContain('LATE-CODE');
  });

  it('clears the previous upload code when a new attempt starts and fails', async () => {
    openSupport();
    const upload = screen.getByRole('button', { name: zhCN.settings.about.logUpload.uploadButton });
    await waitFor(() => expect((upload as HTMLButtonElement).disabled).toBe(false));
    fireEvent.click(upload);
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('ABCD-EFGH'));
    await waitFor(() => expect((upload as HTMLButtonElement).disabled).toBe(false));
    mocks.uploadLogsNow.mockRejectedValue(new Error('[LOG_UPLOAD_EMPTY] empty'));
    fireEvent.click(upload);
    expect(screen.queryByRole('status')).toBeNull();
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith(zhCN.settings.about.logUpload.errorEmpty),
    );
    expect(screen.queryByRole('status')).toBeNull();
  });

  it('hides the startup entry but preserves a user-opened dialog when startup completes', () => {
    const view = render(<StartupLogSupport />);
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.title }));
    mocks.auth.canEnterApp = true;
    mocks.db.localDbGateStatus = 'ready';
    view.rerender(<StartupLogSupport />);
    expect(screen.queryByRole('button', { name: zhCN.logSupport.title })).toBeNull();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.close }));
    expect(screen.queryByRole('alertdialog')).toBeNull();
  });

  it.each(['pending', 'fatal'])('stays reachable when database state is %s', async (state) => {
    mocks.auth.canEnterApp = true;
    mocks.db.localDbGateStatus = state;
    openSupport();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    await waitFor(() =>
      expect(
        (
          screen.getByRole('button', {
            name: zhCN.settings.about.logUpload.uploadButton,
          }) as HTMLButtonElement
        ).disabled,
      ).toBe(false),
    );
  });

  it('stays reachable through startup failure and disappears when the app is ready', () => {
    mocks.auth.canEnterApp = true;
    mocks.db.localDbGateStatus = 'ready';
    mocks.env.status = 'failed';
    const view = render(<StartupLogSupport />);
    expect(screen.getByRole('button', { name: zhCN.logSupport.title })).toBeTruthy();
    mocks.env.status = 'passed';
    view.rerender(<StartupLogSupport />);
    expect(screen.queryByRole('button', { name: zhCN.logSupport.title })).toBeNull();
  });

  it('previews redacted diagnostics, filters records, and uploads the reviewed previewToken', async () => {
    render(<UploadLogsRow />);
    const previewBtn = await screen.findByRole('button', {
      name: zhCN.settings.about.logUpload.previewButton,
    });
    fireEvent.click(previewBtn);

    await screen.findByText('manifest fetch timeout');
    expect(screen.getByText('app ready [REDACTED]')).toBeTruthy();
    expect(screen.getByText('dev-123')).toBeTruthy();

    fireEvent.click(screen.getByRole('radio', { name: '错误 (1)' }));
    expect(screen.queryByText('app ready [REDACTED]')).toBeNull();
    expect(screen.getByText('manifest fetch timeout')).toBeTruthy();

    const search = screen.getByPlaceholderText(
      zhCN.settings.about.logUpload.preview.searchPlaceholder,
    );
    fireEvent.change(search, { target: { value: 'no-such-scope' } });
    expect(screen.getByText(zhCN.settings.about.logUpload.preview.noMatches)).toBeTruthy();
    fireEvent.change(search, { target: { value: '' } });

    fireEvent.click(
      screen.getByRole('button', {
        name: zhCN.settings.about.logUpload.preview.confirmUpload,
      }),
    );
    await waitFor(() =>
      expect(mocks.uploadLogsNow).toHaveBeenCalledExactlyOnceWith({
        previewToken: 'preview-tok-1',
      }),
    );
    await waitFor(() => expect(screen.getByRole('status').textContent).toContain('ABCD-EFGH'));
  });

  it('allows local read-only preview when upload target is unconfigured', async () => {
    mocks.getLogUploadSettings.mockResolvedValue({
      targetConfigured: false,
      privacyConsentAccepted: false,
      manualUploadAvailable: false,
      manualUploadConsentRequired: false,
      crashAutoUploadEnabled: false,
      crashAutoUploadCustomized: false,
    });
    render(<UploadLogsRow />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: zhCN.settings.about.logUpload.previewButton,
      }),
    );
    await screen.findByText('manifest fetch timeout');
    expect(
      screen.queryByRole('button', {
        name: zhCN.settings.about.logUpload.preview.confirmUpload,
      }),
    ).toBeNull();
    expect(mocks.uploadLogsNow).not.toHaveBeenCalled();
  });

  it('refreshes the preview and stays open when the reviewed previewToken expires', async () => {
    mocks.uploadLogsNow.mockRejectedValueOnce(new Error('[LOG_UPLOAD_PREVIEW_EXPIRED] expired'));
    render(<UploadLogsRow />);
    fireEvent.click(
      await screen.findByRole('button', {
        name: zhCN.settings.about.logUpload.previewButton,
      }),
    );
    await screen.findByText('manifest fetch timeout');
    fireEvent.click(
      screen.getByRole('button', {
        name: zhCN.settings.about.logUpload.preview.confirmUpload,
      }),
    );
    await waitFor(() =>
      expect(mocks.error).toHaveBeenCalledWith(zhCN.settings.about.logUpload.errorPreviewExpired),
    );
    await waitFor(() => expect(mocks.previewManualLogUpload).toHaveBeenCalledTimes(2));
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });

  it('clears preview records on close and ignores in-flight responses that settle after closing', async () => {
    render(<UploadLogsRow />);
    const previewBtn = await screen.findByRole('button', {
      name: zhCN.settings.about.logUpload.previewButton,
    });
    fireEvent.click(previewBtn);
    await screen.findByText('manifest fetch timeout');

    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.close }));
    expect(screen.queryByRole('alertdialog')).toBeNull();

    let resolveStale!: (payload: unknown) => void;
    mocks.previewManualLogUpload.mockReturnValueOnce(
      new Promise((resolve) => {
        resolveStale = resolve;
      }),
    );
    fireEvent.click(previewBtn);
    expect(screen.queryByText('manifest fetch timeout')).toBeNull();
    expect(
      screen.queryByRole('button', {
        name: zhCN.settings.about.logUpload.preview.confirmUpload,
      }),
    ).toBeNull();
    expect(screen.getByText(zhCN.settings.about.logUpload.preview.loading)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: zhCN.logSupport.close }));
    await act(async () => {
      resolveStale({
        previewToken: 'stale-tok',
        generatedAtMs: 1_733_054_500_000,
        meta: {
          userId: 'u-1',
          deviceId: 'dev-123',
          appVersion: '1.2.3',
          region: 'cn',
          platform: 'linux',
          arch: 'arm64',
          osVersion: '6.8.0',
          uiLanguage: 'zh-CN',
        },
        stats: { kept: 1, droppedBySource: 0, droppedByCap: 0, lookbackDays: 2, filesRead: 1 },
        records: [
          {
            ts: '2026-12-01T12:05:00.000Z',
            level: 'ERROR',
            src: 'main',
            scope: 'stale',
            msg: 'stale response after close',
          },
        ],
      });
    });

    mocks.previewManualLogUpload.mockReturnValueOnce(new Promise(() => {}));
    fireEvent.click(previewBtn);
    expect(screen.queryByText('stale response after close')).toBeNull();
  });
});

describe('startup gate stall report', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  function signedInWithBrandStageStuck() {
    mocks.auth.canEnterApp = true;
    mocks.auth.isAuthenticated = true;
    mocks.auth.mode = 'cloud';
    mocks.db.localDbGateStatus = 'ready';
    mocks.handoff.brandStageMounted = true;
    mocks.handoff.phase = 'boot';
    mocks.handoff.panelRevealed = false;
  }

  it('reports the gate snapshot once when the startup cover stays past the threshold', () => {
    signedInWithBrandStageStuck();
    render(<StartupLogSupport />);

    act(() => vi.advanceTimersByTime(19_000));
    expect(mocks.reportStartupGateStall).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(60_000));
    expect(mocks.reportStartupGateStall).toHaveBeenCalledOnce();
    expect(mocks.reportStartupGateStall.mock.calls[0][0]).toMatchObject({
      authenticated: true,
      canEnterApp: true,
      envStatus: 'passed',
      localDbGate: 'ready',
      handoffPhase: 'boot',
      handoffBranch: 'none',
      brandStageMounted: true,
      loginPanelMounted: false,
    });
  });

  it.each([
    [
      'the login panel is waiting for the user',
      () => {
        mocks.handoff.brandStageMounted = true;
        mocks.handoff.startSignals.loginPanelMounted = true;
      },
    ],
    [
      'a fullscreen route crash screen is already visible without splash cover',
      () => {
        mocks.auth.canEnterApp = true;
        mocks.auth.isAuthenticated = true;
        mocks.db.localDbGateStatus = 'pending';
        mocks.db.coverHeld = false;
        mocks.db.startupTarget = 'route-error';
        mocks.handoff.brandStageMounted = false;
      },
    ],
    ['startup finishes before the threshold', null],
  ])('does not report when %s', (_label, arrange) => {
    if (arrange) {
      arrange();
      render(<StartupLogSupport />);
    } else {
      signedInWithBrandStageStuck();
      const view = render(<StartupLogSupport />);
      act(() => vi.advanceTimersByTime(5_000));
      mocks.handoff.brandStageMounted = false;
      mocks.handoff.phase = 'done';
      view.rerender(<StartupLogSupport />);
    }

    act(() => vi.advanceTimersByTime(60_000));
    expect(mocks.reportStartupGateStall).not.toHaveBeenCalled();
  });

  it('reports a stuck splash even while the login page is mounted underneath', () => {
    mocks.handoff.brandStageMounted = true;
    mocks.handoff.phase = 'boot';
    mocks.handoff.panelRevealed = false;
    mocks.handoff.startSignals.loginPanelMounted = true;
    render(<StartupLogSupport />);

    act(() => vi.advanceTimersByTime(20_000));
    expect(mocks.reportStartupGateStall).toHaveBeenCalledOnce();
    expect(mocks.reportStartupGateStall.mock.calls[0][0]).toMatchObject({
      handoffPhase: 'boot',
      loginPanelMounted: true,
    });
  });

  it('times the threshold from when waiting begins, not from page load', () => {
    mocks.handoff.brandStageMounted = true;
    mocks.handoff.startSignals.loginPanelMounted = true;
    const view = render(<StartupLogSupport />);
    act(() => vi.advanceTimersByTime(30_000));

    mocks.auth.canEnterApp = true;
    mocks.db.coverHeld = true;
    mocks.handoff.startSignals.loginPanelMounted = false;
    view.rerender(<StartupLogSupport />);
    act(() => vi.advanceTimersByTime(19_000));
    expect(mocks.reportStartupGateStall).not.toHaveBeenCalled();

    act(() => vi.advanceTimersByTime(1_000));
    expect(mocks.reportStartupGateStall).toHaveBeenCalledOnce();
    expect(mocks.reportStartupGateStall.mock.calls[0][0]).toMatchObject({
      elapsedMs: 50_000,
      waitingMs: 20_000,
      localDbGate: 'pending',
    });
  });

  it('keeps a report from a day-long session within what main accepts', () => {
    mocks.handoff.brandStageMounted = true;
    mocks.handoff.startSignals.loginPanelMounted = true;
    const view = render(<StartupLogSupport />);
    act(() => vi.advanceTimersByTime(25 * 60 * 60 * 1000));

    mocks.auth.canEnterApp = true;
    mocks.db.coverHeld = true;
    mocks.handoff.startSignals.loginPanelMounted = false;
    view.rerender(<StartupLogSupport />);
    act(() => vi.advanceTimersByTime(20_000));

    expect(mocks.reportStartupGateStall).toHaveBeenCalledOnce();
    const payload = mocks.reportStartupGateStall.mock.calls[0][0];
    expect(parseStartupGateStallSnapshot(payload)).toMatchObject({
      elapsedMs: 24 * 60 * 60 * 1000,
      waitingMs: 20_000,
    });
  });
});
