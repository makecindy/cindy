// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: translate }) }));
const translate = (key: string) => key;

import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { getDataOwnerGeneration, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { FolderPickerPopover } from '../FolderPickerPopover';
import { RepositoryTrustHost } from '../RepositoryTrustHost';

const invoke = vi.fn();

beforeEach(() => {
  invoke.mockReset().mockResolvedValueOnce({ status: 'confirm', repository: '/mnt/shared' }).mockResolvedValue({ status: 'trusted' });
  (window as unknown as { electronAPI?: unknown }).electronAPI = { worktreeRepositoryTrust: invoke };
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

async function chooseFolder() {
  const onSelect = vi.fn();
  render(
    <ConfirmDialogProvider>
      <RepositoryTrustHost />
      <FolderPickerPopover open onOpenChange={vi.fn()} onSelect={onSelect}
        projectOptions={[{ path: '/mnt/shared/app', name: 'app', description: '/mnt/shared/app' }]}>
        <button type="button">trigger</button>
      </FolderPickerPopover>
    </ConfirmDialogProvider>,
  );
  await act(async () => { fireEvent.click(screen.getByText('app')); });
  await screen.findByText('newChat.repositoryTrust.title');
  return onSelect;
}

it('shows the repository path, focuses the safe choice and still opens the folder when declined', async () => {
  const onSelect = await chooseFolder();
  expect(screen.getByText('/mnt/shared')).toBeTruthy();
  expect(screen.getByText('newChat.repositoryTrust.effect')).toBeTruthy();
  expect(onSelect).not.toHaveBeenCalled();
  const decline = screen.getByText('newChat.repositoryTrust.decline').closest('button')!;
  await waitFor(() => expect(document.activeElement).toBe(decline));
  await act(async () => { fireEvent.click(decline); });
  await waitFor(() => expect(onSelect).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenCalledOnce();
});

it('saves the shown repository and then opens the folder when trusted', async () => {
  const onSelect = await chooseFolder();
  await act(async () => { fireEvent.click(screen.getByText('newChat.repositoryTrust.confirm')); });
  await waitFor(() => expect(onSelect).toHaveBeenCalledOnce());
  expect(invoke).toHaveBeenLastCalledWith({ cwd: '/mnt/shared/app', confirmedRepository: '/mnt/shared' });
});

it('does not open the folder when the account changed while asking', async () => {
  const onSelect = await chooseFolder();
  act(() => setDataOwnerGeneration(getDataOwnerGeneration().dataOwnerId));
  await act(async () => { fireEvent.click(screen.getByText('newChat.repositoryTrust.decline')); });
  await act(async () => { await Promise.resolve(); });
  expect(onSelect).not.toHaveBeenCalled();
});
