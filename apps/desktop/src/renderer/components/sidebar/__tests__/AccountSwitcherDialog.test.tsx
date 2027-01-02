// @vitest-environment jsdom

import { createRef, useState } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { confirm, listAccounts, runningSnapshot, schedules, syncAccounts, switchAccount, toastError, translate } =
  vi.hoisted(() => ({
    confirm: vi.fn(),
    listAccounts: vi.fn(),
    runningSnapshot: new Map<string, { isRunning: boolean }>(),
    schedules: [] as Array<{ status: string; source?: string }>,
    syncAccounts: vi.fn(),
    switchAccount: vi.fn(),
    toastError: vi.fn(),
    translate: (key: string, values?: { name?: string; count?: number }) =>
      values?.name ? `${key}:${values.name}` : values?.count !== undefined ? `${key}:${values.count}` : key,
  }));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: translate }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { error: toastError },
}));

vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ listAccounts, syncAccounts, switchAccount }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useOptionalConfirmDialog: () => ({ confirm }),
}));
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => runningSnapshot },
}));
vi.mock('@/features/scheduler/lib/schedulerTransport', () => ({
  listSchedulesOnDevice: async () => schedules,
}));

import { AccountSwitcherDialog } from '../AccountSwitcherDialog';

const snapshot = {
  mutationAllowed: true,
  accounts: [
    {
      accountKey: 'personal-key',
      displayName: 'Personal Cindy',
      email: 'personal@example.com',
      avatarUrl: 'https://example.com/user-avatar.png',
      kind: 'personal' as const,
      orgName: null,
      orgLogoUrl: null,
      isCurrent: true,
    },
    {
      accountKey: 'org-key',
      displayName: 'Organization Cindy',
      email: 'org@example.com',
      avatarUrl: 'https://example.com/org-user-avatar.png',
      kind: 'org' as const,
      orgName: 'Example Corp',
      orgLogoUrl: 'https://example.com/org-logo.png',
      isCurrent: false,
    },
  ],
};

beforeEach(() => {
  confirm.mockReset().mockResolvedValue(true);
  listAccounts.mockReset().mockResolvedValue(snapshot);
  runningSnapshot.clear();
  schedules.length = 0;
  syncAccounts.mockReset().mockResolvedValue(snapshot);
  switchAccount.mockReset().mockResolvedValue(undefined);
  toastError.mockReset();
});

afterEach(cleanup);

