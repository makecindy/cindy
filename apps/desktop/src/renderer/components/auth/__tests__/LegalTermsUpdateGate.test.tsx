// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) =>
      key === 'legalTermsUpdate.body'
        ? 'Cindy 的<terms>服务条款</terms>和<privacy>隐私协议</privacy>已更新,请阅读并同意后继续使用。'
        : key,
  }),
}));
vi.mock('../../../../shared/brandRegion', () => ({
  CURRENT_CINDY_REGION: 'cn',
  CURRENT_APP_ID: 'com.xd.cindycn',
}));

const auth = vi.hoisted(() => ({
  mode: 'cloud' as 'signed-out' | 'local' | 'cloud',
  user: { membershipKind: 'personal' as 'personal' | 'org' } as { membershipKind: 'personal' | 'org' } | null,
  logout: vi.fn(async () => undefined),
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => auth }));

vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map() },
}));

import { isAppInteractionLocked } from '@/lib/appInteractionLock';

import { useLegalTermsGateBlocking } from '../legalTermsGateState';
import { LegalTermsUpdateGate } from '../LegalTermsUpdateGate';

function GateBlockingProbe() {
  return <span data-testid="gate-blocking">{String(useLegalTermsGateBlocking())}</span>;
}
import { LEGAL_LINKS } from '../../../../shared/legalLinks';

function payload(legalTermsUpdateRequired: boolean) {
  return {
    privacyConsentAccepted: true,
    analyticsEnabled: true,
    analyticsEnabledCustomized: false,
    allowed: false,
    legalTermsUpdateRequired,
  };
}

let broadcast: ((value: ReturnType<typeof payload>) => void) | null = null;
const electronAPI = {
  getAnalyticsSettings: vi.fn(async () => payload(true)),
  onAnalyticsSettingsChange: vi.fn((callback: (value: ReturnType<typeof payload>) => void) => {
    broadcast = callback;
    return () => {
      broadcast = null;
    };
  }),
  acceptLegalTermsUpdate: vi.fn(async () => payload(false)),
  openExternal: vi.fn(async () => ({ success: true })),
};

