// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { NewProjectFromTaskDialog } from '../NewProjectFromTaskDialog';

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});
vi.mock('@/lib/makerChatStore', () => ({
  makerChatStore: { getRunningSnapshot: () => new Map([['task', { isRunning: true }]]) },
}));

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('replaces the raised project form with the running-task question and restores the draft on cancel', async () => {
  const create = vi.fn();
  vi.stubGlobal('electronAPI', {
    createProjectFromTask: {
      prepare: vi.fn().mockResolvedValue({
        suggestedName: 'Suggested',
        root: { path: '/projects', source: 'setting', exists: true },
        movesFiles: false,
      }),
      create,
    },
  });
  const onOpenChange = vi.fn();
  render(
    <ConfirmDialogProvider>
      <NewProjectFromTaskDialog task={{ id: 'task' }} onOpenChange={onOpenChange} onCreated={vi.fn()} />
    </ConfirmDialogProvider>,
  );
  await screen.findByDisplayValue('Suggested');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'My project' } });
  fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.newProjectDialog.create' }));
  const question = await screen.findByRole('alertdialog');
  expect(screen.queryByRole('dialog', { hidden: true })).toBeNull();
  expect(within(question).getByRole('button', { name: 'taskMove.running.wait' })).toBeTruthy();
  fireEvent.keyDown(question, { key: 'Escape' });
  expect(await screen.findByDisplayValue('My project')).toBeTruthy();
  expect(create).not.toHaveBeenCalled();
  expect(onOpenChange).not.toHaveBeenCalled();
});
