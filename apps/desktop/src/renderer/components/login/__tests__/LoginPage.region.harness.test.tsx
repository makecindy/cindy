// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { CindyAuthClient, discoverEmailLogin, reduceAuthFlow, type AuthFlowState } from '@cindy/auth-client';
import { createScenarioFetch } from '@cindy/auth-client/fixtures';

const loginHook = vi.hoisted(() => ({
  value: {
    isLoading: false,
    errorCode: null as string | null,
    loginState: null as unknown,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null })),
    clearError: vi.fn(),
    enterLocalMode: vi.fn(async (): Promise<void> => undefined),
  },
}));

const CONSENT_TEXT: Record<string, string> = {
  'login.consentStatement':
    'I have read and agree to the <terms>Terms</terms> and <privacy>Privacy</privacy>',
};

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: { org?: string; email?: string; name?: string }) =>
      params ? [key, ...Object.values(params)].join('#') : (CONSENT_TEXT[key] ?? key),
  }),
}));
vi.mock('../../../../shared/brandRegion', () => ({
  CURRENT_CINDY_REGION: 'global',
  CURRENT_APP_ID: 'com.xd.cindy',
}));
vi.mock('@/hooks/useLogin', () => ({ useLogin: () => loginHook.value }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));

import { LoginPage } from '../LoginPage';

const GLOBAL_TERMS_URL = 'https://cindy.app/terms';
const GLOBAL_PRIVACY_URL = 'https://cindy.app/privacy';

async function globalIdentifierState(scenario = 'providers:global-social'): Promise<AuthFlowState> {
  const client = new CindyAuthClient({
    baseUrl: 'https://auth.scenario.invalid',
    region: 'global',
    deviceId: 'region-harness',
    clientType: 'desktop',
    fetch: createScenarioFetch(scenario, { region: 'global' })!,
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
  vi.stubEnv('VITE_CINDY_AUTH_REGION', 'global');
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
  vi.unstubAllEnvs();
  vi.clearAllMocks();
});

describe('Global 构建变体:登录改版四件事同样生效', () => {
  it('确实处于 Global 变体(不挂区域徽标 + 邮箱 identifier + 协议链接走 cindy.app)', async () => {
    mount(await globalIdentifierState());
    expect(screen.queryByTestId('login-region-pill')).toBeNull();
    expect((screen.getByTestId('login-input') as HTMLInputElement).placeholder).toBe(
      'login.emailPlaceholder',
    );
    fireEvent.click(screen.getByTestId('login-consent-terms-link'));
    expect(openExternal).toHaveBeenCalledWith(GLOBAL_TERMS_URL);
    fireEvent.click(screen.getByTestId('login-consent-privacy-link'));
    expect(openExternal).toHaveBeenCalledWith(GLOBAL_PRIVACY_URL);
  });

  it('面板 680×500,「跳过登录」文字按钮在面板内 680×60 槽 @y430(24px 下划线 #6F6F6F)', async () => {
    mount(await globalIdentifierState());
    const panel = screen.getByTestId('login-panel-identifier');
    expect(panel.style.width).toBe('680px');
    expect(panel.style.height).toBe('500px');
    const slot = screen.getByTestId('login-skip-entry-slot');
    const skip = screen.getByTestId('login-skip-entry');
    expect(panel.contains(slot)).toBe(true);
    expect(slot.style.left).toBe('0px');
    expect(slot.style.top).toBe('430px');
    expect(slot.style.width).toBe('680px');
    expect(slot.style.height).toBe('60px');
    expect(skip.style.fontSize).toBe('24px');
    expect(skip.className).toContain('underline');
    expect(skip.getAttribute('style') ?? '').toContain('--login-secondary-text');
    expect(slot.style.pointerEvents).toBe('none');
    expect(skip.style.paddingLeft).toBe('30px');
    expect(skip.style.paddingRight).toBe('30px');
  });

  it('圆钮行 = Apple + Google + SSO 三颗(游客圆钮已删,count 随 providers 动态)', async () => {
    mount(await globalIdentifierState());
    const row = screen.getByTestId('login-social-row');
    expect(screen.queryByTestId('login-social-guest')).toBeNull();
    expect(row.children.length).toBe(3);
    expect(row.firstElementChild).toBe(screen.getByTestId('login-social-apple'));
    expect(row.children[1]).toBe(screen.getByTestId('login-social-google'));
    expect(row.lastElementChild).toBe(screen.getByTestId('login-social-sso'));
    expect(screen.getByTestId('login-consent-row').style.top).toBe('642px');
  });

  it('未勾选点「跳过登录」→ 先弹协议弹窗;同意后进本地模式并写同意记录', async () => {
    mount(await globalIdentifierState());
    expect(screen.getByTestId('login-consent-radio').getAttribute('aria-checked')).toBe('false');
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-skip-entry'));
    });
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(enterLocalMode).not.toHaveBeenCalled();
    expect(acceptPrivacyConsent).not.toHaveBeenCalled();
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-consent-agree'));
    });
    expect(enterLocalMode).toHaveBeenCalledTimes(1);
    expect(acceptPrivacyConsent).toHaveBeenCalled();
  });

  it('其它个人登录链路的协议门未被误摘:未勾选点 Apple 圆钮仍先弹协议弹窗', async () => {
    mount(await globalIdentifierState());
    fireEvent.click(screen.getByTestId('login-social-apple'));
    expect(screen.getByTestId('login-consent-dialog')).toBeTruthy();
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
  });
});


