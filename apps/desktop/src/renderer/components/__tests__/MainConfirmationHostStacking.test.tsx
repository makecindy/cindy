// @vitest-environment jsdom
import * as AlertDialog from '@radix-ui/react-alert-dialog';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainConfirmationChoice, MainConfirmationRequest } from '../../../shared/mainConfirmation';
import { ConfirmDialogProvider } from '../ui/confirm-dialog-provider';
import { MainConfirmationHost } from '../MainConfirmationHost';
import { Z_INDEX_LAYERS } from '@/styles/generated/token-mappings';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/scrollbarAutoHide', () => ({
  flashScrollbar: () => {},
}));

let onRequestListener: ((request: MainConfirmationRequest) => void) | null = null;
let answerSpy: ReturnType<typeof vi.fn<(requestId: string, choice: MainConfirmationChoice) => Promise<boolean>>>;
let notifyReadySpy: ReturnType<typeof vi.fn<(ready: boolean) => void>>;

beforeEach(() => {
  onRequestListener = null;
  answerSpy = vi.fn(async () => true);
  notifyReadySpy = vi.fn();
  (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI = {
    mainConfirmation: {
      onRequest: (cb: (request: MainConfirmationRequest) => void) => {
        onRequestListener = cb;
        return () => {
          onRequestListener = null;
        };
      },
      onDismissed: () => () => {},
      answer: answerSpy,
      notifyReady: notifyReadySpy,
    },
  };
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
});

describe('MainConfirmationHost stacking above modal-nested dialogs', () => {
  it('renders main confirmation above an open modal-nested execution overlay and allows confirming', async () => {
    render(
      <ConfirmDialogProvider>
        <AlertDialog.Root open>
          <AlertDialog.Portal>
            <AlertDialog.Overlay
              data-testid="nested-overlay"
              style={{ zIndex: Z_INDEX_LAYERS['modal-nested'] }}
            >
              <AlertDialog.Content style={{ zIndex: Z_INDEX_LAYERS['modal-nested'] }}>
                <AlertDialog.Title>数据库清理执行中</AlertDialog.Title>
              </AlertDialog.Content>
            </AlertDialog.Overlay>
          </AlertDialog.Portal>
        </AlertDialog.Root>
        <MainConfirmationHost />
      </ConfirmDialogProvider>,
    );

    expect(notifyReadySpy).toHaveBeenCalledWith(true);

    act(() => {
      onRequestListener!({
        requestId: 'db-slim-1',
        title: '确认不备份直接瘦身并重启',
        message: '确认不备份直接瘦身并重启',
        detail: '当前未开启备份，重启后将直接清理历史记录。',
        confirmText: '立即重启并清理',
        cancelText: '取消',
        confirmVariant: 'destructive',
      });
    });

    const mainConfirmDialog = await screen.findByRole('alertdialog');
    const allDialogs = screen.getAllByRole('alertdialog', { hidden: true });
    const nestedDialog = allDialogs.find((node) => within(node).queryByText('数据库清理执行中'));

    expect(within(mainConfirmDialog).getByText('确认不备份直接瘦身并重启')).toBeTruthy();
    expect(nestedDialog).toBeDefined();
    expect(Number(mainConfirmDialog.style.zIndex)).toBe(Z_INDEX_LAYERS['modal-blocking']);
    expect(Number(mainConfirmDialog.style.zIndex)).toBeGreaterThan(
      Number(nestedDialog!.style.zIndex),
    );

    const cancelButton = within(mainConfirmDialog).getByRole('button', { name: '取消' });
    await waitFor(() => expect(document.activeElement).toBe(cancelButton));

    fireEvent.click(within(mainConfirmDialog).getByRole('button', { name: '立即重启并清理' }));
    await waitFor(() => expect(answerSpy).toHaveBeenCalledWith('db-slim-1', 'confirm'));
  });
});
