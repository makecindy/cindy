// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EventEmitter } from 'node:events';
import { DEVICE_LINK_PUSH, type RemoteControlConsentPrompt } from '../../../shared/deviceLinkIpc';
import { createRemoteControlConsentSubscriptions } from '../../../preload/remoteControlConsentSubscriptions';
import { ConfirmDialogProvider } from '../ui/confirm-dialog-provider';
import { RemoteControlConsentHost } from '../RemoteControlConsentHost';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

describe('RemoteControlConsentHost', () => {
  let pushRequest: ((request: RemoteControlConsentPrompt) => void) | undefined;
  let pushDismissed: ((requestId: string) => void) | undefined;
  const answer = vi.fn();

  beforeEach(() => {
    pushRequest = undefined;
    pushDismissed = undefined;
    answer.mockReset().mockResolvedValue(true);
    const ipc = new EventEmitter();
    const subscriptions = createRemoteControlConsentSubscriptions(ipc);
    pushRequest = request => { ipc.emit(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_REQUEST, {}, request); };
    pushDismissed = id => { ipc.emit(DEVICE_LINK_PUSH.REMOTE_CONTROL_CONSENT_DISMISSED, {}, id); };
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      deviceLink: {
        onRemoteControlConsentRequest: subscriptions.onRequest,
        onRemoteControlConsentDismissed: subscriptions.onDismissed,
        answerRemoteControlConsent: answer,
      },
    };
  });

  afterEach(() => {
    cleanup();
    delete (window as unknown as { electronAPI?: unknown }).electronAPI;
  });

  function sample(overrides: Partial<RemoteControlConsentPrompt> = {}): RemoteControlConsentPrompt {
    return {
      requestId: 'req-1',
      title: '允许远程控制这台电脑？',
      detail: '请求来自「A-AAA-202603-22」\n用途：验证 PR #16694\n\n开启后持续有效。',
      confirmText: '开启远程控制',
      cancelText: '暂不开启',
      ...overrides,
    };
  }

  it('shows Cindy ConfirmDialog with main-owned copy and submits approval on confirm click', async () => {
    render(
      <ConfirmDialogProvider>
        <RemoteControlConsentHost />
      </ConfirmDialogProvider>,
    );
    await act(async () => {
      pushRequest?.(sample());
    });
    expect(screen.getByText('允许远程控制这台电脑？')).toBeTruthy();
    expect(screen.getByText(/A-AAA-202603-22/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: '开启远程控制' }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith('req-1', true));
  });

  it('shows a request received before the environment guard mounts the host and still requires a click', async () => {
    pushRequest?.(sample());
    expect(answer).not.toHaveBeenCalled();
    render(<ConfirmDialogProvider><RemoteControlConsentHost /></ConfirmDialogProvider>);
    expect(await screen.findByText('允许远程控制这台电脑？')).toBeTruthy();
    expect(answer).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: '开启远程控制' }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith('req-1', true));
  });

  it('never shows a request cancelled while the host was waiting for initialization', () => {
    pushRequest?.(sample());
    pushDismissed?.('req-1');
    render(<ConfirmDialogProvider><RemoteControlConsentHost /></ConfirmDialogProvider>);
    expect(screen.queryByRole('alertdialog')).toBeNull();
    expect(answer).not.toHaveBeenCalled();
  });

  it('submits false when user declines and deduplicates repeated request IDs', async () => {
    render(
      <ConfirmDialogProvider>
        <RemoteControlConsentHost />
      </ConfirmDialogProvider>,
    );
    await act(async () => {
      pushRequest?.(sample({ requestId: 'req-decline' }));
      pushRequest?.(sample({ requestId: 'req-decline' }));
    });
    fireEvent.click(screen.getByRole('button', { name: '暂不开启' }));
    await waitFor(() => expect(answer).toHaveBeenCalledExactlyOnceWith('req-decline', false));
  });

  it('dismisses the open dialog without sending an answer when main cancels it', async () => {
    render(
      <ConfirmDialogProvider>
        <RemoteControlConsentHost />
      </ConfirmDialogProvider>,
    );
    await act(async () => {
      pushRequest?.(sample({ requestId: 'req-expire' }));
    });
    expect(screen.getByText('允许远程控制这台电脑？')).toBeTruthy();
    await act(async () => {
      pushDismissed?.('req-expire');
    });
    await waitFor(() => expect(screen.queryByRole('alertdialog')).toBeNull());
    expect(answer).not.toHaveBeenCalled();
  });

  it('ignores malformed payloads and rejects pending prompts on unmount', async () => {
    const view = render(
      <ConfirmDialogProvider>
        <RemoteControlConsentHost />
      </ConfirmDialogProvider>,
    );
    await act(async () => {
      pushRequest?.({ requestId: 'bad' } as unknown as RemoteControlConsentPrompt);
    });
    expect(screen.queryByRole('alertdialog')).toBeNull();
    await act(async () => {
      pushRequest?.(sample({ requestId: 'req-unmount' }));
    });
    expect(screen.getByRole('alertdialog')).toBeTruthy();
    view.unmount();
    expect(answer).toHaveBeenCalledWith('req-unmount', false);
  });
});
