// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import ts from 'typescript';
import { act, createContext, createElement, useContext, useEffect, useImperativeHandle, useLayoutEffect, useRef, useState, type ReactNode, type Ref } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { setActiveSelfHostedRelay } from '@/device-link/selfHostedRelayRouting';
import { setStructuredDiagnosticSink } from '@/debug/structuredDiagnosticEvents';
const state = vi.hoisted(() => ({ focused: true, onTask: true, width: 390, height: 844, native: false, upgrade: false,
  measurements: null as Array<() => void> | null,
  sheetParams: {} as Record<string, string> }));
const paper = vi.hoisted(() => ({ selected: 'none', appearance: { visibility: 100 } }));
vi.mock('@/theme/wallpaper', async importOriginal => ({
  ...await importOriginal<typeof import('@/theme/wallpaper')>(), useWallpaper: () => paper,
}));
const appLifecycle = vi.hoisted(() => ({ currentState: 'active', listeners: new Set<(state: string) => void>(), warnings: new Set<() => void>() }));
const trim = vi.hoisted(() => ({
  platform: 'android',
  available: false,
  listener: undefined as ((event: { id: number }) => void) | undefined,
  consumeTrim: vi.fn((_id: number) => true),
  remove: vi.fn(),
  release: vi.fn(() => ({ messageCacheMiBTotal: 1, evictedCount: 1 })),
  clearImageMemoryCache: vi.fn(async () => true),
  clearImageDiskCache: vi.fn(async () => true),
  clearWebViewRuntimeCache: vi.fn(),
}));
vi.mock('expo-image', () => ({
  Image: {
    clearMemoryCache: trim.clearImageMemoryCache,
    clearDiskCache: trim.clearImageDiskCache,
  },
}));
const mermaidHtmlLoad = vi.hoisted(() => ({ count: 0 }));
vi.mock('@/session/mermaidWebViewHtml', async (importOriginal) => {
  mermaidHtmlLoad.count += 1;
  return importOriginal<typeof import('@/session/mermaidWebViewHtml')>();
});
vi.mock('@/session/webviewRuntimeAssets', () => ({
  clearWebViewRuntimeCache: trim.clearWebViewRuntimeCache,
  getCachedMermaidRuntime: () => null,
}));
vi.mock('expo-modules-core', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyHistoryPressure' && trim.available ? {
    addListener: (event: string, listener: typeof trim.listener) => {
      expect(event).toBe('onHistoryTrim');
      trim.listener = listener;
      return { remove: trim.remove };
    },
    consumeTrim: trim.consumeTrim,
  } : null,
}));
const companionQueries = vi.hoisted(() => ({ pending: [] as Array<() => void>,
  topics: [] as Array<{ rootClientId: string; sessionId: string; replyCount: number }>,
  profileError: null as Error | null, push: vi.fn(), invoke: vi.fn() }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ accountGeneration: 1 }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({ useDeviceLink: () => ({ connectionEpoch: 1, invoke: companionQueries.invoke }) }));
vi.mock('@/session/BotGroupMessageText', () => ({ BotGroupMarkdownText: () => null }));
const drawnRows = vi.hoisted(() => [] as string[][]);
vi.mock('expo-secure-store', () => ({ getItemAsync: vi.fn(), setItemAsync: vi.fn(), deleteItemAsync: vi.fn() }));
vi.mock('@/session/MessageRenderer', () => ({ MessageRenderer: ({ companionThreads, items, silentTurns }: any) => {
  const [revealed, setRevealed] = useState(false);
  const setRevealedAt = silentTurns?.setRevealedAt;
  useLayoutEffect(() => { if (revealed) setRevealedAt?.(Date.now()); }, [revealed, setRevealedAt]);
  useLayoutEffect(() => { if (items) drawnRows.push(items.map((item: { type: string }) => item.type)); }, [items]);
  useEffect(() => { if (companionThreads) setRevealed(true); }, [companionThreads]);
  return <div data-companion-summary={companionThreads?.threads.get('root')?.replyCount ?? 'missing'} data-thread-busy={companionThreads?.busy}
    onClick={() => companionThreads?.open({ source: { id: 'root' }, body: 'Synthetic message' })} />;
} }));
vi.mock('@/session/useRemoteCompanionQuery', async importOriginal => ({
  ...await importOriginal<typeof import('@/session/useRemoteCompanionQuery')>(),
  useRemoteCompanionQuery: (_device: string, channel: string, args: any[], options: any) => {
    const identity = JSON.stringify([channel, args]);
    const [held, setHeld] = useState<{ identity: string; value: unknown; cause?: Error }>({ identity: '', value: null });
    const [settledRevision, setSettledRevision] = useState(0);
    useEffect(() => {
      if (!options.enabled || options.active === false) return;
      let current = true;
      companionQueries.pending.push(() => {
        if (!current) return;
        const cause = channel === 'local-db:bots:get' ? companionQueries.profileError : null;
        setHeld(previous => cause
          ? { identity, value: previous.identity === identity ? previous.value : null, cause }
          : { identity, value: channel === 'local-db:bots:get'
            ? { dmThreadsSupported: true, canonicalSessionId: args[0] }
            : companionQueries.topics });
        setSettledRevision(count => count + 1);
      });
      return () => { current = false; };
    }, [identity, options.enabled, options.active]);
    const settled = held.identity === identity ? held : null;
    return { value: options.enabled ? settled?.value ?? null : null, error: !!settled?.cause, cause: settled?.cause, online: true, settledRevision };
  },
}));
vi.mock('@/session/NativeResidentHistory', () => {
  const Host = ({ children, surfaceId }: { children: ReactNode; surfaceId: string }) => <div data-host={surfaceId}>{children}</div>;
  const Slot = ({ surfaceId, selected }: { surfaceId: string; selected: boolean }) => <div data-slot={surfaceId} data-selected={selected} />;
  return { get NativeHistoryHost() { return state.native ? Host : null; },
    get NativeHistorySlot() { return state.native ? Slot : null; },
    get needsResidentHistoryUpgrade() { return state.upgrade; } };
});
vi.mock('expo-router', () => ({ useIsFocused: () => state.focused, useRouter: () => ({ push: companionQueries.push }),
  useSegments: () => state.onTask ? ['sessions', '[sessionId]'] : ['index'],
  useGlobalSearchParams: () => state.sheetParams }));
