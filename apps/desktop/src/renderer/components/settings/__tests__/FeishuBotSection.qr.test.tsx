// @vitest-environment jsdom
import { useMemo, useState } from 'react';
import { act, cleanup, fireEvent, render, renderHook, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as QRCode from 'qrcode';

import { useFeishuBotRegistration } from '@/hooks/useFeishuBotRegistration';
import { ImBotNavProvider } from '../ImBotPageParts';
import { FeishuBotSection, FeishuBotSectionView, FeishuBotSettings, useFeishuListStatus } from '../FeishuBotSection';

const translate = (key: string) => key;
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: translate, i18n: { exists: () => false, language: 'en' } }),
}));
vi.mock('qrcode', () => ({ toDataURL: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn() }),
}));
vi.mock('../ImDefaultSettingsSection', () => ({ ImDefaultSettingsSection: () => null }));
vi.mock('../FeishuBotNotificationSection', () => ({ FeishuBotNotificationSection: () => null }));
vi.mock('../ImChannelSettingsCard', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../ImChannelSettingsCard')>()),
  useImChannelSettingsSummary: () => [null, vi.fn()],
}));

type RegistrationStatus = Parameters<
  Parameters<Window['electronAPI']['feishuBot']['onRegistrationStatus']>[0]
>[0];

function installApi() {
  const listeners = new Set<(status: RegistrationStatus) => void>();
  const api = {
    getState: vi.fn(async (): ReturnType<Window['electronAPI']['feishuBot']['getState']> => ({
      service: 'feishu',
      status: 'idle',
      appId: null,
      appSecret: null,
      hasSecret: false,
      ownerOpenId: null,
      lifecycleAnnouncement: true,
    })),
    onStatusChange: vi.fn(() => () => {}),
    onRegistrationStatus: vi.fn((listener: (status: RegistrationStatus) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    }),
    registrationBegin: vi.fn(async (): Promise<FeishuBotRegistrationBeginResult> => ({
      ok: true,
      verificationUrl: 'https://open.feishu.cn/page/cli?user_code=TEST-ONLY',
      userCode: 'TEST-ONLY',
      expiresIn: 30,
      runId: 7,
    })),
    registrationCancel: vi.fn(async () => ({ ok: true })),
    save: vi.fn(async () => ({ verdict: 'connected' as const })),
  };
  const openExternal = vi.fn();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { feishuBot: api, openExternal },
  });
  return {
    api,
    openExternal,
    emit(status: RegistrationStatus) {
      for (const listener of listeners) listener(status);
    },
  };
}

