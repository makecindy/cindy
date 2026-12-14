// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CindyAuthClient, reduceAuthFlow, type AuthFlowState } from '@cindy/auth-client';
import { createScenarioFetch } from '@cindy/auth-client/fixtures';

const loginHook = vi.hoisted(() => ({
  value: {
    isLoading: false,
    errorCode: null as string | null,
    loginState: null as unknown,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null })),
    clearError: vi.fn(),
    enterLocalMode: vi.fn(async (): Promise<void> => undefined) as (() => Promise<void>) | null,
  },
}));

const CONSENT_TEXT: Record<string, string> = {
  'login.consentStatement': '我已阅读并同意 <terms>服务条款</terms> 和 <privacy>隐私协议</privacy>',
  'login.consentDialog.body':
    '已阅读并同意 Cindy 的以下协议：<terms>服务条款</terms>、<privacy>隐私协议</privacy>',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => CONSENT_TEXT[key] ?? key }),
}));
vi.mock('../../../../shared/brandRegion', () => ({
  CURRENT_CINDY_REGION: 'cn',
  CURRENT_APP_ID: 'com.xd.cindycn',
}));
vi.mock('@/hooks/useLogin', () => ({ useLogin: () => loginHook.value }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));

import { LoginPage } from '../LoginPage';
import { parseLegalSegments } from '../LoginControls';
import { LEGAL_LINKS } from '../../../../shared/legalLinks';

const CN_TERMS_URL = 'https://cindy.cn/terms';
const CN_PRIVACY_URL = 'https://cindy.cn/privacy';

async function identifierState(scenario: string): Promise<AuthFlowState> {
  const client = new CindyAuthClient({
    baseUrl: 'https://auth.scenario.invalid',
    region: 'cn',
    deviceId: 'consent-harness',
    clientType: 'desktop',
    fetch: createScenarioFetch(scenario, { region: 'cn' })!,
  });
  const providers = await client.getProviders();
  return reduceAuthFlow(null, { type: 'providers-loaded', providers });
}

const openExternal = vi.fn(async () => ({ success: true }));
const enterLocalMode = vi.fn(async (): Promise<void> => undefined);
const acceptPrivacyConsent = vi.fn(async () => ({
  privacyConsentAccepted: true,
  analyticsEnabled: true,
  allowed: true,
}));

function mount(state: AuthFlowState | null, extra?: Partial<typeof loginHook.value>) {
  loginHook.value = {
    isLoading: false,
    errorCode: null,
    loginState: state,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null })),
    clearError: vi.fn(),
    enterLocalMode,
    ...extra,
  };
  return render(<LoginPage />);
}

beforeEach(() => {
  openExternal.mockClear();
  enterLocalMode.mockClear();
  acceptPrivacyConsent.mockClear();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin', openExternal, acceptPrivacyConsent },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('parseLegalSegments', () => {
  it('zh 语序:前缀文本 + 两个链接段 + 连接词', () => {
    expect(
      parseLegalSegments('我已阅读并同意 <terms>服务条款</terms> 和 <privacy>隐私协议</privacy>'),
    ).toEqual([
      { kind: 'text', text: '我已阅读并同意 ' },
      { kind: 'terms', text: '服务条款' },
      { kind: 'text', text: ' 和 ' },
      { kind: 'privacy', text: '隐私协议' },
    ]);
  });

  it('ja 语序:链接前置 + 尾缀文本(单 key 保住各语言词序)', () => {
    expect(
      parseLegalSegments(
        '<terms>利用規約</terms>と<privacy>プライバシーポリシー</privacy>を読み、同意します',
      ),
    ).toEqual([
      { kind: 'terms', text: '利用規約' },
      { kind: 'text', text: 'と' },
      { kind: 'privacy', text: 'プライバシーポリシー' },
      { kind: 'text', text: 'を読み、同意します' },
    ]);
  });

  it('无标记文本原样单段透传(t mock 回落 key 时不崩)', () => {
    expect(parseLegalSegments('login.consentStatement')).toEqual([
      { kind: 'text', text: 'login.consentStatement' },
    ]);
  });
});

