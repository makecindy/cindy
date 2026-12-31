// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { MainConfirmationChoice, MainConfirmationRequest } from '../../../shared/mainConfirmation';

const dialogMock = vi.hoisted(() => ({
  confirm: vi.fn(),
  confirmThree: vi.fn(),
}));

vi.mock('../ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({
    confirm: dialogMock.confirm,
    confirmThree: dialogMock.confirmThree,
  }),
}));

import { getToastSnapshot } from '@/lib/toast';
import { MainConfirmationHost } from '../MainConfirmationHost';

let onRequestListener: ((request: MainConfirmationRequest) => void) | null = null;
let onDismissedListener: ((requestId: string) => void) | null = null;
let answerSpy: ReturnType<typeof vi.fn<(requestId: string, choice: MainConfirmationChoice) => Promise<boolean>>>;
let notifyReadySpy: ReturnType<typeof vi.fn<(ready: boolean) => void>>;

beforeEach(() => {
  dialogMock.confirm.mockReset();
  dialogMock.confirmThree.mockReset();
  onRequestListener = null;
  onDismissedListener = null;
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
      onDismissed: (cb: (requestId: string) => void) => {
        onDismissedListener = cb;
        return () => {
          onDismissedListener = null;
        };
      },
      answer: answerSpy,
      notifyReady: notifyReadySpy,
    },
  };
});

afterEach(() => {
  cleanup();
  delete (window as unknown as { electronAPI?: Record<string, unknown> }).electronAPI;
});

describe('MainConfirmationHost', () => {
  it('shows a notice that goes away by itself without opening a dialog or answering', async () => {
    vi.useFakeTimers();
    render(<MainConfirmationHost />);
    act(() => onRequestListener!({ requestId: 'req-notice', title: 'Not switched this time', notice: true }));
    expect(getToastSnapshot()).toEqual([expect.objectContaining({ variant: 'info', message: 'Not switched this time' })]);
    act(() => vi.advanceTimersByTime(5_000));
    expect(getToastSnapshot()).toHaveLength(1);
    act(() => vi.advanceTimersByTime(6_000));
    expect(getToastSnapshot()).toEqual([]);
    expect(dialogMock.confirm).not.toHaveBeenCalled();
    expect(answerSpy).not.toHaveBeenCalled();
    vi.useRealTimers();
  });

  it('routes two-button confirmations with cancel focus and deduplicates identical title/message', async () => {
    dialogMock.confirm.mockResolvedValueOnce(true);
    render(<MainConfirmationHost />);

    await act(async () => {
      onRequestListener!({
        requestId: 'req-1',
        title: 'Uninstall skill?',
        message: 'Uninstall skill?',
        detail: '/skills/demo',
        confirmText: 'Uninstall',
        cancelText: 'Cancel',
        confirmVariant: 'destructive',
      });
    });

    expect(dialogMock.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Uninstall skill?',
        description: undefined,
        describeContent: true,
        confirmText: 'Uninstall',
        cancelText: 'Cancel',
        confirmVariant: 'destructive',
        autoFocusConfirm: false,
        blocking: true,
      }),
      expect.any(AbortSignal),
    );
    expect(notifyReadySpy).toHaveBeenCalledWith(true);
    expect(answerSpy).toHaveBeenCalledWith('req-1', 'confirm');
  });

  it('routes three-button confirmations through confirmThree', async () => {
    dialogMock.confirmThree.mockResolvedValueOnce('tertiary');
    render(<MainConfirmationHost />);

    await act(async () => {
      onRequestListener!({
        requestId: 'req-3',
        title: 'Choose review workspace',
        message: 'Directory has no git changes',
        detail: '/repo/main',
        confirmText: 'Choose folder',
        tertiaryText: 'Review current',
        cancelText: 'Cancel',
      });
    });

    expect(dialogMock.confirmThree).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Choose review workspace',
        description: 'Directory has no git changes',
        confirmText: 'Choose folder',
        tertiaryText: 'Review current',
        cancelText: 'Cancel',
        autoFocusConfirm: false,
      }),
      expect.any(AbortSignal),
    );
    expect(answerSpy).toHaveBeenCalledWith('req-3', 'tertiary');
  });

  it('aborts open dialog on dismiss without sending a late answer and cancels pending requests on unmount', async () => {
    const signals: AbortSignal[] = [];
    dialogMock.confirm.mockImplementation((_opts: unknown, signal?: AbortSignal) => {
      if (signal) signals.push(signal);
      return new Promise<boolean>((resolve) => {
        signal?.addEventListener('abort', () => resolve(false), { once: true });
      });
    });

    const view = render(<MainConfirmationHost />);

    await act(async () => {
      onRequestListener!({ requestId: 'req-dismiss', title: 'First', message: 'First' });
      onRequestListener!({ requestId: 'req-dismiss', title: 'Duplicate', message: 'Duplicate' });
    });
    expect(dialogMock.confirm).toHaveBeenCalledTimes(1);

    await act(async () => {
      onDismissedListener!('req-dismiss');
    });
    expect(signals[0].aborted).toBe(true);
    expect(answerSpy).not.toHaveBeenCalled();

    await act(async () => {
      onRequestListener!({ requestId: 'req-unmount', title: 'Second', message: 'Second' });
    });
    view.unmount();
    expect(signals[1].aborted).toBe(true);
    expect(notifyReadySpy).toHaveBeenLastCalledWith(false);
    expect(answerSpy).toHaveBeenCalledWith('req-unmount', 'cancel');
  });

  it('preserves multiline message formatting and ignores malformed payloads', async () => {
    dialogMock.confirm.mockResolvedValueOnce(false);
    render(<MainConfirmationHost />);

    await act(async () => {
      onRequestListener!(null as unknown as MainConfirmationRequest);
      onRequestListener!({ requestId: 123, title: 'Bad id' } as unknown as MainConfirmationRequest);
      onRequestListener!({ requestId: 'bad-title', title: null } as unknown as MainConfirmationRequest);
    });
    expect(dialogMock.confirm).not.toHaveBeenCalled();
    expect(dialogMock.confirmThree).not.toHaveBeenCalled();
    expect(answerSpy).not.toHaveBeenCalled();

    await act(async () => {
      onRequestListener!({
        requestId: 'req-multiline',
        title: 'Host key changed',
        message: 'SHA256:old\n→ SHA256:new',
        detail: 'Verify host key',
        confirmText: 'Trust',
        cancelText: 'Cancel',
        confirmVariant: 'destructive',
      });
    });

    expect(dialogMock.confirm).toHaveBeenCalledWith(
      expect.objectContaining({
        title: 'Host key changed',
        description: 'SHA256:old\n→ SHA256:new',
        textClassName: 'whitespace-pre-line [overflow-wrap:anywhere]',
        autoFocusConfirm: false,
      }),
      expect.any(AbortSignal),
    );
    expect(answerSpy).toHaveBeenCalledWith('req-multiline', 'cancel');
  });
});
