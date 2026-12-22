// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  CindyAuthClient,
  reduceAuthFlow,
  type AuthFlowState,
  type VerificationKind,
} from '@cindy/auth-client';
import { createScenarioFetch } from '@cindy/auth-client/fixtures';

const loginHook = vi.hoisted(() => ({
  value: {
    isLoading: false,
    errorCode: null as string | null,
    loginState: null as unknown,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null })),
    clearError: vi.fn(),
  },
}));
const flashScrollbar = vi.hoisted(() => vi.fn());

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (!params) return key;
      const shown = ['n', 'identifier', 'name', 'org', 'email', 'provider', 'target']
        .filter((p) => p in params)
        .map((p) => String(params[p]));
      return shown.length ? `${key}#${shown.join('|')}` : key;
    },
  }),
}));
vi.mock('../../../../shared/brandRegion', () => ({
  CURRENT_CINDY_REGION: 'cn',
  CURRENT_APP_ID: 'com.xd.cindycn',
}));
vi.mock('@/hooks/useLogin', () => ({ useLogin: () => loginHook.value }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));
vi.mock('@/lib/scrollbarAutoHide', () => ({ flashScrollbar }));

import { LoginPage } from '../LoginPage';

function scenarioClient(scenario: string, region: 'cn' | 'global' = 'cn') {
  return new CindyAuthClient({
    baseUrl: 'https://auth.scenario.invalid',
    region,
    deviceId: 'pr2a-harness',
    clientType: 'desktop',
    fetch: createScenarioFetch(scenario, { region })!,
  });
}

async function identifierState(scenario = 'providers:both') {
  const providers = await scenarioClient(scenario).getProviders();
  return reduceAuthFlow(null, { type: 'providers-loaded', providers });
}

async function methodChoiceState(scenario: string, email = 'user@example-corp.com') {
  const methods = await scenarioClient(scenario).discover(email);
  return reduceAuthFlow(null, { type: 'discovery-loaded', email, methods });
}

async function verificationState(
  kind: VerificationKind = 'email',
  identifier = 'user@example-corp.com',
) {
  await scenarioClient('providers:both').requestCode(kind, identifier);
  return reduceAuthFlow(null, { type: 'code-requested', kind, identifier });
}

async function outcomeState(scenario: string) {
  const outcome = await scenarioClient(scenario).verifyCode(
    'email',
    'user@example-corp.com',
    '123456',
  );
  return reduceAuthFlow(null, { type: 'outcome', outcome });
}

function mount(state: AuthFlowState | null, extra?: Partial<typeof loginHook.value>) {
  loginHook.value = {
    isLoading: false,
    errorCode: null,
    loginState: state,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null })),
    clearError: vi.fn(),
    ...extra,
  };
  return render(<LoginPage />);
}

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin', acceptPrivacyConsent: async () => ({ allowed: true }) },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('window-chrome (removed, PR #104 对齐)', () => {
  it('窗框双描边 overlay 已移除:内外描边节点均不渲染;拖拽条独立层保留', async () => {
    mount(await methodChoiceState('sso:single'));
    expect(screen.queryByTestId('login-window-border-outer')).toBeNull();
    expect(screen.queryByTestId('login-window-border-inner')).toBeNull();
    const dragBar = screen.getByTestId('login-drag-bar');
    expect(dragBar.style.height).toBe('46px');
    expect(dragBar.className).toContain('absolute');
  });
});

