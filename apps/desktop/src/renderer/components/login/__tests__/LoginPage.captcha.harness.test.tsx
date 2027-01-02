// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CindyAuthClient,
  reduceAuthFlow,
  type AuthFlowState,
  type CaptchaRequiredAction,
  type VerificationKind,
} from '@cindy/auth-client';
import { createScenarioFetch } from '@cindy/auth-client/fixtures';

const loginHook = vi.hoisted(() => ({
  value: {
    isLoading: false,
    errorCode: null as string | null,
    loginState: null as unknown,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null as string | null })),
    clearError: vi.fn(),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
    i18n: { language: 'zh-CN' },
  }),
}));
vi.mock('@/hooks/useLogin', () => ({ useLogin: () => loginHook.value }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('../useResendCountdown', () => ({
  useResendCountdown: () => ({ remaining: 0, arm: vi.fn() }),
}));

import { LoginPage } from '../LoginPage';
import { LoginCaptchaOverlay, parseLoginCaptchaResult } from '../LoginCaptchaOverlay';
import { getLoginEmailCaptchaGate } from '@/lib/loginCaptchaGate';

const CHALLENGE_BASE = 'https://auth.scenario.invalid/captcha/turnstile';

function scenarioClient(scenario: string) {
  return new CindyAuthClient({
    baseUrl: 'https://auth.scenario.invalid',
    region: 'global',
    deviceId: 'captcha-harness',
    clientType: 'desktop',
    fetch: createScenarioFetch(scenario, { region: 'global' })!,
  });
}

async function statesFor(
  scenario: string,
  kind: VerificationKind = 'email',
  requiredFor?: CaptchaRequiredAction[],
): Promise<{
  identifier: AuthFlowState;
  verification: AuthFlowState;
}> {
  const parsedProviders = await scenarioClient(scenario).getProviders();
  const providers =
    parsedProviders.captcha && requiredFor
      ? {
          ...parsedProviders,
          captcha: { ...parsedProviders.captcha, requiredFor },
        }
      : parsedProviders;
  const identifierValue = kind === 'email' ? 'user@example.com' : '+8613800138000';
  const identifier = reduceAuthFlow(null, { type: 'providers-loaded', providers });
  const verification = reduceAuthFlow(identifier, {
    type: 'code-requested',
    kind,
    identifier: identifierValue,
  });
  return { identifier, verification };
}

function mount(state: AuthFlowState) {
  loginHook.value = {
    isLoading: false,
    errorCode: null,
    loginState: state,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null as string | null })),
    clearError: vi.fn(),
  };
  return render(<LoginPage />);
}

function setState(rerender: (ui: React.ReactElement) => void, state: AuthFlowState) {
  loginHook.value = { ...loginHook.value, loginState: state };
  rerender(<LoginPage />);
}