describe('email enterprise region confirmation', () => {
  it('shows the existing region confirmation, then offers SSO and the original mailbox', async () => {
    const result = await discoverEmailLogin('User@example.com', {
      buildRegion: 'global',
      discoverOrganization: async () => ({
        region: 'cn', orgName: 'Example Enterprise',
        connections: [{ connectionId: 'cn-sso', protocol: 'oidc', connectionName: 'Work SSO' }],
      }),
      discoverPersonal: vi.fn(),
    });
    const identifier = await globalIdentifierState();
    if (identifier.step !== 'identifier') throw new Error('Expected identifier');
    const confirmation = reduceAuthFlow(identifier, {
      type: 'realm-switch-required', targetRegion: result.region,
      email: result.email, methods: result.methods, providers: identifier.providers,
    });
    const view = mount(confirmation);
    expect(screen.getByText('login.realmConsent.bodyCn')).toBeTruthy();
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('login-consent-disagree'));
    expect(loginHook.value.dispatch).toHaveBeenLastCalledWith({ type: 'cancel-sso-realm' });
    fireEvent.click(screen.getByTestId('login-consent-agree'));
    expect(loginHook.value.dispatch).toHaveBeenLastCalledWith({ type: 'confirm-sso-realm' });

    loginHook.value.loginState = reduceAuthFlow(confirmation, {
      type: 'discovery-loaded', email: result.email, methods: result.methods,
    });
    view.rerender(<LoginPage />);
    expect(screen.queryByTestId('login-consent-dialog')).toBeNull();
    const rows = screen.getAllByTestId(/^login-method-/);
    expect(rows).toHaveLength(2);
    expect(screen.getByText('login.orgDetected#user@example.com#Example Enterprise')).toBeTruthy();
    expect(screen.getByTestId('login-method-sso-cn-sso').textContent).toContain('Work SSO');
    expect(screen.getByTestId('login-method-personal')).toBeTruthy();
    fireEvent.click(screen.getByTestId('login-method-sso-cn-sso'));
    expect(loginHook.value.dispatch).toHaveBeenLastCalledWith({
      type: 'start-browser', kind: 'sso', providerOrConnectionId: 'cn-sso', label: 'Work SSO',
    });
  });
});


describe('fresh personal login enterprise suggestion', () => {
  it.each(['cn', 'global'] as const)('offers enterprise SSO or the successful personal login for %s', async (targetRegion) => {
    const identifier = await globalIdentifierState();
    if (identifier.step !== 'identifier') throw new Error('Expected identifier');
    mount(reduceAuthFlow(identifier, {
      type: 'realm-switch-required', targetRegion, personalLoginAvailable: true,
      providers: identifier.providers,
      methods: [{ type: 'sso', connectionId: 'enterprise-sso', protocol: 'oidc', orgName: 'Enterprise', connectionName: 'Work SSO', ssoRequired: false }],
    }));
    expect(screen.getByText('login.realmConsent.personalTitle')).toBeTruthy();
    expect(screen.getByText(targetRegion === 'cn'
      ? 'login.realmConsent.personalBodyCn' : 'login.realmConsent.personalBodyGlobal')).toBeTruthy();
    expect(screen.getByTestId('login-consent-agree').textContent).toContain('login.realmConsent.enterpriseLogin');
    expect(screen.getByTestId('login-consent-disagree').textContent).toContain('login.realmConsent.continuePersonal');
    expect(loginHook.value.dispatch).not.toHaveBeenCalled();
    fireEvent.click(screen.getByTestId('login-consent-disagree'));
    expect(loginHook.value.dispatch).toHaveBeenLastCalledWith({ type: 'cancel-sso-realm' });
    fireEvent.click(screen.getByTestId('login-consent-agree'));
    expect(loginHook.value.dispatch).toHaveBeenLastCalledWith({ type: 'confirm-sso-realm' });
  });

  it('submits the full email address from the email field', async () => {
    mount(await globalIdentifierState());
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: 'xxxx@xd.com' } });
    await act(async () => { fireEvent.click(screen.getByTestId('login-consent-radio')); });
    await act(async () => { fireEvent.click(screen.getByTestId('login-continue-button')); });
    expect(loginHook.value.dispatchWithResult).toHaveBeenCalledWith({ type: 'discover', email: 'xxxx@xd.com' });
  });
});
