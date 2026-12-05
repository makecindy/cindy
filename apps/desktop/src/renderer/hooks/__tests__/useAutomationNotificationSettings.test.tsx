// @vitest-environment jsdom

import { act, cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __resetAutomationNotificationSettingsCacheForTest,
  useAutomationNotificationSettings,
} from '../useAutomationNotificationSettings';

function Harness({ id }: { id: string }) {
  const { enabled, setEnabled } = useAutomationNotificationSettings();
  return (
    <div>
      <span data-testid={`val-${id}`}>{String(enabled)}</span>
      <button type="button" data-testid={`off-${id}`} onClick={() => setEnabled(false)}>
        off
      </button>
      <button type="button" data-testid={`on-${id}`} onClick={() => setEnabled(true)}>
        on
      </button>
    </div>
  );
}

describe('useAutomationNotificationSettings', () => {
  beforeEach(() => {
    __resetAutomationNotificationSettingsCacheForTest();
  });

  afterEach(() => {
    cleanup();
    __resetAutomationNotificationSettingsCacheForTest();
    vi.clearAllMocks();
  });

  it('ignores slow initial hydration once the user toggles locally', async () => {
    let resolveInitialRead!: (val: { enabled: boolean }) => void;
    const getMock = vi.fn(
      () =>
        new Promise<{ enabled: boolean }>((resolve) => {
          resolveInitialRead = resolve;
        }),
    );
    const setMock = vi.fn().mockResolvedValue({ ok: true, enabled: false });

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationGetAutomationCompletionEnabled: getMock,
      notificationSetAutomationCompletionEnabled: setMock,
      onNotificationAutomationCompletionEnabledChanged: vi.fn(() => () => {}),
    };

    render(<Harness id="a" />);
    expect(screen.getByTestId('val-a').textContent).toBe('true');

    await act(async () => {
      screen.getByTestId('off-a').click();
    });
    expect(screen.getByTestId('val-a').textContent).toBe('false');

    // Late initial read returning true must NOT clobber the user's false toggle.
    await act(async () => {
      resolveInitialRead({ enabled: true });
      await Promise.resolve();
    });
    expect(screen.getByTestId('val-a').textContent).toBe('false');
  });

  it('guards rapid toggles against out-of-order rejection rollback and re-hydrates when latest write fails', async () => {
    let rejectFirst!: (err: Error) => void;
    let resolveSecond!: (val: { ok: boolean; enabled: boolean }) => void;
    let rejectThird!: (err: Error) => void;
    const setMock = vi
      .fn()
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectFirst = reject;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveSecond = resolve;
          }),
      )
      .mockImplementationOnce(
        () =>
          new Promise((_, reject) => {
            rejectThird = reject;
          }),
      );
    const getMock = vi
      .fn()
      .mockResolvedValueOnce({ enabled: true })
      .mockResolvedValueOnce({ enabled: true });

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationGetAutomationCompletionEnabled: getMock,
      notificationSetAutomationCompletionEnabled: setMock,
      onNotificationAutomationCompletionEnabledChanged: vi.fn(() => () => {}),
    };

    render(<Harness id="b" />);
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));

    // Rapid toggle OFF -> ON before first write rejects.
    await act(async () => {
      screen.getByTestId('off-b').click();
      screen.getByTestId('on-b').click();
    });
    expect(screen.getByTestId('val-b').textContent).toBe('true');

    // First write rejects after second write superseded it -> must NOT roll back or re-hydrate.
    await act(async () => {
      rejectFirst(new Error('stale failure'));
      await Promise.resolve();
    });
    expect(screen.getByTestId('val-b').textContent).toBe('true');
    expect(getMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveSecond({ ok: true, enabled: true });
      await Promise.resolve();
    });

    // Latest write rejects -> rolls back and re-hydrates from main truth.
    await act(async () => {
      screen.getByTestId('off-b').click();
    });
    expect(screen.getByTestId('val-b').textContent).toBe('false');
    await act(async () => {
      rejectThird(new Error('disk full'));
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('val-b').textContent).toBe('true'));
    expect(getMock).toHaveBeenCalledTimes(2);
  });

  it('deduplicates IPC broadcast subscriptions across multiple consumers and cleans up on last unmount', async () => {
    let broadcastHandler: ((payload: { enabled: boolean }) => void) | null = null;
    const unsubscribeMock = vi.fn();
    const subscribeMock = vi.fn((cb: (payload: { enabled: boolean }) => void) => {
      broadcastHandler = cb;
      return unsubscribeMock;
    });

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationGetAutomationCompletionEnabled: vi.fn().mockResolvedValue({ enabled: true }),
      notificationSetAutomationCompletionEnabled: vi.fn().mockResolvedValue({ ok: true, enabled: false }),
      onNotificationAutomationCompletionEnabledChanged: subscribeMock,
    };

    const first = render(<Harness id="1" />);
    const second = render(<Harness id="2" />);
    expect(subscribeMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      broadcastHandler?.({ enabled: false });
    });
    expect(screen.getByTestId('val-1').textContent).toBe('false');
    expect(screen.getByTestId('val-2').textContent).toBe('false');

    first.unmount();
    expect(unsubscribeMock).not.toHaveBeenCalled();

    second.unmount();
    expect(unsubscribeMock).toHaveBeenCalledTimes(1);
  });

  it('reconciles with main-process truth when an external broadcast diverges while a local write is in flight', async () => {
    let broadcastHandler: ((payload: { enabled: boolean }) => void) | null = null;
    let resolveWrite!: (val: { ok: boolean; enabled: boolean }) => void;
    const setMock = vi.fn(
      () =>
        new Promise<{ ok: boolean; enabled: boolean }>((resolve) => {
          resolveWrite = resolve;
        }),
    );
    const getMock = vi
      .fn()
      .mockResolvedValueOnce({ enabled: true })
      .mockResolvedValueOnce({ enabled: true });

    (window as unknown as { electronAPI: unknown }).electronAPI = {
      notificationGetAutomationCompletionEnabled: getMock,
      notificationSetAutomationCompletionEnabled: setMock,
      onNotificationAutomationCompletionEnabledChanged: vi.fn(
        (cb: (payload: { enabled: boolean }) => void) => {
          broadcastHandler = cb;
          return () => {};
        },
      ),
    };

    render(<Harness id="c" />);
    await waitFor(() => expect(getMock).toHaveBeenCalledTimes(1));

    // Local window starts disabling notifications.
    await act(async () => {
      screen.getByTestId('off-c').click();
    });
    expect(screen.getByTestId('val-c').textContent).toBe('false');

    // While the local disable IPC reply is still in flight, another window / cindy_helper enables it,
    // followed by a local echo of false (e.g. web shim emitting before resolving).
    await act(async () => {
      broadcastHandler?.({ enabled: true });
      broadcastHandler?.({ enabled: false });
    });
    expect(screen.getByTestId('val-c').textContent).toBe('false');

    // Once the local write resolves with its stale false response, the hook re-hydrates from main truth (true).
    await act(async () => {
      resolveWrite({ ok: true, enabled: false });
      await Promise.resolve();
    });
    await waitFor(() => expect(screen.getByTestId('val-c').textContent).toBe('true'));
    expect(getMock).toHaveBeenCalledTimes(2);
  });
});
