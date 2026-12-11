// @vitest-environment jsdom

import { cleanup, render, screen } from '@testing-library/react';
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
  },
}));

const regionMock = vi.hoisted(() => ({ region: 'cn' as 'cn' | 'global' | 'dev' }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../../../../shared/brandRegion', () => ({
  get CURRENT_CINDY_REGION() {
    return regionMock.region;
  },
  CURRENT_APP_ID: 'com.xd.cindy',
}));
vi.mock('@/hooks/useLogin', () => ({ useLogin: () => loginHook.value }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));

import { LoginPage } from '../LoginPage';

async function identifierState(): Promise<AuthFlowState> {
  const client = new CindyAuthClient({
    baseUrl: 'https://auth.scenario.invalid',
    region: 'cn',
    deviceId: 'region-pill-test',
    clientType: 'desktop',
    fetch: createScenarioFetch('providers:both', { region: 'cn' })!,
  });
  const providers = await client.getProviders();
  return reduceAuthFlow(null, { type: 'providers-loaded', providers });
}

function mount(state: AuthFlowState) {
  loginHook.value = {
    isLoading: false,
    errorCode: null,
    loginState: state,
    dispatch: vi.fn(async () => true),
    dispatchWithResult: vi.fn(async () => ({ success: true, code: null })),
    clearError: vi.fn(),
  };
  return render(<LoginPage />);
}

beforeEach(() => {
  regionMock.region = 'cn';
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: { platform: 'darwin', acceptPrivacyConsent: async () => ({ allowed: true }) },
  });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('登录页区域徽标', () => {
  it('cn 构建挂 CN 徽标', async () => {
    regionMock.region = 'cn';
    mount(await identifierState());
    expect(screen.getByTestId('login-region-pill').textContent).toBe('login.regionPill.cn');
  });

  it('dev 构建挂 Dev 徽标', async () => {
    regionMock.region = 'dev';
    mount(await identifierState());
    expect(screen.getByTestId('login-region-pill').textContent).toBe('login.regionPill.dev');
  });

  it('global 构建不挂徽标(产品叙事硬规则,DESIGN.md §16.3:不得回退)', async () => {
    regionMock.region = 'global';
    mount(await identifierState());
    expect(screen.getByTestId('login-panel-identifier')).toBeTruthy();
    expect(screen.queryByTestId('login-region-pill')).toBeNull();
  });

  it('徽标宽度由 padding 撑开,不写死宽度(文案随区域变长变短)', async () => {
    regionMock.region = 'cn';
    mount(await identifierState());
    const pill = screen.getByTestId('login-region-pill');
    expect(pill.style.width).toBe('');
    expect(pill.style.paddingLeft).toBe('11px');
    expect(pill.style.paddingRight).toBe('11px');
    expect(pill.style.height).toBe('30px');
  });
});
