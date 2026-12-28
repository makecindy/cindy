// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';

const mocks = vi.hoisted(() => ({
  service: {
    initialize: vi.fn(),
    onAuthStateChange: vi.fn(),
    dispose: vi.fn(),
    getLoginState: vi.fn(),
    dispatchLoginAction: vi.fn(),
    enterLocalMode: vi.fn(),
  },
  toast: { error: vi.fn(), success: vi.fn() },
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return {
    useTranslation: () => ({ t, i18n: { language: 'en' } }),
    initReactI18next: { type: '3rdParty', init: vi.fn() },
  };
});
vi.mock('@/lib/toast', () => ({ toast: mocks.toast }));
vi.mock('@/lib/authService', () => ({ createAuthService: () => mocks.service }));
vi.mock('@/lib/makerChatStore', () => ({
  cancelRemoteOptimisticSendsForDataOwnerBoundary: vi.fn(),
  reconcileSessionsAfterDataOwnerRollback: vi.fn(),
  setCurrentUserName: vi.fn(),
}));
vi.mock('@/lib/sessionsStore', () => ({ sessionsStore: { reset: vi.fn() } }));
vi.mock('@/features/cc-agent/hooks/useWorkers', () => ({ clearWorkersCache: vi.fn() }));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => {}) }),
}));
vi.mock('@/contexts/EnvCheckContext', () => ({ useEnvCheck: () => ({ status: 'passed' }) }));
vi.mock('@/components/title-bar/WindowControls', () => ({ WindowControls: () => null }));

import { AppShellCoverProvider } from '@/contexts/AppShellCoverContext';
import { AuthProvider } from '@/contexts/AuthContext';
import { LoginPage, LoginPageView } from '../LoginPage';
import { LOGIN_COLORS } from '../loginDesignTokens';

const NOTICE = 'ipcError.PRECONDITION_FAILED';
const VALUE = '10000000000';
const signedOut = {
  user: null, mode: 'signed-out', dataOwnerId: null, ownerGeneration: 1, ownerBoundaryPending: false,
  canEnterApp: false, isAuthenticated: false, isCanary: false, deviceId: 'device',
  hasAccountDeletionReceipt: false, accountDeletionRestored: false, credentialStoreUnavailable: false,
};
const form = () => ({
  step: 'identifier',
  providers: { social: ['apple'], email: true, phone: true, sso: true },
  canRetrySavedLogin: true,
});
const refusal = (code = 'PRECONDITION_FAILED') => new Error(`[${code}] synthetic detail`);
let push: (state: unknown) => void;

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    value: {
      platform: 'darwin',
      hostClientMode: true,
      onAuthSessionExpired: () => () => {},
      acceptPrivacyConsent: vi.fn(async () => {}),
    },
  });
  mocks.service.initialize.mockResolvedValue(signedOut);
  mocks.service.onAuthStateChange.mockImplementation((listener: typeof push) => {
    push = listener;
    return () => {};
  });
  mocks.service.getLoginState.mockImplementation(async () => ({ success: true, state: form() }));
  mocks.service.enterLocalMode.mockRejectedValue(refusal());
});

afterEach(() => {
  cleanup();
  vi.resetAllMocks();
});

const mount = () => render(
  <AuthProvider>
    <AppShellCoverProvider>
      <MemoryRouter><LoginPage /></MemoryRouter>
    </AppShellCoverProvider>
  </AuthProvider>,
);
const input = () =>
  screen.getByTestId('login-panel-identifier').querySelector('input') as HTMLInputElement;
const alerts = () => screen.getAllByRole('alert').map((node) => node.textContent);
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const skipButton = async () => {
  const entry = await screen.findByTestId('login-skip-entry') as HTMLButtonElement;
  await waitFor(() => expect(entry.disabled).toBe(false));
  return entry;
};
const firstSkip = async () => {
  fireEvent.click(await skipButton());
  fireEvent.click(await screen.findByTestId('login-consent-agree'));
  await flush();
};
const fail = async () => {
  mount();
  await skipButton();
  fireEvent.change(input(), { target: { value: VALUE } });
  await firstSkip();
};

