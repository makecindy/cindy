// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runBotLifecycleAction: vi.fn(async (): Promise<{ status: string; warnings?: string[] }> => ({ status: 'deleted' })),
  toastInfo: vi.fn(),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      key === 'commonUi.listSeparator'
        ? ', '
        : opts && 'names' in opts
          ? `${key}:${String(opts.names)}`
          : key,
  }),
}));
vi.mock('../botStore', () => ({ runBotLifecycleAction: mocks.runBotLifecycleAction }));
vi.mock('@/lib/toast', () => ({ toast: { info: mocks.toastInfo } }));

import { BotDeleteDialog } from '../BotDeleteDialog';
import { BotSettingsTargetContext, type BotSettingsTarget } from '../botSettingsTarget';

afterEach(() => {
  cleanup();
  mocks.runBotLifecycleAction.mockClear();
  mocks.toastInfo.mockClear();
});

describe('BotDeleteDialog', () => {
  it('purges local project and worktrees by default without requiring a typed name', async () => {
    const onOpenChange = vi.fn();
    const onDeleted = vi.fn();
    render(
      <BotDeleteDialog
        bot={{ id: 'bot-1', name: 'Filo' } as never}
        onOpenChange={onOpenChange}
        onDeleted={onDeleted}
      />,
    );

    expect(screen.queryByRole('textbox')).toBeNull();
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
    expect(checkbox.checked).toBe(false);
    expect(screen.getByText('bots.lifecycle.deleteDescription')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() =>
      expect(mocks.runBotLifecycleAction).toHaveBeenCalledWith({
        botId: 'bot-1',
        action: 'delete',
        confirmName: 'Filo',
        keepLocalProject: false,
        keepTaskHistory: false,
        worktreeDisposition: 'recycle',
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onDeleted).toHaveBeenCalledWith('bot-1');
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });

  it('shows the local-only receipt after deleting a shadowed or non-home local copy', async () => {
    mocks.runBotLifecycleAction.mockResolvedValueOnce({
      status: 'deleted', warnings: ['COMPANION_LOCAL_COPY_DELETED'],
    });
    const onDeleted = vi.fn();
    render(
      <BotDeleteDialog
        bot={{ id: 'bot-1', name: 'Filo' } as never}
        onOpenChange={vi.fn()}
        onDeleted={onDeleted}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('bot-1'));
    expect(mocks.toastInfo).toHaveBeenCalledWith('bots.lifecycle.localCopyDeleted', { duration: 8000 });
  });

  it('does not show the local-only receipt when targeting a remote computer', async () => {
    const run = vi.fn(async () => ({ status: 'deleted' as const, warnings: ['COMPANION_LOCAL_COPY_DELETED'] }));
    const onDeleted = vi.fn();
    render(
      <BotSettingsTargetContext.Provider value={{ kind: 'remote', lifecycle: { run } } as unknown as BotSettingsTarget}>
        <BotDeleteDialog
          bot={{ id: 'bot-1', name: 'Filo' } as never}
          onOpenChange={vi.fn()}
          onDeleted={onDeleted}
        />
      </BotSettingsTargetContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('bot-1'));
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });

  it('hides keepLocalProject checkbox when remote host does not advertise keepLocalProject support, and shows it when advertised', async () => {
    const run = vi.fn(async () => ({ status: 'deleted' as const }));
    const { rerender } = render(
      <BotSettingsTargetContext.Provider
        value={{ kind: 'remote', lifecycle: { supportsKeepLocalProject: false, run } } as unknown as BotSettingsTarget}
      >
        <BotDeleteDialog bot={{ id: 'bot-1', name: 'Filo' } as never} onOpenChange={vi.fn()} onDeleted={vi.fn()} />
      </BotSettingsTargetContext.Provider>,
    );
    expect(screen.queryByRole('checkbox')).toBeNull();

    rerender(
      <BotSettingsTargetContext.Provider
        value={{ kind: 'remote', lifecycle: { supportsKeepLocalProject: true, run } } as unknown as BotSettingsTarget}
      >
        <BotDeleteDialog bot={{ id: 'bot-1', name: 'Filo' } as never} onOpenChange={vi.fn()} onDeleted={vi.fn()} />
      </BotSettingsTargetContext.Provider>,
    );
    const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
    fireEvent.click(checkbox);
    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));
    await waitFor(() =>
      expect(run).toHaveBeenCalledWith(expect.objectContaining({ action: 'delete', keepLocalProject: true })),
    );
  });

  it('notifies which original-app automations were not restored after deletion', async () => {
    mocks.runBotLifecycleAction.mockResolvedValueOnce({
      status: 'deleted',
      warnings: [
        'IMPORTED_AUTOMATION_RESTORE_SKIPPED:Daily Digest',
        'IMPORTED_AUTOMATION_RESTORE_SKIPPED:Weekly Sync',
      ],
    });
    const onDeleted = vi.fn();
    render(
      <BotDeleteDialog
        bot={{ id: 'bot-1', name: 'Filo' } as never}
        onOpenChange={vi.fn()}
        onDeleted={onDeleted}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('bot-1'));
    expect(mocks.toastInfo).toHaveBeenCalledWith(
      'bots.lifecycle.importedAutomationsNotRestored:Daily Digest, Weekly Sync',
      { duration: 8000 },
    );
  });

  it('notifies un-restored original-app automations when deleting on a remote computer', async () => {
    const run = vi.fn(async () => ({
      status: 'deleted' as const,
      warnings: ['IMPORTED_AUTOMATION_RESTORE_SKIPPED:Nightly Audit'],
    }));
    const onDeleted = vi.fn();
    render(
      <BotSettingsTargetContext.Provider value={{ kind: 'remote', lifecycle: { run } } as unknown as BotSettingsTarget}>
        <BotDeleteDialog
          bot={{ id: 'bot-1', name: 'Filo' } as never}
          onOpenChange={vi.fn()}
          onDeleted={onDeleted}
        />
      </BotSettingsTargetContext.Provider>,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() => expect(onDeleted).toHaveBeenCalledWith('bot-1'));
    expect(mocks.toastInfo).toHaveBeenCalledWith(
      'bots.lifecycle.importedAutomationsNotRestored:Nightly Audit',
      { duration: 8000 },
    );
  });

  it('updates description and passes keepLocalProject when the checkbox is checked', async () => {
    const onOpenChange = vi.fn();
    const onDeleted = vi.fn();
    render(
      <BotDeleteDialog
        bot={{ id: 'bot-1', name: 'Filo' } as never}
        onOpenChange={onOpenChange}
        onDeleted={onDeleted}
      />,
    );

    const checkbox = screen.getByRole('checkbox') as HTMLInputElement;
    fireEvent.click(checkbox);
    expect(checkbox.checked).toBe(true);
    expect(screen.getByText('bots.lifecycle.deleteDescriptionKeepProject')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() =>
      expect(mocks.runBotLifecycleAction).toHaveBeenCalledWith({
        botId: 'bot-1',
        action: 'delete',
        confirmName: 'Filo',
        keepLocalProject: true,
        keepTaskHistory: true,
        worktreeDisposition: 'retain',
      }),
    );
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onDeleted).toHaveBeenCalledWith('bot-1');
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });

  it('supports offline deletion with custom deleteAction and offline copy', async () => {
    const onOpenChange = vi.fn();
    const onDeleted = vi.fn();
    const deleteAction = vi.fn(async () => undefined);
    render(
      <BotDeleteDialog
        bot={{ id: 'bot-1', name: 'Filo' }}
        offline
        deleteAction={deleteAction}
        onOpenChange={onOpenChange}
        onDeleted={onDeleted}
      />,
    );

    expect(screen.getByText('bots.lifecycle.deleteOfflineDescription')).toBeTruthy();
    fireEvent.click(screen.getByRole('checkbox'));
    expect(screen.getByText('bots.lifecycle.deleteOfflineDescriptionKeepProject')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    await waitFor(() => expect(deleteAction).toHaveBeenCalledWith({ keepLocalProject: true }));
    expect(mocks.runBotLifecycleAction).not.toHaveBeenCalled();
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onDeleted).toHaveBeenCalledWith('bot-1');
    expect(mocks.toastInfo).not.toHaveBeenCalled();
  });

  it('stays open and reports a failed delete', async () => {
    mocks.runBotLifecycleAction.mockRejectedValueOnce(new Error('boom'));
    const onOpenChange = vi.fn();
    const onDeleted = vi.fn();
    render(
      <BotDeleteDialog
        bot={{ id: 'bot-1', name: 'Filo' } as never}
        onOpenChange={onOpenChange}
        onDeleted={onDeleted}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'bots.lifecycle.delete' }));

    expect((await screen.findByRole('alert')).textContent).toBe('bots.lifecycle.deleteFailed');
    expect(onOpenChange).not.toHaveBeenCalledWith(false);
    expect(onDeleted).not.toHaveBeenCalled();
    expect(screen.getByRole('alertdialog')).toBeTruthy();
  });
});
