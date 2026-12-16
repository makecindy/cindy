// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  runBotLifecycleAction: vi.fn(async () => ({ status: 'deleted' })),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('../botStore', () => ({ runBotLifecycleAction: mocks.runBotLifecycleAction }));

import { BotDeleteDialog } from '../BotDeleteDialog';

afterEach(() => {
  cleanup();
  mocks.runBotLifecycleAction.mockClear();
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