describe('协议同意行', () => {
  it('radio 点击切换勾选态(aria-checked),再点取消', async () => {
    mount(await identifierState('providers:cn-social'));
    const radio = screen.getByTestId('login-consent-radio');
    expect(radio.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(radio);
    expect(radio.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(radio);
    expect(radio.getAttribute('aria-checked')).toBe('false');
  });

  it('点整行(声明文字所在容器)同样切换勾选态,且只切一次', async () => {
    mount(await identifierState('providers:cn-social'));
    const row = screen.getByTestId('login-consent-row');
    const radio = screen.getByTestId('login-consent-radio');
    expect(radio.getAttribute('aria-checked')).toBe('false');
    fireEvent.click(row);
    expect(radio.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(row);
    expect(radio.getAttribute('aria-checked')).toBe('false');
  });

  it('点 radio 不会因冒泡到行容器而二次 toggle(净效果必须是切换)', async () => {
    mount(await identifierState('providers:cn-social'));
    const radio = screen.getByTestId('login-consent-radio');
    expect(screen.getByTestId('login-consent-row').contains(radio)).toBe(true);
    fireEvent.click(radio);
    expect(radio.getAttribute('aria-checked')).toBe('true');
  });

  it('行内「服务条款」「隐私协议」链接 → openExternal 打开国内区 URL,且不切换 radio', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-consent-terms-link'));
    expect(openExternal).toHaveBeenCalledWith(CN_TERMS_URL);
    fireEvent.click(screen.getByTestId('login-consent-privacy-link'));
    expect(openExternal).toHaveBeenCalledWith(CN_PRIVACY_URL);
    expect(screen.getByTestId('login-consent-radio').getAttribute('aria-checked')).toBe('false');
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(LEGAL_LINKS.termsOfService).toBe(CN_TERMS_URL);
    expect(LEGAL_LINKS.privacyPolicy).toBe(CN_PRIVACY_URL);
  });
});

describe('consent guard(未勾选拦截个人登录链路)', () => {
  it('未勾选点 Apple → 弹同意弹窗且不派发;点同意 → 自动勾选 + 续接 start-browser(apple)', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-social-apple'));
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(screen.getByTestId('login-consent-agree'));
    fireEvent.click(screen.getByTestId('login-consent-agree'));
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(screen.getByTestId('login-consent-radio').getAttribute('aria-checked')).toBe('true');
    expect(loginHook.value.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({
        type: 'start-browser',
        kind: 'social',
        providerOrConnectionId: 'apple',
      }),
    );
  });

  it('未勾选点 Apple → 点不同意 → 关弹窗、不派发、radio 保持未勾选;pending 不残留', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-social-apple'));
    fireEvent.click(screen.getByTestId('login-consent-disagree'));
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
    expect(screen.getByTestId('login-consent-radio').getAttribute('aria-checked')).toBe('false');
    fireEvent.click(screen.getByTestId('login-consent-radio'));
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
  });

  it('已勾选后点 Apple → 直接派发,无弹窗', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-consent-radio'));
    fireEvent.click(screen.getByTestId('login-social-apple'));
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(loginHook.value.dispatch).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'start-browser', providerOrConnectionId: 'apple' }),
    );
  });

  it('国内手机号提交未勾选 → 弹窗;同意 → 续接 request-code', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: '13800138000' } });
    fireEvent.click(screen.getByTestId('login-continue-button'));
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(loginHook.value.dispatchWithResult).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expect(loginHook.value.dispatchWithResult).toHaveBeenCalledWith({
      type: 'request-code',
      kind: 'phone',
      identifier: '13800138000',
      captchaToken: undefined,
    });
  });

  it('hides local entry across login states when local mode is unavailable', async () => {
    for (const state of [
      null,
      { step: 'entry' },
      await identifierState('providers:cn-social'),
      { step: 'error', code: 'AUTH_REQUEST_FAILED', recoverTo: 'identifier' },
    ] as const) {
      const view = mount(state as AuthFlowState | null, { enterLocalMode: null });
      expect(screen.queryByTestId('login-skip-entry')).toBeNull();
      expect(screen.queryByTestId('login-local-mode')).toBeNull();
      expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
      view.unmount();
    }
    expect(enterLocalMode).not.toHaveBeenCalled();
  });

  it('「跳过登录」未勾选 → 弹窗且不进本地模式;同意 → 续接 enterLocalMode', async () => {
    mount(await identifierState('providers:cn-social'));
    expect(screen.getByTestId('login-consent-radio').getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-skip-entry'));
    });
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(enterLocalMode).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
  });

  it('「跳过登录」不同意 → 停在登录页,不进本地模式', async () => {
    mount(await identifierState('providers:cn-social'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-skip-entry'));
    });
    fireEvent.click(screen.getByTestId('login-consent-disagree'));
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(enterLocalMode).not.toHaveBeenCalled();
    expect(screen.getByTestId('login-consent-radio').getAttribute('aria-checked')).toBe('false');
  });

  it('已勾选后点「跳过登录」→ 直接进本地模式并写入「已同意隐私政策」记录', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-consent-radio'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-skip-entry'));
    });
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
    expect(acceptPrivacyConsent).toHaveBeenCalled();
  });

  const expectConsentPersistedAfterEnterLocal = () => {
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
    expect(acceptPrivacyConsent).toHaveBeenCalledTimes(1);
    expect(enterLocalMode.mock.invocationCallOrder[0]).toBeLessThan(
      acceptPrivacyConsent.mock.invocationCallOrder[0],
    );
  };

  it('已勾选 + 面板内入口:同意记录落在 enter-local 之后(不给 TapDB 开窗口)', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-consent-radio'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-skip-entry'));
    });
    expectConsentPersistedAfterEnterLocal();
  });

  it('弹窗同意 + 面板内入口:同意记录同样落在 enter-local 之后', async () => {
    mount(await identifierState('providers:cn-social'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-skip-entry'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expectConsentPersistedAfterEnterLocal();
  });

  it('会话切换窗口内点社交圆钮 → 不派发、不落同意;切换完成后只落 skip 自己那一次', async () => {
    let releaseEnterLocal: () => void = () => undefined;
    enterLocalMode.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          releaseEnterLocal = () => resolve();
        }),
    );
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-consent-radio'));
    fireEvent.click(screen.getByTestId('login-skip-entry'));
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
    expect(acceptPrivacyConsent).not.toHaveBeenCalled();

    fireEvent.click(screen.getByTestId('login-social-apple'));
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
    expect(acceptPrivacyConsent).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('login-social-sso'));
    expect(screen.queryByTestId('login-panel-sso-org')).toBeNull();

    await act(async () => {
      releaseEnterLocal();
    });
    expect(acceptPrivacyConsent).toHaveBeenCalledTimes(1);
    expect(enterLocalMode.mock.invocationCallOrder[0]).toBeLessThan(
      acceptPrivacyConsent.mock.invocationCallOrder[0],
    );
  });

  it('其它个人链路不受影响:社交圆钮仍在派发前先落同意记录', async () => {
    mount(await identifierState('providers:cn-social'));
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-social-apple'));
    });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expect(acceptPrivacyConsent).toHaveBeenCalledTimes(1);
    expect(enterLocalMode).not.toHaveBeenCalled();
  });

  const errorState = {
    step: 'error',
    code: 'NETWORK_ERROR',
    recoverTo: 'identifier',
  } as unknown as AuthFlowState;

  it.each([false, true])('error 步逃生入口过协议门后进入本地模式（请求等待=%s）', async (isLoading) => {
    mount(errorState, { errorCode: 'NETWORK_ERROR', isLoading });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-local-mode'));
    });
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(enterLocalMode).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
    expect(acceptPrivacyConsent).toHaveBeenCalledTimes(1);
    expect(enterLocalMode.mock.invocationCallOrder[0]).toBeLessThan(
      acceptPrivacyConsent.mock.invocationCallOrder[0],
    );
  });

  it('error 步逃生入口不同意 → 关弹窗、留在 error 屏,不进本地模式', async () => {
    mount(errorState, { errorCode: 'NETWORK_ERROR' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-local-mode'));
    });
    fireEvent.click(screen.getByTestId('login-consent-disagree'));
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(enterLocalMode).not.toHaveBeenCalled();
    expect(screen.getByTestId('login-local-mode')).toBeTruthy();
  });

  it('error 步重连登录服务期间逃生入口仍可用;同意后不因 in-flight 被丢弃', async () => {
    mount(errorState, { errorCode: 'NETWORK_ERROR', isLoading: true });
    const escape = screen.getByTestId('login-local-mode') as HTMLButtonElement;
    expect(escape.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(escape);
    });
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
    expect(enterLocalMode.mock.invocationCallOrder[0]).toBeLessThan(
      acceptPrivacyConsent.mock.invocationCallOrder[0],
    );
  });

  it.each([null, errorState])('keeps pending skip consent when providers finish from %j', async (initial) => {
    const view = mount(initial, { isLoading: true });
    fireEvent.click(screen.getByTestId('login-local-mode'));
    loginHook.value.loginState = await identifierState('providers:cn-social');
    loginHook.value.isLoading = false;
    view.rerender(<LoginPage />);
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(acceptPrivacyConsent).not.toHaveBeenCalled();
    await act(async () => { fireEvent.click(screen.getByTestId('login-consent-agree')); });
    expect(enterLocalMode).toHaveBeenCalledOnce();
    expect(acceptPrivacyConsent).toHaveBeenCalledOnce();
    expect(enterLocalMode.mock.invocationCallOrder[0]).toBeLessThan(
      acceptPrivacyConsent.mock.invocationCallOrder[0],
    );
  });

  it('identifier 面板内「跳过登录」在登录请求进行中仍禁用', async () => {
    mount(await identifierState('providers:cn-social'), { isLoading: true });
    const entry = screen.getByTestId('login-skip-entry') as HTMLButtonElement;
    expect(entry.disabled).toBe(true);
    fireEvent.click(entry);
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(enterLocalMode).not.toHaveBeenCalled();
  });

  it.each([
    { step: 'completed' },
    { step: 'browser-redirect', label: 'SSO' },
    { step: 'error', code: 'CREDENTIAL_STORE_UNAVAILABLE', recoverTo: 'identifier' },
  ])('abandons pending skip consent on an unrelated transition to %j', (state) => {
    const view = mount(null, { isLoading: true });
    fireEvent.click(screen.getByTestId('login-local-mode'));
    loginHook.value.loginState = state;
    loginHook.value.isLoading = false;
    view.rerender(<LoginPage />);
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(enterLocalMode).not.toHaveBeenCalled();
    expect(acceptPrivacyConsent).not.toHaveBeenCalled();
  });

  it('旧游客圆钮入口已删除(圆钮行不再渲染 login-social-guest)', async () => {
    mount(await identifierState('providers:cn-social'));
    expect(screen.queryByTestId('login-social-guest')).toBeNull();
  });

  it('企业 SSO 入口豁免:未勾选点 SSO 圆钮 → 直接进组织标识子视图,无弹窗', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-social-sso'));
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(screen.getByTestId('login-panel-sso-org')).toBeTruthy();
    expect(screen.queryByTestId('login-consent-row')).toBeNull();
  });
});

