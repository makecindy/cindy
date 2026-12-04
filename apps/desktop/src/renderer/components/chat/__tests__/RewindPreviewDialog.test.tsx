// @vitest-environment jsdom

import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  rewindPreview: vi.fn(),
  rewindCommit: vi.fn(),
}));

vi.mock('react-i18next', () => {
  const t = (key: string) => key;
  return { useTranslation: () => ({ t }) };
});

vi.mock('@radix-ui/react-alert-dialog', () => ({
  Root: ({ open, children }: { open: boolean; children: ReactNode }) =>
    open ? <>{children}</> : null,
  Portal: ({ children }: { children: ReactNode }) => <>{children}</>,
  Overlay: () => <div data-testid="overlay" />,
  Content: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Title: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Description: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  Cancel: ({ children }: { children: ReactNode }) => <>{children}</>,
}));

vi.mock('@/lib/sessionService', () => ({
  rewindPreview: mocks.rewindPreview,
  rewindCommit: mocks.rewindCommit,
}));

vi.mock('@/components/ui/spinner', () => ({
  Spinner: () => <span data-testid="spinner" />,
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tooltip: {
    Root: ({ children }: { children: ReactNode }) => <>{children}</>,
    Trigger: ({ children }: { children: ReactNode }) => <>{children}</>,
    Content: ({ children }: { children: ReactNode }) => <>{children}</>,
  },
}));

vi.mock('@/lib/httpClient', () => ({
  ApiError: class ApiError extends Error {
    constructor(
      public readonly code: string,
      public readonly statusCode: number,
      message: string,
    ) {
      super(message);
    }
  },
}));

import { ApiError } from '@/lib/httpClient';
import { RewindPreviewDialog } from '../RewindPreviewDialog';