describe('method-choice', () => {
  it('单 connection:企业行 158 + 个人行 278,副标题带邮箱与企业', async () => {
    mount(await methodChoiceState('sso:single'));
    expect(screen.getByTestId('login-panel-method-choice')).toBeTruthy();
    const sso = screen.getByTestId('login-method-sso-scenario-conn-1');
    expect(sso.style.top).toBe('158px');
    expect(sso.textContent).toContain('login.enterpriseLogin');
    expect(sso.textContent).toContain('login.enterpriseVia#Example SSO');
    const personal = screen.getByTestId('login-method-personal');
    expect(personal.style.top).toBe('278px');
    expect(personal.textContent).toContain('login.personalLogin');
    expect(personal.textContent).toContain('login.personalDesc');
    expect(screen.getByTestId('login-back-button')).toBeTruthy();
  });

  it('多 connection:双企业行 158/278,个人行按 demo 仲裁抑制(方式行只排两行)', async () => {
    mount(await methodChoiceState('sso:multi'));
    expect(screen.getByTestId('login-method-sso-scenario-conn-1').style.top).toBe('158px');
    expect(screen.getByTestId('login-method-sso-scenario-conn-2').style.top).toBe('278px');
    expect(screen.getByTestId('login-method-sso-scenario-conn-2').textContent).toContain(
      'login.enterpriseVia#Example SAML',
    );
    expect(screen.queryByTestId('login-method-personal')).toBeNull();
  });

  it('纯个人邮箱(无 SSO):单个人行 158,副标题=邮箱本身,无企业句无 hint', async () => {
    mount(await methodChoiceState('providers:both', 'personal@example.com'));
    const personal = screen.getByTestId('login-method-personal');
    expect(personal.style.top).toBe('158px');
    expect(screen.queryAllByTestId(/login-method-sso-/).length).toBe(0);
    expect(screen.getByText('personal@example.com')).toBeTruthy();
    expect(screen.queryByTestId('login-sso-required-hint')).toBeNull();
  });

  it('ssoRequired:强制 SSO 提示 380 位 countdown 样式,个人行抑制', async () => {
    mount(await methodChoiceState('sso:required'));
    const hint = screen.getByTestId('login-sso-required-hint');
    expect(hint.textContent).toBe('login.ssoRequired');
    expect(hint.style.top).toBe('380px');
    expect(hint.getAttribute('style')).toContain('var(--login-secondary-text)');
    expect(screen.queryByTestId('login-method-personal')).toBeNull();
  });
});

describe('verification-code', () => {
  it('empty:输入空 → 登录钮 disabled;phone 提交成功后入场即带 60s 倒计时', async () => {
    vi.useFakeTimers();
    const providers = await scenarioClient('providers:both').getProviders();
    const identifierState = reduceAuthFlow(null, { type: 'providers-loaded', providers });
    const view = mount(identifierState);
    fireEvent.click(screen.getByTestId('login-consent-radio'));
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: '13800138000' } });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-continue-button'));
    });
    loginHook.value = {
      ...loginHook.value,
      loginState: reduceAuthFlow(null, {
        type: 'code-requested',
        kind: 'phone',
        identifier: '13800138000',
      }),
    };
    view.rerender(<LoginPage />);

    expect((screen.getByTestId('login-input') as HTMLInputElement).value).toBe('');
    expect(screen.getByText('login.continue').closest('button')?.disabled).toBe(true);
    const countdown = screen.getByTestId('login-resend-countdown');
    expect(countdown.textContent).toBe('login.resendCountdown#60');
    expect(countdown.getAttribute('style')).toContain('var(--login-secondary-text)');
    expect(countdown.className).not.toContain('underline');
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.getByTestId('login-resend-countdown').textContent).toBe(
      'login.resendCountdown#59',
    );
    act(() => vi.advanceTimersByTime(41_000));
    expect(screen.getByTestId('login-resend-countdown').textContent).toBe(
      'login.resendCountdown#18',
    );
    expect(screen.queryByTestId('login-resend-link')).toBeNull();
    act(() => vi.advanceTimersByTime(17_000));
    expect(screen.queryByTestId('login-resend-link')).toBeNull();
    act(() => vi.advanceTimersByTime(1_000));
    expect(screen.queryByTestId('login-resend-countdown')).toBeNull();
    expect(screen.getByTestId('login-resend-link')).toBeTruthy();
  });

  it('filled:6 位验证码 → 登录钮 enabled;重发链接为 underline 墨色 Text_link', async () => {
    mount(await verificationState());
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: '123456' } });
    expect(screen.getByText('login.continue').closest('button')?.disabled).toBe(false);
    const link = screen.getByTestId('login-resend-link');
    expect(link.className).toContain('underline');
    expect(link.getAttribute('style')).toContain('var(--login-link-text)');
    expect(link.className).toContain('var(--login-link-hover)');
    expect(link.className).toContain('var(--login-link-pressed)');
  });

  it('loading:isLoading → verifying 文案 + spinner wrapper 动画 + 钮 disabled', async () => {
    const state = await verificationState();
    mount(state, { isLoading: true });
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: '123456' } });
    expect(screen.getByText('login.verifying')).toBeTruthy();
    const spin = screen.getByRole('status');
    expect(spin.className).toContain('animate-spin');
    expect(spin.className).toContain('motion-reduce:animate-none');
  });

  it('identifier → verification-code 自动起算 60s(含 AuthContext 自动发码路径)', async () => {
    const view = mount(await identifierState());
    expect(screen.queryByTestId('login-resend-countdown')).toBeNull();
    loginHook.value = {
      ...loginHook.value,
      loginState: await verificationState(),
    };
    view.rerender(<LoginPage />);
    expect(screen.getByTestId('login-resend-countdown').textContent).toBe(
      'login.resendCountdown#60',
    );
  });

  it('重发成功重置 / 失败保持(dispatch 返回值驱动 arm)', async () => {
    vi.useFakeTimers();
    const dispatchWithResult = vi.fn(async () => ({ success: true, code: null as string | null }));
    mount(await verificationState(), { dispatchWithResult });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-resend-link'));
    });
    expect(dispatchWithResult).toHaveBeenCalledWith(
      expect.objectContaining({ type: 'request-code', kind: 'email' }),
    );
    expect(screen.getByTestId('login-resend-countdown').textContent).toBe(
      'login.resendCountdown#60',
    );
    act(() => vi.advanceTimersByTime(60_000));
    dispatchWithResult.mockResolvedValueOnce({ success: false, code: 'RATE_LIMITED' });
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-resend-link'));
    });
    expect(screen.queryByTestId('login-resend-countdown')).toBeNull();
    expect(screen.getByTestId('login-resend-link')).toBeTruthy();
  });
});

