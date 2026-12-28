// @vitest-environment jsdom
import React, { act, type ComponentType, type ReactNode } from 'react';
import { createRoot } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { Platform, StyleSheet, View } from 'react-native';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { AnimationVisibilityProvider } from '@/hooks/useLoopingAnimation';
import { useAdaptiveWindow } from '@/platform/AdaptiveWindowContext';
import { HomeActiveSelectionProvider } from '@/session/HomeActiveSelectionContext';
import type { MobileHomeProps } from '@/session/HomeSurface';
import { ResidentHomeList, ResidentHomeListProvider, useResidentHomeList } from '@/session/ResidentHomeList';
import { sessionPaneLayout } from '@/session/sessionPaneLayout';
import { RemoteSessionStoreSubscriptionGate, remoteSessionStore, useRemoteHomeSessions, useSessionRunning } from '@/session/remoteSessionStore';
import type { RemoteSession } from '@/session/types';
import { HOME_YIELD_MAX_MS, releaseYieldingHome, releaseYieldingHomeWhen, trackShownBody, useYieldToOpeningBody } from '@/session/homeYield';

const phone = vi.hoisted(() => ({ platform: 'android', width: 1000, late: null as (() => void)[] | null }));
vi.mock('expo-router', () => ({ useSegments: () => ['sessions', '[sessionId]'] }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/SessionPaneDivider', () => ({ PANE_DIVIDER_BAND: 24, PaneEdgeInsetProvider: ({ children }: { children: ReactNode }) => children,
  useSessionPaneDivider: () => ({ gesture: {}, edge: null, rowInset: 0 }) }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ useAdaptiveWindow: () => ({
  width: phone.width, height: 800, regularWidth: true, regularHeight: true, barEdge: 'right',
  insets: { top: 0, bottom: 0, left: 0, right: 0 }, regions: [], reservedRegionsSupported: false,
}) }));
vi.mock('react-native', async () => {
  const { useEffect, useImperativeHandle } = await import('react');
  return {
    AppState: { currentState: 'active', addEventListener: () => ({ remove() {} }) },
    Platform: { get OS() { return phone.platform; } },
    StyleSheet: { create: (value: unknown) => value, absoluteFill: {} },
    View: ({ children, onLayout, onTouchStart, testID, ref }: any) => {
      useImperativeHandle(ref, () => ({ measureInWindow: (callback: any) => { const answer = () => callback(0, 0, 400, 800); if (phone.late) phone.late.push(answer); else answer(); } }), []);
      useEffect(() => { onLayout?.(); }, [onLayout]);
      return <div data-testid={testID} onTouchStart={onTouchStart}>{children}</div>;
    },
  };
});
vi.mock('react-native-reanimated', async () => ({ default: { View: (await import('react-native')).View },
  runOnJS: (run: unknown) => run, useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: () => ({}) }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const home = ts.createSourceFile('HomeSurface.tsx', readFileSync('src/session/HomeSurface.tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const production = { MobileHome: '', list: '' };
(function visit(node: ts.Node) {
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'MobileHome') production.MobileHome = node.getText(home).replace('export ', '');
  if (ts.isConditionalExpression(node) && node.condition.getText(home) === 'residentList.enabled'
    && node.whenTrue.getText(home).includes('<ResidentHomeList')) production.list = node.getText(home);
  ts.forEachChild(node, visit);
})(home);
function build<T>(code: string, bindings: Record<string, unknown>): T {
  const { outputText } = ts.transpileModule(code, { fileName: 'page.tsx', compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } });
  return new Function('React', ...Object.keys(bindings), outputText)(React, ...Object.values(bindings)) as T;
}
const column = { yielding: [] as boolean[] };
function HomeScreenContent({ yielding }: { yielding: boolean }) {
  column.yielding.push(yielding);
  const residentList = useResidentHomeList(true);
  const rows = useRemoteHomeSessions();
  return build<ReactNode>(`return ${production.list};`, {
    residentList, ResidentHomeList, HomeActiveSelectionProvider, View, StyleSheet, releaseYieldingHome, activeSelection: {},
    screenFocused: true, active: true, yielding, embedded: true, chromeHeight: 0, edgePadding: { paddingLeft: 0, paddingRight: 0 },
    homeListNode: rows.map(row => <Row key={row.id} id={row.id} title={row.title ?? ''} />), homeListOverlays: null,
  });
}
const Row = ({ id, title }: { id: string; title: string }) => <button>{`${title} ${useSessionRunning(id)}`}</button>;
const MobileHome = build<ComponentType<MobileHomeProps>>(`${production.MobileHome}; return MobileHome;`, {
  useIsFocused: () => true, useAuth: () => ({ accountGeneration: 1 }), sessionPaneLayout, useAdaptiveWindow, Platform, useYieldToOpeningBody,
  AnimationVisibilityProvider, RemoteSessionStoreSubscriptionGate, HomeRosterProvider: ({ children }: { children: ReactNode }) => children, HomeScreenContent,
});
const seen: boolean[] = [];
function Column({ enabled = true }: { enabled?: boolean }) {
  seen.push(useYieldToOpeningBody(enabled));
  return null;
}
const roots: ReturnType<typeof createRoot>[] = [];
const open = (enabled = true) => {
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  act(() => root.render(<Column enabled={enabled} />));
};
beforeEach(() => { vi.useFakeTimers(); seen.length = 0; });
afterEach(() => {
  act(() => roots.splice(0).forEach(root => root.unmount()));
  document.body.replaceChildren(); remoteSessionStore.clear();
  Object.assign(phone, { platform: 'android', width: 1000, late: null }); vi.useRealTimers();
});

it('waits for the body or a touch, then never waits again', () => {
  open();
  expect(seen).toEqual([true]);
  act(() => releaseYieldingHome());
  expect(seen).toEqual([true, false]);
  act(() => { releaseYieldingHome(); vi.advanceTimersByTime(HOME_YIELD_MAX_MS); });
  expect(seen).toEqual([true, false]);
});

it('stops waiting on its own when no body ever appears', () => {
  open();
  act(() => { vi.advanceTimersByTime(HOME_YIELD_MAX_MS - 1); });
  expect(seen.at(-1)).toBe(true);
  act(() => { vi.advanceTimersByTime(1); });
  expect(seen.at(-1)).toBe(false);
});

it('forgets a page that was left halfway, and gives the next one its own wait', () => {
  open();
  act(() => { vi.advanceTimersByTime(HOME_YIELD_MAX_MS - 1); });
  act(() => roots.splice(0).forEach(root => root.unmount()));
  expect(vi.getTimerCount()).toBe(0);
  seen.length = 0;
  open();
  act(() => { vi.advanceTimersByTime(HOME_YIELD_MAX_MS - 1); });
  expect(seen).toEqual([true]);
  act(() => { vi.advanceTimersByTime(1); });
  expect(seen).toEqual([true, false]);
});

it('does not wait when a body is already on screen, and waits again once it is gone', () => {
  const hide = trackShownBody();
  open();
  expect(seen).toEqual([false]);
  hide();
  open();
  expect(seen).toEqual([false, true]);
  open(false);
  expect(seen.at(-1)).toBe(false);
});

it('holds on while the body is still finding its place, and lets go however that ends', () => {
  open();
  let placing = true;
  releaseYieldingHomeWhen(() => !placing);
  act(() => { vi.advanceTimersByTime(200); });
  expect(seen).toEqual([true]);
  placing = false;
  act(() => { vi.advanceTimersByTime(20); });
  expect(seen).toEqual([true, false]);
  expect(vi.getTimerCount()).toBe(0);
});

it('stops watching the body once it is left or nothing waits for it', () => {
  releaseYieldingHomeWhen(() => false);
  expect(vi.getTimerCount()).toBe(0);
  open();
  let placing = true;
  const stop = releaseYieldingHomeWhen(() => !placing);
  stop();
  placing = false;
  act(() => { vi.advanceTimersByTime(200); });
  expect(seen).toEqual([true]);
  releaseYieldingHomeWhen(() => false);
  act(() => { vi.advanceTimersByTime(HOME_YIELD_MAX_MS); });
  act(() => { vi.advanceTimersByTime(20); });
  expect(seen).toEqual([true, false]);
  expect(vi.getTimerCount()).toBe(0);
});

async function openColumn(props: MobileHomeProps = { width: 320, yieldsToBody: true }) {
  remoteSessionStore.clear();
  column.yielding = [];
  remoteSessionStore.setDeviceSessions('mac', 'Mac', [{ id: 'a', userId: 'owner', title: 'before', status: 'active', workingDir: '/repo', workspaceKind: 'project',
    model: 'model', agentKind: 'codex', effort: '', permissionMode: 'default', fastMode: false, userSendAt: null,
    createdAt: '2026-01-01T00:00:00Z', updatedAt: '2026-01-01T00:00:00Z' } as RemoteSession]);
  const page = document.createElement('div');
  document.body.appendChild(page);
  const root = createRoot(page);
  roots.push(root);
  await act(async () => root.render(<ResidentHomeListProvider><MobileHome {...props} /></ResidentHomeListProvider>));
  expect(page.textContent).toBe('before false');
  await act(async () => {
    remoteSessionStore.applyRemotePush('mac', 'local-db:sessions:patched', { sessionId: 'a', patch: { title: 'after' } });
    remoteSessionStore.setActiveSessionSnapshots('mac', { format: 'active-sessions-v2', sessions: [{ sessionId: 'a', isTurnRunning: true }] }, remoteSessionStore.captureActiveSessionSnapshotEpoch());
  });
  return page;
}

it.each([
  ['the opening body lands', () => releaseYieldingHome()],
  ['a finger lands on a row', (page: HTMLElement) => page.querySelector('button')!.dispatchEvent(new Event('touchstart', { bubbles: true }))],
  ['no body ever lands', () => { vi.advanceTimersByTime(HOME_YIELD_MAX_MS); }],
])('keeps the mounted column still, then shows everything that changed once %s', async (_when, end) => {
  const page = await openColumn();
  expect(page.textContent).toBe('before false');
  expect(column.yielding.at(-1)).toBe(true);
  await act(async () => end(page));
  expect(column.yielding.at(-1)).toBe(false);
  expect(page.textContent).toBe('after true');
});

it('lets the list move again when the page is left before its body lands', async () => {
  const page = await openColumn();
  expect(page.textContent).toBe('before false');
  await act(async () => roots.at(-1)!.render(<ResidentHomeListProvider>{null}</ResidentHomeListProvider>));
  expect(page.textContent).toBe('before true');
});

it('keeps the next page waiting when the previous one leaves and its measurement comes back late', async () => {
  remoteSessionStore.clear();
  const page = document.createElement('div');
  const root = createRoot(page);
  roots.push(root);
  const list = (name: string, title: string, yielding = true) => <ResidentHomeList key={name} focused yielding={yielding} top={0} left={0} right={0}><Row id="a" title={title} /></ResidentHomeList>;
  const show = (...lists: ReactNode[]) => act(async () => root.render(<ResidentHomeListProvider>{lists}</ResidentHomeListProvider>));
  const [previous, next] = [list('a', 'first, moved'), list('b', 'second')];
  await show(list('a', 'first'));
  phone.late = [];
  await show(previous);
  const late = phone.late;
  phone.late = null;
  expect(late).not.toHaveLength(0);
  await show(previous, next);
  await show(next);
  await act(async () => late.forEach(answer => answer()));
  await act(async () => {
    remoteSessionStore.setActiveSessionSnapshots('mac', { format: 'active-sessions-v2', sessions: [{ sessionId: 'a', isTurnRunning: true }] }, remoteSessionStore.captureActiveSessionSnapshotEpoch());
  });
  expect(page.textContent).toBe('second false');
  await show(list('b', 'second', false));
  expect(page.textContent).toBe('second true');
});

it.each<[string, Partial<typeof phone>, MobileHomeProps]>([
  ['beside a group chat or a new task', {}, { width: 320 }],
  ['on an iPad', { platform: 'ios' }, { width: 320, yieldsToBody: true }],
  ['as the page itself', {}, { yieldsToBody: true }],
  ['on a narrow screen', { width: 400 }, { width: 320, yieldsToBody: true }],
])('never holds the list back %s', async (_where, device, props) => {
  Object.assign(phone, device);
  await openColumn(props);
  expect(new Set(column.yielding)).toEqual(new Set([false]));
});