beforeEach(() => {
  auth.mode = 'cloud';
  auth.user = { membershipKind: 'personal' };
  electronAPI.getAnalyticsSettings.mockResolvedValue(payload(true));
  Object.assign(window, { electronAPI });
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('LegalTermsUpdateGate', () => {
  it('blocks a signed-in user who agreed to the old terms until they agree', async () => {
    render(<LegalTermsUpdateGate />);
    const dialog = await screen.findByTestId('legal-terms-update-dialog');
    expect(dialog.textContent).toContain('legalTermsUpdate.title');

    fireEvent.click(screen.getByText('legalTermsUpdate.agree'));
    await act(async () => {});

    expect(electronAPI.acceptLegalTermsUpdate).toHaveBeenCalledTimes(1);
    expect(screen.queryByTestId('legal-terms-update-dialog')).toBeNull();
    expect(auth.logout).not.toHaveBeenCalled();
  });

  it('keeps the blocking gate on cancellation and confirms an interrupted share inside it', async () => {
    const snapshot = { hasSharedExecution: true, sharedExecutionReceipt: 'single-use' };
    Object.assign(window, { electronAPI: { ...electronAPI, authListAccounts: async () => snapshot } });
    render(<LegalTermsUpdateGate />);
    fireEvent.click(await screen.findByText('legalTermsUpdate.disagree'));
    fireEvent.click(await screen.findByText('logic.confirm.cancel'));
    await act(async () => {});
    expect(auth.logout).not.toHaveBeenCalled();
    fireEvent.click(await screen.findByText('legalTermsUpdate.disagree'));
    fireEvent.click(await screen.findByText('logic.confirm.logoutConfirm'));
    await act(async () => {});
    expect(auth.logout).toHaveBeenCalledExactlyOnceWith({ sharedExecutionConfirmed: true, sharedExecutionReceipt: 'single-use' });
    expect(electronAPI.acceptLegalTermsUpdate).not.toHaveBeenCalled();
  });

  it('logs out when the user does not agree', async () => {
    render(<LegalTermsUpdateGate />);
    await screen.findByTestId('legal-terms-update-dialog');

    fireEvent.click(screen.getByText('legalTermsUpdate.disagree'));
    await act(async () => {});

    expect(auth.logout).toHaveBeenCalledTimes(1);
    expect(electronAPI.acceptLegalTermsUpdate).not.toHaveBeenCalled();
  });

  it('opens the updated terms in the browser', async () => {
    render(<LegalTermsUpdateGate />);
    await screen.findByTestId('legal-terms-update-dialog');

    fireEvent.click(screen.getByText('服务条款'));
    expect(electronAPI.openExternal).toHaveBeenCalledWith(LEGAL_LINKS.termsOfService);
  });

  it('closes when another window records the agreement', async () => {
    render(<LegalTermsUpdateGate />);
    await screen.findByTestId('legal-terms-update-dialog');

    act(() => broadcast?.(payload(false)));
    expect(screen.queryByTestId('legal-terms-update-dialog')).toBeNull();
  });

  it('holds the app interaction lock while open and releases it after agreeing', async () => {
    render(<LegalTermsUpdateGate />);
    await screen.findByTestId('legal-terms-update-dialog');
    expect(isAppInteractionLocked()).toBe(true);

    fireEvent.click(screen.getByText('legalTermsUpdate.agree'));
    await act(async () => {});
    expect(isAppInteractionLocked()).toBe(false);
  });

  it('never shows for an organization (enterprise SSO) account', async () => {
    auth.user = { membershipKind: 'org' };
    render(<LegalTermsUpdateGate />);
    await act(async () => {});

    expect(screen.queryByTestId('legal-terms-update-dialog')).toBeNull();
    expect(isAppInteractionLocked()).toBe(false);
  });

  it('swallows input with an invisible blocker until the terms status arrives', async () => {
    let resolve: (value: ReturnType<typeof payload>) => void = () => {};
    electronAPI.getAnalyticsSettings.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<LegalTermsUpdateGate />);

    const pending = screen.getByTestId('legal-terms-update-pending');
    expect(document.activeElement).toBe(pending);
    expect(isAppInteractionLocked()).toBe(true);

    await act(async () => resolve(payload(false)));
    expect(screen.queryByTestId('legal-terms-update-pending')).toBeNull();
    expect(screen.queryByTestId('legal-terms-update-dialog')).toBeNull();
    expect(isAppInteractionLocked()).toBe(false);
  });

  it('keeps focus contained when the loading blocker is replaced by the dialog', async () => {
    const background = document.createElement('div');
    const input = document.createElement('input');
    background.appendChild(input);
    document.body.appendChild(background);
    input.focus();
    let resolve: (value: ReturnType<typeof payload>) => void = () => {};
    electronAPI.getAnalyticsSettings.mockReturnValue(new Promise((r) => (resolve = r)));
    render(<LegalTermsUpdateGate />);
    expect(document.activeElement).not.toBe(input);

    await act(async () => resolve(payload(true)));

    expect(screen.getByTestId('legal-terms-update-dialog')).toBeTruthy();
    expect(document.activeElement).toBe(screen.getByTestId('legal-terms-update-dialog'));
    expect(background.inert).toBe(true);
    background.remove();
  });

  it.each([
    ['空格', ' '],
    ['回车', '{Enter}'],
  ])('弹出时不默认选中按钮，正在输入时按%s不会同意或退出登录', async (_name, key) => {
    let resolve: (value: ReturnType<typeof payload>) => void = () => {};
    electronAPI.getAnalyticsSettings.mockReturnValue(new Promise((r) => (resolve = r)));
    const user = userEvent.setup();
    render(<LegalTermsUpdateGate />);
    await user.keyboard('ni');
    await act(async () => resolve(payload(true)));
    const dialog = screen.getByRole('alertdialog', { name: 'legalTermsUpdate.title' });

    await user.keyboard(key + key);
    expect(electronAPI.acceptLegalTermsUpdate).not.toHaveBeenCalled();
    expect(auth.logout).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(dialog);
  });

  it('按 Tab 和 Shift+Tab 仍能选中按钮，再按回车同意', async () => {
    const user = userEvent.setup();
    render(<LegalTermsUpdateGate />);
    await screen.findByTestId('legal-terms-update-dialog');
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: '服务条款' }));
    screen.getByTestId('legal-terms-update-dialog').focus();
    await user.tab({ shift: true });
    expect(document.activeElement).toBe(screen.getByTestId('legal-terms-update-agree'));
    await user.keyboard('{Enter}');
    expect(electronAPI.acceptLegalTermsUpdate).toHaveBeenCalledTimes(1);
  });

  it('gives up waiting after a timeout and leaves the app usable', async () => {
    vi.useFakeTimers();
    try {
      electronAPI.getAnalyticsSettings.mockReturnValue(new Promise(() => {}));
      render(<LegalTermsUpdateGate />);
      expect(screen.getByTestId('legal-terms-update-pending')).toBeTruthy();

      await act(async () => {
        vi.advanceTimersByTime(5_000);
      });
      expect(screen.queryByTestId('legal-terms-update-pending')).toBeNull();
      expect(isAppInteractionLocked()).toBe(false);
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not hold back organization accounts while loading', async () => {
    auth.user = { membershipKind: 'org' };
    electronAPI.getAnalyticsSettings.mockReturnValue(new Promise(() => {}));
    render(<LegalTermsUpdateGate />);
    expect(screen.queryByTestId('legal-terms-update-pending')).toBeNull();
  });

  it('tells other auto-opening dialogs to wait while the gate blocks, and releases them after agreeing', async () => {
    render(
      <>
        <LegalTermsUpdateGate />
        <GateBlockingProbe />
      </>,
    );
    await screen.findByTestId('legal-terms-update-dialog');
    expect(screen.getByTestId('gate-blocking').textContent).toBe('true');

    fireEvent.click(screen.getByText('legalTermsUpdate.agree'));
    await act(async () => {});
    expect(screen.getByTestId('gate-blocking').textContent).toBe('false');
  });

  it('keeps dialogs that appear later underneath and inert, and restores them after agreeing', async () => {
    render(<LegalTermsUpdateGate />);
    await screen.findByTestId('legal-terms-update-dialog');

    const lateDialog = document.createElement('div');
    const lateButton = document.createElement('button');
    lateButton.textContent = 'late dialog';
    lateDialog.appendChild(lateButton);
    await act(async () => {
      document.body.appendChild(lateDialog);
    });
    expect(lateDialog.inert).toBe(true);

    lateButton.dispatchEvent(new FocusEvent('focusin', { bubbles: true }));
    expect(document.activeElement).toBe(screen.getByTestId('legal-terms-update-dialog'));

    fireEvent.click(screen.getByText('legalTermsUpdate.agree'));
    await act(async () => {});
    expect(lateDialog.inert).toBe(false);
    lateDialog.remove();
  });

  it('treats Escape as not agreeing', async () => {
    render(<LegalTermsUpdateGate />);
    const dialog = await screen.findByTestId('legal-terms-update-dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await act(async () => {});
    expect(auth.logout).toHaveBeenCalledTimes(1);
  });

  it('never shows in local mode (skip login)', async () => {
    auth.mode = 'local';
    render(<LegalTermsUpdateGate />);
    await act(async () => {});

    expect(screen.queryByTestId('legal-terms-update-dialog')).toBeNull();
  });

  it('stays hidden for users already on the current terms', async () => {
    electronAPI.getAnalyticsSettings.mockResolvedValue(payload(false));
    render(<LegalTermsUpdateGate />);
    await act(async () => {});

    expect(screen.queryByTestId('legal-terms-update-dialog')).toBeNull();
  });
});
