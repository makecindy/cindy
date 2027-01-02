import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { resolveProjectNotificationsMuted } from '@cindy/maker-shared/project-alias-sync';
// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import * as React from 'react';
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '../auth/authOwnerGeneration';
import { revokedDevicesStore } from '../device-link/revokedDevicesStore';
import { setActiveSelfHostedRelay } from '../device-link/selfHostedRelayRouting';
import { captureSideChatsCacheScope, getCachedSideChats, putCachedSideChats, sideChatsCache } from '../session/sideChatsCache';
import { resolveSideChatEntry } from '../session/sideChatEntry';
import { useSideChatCount } from '../session/useSideChatCount';
import { shortcutTestId } from '../session/taskShortcuts';
import { sessionNavigationTitleMaxWidth } from '../platform/chrome/navigationTitleWidth';
import type { RemoteSession } from '../session/types';

const summaryStore = vi.hoisted(() => ({
  rows: [] as any[], listeners: new Set<() => void>(),
  reseed: new Map<string, Set<() => void>>(),
}));
vi.mock('../session/remoteSessionStore', () => ({ remoteSessionStore: {
  getSessions: () => summaryStore.rows,
  subscribe: (listener: () => void) => { summaryStore.listeners.add(listener); return () => summaryStore.listeners.delete(listener); },
  registerReseedHandler: (deviceId: string, listener: () => void) => {
    let handlers = summaryStore.reseed.get(deviceId);
    if (!handlers) summaryStore.reseed.set(deviceId, handlers = new Set());
    handlers.add(listener);
    return () => handlers.delete(listener);
  },
} }));
const Focus = React.createContext(true);
vi.mock('expo-router', () => ({ useFocusEffect: (callback: () => (() => void) | undefined) => {
  const focused = React.useContext(Focus);
  React.useEffect(() => focused ? callback() : undefined, [focused, callback]);
} }));

const source = ts.createSourceFile('SideChatsSheet.tsx', readFileSync(resolve(process.cwd(), 'src/session/SideChatsSheet.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'SideChatsSheet');
if (!component) throw new Error('SideChatsSheet production component is missing');
const sheet = { props: null as any };
const native = ({ children }: any) => <div>{children}</div>;
const translate = (key: string) => key;
const bindings = {
  sideChatsCache, useLayoutEffect: React.useLayoutEffect,
  React, useCallback: React.useCallback, useEffect: React.useEffect, useMemo: React.useMemo,
  useRef: React.useRef, useState: React.useState, useTranslation: () => ({ t: translate }),
  View: native, Text: native, ActivityIndicator: () => null, Platform: { OS: 'android' },
  Pressable: ({ children, testID, disabled, onPress, accessibilityLabel }: any) => (
    <button data-testid={testID} aria-label={accessibilityLabel} disabled={disabled} onClick={onPress}>{children}</button>
  ),
  X: () => null, iconSize: { sm: 16 }, iconStroke: { regular: 1.5 }, radius: { container: 12 },
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}), makeStyles: () => ({}),
  useSafeAreaInsets: () => ({ top: 0, bottom: 0 }), useWindowDimensions: () => ({ height: 800 }),
  computeContextSheetSnapHeights: () => ({}), SheetSurface: native,
  SheetModal: (props: any) => { sheet.props = props; return <div>{props.children}</div>; },
  MainWindowActionButton: ({ action }: any) => <button data-testid={action.testID} disabled={action.disabled} onClick={action.onPress}>{action.label}</button>,
  ErrorNotice: ({ message }: any) => <div>{message}</div>,
};
const compiled = ts.transpileModule(component.getText(source).replace('export function', 'function') + '; return SideChatsSheet;', {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const Picker = new Function(...Object.keys(bindings), compiled)(...Object.values(bindings));
const main = { id: 'main', status: 'active' };
const child = { id: 'child', source: 'side-chat', parentSessionId: main.id, status: 'active' };

const headerSource = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const headerFunctions = ['SessionHeaderBar', 'SessionHeaderIconButton'];
const headerCode = headerFunctions.map(name => {
  const node = headerSource.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === name);
  if (!node) throw new Error(`Missing production component: ${name}`);
  return node.getText(headerSource);
}).join('\n');
const headerPlatform = { OS: 'android' };
const icon = () => null;
const nativeActions = vi.fn((_props: unknown) => null);
const nativeTitle = vi.fn((_props: unknown) => null);
const toolbar = Object.assign(native, { View: native });
const headerBindings = {
  sessionNavigationTitleMaxWidth,
  resolveProjectNotificationsMuted,
  ...bindings, isSharedTaskPeer: () => false, useRemoteProjectAliases: () => new Map(), projectDirectoryName: (s: string) => s.split("/").pop(), deviceDisplayName: () => "PC", ProjectSettingsSheet: icon, sessionProjectDirectory, ProjectPickerIcon: icon, MessagesSquare: icon, shortcutTestId, taskShortcutIcon: () => icon, Platform: headerPlatform,
  Pressable: native,
  useAdaptiveWindow: () => ({ width: 400, height: 800, insets: { top: 0, bottom: 0, left: 0, right: 0 } }),
  Stack: { Screen: () => null, Toolbar: toolbar },
  compactSessionHeaderNotice: () => null, useDoubleTap: () => undefined,
  useSystemNavigationBack: () => false, ScreenBackButton: () => null,
  SystemNavigationBack: () => null, SessionHeaderNativeBack: () => null,
  SessionSidebarToggleButton: ({ collapsed, onPress, testID }: any) =>
    <button data-testid={testID} data-collapsed={String(collapsed)} onClick={onPress} />,
  SessionHeaderNativeTitle: nativeTitle, SessionHeaderNativeActions: nativeActions,
  SessionStackHeader: (props: unknown) => { nativeTitle(props); return nativeActions(props); },
  TaskTagDots: () => null, QuietSyncIndicator: () => null,
  Monitor: icon, Folder: icon, List: icon, Search: icon, Ellipsis: icon,
  spacing: { lg: 16, sm: 8, xs: 4 }, navigationChrome: { target: 44 }, iconSize: {}, iconStroke: {},
  RouteActionButton: ({ children, testID, onPress, disabled }: any) =>
    <button data-testid={testID} onClick={onPress} disabled={disabled}>{children}</button>,
};
const compiledHeader = ts.transpileModule(`${headerCode}\nreturn SessionHeaderBar;`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React },
}).outputText;
const Header = new Function(...Object.keys(headerBindings), compiledHeader)(...Object.values(headerBindings));