describe('AccountSwitcherDialog', () => {
  it('focuses the dialog surface on open instead of triggering the close tooltip', async () => {
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    const dialog = screen.getByRole('dialog');
    await waitFor(() => expect(document.activeElement).toBe(dialog));
    expect(screen.getByRole('button', { name: 'sidebar.accountSwitcher.close' })).not.toBe(
      document.activeElement,
    );
  });

  it('shows organization name above the username, uses its logo, and switches by saved key', async () => {
    const onOpenChange = vi.fn();
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    expect(await screen.findByText('Personal Cindy')).toBeTruthy();
    expect(screen.getByText('personal@example.com')).toBeTruthy();
    expect(screen.getByText('Example Corp')).toBeTruthy();
    expect(screen.getByText('Organization Cindy')).toBeTruthy();
    expect(document.querySelector('img[src="https://example.com/org-logo.png"]')).toBeTruthy();
    expect(document.querySelector('img[src="https://example.com/org-user-avatar.png"]')).toBeNull();
    expect(screen.queryByText(/组织账号|Organization account/)).toBeNull();
    expect(screen.queryByText('sidebar.accountSwitcher.current')).toBeNull();
    await waitFor(() => expect(syncAccounts).toHaveBeenCalledOnce());

    fireEvent.click(screen.getByRole('button', { name: /Example CorpOrganization Cindy/ }));
    await waitFor(() => expect(switchAccount).toHaveBeenCalledWith('org-key'));
    expect(confirm).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('announces the only current account and keeps it reachable without switching', async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const accounts = [...snapshot.accounts, { ...snapshot.accounts[1], accountKey: 'other-key', orgName: 'Other Corp' }];
    listAccounts.mockResolvedValue({ ...snapshot, accounts });
    syncAccounts.mockResolvedValue({ ...snapshot, accounts });
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    const current = await screen.findByRole('button', { name: /^Personal Cindy/ });
    await screen.findByRole('button', { name: /^Other Corp/ });
    await waitFor(() => expect(screen.queryByText('sidebar.accountSwitcher.syncing')).toBeNull());
    expect(screen.getAllByRole('button', { current: true })).toEqual([current]);
    expect(current.getAttribute('aria-disabled')).toBe('true');
    expect(document.querySelectorAll('[aria-disabled]')).toHaveLength(1);

    screen.getByRole('button', { name: 'sidebar.accountSwitcher.close' }).focus();
    await user.tab();
    expect(document.activeElement).toBe(current);
    await user.keyboard('{Enter} ');
    await user.click(current);
    expect(switchAccount).not.toHaveBeenCalled();
    expect(confirm).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
    await user.tab();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /^Example Corp/ }));
  });

  it('keeps the current account announced while syncing and while another account is switching', async () => {
    let finishSync = (_value: typeof snapshot) => {};
    let finishSwitch = () => {};
    syncAccounts.mockReturnValue(new Promise((resolve) => { finishSync = resolve; }));
    switchAccount.mockReturnValue(new Promise<void>((resolve) => { finishSwitch = resolve; }));
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    const current = await screen.findByRole('button', { name: /^Personal Cindy/ });
    const other = screen.getByRole('button', { name: /^Example Corp/ }) as HTMLButtonElement;
    expect(screen.getByText('sidebar.accountSwitcher.syncing')).toBeTruthy();
    expect(screen.getAllByRole('button', { current: true })).toEqual([current]);
    expect(other.disabled).toBe(false);

    fireEvent.click(other);
    await waitFor(() => expect(switchAccount).toHaveBeenCalledWith('org-key'));
    expect(other.disabled).toBe(true);
    expect(other.getAttribute('aria-current')).toBeNull();
    expect(screen.getAllByRole('button', { current: true })).toEqual([current]);
    expect((current as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(current);

    finishSync(snapshot);
    finishSwitch();
    await waitFor(() => expect(other.disabled).toBe(false));
    expect(switchAccount.mock.calls).toEqual([['org-key']]);
  });

  it('starts the full sign-in flow from the add-account action', async () => {
    const onAddAccount = vi.fn();
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={onAddAccount}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    await waitFor(() => expect(syncAccounts).toHaveBeenCalledOnce());
    fireEvent.click(screen.getByRole('button', { name: 'sidebar.accountSwitcher.addAccount' }));
    await waitFor(() => expect(onAddAccount).toHaveBeenCalledOnce());
  });

  it('keeps switching and add-account actions available during background sync', async () => {
    syncAccounts.mockReturnValueOnce(new Promise(() => {}));
    const onAddAccount = vi.fn();
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={onAddAccount}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    const switchButton = await screen.findByRole('button', {
      name: /Example CorpOrganization Cindy/,
    });
    const addButton = screen.getByRole('button', {
      name: 'sidebar.accountSwitcher.addAccount',
    });
    expect((switchButton as HTMLButtonElement).disabled).toBe(false);
    expect((addButton as HTMLButtonElement).disabled).toBe(false);

    fireEvent.click(addButton);
    await waitFor(() => expect(onAddAccount).toHaveBeenCalledOnce());
  });

  it('asks before adding an account when a task is running and stays put on cancel', async () => {
    const onAddAccount = vi.fn();
    runningSnapshot.set('running-session', { isRunning: true });
    confirm.mockResolvedValue(false);
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={onAddAccount}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'sidebar.accountSwitcher.addAccount',
      }),
    );

    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(onAddAccount).not.toHaveBeenCalled();
  });

  it('starts adding an account only after confirming interruption of running tasks', async () => {
    const onAddAccount = vi.fn();
    runningSnapshot.set('running-session', { isRunning: true });
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={onAddAccount}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(
      await screen.findByRole('button', {
        name: 'sidebar.accountSwitcher.addAccount',
      }),
    );

    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(onAddAccount).toHaveBeenCalledOnce());
  });

  it('asks before switching when a task is running and keeps the account dialog open on cancel', async () => {
    const onOpenChange = vi.fn();
    runningSnapshot.set('running-session', { isRunning: true });
    confirm.mockResolvedValue(false);
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));

    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith({
        title: 'sidebar.accountSwitcher.runningTaskTitle',
        description: 'sidebar.accountSwitcher.runningTaskDescription',
        confirmText: 'sidebar.accountSwitcher.runningTaskConfirm',
        cancelText: 'logic.confirm.cancel',
        confirmVariant: 'destructive',
      }),
    );
    expect(switchAccount).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('switches only after the user confirms interruption of running tasks', async () => {
    const onOpenChange = vi.fn();
    runningSnapshot.set('running-session', { isRunning: true });
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));

    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    await waitFor(() => expect(switchAccount).toHaveBeenCalledWith('org-key'));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('warns that active schedules pause before switching and stays put on cancel', async () => {
    const onOpenChange = vi.fn();
    schedules.push({ status: 'active' }, { status: 'active' }, { status: 'paused' }, { status: 'active', source: 'bot' });
    confirm.mockResolvedValue(false);
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));

    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith({
        title: 'sidebar.accountSwitcher.scheduleTitle',
        description: 'sidebar.accountSwitcher.scheduleDescription:2',
        confirmText: 'sidebar.accountSwitcher.scheduleConfirm',
        cancelText: 'logic.confirm.cancel',
      }),
    );
    expect(switchAccount).not.toHaveBeenCalled();
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it('folds the schedule pause into the running-task warning and asks only once', async () => {
    runningSnapshot.set('running-session', { isRunning: true });
    schedules.push({ status: 'active' });
    switchAccount
      .mockRejectedValueOnce(Object.assign(new Error('[RUNNING_TURNS_CONFIRMATION_REQUIRED] busy'), { code: 'RUNNING_TURNS_CONFIRMATION_REQUIRED' }))
      .mockResolvedValueOnce(undefined);
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));

    await waitFor(() => expect(switchAccount).toHaveBeenCalledWith('org-key', { interruptConfirmed: true }));
    expect(confirm).toHaveBeenCalledOnce();
    expect(confirm.mock.calls[0]![0]).toMatchObject({
      title: 'sidebar.accountSwitcher.runningTaskTitle',
      description: 'sidebar.accountSwitcher.runningTaskWithSchedulesDescription:1',
      confirmVariant: 'destructive',
    });
  });

  it('uses a continue button for the schedule notice before adding an account', async () => {
    const onAddAccount = vi.fn();
    schedules.push({ status: 'active' });
    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={onAddAccount}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: 'sidebar.accountSwitcher.addAccount' }));

    await waitFor(() => expect(onAddAccount).toHaveBeenCalledOnce());
    expect(confirm.mock.calls[0]![0]).toMatchObject({ confirmText: 'sidebar.accountSwitcher.scheduleContinue' });
  });

  it('releases the switching state after success so the dialog can be used again', async () => {
    function Harness() {
      const [open, setOpen] = useState(true);
      return (
        <>
          <button type="button" onClick={() => setOpen(true)}>
            reopen
          </button>
          <AccountSwitcherDialog
            open={open}
            onOpenChange={setOpen}
            onAddAccount={vi.fn()}
            triggerRef={createRef<HTMLButtonElement>()}
          />
        </>
      );
    }

    render(<Harness />);

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    fireEvent.click(screen.getByRole('button', { name: 'reopen' }));

    const switchButton = await screen.findByRole('button', {
      name: /Example CorpOrganization Cindy/,
    });
    expect((switchButton as HTMLButtonElement).disabled).toBe(false);
    expect(
      (screen.getByRole('button', {
        name: 'sidebar.accountSwitcher.addAccount',
      }) as HTMLButtonElement).disabled,
    ).toBe(false);
  });

  it('prompts existing confirmation dialog and retries with interruptConfirmed when Host reports RUNNING_TURNS_CONFIRMATION_REQUIRED', async () => {
    const onOpenChange = vi.fn();
    switchAccount
      .mockRejectedValueOnce(
        new Error("Error invoking remote method 'auth:accounts:switch': Error: [RUNNING_TURNS_CONFIRMATION_REQUIRED] RUNNING_TURNS_CONFIRMATION_REQUIRED"),
      )
      .mockResolvedValueOnce(undefined);
    confirm.mockResolvedValueOnce(true);

    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));

    await waitFor(() =>
      expect(confirm).toHaveBeenCalledWith({
        title: 'sidebar.accountSwitcher.runningTaskTitle',
        description: 'sidebar.accountSwitcher.runningTaskDescription',
        confirmText: 'sidebar.accountSwitcher.runningTaskConfirm',
        cancelText: 'logic.confirm.cancel',
        confirmVariant: 'destructive',
      }),
    );
    await waitFor(() =>
      expect(switchAccount).toHaveBeenNthCalledWith(2, 'org-key', { interruptConfirmed: true }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(toastError).not.toHaveBeenCalled();
  });

  it('cancels silently without error toast when user declines Host RUNNING_TURNS_CONFIRMATION_REQUIRED prompt', async () => {
    const onOpenChange = vi.fn();
    switchAccount.mockRejectedValueOnce(
      new Error("Error invoking remote method 'auth:accounts:switch': Error: [RUNNING_TURNS_CONFIRMATION_REQUIRED] RUNNING_TURNS_CONFIRMATION_REQUIRED"),
    );
    confirm.mockResolvedValueOnce(false);

    render(
      <AccountSwitcherDialog
        open
        onOpenChange={onOpenChange}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));
    await waitFor(() => expect(confirm).toHaveBeenCalledOnce());
    expect(switchAccount).toHaveBeenCalledTimes(1);
    expect(onOpenChange).not.toHaveBeenCalled();
    expect(toastError).not.toHaveBeenCalled();
  });

  it('surfaces the shared desktop-hold notice when Host refuses switch with HOST_PROFILE_IN_USE_BY_DESKTOP', async () => {
    switchAccount.mockRejectedValueOnce(
      new Error("Error invoking remote method 'auth:accounts:switch': Error: [PRECONDITION_FAILED] HOST_PROFILE_IN_USE_BY_DESKTOP"),
    );

    render(
      <AccountSwitcherDialog
        open
        onOpenChange={vi.fn()}
        onAddAccount={vi.fn()}
        triggerRef={createRef<HTMLButtonElement>()}
      />,
    );

    fireEvent.click(await screen.findByRole('button', { name: /Example CorpOrganization Cindy/ }));
    await waitFor(() =>
      expect(toastError).toHaveBeenCalledWith('logic.errors.hostProfileInUseByDesktopRetry'),
    );
  });
});
