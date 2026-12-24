// @vitest-environment jsdom
import { act, cleanup, render } from '@testing-library/react';
import { useEffect, useState } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Session } from '@/lib/ccAgent.types';
import { useSessionMessageNavigation } from '../hooks/useSessionMessageNavigation';
import {
  MAX_RETAINED_SESSION_STREAMS,
  RetainedSessionMessageStreams,
  pruneRetainedStreamEntries,
  upsertRetainedStreamEntries,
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

interface MockStreamProps extends RetainedStreamMetadata {
  sessionId: string;
  label: string;
  focusMessageClientId?: string | null;
}

const mounts = new Map<string, number>();
const activeEffects = new Set<string>();
const observedProps = new Map<string, MockStreamProps>();
const renderedNavigationTargets: Array<{ sessionId: string; clientId: string | null }> = [];
let nextInstanceId = 0;

function MockStream(props: MockStreamProps) {
  const [instanceId] = useState(() => ++nextInstanceId);
  const [counter] = useState(() => {
    const next = (mounts.get(props.sessionId) ?? 0) + 1;
    mounts.set(props.sessionId, next);
    return next;
  });
  observedProps.set(props.sessionId, props);
  useEffect(() => {
    activeEffects.add(props.sessionId);
    return () => {
      activeEffects.delete(props.sessionId);
    };
  }, [props.sessionId]);
  return (
    <div data-testid={`stream-${props.sessionId}`} data-mount={counter} data-instance={instanceId}>
      {props.label}
    </div>
  );
}

type NavigationState = ReturnType<typeof useSessionMessageNavigation>;

function RetainedNavigationHarness({
  activeSessionId,
  onNavigation,
}: {
  activeSessionId: string;
  onNavigation: (navigation: NavigationState) => void;
}) {
  const navigation = useSessionMessageNavigation(activeSessionId, null, undefined, false);
  renderedNavigationTargets.push({
    sessionId: activeSessionId,
    clientId: navigation.focusedMessageTarget?.clientId ?? null,
  });
  onNavigation(navigation);
  const streamProps: MockStreamProps = {
    sessionId: activeSessionId,
    label: activeSessionId,
    focusMessageClientId: navigation.focusedMessageTarget?.clientId ?? null,
  };
  return (
    <RetainedSessionMessageStreams<MockStreamProps>
      activeKey={`k:${activeSessionId}`}
      sessionId={activeSessionId}
      retainable
      streamProps={streamProps}
      renderStream={(props) => <MockStream {...props} />}
    />
  );
}

function emitStoreChange() {
  for (const listener of storeState.listeners) listener();
}

beforeEach(() => {
  mounts.clear();
  activeEffects.clear();
  observedProps.clear();
  renderedNavigationTargets.length = 0;
  nextInstanceId = 0;
  storeState.sessions.clear();
  storeState.listeners.clear();
});

afterEach(() => {
  cleanup();
});

describe('RetainedSessionMessageStreams', () => {
  it('does not pass another session focus to the first retained render and keeps its own focus', () => {
    storeState.sessions.set('session-a', { id: 'session-a', status: 'active' });
    storeState.sessions.set('session-b', { id: 'session-b', status: 'active' });
    const navigationRef: { current?: NavigationState } = {};
    let requestFocusFromSessionB: NavigationState['requestFocusMessage'] | null = null;
    const onNavigation = (next: NavigationState) => { navigationRef.current = next; };

    const view = render(
      <RetainedNavigationHarness activeSessionId="session-a" onNavigation={onNavigation} />,
    );
    const sessionAInstance = view.getByTestId('stream-session-a').dataset.instance;

    view.rerender(
      <RetainedNavigationHarness activeSessionId="session-b" onNavigation={onNavigation} />,
    );
    act(() => navigationRef.current!.requestFocusMessage('message-b'));
    requestFocusFromSessionB = navigationRef.current!.requestFocusMessage;

    renderedNavigationTargets.length = 0;
    view.rerender(
      <RetainedNavigationHarness activeSessionId="session-a" onNavigation={onNavigation} />,
    );

    expect(renderedNavigationTargets[0]).toEqual({ sessionId: 'session-a', clientId: null });
    expect(view.getByTestId('stream-session-a').dataset.instance).toBe(sessionAInstance);
    expect(observedProps.get('session-a')?.focusMessageClientId).toBeNull();
    act(() => requestFocusFromSessionB?.('late-message-b'));
    expect(observedProps.get('session-a')?.focusMessageClientId).toBeNull();

    act(() => navigationRef.current!.requestFocusMessage('message-a'));
    expect(observedProps.get('session-a')?.focusMessageClientId).toBe('message-a');
  });

  it('keeps recent sessions mounted in hidden Activity and pauses realtime/readThrough while hidden', () => {
    storeState.sessions.set('s1', { id: 's1', status: 'active' });
    storeState.sessions.set('s2', { id: 's2', status: 'active' });
    const onRead = vi.fn();

    const makeProps = (id: string): MockStreamProps => ({
      sessionId: id,
      label: `Content-${id}`,
      liveChatRealtime: true,
      onBotReadThrough: onRead,
      historyClearedAtMs: null,
    });

    const view = render(
      <RetainedSessionMessageStreams
        activeKey="k:s1"
        sessionId="s1"
        retainable
        streamProps={makeProps('s1')}
        renderStream={(props) => <MockStream {...props} />}
      />,
    );

    expect(mounts.get('s1')).toBe(1);
    expect(activeEffects.has('s1')).toBe(true);
    expect(observedProps.get('s1')?.liveChatRealtime).toBe(true);
    expect(observedProps.get('s1')?.onBotReadThrough).toBe(onRead);

    view.rerender(
      <RetainedSessionMessageStreams
        activeKey="k:s2"
        sessionId="s2"
        retainable
        streamProps={makeProps('s2')}
        renderStream={(props) => <MockStream {...props} />}
      />,
    );

    expect(mounts.get('s1')).toBe(1);
    expect(mounts.get('s2')).toBe(1);
    expect(activeEffects.has('s1')).toBe(false);
    expect(activeEffects.has('s2')).toBe(true);
    expect(observedProps.get('s1')?.liveChatRealtime).toBe(false);
    expect(observedProps.get('s1')?.onBotReadThrough).toBeUndefined();
    expect(view.getByTestId('stream-s1').style.display).toBe('none');
    expect(view.getByTestId('stream-s2').style.display).not.toBe('none');

    view.rerender(
      <RetainedSessionMessageStreams
        activeKey="k:s1"
        sessionId="s1"
        retainable
        streamProps={makeProps('s1')}
        renderStream={(props) => <MockStream {...props} />}
      />,
    );

    expect(mounts.get('s1')).toBe(1);
    expect(activeEffects.has('s1')).toBe(true);
    expect(observedProps.get('s1')?.liveChatRealtime).toBe(true);
    expect(observedProps.get('s1')?.onBotReadThrough).toBe(onRead);
    expect(view.getByTestId('stream-s1').style.display).not.toBe('none');
  });

  it('enforces LRU capacity and evicts oldest inactive session', () => {
    const total = MAX_RETAINED_SESSION_STREAMS + 2;
    for (let i = 1; i <= total; i++) {
      storeState.sessions.set(`s${i}`, { id: `s${i}`, status: 'active' });
    }
    const renderId = (id: string) => (
      <RetainedSessionMessageStreams
        activeKey={`k:${id}`}
        sessionId={id}
        retainable
        streamProps={{ sessionId: id, label: id, liveChatRealtime: true }}
        renderStream={(props) => <MockStream {...props} />}
      />
    );
    const view = render(renderId('s1'));
    for (let i = 2; i <= total; i++) {
      view.rerender(renderId(`s${i}`));
    }
    expect(view.queryByTestId('stream-s1')).toBeNull();
    expect(view.queryByTestId('stream-s2')).toBeNull();
    expect(view.queryByTestId(`stream-s${total}`)).not.toBeNull();

    view.rerender(renderId('s1'));
    expect(mounts.get('s1')).toBe(2);
  });

  it('preserves a draft stream instance when it becomes a retained session', () => {
    const renderDraft = (sessionId: string, retainable: boolean) => (
      <RetainedSessionMessageStreams
        activeKey="stable-draft-key"
        sessionId={sessionId}
        retainable={retainable}
        streamProps={{ sessionId, label: sessionId, liveChatRealtime: true }}
        renderStream={(props) => <MockStream {...props} />}
      />
    );

    const view = render(renderDraft('draft-session', false));
    const instanceId = view.getByTestId('stream-draft-session').dataset.instance;
    expect(view.getByTestId('stream-draft-session').style.display).not.toBe('none');
    expect(activeEffects.has('draft-session')).toBe(true);
    expect(observedProps.get('draft-session')?.liveChatRealtime).toBe(true);

    storeState.sessions.set('persisted-session', { id: 'persisted-session', status: 'active' });
    view.rerender(renderDraft('persisted-session', true));

    expect(view.getByTestId('stream-persisted-session').dataset.instance).toBe(instanceId);
    expect(mounts.get('persisted-session')).toBeUndefined();
    expect(mounts.get('draft-session')).toBe(1);
  });

  it('shows the current non-retainable remote stream while hiding retained local streams', () => {
    storeState.sessions.set('local-session', { id: 'local-session', status: 'active' });
    const makeView = (sessionId: string, retainable: boolean) => (
      <RetainedSessionMessageStreams
        activeKey={`key:${sessionId}`}
        sessionId={sessionId}
        retainable={retainable}
        streamProps={{ sessionId, label: sessionId, liveChatRealtime: true }}
        renderStream={(props) => <MockStream {...props} />}
      />
    );

    const view = render(makeView('local-session', true));
    view.rerender(makeView('remote-session', false));

    expect(view.getByTestId('stream-local-session').style.display).toBe('none');
    expect(view.getByTestId('stream-remote-session').style.display).not.toBe('none');
    expect(activeEffects.has('local-session')).toBe(false);
    expect(activeEffects.has('remote-session')).toBe(true);
    expect(observedProps.get('remote-session')?.liveChatRealtime).toBe(true);
  });

  it('evicts background retained sessions on delete, clear, or status change', () => {
    storeState.sessions.set('s1', { id: 's1', status: 'active', clearedAt: undefined });
    storeState.sessions.set('s2', { id: 's2', status: 'active', clearedAt: undefined });
    storeState.sessions.set('s3', { id: 's3', status: 'active', clearedAt: undefined });
    storeState.sessions.set('s4', { id: 's4', status: 'active', clearedAt: undefined });

    const renderId = (id: string) => (
      <RetainedSessionMessageStreams
        activeKey={`k:${id}`}
        sessionId={id}
        retainable
        streamProps={{ sessionId: id, label: id, liveChatRealtime: true, historyClearedAtMs: null }}
        renderStream={(props) => <MockStream {...props} />}
      />
    );

    const view = render(renderId('s1'));
    view.rerender(renderId('s2'));
    view.rerender(renderId('s3'));
    view.rerender(renderId('s4'));

    act(() => {
      storeState.sessions.delete('s1');
      storeState.sessions.set('s2', { id: 's2', status: 'active', clearedAt: '2026-12-24T00:00:00.000Z' });
      storeState.sessions.set('s3', { id: 's3', status: 'archived', clearedAt: undefined });
      emitStoreChange();
    });

    expect(view.queryByTestId('stream-s1')).toBeNull();
    expect(view.queryByTestId('stream-s2')).toBeNull();
    expect(view.queryByTestId('stream-s3')).toBeNull();
    expect(view.queryByTestId('stream-s4')).not.toBeNull();
  });

  it('handles pure helper LRU ordering and pruning accurately', () => {
    const base = [1, 2, 3].map((n) => ({
      key: `k${n}`,
      sessionId: `s${n}`,
      clearedAtMs: null,
      seenInStore: true,
      seenStatus: 'active',
      props: { sessionId: `s${n}`, label: `${n}` },
    }));
    const reordered = upsertRetainedStreamEntries(base, base[0], 3);
    expect(reordered.map((e) => e.key)).toEqual(['k2', 'k3', 'k1']);
    const pruned = pruneRetainedStreamEntries(reordered, 'k1', (entry) => entry.sessionId !== 's2');
    expect(pruned.map((e) => e.key)).toEqual(['k3', 'k1']);
  });
});