describe('Worker and side-chat task headers', () => {
  it.each([false, true])('keeps tags and their action current (system header: %s)', horizontalSystemHeader => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    headerPlatform.OS = 'ios';
    const root = createRoot(document.createElement('div'));
    const tags = [{ id: 'tag', name: 'Tag', color: 'red' }];
    const onOpenSettings = vi.fn();
    const props = { horizontalSystemHeader, onOpenSettings, title: 'Task', shortcuts: [],
      currentSession: { id: 'task', status: 'active', workingDir: '/repo', tags } };
    try {
      act(() => root.render(<Header {...props} />));
      expect(nativeTitle.mock.lastCall![0]).toMatchObject({ tags, onTagsPress: onOpenSettings });
      act(() => root.render(<Header {...props} isDeviceAccessRevoked />));
      expect(nativeTitle.mock.lastCall![0]).toMatchObject({ tags: undefined });
    } finally { act(() => root.unmount()); }
  });
  it.each([
    ['android', false], ['ios', false], ['ios', true],
  ] as const)('keeps details available and hides unrelated task tools on %s (system header: %s)', (platform, horizontalSystemHeader) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    headerPlatform.OS = platform;
    const host = document.createElement('div'), root = createRoot(host);
    const onOpenSettings = vi.fn();
    const props = { horizontalSystemHeader, onOpenSettings, title: 'Task', noticeOverride: '',
      shortcuts: [{ id: 'desktop', icon: 'desktop', onPress: vi.fn() }, { id: 'files', icon: 'files', onPress: vi.fn() }], pendingCount: 0, queueCount: 0 };
    try {
      for (const kind of ['task', 'worker', 'side-chat'] as const) {
        const currentSession = { id: kind, status: 'active', workingDir: '/repo',
          orcaRole: kind === 'worker' ? 'worker' : undefined,
          source: kind === 'side-chat' ? 'side-chat' : 'desktop' } as RemoteSession;
        act(() => root.render(<Header {...props} currentSession={currentSession} />));
        if (platform === 'ios') {
          const nativeProps = nativeActions.mock.lastCall![0] as any;
          expect(nativeProps.detailsOnly).toBe(kind !== 'task');
          nativeProps.onDetails();
        } else {
          for (const id of ['session.remoteDesktop', 'session.filesButton']) {
            expect(!!host.querySelector(`[data-testid="${id}"]`)).toBe(kind === 'task');
          }
          act(() => host.querySelector<HTMLButtonElement>('[data-testid="session.controlsToggle"]')!.click());
        }
      }
      expect(onOpenSettings).toHaveBeenCalledTimes(3);
    } finally { act(() => root.unmount()); }
  });
});