describe('RewindPreviewDialog running-session flow', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rewindPreview.mockResolvedValue({
      canRewind: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });
    mocks.rewindCommit.mockResolvedValue({ id: 'session-1' });
  });

  // A grouped rewind must acknowledge the same visible members; old single
  // message confirmation tests cannot catch an undisclosed prefix removal.
  // Minimal two inputs, unit renderer contract.
  it('lists every withdrawn batch message and acknowledges their identities', async () => {
    mocks.rewindPreview.mockResolvedValue({ canRewind: true, filesChanged: [],
      queuedBatchMessages: [{ clientId: 'head', content: 'first prompt' }, { clientId: 'tail', content: 'second prompt' }] });
    render(<RewindPreviewDialog open sessionId="session-1" clientId="tail" sessionRunning={false}
      queuedBatch onCommitted={vi.fn()} onOpenChange={vi.fn()} />);
    expect(await screen.findByText('first prompt')).toBeTruthy();
    expect(screen.getByText('second prompt')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'chat.rewind.dialog.confirm' }));
    await waitFor(() => expect(mocks.rewindCommit).toHaveBeenCalledWith('session-1', 'tail', {
      stopIfRunning: true, allowFileRestore: false, confirmedBatchClientIds: ['head', 'tail'],
    }));
  });

  // 测试价值：真实弹窗入口，运行中已有批次与预览竞争 SESSION_RUNNING
  // 均应给出真实下一步而非停止超时，且不能绕过批次确认清单。tier: unit。
  it.each(['renderer-running', 'authoritative-running'] as const)('explains why a running batch cannot be rewound (%s)', async path => {
    const running = path === 'renderer-running';
    if (!running) mocks.rewindPreview.mockRejectedValueOnce(new ApiError('SESSION_RUNNING', 0, 'session running'));
    const props = { open: true, sessionId: 'session-1', clientId: 'tail', queuedBatch: true,
      onCommitted: vi.fn(), onOpenChange: vi.fn() };
    render(<RewindPreviewDialog {...props} sessionRunning={running} />);
    expect(await screen.findByText('chat.rewind.dialog.batchRunningNotice')).toBeTruthy();
    expect(screen.queryByText('chat.rewind.errors.sessionRunning')).toBeNull();
    expect(screen.queryByText('chat.rewind.dialog.errorDescription')).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.rewind.dialog.confirm' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'chat.rewind.dialog.confirmRunning' })).toBeNull();
    expect(screen.getByRole('button', { name: 'chat.rewind.dialog.acknowledge' })).toBeTruthy();
    expect(mocks.rewindCommit).not.toHaveBeenCalled();
    expect(mocks.rewindPreview).toHaveBeenCalledTimes(running ? 0 : 1);
  });

  it('confirms stop-then-rewind without requesting a stale running preview', async () => {
    const onCommitted = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <RewindPreviewDialog
        open
        sessionId="session-1"
        clientId="message-1"
        sessionRunning
        onCommitted={onCommitted}
        onOpenChange={onOpenChange}
      />,
    );

    expect(mocks.rewindPreview).not.toHaveBeenCalled();
    expect(screen.getByText('chat.rewind.dialog.summaryRunning')).toBeTruthy();
    expect(screen.getByText('chat.rewind.dialog.runningQueueNotice')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'chat.rewind.dialog.confirmRunning' }));

    await waitFor(() =>
      expect(mocks.rewindCommit).toHaveBeenCalledWith('session-1', 'message-1', {
        stopIfRunning: true,
      }),
    );
    expect(onCommitted).toHaveBeenCalledWith({ id: 'session-1' });
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it('does not stop the task before the user confirms', () => {
    render(
      <RewindPreviewDialog
        open
        sessionId="session-1"
        clientId="message-1"
        sessionRunning
        onCommitted={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'chat.rewind.dialog.cancel' }));

    expect(mocks.rewindCommit).not.toHaveBeenCalled();
  });

  it('switches to an exact preview if the turn finishes while the dialog is open', async () => {
    let finishPreview!: (result: { canRewind: boolean; filesChanged: never[]; insertions: number; deletions: number }) => void;
    mocks.rewindPreview.mockReturnValueOnce(new Promise(resolve => { finishPreview = resolve; }));
    const props = {
      open: true,
      sessionId: 'session-1',
      clientId: 'message-1',
      onCommitted: vi.fn(),
      onOpenChange: vi.fn(),
    };
    const view = render(<RewindPreviewDialog {...props} sessionRunning />);

    expect(mocks.rewindPreview).not.toHaveBeenCalled();

    view.rerender(<RewindPreviewDialog {...props} sessionRunning={false} />);

    await waitFor(() => expect(mocks.rewindPreview).toHaveBeenCalledWith('session-1', 'message-1'));
    expect(screen.getByTestId('spinner')).toBeTruthy();
    finishPreview({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 });
    expect(await screen.findByText('chat.rewind.dialog.summaryEmpty')).toBeTruthy();
  });

  it('upgrades an authoritative running preview race to stop-then-rewind', async () => {
    mocks.rewindPreview.mockRejectedValueOnce(
      new ApiError('SESSION_RUNNING', 0, 'session running'),
    );

    render(
      <RewindPreviewDialog
        open
        sessionId="session-1"
        clientId="message-1"
        sessionRunning={false}
        onCommitted={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('chat.rewind.dialog.summaryRunning')).toBeTruthy());
    expect(screen.getByRole('button', { name: 'chat.rewind.dialog.confirmRunning' })).toBeTruthy();
  });

  it('binds conversation-only preview so commit cannot restore files', async () => {
    mocks.rewindPreview.mockResolvedValueOnce({
      canRewind: true,
      conversationOnly: true,
      filesChanged: [],
      insertions: 0,
      deletions: 0,
    });

    render(
      <RewindPreviewDialog
        open
        sessionId="session-1"
        clientId="message-1"
        sessionRunning={false}
        onCommitted={vi.fn()}
        onOpenChange={vi.fn()}
      />,
    );

    await waitFor(() => expect(screen.getByText('chat.rewind.conversationOnlyNotice')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: 'chat.rewind.dialog.confirm' }));

    await waitFor(() =>
      expect(mocks.rewindCommit).toHaveBeenCalledWith('session-1', 'message-1', {
        stopIfRunning: true,
        allowFileRestore: false,
      }),
    );
  });
});