it('shows one localized notice, keeps the input and hides the overlapping link', async () => {
  mount();
  await skipButton();
  fireEvent.change(input(), { target: { value: VALUE } });
  expect(screen.getByTestId('login-retry-saved-login')).toBeTruthy();
  await firstSkip();
  expect(screen.getAllByRole('alert').map((node) => node.textContent)).toEqual([NOTICE]);
  expect(document.body.textContent).not.toContain('synthetic detail');
  expect(screen.queryByTestId('login-retry-saved-login')).toBeNull();
  expect(input().value).toBe(VALUE);
  expect(input().getAttribute('style')).toContain(LOGIN_COLORS.controlBorderActive);
  expect(input().getAttribute('style')).not.toContain(LOGIN_COLORS.errorFg);
  expect(mocks.service.enterLocalMode).toHaveBeenCalledOnce();
  expect(mocks.service.dispatchLoginAction).not.toHaveBeenCalled();
  expect(mocks.toast.error).not.toHaveBeenCalled();
});

it('clears during a retry and never stacks notices', async () => {
  await fail();
  let reject!: (error: Error) => void;
  mocks.service.enterLocalMode.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
  fireEvent.click(await skipButton());
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
  await act(async () => { reject(refusal()); });
  expect(screen.getAllByText(NOTICE)).toHaveLength(1);
  expect(mocks.service.enterLocalMode).toHaveBeenCalledTimes(2);
  mocks.service.enterLocalMode.mockRejectedValueOnce(refusal('RESULT_UNKNOWN'));
  fireEvent.click(await skipButton());
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('clears on edit and restores the saved sign-in link', async () => {
  await fail();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  fireEvent.change(input(), { target: { value: '1' } });
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(screen.getByTestId('login-retry-saved-login')).toBeTruthy();
});

it('does not return after visiting organization sign-in', async () => {
  await fail();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  fireEvent.click(screen.getByTestId('login-social-sso'));
  const panel = screen.getByTestId('login-panel-sso-org');
  expect(screen.queryByText(NOTICE)).toBeNull();
  fireEvent.click(panel.querySelector('button')!);
  await skipButton();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('clears when another sign-in action starts', async () => {
  await fail();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  mocks.service.dispatchLoginAction.mockReturnValue(new Promise(() => {}));
  fireEvent.click(screen.getByTestId('login-social-apple'));
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('clears when the signed-out identity is replaced', async () => {
  await fail();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  await act(async () => push({ ...signedOut, ownerGeneration: 2 }));
  await skipButton();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('drops a late refusal after the signed-out identity is replaced', async () => {
  let reject!: (error: Error) => void;
  mocks.service.enterLocalMode.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
  mount();
  await firstSkip();
  expect(mocks.service.enterLocalMode).toHaveBeenCalledOnce();
  await act(async () => {
    push({ ...signedOut, ownerGeneration: 2 });
    reject(refusal());
  });
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

const submitInvalid = async () => {
  mount();
  await skipButton();
  fireEvent.change(input(), { target: { value: 'invalid' } });
  fireEvent.submit(input().closest('form')!);
  expect(alerts()).toEqual(['login.invalidEmail']);
  expect(input().getAttribute('style')).toContain(LOGIN_COLORS.errorFg);
};

it('replaces an earlier format error with the refusal without marking the input', async () => {
  await submitInvalid();
  await firstSkip();
  expect(alerts()).toEqual([NOTICE]);
  expect(input().value).toBe('invalid');
  expect(input().getAttribute('style')).not.toContain(LOGIN_COLORS.errorFg);
  let reject!: (error: Error) => void;
  mocks.service.enterLocalMode.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
  fireEvent.click(await skipButton());
  await flush();
  expect(screen.queryByRole('alert')).toBeNull();
  await act(async () => { reject(refusal()); });
  expect(alerts()).toEqual([NOTICE]);
  fireEvent.change(input(), { target: { value: 'invalid2' } });
  expect(screen.queryByRole('alert')).toBeNull();
  expect(screen.getByTestId('login-retry-saved-login')).toBeTruthy();
  fireEvent.submit(input().closest('form')!);
  expect(alerts()).toEqual(['login.invalidEmail']);
  expect(mocks.service.enterLocalMode).toHaveBeenCalledTimes(2);
  expect(mocks.service.dispatchLoginAction).not.toHaveBeenCalled();
});

it.each(['RESULT_UNKNOWN', 'UNSUPPORTED_CAPABILITY'])('keeps an earlier format error after %s', async (code) => {
  mocks.service.enterLocalMode.mockRejectedValue(refusal(code));
  await submitInvalid();
  await firstSkip();
  expect(alerts()).toEqual(['login.invalidEmail']);
  expect(input().getAttribute('style')).toContain(LOGIN_COLORS.errorFg);
});

it('replaces a service field error, then lets sign-in continue', async () => {
  const state = form();
  mocks.service.getLoginState.mockResolvedValue({ success: true, state });
  mocks.service.dispatchLoginAction.mockResolvedValue({ success: false, code: 'INVALID_PARAMS', state });
  mount();
  await skipButton();
  fireEvent.change(input(), { target: { value: 'person@example.invalid' } });
  fireEvent.submit(input().closest('form')!);
  fireEvent.click(await screen.findByTestId('login-consent-agree'));
  await flush();
  expect(alerts()).toEqual(['login.errors.INVALID_PARAMS']);
  expect(screen.queryByTestId('login-retry-saved-login')).toBeNull();
  fireEvent.click(await skipButton());
  await flush();
  expect(alerts()).toEqual([NOTICE]);
  expect(input().getAttribute('style')).not.toContain(LOGIN_COLORS.errorFg);
  expect(screen.queryByTestId('login-retry-saved-login')).toBeNull();
  fireEvent.submit(input().closest('form')!);
  await flush();
  expect(alerts()).toEqual(['login.errors.INVALID_PARAMS']);
  expect(mocks.service.dispatchLoginAction).toHaveBeenCalledTimes(2);
  expect(mocks.service.dispatchLoginAction).toHaveBeenLastCalledWith(
    expect.objectContaining({ type: 'discover', email: 'person@example.invalid' }),
  );
});

it('drops a late refusal when a new sign-in form replaced the original', async () => {
  let reject!: (error: Error) => void;
  const enterLocalMode = vi.fn(() => new Promise<void>((_, no) => { reject = no; }));
  const view = (loginState: ReturnType<typeof form>) => (
    <AuthProvider>
      <AppShellCoverProvider>
        <MemoryRouter>
          <LoginPageView login={{
            isLoading: false, errorCode: null, retryAt: undefined, loginState: loginState as never,
            dispatch: vi.fn(), dispatchWithResult: vi.fn(), clearError: vi.fn(), enterLocalMode,
          }} />
        </MemoryRouter>
      </AppShellCoverProvider>
    </AuthProvider>
  );
  const page = render(view(form()));
  await firstSkip();
  expect(enterLocalMode).toHaveBeenCalledOnce();
  page.rerender(view(form()));
  await act(async () => { reject(refusal()); });
  expect(screen.getByTestId('login-panel-identifier')).toBeTruthy();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('keeps the format error on a replacement form after a late refusal', async () => {
  let reject!: (error: Error) => void;
  const enterLocalMode = vi.fn(() => new Promise<void>((_, no) => { reject = no; }));
  const view = (loginState: ReturnType<typeof form>) => (
    <AuthProvider>
      <AppShellCoverProvider>
        <MemoryRouter>
          <LoginPageView login={{
            isLoading: false, errorCode: null, retryAt: undefined, loginState: loginState as never,
            dispatch: vi.fn(), dispatchWithResult: vi.fn(), clearError: vi.fn(), enterLocalMode,
          }} />
        </MemoryRouter>
      </AppShellCoverProvider>
    </AuthProvider>
  );
  const page = render(view(form()));
  await firstSkip();
  page.rerender(view(form()));
  fireEvent.change(input(), { target: { value: 'invalid' } });
  fireEvent.submit(input().closest('form')!);
  expect(alerts()).toEqual(['login.invalidEmail']);
  await act(async () => { reject(refusal()); });
  expect(alerts()).toEqual(['login.invalidEmail']);
  expect(input().getAttribute('style')).toContain(LOGIN_COLORS.errorFg);
});

it('shows the notice when providers finish loading behind the consent dialog', async () => {
  let load!: (value: unknown) => void;
  mocks.service.getLoginState.mockReturnValueOnce(new Promise((resolve) => { load = resolve; }));
  mount();
  fireEvent.click(await screen.findByTestId('login-local-mode'));
  await act(async () => load({ success: true, state: form() }));
  fireEvent.click(screen.getByTestId('login-consent-agree'));
  await flush();
  expect(screen.getByTestId('login-panel-identifier')).toBeTruthy();
  expect(screen.getAllByText(NOTICE)).toHaveLength(1);
});

it.each([
  refusal('RESULT_UNKNOWN'),
  refusal('UNSUPPORTED_CAPABILITY'),
  refusal('SUBAGENT_BOUNDARY_BLOCKED'),
  new Error('PRECONDITION_FAILED'),
  new Error('offline'),
])('leaves other failures unchanged: %s', async (error) => {
  mocks.service.enterLocalMode.mockRejectedValue(error);
  await fail();
  expect(mocks.service.enterLocalMode).toHaveBeenCalledOnce();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

const clickFooterSkip = async () => {
  const entry = await screen.findByTestId('login-local-mode') as HTMLButtonElement;
  await waitFor(() => expect(entry.disabled).toBe(false));
  fireEvent.click(entry);
  fireEvent.click(await screen.findByTestId('login-consent-agree'));
  await flush();
};

it('shows the notice when skip is refused from the entry screen', async () => {
  mocks.service.getLoginState.mockResolvedValue({ success: true, state: { step: 'entry' } });
  mount();
  await screen.findByTestId('login-panel-entry');
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
});

it('shows the notice when skip is refused from an error screen', async () => {
  mocks.service.getLoginState.mockResolvedValue({
    success: false,
    code: 'NETWORK_ERROR',
    state: { step: 'error', code: 'NETWORK_ERROR', recoverTo: 'identifier' },
  });
  mount();
  await screen.findByTestId('login-panel-error');
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
});

it('shows the notice when skip is refused while providers are still loading', async () => {
  mocks.service.getLoginState.mockReturnValueOnce(new Promise(() => {}));
  mount();
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
});

it('clears the notice when the signed-out identity is replaced while loading', async () => {
  mocks.service.getLoginState.mockReturnValue(new Promise(() => {}));
  mount();
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  await act(async () => push({ ...signedOut, ownerGeneration: 2 }));
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('does not carry a loading refusal onto a new identity error screen', async () => {
  mocks.service.getLoginState
    .mockReturnValueOnce(new Promise(() => {}))
    .mockResolvedValueOnce({
      success: false,
      code: 'NETWORK_ERROR',
      state: { step: 'error', code: 'NETWORK_ERROR', recoverTo: 'identifier' },
    });
  mount();
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  await act(async () => push({ ...signedOut, ownerGeneration: 2 }));
  await screen.findByTestId('login-panel-error');
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('drops a late refusal when the signed-out identity is replaced while loading', async () => {
  mocks.service.getLoginState.mockReturnValue(new Promise(() => {}));
  let reject!: (error: Error) => void;
  mocks.service.enterLocalMode.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
  mount();
  await clickFooterSkip();
  expect(mocks.service.enterLocalMode).toHaveBeenCalledOnce();
  await act(async () => push({ ...signedOut, ownerGeneration: 2 }));
  await act(async () => { reject(refusal()); });
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('clears the notice when session recovery ends and does not restore it', async () => {
  mocks.service.getLoginState.mockReturnValue(new Promise(() => {}));
  mocks.service.initialize.mockResolvedValueOnce({ ...signedOut, recoveringSession: true });
  mount();
  await screen.findByTestId('login-panel-recovering');
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  await act(async () => push({ ...signedOut, ownerGeneration: 1, recoveringSession: false }));
  await screen.findByTestId('login-panel-preparing');
  expect(screen.queryByText(NOTICE)).toBeNull();
  await act(async () => push({ ...signedOut, ownerGeneration: 1, recoveringSession: true }));
  await screen.findByTestId('login-panel-recovering');
  expect(screen.queryByText(NOTICE)).toBeNull();
});

it('drops a late refusal when session recovery ends first', async () => {
  mocks.service.getLoginState.mockReturnValue(new Promise(() => {}));
  mocks.service.initialize.mockResolvedValueOnce({ ...signedOut, recoveringSession: true });
  let reject!: (error: Error) => void;
  mocks.service.enterLocalMode.mockReturnValueOnce(new Promise((_, no) => { reject = no; }));
  mount();
  await screen.findByTestId('login-panel-recovering');
  await clickFooterSkip();
  expect(mocks.service.enterLocalMode).toHaveBeenCalledOnce();
  await act(async () => push({ ...signedOut, ownerGeneration: 1, recoveringSession: false }));
  await screen.findByTestId('login-panel-preparing');
  await act(async () => { reject(refusal()); });
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});

const renderView = ({
  loginState = null,
  recoveringSession = false,
  enterLocalMode,
  dispatch = vi.fn(async () => true),
}: {
  loginState?: unknown;
  recoveringSession?: boolean;
  enterLocalMode: () => Promise<void>;
  dispatch?: (action: unknown) => Promise<boolean>;
}) => render(
  <AuthProvider>
    <AppShellCoverProvider>
      <MemoryRouter>
        <LoginPageView login={{
          isLoading: false,
          errorCode: null,
          retryAt: undefined,
          loginState: loginState as never,
          recoveringSession,
          dispatch,
          dispatchWithResult: vi.fn(),
          clearError: vi.fn(),
          enterLocalMode,
        }} />
      </MemoryRouter>
    </AppShellCoverProvider>
  </AuthProvider>,
);

it('shows the notice when skip is refused on the recovering panel with identifier state', async () => {
  const enterLocalMode = vi.fn(async () => { throw refusal(); });
  renderView({ loginState: form(), recoveringSession: true, enterLocalMode });
  expect(screen.getByTestId('login-panel-recovering')).toBeTruthy();
  await clickFooterSkip();
  expect(screen.queryByTestId('login-panel-identifier')).toBeNull();
  expect(screen.getByText(NOTICE)).toBeTruthy();
});

it('clears the recovering panel notice on retry', async () => {
  const enterLocalMode = vi.fn(async () => { throw refusal(); });
  const dispatch = vi.fn(async () => true);
  renderView({ loginState: null, recoveringSession: true, enterLocalMode, dispatch });
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  fireEvent.click(screen.getByTestId('login-recovering-retry'));
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(dispatch).toHaveBeenCalledWith({ type: 'reset' });
});

it('clears the recovering panel notice when switching to manual login', async () => {
  const enterLocalMode = vi.fn(async () => { throw refusal(); });
  const dispatch = vi.fn(async () => true);
  renderView({ loginState: null, recoveringSession: true, enterLocalMode, dispatch });
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  fireEvent.click(screen.getByTestId('login-recovering-manual'));
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(dispatch).toHaveBeenCalledWith({ type: 'back' });
});

it('clears the preparing panel notice when going back', async () => {
  const enterLocalMode = vi.fn(async () => { throw refusal(); });
  const dispatch = vi.fn(async () => true);
  renderView({ loginState: null, recoveringSession: false, enterLocalMode, dispatch });
  expect(screen.getByTestId('login-panel-preparing')).toBeTruthy();
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  fireEvent.click(within(screen.getByTestId('login-panel-preparing')).getByRole('button'));
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
  expect(dispatch).toHaveBeenCalledWith({ type: 'back' });
});

it('clears the error panel notice when going back', async () => {
  mocks.service.getLoginState.mockResolvedValue({
    success: false,
    code: 'NETWORK_ERROR',
    state: { step: 'error', code: 'NETWORK_ERROR', recoverTo: 'identifier' },
  });
  mocks.service.dispatchLoginAction.mockResolvedValue({ success: true, state: { step: 'entry' } });
  mount();
  await screen.findByTestId('login-panel-error');
  await clickFooterSkip();
  expect(screen.getByText(NOTICE)).toBeTruthy();
  fireEvent.click(within(screen.getByTestId('login-panel-error')).getByRole('button', { name: 'login.back' }));
  await flush();
  expect(screen.queryByText(NOTICE)).toBeNull();
});