describe('account-selection', () => {
  it('outcome select_account → 双身份行保持面板坐标 148/268', async () => {
    mount(await outcomeState('outcome:select-account'));
    expect(screen.getByTestId('login-panel-account-selection')).toBeTruthy();
    const list = screen.getByTestId('login-account-list');
    const rows = screen.getAllByTestId('login-method-row');
    expect(rows.length).toBe(2);
    expect(Number.parseInt(list.style.top) + Number.parseInt(rows[0].style.top)).toBe(148);
    expect(Number.parseInt(list.style.top) + Number.parseInt(rows[1].style.top)).toBe(268);
    expect(list.style.overflowY).toBe('hidden');
    expect(rows[0].textContent).toContain('Scenario User');
    expect(rows[0].textContent).toContain('login.personalAccount');
    expect(rows[1].textContent).toContain('Scenario Org User');
    expect(rows[1].textContent).toContain('Example Org');
    expect(flashScrollbar).not.toHaveBeenCalled();
  });

  it('五个身份都能通过面板内滚动区域访问并选择第四个企业', async () => {
    const dispatch = vi.fn(async () => true);
    mount(
      {
        step: 'account-selection',
        accounts: [
          {
            id: 'personal',
            kind: 'personal',
            role: 'owner',
            displayName: 'weikailing',
            email: 'weikailing@xd.com',
            orgId: null,
            orgName: null,
          },
          ...['心动网络', '平台测试企业', 'XDS', '22'].map((orgName, index) => ({
            id: `org-${index + 1}`,
            kind: 'org' as const,
            role: 'admin' as const,
            displayName: 'weikailing',
            email: 'weikailing@xd.com',
            orgId: `org-${index + 1}`,
            orgName,
          })),
        ],
      },
      { dispatch },
    );

    const list = screen.getByTestId('login-account-list');
    const rows = screen.getAllByTestId('login-method-row');
    const content = list.firstElementChild as HTMLElement;
    expect(rows).toHaveLength(5);
    expect(list.style.overflowY).toBe('auto');
    expect(Number.parseInt(content.style.height)).toBeGreaterThan(
      Number.parseInt(list.style.height),
    );
    expect(Number.parseInt(list.style.top) + Number.parseInt(rows[2].style.top)).toBe(388);
    expect(rows[3].textContent).toContain('XDS');
    await vi.waitFor(() => expect(flashScrollbar).toHaveBeenCalledWith(list));

    await act(async () => {
      fireEvent.click(rows[3]);
    });
    expect(dispatch).toHaveBeenCalledWith({ type: 'select-account', accountId: 'org-3' });
  });
});

