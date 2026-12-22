// @vitest-environment jsdom
import { act, createElement, createRef, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { AppState, Keyboard, Platform } from 'react-native';
import { ComposerRichInput, type ComposerRichInputHandle } from '@/session/ComposerRichInput';
import { useMobileKeyboardState } from '@/session/useMobileKeyboardState';
import { useSessionSendNavigation } from '@/session/useSessionSendNavigation';
import { useTaskListBack } from '@/utils/useTaskListBack';
import { useGuardedBack } from '@/utils/useGuardedBack';
import { sessionReturnsToTaskList } from '@/session/sessionDrawerNavigation';
import { ComposerKeyboardAvoidingView } from '@/session/ComposerKeyboardAvoidingView';
import { composerDocumentProjectedText, resolveComposerDraftSyncAction, textComposerDocument, type ComposerDocument } from '@/session/composerDocument';
import { flushComposerDraftWrites, saveComposerDraft, saveComposerDocumentDraft, __testing } from '@/session/composerDraftStore';

const env = vi.hoisted(() => ({
  width: 280, shown: false, html: '', focused: true, canGoBack: true, owner: 1,
  leave: (_action: string) => {}, dismiss: vi.fn(), dispatchSync: vi.fn(), guardedBack: vi.fn(), replace: vi.fn(),
  keyboard: new Map<string, Set<(event: any) => void>>(),
  app: new Set<(state: string) => void>(),
  backs: new Set<() => boolean>(),
  storage: new Map<string, string>(),
  onMessage: (_: any) => {}, inject: (_: string) => {}, requestFocus: vi.fn(),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  return {
    Platform: { OS: 'android' }, StyleSheet: { create: (style: unknown) => style },
    useWindowDimensions: () => ({ width: env.width, height: 740, scale: 2, fontScale: 1 }),
    View: ({ children }: any) => createElement('div', null, children),
    KeyboardAvoidingView: ({ children, behavior, enabled }: any) => createElement('section',
      { 'data-avoidance': behavior, 'data-enabled': enabled }, children),
    Keyboard: {
      isVisible: () => env.shown,
      dismiss: vi.fn(),
      metrics: () => env.shown ? { screenX: 0, screenY: 450, width: env.width, height: 290 } : undefined,
      addListener: (name: string, cb: (event: any) => void) => {
        const list = env.keyboard.get(name) ?? new Set();
        list.add(cb); env.keyboard.set(name, list);
        return { remove: () => list.delete(cb) };
      },
    },
    AppState: { currentState: 'active', addEventListener: (_: string, cb: (state: string) => void) => {
      env.app.add(cb); return { remove: () => env.app.delete(cb) };
    } },
    AccessibilityInfo: {}, LayoutAnimation: {}, UIManager: {},
  };
});
vi.mock('expo-router/react-navigation', () => ({ usePreventRemove: () => {} }));
vi.mock('expo-router', () => {
  const router = {
    dismiss: (count: number) => { env.dismiss(count); env.leave('task-list'); },
    canGoBack: () => env.canGoBack,
    back: () => { env.guardedBack(); env.leave('source-route'); },
    replace: (href: string) => { env.replace(href); env.leave('fallback'); },
  };
  const nav = { isFocused: () => env.focused, getState: () => ({ index: 2,
    routes: [{ name: 'index', key: 'home' }, { name: 'files', key: 'source' }, { name: 'sessions/[sessionId]', key: 'task' }],
  }) };
  return { useRouter: () => router, useNavigation: () => nav, usePathname: () => '/sessions/task' };
});
vi.mock('@/hooks/useReduceMotion', () => ({ getCachedReduceMotionEnabled: () => false }));
vi.mock('expo', () => ({ requireOptionalNativeModule: () => null }));
vi.mock('expo-clipboard', () => ({ getStringAsync: async () => '' }));
vi.mock('expo-file-system', () => ({ File: class {}, Paths: { cache: '/unused' } }));
vi.mock('expo-file-system/legacy', () => ({ EncodingType: { Base64: 'base64' } }));
vi.mock('react-native-reanimated', () => ({
  default: { View: ({children}: any) => children },
  useAnimatedStyle: (f: () => unknown) => f(),
}));
vi.mock('@/platform/gestureHandler', () => {
  const g = { enabled: () => g };
  return { Gesture: { Native: () => g }, GestureDetector: ({ children }: any) => children };
});
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle } = await import('react');
  return { WebView: forwardRef((props: any, ref) => {
    env.onMessage = props.onMessage; env.html = props.source.html;
    useImperativeHandle(ref, () => ({ injectJavaScript: (s: string) => env.inject(s), requestFocus: env.requestFocus }));
    return null;
  }) };
});
vi.mock('@react-native-async-storage/async-storage', () => ({ default: {
  getItem: async (k: string) => env.storage.get(k) ?? null,
  setItem: async (k: string, v: string) => { env.storage.set(k, v); },
  removeItem: async (k: string) => { env.storage.delete(k); },
  getAllKeys: async () => [...env.storage.keys()],
  multiGet: async (ks: string[]) => ks.map(k => [k, env.storage.get(k) ?? null]),
  multiSet: async (entries: Array<[string, string]>) => { entries.forEach(([k, v]) => env.storage.set(k, v)); },
  multiRemove: async (ks: string[]) => { ks.forEach(k => env.storage.delete(k)); },
} }));