describe('Feishu bot authorization', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(QRCode.toDataURL).mockResolvedValue('data:image/png;base64,test-only');
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('authorizes from Settings by QR or link and shows the saved binding on success', async () => {
    const { api, openExternal, emit } = installApi();
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    expect(screen.queryByRole('textbox')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    expect(api.registrationBegin).toHaveBeenCalledWith('feishu');
    expect(screen.getByAltText('settings.feishuBot.qr.qrAlt').getAttribute('src')).toBe(
      'data:image/png;base64,test-only',
    );
    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.openLink' }));
    expect(openExternal).toHaveBeenCalledWith(
      'https://open.feishu.cn/page/cli?user_code=TEST-ONLY',
    );
    api.getState.mockResolvedValueOnce({
      service: 'feishu',
      status: 'connected',
      appId: 'cli_0123456789abcdef',
      appSecret: null,
      hasSecret: true,
      ownerOpenId: 'ou_test_owner',
      lifecycleAnnouncement: true,
    });
    await act(async () => {
      emit({
        status: 'success',
        runId: 7,
        appId: 'cli_0123456789abcdef',
        ownerOpenId: 'ou_test_owner',
        verdict: 'connected',
      });
    });
    expect(screen.getByText('settings.feishuBot.connected.heading')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.qr.openLink' })).toBeNull();
    for (const [key, suffix] of [
      ['permission', 'auth'],
      ['callback', 'event?tab=callback'],
      ['version', 'version'],
    ]) {
      fireEvent.click(screen.getByRole('button', { name: `settings.feishuBot.cardSetup.${key}` }));
      expect(openExternal).toHaveBeenLastCalledWith(`https://open.feishu.cn/app/cli_0123456789abcdef/${suffix}`);
    }
    fireEvent.click(screen.getByText('settings.feishuBot.cardSetup.guide'));
    const writeText = vi.fn(async (_text: string) => {});
    vi.stubGlobal('navigator', Object.assign(Object.create(navigator), { clipboard: { writeText } }));
    try {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.cardSetup.copyJson' }));
      });
      expect(JSON.parse(String(writeText.mock.calls[0]?.[0]))).toEqual({
        scopes: {
          tenant: ['im:message.p2p_msg:readonly', 'im:message.group_at_msg:readonly', 'im:message:send_as_bot',
            'cardkit:card:write', 'im:chat:readonly'],
          user: [],
        },
      });
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.cardSetup.historyLink' }));
      expect(openExternal).toHaveBeenLastCalledWith(
        'https://open.feishu.cn/app/cli_0123456789abcdef/auth?q=im%3Amessage.group_msg&op_from=openapi&token_type=tenant',
      );
    } finally {
      vi.unstubAllGlobals();
    }
    expect(api.registrationCancel).not.toHaveBeenCalled();
  });

  it('starts the selected Lark service and discards authorization when the settings panel closes', async () => {
    const { api } = installApi();
    let view: ReturnType<typeof render>;
    await act(async () => {
      view = render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    fireEvent.click(screen.getByRole('radio', { name: 'settings.feishuBot.services.lark' }));
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    expect(api.registrationBegin).toHaveBeenCalledWith('lark');
    view!.unmount();
    expect(api.registrationCancel).toHaveBeenCalledOnce();
    expect(api.registrationCancel).toHaveBeenCalledWith(7);
  });

  it('cancels only the late round after the panel closed before begin returned a run ID', async () => {
    const { api } = installApi();
    let resolveBegin: (value: Awaited<ReturnType<typeof api.registrationBegin>>) => void = () => {};
    api.registrationBegin.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveBegin = resolve;
        }),
    );
    let view: ReturnType<typeof render>;
    await act(async () => {
      view = render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    view!.unmount();
    expect(api.registrationCancel).not.toHaveBeenCalled();
    await act(async () => {
      resolveBegin({
        ok: true,
        verificationUrl: 'https://open.feishu.cn/page/cli?user_code=LATE',
        userCode: 'LATE',
        expiresIn: 30,
        runId: 9,
      });
    });
    expect(api.registrationCancel).toHaveBeenCalledOnce();
    expect(api.registrationCancel).toHaveBeenCalledWith(9);
  });

  it('ignores a previous begin response after cancellation and a new attempt', async () => {
    const { api } = installApi();
    let resolveFirst: (value: Awaited<ReturnType<typeof api.registrationBegin>>) => void = () => {};
    api.registrationBegin.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const hook = renderHook(() => useFeishuBotRegistration());
    let firstAttempt: Promise<void>;
    act(() => {
      firstAttempt = hook.result.current.beginRegistration();
    });
    await act(async () => {
      await hook.result.current.cancelRegistration();
    });
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    await act(async () => {
      resolveFirst({
        ok: true,
        verificationUrl: 'https://open.feishu.cn/old',
        userCode: 'OLD',
        expiresIn: 1,
        runId: 7,
      });
      await firstAttempt;
    });
    expect(hook.result.current.phase).toBe('qr');
    expect(hook.result.current.userCode).toBe('TEST-ONLY');
  });

  it('invalidates a pending QR render when the service changes', async () => {
    const { api, emit } = installApi();
    let resolveQr: (value: string) => void = () => {};
    vi.mocked(QRCode.toDataURL).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQr = resolve;
        }),
    );
    const hook = renderHook(({ service }) => useFeishuBotRegistration(service), {
      initialProps: { service: 'feishu' as 'feishu' | 'lark' },
    });
    let pending: Promise<void>;
    await act(async () => {
      pending = hook.result.current.beginRegistration();
    });
    hook.rerender({ service: 'lark' });
    await act(async () => {
      resolveQr('data:image/png;base64,old');
      await pending;
      emit({ status: 'error', runId: 7, error: 'old authorization' });
    });
    expect(hook.result.current.phase).toBe('idle');
    expect(hook.result.current.qrDataUrl).toBeNull();
    expect(api.registrationCancel).toHaveBeenCalledOnce();
  });

  it('keeps a success received during QR generation from reopening the old QR', async () => {
    const { emit } = installApi();
    let resolveQr: (value: string) => void = () => {};
    vi.mocked(QRCode.toDataURL).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveQr = resolve;
        }),
    );
    const hook = renderHook(() => useFeishuBotRegistration());
    let pending: Promise<void>;
    await act(async () => {
      pending = hook.result.current.beginRegistration();
    });
    await act(async () => {
      emit({ status: 'success', runId: 7, verdict: 'connected' });
      resolveQr('data:image/png;base64,old');
      await pending;
    });
    expect(hook.result.current.phase).toBe('success');
    expect(hook.result.current.qrDataUrl).toBeNull();
  });

  it('hides the QR when the countdown ends without cancelling the in-flight poll', async () => {
    vi.useFakeTimers();
    const { api } = installApi();
    const hook = renderHook(() => useFeishuBotRegistration());
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(hook.result.current.phase).toBe('expired');
    expect(api.registrationCancel).not.toHaveBeenCalled();
  });

  it('accepts a late success after the countdown ended because the poll was not cancelled', async () => {
    vi.useFakeTimers();
    const { api, emit } = installApi();
    const hook = renderHook(() => useFeishuBotRegistration());
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(hook.result.current.phase).toBe('expired');
    act(() => {
      emit({ status: 'success', runId: 7, verdict: 'connected' });
    });
    expect(hook.result.current.phase).toBe('success');
    expect(api.registrationCancel).not.toHaveBeenCalled();
  });

  it('retires the outstanding run when the user retries after the countdown ended', async () => {
    vi.useFakeTimers();
    const { api } = installApi();
    const hook = renderHook(() => useFeishuBotRegistration());
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(hook.result.current.phase).toBe('expired');
    api.registrationBegin.mockResolvedValueOnce({
      ok: true,
      verificationUrl: 'https://open.feishu.cn/page/cli?user_code=RETRY',
      userCode: 'RETRY',
      expiresIn: 30,
      runId: 9,
    });
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    expect(api.registrationCancel).toHaveBeenCalledOnce();
    expect(api.registrationBegin).toHaveBeenCalledTimes(2);
    expect(hook.result.current.phase).toBe('qr');
    expect(hook.result.current.userCode).toBe('RETRY');
  });

  it('drops a retry whose cancellation is overtaken by a service switch', async () => {
    vi.useFakeTimers();
    const { api } = installApi();
    let releaseCancel: (value: { ok: true }) => void = () => {};
    api.registrationCancel.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseCancel = resolve;
        }),
    );
    const hook = renderHook(({ service }) => useFeishuBotRegistration(service), {
      initialProps: { service: 'feishu' as 'feishu' | 'lark' },
    });
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    act(() => {
      vi.advanceTimersByTime(30_000);
    });
    expect(hook.result.current.phase).toBe('expired');

    let retry: Promise<void>;
    act(() => {
      retry = hook.result.current.beginRegistration();
    });
    hook.rerender({ service: 'lark' });
    const beginCallsBefore = api.registrationBegin.mock.calls.length;
    await act(async () => {
      releaseCancel({ ok: true });
      await retry;
    });
    expect(api.registrationBegin.mock.calls.length).toBe(beginCallsBefore);
    expect(hook.result.current.phase).toBe('idle');
  });

  it('ignores a result from an earlier round so it cannot interrupt the current one', async () => {
    const { api, emit } = installApi();
    let resolveFirst: (value: Awaited<ReturnType<typeof api.registrationBegin>>) => void = () => {};
    api.registrationBegin.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveFirst = resolve;
        }),
    );
    const hook = renderHook(() => useFeishuBotRegistration());
    let firstAttempt: Promise<void>;
    act(() => {
      firstAttempt = hook.result.current.beginRegistration();
    });
    await act(async () => {
      await hook.result.current.cancelRegistration();
    });
    api.registrationBegin.mockResolvedValueOnce({
      ok: true,
      verificationUrl: 'https://open.feishu.cn/page/cli?user_code=NEW',
      userCode: 'NEW',
      expiresIn: 30,
      runId: 8,
    });
    await act(async () => {
      await hook.result.current.beginRegistration();
    });
    expect(hook.result.current.phase).toBe('qr');
    expect(hook.result.current.userCode).toBe('NEW');
    await act(async () => {
      emit({ status: 'success', runId: 7, verdict: 'connected' });
      resolveFirst({
        ok: true,
        verificationUrl: 'https://open.feishu.cn/page/cli?user_code=OLD',
        userCode: 'OLD',
        expiresIn: 30,
        runId: 7,
      });
      await firstAttempt;
    });
    expect(hook.result.current.phase).toBe('qr');
    expect(hook.result.current.userCode).toBe('NEW');
  });

  it('collapses its own QR when another window replaces the authorization', async () => {
    const { api, emit } = installApi();
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    expect(screen.getByAltText('settings.feishuBot.qr.qrAlt')).toBeTruthy();
    act(() => {
      emit({ status: 'cancelled', runId: 7 });
    });
    expect(screen.queryByAltText('settings.feishuBot.qr.qrAlt')).toBeNull();
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.retry' })).toBeTruthy();
    expect(api.registrationCancel).not.toHaveBeenCalled();
  });

  it('does not cancel a replacement round when its own begin was superseded', async () => {
    const { api } = installApi();
    api.registrationBegin.mockResolvedValueOnce({ ok: false, error: 'CANCELLED' });
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.retry' })).toBeTruthy();
    expect(api.registrationCancel).not.toHaveBeenCalled();
  });

  it('shows authorization failures and offers a new authorization', async () => {
    const { emit } = installApi();
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    act(() => {
      emit({ status: 'error', runId: 7, error: 'Authorization denied' });
    });
    expect(screen.getByRole('alert').textContent).toBe('Authorization denied');
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.retry' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();
  });

  it('explains a credential save failure and offers a new authorization', async () => {
    const { emit } = installApi();
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    act(() => {
      emit({ status: 'error', runId: 7, error: 'CREDENTIAL_SAVE_FAILED' });
    });
    expect(screen.getByRole('alert').textContent).toBe('logic.errors.credentialSaveFailed');
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.retry' })).toBeTruthy();
  });

  it('switches directly from QR to manual credentials, saves trimmed App ID and Secret, and returns to QR', async () => {
    const { api } = installApi();
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();
    expect(screen.queryByRole('textbox')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToManual' }));
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeNull();
    expect(
      (screen.getByRole('button', { name: 'settings.feishuBot.bind' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToQr' }));
    expect(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToManual' }));
    const bindButton = screen.getByRole('button', {
      name: 'settings.feishuBot.bind',
    }) as HTMLButtonElement;
    fireEvent.click(screen.getByRole('radio', { name: 'settings.feishuBot.services.lark' }));
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appIdLabel'), {
      target: { value: '  cli_0123456789abcdef  ' },
    });
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appSecretLabel'), {
      target: { value: '  sec_manual_secret  ' },
    });
    expect(bindButton.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(bindButton);
    });
    expect(api.save).toHaveBeenCalledWith({
      appId: 'cli_0123456789abcdef',
      appSecret: 'sec_manual_secret',
      service: 'lark',
    });
    expect(api.registrationBegin).not.toHaveBeenCalled();
    expect(screen.getByText('settings.feishuBot.connected.heading')).toBeTruthy();
  });

  it('cancels an active QR registration when switching to manual credentials', async () => {
    const { api } = installApi();
    await act(async () => {
      render(<FeishuBotSection expanded onToggle={() => {}} />);
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.begin' }));
    });
    expect(screen.getByAltText('settings.feishuBot.qr.qrAlt')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToManual' }));
    expect(api.registrationCancel).toHaveBeenCalledWith(7);
    expect(screen.getByLabelText('settings.feishuBot.appIdLabel')).toBeTruthy();
  });

  it('omits the switch-to-QR toggle when FeishuBotSectionView is pinned to form-only entry', () => {
    installApi();
    render(
      <FeishuBotSectionView
        expanded
        onToggle={() => {}}
        credentialEntry="form"
        routeSummary={null}
        defaultSettings={null}
        controller={{
          service: 'feishu',
          setService: vi.fn(),
          appId: '',
          setAppId: vi.fn(),
          appSecret: '',
          setAppSecret: vi.fn(),
          status: 'idle',
          errorMessage: null,
          hasSavedCreds: false,
          hasLoadedState: true,
          ownerOpenId: null,
          validationError: null,
          isSaving: false,
          isClearing: false,
          isReconnecting: false,
          save: vi.fn(async () => true),
          reconnect: vi.fn(async () => true),
          clear: vi.fn(async () => undefined),
        }}
      />,
    );
    expect(screen.getByLabelText('settings.feishuBot.appIdLabel')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'settings.feishuBot.qr.switchToQr' })).toBeNull();
  });

  it('updates parent useFeishuListStatus after manual binding in FeishuBotSettings when returning to the list without remounting', async () => {
    const { api } = installApi();
    api.save.mockResolvedValue({ verdict: 'connected' });

    function ParentHarness() {
      const listStatus = useFeishuListStatus();
      const [page, setPage] = useState<string | null>(null);
      const nav = useMemo(
        () => ({
          page,
          open: (next: string) => setPage(next),
          back: () => setPage(null),
          openProjects: () => {},
          companionConnections: [],
        }),
        [page],
      );
      return (
        <div>
          <div data-testid="parent-list-configured">{String(listStatus.configured)}</div>
          <div data-testid="parent-list-label">{listStatus.labelKey}</div>
          <div data-testid="current-page">{page ?? 'list'}</div>
          {page === null ? (
            <button type="button" onClick={() => setPage('setup')}>
              open-setup
            </button>
          ) : (
            <ImBotNavProvider value={nav}>
              <button type="button" onClick={() => setPage(null)}>
                back-to-list
              </button>
              <FeishuBotSettings />
            </ImBotNavProvider>
          )}
        </div>
      );
    }

    await act(async () => {
      render(
        <MemoryRouter>
          <ParentHarness />
        </MemoryRouter>,
      );
    });
    expect(screen.getByTestId('parent-list-configured').textContent).toBe('false');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'open-setup' }));
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.qr.switchToManual' }));
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appIdLabel'), {
      target: { value: 'cli_0123456789abcdef' },
    });
    fireEvent.change(screen.getByLabelText('settings.feishuBot.appSecretLabel'), {
      target: { value: 'sec_manual_secret' },
    });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'settings.feishuBot.bind' }));
    });

    expect(screen.getByTestId('current-page').textContent).toBe('personal');
    expect(screen.getByTestId('parent-list-configured').textContent).toBe('true');
    expect(screen.getByTestId('parent-list-label').textContent).toBe('settings.feishuBot.status.connected');

    fireEvent.click(screen.getByRole('button', { name: 'back-to-list' }));
    expect(screen.getByTestId('current-page').textContent).toBe('list');
    expect(screen.getByTestId('parent-list-configured').textContent).toBe('true');
    expect(screen.getByTestId('parent-list-label').textContent).toBe('settings.feishuBot.status.connected');
  });
});
