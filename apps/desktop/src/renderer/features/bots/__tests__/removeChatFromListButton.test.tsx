// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  confirm: vi.fn(),
  manage: vi.fn(),
  refresh: vi.fn(),
  toastError: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: mocks.confirm }),
}));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => ({ dataOwnerId: 'owner', generation: 1 }),
  isDataOwnerGenerationCurrent: (owner: { generation: number }) => owner.generation === 1,
}));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toastError } }));
vi.mock('../botGroupStore', () => ({ refreshBotGroups: mocks.refresh }));

import { RemoveChatFromListButton } from '../RemoveChatFromListButton';

beforeEach(() => {
  mocks.confirm.mockReset().mockResolvedValue(true);
  mocks.manage.mockReset().mockResolvedValue({ ok: true });
  mocks.refresh.mockReset();
  mocks.toastError.mockReset();
  Object.defineProperty(window, 'electronAPI', {
    configurable: true,
    writable: true,
    value: { maker: { chatServer: { manage: mocks.manage } } },
  });
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

it('labels removing an unavailable group from every device and confirms that scope', async () => {
  const onRemoved = vi.fn();
  render(<RemoveChatFromListButton groupId="g1" onRemoved={onRemoved} />);

  const button = screen.getByRole('button', { name: 'bots.groupChat.lifecycle.hideOnAllDevices' });
  expect(screen.queryByRole('button', { name: 'bots.groupChat.lifecycle.hide' })).toBeNull();
  fireEvent.click(button);
  await waitFor(() => expect(mocks.manage).toHaveBeenCalledWith({ groupId: 'g1', action: { type: 'hide' } }));
  expect(mocks.confirm).toHaveBeenCalledWith(expect.objectContaining({
    title: 'bots.groupChat.lifecycle.hideOnAllDevices',
    confirmText: 'bots.groupChat.lifecycle.hideOnAllDevices',
    description: 'bots.groupChat.lifecycle.hideNote',
  }));
  expect(mocks.refresh).toHaveBeenCalledOnce();
  expect(onRemoved).toHaveBeenCalledOnce();
});