describe('同意弹窗', () => {
  it('弹窗内「服务条款」「隐私协议」链接 → openExternal 区域 URL,弹窗保持打开', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-social-apple'));
    fireEvent.click(screen.getByTestId('login-consent-dialog-terms-link'));
    expect(openExternal).toHaveBeenCalledWith(CN_TERMS_URL);
    fireEvent.click(screen.getByTestId('login-consent-dialog-privacy-link'));
    expect(openExternal).toHaveBeenCalledWith(CN_PRIVACY_URL);
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
  });

  it('Esc = 不同意(关弹窗、不派发)', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-social-apple'));
    fireEvent.keyDown(screen.getByTestId('login-consent-dialog'), { key: 'Escape' });
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
  });

  it('弹窗双钮走 token:同意 = primary 族,不同意 = secondary 族(wave5 双色小按钮)', async () => {
    mount(await identifierState('providers:cn-social'));
    fireEvent.click(screen.getByTestId('login-social-apple'));
    const agree = screen.getByTestId('login-consent-agree');
    const disagree = screen.getByTestId('login-consent-disagree');
    expect(agree.getAttribute('style')).toContain('var(--login-primary-button-bg)');
    expect(disagree.getAttribute('style')).toContain('var(--login-secondary-button-bg)');
    expect(disagree.getAttribute('style')).toContain('var(--login-secondary-button-text)');
  });
});
