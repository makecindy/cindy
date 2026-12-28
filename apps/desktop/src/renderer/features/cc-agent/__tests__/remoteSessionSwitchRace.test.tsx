// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import {
  RetainedSessionMessageStreams,
  type RetainedStreamMetadata,
} from '../RetainedSessionMessageStreams';

const storeState = vi.hoisted(() => ({
  sessions: new Map<string, Partial<Session>>(),
  listeners: new Set<() => void>(),
}));

vi.mock('@/lib/sessionsStore', () => ({
  sessionsStore: {
    findById: (id: string) => (storeState.sessions.get(id) as Session | undefined) ?? null,
    subscribe: (fn: () => void) => {
      storeState.listeners.add(fn);
      return () => {
        storeState.listeners.delete(fn);
      };
    },
  },
}));

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (reason?: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

interface RemoteStreamProps extends RetainedStreamMetadata {
  sessionId: string;
  remoteDeviceId?: string;
  loadHistory: (sessionId: string) => Promise<string>;
}

const unmounts: string[] = [];

function AsyncHistoryStream({ sessionId, loadHistory }: RemoteStreamProps) {
  const [content, setContent] = useState<string>('loading');

  useEffect(() => {
    let cancelled = false;
    void loadHistory(sessionId).then(
      (text) => {
        if (!cancelled) setContent(text);
      },
      () => {
        if (!cancelled) setContent('error');
      },
    );
    return () => {
      cancelled = true;
      unmounts.push(sessionId);
    };
  }, [sessionId, loadHistory]);

  return (
    <div data-testid={`async-stream-${sessionId}`}>
      {content}
    </div>
  );
}

beforeEach(() => {
  unmounts.length = 0;
  storeState.sessions.clear();
  storeState.listeners.clear();
});

afterEach(() => {
  cleanup();
});

describe('remote and weak-network session switch races', () => {
  it('never retains remote streams and ignores out-of-order slow remote history after switching back to a retained local stream', async () => {
    storeState.sessions.set('local-1', { id: 'local-1', status: 'active' });
    const localDeferred = createDeferred<string>();
    const remoteSlow = createDeferred<string>();
    const remoteFast = createDeferred<string>();

    const loadHistory = vi.fn((sid: string) => {
      if (sid === 'local-1') return localDeferred.promise;
      if (sid === 'remote-slow') return remoteSlow.promise;
      return remoteFast.promise;
    });

    const renderView = (sid: string, remoteDeviceId?: string) => (
      <RetainedSessionMessageStreams
        activeKey={JSON.stringify([remoteDeviceId ?? null, sid])}
        sessionId={sid}
        retainable={!remoteDeviceId}
        streamProps={{
          sessionId: sid,
          remoteDeviceId,
          liveChatRealtime: true,
          loadHistory,
        }}
        renderStream={(props) => <AsyncHistoryStream {...props} />}
      />
    );

    const view = render(renderView('local-1'));
    await act(async () => {
      localDeferred.resolve('LOCAL_1_PAYLOAD');
      await localDeferred.promise;
    });
    expect(view.getByTestId('async-stream-local-1').textContent).toBe('LOCAL_1_PAYLOAD');

    view.rerender(renderView('remote-slow', 'device-mac-a'));
    expect(view.getByTestId('async-stream-local-1').style.display).toBe('none');
    expect(view.getByTestId('async-stream-remote-slow').textContent).toBe('loading');

    view.rerender(renderView('remote-fast', 'device-mac-a'));
    expect(view.queryByTestId('async-stream-remote-slow')).toBeNull();
    expect(unmounts).toContain('remote-slow');

    await act(async () => {
      remoteFast.resolve('REMOTE_FAST_PAYLOAD');
      await remoteFast.promise;
    });
    expect(view.getByTestId('async-stream-remote-fast').textContent).toBe('REMOTE_FAST_PAYLOAD');

    await act(async () => {
      remoteSlow.resolve('STALE_REMOTE_SLOW_PAYLOAD');
      await remoteSlow.promise;
    });
    expect(view.getByTestId('async-stream-remote-fast').textContent).toBe('REMOTE_FAST_PAYLOAD');
    expect(view.container.textContent).not.toContain('STALE_REMOTE_SLOW_PAYLOAD');

    view.rerender(renderView('local-1'));
    expect(view.queryByTestId('async-stream-remote-fast')).toBeNull();
    expect(view.getByTestId('async-stream-local-1').style.display).not.toBe('none');
    expect(view.getByTestId('async-stream-local-1').textContent).toBe('LOCAL_1_PAYLOAD');
  });

  it('recovers cleanly when a remote fetch rejects mid-switch before returning to local', async () => {
    storeState.sessions.set('local-2', { id: 'local-2', status: 'active' });
    const localReady = createDeferred<string>();
    const remoteBroken = createDeferred<string>();
    const loadHistory = vi.fn((sid: string) => (sid === 'local-2' ? localReady.promise : remoteBroken.promise));

    const renderView = (sid: string, remoteDeviceId?: string) => (
      <RetainedSessionMessageStreams
        activeKey={JSON.stringify([remoteDeviceId ?? null, sid])}
        sessionId={sid}
        retainable={!remoteDeviceId}
        streamProps={{ sessionId: sid, remoteDeviceId, liveChatRealtime: true, loadHistory }}
        renderStream={(props) => <AsyncHistoryStream {...props} />}
      />
    );

    const view = render(renderView('local-2'));
    await act(async () => {
      localReady.resolve('LOCAL_2_READY');
      await localReady.promise;
    });

    view.rerender(renderView('remote-dropped', 'device-phone'));
    view.rerender(renderView('local-2'));
    await act(async () => {
      remoteBroken.reject(new Error('DEVICE_LINK_DISCONNECTED'));
      await remoteBroken.promise.catch(() => {});
    });

    expect(view.getByTestId('async-stream-local-2').textContent).toBe('LOCAL_2_READY');
    expect(view.queryByTestId('async-stream-remote-dropped')).toBeNull();
  });
});
