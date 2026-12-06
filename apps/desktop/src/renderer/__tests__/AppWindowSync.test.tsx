// @vitest-environment jsdom
// W1-W3 regression: main-only badge mounting formerly also owned all list/outbox effects.
// Execute the production lifecycle boundary in both full-app windows, not a source-text check.
import { useEffect } from 'react';
import { act, cleanup, render } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import {
  __resetSecondaryWindowStateForTests,
  applySecondaryWindowAssignment,
} from '@/lib/secondaryWindow';

const state = vi.hoisted(() => ({
  owner: { dataOwnerId: 'account-a' as string | null, generation: 1 },
  ready: true, sidebar: false,
  dbStatus: 'ready',
  events: [] as string[],
}));
vi.mock('@/contexts/AuthContext', () => ({ useAuth: () => ({ canEnterApp: state.ready, dataOwnerId: state.owner.dataOwnerId }) }));
vi.mock('@/contexts/AppShellCoverContext', () => ({ useAppShellCover: () => ({ localDbGateStatus: state.dbStatus }) }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({ getDataOwnerGeneration: () => state.owner }));
vi.mock('@/lib/sidebarWindow', () => ({ isSidebarWindow: () => state.sidebar }));
vi.mock('@/features/bots/botReadState', () => ({ startBotReadStateSync: () => {
  state.events.push('read:start'); return () => { state.events.push('read:stop'); };
} }));
vi.mock('@/features/bots/botGroupOutbox', () => ({ startBotGroupOutbox: () => {
  state.events.push('outbox:start'); return () => { state.events.push('outbox:stop'); };
} }));
vi.mock('@/features/bots/useBotUnreadSync', () => ({ useBotUnreadSync: () => {
  useEffect(() => { state.events.push('local:start'); return () => { state.events.push('local:stop'); }; }, [state.owner]);
} }));
vi.mock('@/features/bots/useRemoteBots', () => ({ useRemoteBotSync: () => {
  useEffect(() => { state.events.push('remote:start'); return () => { state.events.push('remote:stop'); }; }, [state.owner]);
} }));
vi.mock('../components/layout/AppBadgeAttentionSync', () => ({ AppBadgeAttentionSync: () => <span data-testid="system-attention" /> }));
vi.mock('@/features/remote-device/MenubarDeviceIconSync', () => ({ MenubarDeviceIconSync: () => <span data-testid="menubar-device-icons" /> }));
import { AppWindowSync } from '../components/layout/AppWindowSync';

beforeEach(() => {
  __resetSecondaryWindowStateForTests();
  window.history.replaceState(null, '', '/#/cc-agent');
  state.owner = { dataOwnerId: 'account-a', generation: 1 };
  state.ready = true; state.sidebar = false; state.events = [];
  state.dbStatus = 'ready';
});
afterEach(() => {
  cleanup();
  __resetSecondaryWindowStateForTests();
  window.history.replaceState(null, '', '/#/cc-agent');
});

// 2026-11-10 startup regression, unit/jsdom: auth precedes the slow DB gate.
// Existing tests only delayed auth, so badge's two session queries ran too early.
it('waits for the owner database before mounting list consumers and resumes once ready', () => {
  state.dbStatus = 'pending';
  const view = render(<AppWindowSync />);
  expect(state.events).toEqual([]);
  expect(view.queryByTestId('system-attention')).toBeNull();
  state.dbStatus = 'ready';
  view.rerender(<AppWindowSync />);
  expect(view.queryByTestId('system-attention')).not.toBeNull();
  expect(state.events.filter(event => event.endsWith(':start'))).toHaveLength(4);
  state.dbStatus = 'pending';
  view.rerender(<AppWindowSync />);
  expect(view.queryByTestId('system-attention')).toBeNull();
  expect(state.events.filter(event => event.endsWith(':stop'))).toHaveLength(4);
});

it('starts list/read/outbox mirrors in each full window but publishes system attention and menu bar device icons only in main', () => {
  const main = render(<AppWindowSync />);
  expect(main.queryByTestId('system-attention')).not.toBeNull();
  // Main accepts device icon pushes from the main window only (menubar/deviceIconsIpc.ts).
  expect(main.queryByTestId('menubar-device-icons')).not.toBeNull();
  expect(state.events).toEqual(['read:start', 'local:start', 'remote:start', 'outbox:start']);
  window.history.replaceState(null, '', '/?secondaryWindow=1&bootSession=s1#/cc-agent/boot');
  const secondary = render(<AppWindowSync />);
  expect(secondary.container.querySelector('[data-testid="system-attention"]')).toBeNull();
  expect(secondary.container.querySelector('[data-testid="menubar-device-icons"]')).toBeNull();
  expect(state.events.filter(event => event === 'outbox:start')).toHaveLength(2);
  main.unmount();
  // Closing main tears down only its effects: the other full window still owns its worker.
  expect(state.events.filter(event => event === 'outbox:stop')).toHaveLength(1);
  secondary.unmount();
  expect(state.events.filter(event => event === 'outbox:stop')).toHaveLength(2);
});

// 2026-12-02 prewarmed spare regression, unit/jsdom: unassigned spare secondary windows are
// intentionally excluded from Main's secondaryWindows registry (botWindowAccess fail-closed).
// Production entry: AppWindowSync + real secondaryWindow assignment store.
it('defers full-window sync while a prewarmed spare secondary window awaits assignment, then starts on hot assignment', () => {
  window.history.replaceState(null, '', '/?secondaryWindow=1&spare=1#/cc-agent/boot');
  const view = render(<AppWindowSync />);
  expect(state.events).toEqual([]);
  expect(view.queryByTestId('system-attention')).toBeNull();

  act(() => {
    applySecondaryWindowAssignment({
      assignmentId: 1,
      sessionId: 'session-hot-1',
      deviceId: null,
      messageClientId: null,
    });
  });

  expect(state.events).toEqual(['read:start', 'local:start', 'remote:start', 'outbox:start']);
  expect(view.queryByTestId('system-attention')).toBeNull();

  view.unmount();
  expect(state.events.filter(event => event.endsWith(':stop'))).toHaveLength(4);
});

it('keeps workers alive across sibling routes and restarts them at an owner-generation boundary', () => {
  const view = render(<AppWindowSync />);
  window.history.replaceState(null, '', '/#/settings');
  view.rerender(<AppWindowSync />);
  expect(state.events.filter(event => event.endsWith(':start'))).toHaveLength(4);
  state.owner = { dataOwnerId: 'account-a', generation: 2 };
  view.rerender(<AppWindowSync />);
  expect(state.events.filter(event => event.endsWith(':stop'))).toHaveLength(4);
  expect(state.events.filter(event => event.endsWith(':start'))).toHaveLength(8);
  state.ready = false;
  view.rerender(<AppWindowSync />);
  expect(state.events.filter(event => event.endsWith(':stop'))).toHaveLength(8);
  expect(view.container.textContent).toBe('');
});

it.each(['not-ready', 'no-owner', 'sidebar'] as const)('does not start recovery or system publishers for %s', condition => {
  if (condition === 'not-ready') state.ready = false;
  if (condition === 'no-owner') state.owner = { dataOwnerId: null, generation: 2 };
  if (condition === 'sidebar') state.sidebar = true;
  const view = render(<AppWindowSync />);
  expect(state.events).toEqual([]);
  expect(view.container.childElementCount).toBe(0);
});