describe('side chat picker', () => {
  beforeEach(() => {
    setMobileAuthOwner('picker');
    sideChatsCache.clear();
    return () => {
      revokedDevicesStore.clearAll();
      setActiveSelfHostedRelay(null);
      setMobileAuthOwner(null);
    };
  });

  function mountCachedPicker() {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div'), root = createRoot(host);
    const maker = { listSideChats: vi.fn().mockResolvedValue([child]), getSession: vi.fn().mockResolvedValue(child) };
    const readPending = vi.fn().mockResolvedValue([]);
    const render = async (visible: boolean, remoteAvailable: boolean, device = 'pc', id = main.id) => act(async () => {
      root.render(<Picker visible={visible} session={{ ...main, id, deviceLinkDeviceId: device }} maker={maker}
        remoteAvailable={remoteAvailable} readPending={readPending} onClose={() => {}} onSelect={() => {}}
        onCloseSideChat={async () => 'closed'} onCreate={async () => null} />);
    });
    const entries = () => Array.from(host.querySelectorAll('[data-testid^="session.sideChat.open."]'),
      button => button.getAttribute('data-testid')!.slice('session.sideChat.open.'.length));
    return { host, maker, readPending, render, entries, close: () => act(() => root.unmount()) };
  }

  it('keeps the last host rows when reopened offline until a successful empty refresh', async () => {
    const ui = mountCachedPicker();
    try {
      await ui.render(true, true);
      expect(ui.entries()).toEqual(['child']);
      expect(ui.readPending).toHaveBeenLastCalledWith(expect.objectContaining({ id: main.id }), new Set(['child']));
      await ui.render(false, true);
      await ui.render(true, false);
      expect(ui.entries()).toEqual(['child']);
      expect(ui.host.textContent).toContain('session.sideChat.loadFailed');
      expect(ui.host.querySelector('[data-testid="session.sideChat.close.child"]')).toBeNull();
      expect(ui.maker.listSideChats).toHaveBeenCalledTimes(1);
      expect(ui.maker.getSession).toHaveBeenCalledTimes(1);
      expect(ui.readPending).toHaveBeenLastCalledWith(expect.anything(), new Set());
      ui.maker.listSideChats.mockResolvedValue([]);
      await ui.render(true, true);
      expect(ui.entries()).toEqual([]);
      expect(ui.host.textContent).toContain('session.sideChat.empty');
      expect(getCachedSideChats('pc', main.id)?.rows).toEqual([]);
      await ui.render(true, false);
      expect(ui.entries()).toEqual([]);
    } finally { ui.close(); }
  });

  it('merges live drafts while refreshing and after failure without confirming cached IDs or reviving discarded drafts', async () => {
    const ui = mountCachedPicker();
    const draft = { ...child, pendingLocalCreation: true };
    try {
      ui.readPending.mockResolvedValue([{ ...draft, id: 'discarded' }]);
      await ui.render(true, true);
      await ui.render(false, true);
      ui.readPending.mockClear().mockResolvedValue([draft, { ...draft, id: 'live' }]);
      let reject!: (error: Error) => void;
      ui.maker.listSideChats.mockImplementation(() => new Promise((_, fail) => { reject = fail; }));
      await ui.render(true, true);
      expect(ui.entries()).toEqual(['child', 'live']);
      await act(async () => reject(new Error('TIMEOUT')));
      expect(ui.host.textContent).toContain('session.sideChat.loadFailed');
      expect(ui.entries()).toEqual(['child', 'live']);
      await ui.render(true, false);
      expect(ui.entries()).toEqual(['child', 'live']);
      expect(ui.host.querySelector('[data-testid="session.sideChat.close.live"]')).not.toBeNull();
      expect(ui.readPending.mock.calls.every(([, ids]) => ids.size === 0)).toBe(true);
    } finally { ui.close(); }
  });

  it('keeps a draft confirmed in the device store but drops it after a successful empty count refresh', async () => {
    const ui = mountCachedPicker();
    const scope = captureSideChatsCacheScope('pc');
    const ready = { ...child, deviceLinkDeviceId: 'pc' };
    putCachedSideChats(scope, 'pc', main.id, { rows: [{ ...ready, pendingLocalCreation: true } as RemoteSession] });
    summaryStore.rows = [ready];
    try {
      await ui.render(true, false);
      expect(ui.entries()).toEqual(['child']);
      expect(ui.host.querySelector('[data-testid="session.sideChat.close.child"]')).toBeNull();
      await ui.render(false, false);
      putCachedSideChats(scope, 'pc', main.id, { confirmedHostIds: [], count: 0 });
      await ui.render(true, false);
      expect(ui.entries()).toEqual([]);
    } finally { summaryStore.rows = []; ui.close(); }
  });

  it('does not restore a row closed while its host refresh was in flight', async () => {
    const ui = mountCachedPicker();
    try {
      await ui.render(true, true);
      await ui.render(false, true);
      let finish!: (rows: typeof child[]) => void;
      ui.maker.listSideChats.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await ui.render(true, true);
      await act(async () => ui.host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.close.child"]')!.click());
      await act(async () => finish([child]));
      expect(ui.entries()).toEqual([]);
      expect(getCachedSideChats('pc', main.id)?.rows).toEqual([]);
    } finally { ui.close(); }
  });

  it.each(['device', 'parent', 'account', 'relay', 'revocation'])('drops displayed and late rows after a change of %s', async change => {
    const ui = mountCachedPicker();
    try {
      await ui.render(true, true);
      let finish!: (rows: unknown[]) => void;
      ui.readPending.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
      await ui.render(true, false);
      expect(ui.entries()).toEqual(['child']);
      if (change === 'device') await ui.render(true, false, 'other-pc');
      if (change === 'parent') await ui.render(true, false, 'pc', 'other');
      if (change === 'account') act(() => setMobileAuthOwner('other'));
      if (change === 'relay') act(() => setActiveSelfHostedRelay({
        relayId: 'new', name: 'new', baseUrl: 'https://relay.example', credential: null, signing: null,
      }));
      if (change === 'revocation') act(() => revokedDevicesStore.markRevoked('pc'));
      expect(ui.entries()).toEqual([]);
      await act(async () => finish([{ ...child, id: 'late', pendingLocalCreation: true }]));
      expect(ui.entries()).toEqual([]);
      if (change === 'revocation') {
        act(() => revokedDevicesStore.clearRevoked('pc'));
        await ui.render(false, false);
        await ui.render(true, false);
        expect(ui.entries()).toEqual([]);
      }
    } finally { ui.close(); }
  });

  it('keeps archived children selectable and labels their status', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const archived = { ...child, id: 'archived', status: 'archived' };
    const rows = [child, archived, { ...child, id: 'deleted', status: 'deleted' },
      { ...archived, id: 'other-parent', parentSessionId: 'other' }];
    const maker = { listSideChats: vi.fn(async () => rows),
      getSession: vi.fn(async (id: string) => id === main.id ? main : rows.find(row => row.id === id)) };
    const host = document.createElement('div'), root = createRoot(host);
    const onSelect = vi.fn(), onClose = vi.fn();
    const render = async (visible: boolean) => act(async () => root.render(
      <Picker visible={visible} session={main} maker={maker} onSelect={onSelect} onClose={onClose} onCreate={async () => null} />));
    try {
      await render(true);
      const entry = host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.open.archived"]');
      expect(entry).not.toBeNull();
      expect(entry?.textContent).toContain(' \u00b7 session.menu.chipArchived');
      expect(host.querySelector('[data-testid="session.sideChat.open.deleted"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.other-parent"]')).toBeNull();
      act(() => entry!.click());
      await render(false);
      act(() => sheet.props.onClosed());
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(archived);
    } finally { act(() => root.unmount()); }
  });

  it.each([
    { entry: 'offline parent', session: main, cachedParent: null, remoteAvailable: false, canRecover: true },
    { entry: 'offline child with cached parent', session: child, cachedParent: main, remoteAvailable: false, canRecover: true },
    { entry: 'offline child without cached parent', session: child, cachedParent: null, remoteAvailable: false, canRecover: false },
    { entry: 'online child after host failure', session: child, cachedParent: main, remoteAvailable: true, canRecover: true },
  ])('opens the picker from $entry without depending on a host reply', async ({ session, cachedParent, remoteAvailable, canRecover }) => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div'), root = createRoot(host);
    const maker = {
      listSideChats: vi.fn().mockRejectedValue(new Error('OFFLINE')),
      getSession: vi.fn().mockRejectedValue(new Error('OFFLINE')),
    };
    const draft = { ...child, id: 'saved-draft', pendingLocalCreation: true };
    const readPending = vi.fn(async () => [draft]);
    const onClose = vi.fn(), onSelect = vi.fn();
    try {
      await act(async () => root.render(<Picker visible session={session} cachedParent={cachedParent}
        maker={maker} remoteAvailable={remoteAvailable} onClose={onClose} onSelect={onSelect}
        onCreate={async () => null} readPending={readPending} />));
      const draftEntry = host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.open.saved-draft"]');
      if (canRecover) {
        expect(readPending).toHaveBeenCalledExactlyOnceWith(main, new Set());
        act(() => draftEntry!.click());
        expect(onClose).toHaveBeenCalledOnce();
        act(() => sheet.props.onClosed());
        expect(onSelect).toHaveBeenCalledExactlyOnceWith(draft);
      } else {
        expect(draftEntry).toBeNull();
        expect(host.querySelector('[data-testid="session.sideChat.create"]')).toBeNull();
        expect(readPending).not.toHaveBeenCalled();
      }
      expect(maker.listSideChats).toHaveBeenCalledTimes(remoteAvailable ? 1 : 0);
      expect(maker.getSession).toHaveBeenCalledTimes(remoteAvailable ? 1 : 0);
    } finally { act(() => root.unmount()); }
  });

  it('navigates once after native dismissal; reopening cancels an old selection', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div'), root = createRoot(host);
    const maker = { listSideChats: vi.fn(async () => [child]), getSession: vi.fn(async (id: string) => id === main.id ? main : child) };
    const onSelect = vi.fn(), onClose = vi.fn();
    const update = async (visible: boolean) => act(async () => root.render(<Picker visible={visible} session={main} maker={maker} onSelect={onSelect} onClose={onClose} onCreate={async () => child} />));
    try {
      await update(true);
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.open.child"]')!.click());
      expect(onClose).toHaveBeenCalledTimes(1); expect(onSelect).not.toHaveBeenCalled();
      await update(false);
      act(() => { sheet.props.onClosed(); sheet.props.onClosed(); });
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(child);
      onSelect.mockClear(); await update(true);
      act(() => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.create"]')!.click());
      await act(async () => {});
      await update(false); await update(true); await update(false);
      act(() => sheet.props.onClosed());
      expect(onSelect).not.toHaveBeenCalled();
    } finally { act(() => root.unmount()); }
  });

  it('opens the new child while the existing follow-ups are still loading', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div'), root = createRoot(host);
    let finish!: (rows: typeof child[]) => void;
    const maker = { listSideChats: () => new Promise<typeof child[]>(resolve => { finish = resolve; }), getSession: vi.fn() };
    const onCreate = vi.fn(async () => child), onSelect = vi.fn(), onClose = vi.fn();
    try {
      await act(async () => root.render(<Picker visible session={main} maker={maker} onClose={onClose} onSelect={onSelect} onCreate={onCreate} />));
      const button = host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.create"]')!;
      await act(async () => { button.click(); button.click(); });
      expect(onCreate).toHaveBeenCalledExactlyOnceWith(main);
      expect(onClose).toHaveBeenCalledOnce();
      act(() => sheet.props.onClosed());
      expect(onSelect).toHaveBeenCalledExactlyOnceWith(child);
      await act(async () => finish([]));
    } finally { act(() => root.unmount()); }
  });

  it('ignores a previous task list that completes after switching tasks', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const host = document.createElement('div'), root = createRoot(host);
    let finish!: (rows: typeof child[]) => void;
    const maker = { listSideChats: vi.fn((id: string) => id === main.id ? new Promise<typeof child[]>(resolve => { finish = resolve; }) : Promise.resolve([])), getSession: vi.fn(async (id: string) => id === child.id ? child : { ...main, id }) };
    const render = async (id: string) => act(async () => root.render(<Picker visible session={{ ...main, id }} maker={maker} onClose={() => {}} onSelect={() => {}} onCreate={async () => null} />));
    try {
      await render(main.id); await render('other');
      await act(async () => finish([child]));
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).toBeNull();
      expect(host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.create"]')?.disabled).toBe(false);
    } finally { act(() => root.unmount()); }
  });

  it('closes a non-current follow-up row in place and keeps the picker open', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const second = { ...child, id: 'child-2' };
    const maker = {
      listSideChats: vi.fn(async () => [child, second]),
      getSession: vi.fn(async (id: string) => id === main.id ? main : id === child.id ? child : second),
    };
    const onClose = vi.fn();
    const onCloseSideChat = vi.fn(async () => 'closed' as const);
    const host = document.createElement('div'), root = createRoot(host);
    try {
      await act(async () => root.render(
        <Picker visible session={main} maker={maker} onClose={onClose} onSelect={() => {}} onCreate={async () => null} onCloseSideChat={onCloseSideChat} />,
      ));
      expect(host.querySelector('[data-testid="session.sideChat.close.child"]')).not.toBeNull();
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.close.child"]')!.click());
      expect(onCloseSideChat).toHaveBeenCalledExactlyOnceWith(child, undefined);
      expect(onClose).not.toHaveBeenCalled();
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.child-2"]')).not.toBeNull();
    } finally { act(() => root.unmount()); }
  });

  it('lists only follow-ups to switch to when opened inside a side chat', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const maker = {
      listSideChats: vi.fn(async () => [child]),
      getSession: vi.fn(async (id: string) => id === main.id ? main : child),
    };
    const host = document.createElement('div'), root = createRoot(host);
    const render = async (session: typeof main) => act(async () => root.render(
      <Picker key={session.id} visible session={session} maker={maker} onClose={() => {}} onSelect={() => {}} onCreate={async () => null} />,
    ));
    const actionIds = () => [...host.querySelectorAll('[data-testid^="session.sideChat."]')]
      .map(node => node.getAttribute('data-testid')).filter(id => id !== 'session.sideChat.sheet');
    try {
      await render(child);
      expect(actionIds()).toEqual(['session.sideChat.open.child']);
      await render(main);
      expect(actionIds()).toEqual(['session.sideChat.create', 'session.sideChat.open.child']);
    } finally { act(() => root.unmount()); }
  });

  it('defers store removal until onClosed when closing the currently open side chat from the picker', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const maker = {
      listSideChats: vi.fn(async () => [child]),
      getSession: vi.fn(async (id: string) => id === main.id ? main : child),
    };
    const onClose = vi.fn();
    const commitRemoval = vi.fn();
    const onCloseSideChat = vi.fn(async (_row: unknown, opts?: { deferCommit?: (fn: () => void) => void }) => {
      opts?.deferCommit?.(commitRemoval);
      return 'closed' as const;
    });
    const host = document.createElement('div'), root = createRoot(host);
    try {
      await act(async () => root.render(
        <Picker visible session={child} maker={maker} onClose={onClose} onSelect={() => {}} onCreate={async () => null} onCloseSideChat={onCloseSideChat} />,
      ));
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')?.textContent)
        .toContain(' \u00b7 session.sideChat.current');
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.close.child"]')!.click());
      expect(onClose).toHaveBeenCalledOnce();
      expect(commitRemoval).not.toHaveBeenCalled();
      act(() => sheet.props.onClosed());
      expect(commitRemoval).toHaveBeenCalledOnce();
    } finally { act(() => root.unmount()); }
  });

  it('keeps the row and shows closeFailed when closing a follow-up fails', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const maker = {
      listSideChats: vi.fn(async () => [child]),
      getSession: vi.fn(async (id: string) => id === main.id ? main : child),
    };
    const onCloseSideChat = vi.fn(async () => { throw new Error('NETWORK'); });
    const host = document.createElement('div'), root = createRoot(host);
    try {
      await act(async () => root.render(
        <Picker visible session={main} maker={maker} onClose={() => {}} onSelect={() => {}} onCreate={async () => null} onCloseSideChat={onCloseSideChat} />,
      ));
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.close.child"]')!.click());
      expect(host.textContent).toContain('session.sideChat.closeFailed');
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
    } finally { act(() => root.unmount()); }
  });

  it('allows closing an offline pending draft directly from the picker', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    const draft = { ...child, id: 'offline-draft', pendingLocalCreation: true };
    const maker = {
      listSideChats: vi.fn(),
      getSession: vi.fn(),
    };
    const onCloseSideChat = vi.fn(async () => 'closed' as const);
    const host = document.createElement('div'), root = createRoot(host);
    try {
      await act(async () => root.render(
        <Picker visible session={main} maker={maker} remoteAvailable={false} readPending={async () => [draft]}
          onClose={() => {}} onSelect={() => {}} onCreate={async () => null} onCloseSideChat={onCloseSideChat} />,
      ));
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.close.offline-draft"]')!.click());
      expect(onCloseSideChat).toHaveBeenCalledExactlyOnceWith(draft, undefined);
      expect(host.querySelector('[data-testid="session.sideChat.open.offline-draft"]')).toBeNull();
    } finally { act(() => root.unmount()); }
  });
  it('preserves cached follow-ups when reopened offline and clears them once host confirms empty online', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner('acct-side-offline-cache', 'global');
    sideChatsCache.clear();
    const deviceMain = { ...main, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const deviceChild = { ...child, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const maker = {
      listSideChats: vi.fn(async () => [deviceChild]),
      getSession: vi.fn(async (id: string) => (id === deviceMain.id ? deviceMain : deviceChild)),
    };
    const readPending = vi.fn(async (): Promise<RemoteSession[]> => []);
    const onCloseSideChat = vi.fn(async () => 'closed' as const);
    const host = document.createElement('div');
    let root = createRoot(host);
    const renderSheet = async (visible: boolean, remoteAvailable: boolean) => act(async () => {
      root.render(
        <Picker
          visible={visible}
          session={deviceMain}
          maker={maker}
          remoteAvailable={remoteAvailable}
          readPending={readPending}
          onClose={() => {}}
          onSelect={() => {}}
          onCreate={async () => null}
          onCloseSideChat={onCloseSideChat}
        />,
      );
    });
    try {
      await renderSheet(true, true);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
      expect(getCachedSideChats('device', 'main')?.rows.map(row => row.id)).toEqual(['child']);

      await renderSheet(false, true);
      await renderSheet(true, false);
      expect(host.textContent).toContain('session.sideChat.loadFailed');
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.close.child"]')).toBeNull();
      expect(maker.listSideChats).toHaveBeenCalledTimes(1);

      act(() => root.unmount());
      root = createRoot(host);
      await renderSheet(true, false);
      expect(host.textContent).toContain('session.sideChat.loadFailed');
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
      expect(maker.listSideChats).toHaveBeenCalledTimes(1);

      maker.listSideChats.mockResolvedValue([]);
      await renderSheet(true, true);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).toBeNull();
      expect(getCachedSideChats('device', 'main')?.rows).toEqual([]);
    } finally {
      sideChatsCache.clear();
      setMobileAuthOwner(null);
      act(() => root.unmount());
    }
  });

  it('merges cached host rows with offline pending drafts and drops discarded drafts on offline or failed reload', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner('acct-side-offline-merge', 'global');
    sideChatsCache.clear();
    const deviceMain = { ...main, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const deviceChild = { ...child, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const draft = { ...deviceChild, id: 'saved-draft', pendingLocalCreation: true };
    const duplicateOfHost = { ...deviceChild, pendingLocalCreation: true };
    putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', {
      rows: [deviceChild as unknown as RemoteSession],
      parent: deviceMain as unknown as RemoteSession,
      count: 1,
    });
    const maker = {
      listSideChats: vi.fn().mockRejectedValue(new Error('OFFLINE')),
      getSession: vi.fn().mockRejectedValue(new Error('OFFLINE')),
    };
    const readPending = vi.fn(async () => [duplicateOfHost, draft]);
    const onCloseSideChat = vi.fn(async () => 'closed' as const);
    const host = document.createElement('div');
    const root = createRoot(host);
    const renderSheet = async (visible: boolean, remoteAvailable: boolean) => act(async () => {
      root.render(
        <Picker
          visible={visible}
          session={deviceMain}
          maker={maker}
          remoteAvailable={remoteAvailable}
          readPending={readPending}
          onClose={() => {}}
          onSelect={() => {}}
          onCreate={async () => null}
          onCloseSideChat={onCloseSideChat}
        />,
      );
    });
    try {
      await renderSheet(true, false);
      expect(host.querySelectorAll('[data-testid="session.sideChat.open.child"]')).toHaveLength(1);
      expect(host.querySelector('[data-testid="session.sideChat.close.child"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.saved-draft"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.close.saved-draft"]')).not.toBeNull();
      expect(readPending).toHaveBeenLastCalledWith(deviceMain, new Set());

      readPending.mockResolvedValue([]);
      await renderSheet(false, false);
      await renderSheet(true, false);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.saved-draft"]')).toBeNull();

      readPending.mockResolvedValue([draft]);
      await renderSheet(true, true);
      expect(host.querySelector('[data-testid="session.sideChat.open.child"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.saved-draft"]')).not.toBeNull();
      expect(maker.listSideChats).toHaveBeenCalledTimes(1);
    } finally {
      sideChatsCache.clear();
      setMobileAuthOwner(null);
      act(() => root.unmount());
    }
  });

  it('keeps an optimistically created side chat confirmed via confirmedHostIds when reopened offline or on list failure', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner('acct-side-optimistic-confirmed', 'global');
    sideChatsCache.clear();
    const deviceMain = { ...main, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const optimisticPreview = { ...child, id: 'opt-child', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device', pendingLocalCreation: true };
    putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', {
      rows: [optimisticPreview as unknown as RemoteSession],
      parent: deviceMain as unknown as RemoteSession,
      confirmedHostIds: ['opt-child'],
      count: 1,
    });
    const maker = {
      listSideChats: vi.fn().mockRejectedValue(new Error('OFFLINE')),
      getSession: vi.fn().mockRejectedValue(new Error('OFFLINE')),
    };
    const readPending = vi.fn(async (): Promise<RemoteSession[]> => []);
    const onCloseSideChat = vi.fn(async () => 'closed' as const);
    const host = document.createElement('div');
    const root = createRoot(host);
    const renderSheet = async (remoteAvailable: boolean) => act(async () => {
      root.render(
        <Picker
          visible
          session={deviceMain}
          maker={maker}
          remoteAvailable={remoteAvailable}
          readPending={readPending}
          onClose={() => {}}
          onSelect={() => {}}
          onCreate={async () => null}
          onCloseSideChat={onCloseSideChat}
        />,
      );
    });
    try {
      await renderSheet(false);
      expect(host.querySelector('[data-testid="session.sideChat.open.opt-child"]')).not.toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.close.opt-child"]')).toBeNull();

      await renderSheet(true);
      expect(host.querySelector('[data-testid="session.sideChat.open.opt-child"]')).not.toBeNull();
      expect(maker.listSideChats).toHaveBeenCalledTimes(1);
    } finally {
      sideChatsCache.clear();
      setMobileAuthOwner(null);
      act(() => root.unmount());
    }
  });

  it('reconciles live cache confirmations completed during a failing reload before pruning pending rows', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner('acct-side-midflight-confirm', 'global');
    sideChatsCache.clear();
    const deviceMain = { ...main, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const optimisticPreview = { ...child, id: 'opt-race', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device', pendingLocalCreation: true };
    const confirmedRow = { ...child, id: 'opt-race', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const scope = captureSideChatsCacheScope();
    putCachedSideChats(scope, 'device', 'main', {
      rows: [optimisticPreview as unknown as RemoteSession],
      parent: deviceMain as unknown as RemoteSession,
      count: 1,
    });
    let rejectList!: (err: Error) => void;
    const maker = {
      listSideChats: vi.fn(() => new Promise<Array<{ id: string }>>((_resolve, reject) => { rejectList = reject; })),
      getSession: vi.fn(async () => deviceMain),
    };
    const readPending = vi.fn(async (): Promise<RemoteSession[]> => []);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <Picker
            visible
            session={deviceMain}
            maker={maker}
            remoteAvailable
            readPending={readPending}
            onClose={() => {}}
            onSelect={() => {}}
            onCreate={async () => null}
          />,
        );
      });
      sideChatsCache.upsertRow('device', 'main', confirmedRow as unknown as RemoteSession, scope);
      await act(async () => {
        rejectList(new Error('TIMEOUT'));
      });
      expect(host.querySelector('[data-testid="session.sideChat.open.opt-race"]')).not.toBeNull();
    } finally {
      sideChatsCache.clear();
      setMobileAuthOwner(null);
      act(() => root.unmount());
    }
  });

  it('does not resurrect a row closed mid-flight when the background reload fails', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner('acct-side-midflight-close', 'global');
    sideChatsCache.clear();
    const deviceMain = { ...main, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const first = { ...child, id: 'child-1', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const second = { ...child, id: 'child-2', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', {
      rows: [first as unknown as RemoteSession, second as unknown as RemoteSession],
      parent: deviceMain as unknown as RemoteSession,
      confirmedHostIds: ['child-1', 'child-2'],
      count: 2,
    });
    let rejectList!: (err: Error) => void;
    const maker = {
      listSideChats: vi.fn(() => new Promise<Array<{ id: string }>>((_resolve, reject) => { rejectList = reject; })),
      getSession: vi.fn(async () => deviceMain),
    };
    const onCloseSideChat = vi.fn(async () => 'closed' as const);
    const readPending = vi.fn(async (): Promise<RemoteSession[]> => []);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <Picker
            visible
            session={deviceMain}
            maker={maker}
            remoteAvailable
            readPending={readPending}
            onClose={() => {}}
            onSelect={() => {}}
            onCreate={async () => null}
            onCloseSideChat={onCloseSideChat}
          />,
        );
      });
      await act(async () => host.querySelector<HTMLButtonElement>('[data-testid="session.sideChat.close.child-1"]')!.click());
      expect(host.querySelector('[data-testid="session.sideChat.open.child-1"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.child-2"]')).not.toBeNull();

      await act(async () => {
        rejectList(new Error('TIMEOUT'));
      });
      expect(host.querySelector('[data-testid="session.sideChat.open.child-1"]')).toBeNull();
      expect(host.querySelector('[data-testid="session.sideChat.open.child-2"]')).not.toBeNull();
    } finally {
      sideChatsCache.clear();
      setMobileAuthOwner(null);
      act(() => root.unmount());
    }
  });

  it('ignores stale reload reconciliation after an auth owner switch mid-flight', async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner('acct-side-owner-a', 'global');
    sideChatsCache.clear();
    const deviceMain = { ...main, deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const ownerARow = { ...child, id: 'owner-a-child', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    const ownerBRow = { ...child, id: 'owner-b-child', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', {
      rows: [ownerARow as unknown as RemoteSession],
      parent: deviceMain as unknown as RemoteSession,
      confirmedHostIds: ['owner-a-child'],
      count: 1,
    });
    let rejectList!: (err: Error) => void;
    const maker = {
      listSideChats: vi.fn(() => new Promise<Array<{ id: string }>>((_resolve, reject) => { rejectList = reject; })),
      getSession: vi.fn(async () => deviceMain),
    };
    const readPending = vi.fn(async (): Promise<RemoteSession[]> => []);
    const host = document.createElement('div');
    const root = createRoot(host);
    try {
      await act(async () => {
        root.render(
          <Picker
            visible
            session={deviceMain}
            maker={maker}
            remoteAvailable
            readPending={readPending}
            onClose={() => {}}
            onSelect={() => {}}
            onCreate={async () => null}
          />,
        );
      });
      setMobileAuthOwner('acct-side-owner-b', 'global');
      putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', {
        rows: [ownerBRow as unknown as RemoteSession],
        parent: deviceMain as unknown as RemoteSession,
        confirmedHostIds: ['owner-b-child'],
        count: 1,
      });
      await act(async () => {
        rejectList(new Error('DISCONNECTED'));
      });
      expect(host.querySelector('[data-testid="session.sideChat.open.owner-b-child"]')).toBeNull();
    } finally {
      sideChatsCache.clear();
      setMobileAuthOwner(null);
      act(() => root.unmount());
    }
  });
});