describe('binding', () => {
  it('contact 子态:bindType 标题 + 联系方式输入 + 发送验证码钮', async () => {
    mount(await outcomeState('outcome:binding-phone'));
    expect(screen.getByTestId('login-panel-binding')).toBeTruthy();
    expect(screen.getByText('login.binding.phoneTitle')).toBeTruthy();
    expect(screen.getByText('login.binding.phoneSubtitle')).toBeTruthy();
    const button = screen.getByText('login.sendCode').closest('button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: '13800138000' } });
    expect(button.disabled).toBe(false);
  });

  it('code 子态:居中验证码输入 + codeSentTo 提示(countdown 样式)+ 完成登录钮,无重发钮(照现网)', async () => {
    const contactState = reduceAuthFlow(null, {
      type: 'binding-code-requested',
      bindType: 'email',
      contact: 'bind@example.com',
    });
    mount(contactState);
    expect(screen.getByText('login.binding.emailTitle')).toBeTruthy();
    const sentTo = screen.getByTestId('login-binding-sent-to');
    expect(sentTo.textContent).toBe('login.codeSentTo#bind@example.com');
    expect(sentTo.getAttribute('style')).toContain('var(--login-secondary-text)');
    expect(screen.queryByTestId('login-resend-link')).toBeNull();
    const button = screen.getByText('login.completeSignIn').closest('button') as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.change(screen.getByTestId('login-input'), { target: { value: '654321' } });
    expect(button.disabled).toBe(false);
  });
});

describe('signup confirmation', () => {
  it('asks before creating an account and offers no QR login on the computer', async () => {
    const dispatch = vi.fn(async () => true);
    mount(await outcomeState('outcome:signup-required'), { dispatch });
    expect(screen.getByTestId('login-panel-signup-confirmation')).toBeTruthy();
    expect(screen.getByText('login.signup.title')).toBeTruthy();
    expect(screen.getByText('login.signup.subtitle#a***@example.com')).toBeTruthy();
    expect(screen.queryByTestId('login-signup-qr')).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByTestId('login-signup-create'));
    });
    expect(dispatch).toHaveBeenCalledWith({ type: 'confirm-signup' });
    cleanup();
    mount(await identifierState());
    expect(screen.queryByTestId('login-social-qr')).toBeNull();
  });
});

describe('browser-redirect / error / completed', () => {
  it('browser-redirect:等待标题 + label 副标题 + 64 环@158 + 取消钮', () => {
    mount(reduceAuthFlow(null, { type: 'browser-started', label: 'Example SSO' }));
    expect(screen.getByText('login.browserWaiting')).toBeTruthy();
    expect(screen.getByText('Example SSO')).toBeTruthy();
    const ring = screen.getByRole('status');
    expect(ring.style.top).toBe('158px');
    expect(ring.style.width).toBe('64px');
    expect(screen.getByRole('button', { name: 'login.cancel' }).dataset.testid).toBe(
      'login-back-button',
    );
  });

  it('error 全屏态:暂时无法登录 + 重试钮 + 错误码文案位(380)', () => {
    mount(
      reduceAuthFlow(null, {
        type: 'failed',
        code: 'AUTH_SERVICE_UNAVAILABLE',
        recoverTo: 'identifier',
      }),
    );
    expect(screen.getByText('login.unavailable')).toBeTruthy();
    expect(screen.getByTestId('login-error-retry')).toBeTruthy();
    const errorText = screen.getByTestId('login-error-text');
    expect(errorText.style.top).toBe('380px');
    expect(errorText.getAttribute('style')).toContain('var(--login-error-fg)');
  });

  it('completed:LoginPage return null(路由切主界面,demo completedPanel 仅示意)', async () => {
    const { container } = mount(await outcomeState('providers:both'));
    expect(container.innerHTML).toBe('');
  });
});