const source = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');
const extract = (start: string, end: string, lead = '') => {
  const a = source.indexOf(start);
  const b = source.indexOf(end, a + start.length);
  if (a < 0 || b < 0) throw Error('missing view callback ' + start);
  return ts.transpileModule(lead + source.slice(a, b), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
};
const navigationCode = extract('  const goBackOneLevel = useGuardedBack();', '  const { beginSendHandoff,')
  + '\nreturn { goBackOneLevel, goBackToHome, backToTaskList, returnsToTaskList };';
const backCode = extract('  const deferredGoBackToHome =', '  const deferredGoBackOneLevel =');
const editCode = extract('  const applyComposerDocument =', '  const setComposerDraft =') + '\nreturn { applyComposerDocument, applyRichComposerChange };';
const flushCode = extract("    const subscription = AppState.addEventListener('change', (nextState) => {\n      if (nextState !== 'active') void flushComposerDraftWrites();",
  '  useEffect(() => {\n    extraDirBrowseSeqRef.current', 'useEffect(() => {\n');
function execute(code: string, input: Record<string, unknown>) {
  return new Function(...Object.keys(input), code)(...Object.values(input));
}

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
const imeFrame = () => ({ duration: 180, easing: 'keyboard', endCoordinates: { screenX: 0, screenY: 450, width: env.width, height: 290 } });
const backHandler = { addEventListener: (_name: string, fn: () => boolean) => {
  env.backs.add(fn);
  return { remove: () => env.backs.delete(fn) };
} };
function showKeyboard() {
  env.shown = true;
  env.keyboard.get('keyboardDidShow')?.forEach(fn => fn(imeFrame()));
}
function systemBack(ifUnhandled: () => void) {
  if (env.shown) {
    env.shown = false;
    env.keyboard.get('keyboardDidHide')?.forEach(fn => fn(imeFrame()));
    return 'ime';
  }
  for (const fn of Array.from(env.backs).reverse()) if (fn()) return 'task';
  if (!env.canGoBack) return 'system';
  ifUnhandled();
  return 'navigator';
}
const persisted = (id: string) => {
  const serialized = env.storage.get(__testing.documentStorageKeyForSession(id));
  if (!serialized) return null;
  return composerDocumentProjectedText(JSON.parse(serialized));
};

const oldText = '前一行已保存';
const nextText = '前一行已保存，新输入中文';
function mount(id: string, taskList: boolean, options: { ready?: boolean; initial?: string; editing?: boolean } = {}) {
  const host = document.createElement('div');
  document.body.appendChild(host);
  const root = createRoot(host);
  const ref = createRef<ComposerRichInputHandle>();
  const nav = vi.fn();
  const ready = options.ready !== false;
  env.focused = true;
  env.owner = 1;
  const editable = document.createElement('iframe');
  document.body.appendChild(editable);
  const w = editable.contentWindow! as Window & typeof globalThis;
  let holdChange = false;
  let holdSnapshot = false;
  const held: Array<{ data: Record<string, any>; fire: () => void }> = [];
  const rootNavigation = { current: { canGoBack: () => env.canGoBack,
    dispatchSync: (action: unknown) => { env.dispatchSync(action); leave('navigator'); },
  } };
  const nativeNavigation = { isFocused: () => env.focused };
  const auth = { accountGeneration: env.owner };
  let beginHandoff: ReturnType<typeof useSessionSendNavigation>['beginSendHandoff'];
  let replaceDraft: (value: ComposerDocument) => void;
  const getMobileAuthOwner = () => env.owner;
  let disposed = false;
  function leave(action: string) { env.focused = false; nav(action); root.render(null); }
  env.leave = leave;
  const original = options.initial ?? oldText;
  function Screen({ scope = id }: { scope?: string }) {
    const [value, setValue] = useState(textComposerDocument(original));
    const draftRef = useRef(original);
    const composerDocumentRef = useRef(value);
    const pendingSkillSelectionRef = useRef(null);
    const lastRichComposerChangeRef = useRef(null);
    const queueEditingRef = useRef(options.editing ? {} : null);
    const messageEditingRef = useRef(null);
    const voiceStateTransitionRef = useRef('idle');
    const sendInFlightRef = useRef(false);
    const keyboard = useMobileKeyboardState();
    const { deferSendNavigation, beginSendHandoff } = useSessionSendNavigation(scope);
    beginHandoff = beginSendHandoff;
    const routeNavigation = execute(navigationCode, {
      useGuardedBack, useTaskListBack, sessionReturnsToTaskList,
      params: { sessionEntry: taskList ? 'taskList' : 'drillDown' }, companionChat: false, companionEntry: {},
    });
    execute(backCode, {
      useFocusEffect: (f: () => () => void) => useEffect(f, [f]), useCallback, useLayoutEffect, useRef, Platform, Keyboard,
      BackHandler: backHandler, ...routeNavigation,
      deferSendNavigation, useNavigationContainerRef: () => rootNavigation, navigation: nativeNavigation,
      CommonActions: { goBack: () => ({ type: 'GO_BACK' }) },
      auth, deviceId: 'fake-host', activeComposerDraftScopeKey: scope, composerInputRef: ref, composerDocumentRef,
      queueEditingRef, messageEditingRef, sendInFlightRef, voiceStateTransitionRef, lastRichComposerChangeRef,
      canUseComposer: true, companionChat: false, isScheduleDetail: false, shareSelectionActive: false,
      getMobileAuthOwner, isMobileAuthOwnerCurrent: (owner: number) => owner === env.owner,
    });
    execute(flushCode, { useEffect, AppState, flushComposerDraftWrites });
    const { applyRichComposerChange, applyComposerDocument } = execute(editCode, {
      useCallback, draftRef, composerDocumentRef, pendingSkillSelectionRef, sessionId: scope, lastRichComposerChangeRef,
      composerDocumentProjectedText, composerDraftSource: { setDocument: setValue },
      voiceDictionaryLearningTrackerRef: { current: null }, voiceDictationMarks: { noteDraft: () => {} },
      voiceDictationScope: () => id, saveComposerDocumentDraft, saveComposerDraft, resolveComposerDraftSyncAction,
      sendInFlightRef, syncedComposerDraftRef: { current: null }, queueEditingRef, messageEditingRef,
    });
    replaceDraft = applyComposerDocument;
    return <ComposerKeyboardAvoidingView keyboard={keyboard} behavior="height" testID="narrow-composer">
      <output data-testid="keyboard">{String(keyboard.visible)}</output>
      <output data-testid="draft">{composerDocumentProjectedText(value)}</output>
      <ComposerRichInput ref={ref} document={value} onChangeDocument={applyRichComposerChange} height={40} maxHeight={264}
        accessibilityLabel="输入消息" placeholder="发送消息"
        theme={{ background: '#fff', border: '#aaa', chip: '#ddd', focus: '#555', placeholder: '#777', text: '#111', textSecondary: '#333' }} />
    </ComposerKeyboardAvoidingView>;
  }
  act(() => root.render(<Screen />));
  env.inject = code => runInNewContext(code, { window: w });
  w.document.documentElement.innerHTML = env.html;
  Object.assign(w, { ReactNativeWebView: { postMessage(data: string) {
    const receive = env.onMessage;
    const send = () => receive({ nativeEvent: { data, target: 42 } });
    const message = JSON.parse(data);
    if ((holdChange && message.type === 'change') || (holdSnapshot && message.type === 'snapshot')) {
      held.push({ data: message, fire: send });
    } else send();
  } } });
  if (ready) act(() => runInNewContext(env.html.match(/<script>([\s\S]*?)<\/script>/i)![1], {
    window: w, document: w.document, Node: w.Node, ResizeObserver: class { observe() {} },
    setTimeout: (fn: () => void, delay: number) => { if (delay === 0) fn(); },
  }));
  const editor = w.document.getElementById('editor')!;
  const setText = (value: string, delayed = false) => act(() => {
    holdChange = delayed;
    editor.textContent = value;
    editor.dispatchEvent(new w.Event('input', { bubbles: true }));
  });
  const finalComposition = (value: string, delayed: boolean) => act(() => {
    holdChange = delayed;
    editor.dispatchEvent(new w.Event('compositionstart', { bubbles: true }));
    editor.textContent = value;
    editor.dispatchEvent(new w.Event('compositionend', { bubbles: true }));
  });
  const back = () => { let consumed: string | undefined; act(() => { consumed = systemBack(() => leave('navigator')); }); return consumed; };
  const close = () => { if (disposed) return; disposed = true; act(() => root.unmount()); host.remove(); editable.remove(); };
  cleanups.push(close);
  return {
    back, nav, ref, editor, setText, finalComposition,
    process: (type?: string) => act(() => {
      for (let i = 0; i < held.length;) {
        if (!type || held[i].data.type === type) held.splice(i, 1)[0].fire();
        else i++;
      }
    }),
    pending: (type: string) => held.filter(v => v.data.type === type).map(v => v.data),
    emit: (data: unknown) => act(() => env.onMessage({ nativeEvent: { data: JSON.stringify(data), target: 42 } })),
    holdSnapshot: () => { holdSnapshot = true; },
    switchScope: (scope: string) => act(() => root.render(<Screen scope={scope} />)),
    beginHandoff: () => beginHandoff(),
    updateDraft: (value: string) => replaceDraft(textComposerDocument(value)),
    close,
    keyboard: () => host.querySelector('[data-testid="keyboard"]')?.textContent,
    draft: () => host.querySelector('[data-testid="draft"]')?.textContent,
  };
}
const cleanups: Array<() => void> = [];
afterEach(() => {
  cleanups.splice(0).forEach(f => f());
  env.shown = false;
  env.canGoBack = true;
  env.dismiss.mockClear();
  env.dispatchSync.mockClear();
  env.guardedBack.mockClear();
  env.replace.mockClear();
  vi.useRealTimers();
  expect(env.backs.size).toBe(0);
});


const settle = () => act(async () => {});

it.each([280, 320])('preserves keyboard-first Back and the existing route action at %s dp', async width => {
  env.width = width;
  const taskList = width === 280;
  const id = 'android-composer-back-' + width;
  const screen = mount(id, taskList);
  act(showKeyboard);
  screen.setText(nextText);
  expect(screen.keyboard()).toBe('true');
  expect(screen.back()).toBe('ime');
  expect(screen.nav).not.toHaveBeenCalled();
  expect(screen.keyboard()).toBe('false');
  screen.back();
  await settle();
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith(taskList ? 'task-list' : 'navigator');
  if (taskList) expect(env.dismiss).toHaveBeenCalledExactlyOnceWith(2);
  else expect(env.dispatchSync).toHaveBeenCalledExactlyOnceWith({ type: 'GO_BACK' });
  await flushComposerDraftWrites(id);
  expect(persisted(id)).toBe(nextText);
});

it.each([true, false])('keeps the last committed composition before Back: return to task list=%s', async taskList => {
  env.width = 280;
  const id = 'android-composer-late-' + taskList;
  const screen = mount(id, taskList);
  act(showKeyboard);
  screen.setText(oldText + '。');
  await flushComposerDraftWrites(id);
  expect(screen.back()).toBe('ime');
  screen.finalComposition(nextText, true);
  expect(screen.editor.textContent).toBe(nextText);
  expect(screen.pending('change')).toHaveLength(1);
  expect(screen.draft()).toBe(oldText + '。');
  screen.back();
  await settle();
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith(taskList ? 'task-list' : 'navigator');
  screen.process('change');
  await flushComposerDraftWrites(id);
  expect(persisted(id)).toBe(nextText);
});

it('coalesces Back while awaiting the matching snapshot; older and duplicate replies do not replace it', async () => {
  const id = 'android-composer-dupe';
  const screen = mount(id, true);
  screen.setText(oldText + '。');
  screen.setText(nextText, true);
  screen.holdSnapshot();
  screen.back();
  screen.back();
  const pending = screen.pending('snapshot');
  expect(pending).toHaveLength(1);
  const [snapshot] = pending;
  screen.emit({ ...snapshot, requestId: snapshot.requestId + 1, document: textComposerDocument('过期回包') });
  screen.emit({ type: 'hidden-snapshot', capturedAt: Date.now(), documentId: snapshot.documentId,
    pendingPaste: false, document: textComposerDocument('后台旧稿') });
  await settle();
  expect(screen.nav).not.toHaveBeenCalled();
  screen.process('snapshot');
  screen.emit({ ...snapshot, document: textComposerDocument('重复回包') });
  await settle();
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith('task-list');
  await flushComposerDraftWrites(id);
  expect(persisted(id)).toBe(nextText);
});

it('keeps a newer accepted edit when the Back snapshot arrives out of order', async () => {
  const id = 'android-composer-newer';
  const screen = mount(id, true);
  screen.setText(oldText + '。');
  screen.setText(nextText, true);
  screen.holdSnapshot();
  screen.back();
  const [captured] = screen.pending('snapshot');
  const [oldChange] = screen.pending('change');
  screen.setText(nextText + '，更新');
  expect(screen.draft()).toBe(nextText + '，更新');
  screen.emit(oldChange);
  expect(screen.draft()).toBe(nextText + '，更新');
  screen.emit(captured);
  await settle();
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith('task-list');
  await flushComposerDraftWrites(id);
  expect(persisted(id)).toBe(nextText + '，更新');
});

it('keeps an external replacement that lands before the old Back snapshot', async () => {
  const id = 'android-composer-replaced-draft';
  const screen = mount(id, true);
  screen.setText(oldText + '。');
  screen.setText(nextText, true);
  screen.holdSnapshot();
  screen.back();
  act(() => {
    screen.updateDraft('来自当前会话的新稿');
    screen.process('snapshot');
  });
  await settle();
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith('task-list');
  await flushComposerDraftWrites(id);
  expect(persisted(id)).toBe('来自当前会话的新稿');
});

it.each(['scope', 'owner', 'blur', 'unmount'] as const)('ignores a pending snapshot and old Back after %s', async reason => {
  const id = 'android-composer-switch-' + reason;
  const screen = mount(id, true);
  screen.setText(oldText + '。');
  screen.setText(nextText, true);
  screen.holdSnapshot();
  screen.back();
  expect(screen.pending('snapshot')).toHaveLength(1);
  if (reason === 'scope') screen.switchScope('another-' + id);
  else if (reason === 'owner') env.owner++;
  else if (reason === 'blur') env.focused = false;
  else screen.close();
  screen.process('snapshot');
  await settle();
  expect(screen.nav).not.toHaveBeenCalled();
  await flushComposerDraftWrites();
  expect(persisted(id)).toBe(oldText + '。');
  expect(persisted('another-' + id)).toBeNull();
});

it.each([true, false])('falls back to the accepted draft when the WebView is silent or unavailable: ready=%s', async ready => {
  vi.useFakeTimers();
  const id = 'android-composer-unavailable-' + ready;
  const screen = mount(id, true, { ready });
  act(() => screen.updateDraft(oldText + '。'));
  screen.holdSnapshot();
  screen.back();
  await settle();
  if (ready) {
    expect(screen.pending('snapshot')).toHaveLength(1);
    await act(async () => { await vi.advanceTimersByTimeAsync(199); });
    expect(screen.nav).not.toHaveBeenCalled();
    await act(async () => { await vi.advanceTimersByTimeAsync(1); });
    screen.process('snapshot');
  }
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith('task-list');
  await flushComposerDraftWrites(id);
  expect(persisted(id)).toBe(oldText + '。');
});

it.each([true, false])('restores the original Send-handoff destination: task list=%s', async taskList => {
  const screen = mount('android-composer-send-' + taskList, taskList);
  screen.holdSnapshot();
  let finish!: ReturnType<ReturnType<typeof mount>['beginHandoff']>;
  act(() => { finish = screen.beginHandoff(); });
  const sendRead = screen.ref.current!.flushDocument!();
  expect(screen.pending('snapshot')).toHaveLength(1);
  screen.back();
  expect(screen.pending('snapshot')).toHaveLength(1);
  expect(screen.nav).not.toHaveBeenCalled();
  screen.process('snapshot');
  await expect(sendRead).resolves.toEqual(textComposerDocument(oldText));
  act(() => finish());
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith(taskList ? 'task-list' : 'source-route');
  expect(env.dispatchSync).not.toHaveBeenCalled();
  expect(env.replace).not.toHaveBeenCalled();
  if (taskList) {
    expect(env.dismiss).toHaveBeenCalledExactlyOnceWith(2);
    expect(env.guardedBack).not.toHaveBeenCalled();
  } else {
    expect(env.dismiss).not.toHaveBeenCalled();
    expect(env.guardedBack).toHaveBeenCalledOnce();
  }
});

it.each([true, false])('keeps default navigation for a root without history or an empty draft: has history=%s', hasHistory => {
  env.canGoBack = hasHistory;
  const screen = mount('android-composer-default-' + hasHistory, false, { initial: hasHistory ? '' : oldText });
  screen.holdSnapshot();
  expect(screen.back()).toBe(hasHistory ? 'navigator' : 'system');
  expect(screen.pending('snapshot')).toHaveLength(0);
  if (hasHistory) expect(screen.nav).toHaveBeenCalledExactlyOnceWith('navigator');
  else expect(screen.nav).not.toHaveBeenCalled();
});

it('does not snapshot a queue-edit draft through the ordinary Android Back path', () => {
  const screen = mount('android-composer-queue-edit', true, { editing: true });
  screen.holdSnapshot();
  expect(screen.back()).toBe('task');
  expect(screen.pending('snapshot')).toHaveLength(0);
  expect(screen.nav).toHaveBeenCalledExactlyOnceWith('task-list');
});
