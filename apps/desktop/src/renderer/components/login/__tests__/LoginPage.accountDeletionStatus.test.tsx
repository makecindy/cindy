// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const loginHook = vi.hoisted(() => ({
  value: {
    isLoading: false,
    errorCode: null,
    loginState: { step: 'browser-redirect' as const, label: 'Google' },
    hasAccountDeletionReceipt: true,
    getAccountDeletionStatus: vi.fn(),
    clearAccountDeletionReceipt: vi.fn(),
    dispatch: vi.fn(),
    dispatchWithResult: vi.fn(),
    clearError: vi.fn(),
  },
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('react-router-dom', () => ({
  useNavigate: () => vi.fn(),
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'signed-out', enterLocalMode: vi.fn() }),
}));

vi.mock('@/hooks/useBrandLogo', () => ({
  useBrandLogo: () => 'brand-logo.svg',
}));

vi.mock('@/hooks/useLogin', () => ({
  useLogin: () => loginHook.value,
}));

vi.mock('@/components/title-bar/WindowControls', () => ({
  WindowControls: () => null,
}));

import { LoginPage } from '../LoginPage';

describe('LoginPage account deletion status', () => {
  beforeEach(() => {
    loginHook.value.hasAccountDeletionReceipt = true;
    loginHook.value.getAccountDeletionStatus = vi.fn().mockResolvedValue({
      success: true,
      value: {
        status: 'pending',
        requestedAt: '2026-07-22T00:00:00.000Z',
        deleteAfter: '2026-08-21T00:00:00.000Z',
      },
    });
    loginHook.value.clearAccountDeletionReceipt = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: { platform: 'darwin' },
    });
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('shows the pending grace-period state while keeping sign-in available', async () => {
    render(<LoginPage />);

    expect(await screen.findByText('accountDeletion.status.pendingTitle')).toBeTruthy();
    expect(screen.getByText('login.browserWaiting')).toBeTruthy();
    expect(loginHook.value.getAccountDeletionStatus).toHaveBeenCalledOnce();
  });

  it('renders the status as an overlay bubble outside LoginStage (float, not in layout flow)', async () => {
    render(<LoginPage />);

    const bubble = await screen.findByRole('region', {
      name: 'accountDeletion.status.pendingTitle',
    });
    const wrapper = screen.getByTestId('login-deletion-bubble-scale');
    expect(wrapper.contains(bubble)).toBe(true);
    expect(wrapper.className).toContain('absolute');
    expect(wrapper.className).toContain('z-30');
    expect(wrapper.className).toContain('left-1/2');
    expect(wrapper.style.top).toBe('36px');
    expect(wrapper.style.transform).toBe('translateX(-50%) scale(0.5)');
    expect(wrapper.style.transformOrigin).toBe('top center');
    expect(wrapper.style.width).toBe('670px');
    expect(wrapper.style.maxWidth).toBe('calc(200vw - 48px)');
    expect(bubble.style.borderRadius).toBe('22px');
    expect(bubble.style.padding).toBe('20px');
    expect(bubble.style.borderWidth).toBe('2px');
    const stage = screen.getByTestId('login-stage');
    expect(stage.contains(bubble)).toBe(false);
    expect(stage.contains(wrapper)).toBe(false);
    expect(screen.queryByRole('button', { name: 'accountDeletion.status.dismissButton' })).toBeNull();
  });

  it('shows the processing state without a dismiss button', async () => {
    loginHook.value.getAccountDeletionStatus.mockResolvedValue({
      success: true,
      value: {
        status: 'processing',
        requestedAt: '2026-07-22T00:00:00.000Z',
        deleteAfter: '2026-08-21T00:00:00.000Z',
      },
    });
    render(<LoginPage />);

    expect(await screen.findByText('accountDeletion.status.processingTitle')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'accountDeletion.status.dismissButton' })).toBeNull();
  });

  it('lets the user dismiss a terminal completed receipt', async () => {
    loginHook.value.getAccountDeletionStatus.mockResolvedValue({
      success: true,
      value: {
        status: 'completed',
        requestedAt: '2026-07-22T00:00:00.000Z',
        deleteAfter: '2026-08-21T00:00:00.000Z',
        completedAt: '2026-08-21T00:05:00.000Z',
      },
    });
    render(<LoginPage />);

    const bubble = await screen.findByRole('region', {
      name: 'accountDeletion.status.completedTitle',
    });
    const dismiss = screen.getByRole('button', {
      name: 'accountDeletion.status.dismissButton',
    });
    expect(bubble.contains(dismiss)).toBe(true);
    expect(dismiss.className).toContain('underline');

    fireEvent.click(dismiss);
    await waitFor(() => expect(loginHook.value.clearAccountDeletionReceipt).toHaveBeenCalledOnce());
    expect(screen.queryByText('accountDeletion.status.completedTitle')).toBeNull();
  });
});
