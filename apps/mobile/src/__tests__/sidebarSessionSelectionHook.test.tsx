// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import type { RemoteSession } from '@/session/types';
import { isSessionRowActive } from '@/session/HomeActiveSelectionContext';
import { shouldReplaceListWithSearchResults } from '@/session/conversationSearch';

const store = vi.hoisted(() => ({
  sessions: [] as RemoteSession[], visible: [] as RemoteSession[], listeners: new Set<() => void>(),
}));
vi.mock('@/session/remoteSessionStore', () => ({ remoteSessionStore: {
  getSessions: () => store.sessions,
  getVisibleSessions: () => store.visible,
  subscribe: (listener: () => void) => { store.listeners.add(listener); return () => { store.listeners.delete(listener); }; },
} }));
import { useSidebarSessionId } from '@/session/sidebarSessionSelection';

it('updates the visible selected row on metadata arrival, return, promotion and leaving iPad split mode', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  const parent = { id: 'parent', userId: 'fixture-user', source: 'desktop', status: 'active', deviceLinkDeviceId: 'mac' } as RemoteSession;
  const child = { ...parent, id: 'child', source: 'side-chat', parentSessionId: parent.id };
  function Sidebar({ current, enabled = true }: { current: string; enabled?: boolean }) {
    const id = useSidebarSessionId(current, 'mac', enabled);
    return createElement('div', {}, ...[parent, child].map(row => createElement('button', {
      key: row.id, 'aria-selected': isSessionRowActive({ highlightSidebarSelection: enabled, sessionId: id }, { sessionId: row.id }),
    }, row.id)));
  }
  const selected = () => [...container.querySelectorAll('[aria-selected="true"]')].map(row => row.textContent);
  try {
    store.sessions = [parent]; store.visible = [parent];
    await act(async () => root.render(createElement(Sidebar, { current: child.id })));
    expect(selected()).toEqual([child.id]);
    await act(async () => { store.sessions = [parent, child]; for (const listener of store.listeners) listener(); });
    expect(selected()).toEqual([parent.id]);
    await act(async () => root.render(createElement(Sidebar, { current: parent.id })));
    expect(selected()).toEqual([parent.id]);
    await act(async () => { store.visible = [parent, child]; for (const listener of store.listeners) listener(); });
    await act(async () => root.render(createElement(Sidebar, { current: child.id })));
    expect(selected()).toEqual([child.id]);
    await act(async () => { store.visible = [parent]; for (const listener of store.listeners) listener(); });
    expect(selected()).toEqual([parent.id]);
    await act(async () => root.render(createElement(Sidebar, { current: child.id, enabled: false })));
    expect(selected()).toEqual([child.id]);
    expect(store.listeners.size).toBe(0);
  } finally {
    await act(async () => root.unmount());
    store.sessions = []; store.visible = []; store.listeners.clear();
  }
});

it('keeps the direct side-chat search result selected and restores ancestry after clearing search', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  const root = createRoot(container);
  const parent = { id: 'parent', userId: 'fixture-user', source: 'desktop', status: 'active', deviceLinkDeviceId: 'mac' } as RemoteSession;
  const child = { ...parent, id: 'child', source: 'side-chat', parentSessionId: parent.id };
  function Sidebar({ query, rows, status = 'ready' }: {
    query: string; rows: RemoteSession[]; status?: 'idle' | 'searching' | 'ready';
  }) {
    const id = useSidebarSessionId(child.id, 'mac', true, shouldReplaceListWithSearchResults(query, status));
    return createElement('div', {}, ...rows.map(row => createElement('button', {
      key: row.id, 'aria-selected': isSessionRowActive({ highlightSidebarSelection: true, sessionId: id }, { sessionId: row.id }),
    }, row.id)));
  }
  const selected = () => [...container.querySelectorAll('[aria-selected="true"]')].map(row => row.textContent);
  try {
    store.sessions = [parent, child]; store.visible = [parent];
    await act(async () => root.render(createElement(Sidebar, { query: 'child', rows: [child] })));
    expect(selected()).toEqual([child.id]);
    await act(async () => root.render(createElement(Sidebar, { query: 'task', rows: [parent, child] })));
    expect(selected()).toEqual([child.id]);
    await act(async () => root.render(createElement(Sidebar, { query: 'task', status: 'searching', rows: [parent, child] })));
    expect(selected()).toEqual([child.id]);
    await act(async () => root.render(createElement(Sidebar, { query: '', rows: [parent] })));
    expect(selected()).toEqual([parent.id]);
  } finally {
    await act(async () => root.unmount());
    store.sessions = []; store.visible = []; store.listeners.clear();
  }
});