async function emitCaptchaResult(fragment: string) {
  const webview = await waitFor(() => {
    const candidate = document.querySelector('webview');
    expect(candidate, 'captcha webview 应已挂载').not.toBeNull();
    return candidate!;
  });
  const event = new Event('did-navigate-in-page');
  Object.defineProperty(event, 'url', { value: `${CHALLENGE_BASE}#${fragment}` });
  webview.dispatchEvent(event);
}

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      acceptPrivacyConsent: async () => ({ allowed: true }),
      authGetCaptchaChallengeUrl: async () => CHALLENGE_BASE,
    },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('LoginPage captcha 前置闸(providers 主动触发)', () => {
  it('重发前先出题,token 回传后 dispatch body 携带 captchaToken', async () => {
    const { identifier, verification } = await statesFor('providers:email-captcha');
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');
    expect(loginHook.value.dispatchWithResult).not.toHaveBeenCalled();

    await emitCaptchaResult('cindy-captcha=ok.scenario-captcha-token');
    await waitFor(() =>
      expect(loginHook.value.dispatchWithResult).toHaveBeenCalledWith({
        type: 'request-code',
        kind: 'email',
        identifier: 'user@example.com',
        captchaToken: 'scenario-captcha-token',
      }),
    );
    await waitFor(() =>
      expect(screen.queryByTestId('login-captcha-overlay')).toBeNull(),
    );
  });

  it('服务端未来仅下发 phone_request_code 即可启用短信发码闸', async () => {
    const { identifier, verification } = await statesFor('providers:email-captcha', 'phone', [
      'phone_request_code',
    ]);
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');
    expect(loginHook.value.dispatchWithResult).not.toHaveBeenCalled();
    await waitFor(() => {
      const src = document.querySelector('webview')?.getAttribute('src');
      expect(src).toBeTruthy();
      expect(new URL(src!).searchParams.get('action')).toBe('phone_request_code');
    });

    await emitCaptchaResult('cindy-captcha=ok.phone-captcha-token');
    await waitFor(() =>
      expect(loginHook.value.dispatchWithResult).toHaveBeenCalledWith({
        type: 'request-code',
        kind: 'phone',
        identifier: '+8613800138000',
        captchaToken: 'phone-captcha-token',
      }),
    );
  });

  it('挑战打开时聚焦主要 WebView 交互，而不是默认聚焦取消', async () => {
    const { identifier, verification } = await statesFor('providers:email-captcha');
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');

    await waitFor(() => expect(document.activeElement?.tagName).toBe('WEBVIEW'));
    expect(document.activeElement).not.toBe(screen.getByTestId('login-captcha-cancel'));

    fireEvent.click(screen.getByTestId('login-captcha-cancel'));
  });

  it('取消与失败后的重试操作都有键盘可见焦点样式', async () => {
    const { identifier, verification } = await statesFor('providers:email-captcha');
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');
    const cancel = screen.getByTestId('login-captcha-cancel');
    expect(cancel.classList.contains('focus-visible:ring-2')).toBe(true);
    expect(cancel.classList.contains('focus-visible:ring-[var(--focus-ring-soft)]')).toBe(true);

    await emitCaptchaResult('cindy-captcha=err.expired');
    const retry = await screen.findByTestId('login-captcha-retry');
    expect(retry.classList.contains('focus-visible:ring-2')).toBe(true);
    expect(retry.classList.contains('focus-visible:ring-[var(--focus-ring-soft)]')).toBe(true);
  });

  it('guest 内 Esc 的固定取消 hash 会关闭挑战且不派发发码', async () => {
    const { identifier, verification } = await statesFor('providers:email-captcha');
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');
    await emitCaptchaResult('cindy-captcha=err.cancelled');

    await waitFor(() =>
      expect(screen.queryByTestId('login-captcha-overlay')).toBeNull(),
    );
    expect(loginHook.value.dispatchWithResult).not.toHaveBeenCalled();
  });

  it('取消挑战 = 不派发、overlay 关闭、无错误注入', async () => {
    const { identifier, verification } = await statesFor('providers:email-captcha');
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');
    fireEvent.click(screen.getByTestId('login-captcha-cancel'));

    await waitFor(() =>
      expect(screen.queryByTestId('login-captcha-overlay')).toBeNull(),
    );
    expect(loginHook.value.dispatchWithResult).not.toHaveBeenCalled();
  });

  it('providers 无 captcha 时不出题,直接派发(cn/未启用回归)', async () => {
    const { identifier, verification } = await statesFor('providers:email-only');
    const { rerender } = mount(identifier);
    setState(rerender, verification);

    fireEvent.click(screen.getByText('login.resendCode'));
    await waitFor(() =>
      expect(loginHook.value.dispatchWithResult).toHaveBeenCalledWith({
        type: 'request-code',
        kind: 'email',
        identifier: 'user@example.com',
        captchaToken: undefined,
      }),
    );
    expect(screen.queryByTestId('login-captcha-overlay')).toBeNull();
  });

  it('AuthContext 自动发码链的闸(loginCaptchaGate):挂载即注册,需要时出题拿 token', async () => {
    const { identifier } = await statesFor('providers:email-captcha');
    mount(identifier);
    const gate = getLoginEmailCaptchaGate();
    expect(gate, 'LoginPage 挂载后闸必须已注册').not.toBeNull();

    const pending = gate!();
    await screen.findByTestId('login-captcha-overlay');
    await emitCaptchaResult('cindy-captcha=ok.gate-token');
    await expect(pending).resolves.toBe('gate-token');
  });

  it('快速重复触发只保留一个挑战,后续调用取消且不会覆盖首个 resolver', async () => {
    const { identifier } = await statesFor('providers:email-captcha');
    mount(identifier);
    const gate = getLoginEmailCaptchaGate();
    expect(gate).not.toBeNull();

    const first = gate!();
    const duplicate = gate!();
    await expect(duplicate).resolves.toBeNull();
    await screen.findByTestId('login-captcha-overlay');
    await waitFor(() => expect(document.querySelectorAll('webview')).toHaveLength(1));

    await emitCaptchaResult('cindy-captcha=ok.single-flight-token');
    await expect(first).resolves.toBe('single-flight-token');
  });

  it('AuthContext 自动发码链的闸:providers 无 captcha 时直接放行(undefined)', async () => {
    const { identifier } = await statesFor('providers:email-only');
    mount(identifier);
    const gate = getLoginEmailCaptchaGate();
    expect(gate).not.toBeNull();
    await expect(gate!()).resolves.toBeUndefined();
    expect(screen.queryByTestId('login-captcha-overlay')).toBeNull();
  });

  it('identifier 提交的 discover 兜底:自动链吃到 CAPTCHA_REQUIRED 后出题重发发码', async () => {
    const { identifier } = await statesFor('providers:email-only');
    mount(identifier);
    loginHook.value.dispatchWithResult
      .mockResolvedValueOnce({ success: false, code: 'CAPTCHA_REQUIRED' })
      .mockResolvedValueOnce({ success: true, code: null });

    fireEvent.click(screen.getByTestId('login-consent-radio'));
    fireEvent.change(screen.getByTestId('login-input'), {
      target: { value: 'user@example.com' },
    });
    fireEvent.click(screen.getByTestId('login-continue-button'));

    await screen.findByTestId('login-captcha-overlay');
    expect(loginHook.value.dispatchWithResult).toHaveBeenCalledTimes(1);
    expect(loginHook.value.dispatchWithResult).toHaveBeenNthCalledWith(1, {
      type: 'discover',
      email: 'user@example.com',
    });

    await emitCaptchaResult('cindy-captcha=ok.discover-fallback-token');
    await waitFor(() => expect(loginHook.value.dispatchWithResult).toHaveBeenCalledTimes(2));
    expect(loginHook.value.dispatchWithResult).toHaveBeenNthCalledWith(2, {
      type: 'request-code',
      kind: 'email',
      identifier: 'user@example.com',
      captchaToken: 'discover-fallback-token',
    });
  });

  it('CAPTCHA_REQUIRED 错误驱动兜底:自动出题一次后原参重试', async () => {
    const { identifier, verification } = await statesFor('providers:email-only');
    const { rerender } = mount(identifier);
    setState(rerender, verification);
    loginHook.value.dispatchWithResult
      .mockResolvedValueOnce({ success: false, code: 'CAPTCHA_REQUIRED' })
      .mockResolvedValueOnce({ success: true, code: null });

    fireEvent.click(screen.getByText('login.resendCode'));
    await screen.findByTestId('login-captcha-overlay');
    await emitCaptchaResult('cindy-captcha=ok.fallback-token');

    await waitFor(() => expect(loginHook.value.dispatchWithResult).toHaveBeenCalledTimes(2));
    expect(loginHook.value.dispatchWithResult).toHaveBeenNthCalledWith(2, {
      type: 'request-code',
      kind: 'email',
      identifier: 'user@example.com',
      captchaToken: 'fallback-token',
    });
  });
});