vi.mock('expo-router/react-navigation', () => ({ useIsFocused: () => state.focused,
  NavigationContext: createContext(null), NavigationRouteContext: createContext(null) }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({
  usePaneViewport: () => ({ width: state.width, height: state.height }),
  useAdaptiveWindow: () => ({ width: state.width, height: state.height, insets: { top: 0, bottom: 0, left: 0, right: 0 } }),
  PaneViewportProvider: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('@/session/useHomeMode', () => ({ useHomeMode: () => ({ mode: 'tasks' }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/sessionPaneLayout', () => ({ sessionPaneLayout: () => ({ persistent: true, detail: { x: 0 }, resizeBounds: null }) }));
vi.mock('@/session/SessionPaneDivider', () => ({ useSessionPaneDivider: () => ({ gesture: {}, edge: null, rowInset: 0 }),
  PaneEdgeInsetProvider: ({ children }: any) => children, usePaneEdgeInset: () => 0 }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: any) => children }));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { releaseIdleMessageCaches: trim.release, upsertDeviceSession: () => undefined },
  countRemoteSessionStoreSubscribers: () => 5,
  RemoteSessionStoreSubscriptionGate: ({ children, enabled }: { children: ReactNode; enabled: boolean }) =>
    <div data-store-gate={String(enabled)}>{children}</div>,
}));
vi.mock('@/session/SidebarToggleEcho', () => ({ SidebarToggleEcho: () => null, SidebarToggleTouches: ({ children }: any) => children }));
vi.mock('react-native-reanimated', () => ({
  useSharedValue: (value: number) => useRef({ value }).current,
  useAnimatedRef: () => useRef(null),
  useAnimatedStyle: (factory: () => unknown) => factory(),
  cancelAnimation: () => {}, withSpring: (target: number) => target,
  default: {
    View: ({ children, pointerEvents, ref, style }: { children: ReactNode; pointerEvents?: string; ref?: Ref<HTMLDivElement>; style?: unknown }) =>
      <div ref={ref} data-resident-host="true" data-input={pointerEvents} data-layout={JSON.stringify(style)}>{children}</div>,
  },
}));
vi.mock('react-native', () => ({
  AppState: {
    get currentState() { return appLifecycle.currentState; },
    addEventListener: (_event: string, listener: (state: string) => void) => {
      if (_event === 'memoryWarning') {
        const notify = () => listener('');
        appLifecycle.warnings.add(notify);
        return { remove: () => appLifecycle.warnings.delete(notify) };
      }
      appLifecycle.listeners.add(listener);
      return { remove: () => appLifecycle.listeners.delete(listener) };
    },
  },
  Platform: { get OS() { return trim.platform; }, select: (values: Record<string, unknown>) => values.android ?? values.default },
  StyleSheet: { create: (styles: unknown) => styles },
  View: ({ children, pointerEvents, accessibilityElementsHidden, ref, style, onLayout }: {
    children: ReactNode; pointerEvents?: string; accessibilityElementsHidden?: boolean; ref: Ref<unknown>; style?: unknown; onLayout?: () => void;
  }) => {
    useImperativeHandle(ref, () => ({
      measureInWindow: (fn: (...args: number[]) => void) => {
        const { width, height } = state;
        if (state.measurements) state.measurements.push(() => fn(0, 0, width, height));
        else fn(0, 0, width, height);
      },
      measureLayout: (_host: unknown, fn: (...args: number[]) => void) => fn(0, 0, state.width, state.height),
    }), []);
    useEffect(() => { onLayout?.(); }, [onLayout]);
    return <div data-input={pointerEvents} aria-hidden={accessibilityElementsHidden} data-layout={JSON.stringify(style)}>{children}</div>;
  },
}));
import { RecentMessageHistories, RecentMessageHistoriesProvider, MessageHistoryOverlay, releaseAndroidIdleMemoryCaches, useMessageHistoryActive, useMessageHistoryPositioning } from '@/session/RecentMessageHistories';
import { ChatContentTop, ChatKeyboardContext, useInlineEditingReport, type ChatKeyboardFollow, type ScreenKeyboard } from '@/session/chatKeyboardFollow';
import { registerMemoryPressureReleaser } from '@/session/memoryPressureRegistry';
import { ResidentHomeList, ResidentHomeListProvider, useResidentHomeList } from '@/session/ResidentHomeList';
import { clearRemoteHistoryViews, findRemoteHistoryView, getRemoteHistoryView, mountRemoteHistoryView } from '@/session/remoteHistoryViews';
import { getRecentTasks, recentTaskKey, rememberRecentTask } from '@/session/recentTasks';
import { useCompanionThreads } from '@/session/CompanionThreads';
import { MessageRenderer } from '@/session/MessageRenderer';
import { SessionMessageHistory } from '@/session/SessionMessageHistory';
import { companionProcessItems } from '@/session/companionConversationPresentation';
import { buildMobileMessageRenderItems } from '@/session/messageRenderModel';
import { companionChatScope } from '@/session/companionChatMemory';
import { useCompanionSilentTurns } from '@/session/useCompanionSilentTurns';
const key = (id: string) => recentTaskKey({ deviceId: 'pc', sessionId: id });
const remember = (id: string) => rememberRecentTask({ pathname: '/sessions/[sessionId]', params: { deviceId: 'pc', deviceName: 'PC', sessionId: id } });

const pageSource = ts.createSourceFile('session.tsx', readFileSync(resolve(process.cwd(), 'app/sessions/[sessionId].tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const page = pageSource.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === 'SessionScreenContent')!;
const threadDeclaration = page.body!.statements.find(node => ts.isVariableStatement(node)
  && node.declarationList.declarations.some(declaration => ['companionThreads', 'companionThreadOptions'].includes(declaration.name.getText(pageSource))))!;
let renderer = '';
function findHistoryRenderer(node: ts.Node) {
  if (ts.isJsxSelfClosingElement(node) && ['MessageRenderer', 'SessionMessageHistory'].includes(node.tagName.getText(pageSource))) {
    const attribute = node.attributes.properties.find(attribute => ts.isJsxAttribute(attribute)
      && ['companionThreads', 'companionThreadOptions'].includes(attribute.name.getText(pageSource)))!;
    renderer = `<${node.tagName.getText(pageSource)} ${attribute.getText(pageSource)} />`;
  }
  ts.forEachChild(node, findHistoryRenderer);
}
findHistoryRenderer(page);
const queryOwner = ts.transpileModule(`function CompanionRoute({ id, controlsReady }) {
  const deviceId = 'pc', deviceName = 'PC', sessionId = id, companionChat = true, companionThreadAvatar = null;
  const companionDisplay = { ref: { id } }, companionEntry = { ready: controlsReady, readOnly: false, threadRootSessionId: null };
  ${threadDeclaration.getText(pageSource)}
  return <RecentMessageHistories activeKey={key(id)}>${renderer}</RecentMessageHistories>;
}`, { compilerOptions: { jsx: ts.JsxEmit.React, target: ts.ScriptTarget.ES2022 } }).outputText;
const CompanionRoute = new Function('React', 'RecentMessageHistories', 'MessageRenderer', 'SessionMessageHistory', 'useCompanionThreads', 'key', `${queryOwner}; return CompanionRoute;`)(
  { createElement }, RecentMessageHistories, MessageRenderer, SessionMessageHistory, useCompanionThreads, key);

const topicTurn = companionProcessItems(buildMobileMessageRenderItems([
  { id: 'root', role: 'user' as const, content: 'Sort the notes', toolUseId: null, agentMeta: { turnSilenced: true } },
  { id: 'send', role: 'tool_use' as const, content: { toolName: 'send_to_session', input: {} }, toolUseId: 'send', agentMeta: null },
  { id: 'sent', role: 'tool_result' as const, toolUseId: 'send', agentMeta: null,
    content: { ok: true, target_session_id: 'topic', target_title: 'Notes', wake_kind: 'resumed' } },
].map((row, index) => ({ ...row, clientId: row.id, sessionId: 'a', createdAt: new Date(Date.UTC(2026, 11, 1) + index * 1000).toISOString() }))), false);
const NO_HIDDEN_STARTS = new Set<string>();
function SilentTurnRoute({ id, botId = id, sharing = false }: { id: string; botId?: string; sharing?: boolean }) {
  const { items, control, noteTopics } = useCompanionSilentTurns({ items: topicTurn, hiddenTurnStarts: NO_HIDDEN_STARTS, enabled: !sharing,
    scope: companionChatScope(1, 'pc', id), onScreen: true, detached: false, accountGeneration: 1, deviceId: 'pc' });
  const props = { items, silentTurns: control, onCompanionTopics: noteTopics,
    companionThreadOptions: { deviceId: 'pc', deviceName: 'PC', sessionId: id, botId, enabled: true, avatar: null } };
  return <RecentMessageHistories activeKey={key(id)}>
    <SessionMessageHistory {...props as unknown as Parameters<typeof SessionMessageHistory>[0]} />
  </RecentMessageHistories>;
}

describe('resident five-task message lists outside route lifetimes', () => {
  let root: Root;
  let container: HTMLDivElement;
  const mounts = new Map<string, number>();
  const unmounts: string[] = [];
  function History({ id, text }: { id: string; text: string }) {
    const active = useMessageHistoryActive();
    const positioning = useMessageHistoryPositioning();
    const [position, setPosition] = useState(0);
    useEffect(() => {
      mounts.set(id, (mounts.get(id) ?? 0) + 1);
      return () => { unmounts.push(id); };
    }, [id]);
    return <button data-task={id} data-active={active} data-positioning={positioning} onClick={() => setPosition(420)}>{text}:{position}</button>;
  }
  function DrawerHomeProbe() {
    const resident = useResidentHomeList();
    return <div data-drawer="true" data-resident-enabled={resident.enabled}>
      {resident.enabled ? <ResidentHomeList focused top={0} left={0} right={0}>
        <button data-drawer-task-list="true">Drawer tasks</button>
      </ResidentHomeList> : <button data-inline-task-list="true">Inline tasks</button>}
    </div>;
  }
  async function show(id: string | null, text = id ?? '', ready = true, syncPaneWidth = false) {
    state.onTask = id !== null;
    await act(async () => {
      if (id) remember(id);
      root.render(<RecentMessageHistoriesProvider>{id ?
        <RecentMessageHistories key={id} activeKey={key(id)} ready={ready} syncPaneWidth={syncPaneWidth} topInset={ready ? 90 : 0} bottomInset={ready ? 80 : 0}>
          <History id={id} text={text} />
        </RecentMessageHistories> : <p>Home</p>}
      </RecentMessageHistoriesProvider>);
    });
  }
  beforeEach(() => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    setMobileAuthOwner(null); setMobileAuthOwner('one'); state.focused = true; state.onTask = true;
    state.width = 390; state.height = 844;
    state.measurements = null;
    state.native = false; state.upgrade = false; paper.selected = 'none'; paper.appearance.visibility = 100;
    appLifecycle.currentState = 'active';
    trim.platform = 'android'; trim.available = false; trim.listener = undefined;
    trim.consumeTrim.mockReset(); trim.release.mockClear(); trim.remove.mockClear();
    trim.clearImageMemoryCache.mockClear(); trim.clearImageDiskCache.mockClear();
    trim.clearWebViewRuntimeCache.mockClear();
    state.sheetParams = {};
    mounts.clear(); unmounts.length = 0;
    companionQueries.pending = []; companionQueries.topics = [{ rootClientId: 'root', sessionId: 'topic', replyCount: 3 }];
    companionQueries.invoke.mockReset();
    companionQueries.profileError = null; companionQueries.push.mockReset();
    container = document.createElement('div'); root = createRoot(container);
  });
  afterEach(async () => { await act(async () => root.unmount()); clearRemoteHistoryViews(); });

  function mountHistory(id: string, text: string) {
    const reader = { readHistoryView: vi.fn(), readWorkDetails: vi.fn(), setHistoryExpanded: vi.fn(async () => undefined) };
    const entry = getRemoteHistoryView('pc', id, reader);
    const release = mountRemoteHistoryView(entry, reader, false);
    entry.view.applyPrefetchedSnapshot({
      ...entry.view.getSnapshot(), ready: true,
      items: [{ type: 'messages', key: id, messages: [{ id, clientId: id, sessionId: id, role: 'assistant',
        content: text, toolUseId: null, agentMeta: null, createdAt: '2026-09-08T00:00:00Z' }] }],
    });
    return release;
  }

  it('unmounts the detached native tree when its controller exceeds the history budget without losing the route', async () => {
    state.native = true;
    await show('a');
    const release = mountHistory('a', 'x'.repeat(17 * 1024 * 1024));
    await show('b');
    await act(async () => release());
    expect(findRemoteHistoryView('pc', 'a')).toBeUndefined();
    expect(unmounts).toEqual(['a']);
    expect(getRecentTasks().map(task => task.params.sessionId)).toEqual(['a', 'b']);
    await show('a', 'fresh');
    expect(mounts.get('a')).toBe(2);
    expect(container.querySelector('[data-task="a"]')?.textContent).toBe('fresh:0');
  });

  it.each(['ios', 'android'])('keeps memory warnings working without the trim listener on %s', async platform => {
    trim.platform = platform;
    trim.available = platform === 'ios';
    state.native = true;
    const idleReleaser = vi.fn();
    const unregister = registerMemoryPressureReleaser('test-platform-scope', idleReleaser);
    let releaseActive: (() => void) | undefined;
    try {
      await show('a');
      const release = mountHistory('a', 'old');
      await show('b');
      releaseActive = mountHistory('b', 'current');
      await act(async () => release());
      expect(findRemoteHistoryView('pc', 'a')).toBeDefined();
      expect(unmounts).toEqual([]);
      expect(trim.listener).toBeUndefined();
      await act(async () => appLifecycle.warnings.forEach(listener => listener()));
      expect(unmounts).toEqual(['a']);
      expect(findRemoteHistoryView('pc', 'a')).toBeUndefined();
      expect(findRemoteHistoryView('pc', 'b')).toBeDefined();
      expect(mounts.get('b')).toBe(1);
      expect(trim.clearImageDiskCache).not.toHaveBeenCalled();
      if (platform === 'android') {
        expect(trim.clearImageMemoryCache).toHaveBeenCalledTimes(1);
        expect(trim.clearWebViewRuntimeCache).toHaveBeenCalledTimes(1);
        expect(idleReleaser).toHaveBeenCalledTimes(1);
      } else {
        expect(trim.clearImageMemoryCache).not.toHaveBeenCalled();
        expect(trim.clearWebViewRuntimeCache).not.toHaveBeenCalled();
        expect(idleReleaser).not.toHaveBeenCalled();
      }
    } finally {
      unregister();
      releaseActive?.();
    }
  });
  async function changeState(next: string) {
    await act(async () => {
      appLifecycle.currentState = next;
      appLifecycle.listeners.forEach(listener => listener(next));
    });
  }

  it('only trims detached histories on confirmed background pressure and ignores late events after removal', async () => {
    trim.available = true;
    await show('a');
    const leave = mountHistory('a', 'old');
    await show('b');
    const active = mountHistory('b', 'current');
    await act(async () => leave());
    const notify = trim.listener!;
    await changeState('background');
    expect(trim.release).not.toHaveBeenCalled();
    expect(findRemoteHistoryView('pc', 'a')).toBeDefined();
    trim.consumeTrim.mockReturnValueOnce(false);
    await act(async () => notify({ id: 1 }));
    expect(trim.release).not.toHaveBeenCalled();
    await act(async () => { notify({ id: 2 }); notify({ id: 3 }); });
    expect(trim.release).toHaveBeenCalledTimes(1);
    expect(trim.clearImageMemoryCache).toHaveBeenCalledTimes(1);
    expect(trim.clearImageDiskCache).not.toHaveBeenCalled();
    expect(trim.clearWebViewRuntimeCache).toHaveBeenCalledTimes(1);
    expect(findRemoteHistoryView('pc', 'a')).toBeUndefined();
    expect(findRemoteHistoryView('pc', 'b')).toBeDefined();
    expect(unmounts).toEqual(['a']);
    await act(async () => root.render(null));
    expect(trim.remove).toHaveBeenCalledTimes(1);
    notify({ id: 4 });
    expect(trim.consumeTrim).toHaveBeenCalledTimes(3);
    active();
  });

  it('reports heap signals with the lists and windows held before any release', async () => {
    const sink = vi.fn();
    let usedBytes = 100 * 1024 * 1024;
    const reported = () => sink.mock.calls.map(([event]) => ({ code: event.code, meta: event.meta }));
    vi.stubGlobal('HermesInternal', { getInstrumentedStats: () => ({
      js_allocatedBytes: usedBytes, js_heapSize: usedBytes + 200 * 1024 * 1024, js_externalBytes: 30 * 1024 * 1024,
    }) });
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] });
    setStructuredDiagnosticSink(sink);
    try {
      state.native = true;
      await show('a');
      const leave = mountHistory('a', 'old');
      await show('b');
      const active = mountHistory('b', 'current');
      await act(async () => leave());
      usedBytes = 900 * 1024 * 1024;
      await act(async () => vi.advanceTimersByTime(300_000));
      expect(reported()).toEqual([{ code: 'MOBILE_HEAP_GROWTH', meta: {
        appState: 'active', heapGrowthMiBTotal: 800, heapMiBTotal: 900, foregroundElapsedMs: 300_000,
        openedTaskCount: 1, heapSizeMiBTotal: 1_100, externalMiBTotal: 30,
        historyConsumerCount: 1, detachedCount: 1, historyMessageCount: 2, storeSubscriberCount: 5,
      } }]);
      sink.mockClear();
      usedBytes = 1_600 * 1024 * 1024;
      await act(async () => vi.advanceTimersByTime(30_000));
      expect(reported()).toEqual([{ code: 'MOBILE_HEAP_HIGH', meta: expect.objectContaining({
        heapMiBTotal: 1_600, heapSizeMiBTotal: 1_800, historyConsumerCount: 1, detachedCount: 1, historyMessageCount: 2,
      }) }]);
      expect(findRemoteHistoryView('pc', 'a')).toBeUndefined();
      active();
    } finally {
      setStructuredDiagnosticSink(null);
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it('runs registered memory pressure releasers and isolates failures without skipping session cache cleanup', async () => {
    const idleReleaser = vi.fn();
    const unregisterBroken = registerMemoryPressureReleaser('test-broken', () => {
      throw new Error('boom');
    });
    const unregisterIdle = registerMemoryPressureReleaser('test-idle', idleReleaser);
    try {
      await show('a');
      await act(async () => appLifecycle.warnings.forEach(listener => listener()));
      expect(idleReleaser).toHaveBeenCalledTimes(1);
      expect(trim.clearImageMemoryCache).toHaveBeenCalledTimes(1);
      expect(trim.clearImageDiskCache).not.toHaveBeenCalled();
      expect(trim.clearWebViewRuntimeCache).toHaveBeenCalledTimes(1);
      expect(trim.release).toHaveBeenCalledTimes(1);
    } finally {
      unregisterBroken();
      unregisterIdle();
    }
  });

  it('clears Mermaid HTML runtime cache only on Android without eagerly loading mermaidWebViewHtml on cleanup', async () => {
    trim.platform = 'android';
    releaseAndroidIdleMemoryCaches();
    expect(mermaidHtmlLoad.count).toBe(0);

    const { buildMermaidWebViewHtml, clearMermaidWebViewHtmlCache } = await import('@/session/mermaidWebViewHtml');
    expect(mermaidHtmlLoad.count).toBe(1);
    const runtimeJs = 'window.mermaid={version:"android-only-probe"};';
    const stringifySpy = vi.spyOn(JSON, 'stringify');
    try {
      clearMermaidWebViewHtmlCache();
      const firstHtml = buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs });
      expect(stringifySpy.mock.calls.filter(([value]) => value === runtimeJs)).toHaveLength(1);

      trim.platform = 'ios';
      releaseAndroidIdleMemoryCaches();
      expect(buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs })).toBe(firstHtml);
      expect(stringifySpy.mock.calls.filter(([value]) => value === runtimeJs)).toHaveLength(1);

      trim.platform = 'android';
      releaseAndroidIdleMemoryCaches();
      const rebuiltHtml = buildMermaidWebViewHtml('graph TD\nA --> B', { mermaidJs: runtimeJs });
      expect(rebuiltHtml).toBe(firstHtml);
      expect(stringifySpy.mock.calls.filter(([value]) => value === runtimeJs)).toHaveLength(2);
    } finally {
      clearMermaidWebViewHtmlCache();
      stringifySpy.mockRestore();
    }
  });

  it('waits for background state when native pressure arrives first and drops stale events on resume', async () => {
    trim.available = true;
    await show('a');
    trim.listener!({ id: 1 });
    expect(trim.release).not.toHaveBeenCalled();
    await changeState('active');
    await changeState('background');
    expect(trim.consumeTrim).not.toHaveBeenCalled();
    await changeState('active');
    trim.listener!({ id: 2 });
    expect(trim.release).not.toHaveBeenCalled();
    await changeState('background');
    expect(trim.consumeTrim).toHaveBeenCalledExactlyOnceWith(2);
    expect(trim.release).toHaveBeenCalledTimes(1);
  });

  it('exposes the task wallpaper through the active Android history only while visible', async () => {
    const clip = (id: string) => {
      const owner = container.querySelector(`[data-task="${id}"]`)!.closest<HTMLElement>('[aria-hidden]')!;
      return JSON.parse(owner.dataset.layout!)[1].backgroundColor;
    };
    await show('a');
    const plain = clip('a');
    expect(plain).toMatch(/^#/);
    paper.selected = 'custom';
    for (const visibility of [50, 100]) {
      paper.appearance.visibility = visibility;
      await show('b');
      expect(clip('b')).toBe('transparent');
      expect(clip('a')).toBe(plain);
    }
    paper.appearance.visibility = 0;
    await show('b');
    expect(clip('b')).toBe(plain);
  });
  it('retains companion capabilities and thread summaries across route replacement without enabling unvalidated actions', async () => {
    const showCompanion = async (id: string, controlsReady = true) => act(async () => {
      remember(id);
      root.render(<RecentMessageHistoriesProvider><CompanionRoute key={id} id={id} controlsReady={controlsReady} /></RecentMessageHistoriesProvider>);
    });
    const resolveQueries = async () => {
      while (companionQueries.pending.length) await act(async () => { companionQueries.pending.splice(0).forEach(resolve => resolve()); });
    };
    await showCompanion('a'); await resolveQueries();
    const original = container.querySelector<HTMLElement>('[data-companion-summary="3"]')!;
    expect(original).not.toBeNull();
    await showCompanion('b'); await resolveQueries();
    await showCompanion('a', false);
    expect(original.dataset.companionSummary).toBe('3');
    expect(original.dataset.threadBusy).toBe('true');
    await act(async () => original.click());
    expect(companionQueries.invoke).not.toHaveBeenCalled();
    await showCompanion('a');
    expect(original.dataset.companionSummary).toBe('3');
    expect(original.dataset.threadBusy).toBe('false');
  });
  describe('a companion chat whose turn lives on in a topic', () => {
    const FOLDED = ['message', 'silent_turns'];
    const visit = (id: string | null, botId = id ?? '', sharing = false) => {
      state.onTask = id !== null;
      return act(async () => {
        if (id) remember(id);
        root.render(<RecentMessageHistoriesProvider>{id ? <SilentTurnRoute key={id} id={id} botId={botId} sharing={sharing} /> : <p>Home</p>}</RecentMessageHistoriesProvider>);
      });
    };
    const answerQueries = async () => {
      while (companionQueries.pending.length) await act(async () => { companionQueries.pending.splice(0).forEach(resolve => resolve()); });
    };
    const topicEntry = () => container.querySelector('[data-companion-summary="3"]');
    const leaveAfterFirstVisit = async () => {
      await visit('a');
      await answerQueries();
      expect(topicEntry()).not.toBeNull();
      await visit(null);
      drawnRows.length = 0;
    };
    beforeEach(() => { drawnRows.length = 0; });
    afterEach(() => setActiveSelfHostedRelay(null));

    it('is already folded by the time the reader comes back from the first visit', async () => {
      await visit('a');
      await answerQueries();
      expect(topicEntry()).not.toBeNull();
      expect(drawnRows.at(-1)).not.toContain('silent_turns');
      await visit(null);
      expect(drawnRows.at(-1)).toEqual(FOLDED);
      drawnRows.length = 0;
      await visit('a');
      await answerQueries();
      for (const rows of drawnRows) expect(rows).toEqual(FOLDED);
    });
    it('folds the list of a page that stays open underneath, once', async () => {
      await visit('a');
      await answerQueries();
      state.focused = false;
      drawnRows.length = 0;
      await visit('a');
      expect(drawnRows.at(-1)).toEqual(FOLDED);
      expect(drawnRows.length).toBeLessThanOrEqual(2);
      drawnRows.length = 0;
      state.focused = true;
      await visit('a');
      for (const rows of drawnRows) expect(rows).toEqual(FOLDED);
    });
    it('shows every row while messages are picked for sharing after a trip to another page', async () => {
      await visit('a');
      await answerQueries();
      state.focused = false;
      await visit('a');
      state.focused = true;
      await visit('a');
      expect(drawnRows.at(-1)).toEqual(FOLDED);
      await visit('a', 'a', true);
      expect(drawnRows.at(-1)).toEqual(topicTurn.map(item => item.type));
      await visit('a');
      expect(drawnRows.at(-1)).toEqual(FOLDED);
    });
    describe('the rows folded while away', () => {
      type HistoryProps = Parameters<typeof SessionMessageHistory>[0];
      const rows = (type: string) => [{ type, key: type }] as unknown as HistoryProps['items'];
      const control = () => ({ leave: () => rows('silent_turns') }) as unknown as NonNullable<HistoryProps['silentTurns']>;
      const opened = rows('opened');
      const first = control();
      const draw = (items: HistoryProps['items'], silentTurns: HistoryProps['silentTurns']) => act(async () => {
        remember('a');
        const props = { items, silentTurns, companionThreadOptions: { enabled: false } } as unknown as HistoryProps;
        root.render(<RecentMessageHistoriesProvider><RecentMessageHistories activeKey={key('a')}>
          <SessionMessageHistory {...props} />
        </RecentMessageHistories></RecentMessageHistoriesProvider>);
      });
      beforeEach(async () => {
        await draw(opened, first);
        state.focused = false;
        await draw(opened, first);
        state.focused = true;
        await draw(opened, first);
        expect(drawnRows.at(-1)).toEqual(['silent_turns']);
      });
      it.each([
        ['the page published other rows', rows('newer'), first],
        ['folding was off', opened, undefined],
        ['another page took over', opened, control()],
      ])('are gone for good once %s', async (_case, items, silentTurns) => {
        await draw(items, silentTurns);
        expect(drawnRows.at(-1)).toEqual([items[0]!.type]);
        await draw(opened, first);
        expect(drawnRows.at(-1)).toEqual(['opened']);
      });
    });
    it('does not change while the app is in the background', async () => {
      await visit('a');
      await answerQueries();
      drawnRows.length = 0;
      await changeState('background');
      await changeState('active');
      expect(drawnRows.flat()).not.toContain('silent_turns');
    });
    it('does not change while a side chat leaves the list in view', async () => {
      await visit('a');
      await answerQueries();
      drawnRows.length = 0;
      state.focused = false;
      state.sheetParams = { sideChat: '1', sideChatParentId: 'a', deviceId: 'pc' };
      await visit('a');
      expect(drawnRows.flat()).not.toContain('silent_turns');
    });
    it('waits on iOS until the leaving transition is over, and drops it when the reader is back before that', async () => {
      trim.platform = 'ios';
      await visit('a');
      await answerQueries();
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      try {
        drawnRows.length = 0;
        const wait = (ms: number) => act(async () => { vi.advanceTimersByTime(ms); });
        state.focused = false;
        await visit('a');
        await wait(500);
        expect(drawnRows.flat()).not.toContain('silent_turns');
        state.focused = true;
        await visit('a');
        await wait(2000);
        expect(drawnRows.flat()).not.toContain('silent_turns');
        state.focused = false;
        await visit('a');
        await wait(600);
        expect(drawnRows.at(-1)).toEqual(FOLDED);
      } finally {
        vi.useRealTimers();
      }
    });
    it('stays folded when a new page takes over the list that is already on screen', async () => {
      await leaveAfterFirstVisit();
      await visit('a');
      expect(topicEntry()).not.toBeNull();
      expect(drawnRows).toEqual([FOLDED]);
    });
    it('stays folded with its topic entry while the companion details are still on their way', async () => {
      await leaveAfterFirstVisit();
      await visit('a', '');
      expect(topicEntry()).not.toBeNull();
      await visit('a');
      expect(topicEntry()).not.toBeNull();
      await answerQueries();
      expect(topicEntry()).not.toBeNull();
      expect(drawnRows.length).toBeGreaterThan(0);
      for (const rows of drawnRows) expect(rows).toEqual(FOLDED);
    });
    it('opens a topic only once the companion details have arrived', async () => {
      await leaveAfterFirstVisit();
      companionQueries.invoke.mockImplementation(async (_device: string, channel: string) => channel.endsWith(':ensure')
        ? { ok: true, sessionId: 'topic' } : { id: 'topic', source: 'bot' });
      const tapTopic = () => act(async () => container.querySelector<HTMLElement>('[data-companion-summary="3"]')!.click());
      await visit('a', '');
      expect(topicEntry()!.getAttribute('data-thread-busy')).toBe('true');
      await tapTopic();
      expect(companionQueries.invoke).not.toHaveBeenCalled();
      await visit('a');
      expect(topicEntry()!.getAttribute('data-thread-busy')).toBe('false');
      await tapTopic();
      expect(companionQueries.invoke).toHaveBeenCalledWith('pc', 'local-db:bots:dm-thread:ensure',
        [expect.objectContaining({ botId: 'a', rootSessionId: 'a', rootClientId: 'root' })]);
      expect(companionQueries.push).toHaveBeenCalledTimes(1);
    });
    it.each(['[NOT_FOUND] Companion unavailable', '[PERMISSION_DENIED] Member authority changed'])(
      'forgets the companion and opens in full once the computer answers %s', async message => {
        await leaveAfterFirstVisit();
        companionQueries.profileError = new Error(message);
        await visit('a', '');
        await answerQueries();
        expect(topicEntry()).toBeNull();
        expect(drawnRows.at(-1)).not.toContain('silent_turns');
        await visit(null);
        await visit('a', '');
        expect(topicEntry()).toBeNull();
      });
    it('stays folded with its topic entry when the companion details only time out', async () => {
      await leaveAfterFirstVisit();
      companionQueries.profileError = new Error('Request timed out');
      await visit('a', '');
      await answerQueries();
      expect(topicEntry()).not.toBeNull();
      for (const rows of drawnRows) expect(rows).toEqual(FOLDED);
    });
    it('opens as soon as the computer confirms there are no topics left', async () => {
      await leaveAfterFirstVisit();
      companionQueries.topics = [];
      await visit('a', '');
      expect(drawnRows.at(-1)).toEqual(FOLDED);
      await answerQueries();
      expect(topicEntry()).toBeNull();
      expect(drawnRows.at(-1)).not.toContain('silent_turns');
    });
    it('drops the remembered companion as soon as a different one arrives', async () => {
      await leaveAfterFirstVisit();
      await visit('a', '');
      expect(topicEntry()).not.toBeNull();
      await visit('a', 'other');
      expect(topicEntry()).toBeNull();
      await visit(null);
      await visit('a', '');
      expect(topicEntry()).toBeNull();
    });
    it.each([
      ['the account changes', () => setMobileAuthOwner('two')],
      ['the relay changes', () => setActiveSelfHostedRelay({ relayId: 'r', name: 'Relay', baseUrl: 'https://relay.example', credential: null, signing: null })],
    ])('carries nothing over when %s', async (_name, change) => {
      await leaveAfterFirstVisit();
      await act(async () => change());
      await visit('a', '');
      expect(topicEntry()).toBeNull();
      expect(drawnRows.flat()).not.toContain('silent_turns');
    });
  });
  it('keeps the exact list instance after its route is destroyed, then publishes fresh props', async () => {
    await show('a');
    const original = container.querySelector<HTMLButtonElement>('[data-task="a"]')!;
    await act(async () => original.click());
    await show(null);
    expect(original.dataset.active).toBe('false');
    expect(original.dataset.positioning).toBe('false');
    expect(unmounts).toEqual([]);
    await show('b'); await show(null); await show('a', 'updated');
    expect(container.querySelector('[data-task="a"]')).toBe(original);
    expect(original.textContent).toBe('updated:420');
    expect(mounts.get('a')).toBe(1);
  });
  it('pauses store subscriptions of every retained list that is not the visible task', async () => {
    const gateOf = (id: string) => container.querySelector(`[data-task="${id}"]`)!
      .closest<HTMLElement>('[data-store-gate]')!.dataset.storeGate;
    await show('a'); await show('b');
    expect(gateOf('a')).toBe('false');
    expect(gateOf('b')).toBe('true');
    await show(null);
    expect(gateOf('a')).toBe('false');
    expect(gateOf('b')).toBe('false');
    await show('a');
    expect(gateOf('a')).toBe('true');
  });
  it.each([false, true])('suspends retained positioning in background without remounting (native=%s)', async (native) => {
    state.native = native;
    await show('a');
    const original = container.querySelector<HTMLButtonElement>('[data-task="a"]')!;
    await act(async () => original.click());
    await act(async () => {
      appLifecycle.currentState = 'background';
      appLifecycle.listeners.forEach(listener => listener('background'));
    });
    expect(original.dataset.positioning).toBe('false');
    expect(original.dataset.active).toBe('true');
    if (!native) {
      const clip = original.closest<HTMLElement>('[data-layout*="opacity"]')!;
      expect(JSON.parse(clip.dataset.layout!).at(-1).opacity).toBe(1);
    }
    await act(async () => {
      appLifecycle.currentState = 'active';
      appLifecycle.listeners.forEach(listener => listener('active'));
    });
    expect(original.dataset.positioning).toBe('true');
    expect(original.textContent).toBe('a:420');
    expect(mounts.get('a')).toBe(1);
  });
  it('also pauses positioning in the legacy inline fallback when the route blurs', async () => {
    state.upgrade = true;
    await show('a');
    state.focused = false;
    await show('a');
    expect(container.querySelector<HTMLButtonElement>('[data-task="a"]')!.dataset.positioning).toBe('false');
  });
  it('publishes the new sidebar state and its measured Android frame together', async () => {
    state.width = 820;
    await show('a', 'wide', true, true);
    const original = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => original.click());
    const measurements: Array<() => void> = [];
    state.measurements = measurements;
    state.width = 540;
    await show('a', 'narrow', true, true);
    expect(original.textContent).toBe('wide:420');
    expect(original.closest('[data-layout*="820"]')).not.toBeNull();
    state.measurements = null;
    await act(async () => { measurements.forEach(measure => measure()); });
    expect(container.querySelector('button')).toBe(original);
    expect(original.textContent).toBe('narrow:420');
    expect(original.closest('[data-layout*="540"]')).not.toBeNull();
  });
  it('resizes the same list on rotation without changing its state', async () => {
    await show('a');
    const original = container.querySelector<HTMLButtonElement>('button')!;
    await act(async () => original.click());
    state.width = 844; state.height = 390; await show('a');
    expect(container.querySelector('button')).toBe(original);
    expect(original.textContent).toBe('a:420');
    expect(original.closest('[data-layout*="844"]')).not.toBeNull();
    expect(mounts.get('a')).toBe(1);
  });
  it('keeps the covered parent visible without activating hidden histories', async () => {
    await show('b'); await show('a');
    state.focused = false;
    state.sheetParams = { sideChat: '1', sideChatParentId: 'a', deviceId: 'pc' };
    await show('a');
    const parent = container.querySelector<HTMLElement>('[data-task="a"]')!;
    const clip = parent.closest<HTMLElement>('[data-layout*="opacity"]')!;
    expect(JSON.parse(clip.dataset.layout!).at(-1).opacity).toBe(1);
    expect(clip.dataset.input).toBe('none');
    expect(clip.getAttribute('aria-hidden')).toBe('true');
    expect(parent.dataset.active).toBe('false');
    expect(parent.closest('[data-store-gate]')?.getAttribute('data-store-gate')).toBe('false');
    const other = container.querySelector('[data-task="b"]')!.closest<HTMLElement>('[data-layout*="opacity"]')!;
    expect(JSON.parse(other.dataset.layout!).at(-1).opacity).toBe(0);
    state.sheetParams = { ...state.sheetParams, deviceId: 'another-pc' };
    await show('a');
    expect(JSON.parse(clip.dataset.layout!).at(-1).opacity).toBe(0);
  });
  it('keeps native-host children when route slots disappear and reconnects the same surface', async () => {
    state.native = true;
    await show('a');
    const original = container.querySelector<HTMLButtonElement>('[data-task="a"]')!;
    const host = container.querySelector('[data-host]');
    const surface = host?.getAttribute('data-host');
    expect(container.querySelector('[data-slot]')?.getAttribute('data-slot')).toBe(surface);
    await act(async () => original.click());
    await show(null);
    expect(container.querySelector('[data-slot]')).toBeNull();
    expect(container.querySelector('[data-host]')).toBe(host);
    await show('b'); await show('a');
    expect(container.querySelector('[data-task="a"]')).toBe(original);
    expect(original.textContent).toBe('a:420');
    expect(container.querySelector('[data-slot]')?.getAttribute('data-slot')).toBe(surface);
    expect(unmounts).toEqual([]);
  });
  it('keeps old iOS binaries route-local instead of blocking native gestures with an overlay', async () => {
    state.upgrade = true;
    await show('a'); await show(null);
    expect(container.querySelector('button')).toBeNull();
    expect(unmounts).toEqual(['a']);
  });
  it('keeps the native docking slot ready while a file preview covers the task', async () => {
    state.native = true;
    await show('a', 'cached');
    const original = container.querySelector<HTMLButtonElement>('[data-task="a"]')!;
    await act(async () => original.click());
    state.focused = false;
    await show('a', 'cached');
    expect(container.querySelector('[data-slot]')?.getAttribute('data-selected')).toBe('true');
    expect(original.dataset.active).toBe('false');
    expect(original.dataset.positioning).toBe('false');
    expect(original.closest('[data-store-gate]')?.getAttribute('data-store-gate')).toBe('false');
    state.focused = true;
    await show('a', 'cached');
    expect(container.querySelector('[data-task="a"]')).toBe(original);
    expect(original.textContent).toBe('cached:420');
    expect(unmounts).toEqual([]);
  });
  it('shows cached native content before new route data and chrome are ready', async () => {
    state.native = true;
    await show('a', 'cached');
    const original = container.querySelector<HTMLButtonElement>('[data-task="a"]')!;
    await act(async () => original.click());
    await show('b'); await show(null); await show('a', 'loading', false);
    expect(container.querySelector('[data-slot]')?.getAttribute('data-selected')).toBe('true');
    expect(container.querySelector('[data-task="a"]')).toBe(original);
    expect(original.textContent).toBe('cached:420');
    expect(original.dataset.positioning).toBe('false');
    expect(unmounts).toEqual([]);
    await show('a', 'fresh');
    expect(original.textContent).toBe('fresh:420');
    expect(mounts.get('a')).toBe(1);
  });
  it('caps native-host resident lists at three and evicts the least recently used task while preserving a side-chat covered parent', async () => {
    state.native = true;
    for (const id of ['a', 'b', 'c', 'a', 'd']) await show(id);
    expect(unmounts).toEqual(['b']);
    expect(container.querySelectorAll('button')).toHaveLength(3);
    expect(container.querySelector('[data-task="a"]')).not.toBeNull();
    expect(container.querySelector('[data-task="c"]')).not.toBeNull();
    expect(container.querySelector('[data-task="d"]')).not.toBeNull();
    await show('b');
    expect(mounts.get('b')).toBe(2);
    expect(unmounts).toEqual(['b', 'c']);
    state.sheetParams = { sideChat: '1', sideChatParentId: 'a', deviceId: 'pc' };
    await show('e');
    expect(container.querySelector('[data-task="a"]')).not.toBeNull();
    expect(container.querySelector('[data-task="d"]')).not.toBeNull();
    expect(container.querySelector('[data-task="b"]')).not.toBeNull();
    expect(container.querySelector('[data-task="e"]')).not.toBeNull();
  });
  it('caps Android JS fallback resident lists at two while preserving a side-chat covered parent', async () => {
    for (const id of ['a','b','c','d']) await show(id);
    expect(unmounts).toEqual(['a', 'b']);
    expect(container.querySelectorAll('button')).toHaveLength(2);
    expect(container.querySelector('[data-task="c"]')).not.toBeNull();
    expect(container.querySelector('[data-task="d"]')).not.toBeNull();
    state.sheetParams = { sideChat: '1', sideChatParentId: 'c', deviceId: 'pc' };
    await show('e');
    expect(container.querySelector('[data-task="c"]')).not.toBeNull();
    expect(container.querySelector('[data-task="d"]')).not.toBeNull();
    expect(container.querySelector('[data-task="e"]')).not.toBeNull();
  });
  it('pauses hidden lists and disables their input/accessibility without removing them', async () => {
    await show('a'); await show(null);
    const original = container.querySelector<HTMLButtonElement>('button')!;
    expect(original.dataset.active).toBe('false');
    expect(original.closest('[data-input="none"]')).not.toBeNull();
    expect(original.closest('[aria-hidden="true"]')).not.toBeNull();
    expect(unmounts).toEqual([]);
  });
  describe('switching tasks inside one screen', () => {
    const keyboard: ScreenKeyboard = { height: { value: 0 }, settled: { value: false } };
    const follows = new Map<string, ChatKeyboardFollow>();
    let inlineEditing = false;
    function ChatList({ id, onInlineEditingChange }: { id: string; onInlineEditingChange: (editing: boolean) => void }) {
      const [editing, setEditing] = useState(false);
      follows.set(id, useContext(ChatKeyboardContext)!);
      useInlineEditingReport(editing, onInlineEditingChange);
      return <section data-chat={id} onClick={() => setEditing(value => !value)}><ChatContentTop /></section>;
    }
    function ChatScreen({ id }: { id: string }) {
      const [editing, setEditing] = useState(false);
      inlineEditing = editing;
      return <RecentMessageHistories activeKey={key(id)} keyboard={keyboard}>
        <ChatList id={id} onInlineEditingChange={setEditing} />
      </RecentMessageHistories>;
    }
    const open = (id: string) => act(async () => {
      remember(id);
      root.render(<RecentMessageHistoriesProvider><ChatScreen id={id} /></RecentMessageHistoriesProvider>);
    });
    const tap = (id: string) => act(async () => container.querySelector<HTMLElement>(`[data-chat="${id}"]`)!.click());
    const markerOf = (id: string) => (follows.get(id)!.contentTop as unknown as { current: HTMLElement }).current.closest<HTMLElement>('[data-chat]')?.dataset.chat;
    beforeEach(() => follows.clear());

    it('keeps the keyboard state of each retained list to itself', async () => {
      await open('a');
      const before = follows.get('a')!;
      await open('b');
      const other = follows.get('b')!;
      await open('a');
      expect(follows.get('a')).toBe(before);
      expect([markerOf('a'), markerOf('b')]).toEqual(['a', 'b']);
      expect([before.height, before.settled]).toEqual([other.height, other.settled]);
      expect(before.height).toBe(keyboard.height);
      other.followsLatest.value = false;
      other.questionStopTime.value = 7;
      other.bottomAligned.value = false;
      other.emptyBelow.value = 40;
      other.coveredHeight.current = 300;
      expect([before.followsLatest.value, before.questionStopTime.value, before.bottomAligned.value,
        before.emptyBelow.value, before.coveredHeight.current]).toEqual([true, 0, true, 0, 0]);
    });

    it('starts afresh for a task whose list was evicted', async () => {
      await open('a');
      const before = follows.get('a')!;
      before.followsLatest.value = false;
      await open('b'); await open('c'); await open('a');
      expect(follows.get('a')).not.toBe(before);
      expect([follows.get('a')!.followsLatest.value, markerOf('a')]).toEqual([true, 'a']);
    });

    it('only lets the task on screen say that a message is being edited', async () => {
      await open('a'); await tap('a');
      expect(inlineEditing).toBe(true);
      await open('b');
      expect(inlineEditing).toBe(false);
      await open('a');
      expect(inlineEditing).toBe(true);
      await open('b'); await tap('a');
      expect(inlineEditing).toBe(false);
      await tap('b');
      expect(inlineEditing).toBe(true);
      await open('a');
      expect(inlineEditing).toBe(false);
    });
  });
  it('does not replace retained content with a new route loading shell', async () => {
    await show('a', 'cached'); await show(null); await show('a', 'loading', false);
    const original = container.querySelector<HTMLButtonElement>('button')!;
    expect(original.textContent).toBe('cached:0');
    expect(original.dataset.active).toBe('false');
    expect(original.closest('[data-store-gate]')?.parentElement?.parentElement?.getAttribute('data-layout'))
      .toContain('\"top\":90');
    expect(original.closest('[data-input="none"]')).not.toBeNull();
    await show('a', 'fresh'); expect(original.textContent).toBe('fresh:0');
  });
  it('keeps route drawers above the retained list and removes them on route exit', async () => {
    await show('a');
    await act(async () => root.render(<RecentMessageHistoriesProvider>
      <MessageHistoryOverlay><button data-drawer="true">Drawer</button></MessageHistoryOverlay>
    </RecentMessageHistoriesProvider>));
    const nodes = container.querySelectorAll('button');
    expect(nodes[0]?.dataset.task).toBe('a');
    expect(nodes[1]?.dataset.drawer).toBe('true');
    expect(nodes[1]?.closest('[data-layout]')?.getAttribute('data-layout')).toContain('"zIndex":40');
    await show(null);
    expect(container.querySelector('[data-drawer]')).toBeNull();
    expect(container.querySelector('[data-task="a"]')).not.toBeNull();
  });
  it('keeps the detail history above a resident list while the list is dragged', async () => {
    await show('a');
    const history = container.querySelector('[data-task="a"]')!;
    const clip = history.closest<HTMLElement>('[data-layout*="zIndex"]');
    expect(clip?.dataset.layout).toContain('"zIndex":1');
  });
  it('hosts modal drawers after the outer resident task list', async () => {
    remember('a');
    await act(async () => root.render(
      <RecentMessageHistoriesProvider>
        <ResidentHomeListProvider>
          <ResidentHomeList focused top={0} left={0} right={0}>
            <button data-resident-task-list="true">Tasks</button>
          </ResidentHomeList>
          <RecentMessageHistories activeKey={key('a')}>
            <History id="a" text="Messages" />
          </RecentMessageHistories>
          <MessageHistoryOverlay><DrawerHomeProbe /></MessageHistoryOverlay>
        </ResidentHomeListProvider>
      </RecentMessageHistoriesProvider>,
    ));
    const residentHost = container.querySelector('[data-resident-host="true"]')!;
    const drawer = container.querySelector('[data-drawer="true"]')!;
    expect(drawer.getAttribute('data-resident-enabled')).toBe('true');
    expect(container.querySelector('[data-inline-task-list="true"]')).toBeNull();
    expect(residentHost.querySelector('[data-drawer-task-list="true"]')).not.toBeNull();
    expect(residentHost.contains(drawer)).toBe(false);
    expect(residentHost.compareDocumentPosition(drawer) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(drawer.closest('[data-layout]')?.getAttribute('data-layout')).toContain('"zIndex":40');
  });
  it('keeps one scrolled list above the persistent panel through home, task switches and back', async () => {
    let mounts = 0;
    const List = ({ task }: { task: string }) => {
      const [offset, setOffset] = useState(0);
      useEffect(() => { mounts++; }, []);
      return <button data-shared-list onClick={() => setOffset(240)}>{task}:{offset}</button>;
    };
    const Scene = ({ task }: { task: string }) => <RecentMessageHistoriesProvider>
      <ResidentHomeListProvider>
        {task === 'home' ? <ResidentHomeList focused top={0} left={0} right={0}>
          <List task={task} />
        </ResidentHomeList> : <MessageHistoryOverlay enabled={false}>
          <div data-panel>
            <span data-panel-title>Tasks</span>
            <ResidentHomeList focused top={0} left={0} right={0}><List task={task} /></ResidentHomeList>
          </div>
        </MessageHistoryOverlay>}
      </ResidentHomeListProvider>
    </RecentMessageHistoriesProvider>;
    state.onTask = false;
    await act(async () => root.render(<Scene task="home" />));
    const list = container.querySelector('[data-shared-list]') as HTMLButtonElement;
    await act(async () => list.click());
    for (const task of ['a', 'b', 'home']) {
      state.onTask = task !== 'home';
      await act(async () => root.render(<Scene task={task} />));
      expect(container.querySelectorAll('[data-shared-list]')).toHaveLength(1);
      expect(container.querySelector('[data-shared-list]')).toBe(list);
      expect(list.textContent).toBe(task + ':240');
      expect(mounts).toBe(1);
      if (state.onTask) {
        const title = container.querySelector('[data-panel-title]')!;
        const host = list.closest('[data-resident-host]')!;
        expect(title.compareDocumentPosition(host) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
        expect(title.closest('[data-layout*="zIndex"]')).toBeNull();
      }
    }
  });
  it('clears all instances at an account boundary', async () => {
    await show('a'); await show('b');
    await act(async () => setMobileAuthOwner('two'));
    expect(container.querySelectorAll('button')).toHaveLength(0);
    expect(unmounts).toEqual(['a','b']);
  });
  it('skips republishing retained history state when the rendered props and child are unchanged', async () => {
    remember('a');
    let siblingRenders = 0;
    const Sibling = () => {
      siblingRenders++;
      return null;
    };
    const stableSibling = <Sibling />;
    const StableScene = ({ tick }: { tick: number }) => (
      <RecentMessageHistoriesProvider>
        <div data-tick={tick} />
        <RecentMessageHistories activeKey={key('a')}>
          {stableSibling}
        </RecentMessageHistories>
      </RecentMessageHistoriesProvider>
    );
    await act(async () => root.render(<StableScene tick={1} />));
    const afterFirst = siblingRenders;
    await act(async () => root.render(<StableScene tick={2} />));
    await act(async () => root.render(<StableScene tick={3} />));
    expect(siblingRenders).toBe(afterFirst);
  });
});