describe('side chat summary count', () => {
  function mount(
    maker: Parameters<typeof useSideChatCount>[0]['maker'],
    readPendingIds?: Parameters<typeof useSideChatCount>[0]['readPendingIds'],
    subscribePending?: Parameters<typeof useSideChatCount>[0]['subscribePending'],
  ) {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    summaryStore.rows = [];
    const host = document.createElement('div'), root = createRoot(host);
    const Probe = (props: { sessionId: string; enabled: boolean; remoteAvailable: boolean; refreshKey: string }) =>
      <output>{useSideChatCount({ ...props, deviceId: 'device', maker, owner: getMobileAuthOwner(), readPendingIds, subscribePending })}</output>;
    return {
      count: () => Number(host.textContent),
      render: async ({ sessionId = 'main', enabled = true, remoteAvailable = true, focused = true, refreshKey = '' } = {}) => act(async () => {
        root.render(<Focus.Provider value={focused}><Probe sessionId={sessionId} enabled={enabled} remoteAvailable={remoteAvailable} refreshKey={refreshKey} /></Focus.Provider>);
      }),
      close: () => act(() => root.unmount()),
    };
  }

  it('counts unseen host children and refreshes after focus and picker changes', async () => {
    const listSideChats = vi.fn(async () => [] as { id: string }[]);
    const ui = mount({ listSideChats });
    try {
      await ui.render({ enabled: false });
      expect(ui.count()).toBe(0); expect(listSideChats).not.toHaveBeenCalled();
      await ui.render(); expect(ui.count()).toBe(0);
      await ui.render({ focused: false });
      listSideChats.mockResolvedValue([{ id: 'unseen' }, { id: 'another' }]);
      await ui.render(); expect(ui.count()).toBe(2);
      listSideChats.mockResolvedValue([]);
      await ui.render({ refreshKey: 'picker-closed' }); expect(ui.count()).toBe(0);
    } finally { ui.close(); }
  });

  it('prepares unseen rows in the background so entering needs no extra wait', async () => {
    const previousOwner = getMobileAuthOwner().accountKey;
    setMobileAuthOwner('prefetch-user');
    const getSession = vi.fn(async () => child as unknown as RemoteSession);
    const ui = mount({ listSideChats: vi.fn(async () => [{ id: 'child' }]), getSession });
    try {
      await ui.render();
      expect(getSession).toHaveBeenCalledExactlyOnceWith('child');
      expect(getCachedSideChats('device', 'main')?.rows.map(row => row.id)).toEqual(['child']);
      await ui.render({ refreshKey: 'again' });
      expect(getSession).toHaveBeenCalledOnce(); expect(ui.count()).toBe(1);
    } finally { ui.close(); sideChatsCache.clear(); setMobileAuthOwner(previousOwner); }
  });

  it('updates on child membership changes, but does not query on unrelated store notifications', async () => {
    const listSideChats = vi.fn(async () => [] as { id: string }[]);
    const ui = mount({ listSideChats });
    const notify = async (rows: any[]) => act(async () => {
      summaryStore.rows = rows; summaryStore.listeners.forEach(listener => listener());
    });
    try {
      await ui.render();
      await notify([{ ...child, deviceLinkDeviceId: 'another-device' }]);
      expect(listSideChats).toHaveBeenCalledTimes(1); expect(ui.count()).toBe(0);
      listSideChats.mockResolvedValue([child]);
      await notify([{ ...child, deviceLinkDeviceId: 'device' }]);
      expect(ui.count()).toBe(1);
      await notify([{ ...child, status: 'archived', deviceLinkDeviceId: 'device' }]);
      expect(ui.count()).toBe(1);
      listSideChats.mockResolvedValue([]);
      await notify([{ ...child, status: 'deleted', deviceLinkDeviceId: 'device' }]);
      expect(ui.count()).toBe(0);
    } finally { ui.close(); }
    expect(summaryStore.listeners.size).toBe(0);
  });

  it('refreshes unseen children from a device reseed while the parent stays focused', async () => {
    const listSideChats = vi.fn(async () => [] as { id: string }[]);
    const ui = mount({ listSideChats });
    const created = (deviceId: string) => act(async () => {
      summaryStore.reseed.get(deviceId)?.forEach(listener => listener());
    });
    try {
      await ui.render();
      listSideChats.mockResolvedValue([child]);
      await created('another-device');
      expect(listSideChats).toHaveBeenCalledTimes(1);
      await created('device');
      expect(ui.count()).toBe(1);
      expect(summaryStore.rows).toEqual([]);
      listSideChats.mockResolvedValue([]);
      await created('device');
      expect(ui.count()).toBe(0);
      await ui.render({ focused: false });
      await created('device');
      expect(listSideChats).toHaveBeenCalledTimes(3);
    } finally { ui.close(); }
    expect(summaryStore.reseed.get('device')?.size ?? 0).toBe(0);
  });

  it('ignores late results after switching tasks or after a newer refresh', async () => {
    const pending: Array<(rows: { id: string }[]) => void> = [];
    const ui = mount({ listSideChats: () => new Promise(resolve => pending.push(resolve)) });
    try {
      await ui.render(); await ui.render({ sessionId: 'other' });
      await act(async () => pending[0]!([child])); expect(ui.count()).toBe(0);
      await ui.render({ sessionId: 'other', refreshKey: 'newer' });
      await act(async () => pending[2]!([]));
      await act(async () => pending[1]!([child])); expect(ui.count()).toBe(0);
    } finally { ui.close(); }
  });

  it('leaves the optional entry absent on an older host without list support', async () => {
    const ui = mount({ listSideChats: async () => { throw new Error('CHANNEL_NOT_ALLOWED'); } });
    try { await ui.render(); expect(ui.count()).toBe(0); } finally { ui.close(); }
  });

  it('counts persisted pending drafts, deduplicates host IDs, and skips stale draft reads', async () => {
    const pending: Array<(rows: { id: string }[]) => void> = [];
    const readPendingIds = vi.fn(async (hostIds?: ReadonlySet<string>) =>
      ['draft-only', child.id].filter(id => !hostIds?.has(id)));
    const ui = mount({ listSideChats: () => new Promise(resolve => pending.push(resolve)) }, readPendingIds);
    try {
      await ui.render();
      await act(async () => pending[0]!([]));
      expect(ui.count()).toBe(2);
      await ui.render({ refreshKey: 'confirmed' });
      await act(async () => pending[1]!([child]));
      expect(ui.count()).toBe(2);
      readPendingIds.mockClear();
      await ui.render({ sessionId: 'other' });
      await ui.render({ sessionId: 'other', refreshKey: 'newer' });
      await act(async () => pending[2]!([]));
      expect(readPendingIds).not.toHaveBeenCalled();
    } finally { ui.close(); }
  });

  it.each([false, true])('shows saved drafts without confirmed host IDs (remoteAvailable=%s)', async remoteAvailable => {
    const listSideChats = vi.fn().mockRejectedValue(new Error('OFFLINE'));
    const readPendingIds = vi.fn(async () => ['draft-only']);
    const ui = mount({ listSideChats }, readPendingIds);
    try {
      await ui.render({ remoteAvailable });
      expect(ui.count()).toBe(1);
      expect(listSideChats).toHaveBeenCalledTimes(remoteAvailable ? 1 : 0);
      expect(readPendingIds).toHaveBeenCalledExactlyOnceWith(undefined);
      listSideChats.mockResolvedValue([child]);
      await ui.render({ refreshKey: 'reconnected' });
      expect(ui.count()).toBe(2);
    } finally { ui.close(); }
  });

  it('keeps the cached host count when the refresh fails before any host IDs are confirmed', async () => {
    setMobileAuthOwner('acct-side-count', 'global');
    putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', { rows: [], count: 3 });
    const listSideChats = vi.fn().mockRejectedValue(new Error('OFFLINE'));
    const ui = mount({ listSideChats }, vi.fn(async (): Promise<string[]> => []));
    try {
      await ui.render();
      expect(ui.count()).toBe(3);
      await ui.render({ refreshKey: 'retry' });
      expect(ui.count()).toBe(3);
      expect(getCachedSideChats('device', 'main')?.count).toBe(3);
    } finally { ui.close(); }
  });

  it('does not shadow store-hydrated rows with an empty entry when the host refresh fails and no cache exists', async () => {
    setMobileAuthOwner('acct-side-hydrate', 'global');
    const stored = { ...child, id: 'stored-child', parentSessionId: 'main', deviceLinkDeviceId: 'device', canonicalDeviceId: 'device' };
    summaryStore.rows = [stored];
    const listSideChats = vi.fn().mockRejectedValue(new Error('OFFLINE'));
    const ui = mount({ listSideChats }, vi.fn(async (): Promise<string[]> => []));
    summaryStore.rows = [stored];
    try {
      await ui.render();
      expect(getCachedSideChats('device', 'main')?.rows.map(row => row.id)).toEqual(['stored-child']);
    } finally { summaryStore.rows = []; ui.close(); }
  });

  it('counts the union of cached rows and pending drafts when host IDs are unavailable', async () => {
    setMobileAuthOwner('acct-side-union', 'global');
    const rows = ['r1', 'r2', 'r3'].map(id => ({ ...child, id }));
    putCachedSideChats(captureSideChatsCacheScope(), 'device', 'main', { rows: rows as unknown as RemoteSession[] });
    const listSideChats = vi.fn().mockRejectedValue(new Error('OFFLINE'));
    const ui = mount({ listSideChats }, vi.fn(async (): Promise<string[]> => ['draft-1', 'draft-2']));
    try {
      await ui.render();
      expect(ui.count()).toBe(5);
    } finally { ui.close(); }
  });

  it('keeps known follow-ups on refresh failure until the host confirms an empty list', async () => {
    const listSideChats = vi.fn().mockResolvedValue([child]);
    const readPendingIds = vi.fn(async (): Promise<string[]> => []);
    const ui = mount({ listSideChats }, readPendingIds);
    try {
      await ui.render();
      expect(ui.count()).toBe(1);

      listSideChats.mockRejectedValue(new Error('TIMEOUT'));
      await ui.render({ refreshKey: 'timeout' });
      expect(ui.count()).toBe(1);
      expect(readPendingIds).toHaveBeenLastCalledWith(undefined);

      readPendingIds.mockResolvedValue([child.id, 'local-draft']);
      await ui.render({ remoteAvailable: false });
      expect(ui.count()).toBe(2);
      expect(listSideChats).toHaveBeenCalledTimes(2);

      readPendingIds.mockResolvedValue([]);
      listSideChats.mockResolvedValue([]);
      await ui.render({ refreshKey: 'reconnected' });
      expect(ui.count()).toBe(0);
      expect(readPendingIds).toHaveBeenLastCalledWith(new Set());
    } finally { ui.close(); }
  });

  it('matches side-chat membership and pending drafts on a re-linked stale shard via canonicalDeviceId', async () => {
    const listSideChats = vi.fn(async () => [] as { id: string }[]);
    const ui = mount({ listSideChats });
    const notify = async (rows: any[]) => act(async () => {
      summaryStore.rows = rows; summaryStore.listeners.forEach(listener => listener());
    });
    try {
      await ui.render();
      expect(ui.count()).toBe(0);
      await notify([{
        ...child,
        id: 'pending-relinked',
        pendingLocalCreation: true,
        deviceLinkDeviceId: 'old-device',
        canonicalDeviceId: 'device',
      }]);
      expect(listSideChats).toHaveBeenCalledTimes(2);
      expect(ui.count()).toBe(1);
    } finally {
      summaryStore.rows = [];
      ui.close();
    }
  });

  it('refreshes offline draft counts immediately when subscribePending fires', async () => {
    let pendingIds = ['offline-draft'];
    const listeners = new Set<() => void>();
    const ui = mount(
      { listSideChats: vi.fn() },
      vi.fn(async () => pendingIds),
      (listener) => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    );
    try {
      await ui.render({ remoteAvailable: false });
      expect(ui.count()).toBe(1);
      pendingIds = [];
      await act(async () => { listeners.forEach((listener) => listener()); });
      expect(ui.count()).toBe(0);
    } finally { ui.close(); }
  });

  it('opens an existing side chat when an older empty count writeback finishes after readPendingIds during entry recheck', async () => {
    const previousOwner = getMobileAuthOwner().accountKey;
    setMobileAuthOwner('acct-side-interleave', 'global');
    putCachedSideChats(captureSideChatsCacheScope('device'), 'device', 'main', { confirmedHostIds: [], count: 0 });
    let finishPending!: (ids: readonly string[]) => void;
    const readPendingIds = vi.fn(() => new Promise<readonly string[]>(resolve => { finishPending = resolve; }));
    const countListSideChats = vi.fn(async () => [] as { id: string }[]);
    const ui = mount({ listSideChats: countListSideChats }, readPendingIds);
    try {
      await ui.render();
      expect(countListSideChats).toHaveBeenCalledTimes(1);
      expect(readPendingIds).toHaveBeenCalledTimes(1);

      let resolveEntryList!: (rows: Array<{ id: string }>) => void;
      const remoteRow = {
        ...child,
        id: 'created-elsewhere',
        userId: 'acct-side-interleave',
        title: 'Side chat',
        workingDir: '/project',
        workspaceKind: 'project',
        agentKind: 'cc',
        model: 'selected',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        userSendAt: null,
        createdAt: '2026-01-02T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
      } as unknown as RemoteSession;
      const entryMaker = {
        listSideChats: vi.fn(() => new Promise<Array<{ id: string }>>(resolve => { resolveEntryList = resolve; })),
        getSession: vi.fn(async () => remoteRow),
      };
      const entryPromise = resolveSideChatEntry({
        parent: { ...remoteRow, id: 'main', source: undefined, parentSessionId: undefined },
        deviceId: 'device',
        maker: entryMaker,
        remoteAvailable: true,
        readPending: async () => [],
      });

      await act(async () => { finishPending([]); });
      resolveEntryList([{ id: 'created-elsewhere' }]);
      await expect(entryPromise).resolves.toMatchObject({ kind: 'open', row: { id: 'created-elsewhere' } });
      expect(getCachedSideChats('device', 'main')?.confirmedHostIds).toEqual(['created-elsewhere']);
    } finally {
      ui.close();
      sideChatsCache.clear();
      setMobileAuthOwner(previousOwner);
    }
  });

  it('does not let a delayed empty count writeback overwrite a fresher non-empty entry recheck in cache', async () => {
    const previousOwner = getMobileAuthOwner().accountKey;
    setMobileAuthOwner('acct-side-interleave-late', 'global');
    putCachedSideChats(captureSideChatsCacheScope('device'), 'device', 'main', { confirmedHostIds: [], count: 0 });
    let finishPending!: (ids: readonly string[]) => void;
    const readPendingIds = vi.fn(() => new Promise<readonly string[]>(resolve => { finishPending = resolve; }));
    const ui = mount({ listSideChats: vi.fn(async () => [] as { id: string }[]) }, readPendingIds);
    try {
      await ui.render();
      const remoteRow = {
        ...child,
        id: 'created-elsewhere-2',
        userId: 'acct-side-interleave-late',
        title: 'Side chat',
        workingDir: '/project',
        workspaceKind: 'project',
        agentKind: 'cc',
        model: 'selected',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        userSendAt: null,
        createdAt: '2026-01-02T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
      } as unknown as RemoteSession;
      const entryMaker = {
        listSideChats: vi.fn(async () => [{ id: 'created-elsewhere-2' }]),
        getSession: vi.fn(async () => remoteRow),
      };
      await expect(resolveSideChatEntry({
        parent: { ...remoteRow, id: 'main', source: undefined, parentSessionId: undefined },
        deviceId: 'device',
        maker: entryMaker,
        remoteAvailable: true,
        readPending: async () => [],
      })).resolves.toMatchObject({ kind: 'open', row: { id: 'created-elsewhere-2' } });

      await act(async () => { finishPending([]); });
      expect(getCachedSideChats('device', 'main')?.confirmedHostIds).toEqual(['created-elsewhere-2']);
      expect(ui.count()).toBe(1);
    } finally {
      ui.close();
      sideChatsCache.clear();
      setMobileAuthOwner(previousOwner);
    }
  });

  it('rechecks serially and opens an existing side chat when an older hanging count RPC resolves empty after entry recheck starts', async () => {
    const previousOwner = getMobileAuthOwner().accountKey;
    setMobileAuthOwner('acct-side-rpc-race', 'global');
    putCachedSideChats(captureSideChatsCacheScope('device'), 'device', 'main', { confirmedHostIds: [], count: 0 });
    let resolveCountList!: (rows: Array<{ id: string }>) => void;
    const countListSideChats = vi.fn(() => new Promise<Array<{ id: string }>>(resolve => { resolveCountList = resolve; }));
    const ui = mount({ listSideChats: countListSideChats }, async () => []);
    try {
      await ui.render();
      expect(countListSideChats).toHaveBeenCalledTimes(1);

      let resolveEntryList!: (rows: Array<{ id: string }>) => void;
      const remoteRow = {
        ...child,
        id: 'created-during-count-rpc',
        userId: 'acct-side-rpc-race',
        title: 'Side chat',
        workingDir: '/project',
        workspaceKind: 'project',
        agentKind: 'cc',
        model: 'selected',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        userSendAt: null,
        createdAt: '2026-01-02T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
      } as unknown as RemoteSession;
      const entryMaker = {
        listSideChats: vi.fn()
          .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(resolve => { resolveEntryList = resolve; }))
          .mockResolvedValueOnce([{ id: 'created-during-count-rpc' }]),
        getSession: vi.fn(async () => remoteRow),
      };
      const entryPromise = resolveSideChatEntry({
        parent: { ...remoteRow, id: 'main', source: undefined, parentSessionId: undefined },
        deviceId: 'device',
        maker: entryMaker,
        remoteAvailable: true,
        readPending: async () => [],
      });

      await act(async () => { resolveCountList([]); });
      resolveEntryList([{ id: 'created-during-count-rpc' }]);
      await expect(entryPromise).resolves.toMatchObject({ kind: 'open', row: { id: 'created-during-count-rpc' } });
      expect(entryMaker.listSideChats).toHaveBeenCalledTimes(1);
      expect(getCachedSideChats('device', 'main')?.confirmedHostIds).toEqual(['created-during-count-rpc']);
    } finally {
      ui.close();
      sideChatsCache.clear();
      setMobileAuthOwner(previousOwner);
    }
  });

  it('rechecks serially when an earlier count RPC observes a fresher non-empty list before a later entry request returns empty', async () => {
    const previousOwner = getMobileAuthOwner().accountKey;
    setMobileAuthOwner('acct-side-earlier-count-fresher', 'global');
    putCachedSideChats(captureSideChatsCacheScope('device'), 'device', 'main', { confirmedHostIds: [], count: 0 });
    let resolveCountList!: (rows: Array<{ id: string }>) => void;
    const countListSideChats = vi.fn(() => new Promise<Array<{ id: string }>>(resolve => { resolveCountList = resolve; }));
    const ui = mount({ listSideChats: countListSideChats }, async () => []);
    try {
      await ui.render();
      expect(countListSideChats).toHaveBeenCalledTimes(1);

      let resolveEntryList!: (rows: Array<{ id: string }>) => void;
      const remoteRow = {
        ...child,
        id: 'created-seen-by-earlier-count',
        userId: 'acct-side-earlier-count-fresher',
        title: 'Side chat',
        workingDir: '/project',
        workspaceKind: 'project',
        agentKind: 'cc',
        model: 'selected',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        userSendAt: null,
        createdAt: '2026-01-02T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
      } as unknown as RemoteSession;
      const entryMaker = {
        listSideChats: vi.fn()
          .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(resolve => { resolveEntryList = resolve; }))
          .mockResolvedValueOnce([{ id: 'created-seen-by-earlier-count' }]),
        getSession: vi.fn(async () => remoteRow),
      };
      const entryPromise = resolveSideChatEntry({
        parent: { ...remoteRow, id: 'main', source: undefined, parentSessionId: undefined },
        deviceId: 'device',
        maker: entryMaker,
        remoteAvailable: true,
        readPending: async () => [],
      });

      await act(async () => { resolveCountList([{ id: 'created-seen-by-earlier-count' }]); });
      resolveEntryList([]);
      await expect(entryPromise).resolves.toMatchObject({ kind: 'open', row: { id: 'created-seen-by-earlier-count' } });
      expect(entryMaker.listSideChats).toHaveBeenCalledTimes(2);
      expect(getCachedSideChats('device', 'main')?.confirmedHostIds).toEqual(['created-seen-by-earlier-count']);
    } finally {
      ui.close();
      sideChatsCache.clear();
      setMobileAuthOwner(previousOwner);
    }
  });

  it('does not discard a serial entry recheck when an older count RPC resolves empty during the recheck', async () => {
    const previousOwner = getMobileAuthOwner().accountKey;
    setMobileAuthOwner('acct-side-recheck-stale-count', 'global');
    putCachedSideChats(captureSideChatsCacheScope('device'), 'device', 'main', { confirmedHostIds: [], count: 0 });
    let resolveCountList!: (rows: Array<{ id: string }>) => void;
    const countListSideChats = vi.fn(() => new Promise<Array<{ id: string }>>(resolve => { resolveCountList = resolve; }));
    const ui = mount({ listSideChats: countListSideChats }, async () => []);
    try {
      await ui.render();
      expect(countListSideChats).toHaveBeenCalledTimes(1);

      let resolveFirstEntryList!: (rows: Array<{ id: string }>) => void;
      let resolveRecheckList!: (rows: Array<{ id: string }>) => void;
      const remoteRow = {
        ...child,
        id: 'existing-during-recheck',
        userId: 'acct-side-recheck-stale-count',
        title: 'Side chat',
        workingDir: '/project',
        workspaceKind: 'project',
        agentKind: 'cc',
        model: 'selected',
        effort: 'high',
        permissionMode: 'default',
        fastMode: false,
        userSendAt: null,
        createdAt: '2026-01-02T00:00:00Z',
        updatedAt: '2026-01-02T00:00:00Z',
      } as unknown as RemoteSession;
      const entryMaker = {
        listSideChats: vi.fn()
          .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(resolve => { resolveFirstEntryList = resolve; }))
          .mockImplementationOnce(() => new Promise<Array<{ id: string }>>(resolve => { resolveRecheckList = resolve; })),
        getSession: vi.fn(async () => remoteRow),
      };
      const entryPromise = resolveSideChatEntry({
        parent: { ...remoteRow, id: 'main', source: undefined, parentSessionId: undefined },
        deviceId: 'device',
        maker: entryMaker,
        remoteAvailable: true,
        readPending: async () => [],
      });

      // A newer non-empty confirmation arrives after entry starts, conflicting with entry's empty list and triggering serial recheck.
      putCachedSideChats(captureSideChatsCacheScope('device'), 'device', 'main', {
        confirmedHostIds: ['existing-during-recheck'],
        count: 1,
      });
      resolveFirstEntryList([]);
      await Promise.resolve();
      await Promise.resolve();
      expect(entryMaker.listSideChats).toHaveBeenCalledTimes(2);

      // The older count RPC (started before entry and recheck) resolves empty while the serial recheck is in flight.
      await act(async () => { resolveCountList([]); });
      resolveRecheckList([{ id: 'existing-during-recheck' }]);
      await expect(entryPromise).resolves.toMatchObject({ kind: 'open', row: { id: 'existing-during-recheck' } });
      expect(getCachedSideChats('device', 'main')?.confirmedHostIds).toEqual(['existing-during-recheck']);
    } finally {
      ui.close();
      sideChatsCache.clear();
      setMobileAuthOwner(previousOwner);
    }
  });
});