describe('LoginCaptchaOverlay 失败时的本地日志', () => {
  const logToMain = vi.fn();

  const openChallenge = () => {
    Object.assign(window.electronAPI!, { logToMain });
    render(<LoginCaptchaOverlay challengeBaseUrl={CHALLENGE_BASE} onResult={vi.fn()} />);
    return document.querySelector('webview')!;
  };
  const failLoad = (webview: Element, detail: { errorCode: number; isMainFrame: boolean }) => {
    act(() => {
      webview.dispatchEvent(Object.assign(new Event('did-fail-load'), {
        ...detail, errorDescription: 'ERR_NAME_NOT_RESOLVED', validatedURL: `${CHALLENGE_BASE}?theme=light`,
      }));
    });
  };
  const navigateInPage = (webview: Element, fragment: string) => {
    webview.dispatchEvent(Object.assign(new Event('did-navigate-in-page'), {
      url: `${CHALLENGE_BASE}#${fragment}`,
    }));
  };

  afterEach(() => vi.useRealTimers());

  it('主页面加载失败只记一行固定原因', () => {
    failLoad(openChallenge(), { errorCode: -105, isMainFrame: true });
    expect(screen.getByTestId('login-captcha-retry')).toBeTruthy();
    expect(logToMain.mock.calls).toEqual([
      ['warn', 'LoginCaptchaOverlay', 'captcha challenge failed {"reason":"load-failed"}'],
    ]);
  });

  it('主动中止和子框架加载失败不算失败，也不记日志', () => {
    const webview = openChallenge();
    failLoad(webview, { errorCode: -3, isMainFrame: true });
    failLoad(webview, { errorCode: -105, isMainFrame: false });
    expect(screen.queryByTestId('login-captcha-retry')).toBeNull();
    expect(logToMain).not.toHaveBeenCalled();
  });

  it('等满 120 秒只记一行固定原因，提前关闭则不记', () => {
    vi.useFakeTimers();
    openChallenge();
    act(() => { vi.advanceTimersByTime(119_999); });
    expect(logToMain).not.toHaveBeenCalled();
    cleanup();
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(logToMain).not.toHaveBeenCalled();

    openChallenge();
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(screen.getByTestId('login-captcha-retry')).toBeTruthy();
    expect(logToMain.mock.calls).toEqual([
      ['warn', 'LoginCaptchaOverlay', 'captcha challenge failed {"reason":"timeout"}'],
    ]);
  });

  it('验证已通过或已取消时，后续超时和加载失败不再记日志', () => {
    vi.useFakeTimers();
    const webview = openChallenge();
    act(() => {
      navigateInPage(webview, 'cindy-captcha=ok.solved-token');
      vi.advanceTimersByTime(120_000);
      webview.dispatchEvent(Object.assign(new Event('did-fail-load'), {
        errorCode: -105,
        isMainFrame: true,
        errorDescription: 'ERR_NAME_NOT_RESOLVED',
        validatedURL: `${CHALLENGE_BASE}?theme=light`,
      }));
    });
    expect(screen.queryByTestId('login-captcha-retry')).toBeNull();
    expect(logToMain).not.toHaveBeenCalled();

    cleanup();
    openChallenge();
    fireEvent.click(screen.getByTestId('login-captcha-cancel'));
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(screen.queryByTestId('login-captcha-retry')).toBeNull();
    expect(logToMain).not.toHaveBeenCalled();
  });

  it('单次尝试多个失败事件只记一行，重试后新尝试仍能独立记录', () => {
    vi.useFakeTimers();
    const webview = openChallenge();
    act(() => {
      webview.dispatchEvent(Object.assign(new Event('did-fail-load'), {
        errorCode: -105,
        isMainFrame: true,
        errorDescription: 'ERR_NAME_NOT_RESOLVED',
        validatedURL: `${CHALLENGE_BASE}?theme=light`,
      }));
      webview.dispatchEvent(Object.assign(new Event('did-fail-load'), {
        errorCode: -105,
        isMainFrame: true,
        errorDescription: 'ERR_NAME_NOT_RESOLVED',
        validatedURL: `${CHALLENGE_BASE}?theme=light`,
      }));
      vi.advanceTimersByTime(120_000);
    });
    expect(logToMain.mock.calls).toEqual([
      ['warn', 'LoginCaptchaOverlay', 'captcha challenge failed {"reason":"load-failed"}'],
    ]);

    logToMain.mockClear();
    fireEvent.click(screen.getByTestId('login-captcha-retry'));
    act(() => { vi.advanceTimersByTime(120_000); });
    expect(logToMain.mock.calls).toEqual([
      ['warn', 'LoginCaptchaOverlay', 'captcha challenge failed {"reason":"timeout"}'],
    ]);

    cleanup();
    logToMain.mockClear();
    const nextWebview = openChallenge();
    act(() => {
      navigateInPage(nextWebview, 'cindy-captcha=err.expired');
      nextWebview.dispatchEvent(Object.assign(new Event('did-fail-load'), {
        errorCode: -105,
        isMainFrame: true,
        errorDescription: 'ERR_NAME_NOT_RESOLVED',
        validatedURL: `${CHALLENGE_BASE}?theme=light`,
      }));
      vi.advanceTimersByTime(120_000);
    });
    expect(logToMain.mock.calls).toEqual([
      ['warn', 'LoginCaptchaOverlay', 'captcha challenge reported failure {"code":"expired"}'],
    ]);
  });
});

describe('parseLoginCaptchaResult(挑战页 hash 回传契约)', () => {
  it('解析 ok/err,拒绝越界与非本契约 URL', () => {
    expect(
      parseLoginCaptchaResult(
        `${CHALLENGE_BASE}#cindy-captcha=ok.abc%2B123`,
        CHALLENGE_BASE,
      ),
    ).toEqual({ status: 'ok', token: 'abc+123' });
    expect(
      parseLoginCaptchaResult(
        `${CHALLENGE_BASE}#cindy-captcha=err.expired`,
        CHALLENGE_BASE,
      ),
    ).toEqual({
      status: 'err',
      code: 'expired',
    });
    expect(
      parseLoginCaptchaResult(
        `${CHALLENGE_BASE}#cindy-captcha=ok.${'a'.repeat(2049)}`,
        CHALLENGE_BASE,
      ),
    ).toBeNull();
    expect(
      parseLoginCaptchaResult(`${CHALLENGE_BASE}#cindy-captcha=ok.`, CHALLENGE_BASE),
    ).toBeNull();
    expect(
      parseLoginCaptchaResult(`${CHALLENGE_BASE}#cindy-captcha=ok.%E0%A4%A`, CHALLENGE_BASE),
    ).toBeNull();
    expect(parseLoginCaptchaResult(`${CHALLENGE_BASE}#other`, CHALLENGE_BASE)).toBeNull();
    expect(parseLoginCaptchaResult('not-a-url', CHALLENGE_BASE)).toBeNull();
    expect(
      parseLoginCaptchaResult(
        'https://evil.example.com/captcha/turnstile#cindy-captcha=ok.forged',
        CHALLENGE_BASE,
      ),
    ).toBeNull();
    expect(
      parseLoginCaptchaResult(
        'https://auth.scenario.invalid/redirected#cindy-captcha=ok.forged',
        CHALLENGE_BASE,
      ),
    ).toBeNull();
    expect(
      parseLoginCaptchaResult(`${CHALLENGE_BASE}#cindy-captcha=err.<script>`, CHALLENGE_BASE),
    ).toEqual({ status: 'err', code: 'unknown' });
  });
});
