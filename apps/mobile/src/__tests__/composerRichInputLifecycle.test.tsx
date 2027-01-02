// @vitest-environment jsdom
import { act, createElement, createRef, forwardRef, useCallback, useRef, useState, type ComponentType, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { runInNewContext } from 'node:vm';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { useComposerPillOpen } from '@/session/useComposerPillOpen';
import { useComposerPressFallback } from '@/session/composerPressFallback';
import { Platform } from 'react-native';
import { resolveVoiceDraftAtFinish } from '@/session/mobileVoiceInput';
import { ComposerRichInput, type ComposerRichInputHandle, type ComposerRichInputProps } from '@/session/ComposerRichInput';
import { composerDocumentProjectedText, composerDocumentQuotes, composerDocumentsEqual, composerDocumentHasContent, normalizeComposerDocument, replaceComposerTextRange, resolveComposerDraftSyncAction, serializeComposerDocument, textComposerDocument, type ComposerDocument } from '@/session/composerDocument';
import { buildQueuedMessageForEngine, buildQueuedTextMessage, buildQueueRowPresentation, createQueueEditTextState, EMPTY_INPUT_PROJECTION, queueEditConfirmedRemovals, queueEditMessageFileIds, resolveQueueEditTextSubmission, queuedMessageReplyQuote } from '@/session/inputProjection';
import { createQueueEditDraftScope } from '@/session/queueEditDraft';
import { discardComposerAnnotationSnapshot } from '@/session/composerAnnotationSnapshot';
import { buildPendingSendItems } from '@/session/pendingSendItems';
import { acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter } from '@/session/queueEditLifecycle';
import type { RemoteSession } from '@/session/types';
import { createComposerDraftSource } from '@/session/composerDraftSource';
import { createComposerVoiceDictationMarks } from '@/session/composerVoiceDictation';
import { applyNewSessionVoiceDictation } from '@/session/useNewSessionVoiceDictation';
import { createGhostCardTaskAutoArchive } from '@cindy/maker-shared/ghost-card-task-archive';
import { hasUncreatedHostSession, type DurableOutboxRecord } from '@/session/durableOutbox';
import { lateVoiceRefinementPatch, trackLateVoiceRefinement } from '@/session/lateVoiceRefinement';
import { buildOutboxItem } from '@/session/sessionOutbox';
import { mobileSourceRouteForModel } from '@/session/sourceRouteProviders';
import { applyPluginEnginePick, applyRemoteAgentPick, buildRemoteCreateSessionOptions, resolveSubmitGuardCatalog, validateNewSessionDraft } from '@/session/newSession';
import { reconcileNewSessionSubmitDraft } from '@/session/newSessionRuntimeReconciliation';
import type { NewSessionCreationParams } from '@/session/newSessionCreation';
import { newSessionDraft } from './fixtures/newSession';

const pageSource = ts.createSourceFile('session.tsx', readFileSync('app/sessions/[sessionId].tsx', 'utf8').replaceAll('\r\n', '\n'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const newSessionSource = ts.createSourceFile('new.tsx', readFileSync('app/sessions/new.tsx', 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const pageCallbacks = new Map<string, string>();
function collectPageCallbacks(node: ts.Node, sourceFile: ts.SourceFile = pageSource) {
  if (sourceFile === pageSource && ts.isCallExpression(node) && node.expression.getText(sourceFile) === 'useEffect') {
    const callback = node.arguments[0]?.getText(sourceFile) ?? '';
    const name = callback.startsWith('() => () => {\n    const editing = queueEditingRef.current;') ? 'suspendQueueEdit'
      : callback.includes('queueEditDraftScope.take(') ? 'resumeQueueEdit' : null;
    if (name) pageCallbacks.set(name, ts.transpileModule(`(${callback})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  if (sourceFile === pageSource && ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === 'onBackgroundEditRefined') {
    pageCallbacks.set('onBackgroundEditRefined', ts.transpileModule(`(${node.initializer.getText(sourceFile)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  if (sourceFile === pageSource && ts.isPropertyAssignment(node) && node.name.getText(sourceFile) === 'onShortPress') {
    pageCallbacks.set('onShortPress', ts.transpileModule(`(${node.initializer.getText(sourceFile)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  if (sourceFile === pageSource && ts.isCallExpression(node) && node.expression.getText(sourceFile) === 'useFocusEffect') {
    const callback = node.arguments[0] && ts.isCallExpression(node.arguments[0]) ? node.arguments[0].arguments[0]?.getText(sourceFile) : undefined;
    if (callback === '() => dismissComposerKeyboard') pageCallbacks.set('visitScreen', `(${callback})`);
  }
  if (ts.isFunctionDeclaration(node) && node.name?.text === 'send' && sourceFile === pageSource) {
    pageCallbacks.set('send', ts.transpileModule(`(${node.getText(sourceFile)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  if (ts.isVariableDeclaration(node) && (node.name.getText(sourceFile) === 'handleHoldToTalkAction'
    || ['dismissComposerKeyboard', 'handleHoldToTalkActiveChange', 'retryFailedVoiceRecording', 'restoreDraftAfterFailure', 'composerImagePasteHandlers', 'exitQueueEdit', 'cancelQueueEdit', 'finishQueueEditSave', 'beginQueueEdit', 'voiceDictationScope', 'applyComposerDocument', 'applyRichComposerChange', 'createMessageSession', 'activeDraftSourceRoute', 'recoveredPluginEngineRoute', 'selectedDraft'].includes(node.name.getText(sourceFile)))
    && node.initializer && (ts.isCallExpression(node.initializer) || ts.isArrowFunction(node.initializer))) {
    const callback = ts.isCallExpression(node.initializer) ? node.initializer.arguments[0] : node.initializer;
    const callbackName = node.name.getText(sourceFile);
    pageCallbacks.set(sourceFile === newSessionSource && callbackName === 'handleHoldToTalkAction' ? 'newHoldToTalkAction'
      : sourceFile === newSessionSource && callbackName === 'retryFailedVoiceRecording' ? 'newRetryFailedVoiceRecording' : callbackName, ts.transpileModule(`(${callback.getText(sourceFile)})`, {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText);
  }
  ts.forEachChild(node, (child) => collectPageCallbacks(child, sourceFile));
}
collectPageCallbacks(pageSource, pageSource);
collectPageCallbacks(newSessionSource, newSessionSource);
const voiceDictationBindings = () => ({
  voiceDictationMarks: createComposerVoiceDictationMarks(),
  voiceDictationScope: () => 'task',
  NEW_SESSION_VOICE_DICTATION_SCOPE: 'new-session',
  applyNewSessionVoiceDictation,
});
function pageCallback(name: string, bindings: Record<string, unknown>) {
  const compiled = pageCallbacks.get(name);
  if (!compiled) throw new Error(`Missing page callback: ${name}`);
  return runInNewContext(compiled, { boundByokNeedsReselection: false, ...bindings });
}

const bridge = vi.hoisted(() => ({
  onMessage: (_event: { nativeEvent: { data: string; target?: number } }) => {},
  onContentProcessDidTerminate: () => {},
  onRenderProcessGone: () => {},
  onTouchStart: () => {},
  state: 'active',
  listeners: new Set<(state: string) => void>(),
  mounts: 0,
  html: '',
  clipboard: vi.fn<() => Promise<string>>(),
  inject: vi.fn(),
  requestFocus: vi.fn(),
  showKeyboard: vi.fn(async (_target: number) => true),
  composerAvailable: true,
  writeImage: vi.fn(),
  deleteImage: vi.fn(),
}));
vi.mock('expo', () => ({
  requireOptionalNativeModule: (name: string) => name === 'CindyComposer' && bridge.composerAvailable
    ? { showKeyboard: bridge.showKeyboard } : null,
}));
vi.mock('react-native', () => ({
  Platform: { OS: 'ios' }, StyleSheet: { create: (styles: unknown) => styles },
  AppState: {
    get currentState() { return bridge.state; },
    addEventListener: (_: string, listener: (state: string) => void) => {
      bridge.listeners.add(listener);
      return { remove: () => bridge.listeners.delete(listener) };
    },
  },
}));
vi.mock('react-native-webview', async () => {
  const { forwardRef, useImperativeHandle, useEffect } = await import('react');
  type Props = Pick<typeof bridge, 'onMessage' | 'onContentProcessDidTerminate' | 'onRenderProcessGone'>
    & { source: { html: string } };
  return { WebView: forwardRef((props: Props, ref) => {
    bridge.html = props.source.html;
    bridge.onMessage = props.onMessage;
    bridge.onContentProcessDidTerminate = props.onContentProcessDidTerminate;
    bridge.onRenderProcessGone = props.onRenderProcessGone;
    useEffect(() => { bridge.mounts += 1; }, []);
    useImperativeHandle(ref, () => ({ injectJavaScript: bridge.inject, requestFocus: bridge.requestFocus }));
    return null;
  }) };
});
vi.mock('react-native-reanimated', () => ({
  default: { View: ({ children, onTouchStart }: { children: unknown; onTouchStart?: () => void }) => {
    bridge.onTouchStart = onTouchStart ?? (() => {});
    return children;
  } },
  useAnimatedStyle: (factory: () => unknown) => factory(),
}));
vi.mock('expo-file-system', () => ({
  File: class { uri: string; constructor(_directory: string, name: string) { this.uri = `file:///cache/${name}`; } },
  Paths: { cache: '/unused' },
}));
vi.mock('expo-file-system/legacy', () => ({
  EncodingType: { Base64: 'base64' },
  writeAsStringAsync: bridge.writeImage,
  deleteAsync: bridge.deleteImage,
}));
vi.mock('expo-clipboard', () => ({ getStringAsync: bridge.clipboard }));
vi.mock('@/platform/gestureHandler', () => {
  const gesture = { enabled: () => gesture };
  return { Gesture: { Native: () => gesture }, GestureDetector: ({ children }: { children: unknown }) => children };
});

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
afterEach(() => {
  act(() => root?.unmount()); root = undefined; bridge.inject.mockReset();
  bridge.requestFocus.mockReset(); bridge.writeImage.mockReset(); bridge.deleteImage.mockReset(); bridge.state = 'active'; bridge.mounts = 0; bridge.clipboard.mockReset(); vi.useRealTimers();
  Platform.OS = 'ios';
  bridge.showKeyboard.mockClear();
  bridge.composerAvailable = true;
  expect(bridge.listeners.size).toBe(0);
});

function appState(state: string) {
  act(() => { bridge.state = state; bridge.listeners.forEach(listener => listener(state)); });
}

function mount(hidden = false, pasteHandlers: Pick<ComposerRichInputProps, 'onPasteImages' | 'onPasteImagesLoading'> = {}, editable = true) {
  const ref = createRef<ComposerRichInputHandle>();
  const onChangeDocument = vi.fn();
  const onHeightChange = vi.fn();
  const onPasteImagesLoadFailed = vi.fn();
  const page = {
    id: 0,
    document: textComposerDocument('initial'),
    applyDocument: vi.fn((document: ComposerDocument, _focus: boolean, _caret: unknown, id: number) => {
      page.document = document;
      page.id = id;
    }),
    setConfig: vi.fn(),
    focus: vi.fn(),
    blur: vi.fn(),
    hideKeyboard: vi.fn(),
    snapshot: vi.fn((requestId: number) => bridge.onMessage({ nativeEvent: { data: JSON.stringify({
      type: 'snapshot', requestId, documentId: page.id, document: page.document, pendingPaste: false,
    }) } })),
    ping: vi.fn((id: number) => bridge.onMessage({ nativeEvent: { data: JSON.stringify({ type: 'pong', id }) } })),
  };
  bridge.inject.mockImplementation((script: string) => runInNewContext(script, { window: { cindyComposer: page } }));
  root = createRoot(document.createElement('div'));
  let currentPasteHandlers = pasteHandlers;
  const renderDocument = (document: ComposerDocument, maxHeight = 264) => act(() => root!.render(createElement(ComposerRichInput, {
    ref, document, hidden, editable, preserveEditsBeforeSendClear: true, onChangeDocument, onPasteImagesLoadFailed, ...currentPasteHandlers,
    accessibilityLabel: 'input', placeholder: '', height: 40, maxHeight, onHeightChange,
    theme: { background: '#fff', border: '#aaa', chip: '#ddd', focus: '#555', placeholder: '#777', text: '#111', textSecondary: '#333' },
  })));
  renderDocument(page.document);
  const send = (message: unknown) => act(() => bridge.onMessage({ nativeEvent: { data: JSON.stringify(message), target: 42 } }));
  const renderPasteHandlers = (next: typeof pasteHandlers) => {
    currentPasteHandlers = next;
    renderDocument(page.document);
  };
  const renderEditable = (next: boolean) => {
    editable = next;
    renderDocument(page.document);
  };
  return { ref, page, send, onChangeDocument, onHeightChange, onPasteImagesLoadFailed, renderDocument, renderPasteHandlers, renderEditable };
}

it('uses the WebView send capture for A and acknowledges only the current editor document', async () => {
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  const sent = textComposerDocument('完整的 A');
  const current = textComposerDocument('完整的 A正在输入 B');
  const latest = textComposerDocument('B 最新');
  const captureDraftForSend = vi.fn((requestId: number) => {
    send({ type: 'snapshot', requestId, documentId: page.id, document: current, editRevision: 2,
      sendDocument: sent, sendRevision: 1, pendingPaste: false });
  });
  const detachDraftAfterEdits = vi.fn((requestId: number) => {
    send({ type: 'snapshot', requestId, documentId: page.id, document: latest, editRevision: 4, pendingPaste: false });
  });
  Object.assign(page, { captureDraftForSend, detachDraftAfterEdits });
  const captured = await ref.current!.captureDraftForSend!(123, () => true);
  expect(captured.document).toEqual(sent);
  expect(captureDraftForSend).toHaveBeenCalledExactlyOnceWith(expect.any(Number), 123);
  expect(onChangeDocument).toHaveBeenLastCalledWith(current);
  await expect(captured.detach()).resolves.toBe(true);
  expect(detachDraftAfterEdits).toHaveBeenCalledExactlyOnceWith(expect.any(Number), sent, page.id, 1, 123, expect.any(Number));
  expect(onChangeDocument).toHaveBeenLastCalledWith(latest);
  send({ type: 'change', documentId: page.id, document: current, editRevision: 3 });
  expect(onChangeDocument).toHaveBeenLastCalledWith(latest);
});

it.each([false, true])('reconciles a WebView detach with no timely receipt, executed=%s', async (executed) => {
  vi.useFakeTimers();
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  const sent = textComposerDocument('message A');
  const latest = textComposerDocument('latest B');
  const editor = executed ? latest : textComposerDocument('message Alatest B');
  let requestId = 0;
  const detachDraftAfterEdits = vi.fn((id: number) => { requestId = id; });
  const reconcileDraftDetach = vi.fn((id: number) => {
    expect(id).toBe(requestId);
    send({ type: 'snapshot', requestId: id, documentId: page.id, document: editor, editRevision: 2,
      pendingPaste: !executed });
  });
  Object.assign(page, { detachDraftAfterEdits, reconcileDraftDetach });
  const result = ref.current!.captureDraftDetachForSend!(sent, Date.now())();
  send({ type: 'change', documentId: page.id, document: editor, editRevision: 2 });
  await vi.advanceTimersByTimeAsync(3000);
  expect(reconcileDraftDetach).toHaveBeenCalledOnce();
  await expect(result).resolves.toBe(executed);
  send({ type: 'snapshot', requestId, documentId: page.id, document: textComposerDocument('obsolete'),
    editRevision: 1, pendingPaste: false });
  expect(onChangeDocument).toHaveBeenLastCalledWith(editor);
});

it.each(['snapshot', 'change', 'negative-snapshot'] as const)('resolves a late detach with a newer editor request still pending via %s', async (proof) => {
  vi.useFakeTimers();
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  const first = textComposerDocument('A');
  const latest = textComposerDocument('B latest');
  let detachedRequestId = 0;
  Object.assign(page, {
    captureDraftForSend: (requestId: number) => send({ type: 'snapshot', requestId, documentId: page.id,
      document: first, editRevision: 1, sendDocument: first, sendRevision: 1, pendingPaste: false }),
    detachDraftAfterEdits: (requestId: number) => { detachedRequestId = requestId; },
    reconcileDraftDetach: () => {},
  });
  const captured = await ref.current!.captureDraftForSend!(Date.now(), () => true);
  const onLateDetach = vi.fn();
  const outcome = captured.detachWithOutcome!(onLateDetach);
  await vi.advanceTimersByTimeAsync(6000);
  await expect(outcome).resolves.toBe('unknown');
  expect(onLateDetach).not.toHaveBeenCalled();
  send({ type: 'change', documentId: page.id, document: latest, editRevision: 4 });
  page.snapshot.mockImplementation(() => {});
  const pendingRead = ref.current!.flushDocument!();
  void pendingRead.catch(() => {});
  const negative = proof === 'negative-snapshot';
  const delayed = { type: proof === 'change' ? 'change' : 'snapshot', documentId: page.id, editRevision: 2,
    document: textComposerDocument(negative ? 'A plus an old B' : 'B old'),
    ...(proof === 'change' ? { detachedRequestId } : { requestId: detachedRequestId, pendingPaste: negative }),
  };
  send({ ...delayed, documentId: page.id + 1 });
  send({ ...delayed, requestId: detachedRequestId + 100, detachedRequestId: detachedRequestId + 100 });
  send({ ...delayed, document: null });
  send({ ...delayed, type: 'snapshot', requestId: detachedRequestId, pendingPaste: negative, editRevision: undefined });
  expect(onLateDetach).not.toHaveBeenCalled();
  send(delayed);
  send(delayed);
  expect(onLateDetach).toHaveBeenCalledExactlyOnceWith(negative ? 'not-detached' : 'detached');
  expect(onChangeDocument).toHaveBeenLastCalledWith(latest);
  send({ type: 'snapshot', requestId: page.snapshot.mock.lastCall![0], documentId: page.id,
    document: latest, editRevision: 4, pendingPaste: false });
  await expect(pendingRead).resolves.toEqual(latest);
});

it.each(['', 'B latest'])('confirms a timed-out detach from a fresh capture and preserves %j', async (text) => {
  vi.useFakeTimers();
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  const first = textComposerDocument('A');
  const current = textComposerDocument(text);
  const captureDraftForSend = vi.fn((requestId: number) => send({ type: 'snapshot', requestId, documentId: page.id,
    document: first, editRevision: 1, sendDocument: first, sendRevision: 1, pendingPaste: false }));
  const detachDraftAfterEdits = vi.fn((_requestId: number) => {});
  Object.assign(page, { captureDraftForSend, detachDraftAfterEdits, reconcileDraftDetach: () => {} });
  const captured = await ref.current!.captureDraftForSend!(Date.now(), () => true);
  const order: string[] = [];
  const onLateDetach = vi.fn(() => {
    expect(onChangeDocument).toHaveBeenLastCalledWith(current);
    order.push('confirmed');
  });
  const outcome = captured.detachWithOutcome!(onLateDetach);
  await vi.advanceTimersByTimeAsync(6000);
  await expect(outcome).resolves.toBe('unknown');
  const [detachedRequestId] = detachDraftAfterEdits.mock.lastCall!;
  captureDraftForSend.mockImplementation(() => {});
  const next = ref.current!.captureDraftForSend!(Date.now(), () => true).then(value => {
    order.push('captured');
    return value;
  });
  const [requestId] = captureDraftForSend.mock.lastCall!;
  const snapshot = { type: 'snapshot', requestId, documentId: page.id, document: current, editRevision: 3,
    sendDocument: current, sendRevision: 3, pendingPaste: false, detachedRequestId };
  send({ ...snapshot, requestId: requestId + 100 });
  expect(onLateDetach).not.toHaveBeenCalled();
  send(snapshot);
  send(snapshot);
  await expect(next).resolves.toMatchObject({ document: current });
  expect(onLateDetach).toHaveBeenCalledExactlyOnceWith('detached');
  expect(order).toEqual(['confirmed', 'captured']);
});

it.each([false, true])('reports an actual WebView rebuild for a detach, after both timers=%s', async (timedOut) => {
  vi.useFakeTimers();
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  const first = textComposerDocument('A from click');
  let detachId = 0;
  Object.assign(page, {
    captureDraftForSend: (requestId: number) => send({ type: 'snapshot', requestId, documentId: page.id,
      document: first, editRevision: 1, sendDocument: first, sendRevision: 1, pendingPaste: false }),
    detachDraftAfterEdits: (requestId: number) => { detachId = requestId; },
    reconcileDraftDetach: () => {},
  });
  const captured = await ref.current!.captureDraftForSend!(Date.now(), () => true);
  const onLateDetach = vi.fn();
  const result = captured.detachWithOutcome!(onLateDetach);
  if (timedOut) {
    await vi.advanceTimersByTimeAsync(6000);
    await expect(result).resolves.toBe('unknown');
  }
  const oldMessage = bridge.onMessage;
  const oldTermination = bridge.onContentProcessDidTerminate;
  const oldDocumentId = page.id;
  act(() => { oldTermination(); oldTermination(); });
  expect(bridge.mounts).toBe(2);
  await expect(result).resolves.toBe(timedOut ? 'unknown' : 'webview-rebuilt');
  if (timedOut) expect(onLateDetach).toHaveBeenCalledExactlyOnceWith('webview-rebuilt');
  else expect(onLateDetach).not.toHaveBeenCalled();
  act(() => oldMessage({ nativeEvent: { data: JSON.stringify({ type: 'snapshot', requestId: detachId,
    documentId: oldDocumentId, document: textComposerDocument(''), editRevision: 2, pendingPaste: false }) } }));
  expect(onLateDetach).toHaveBeenCalledTimes(timedOut ? 1 : 0);
});

it('reads the visible send snapshot and acknowledges it without replacing the editor', async () => {
  const { ref, page, send, onChangeDocument, renderDocument } = mount();
  send({ type: 'ready' });
  page.document = { version: 1, nodes: [
    { type: 'quote', quote: { text: 'retained reference' } },
    { type: 'text', text: '자동완성 껐는데 그래도 잘리네' },
  ] };
  page.applyDocument.mockClear();
  let snapshot!: ComposerDocument;
  await act(async () => { snapshot = await ref.current!.flushDocument!(); });
  expect(snapshot).toEqual(page.document);
  expect(onChangeDocument).toHaveBeenLastCalledWith(snapshot);
  renderDocument(snapshot);
  expect(page.applyDocument).not.toHaveBeenCalled();
});

it('completes only the outstanding send with a fresh DOM read when the editor is hidden', async () => {
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  page.snapshot.mockImplementation(() => {});
  const visible = textComposerDocument('last typed character');
  const snapshot = { type: 'hidden-snapshot', capturedAt: Date.now(), documentId: page.id,
    document: visible, pendingPaste: false };
  send(snapshot);
  const result = ref.current!.flushDocument!();
  send({ ...snapshot, capturedAt: 0 });
  expect(onChangeDocument).not.toHaveBeenCalled();
  send({ ...snapshot, capturedAt: Date.now() });
  await expect(result).resolves.toEqual(visible);
  send(snapshot);
  expect(onChangeDocument).toHaveBeenCalledTimes(1);
});

it.each(['replacement', 'termination', 'unmount', 'timeout'] as const)(
  'rejects an unavailable send snapshot after %s and ignores a late reply', async reason => {
    vi.useFakeTimers();
    const { ref, page, send, renderDocument, onChangeDocument } = mount();
    send({ type: 'ready' });
    page.snapshot.mockImplementation(() => {});
    const oldId = page.id;
    const result = ref.current!.flushDocument!().then(() => 'accepted', () => 'rejected');
    const requestId = page.snapshot.mock.lastCall![0];
    if (reason === 'replacement') renderDocument(textComposerDocument('new draft'));
    else if (reason === 'termination') act(() => bridge.onRenderProcessGone());
    else if (reason === 'unmount') { act(() => root!.unmount()); root = undefined; }
    else act(() => vi.advanceTimersByTime(5000));
    expect(await result).toBe('rejected');
    send({ type: 'snapshot', requestId, documentId: oldId, document: textComposerDocument('stale'), pendingPaste: false });
    expect(onChangeDocument).not.toHaveBeenCalled();
  },
);

it('does not submit a partially replaced paste or an editor that has not loaded', async () => {
  const { ref, page, send, onChangeDocument } = mount();
  await expect(ref.current!.flushDocument!()).rejects.toThrow();
  send({ type: 'ready' });
  page.snapshot.mockImplementation(requestId => send({
    type: 'snapshot', requestId, documentId: page.id, document: textComposerDocument('partial'), pendingPaste: true,
  }));
  await expect(ref.current!.flushDocument!()).rejects.toThrow();
  expect(onChangeDocument).not.toHaveBeenCalled();
});

it('rejects an invalidated send scope before a late snapshot can overwrite the restored draft', async () => {
  vi.useFakeTimers();
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  page.snapshot.mockImplementation(() => {});
  const editing = { clientId: 'queued-message' };
  let queueEdit: typeof editing | null = editing;
  const source = createComposerDraftSource(textComposerDocument('edited queued message'));
  const unsubscribe = source.subscribe(() => {});
  onChangeDocument.mockImplementation((document: ComposerDocument) => source.setDocument(document));
  const result = ref.current!.flushDocument!(() => queueEdit === editing).then(() => 'accepted', () => 'rejected');
  const requestId = page.snapshot.mock.lastCall![0];
  queueEdit = null;
  const restored = textComposerDocument('unsent personal draft');
  source.setDocument(restored);
  send({ type: 'snapshot', requestId, documentId: page.id,
    document: textComposerDocument('edited queued message'), pendingPaste: false });
  expect(await result).toBe('rejected');
  expect(onChangeDocument).not.toHaveBeenCalled();
  expect(source.getSnapshot().document).toEqual(restored);
  unsubscribe();
});

it.each([false, true])('restores queue-edit draft without losing later typing or accepting stale IME events (saved=%s)', (saved) => {
  vi.useFakeTimers();
  Platform.OS = 'android';
  const { ref, page, send, onChangeDocument, renderDocument } = mount();
  send({ type: 'ready' });
  const edited: ComposerDocument = saved
    ? { version: 1, nodes: [{ type: 'text', text: 'next message' }, { type: 'quote', quote: { text: 'next quote' } }] }
    : textComposerDocument('edited queued message');
  const stashed = textComposerDocument('unsent personal draft');
  const restored: ComposerDocument = saved
    ? { version: 1, nodes: [{ type: 'text', text: 'unsent personal draft\n\nnext message' }, { type: 'quote', quote: { text: 'next quote' } }] }
    : stashed;
  renderDocument(edited);
  const oldId = page.id;
  const source = createComposerDraftSource(edited);
  const publish = vi.fn();
  const unsubscribe = source.subscribe(publish);
  const composerDocumentRef = { current: edited };
  const queueEditingRef = { current: { clientId: 'queue-1', stashedDocument: stashed, stashedAttachments: [] } };
  const saveComposerDocumentDraft = vi.fn();
  const saveComposerDraft = vi.fn();
  const applyComposerDocument = pageCallback('applyComposerDocument', {
    composerDocumentRef, draftRef: { current: '' }, pendingSkillSelectionRef: { current: null },
    composerDocumentProjectedText, composerDraftSource: source, sessionId: 'task',
    voiceDictionaryLearningTrackerRef: { current: null }, saveComposerDocumentDraft, saveComposerDraft,
    resolveComposerDraftSyncAction,
    sendInFlightRef: { current: false }, syncedComposerDraftRef: { current: null },
    ...voiceDictationBindings(),
  });
  onChangeDocument.mockImplementation(pageCallback('applyRichComposerChange', { applyComposerDocument, queueEditingRef, messageEditingRef: { current: null } }));
  const exitQueueEdit = pageCallback('exitQueueEdit', {
    ...voiceDictationBindings(),
    queueEditingRef, composerInputRef: ref, composerDocumentRef, composerDocumentProjectedText,
    composerDocumentHasContent, normalizeComposerDocument,
    setQueueEditing: vi.fn(), queueEditLockOwnerRef: { current: null },
    queueEditSaveOwnerRef: { current: null }, queueEditSaveInFlightRef: { current: null },
    discardQueueEditTransientAttachments: vi.fn(), applyComposerDocument,
    attachmentsRef: { current: [] }, setAttachments: vi.fn(),
  });
  const exit = pageCallback(saved ? 'finishQueueEditSave' : 'cancelQueueEdit', { exitQueueEdit });
  try {
    act(() => exit());
    send({ type: 'change', documentId: oldId, document: edited });
    expect(onChangeDocument).not.toHaveBeenCalled();
    expect(composerDocumentRef.current).toEqual(restored);
    expect(source.getSnapshot().document).toEqual(restored);
    expect(saveComposerDocumentDraft).toHaveBeenCalledExactlyOnceWith('task', restored, undefined);
    expect(saveComposerDraft).toHaveBeenCalledExactlyOnceWith('task', composerDocumentProjectedText(restored));
    expect(publish).not.toHaveBeenCalled();
    expect(bridge.requestFocus).not.toHaveBeenCalled();
    expect(page.applyDocument.mock.lastCall?.[1]).toBe(false);
    const continued = textComposerDocument('unsent personal draft continued');
    send({ type: 'change', documentId: page.id, document: continued });
    expect(composerDocumentRef.current).toEqual(continued);
    expect(saveComposerDocumentDraft).toHaveBeenLastCalledWith('task', continued, undefined);
  } finally {
    unsubscribe();
  }
});

it.each(['cancel', 'switch', 'dictated-save', 'original-dictation', 'resume-save', 'resume-cancel', 'resume-stale'] as const)(
  'preserves queue text and dictation provenance through the page lifecycle (%s)', async (scenario) => {
    const currentSession = { id: 'task', agentKind: 'cc', workingDir: '/repo', permissionMode: 'ask' } as RemoteSession;
    const original = buildQueuedTextMessage(currentSession, 'original typed message', new Date(), 'queue-1', {
      voiceDictation: scenario === 'original-dictation',
    });
    const other = buildQueuedTextMessage(currentSession, 'another typed message', new Date(), 'queue-2');
    const stashed = textComposerDocument('personal dictated draft');
    const composerDocumentRef = { current: stashed };
    const draftRef = { current: composerDocumentProjectedText(stashed) };
    const voiceDictationMarks = createComposerVoiceDictationMarks();
    const owner = { accountKey: 'account', accountId: 'account', generation: 1 };
    const lock = vi.fn();
    voiceDictationMarks.mark('task');
    voiceDictationMarks.mark('another-task');
    const draftSource = createComposerDraftSource(stashed);
    const bindings: Record<string, unknown> = {
      sessionId: 'task', deviceId: 'device', deviceIdRef: { current: 'device' }, currentSession, currentSessionRef: { current: currentSession },
      queueEditSessionMetaRef: { current: { sessionId: 'task', deviceId: 'device', status: currentSession.status } },
      sessionRemovedKeyRef: { current: null }, composerDocumentRef, draftRef,
      queueEditDraftScope: createQueueEditDraftScope(owner, 'device', 'task'),
      queueEditingRef: { current: null }, messageEditingRef: { current: null }, voiceDictationMarks,
      queueEditLockOwnerRef: { current: null }, queueEditSaveOwnerRef: { current: null },
      queueEditSaveInFlightRef: { current: null }, queueEditScopeExitAttachmentsRef: { current: null },
      discardQueueEditTransientAttachmentResourcesRef: { current: null },
      composerAnnotationsRef: { current: null }, discardComposerAnnotationSnapshot,
      attachmentsRef: { current: [] }, attachmentPreviewsRef: { current: {} }, mediaAssetAttachmentsRef: { current: {} },
      composerInputRef: { current: { blur: vi.fn(), applyDocumentAndSetSelection: vi.fn(), applyDocumentAndSetSelectionToEnd: vi.fn() } },
      composerDraftSource: draftSource, activeComposerDraftSourceRef: { current: draftSource }, pendingSkillSelectionRef: { current: null },
      voiceDictionaryLearningTrackerRef: { current: null }, sendInFlightRef: { current: false },
      syncedComposerDraftRef: { current: null }, composerDocumentProjectedText, composerDocumentHasContent,
      normalizeComposerDocument, composerDocumentsEqual, serializeComposerDocument, resolveComposerDraftSyncAction,
      createQueueEditTextState, resolveQueueEditTextSubmission, buildQueuedMessageForEngine, queuedMessageReplyQuote, queueEditConfirmedRemovals, queueEditMessageFileIds,
      acquireQueueEditLock, commitQueueEdit, releaseQueueEditLockAfter,
      queueAvailabilityReason: null, queueBusy: false, pendingUploads: [], attachments: [],
      setQueueEditing: vi.fn(), setQueueSelectedClientId: vi.fn(), setAttachments: vi.fn(), setAttachmentError: vi.fn(),
      setAttachmentPreviews: vi.fn(), setMediaAssetAttachments: vi.fn(),
      makeQueueEditLockCallback: () => lock, discardQueueEditTransientAttachments: vi.fn(), saveComposerDocumentDraft: vi.fn(), saveComposerDraft: vi.fn(),
      setError: vi.fn(), t: (key: string) => key,
      remoteSessionStore: { subscribeInputProjection: () => () => undefined, getInputProjection: () => projection },
    };
    bindings.voiceDictationScope = pageCallback('voiceDictationScope', bindings);
    bindings.applyComposerDocument = pageCallback('applyComposerDocument', bindings);
    bindings.exitQueueEdit = pageCallback('exitQueueEdit', bindings);
    const begin = pageCallback('beginQueueEdit', bindings);
    const cancel = pageCallback('cancelQueueEdit', bindings);
    const applyDocument = bindings.applyComposerDocument as (document: ComposerDocument, options?: { persist: boolean }) => void;
    const scope = bindings.voiceDictationScope as () => string;
    const projection = { ...EMPTY_INPUT_PROJECTION, sessionId: 'task', pendingQueue: [original, other] };
    begin(original);
    const editScope = scope();
    const resumed = scenario.startsWith('resume-');
    if (resumed) {
      await (bindings.queueEditLockOwnerRef as { current: ReturnType<typeof acquireQueueEditLock> }).current.ready;
      pageCallback('applyRichComposerChange', bindings)(textComposerDocument('pure typed replacement'));
      pageCallback('suspendQueueEdit', bindings)()();
      expect(lock.mock.calls).toEqual([['queue-1', true]]);
      applyDocument(stashed, { persist: false });
      const lockedProjection = { ...projection, queueEditLocks: ['queue-1'] };
      const presentation = buildQueueRowPresentation({ item: original, originalIndex: 0, queueLength: 2, projection: lockedProjection });
      const pendingSendItems = buildPendingSendItems({
        queue: lockedProjection.pendingQueue, settling: [], outbox: [], hiddenClientIds: new Set(), sendingClientIds: new Set(),
        editingClientId: null, steeringClientIds: new Set(), presentationByClientId: new Map([[original.clientId, presentation]]),
      });
      const resume = pageCallback('resumeQueueEdit', {
        ...bindings, beginQueueEdit: begin, queueEditDraftScope: createQueueEditDraftScope(owner, 'device', 'task'),
        liveScreensFocused: true, composerDraftHydrated: true, canUseComposer: true, routeDraft: undefined,
        sending: false, inputProjection: lockedProjection, pendingSendItems, remoteSessionStore: { getInputProjection: () => lockedProjection },
      });
      resume();
      await (bindings.queueEditLockOwnerRef as { current: ReturnType<typeof acquireQueueEditLock> }).current.ready;
      expect(lock.mock.calls).toEqual([['queue-1', true]]);
      expect(draftRef.current).toBe('pure typed replacement');
      expect(original.text).toBe('original typed message');
      expect(bindings.saveComposerDocumentDraft).not.toHaveBeenCalled();
      if (scenario === 'resume-cancel') {
        cancel();
        resume();
        expect(composerDocumentRef.current).toEqual(stashed);
        return;
      }
    } else {
      voiceDictationMarks.noteVoiceDraft(voiceDictationMarks.beginVoiceRun(editScope, draftRef.current), 'dictated edit');
      applyDocument(textComposerDocument('dictated edit'), { persist: false });
      expect(voiceDictationMarks.has(editScope)).toBe(true);
      if (scenario !== 'dictated-save') {
        if (scenario === 'switch') begin(other);
        else cancel();
        expect(voiceDictationMarks.has(editScope)).toBe(false);
        begin(original);
        applyDocument(textComposerDocument('pure typed replacement'), { persist: false });
      }
    }
    const updateContent = vi.fn().mockResolvedValue({ pendingQueue: [] });
    const remoteSessionStore = {
      acquireSessionMessageWork: () => ({ release: vi.fn() }), getSessions: () => [currentSession],
      getInputProjection: () => projection, captureInputProjectionAuthorityEpoch: () => 1,
    };
    const sendBindings = {
      ...bindings, remoteSessionStore, maker: { input: { updateContent } },
      getCurrentMobileOutboxRecords: () => [], hasUncreatedHostSession,
      messageEditSubmittingRef: { current: false }, composerDraftHydrated: true, voiceState: 'idle', sending: false,
      setSending: vi.fn(), getMobileAuthOwner: () => ({ accountKey: 'account' }), isMobileAuthOwnerCurrent: () => true,
      beginSendHandoff: () => undefined, params: {}, readRouteParam: () => undefined, slashCommandsRef: { current: [] },
      canUseComposer: true, deviceIdRef: { current: 'device' }, outboxSessionAliveRef: { current: 'task' },
      outboxConnectionBlockedNow: () => false, invalidateHistoryRecoveryNavigation: vi.fn(),
      parseMobileLocalSystemCommand: () => null, parseMobileDesktopCommand: () => null,
      canConfigureSessionModel: false, readSessionRowNow: () => currentSession, commandNeedsRemoteSession: () => false,
      outboxDispatchBlockedNow: () => false, runtimeOptions: { planModeSupported: true }, outboxRef: { current: [] },
      setComposerVoiceHoldArmed: vi.fn(), Keyboard: { dismiss: vi.fn() }, dismissPromptRecommendation: vi.fn(),
      emptyComposerDocument: () => textComposerDocument(''), requestMessageListFollowLatest: vi.fn(), exitQuestionReading: vi.fn(), cancelRouteFocusJump: vi.fn(),
      waitForPendingUploads: async () => ({ failedCount: 0 }), prepareMobileQueuedSessionReferences: async (value: unknown) => {
        if (scenario === 'resume-stale') projection.pendingQueue[0] = { ...original, text: 'new host content' };
        return value;
      },
      cancelQueueEdit: cancel,
      invoke: vi.fn(), rememberSentAttachmentPreviews: vi.fn(), attachmentPreviews: {}, applyProjectionIfCurrent: vi.fn(),
      setMediaAssetAttachments: vi.fn(), setAttachmentPreviews: vi.fn(),
      finishQueueEditSave: pageCallback('finishQueueEditSave', bindings), formatRemoteError: (err: unknown) => String(err),
    };
    await pageCallback('send', sendBindings)();
    if (scenario === 'resume-stale') {
      expect(updateContent).not.toHaveBeenCalled();
      expect(composerDocumentRef.current).toEqual(stashed);
      expect(projection.pendingQueue[0].text).toBe('new host content');
      return;
    }
    expect(bindings.setError).toHaveBeenCalledExactlyOnceWith(null);
    expect(updateContent).toHaveBeenCalledOnce();
    const updated = updateContent.mock.calls[0][2];
    expect(updated.text).toBe(scenario === 'dictated-save' ? 'dictated edit' : 'pure typed replacement');
    expect(updated.voiceDictation === true).toBe(scenario === 'dictated-save' || scenario === 'original-dictation');
    expect(voiceDictationMarks.has(editScope)).toBe(false);
    expect(voiceDictationMarks.has('task')).toBe(true);
    expect(voiceDictationMarks.has('another-task')).toBe(true);
  },
);

it('never writes an older native edit back over later typing, but applies external replacements', () => {
  const { page, send, onChangeDocument, renderDocument } = mount();
  send({ type: 'ready' });
  const id = page.id;
  send({ type: 'change', documentId: id, document: textComposerDocument('a') });
  const first = onChangeDocument.mock.lastCall![0];
  send({ type: 'change', documentId: id, document: textComposerDocument('abc') });
  const latest = onChangeDocument.mock.lastCall![0];
  page.applyDocument.mockClear();
  renderDocument(first);
  renderDocument(latest);
  expect(page.applyDocument).not.toHaveBeenCalled();
  expect(page.id).toBe(id);
  const empty = textComposerDocument('');
  renderDocument(empty);
  expect(page.document).toEqual(empty);
  renderDocument(first);
  expect(page.document).toEqual(first);
});

it('restores the latest accepted draft on every ready and accepts only the new document id', () => {
  const { ref, page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  const firstId = page.id;
  expect(firstId).toBeGreaterThan(0);
  const edited = textComposerDocument('typed before reload');
  send({ type: 'change', documentId: firstId, document: edited });
  page.id = 0;
  page.document = textComposerDocument('initial');
  send({ type: 'ready' });
  expect(page.document).toEqual(edited);
  expect(page.id).toBeGreaterThan(firstId);
  expect(page.applyDocument.mock.lastCall?.[1]).toBe(false);
  const restoredId = page.id;
  const afterReload = textComposerDocument('typed after reload');
  send({ type: 'change', documentId: restoredId, document: afterReload });
  send({ type: 'selection', documentId: restoredId, before: { textLength: 3, atomCount: 0 }, through: { textLength: 3, atomCount: 0 } });
  expect(onChangeDocument).toHaveBeenLastCalledWith(afterReload);
  expect(ref.current?.getSelection('typed after reload')).toEqual({ start: 3, end: 3, atomRange: { start: 0, end: 0 } });
  send({ type: 'change', documentId: firstId, document: edited });
  send({ type: 'selection', documentId: firstId, before: { textLength: 0, atomCount: 0 }, through: { textLength: 0, atomCount: 0 } });
  expect(onChangeDocument).toHaveBeenCalledTimes(2);
  expect(ref.current?.getSelection('typed after reload')).toEqual({ start: 3, end: 3, atomRange: { start: 0, end: 0 } });
});

it.each(['onContentProcessDidTerminate', 'onRenderProcessGone'] as const)('rebuilds on %s without replaying focus or accepting old callbacks', event => {
  const { page, send, onChangeDocument } = mount();
  send({ type: 'ready' });
  const draft: ComposerDocument = { version: 1, nodes: [{ type: 'quote', quote: { text: 'kept quote' } }] };
  send({ type: 'change', documentId: page.id, document: draft });
  const oldMessage = bridge.onMessage;
  const oldTermination = bridge[event];
  act(() => { oldTermination(); oldTermination(); });
  expect(bridge.mounts).toBe(2);
  act(() => oldMessage({ nativeEvent: { data: JSON.stringify({ type: 'ready' }) } }));
  page.document = textComposerDocument('stale initial');
  send({ type: 'ready' });
  expect(page.document).toEqual(draft);
  expect(page.focus).not.toHaveBeenCalled();
  expect(page.applyDocument.mock.lastCall?.[1]).toBe(false);
  act(() => oldMessage({ nativeEvent: { data: JSON.stringify({ type: 'change', documentId: page.id, document: textComposerDocument('late') }) } }));
  expect(onChangeDocument).toHaveBeenCalledTimes(1);
});

it('starts the replacement Android WebView with the accepted draft and current layout before ready', () => {
  Platform.OS = 'android';
  const { page, send, renderDocument, onHeightChange } = mount();
  send({ type: 'ready' });
  const initialHtml = bridge.html;
  const oldMessage = bridge.onMessage;
  renderDocument(textComposerDocument('intermediate'), 100);
  const draft = textComposerDocument('one\ntwo\nthree\nfour');
  send({ type: 'change', documentId: page.id, document: draft });
  expect(bridge.html).toBe(initialHtml);
  appState('background');
  act(() => bridge.onRenderProcessGone());
  expect(bridge.mounts).toBe(1);
  appState('active');
  expect(bridge.mounts).toBe(2);
  act(() => oldMessage({ nativeEvent: { data: JSON.stringify({ type: 'height', height: 50 }) } }));

  const doc = new DOMParser().parseFromString(bridge.html, 'text/html');
  const editor = doc.getElementById('editor')!;
  Object.defineProperty(editor, 'scrollHeight', { get: () => editor.textContent!.split('\n').length * 36 });
  const messages: { type: string }[] = [];
  const context = {
    window: { ReactNativeWebView: { postMessage: (data: string) => messages.push(JSON.parse(data)) } },
    document: doc, Node, ResizeObserver: class { observe() {} },
  };
  bridge.inject.mockImplementation((script: string) => runInNewContext(script, context));
  runInNewContext(doc.scripts[0].text, context);
  const firstText = editor.textContent;
  const ready = messages.pop();
  expect(ready?.type).toBe('ready');
  messages.splice(0).forEach(send);
  send(ready);
  messages.forEach(send);
  expect({ firstText, restored: editor.textContent, heights: onHeightChange.mock.calls.flat() }).toEqual({
    firstText: composerDocumentProjectedText(draft), restored: composerDocumentProjectedText(draft), heights: [100],
  });
  expect(bridge.requestFocus).not.toHaveBeenCalled();
});

it('does not probe slow initial loading or discard pending focus', () => {
  vi.useFakeTimers();
  bridge.state = 'inactive';
  const { ref, page, send } = mount();
  act(() => ref.current?.focus());
  appState('active');
  act(() => vi.advanceTimersByTime(10000));
  expect(page.ping).not.toHaveBeenCalled();
  expect(bridge.mounts).toBe(1);
  send({ type: 'ready' });
  expect(page.focus).toHaveBeenCalledTimes(1);
  appState('background'); appState('active');
  expect(page.ping).toHaveBeenCalledTimes(1);
});

it('requests native WebView focus on Android when the editor receives focus', () => {
  const { ref, send } = mount();
  Platform.OS = 'android';
  send({ type: 'ready' });

  act(() => ref.current?.focus());
  expect(bridge.requestFocus).toHaveBeenCalledOnce();

  bridge.requestFocus.mockClear();
  act(() => ref.current?.applyDocumentAndSetSelectionToEnd(textComposerDocument('recommendation')));
  expect(bridge.requestFocus).toHaveBeenCalledOnce();
});

function voiceSelection(documentId: number, textLength = 5) {
  const caret = { textLength, atomCount: 0 };
  return { type: 'selection', documentId, before: caret, through: caret };
}

function pageVisit(composerInputRef: { current: ComposerRichInputHandle | null }) {
  const dismissComposerKeyboard = pageCallback('dismissComposerKeyboard', { composerInputRef });
  const leave: () => void = pageCallback('visitScreen', { dismissComposerKeyboard })();
  const voice: (active: boolean) => void = pageCallback('handleHoldToTalkActiveChange', {
    dismissComposerKeyboard, holdToTalkActiveRef: { current: false }, resumeHomeMoveIfIdle: () => {},
  });
  return { leave, voice };
}

function mountVoiceOverlayEdit(platform: 'ios' | 'android' = 'android') {
  Platform.OS = platform;
  const { ref, page, send, renderDocument } = mount();
  send({ type: 'ready' });
  const initialDocument = textComposerDocument('ab');
  const composerDocumentRef = { current: initialDocument };
  const outboxSessionAliveRef = { current: 'here' };
  const sendLatest = vi.fn();
  const nextFrame = vi.fn<(apply: () => void) => void>();
  const navigation = { isFocused: vi.fn(() => true) };
  const draftRef = { current: 'ab' };
  const applyTypedComposerChange = (value: ComposerDocument) => {
    composerDocumentRef.current = value;
    draftRef.current = composerDocumentProjectedText(value);
    renderDocument(value);
  };
  const attachmentsRef = { current: [] as string[] };
  const bindings = {
    ...voiceDictationBindings(), draftRef, composerDocumentRef, composerInputRef: ref, Platform,
    composerDocumentsEqual, deviceId: 'phone',
    getPendingCompanionReplyQuote: () => null, companionReplyQuoteScope: () => 'target',
    holdToTalkDraftSnapshotRef: { current: { initialDocument, hasNewAttachments: () => attachmentsRef.current.length > 0, initialReply: null, initialDraft: 'ab', initialSelection: { start: 1, end: 1 } } },
    resolveVoiceDraftAtFinish, replaceComposerTextRange,
    applyTypedComposerChange, holdToTalkDriverDepsRef: { current: { applyTypedComposerChange } },
    requestAnimationFrame: nextFrame, sendLatestRef: { current: sendLatest },
    sendVoiceBubble: (_transcript: string, run: (clientId?: string) => Promise<unknown>) => { void run('voice-bubble'); },
    outboxSessionAliveRef, sessionId: 'here', navigation,
  };
  const handle = pageCallback('handleHoldToTalkAction', bindings);
  const refine = pageCallback('onBackgroundEditRefined', bindings);
  return { ref, page, send, composerDocumentRef, outboxSessionAliveRef, sendLatest, nextFrame, navigation, handle, refine, applyTypedComposerChange, attachmentsRef };
}

it('preserves edits made while a released voice message is finishing on both screens', () => {
  const existing = mountVoiceOverlayEdit('ios');
  const action = { type: 'send', text: '语音' };
  existing.applyTypedComposerChange(textComposerDocument('新输入'));
  existing.handle(action);
  expect(composerDocumentProjectedText(existing.composerDocumentRef.current)).toBe('新输入\n语音');
  expect(existing.sendLatest).not.toHaveBeenCalled();

  const holdToTalkCreatePendingRef = { current: null };
  const patchDraft = vi.fn();
  const create = pageCallback('newHoldToTalkAction', {
    ...voiceDictationBindings(), holdToTalkCreatePendingRef, patchDraft, resolveVoiceDraftAtFinish,
    firstMessageSelectionRef: { current: null }, setFirstMessageSelection: vi.fn(),
    firstMessageRef: { current: '新输入' },
    holdToTalkDraftSnapshotRef: { current: { initialDraft: '', initialSelection: { start: 0, end: 0 },
      hasNewAttachments: () => false } },
  });
  create(action);
  expect(patchDraft).toHaveBeenCalledWith({ firstMessage: '新输入\n语音' });
  expect(holdToTalkCreatePendingRef.current).toBeNull();
});

it('sends released words together with their polished text on both screens', () => {
  const lateRefinement = { submittedText: '语音', refinedText: Promise.resolve('润色后的语音') };
  const action = { type: 'send', text: '语音', lateRefinement };
  const existing = mountVoiceOverlayEdit('ios');
  existing.handle(action);
  expect(existing.sendLatest).toHaveBeenCalledExactlyOnceWith({
    documentOverride: textComposerDocument('a语音b'), lateRefinement, clientId: 'voice-bubble',
  });

  const holdToTalkCreatePendingRef = { current: null };
  pageCallback('newHoldToTalkAction', {
    ...voiceDictationBindings(), holdToTalkCreatePendingRef, patchDraft: vi.fn(), resolveVoiceDraftAtFinish,
    firstMessageSelectionRef: { current: null }, setFirstMessageSelection: vi.fn(),
    firstMessageRef: { current: '' },
    holdToTalkDraftSnapshotRef: { current: { initialDraft: '', initialSelection: { start: 0, end: 0 },
      hasNewAttachments: () => false } },
  })(action);
  expect(holdToTalkCreatePendingRef.current).toEqual({ firstMessage: '语音', transcript: '语音', lateRefinement });
});

it('sends an unchanged original draft when a minimized recording heard no speech', () => {
  const composer = mountVoiceOverlayEdit('ios');
  composer.handle({ type: 'send', text: '' });
  expect(composer.sendLatest).toHaveBeenCalledExactlyOnceWith({
    documentOverride: textComposerDocument('ab'), clientId: 'voice-bubble',
  });

  composer.sendLatest.mockClear();
  composer.applyTypedComposerChange(textComposerDocument('new draft'));
  composer.handle({ type: 'send', text: '' });
  expect(composer.sendLatest).not.toHaveBeenCalled();
  expect(composerDocumentProjectedText(composer.composerDocumentRef.current)).toBe('new draft');
});

it('keeps a new attachment out of the automatic voice submission on both screens', () => {
  const existing = mountVoiceOverlayEdit();
  existing.attachmentsRef.current = ['photo'];
  existing.handle({ type: 'send', text: '语音' });
  expect(existing.sendLatest).not.toHaveBeenCalled();
  expect(composerDocumentProjectedText(existing.composerDocumentRef.current)).toBe('ab\n语音');

  const holdToTalkCreatePendingRef = { current: null };
  const patchDraft = vi.fn();
  pageCallback('newHoldToTalkAction', {
    ...voiceDictationBindings(), holdToTalkCreatePendingRef, patchDraft, resolveVoiceDraftAtFinish,
    firstMessageSelectionRef: { current: null }, setFirstMessageSelection: vi.fn(),
    firstMessageRef: { current: 'ab' },
    holdToTalkDraftSnapshotRef: { current: { initialDraft: 'ab', initialSelection: { start: 2, end: 2 },
      hasNewAttachments: () => true } },
  })({ type: 'send', text: '语音' });
  expect(patchDraft).toHaveBeenCalledWith({ firstMessage: 'ab\n语音' });
  expect(holdToTalkCreatePendingRef.current).toBeNull();
});

it.each(['edit', 'focused', 'send', 'restore', 'left'] as const)('opens the iOS composer and recovers focus only for a current voice edit (%s)', action => {
  vi.useFakeTimers();
  const { page, handle, nextFrame, navigation, ref } = mountVoiceOverlayEdit('ios');
  const shell = createRoot(document.createElement('div'));
  let pill: ReturnType<typeof useComposerPillOpen>;
  function Composer() {
    pill = useComposerPillOpen(true, () => ref.current?.focus());
    return null;
  }
  try {
    act(() => shell.render(createElement(Composer)));
    const type = action === 'send' || action === 'restore' ? action : 'edit';
    act(() => handle({ type, text: '一行\n二行' }, pill.openForEdit));
    expect(pill!.opening).toBe(type === 'edit');
    if (action === 'left') navigation.isFocused.mockReturnValue(false);
    act(() => nextFrame.mock.calls[0]?.[0]());
    if (action === 'edit' || action === 'focused') {
      expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([true, { nodeIndex: 0, offset: 6 }]);
    } else {
      expect(page.applyDocument.mock.calls.some(([, focus]) => focus)).toBe(false);
    }
    if (action === 'focused') {
      act(() => pill.finishOpening());
      act(() => ref.current?.blur());
    }
    act(() => vi.runAllTimers());
    expect(page.focus).toHaveBeenCalledTimes(action === 'edit' ? 1 : 0);
    expect(pill!.opening).toBe(false);
  } finally {
    act(() => shell.unmount());
  }
});

it.each(['edit', 'send', 'restore', 'switched', 'left'] as const)('respects the voice overlay action and active session on %s', action => {
  const { page, send, composerDocumentRef, outboxSessionAliveRef, sendLatest, nextFrame, navigation, handle } = mountVoiceOverlayEdit();
  handle({ type: action === 'send' || action === 'restore' ? action : 'edit', text: 'word' });
  expect(composerDocumentProjectedText(composerDocumentRef.current)).toBe('awordb');
  expect(sendLatest).toHaveBeenCalledTimes(action === 'send' ? 1 : 0);
  if (action === 'switched') outboxSessionAliveRef.current = 'elsewhere';
  act(() => nextFrame.mock.calls[0]?.[0]());
  if (action === 'left') navigation.isFocused.mockReturnValue(false);
  if (action === 'edit' || action === 'left') {
    expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([true, { nodeIndex: 0, offset: 5 }]);
  } else {
    expect(bridge.requestFocus).not.toHaveBeenCalled();
  }
  send(voiceSelection(page.id));
  expect(bridge.showKeyboard).toHaveBeenCalledTimes(action === 'edit' ? 1 : 0);
});

it.each(['before-frame', 'before-selection', 'after-selection', 'after-blur'] as const)(
  'carries only an outstanding keyboard request through background voice refinement %s', timing => {
    const { ref, page, send, handle, refine, nextFrame } = mountVoiceOverlayEdit();
    handle({ type: 'edit', text: 'word' });
    const finish = () => refine({ initialText: 'word', refinedText: 'edited' });
    if (timing === 'before-frame') finish();
    act(() => nextFrame.mock.calls[0][0]());
    const first = voiceSelection(page.id);
    if (timing === 'after-selection') send(first);
    if (timing === 'after-blur') act(() => ref.current!.blur());
    if (timing !== 'before-frame') finish();
    expect(composerDocumentProjectedText(page.document)).toBe('aeditedb');
    expect(page.applyDocument.mock.lastCall?.[2]).toEqual({ nodeIndex: 0, offset: 7 });
    if (timing === 'before-selection') {
      send(first);
      expect(bridge.showKeyboard).not.toHaveBeenCalled();
    }
    send(voiceSelection(page.id, 7));
    expect(bridge.showKeyboard).toHaveBeenCalledTimes(timing === 'after-blur' ? 0 : 1);
  },
);

it.each([true, false])('shows the Android keyboard once for the current voice edit after caret placement (ready=%s)', ready => {
  Platform.OS = 'android';
  const { ref, page, send } = mount();
  if (ready) send({ type: 'ready' });
  act(() => ref.current!.applyDocumentAndFocusSelection(textComposerDocument('voice suffix'), 5, { showKeyboardIf: () => true }));
  if (!ready) send({ type: 'ready' });
  expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([true, { nodeIndex: 0, offset: 5 }]);
  expect(bridge.requestFocus).toHaveBeenCalledOnce();
  send({ type: 'focus' });
  send(voiceSelection(page.id - 1));
  expect(bridge.showKeyboard).not.toHaveBeenCalled();
  send(voiceSelection(page.id));
  send(voiceSelection(page.id));
  expect(bridge.showKeyboard).toHaveBeenCalledExactlyOnceWith(42);
  expect(ref.current!.getSelection('voice suffix')).toMatchObject({ start: 5, end: 5 });
});

it.each(['blur', 'web-blur', 'replaced', 'background', 'reload', 'terminated', 'inactive', 'hidden', 'readonly', 'old-build', 'ios'] as const)(
  'drops a pending Android voice keyboard request on %s', reason => {
    Platform.OS = reason === 'ios' ? 'ios' : 'android';
    bridge.composerAvailable = reason !== 'old-build';
    const { ref, page, send } = mount(reason === 'hidden', {}, reason !== 'readonly');
    send({ type: 'ready' });
    let active = true;
    act(() => ref.current!.applyDocumentAndFocusSelection(textComposerDocument('voice suffix'), 5, { showKeyboardIf: () => active }));
    const selection = voiceSelection(page.id);
    if (reason === 'blur') act(() => ref.current!.blur());
    if (reason === 'web-blur') send({ type: 'blur' });
    if (reason === 'replaced') act(() => ref.current!.applyDocumentAndSetSelection(textComposerDocument('other'), 5));
    if (reason === 'background') { appState('background'); appState('active'); }
    if (reason === 'reload') send({ type: 'ready' });
    if (reason === 'terminated') act(() => bridge.onRenderProcessGone());
    if (reason === 'inactive') active = false;
    send(selection);
    active = true;
    send(voiceSelection(page.id));
    expect(bridge.showKeyboard).not.toHaveBeenCalled();
  },
);

it.each([true, false])('opens the Android keyboard once when the empty composer is tapped (ready=%s)', ready => {
  Platform.OS = 'android';
  const { ref, page, send, renderDocument } = mount();
  renderDocument(textComposerDocument(''));
  if (ready) send({ type: 'ready' });
  act(() => pageCallback('onShortPress', { composerCollapsedPress: undefined, composerInputRef: ref })());
  if (!ready) send({ type: 'ready' });
  expect(page.focus).toHaveBeenCalledOnce();
  expect(bridge.requestFocus).toHaveBeenCalledOnce();
  send({ type: 'focus' });
  expect(bridge.showKeyboard).not.toHaveBeenCalled();
  send(voiceSelection(page.id, 0));
  send(voiceSelection(page.id, 0));
  expect(bridge.showKeyboard).toHaveBeenCalledExactlyOnceWith(42);
});

it.each(['ready later', 'never ready', 'blur', 'web-blur', 'background', 'terminated', 'voice', 'left', 'unmounted'] as const)(
  'asks for the keyboard again until the input connection is there (%s)', async outcome => {
    vi.useFakeTimers();
    Platform.OS = 'android';
    const refusals = outcome === 'never ready' ? 31 : outcome === 'ready later' ? 2 : 1;
    for (let count = 0; count < refusals; count += 1) bridge.showKeyboard.mockResolvedValueOnce(false);
    const { ref, page, send } = mount();
    send({ type: 'ready' });
    act(() => ref.current!.focus({ showKeyboard: true }));
    send(voiceSelection(page.id));
    expect(bridge.showKeyboard).toHaveBeenCalledOnce();
    if (outcome === 'blur') act(() => ref.current!.blur());
    if (outcome === 'web-blur') send({ type: 'blur' });
    if (outcome === 'background') { appState('background'); appState('active'); }
    if (outcome === 'voice') pageVisit(ref).voice(true);
    if (outcome === 'left') pageVisit(ref).leave();
    if (outcome === 'unmounted') { act(() => root?.unmount()); root = undefined; }
    if (outcome === 'terminated') act(() => bridge.onRenderProcessGone());
    await act(() => vi.advanceTimersByTimeAsync(2_000));
    expect(bridge.showKeyboard).toHaveBeenCalledTimes(outcome === 'ready later' ? 3 : outcome === 'never ready' ? 31 : 1);
  },
);

it.each(['background', 'voice', 'left', 'blur', 'readonly'] as const)('forgets a composer tap made before the editor is ready after %s', reason => {
  Platform.OS = 'android';
  const { ref, page, send, renderEditable } = mount();
  act(() => ref.current!.focus({ showKeyboard: true }));
  if (reason === 'background') { appState('background'); appState('active'); }
  if (reason === 'voice') pageVisit(ref).voice(true);
  if (reason === 'left') pageVisit(ref).leave();
  if (reason === 'blur') act(() => ref.current!.blur());
  if (reason === 'readonly') { renderEditable(false); renderEditable(true); }
  send({ type: 'ready' });
  send(voiceSelection(page.id));
  expect(page.focus).not.toHaveBeenCalled();
  expect(bridge.requestFocus).not.toHaveBeenCalled();
  expect(bridge.showKeyboard).not.toHaveBeenCalled();
});

it.each([true, false])('opens the keyboard for a voice edit that follows a cancelled composer tap (ready=%s)', ready => {
  Platform.OS = 'android';
  const { ref, page, send } = mount();
  if (ready) send({ type: 'ready' });
  act(() => ref.current!.focus({ showKeyboard: true }));
  const visit = pageVisit(ref);
  visit.voice(true);
  act(() => ref.current!.applyDocumentAndFocusSelection(textComposerDocument('voice suffix'), 5, { showKeyboardIf: () => true }));
  visit.voice(false);
  if (!ready) send({ type: 'ready' });
  send(voiceSelection(page.id));
  expect(bridge.showKeyboard).toHaveBeenCalledExactlyOnceWith(42);
});

it.each(['waiting', 'refused', 'shown'] as const)('takes the focus back when the app leaves a composer tap whose keyboard is %s', async keyboard => {
  vi.useFakeTimers();
  Platform.OS = 'android';
  if (keyboard === 'refused') bridge.showKeyboard.mockResolvedValue(false);
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  act(() => ref.current!.focus({ showKeyboard: true }));
  if (keyboard !== 'waiting') send(voiceSelection(page.id));
  await act(() => vi.advanceTimersByTimeAsync(20));
  appState('background');
  expect(page.blur).toHaveBeenCalledTimes(keyboard === 'shown' ? 0 : 1);
  bridge.showKeyboard.mockResolvedValue(true);
});

it.each(['voice', 'left'] as const)('puts an open keyboard away and keeps the editor focused after %s', reason => {
  Platform.OS = 'android';
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  act(() => ref.current!.focus({ showKeyboard: true }));
  send(voiceSelection(page.id));
  if (reason === 'voice') pageVisit(ref).voice(true);
  else pageVisit(ref).leave();
  expect(page.hideKeyboard).toHaveBeenCalledOnce();
  expect(page.blur).not.toHaveBeenCalled();
});

it('brings the keyboard back for a voice edit without any words', () => {
  const { page, send, handle, nextFrame } = mountVoiceOverlayEdit();
  handle({ type: 'edit', text: '' });
  act(() => nextFrame.mock.calls[0]![0]());
  expect(page.focus).toHaveBeenCalledOnce();
  send(voiceSelection(page.id, 2));
  expect(bridge.showKeyboard).toHaveBeenCalledExactlyOnceWith(42);
});

it.each([true, false])('puts the keyboard away for a voice retry only when there is a recording to retry (%s)', async retained => {
  const dismissComposerKeyboard = vi.fn();
  const idle = () => ({ current: false });
  await pageCallback('retryFailedVoiceRecording', {
    dismissComposerKeyboard, failedVoiceRetry: { peek: () => retained ? {} : null },
    voicePermissionRequestInFlightRef: idle(), voiceStartupInFlightRef: idle(), voiceStopInFlightRef: idle(), voiceRecordingActiveRef: idle(),
    voiceState: 'error', voiceIsProcessing: false, mobileVoiceCallStore: { getState: () => ({}), isActiveOrVisible: () => false },
    deviceId: 'phone', voiceRetryRunSeqRef: { current: 0 }, voiceRetryAbortRef: { current: null }, voiceCaretPlacementSeqRef: { current: 0 },
    AbortController, setVoiceCaretPlacementPending: vi.fn(), setVoiceError: vi.fn(), clearVoiceSpeakerFiltered: vi.fn(), setVoiceState: vi.fn(),
    createMobileCindyVoiceCredential: () => { throw new Error('offline'); }, formatRemoteError: () => 'offline', resumeHomeMoveIfIdle: vi.fn(),
  })();
  expect(dismissComposerKeyboard).toHaveBeenCalledTimes(retained ? 1 : 0);
});

it('leaves the iOS editor alone when a voice recording takes over', () => {
  Platform.OS = 'ios';
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  pageVisit(ref).voice(true);
  expect(page.hideKeyboard).not.toHaveBeenCalled();
});

it('keeps an ordinary focus that waits for the editor while the app is away', () => {
  Platform.OS = 'android';
  const { ref, page, send } = mount();
  act(() => ref.current!.focus());
  appState('background'); appState('active');
  send({ type: 'ready' });
  expect(page.focus).toHaveBeenCalledOnce();
  expect(bridge.showKeyboard).not.toHaveBeenCalled();
});

it('opens the keyboard for a composer tap that rebuilds a crashed editor', () => {
  Platform.OS = 'android';
  const { ref, page, send } = mount();
  for (let count = 0; count < 2; count += 1) {
    send({ type: 'ready' });
    act(() => bridge.onRenderProcessGone());
  }
  act(() => ref.current!.focus({ showKeyboard: true }));
  send({ type: 'ready' });
  send(voiceSelection(page.id));
  expect(bridge.showKeyboard).toHaveBeenCalledExactlyOnceWith(42);
});

it('opens the collapsed composer instead of focusing it on a short press', () => {
  const composerCollapsedPress = vi.fn();
  const focus = vi.fn();
  pageCallback('onShortPress', { composerCollapsedPress, composerInputRef: { current: { focus } } })();
  expect(composerCollapsedPress).toHaveBeenCalledOnce();
  expect(focus).not.toHaveBeenCalled();
});

it.each(['blur', 'web-blur', 'replaced', 'background', 'terminated', 'hidden', 'readonly', 'old-build', 'ios'] as const)(
  'does not open the keyboard for a composer tap after %s', reason => {
    Platform.OS = reason === 'ios' ? 'ios' : 'android';
    bridge.composerAvailable = reason !== 'old-build';
    const { ref, page, send } = mount(reason === 'hidden', {}, reason !== 'readonly');
    send({ type: 'ready' });
    act(() => ref.current!.focus({ showKeyboard: true }));
    if (reason === 'blur') act(() => ref.current!.blur());
    if (reason === 'web-blur') send({ type: 'blur' });
    if (reason === 'replaced') act(() => ref.current!.applyDocumentAndSetSelection(textComposerDocument('other'), 5));
    if (reason === 'background') { appState('background'); appState('active'); }
    if (reason === 'terminated') act(() => bridge.onRenderProcessGone());
    send(voiceSelection(page.id));
    expect(bridge.showKeyboard).not.toHaveBeenCalled();
  },
);

it('does not request the Android keyboard on ordinary focus or silent dictation restore', () => {
  Platform.OS = 'android';
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  act(() => ref.current!.applyDocumentAndFocusSelection(textComposerDocument('focus'), 5));
  send(voiceSelection(page.id));
  act(() => ref.current!.applyDocumentAndSetSelection(textComposerDocument('quiet'), 5));
  send(voiceSelection(page.id));
  act(() => ref.current!.focus());
  send(voiceSelection(page.id));
  expect(bridge.showKeyboard).not.toHaveBeenCalled();
});

it('recovers a terminated initial load but does not probe the replacement before ready', () => {
  vi.useFakeTimers();
  const { page, send } = mount();
  act(() => bridge.onContentProcessDidTerminate());
  expect(bridge.mounts).toBe(2);
  appState('background'); appState('active');
  act(() => vi.advanceTimersByTime(10000));
  expect(page.ping).not.toHaveBeenCalled();
  expect(bridge.mounts).toBe(2);
  send({ type: 'ready' });
  appState('background'); appState('active');
  expect(page.ping).toHaveBeenCalledTimes(1);
});

it('leaves a healthy editor and its focus untouched on foreground', () => {
  vi.useFakeTimers();
  const { page, send } = mount();
  send({ type: 'ready' });
  page.applyDocument.mockClear();
  appState('background'); appState('active');
  act(() => vi.advanceTimersByTime(5000));
  expect(page.ping).toHaveBeenCalledTimes(1);
  expect(bridge.mounts).toBe(1);
  expect(page.applyDocument).not.toHaveBeenCalled();
  expect(page.focus).not.toHaveBeenCalled();
});

it('rebuilds an unresponsive editor once, and cancels probes in background or on unmount', () => {
  vi.useFakeTimers();
  const { page, send } = mount();
  send({ type: 'ready' }); page.ping.mockImplementation(() => {});
  appState('background'); appState('active');
  appState('background');
  act(() => vi.advanceTimersByTime(5000));
  expect(bridge.mounts).toBe(1);
  appState('active');
  act(() => vi.advanceTimersByTime(3000));
  expect(bridge.mounts).toBe(2);
  act(() => vi.advanceTimersByTime(60000));
  expect(bridge.mounts).toBe(2);
  appState('background'); appState('active');
  act(() => root?.unmount()); root = undefined;
  expect(vi.getTimerCount()).toBe(0);
});

it('defers background termination recovery and ignores callbacks from the terminated editor', () => {
  const { page, send, onChangeDocument } = mount(true);
  send({ type: 'ready' });
  appState('background');
  act(() => bridge.onContentProcessDidTerminate());
  expect(bridge.mounts).toBe(1);
  send({ type: 'change', documentId: page.id, document: textComposerDocument('late') });
  expect(onChangeDocument).not.toHaveBeenCalled();
  appState('active');
  expect(bridge.mounts).toBe(2);
  send({ type: 'ready' });
  expect(page.focus).not.toHaveBeenCalled();
});

it('bounds repeated crashes until the next foreground transition', () => {
  const { send } = mount();
  send({ type: 'ready' });
  act(() => bridge.onContentProcessDidTerminate());
  send({ type: 'ready' });
  act(() => bridge.onContentProcessDidTerminate());
  expect(bridge.mounts).toBe(2);
  appState('background'); appState('active');
  expect(bridge.mounts).toBe(3);
});

it.each([['ios', 'touch'], ['ios', 'focus'], ['android', 'touch'], ['android', 'focus']] as const)('lets an explicit %s %s recover after the automatic crash budget is exhausted', (platform, action) => {
  Platform.OS = platform;
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  const draft = textComposerDocument('draft kept across repeated crashes');
  send({ type: 'change', documentId: page.id, document: draft });
  act(() => bridge.onContentProcessDidTerminate());
  send({ type: 'ready' });
  act(() => bridge.onContentProcessDidTerminate());
  expect(bridge.mounts).toBe(2);
  expect(page.focus).not.toHaveBeenCalled();

  act(() => action === 'touch' ? bridge.onTouchStart() : ref.current?.focus());
  expect(bridge.mounts).toBe(3);
  act(() => { bridge.onTouchStart(); bridge.onTouchStart(); });
  expect(bridge.mounts).toBe(3);
  send({ type: 'ready' });
  expect(page.document).toEqual(draft);
  expect(page.focus).toHaveBeenCalledTimes(1);
  expect(bridge.requestFocus).toHaveBeenCalledTimes(platform === 'android' ? 1 : 0);
});

it.each([[true, true], [false, false]])('does not recover on touch when hidden=%s and editable=%s', (hidden, editable) => {
  const { page, send } = mount(hidden, {}, editable);
  send({ type: 'ready' });
  act(() => bridge.onContentProcessDidTerminate());
  send({ type: 'ready' });
  act(() => bridge.onContentProcessDidTerminate());
  act(() => bridge.onTouchStart());
  expect(bridge.mounts).toBe(2);
  expect(page.focus).not.toHaveBeenCalled();
});

it('does not let an old pong or duplicate active event cancel the current probe', () => {
  vi.useFakeTimers();
  const { page, send } = mount();
  send({ type: 'ready' }); page.ping.mockImplementation(() => {});
  appState('background'); appState('active');
  const oldId = page.ping.mock.lastCall![0];
  appState('background'); appState('active'); appState('active');
  send({ type: 'pong', id: oldId });
  act(() => vi.advanceTimersByTime(3000));
  expect(bridge.mounts).toBe(2);
});

it('settles interrupted paste placeholders and drops late clipboard results', async () => {
  const { send, onPasteImagesLoadFailed } = mount(false, { onPasteImages: vi.fn(), onPasteImagesLoading: vi.fn() });
  send({ type: 'ready' });
  let resolveClipboard!: (value: string) => void;
  bridge.clipboard.mockReturnValue(new Promise(resolve => { resolveClipboard = resolve; }));
  send({ type: 'paste-text-request', requestId: 'old' });
  send({ type: 'paste-images-start', requestId: 'images', count: 2 });
  act(() => bridge.onContentProcessDidTerminate());
  expect(onPasteImagesLoadFailed).toHaveBeenCalledTimes(1);
  send({ type: 'ready' }); bridge.inject.mockClear();
  await act(async () => resolveClipboard('late text'));
  expect(bridge.inject).not.toHaveBeenCalled();
});

it.each(['text', 'empty', 'failure'])('settles a native clipboard fallback with %s', async (result) => {
  const { send, page } = mount();
  const commit = vi.fn();
  Object.assign(page, { commitPaste: commit });
  send({ type: 'ready' });
  if (result === 'failure') bridge.clipboard.mockRejectedValueOnce(new Error('clipboard unavailable'));
  else bridge.clipboard.mockResolvedValueOnce(result === 'text' ? 'pasted text' : '');
  await act(async () => send({ type: 'paste-text-request', requestId: 'clipboard' }));
  expect(commit).toHaveBeenCalledExactlyOnceWith('clipboard', result === 'text' ? [{ type: 'text', text: 'pasted text' }] : []);
});

it('retains structural endpoints when only a zero-width quote is selected', () => {
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  send({ type: 'change', documentId: page.id, document: {
    version: 1, nodes: [{ type: 'quote', quote: { text: 'selected quote' } }],
  } });
  send({ type: 'selection', documentId: page.id, before: { textLength: 0, atomCount: 0 }, through: { textLength: 0, atomCount: 1 } });
  expect(ref.current?.getSelection('')).toEqual({ start: 0, end: 0, atomRange: { start: 0, end: 1 } });
  send({ type: 'change', documentId: page.id, document: textComposerDocument('') });
  expect(ref.current?.getSelection('')).toEqual({ start: 0, end: 0 });
});

it('keeps pending caret intent on first ready but does not replay it on reload', () => {
  const { ref, page, send } = mount();
  act(() => ref.current?.applyDocumentAndFocusSelection(textComposerDocument('inserted suffix'), 8));
  send({ type: 'ready' });
  expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([true, { nodeIndex: 0, offset: 8 }]);
  send({ type: 'ready' });
  expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([false, null]);
});

it('applies the final dictation document without focusing and keeps the remembered caret', () => {
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  act(() => ref.current?.rememberSelection('voice suffix', { start: 5, end: 5 }));
  act(() => ref.current?.applyDocumentAndSetSelection(textComposerDocument('voice suffix'), 5));
  expect(page.document).toEqual(textComposerDocument('voice suffix'));
  expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([false, { nodeIndex: 0, offset: 5 }]);
  expect(page.focus).not.toHaveBeenCalled();
  expect(ref.current?.getSelection('voice suffix')).toEqual({ start: 5, end: 5 });
});

it('moves the caret past an appended quote without focusing the web editor', () => {
  const { ref, page, send } = mount();
  send({ type: 'ready' });
  const document: ComposerDocument = { version: 1, nodes: [{ type: 'text', text: 'draft' }, { type: 'quote', quote: { text: 'quoted' } }] };
  act(() => ref.current?.applyDocumentAndSetSelectionToEnd(document, { focus: false }));
  expect(page.document).toEqual(document);
  expect(page.applyDocument.mock.lastCall?.slice(1, 3)).toEqual([false, { nodeIndex: 2, offset: 0 }]);
  expect(page.focus).not.toHaveBeenCalled();
});

it('restores a hidden dictation draft without focusing or losing its saved insertion end', () => {
  const { ref, page, send } = mount(true);
  send({ type: 'ready' });
  send({ type: 'change', documentId: page.id, document: textComposerDocument('voice suffix') });
  act(() => ref.current?.rememberSelection('voice suffix', { start: 5, end: 5 }));
  send({ type: 'ready' });
  expect(page.document).toEqual(textComposerDocument('voice suffix'));
  expect(page.applyDocument.mock.lastCall?.[1]).toBe(false);
  expect(page.focus).not.toHaveBeenCalled();
  send({ type: 'selection', documentId: page.id, before: { textLength: 0, atomCount: 0 }, through: { textLength: 0, atomCount: 0 } });
  expect(ref.current?.getSelection('voice suffix')).toEqual({ start: 5, end: 5 });
});

it.each([false, true])('keeps image paste behind the sending lock while text remains editable (sending=%s)', async (sending) => {
  bridge.writeImage.mockResolvedValue(undefined);
  bridge.deleteImage.mockResolvedValue(undefined);
  const addAttachments = vi.fn();
  const beginPlaceholders = vi.fn();
  const pasteHandlers = pageCallback('composerImagePasteHandlers', {
    sending, onPasteImages: addAttachments,
    beginPastePlaceholders: beginPlaceholders, failPastePlaceholders: vi.fn(),
  })();
  const { send, page, onChangeDocument } = mount(false, pasteHandlers);
  send({ type: 'ready' });
  const nextDraft = textComposerDocument('next draft while sending');
  send({ type: 'change', documentId: page.id, document: nextDraft });
  expect(onChangeDocument).toHaveBeenLastCalledWith(nextDraft);
  send({ type: 'paste-images-start', requestId: 'next-image', count: 1 });
  await act(async () => {
    send({ type: 'paste-image', requestId: 'next-image', index: 0, mimeType: 'image/png', name: 'next.png', base64: 'eA==' });
  });
  if (sending) {
    expect(beginPlaceholders).not.toHaveBeenCalled();
    expect(addAttachments).not.toHaveBeenCalled();
    expect(bridge.deleteImage).toHaveBeenCalled();
  } else {
    expect(beginPlaceholders).toHaveBeenCalledWith(1);
    expect(addAttachments).toHaveBeenCalledWith([expect.stringContaining('file:///cache/')]);
  }
});

it.each([true, false])('keeps the image batch acceptance from its start across a send transition (accepted=%s)', async (accepted) => {
  bridge.writeImage.mockResolvedValue(undefined);
  bridge.deleteImage.mockResolvedValue(undefined);
  const addAttachments = vi.fn();
  const beginPlaceholders = vi.fn();
  const handlers = (sending: boolean) => pageCallback('composerImagePasteHandlers', {
    sending, onPasteImages: addAttachments,
    beginPastePlaceholders: beginPlaceholders, failPastePlaceholders: vi.fn(),
  })();
  const { send, renderPasteHandlers, onPasteImagesLoadFailed } = mount(false, handlers(!accepted));
  send({ type: 'ready' });
  send({ type: 'paste-images-start', requestId: 'before-send', count: 1 });
  renderPasteHandlers(handlers(accepted));
  await act(async () => {
    send({ type: 'paste-image', requestId: 'before-send', index: 0, mimeType: 'image/png', name: 'before.png', base64: 'eA==' });
  });
  if (accepted) {
    expect(beginPlaceholders).toHaveBeenCalledExactlyOnceWith(1);
    expect(addAttachments).toHaveBeenCalledExactlyOnceWith([expect.stringContaining('file:///cache/')]);
    expect(bridge.deleteImage).not.toHaveBeenCalled();
  } else {
    expect(beginPlaceholders).not.toHaveBeenCalled();
    expect(addAttachments).not.toHaveBeenCalled();
    expect(bridge.deleteImage).toHaveBeenCalled();
  }
  expect(onPasteImagesLoadFailed).not.toHaveBeenCalled();
});

it.each(['empty', 'follow-up', 'not-cleared', 'cancelled'] as const)('preserves queue-save failure drafts without duplicate recovery (%s)', (scenario) => {
  const submitted: ComposerDocument = { version: 1, nodes: [
    { type: 'text', text: 'submitted change' }, { type: 'quote', quote: { text: 'submitted quote' } },
  ] };
  const later: ComposerDocument = scenario === 'follow-up'
    ? { version: 1, nodes: [{ type: 'text', text: 'later text' }, { type: 'quote', quote: { text: 'later quote' } }] }
    : textComposerDocument(scenario === 'empty' ? '' : 'current draft');
  const { ref, page, send, renderDocument, onChangeDocument } = mount();
  send({ type: 'ready' });
  renderDocument(later);
  const oldId = page.id;
  const source = createComposerDraftSource(later);
  const composerDocumentRef = { current: later };
  const saveComposerDocumentDraft = vi.fn();
  const applyComposerDocument = pageCallback('applyComposerDocument', {
    composerDocumentRef, draftRef: { current: '' }, pendingSkillSelectionRef: { current: null },
    composerDocumentProjectedText, composerDraftSource: source, sessionId: 'task',
    voiceDictionaryLearningTrackerRef: { current: null }, saveComposerDocumentDraft, saveComposerDraft: vi.fn(),
    resolveComposerDraftSyncAction,
    sendInFlightRef: { current: false }, syncedComposerDraftRef: { current: null },
    ...voiceDictationBindings(),
  });
  const editing = { clientId: 'queue-1' };
  const restore = pageCallback('restoreDraftAfterFailure', {
    independent: false, documentBeforeSend: submitted, documentAfterOptimisticClear: textComposerDocument(''),
    queueEditAtSendStart: editing,
    queueEditingRef: { current: scenario === 'cancelled' ? null : editing },
    directDraftCleared: scenario !== 'not-cleared', queueEditDraftRestored: false,
    composerDocumentRef, composerInputRef: ref, composerDocumentsEqual, composerDocumentHasContent,
    composerDocumentProjectedText, normalizeComposerDocument, applyComposerDocument,
    ...voiceDictationBindings(), voiceDictationAtSend: false, voiceDictationScopeAtSend: 'task',
  });
  act(() => { restore(); restore(); });
  const restored = source.getSnapshot().document;
  expect(composerDocumentRef.current).toEqual(restored);
  if (scenario === 'empty' || scenario === 'follow-up') {
    expect(composerDocumentProjectedText(restored)).toBe(scenario === 'empty' ? 'submitted change' : 'submitted change\n\nlater text');
    expect(composerDocumentQuotes(restored).map((quote) => quote.text)).toEqual(scenario === 'empty' ? ['submitted quote'] : ['submitted quote', 'later quote']);
  } else {
    expect(restored).toEqual(later);
  }
  if (scenario === 'cancelled') {
    expect(saveComposerDocumentDraft).not.toHaveBeenCalled();
  } else {
    expect(saveComposerDocumentDraft).toHaveBeenCalledExactlyOnceWith('task', restored, undefined);
    expect(page.document).toEqual(restored);
    if (scenario !== 'not-cleared') {
      send({ type: 'change', documentId: oldId, document: later });
      expect(onChangeDocument).not.toHaveBeenCalled();
    }
  }
});

it('dismisses the new-task keyboard on Send before async preparation finishes', async () => {
  const blur = vi.fn();
  const dismiss = vi.fn();
  const setComposerVoiceHoldArmed = vi.fn();
  let finishPreparation!: () => void;
  const preparationPromise = new Promise<void>((resolve) => {
    finishPreparation = resolve;
  });
  const createMessageSession = pageCallback('createMessageSession', {
    ...voiceDictationBindings(),
    leaveForeignOutboxRecovery: () => false,
    creatingRef: { current: false },
    mainCheckoutBusyRef: { current: false },
    voicePermissionRequestInFlightRef: { current: false },
    voiceStartupInFlightRef: { current: false },
    voiceStopInFlightRef: { current: false },
    voiceIsProcessing: false,
    selectedDeviceId: 'd1',
    selectedDeviceRef: { current: 'd1' },
    runtimePendingRef: { current: false },
    pluginEnginePick: null,
    pluginEngineChoice: null,
    recoveredPluginRouteId: null,
    recoveredPluginEffort: null,
    recoveredPluginPermissionMode: null,
    capabilities: {},
    remoteAgentPick: null,
    effectiveModelGroupId: null,
    activeDraftSourceRouteId: null,
    planModeCapability: true,
    deviceProvidersRef: { current: { ready: false } },
    draft: { agentKind: 'claude', model: 'm1', providerId: 'p1', permissionMode: 'ask', firstMessage: '看图' },
    prepareWorktreeCreateIntent: () => ({ applicable: false, enabled: false, eligibility: { status: 'ineligible' } }),
    setCreateStartedAt: vi.fn(),
    setCreatePhase: vi.fn(),
    setCreating: vi.fn(),
    setError: vi.fn(),
    setComposerVoiceHoldArmed,
    firstMessageRef: { current: '' },
    firstMessageInputRef: { current: { blur } },
    Keyboard: { dismiss },
    auth: { user: { id: 'u1' } },
    getMobileAuthOwner: () => ({ accountKey: 'a1' }),
    captureNewSessionOwner: () => ({ isCurrentOwner: () => true, worktreeAccountId: 'u1' }),
    applyPluginEnginePick: (value: unknown) => value,
    applyRemoteAgentPick: (value: unknown) => value,
    getSelfHostedRelayRouteGeneration: () => 1,
    createMobileMakerTransport: () => ({}),
    invoke: vi.fn(),
    flushRecoveredDraft: () => Promise.resolve(),
    voiceRecordingActiveRef: { current: false },
    voiceState: 'idle',
    waitForPastePlaceholdersSettled: () => preparationPromise,
    navigation: { isFocused: () => false },
    retractSubmittedDialogueCreation: vi.fn(),
    outboxRecoveryRef: { current: null },
  });
  const running = createMessageSession();
  await Promise.resolve();
  expect(setComposerVoiceHoldArmed).toHaveBeenCalledWith(false);
  expect(blur).toHaveBeenCalledOnce();
  expect(dismiss).toHaveBeenCalledOnce();
  finishPreparation();
  await running;
});

function newMessageHarness(overrides: Record<string, unknown> = {}) {
  const noop = () => undefined;
  const ref = <T,>(current: T) => ({ current });
  const persistNewSessionCreationDraft = vi.fn(async ({ record }: { record: DurableOutboxRecord }) => record);
  const replaceCreatedSessionRoute = vi.fn();
  const setError = vi.fn();
  const startNewSessionCreation = vi.fn<(params: NewSessionCreationParams) => void>();
  const bindings = {
    ...voiceDictationBindings(), AbortController, setError, persistNewSessionCreationDraft, replaceCreatedSessionRoute,
    buildOutboxItem, trackLateVoiceRefinement, retractSubmittedDialogueCreation: noop, newSessionErrorFromSubmit: String,
    leaveForeignOutboxRecovery: () => false, creatingRef: ref(false), mainCheckoutBusyRef: ref(false),
    voicePermissionRequestInFlightRef: ref(false), voiceStartupInFlightRef: ref(false), voiceStopInFlightRef: ref(false),
    voiceRecordingActiveRef: ref(false), voiceIsProcessing: false, voiceState: 'idle',
    selectedDeviceId: 'd1', selectedDeviceName: 'Mac', selectedDeviceRef: ref('d1'), runtimePendingRef: ref(false),
    pluginEnginePick: null, pluginEngineChoice: null, recoveredPluginRouteId: null, remoteAgentPick: null,
    capabilities: { supportsModelRouteRequiresRouted: true },
    effectiveModelGroupId: null, effectiveModelGroupName: null,
    mobileSourceRouteForModel, attachedSourceRouteChoice: null, hostModelGroupsPayload: null, sourcePinned: false,
    basePillModelSummary: 'B', catalogModelName: null, remoteAgentModelName: null,
    planModeCapability: false, planModeDraftOn: false, collabDraft: null, deviceProvidersRef: ref({ ready: false }),
    getCachedDeviceProviders: () => null,
    draft: { agentKind: 'claude', model: '', permissionMode: 'ask', workspaceKind: 'dialogue', workingDir: '' },
    prepareWorktreeCreateIntent: () => ({ applicable: false, enabled: false, eligibility: { status: 'ineligible' } }),
    setCreateStartedAt: noop, setCreating: noop, setCreatePhase: noop, setComposerVoiceHoldArmed: noop, setCollabDraft: noop,
    firstMessageRef: ref('spoken words'), firstMessageInputRef: ref(null), Keyboard: { dismiss: noop },
    auth: { user: { id: 'u1' } }, getMobileAuthOwner: () => ({ accountKey: 'a1' }),
    captureNewSessionOwner: () => ({ isCurrentOwner: () => true, worktreeAccountId: 'u1' }),
    applyPluginEnginePick, applyRemoteAgentPick,
    getSelfHostedRelayRouteGeneration: () => 1, createMobileMakerTransport: () => ({}), invoke: noop,
    flushRecoveredDraft: async () => undefined, waitForPastePlaceholdersSettled: async () => undefined,
    navigation: { isFocused: () => true }, router: {}, outboxRecoveryRef: ref(null), attachmentsRef: ref([]), attachmentPreviews: {},
    getUploadPreview: () => [], validateNewSessionDraft: () => null, saveNewSessionPreferences: async () => undefined,
    deviceDisplayName: () => 'Mac', createNewSessionId: () => 'new-task', createOutboxClientId: () => 'new-task-message',
    holdNewSessionCreationDraft: () => noop, incomingShareSlotOrder: () => [], extractMobileSessionReferences: () => [],
    handoffNewSessionAttachments: (_begin: unknown, _signal: unknown, save: (sources: unknown[]) => unknown) => save([]),
    beginOutboxAttachmentHandoff: noop, getUploadedSource: noop, releaseUploadedSources: noop,
    sessionFromCreateResult: () => ({}), outboxItemAttachments: () => [],
    remoteSessionStore: { getSessionDeviceId: noop, upsertDeviceSession: noop }, noteLocalSend: noop,
    beginNewSessionBackgroundDelivery: () => noop, holdBackgroundConnection: noop, newSessionDraftSyncPaused: true,
    voiceDictionaryLearningTrackerRef: ref(null), composerAnnotationsRef: ref(null), mobileDebugLog: noop,
    ...overrides,
  };
  const recoveredPluginEngineRoute = pageCallback('recoveredPluginEngineRoute', bindings)();
  const activeDraftSourceRoute = pageCallback('activeDraftSourceRoute', { ...bindings, recoveredPluginEngineRoute })();
  const recoveredPluginEffort = !bindings.pluginEnginePick && recoveredPluginEngineRoute
    ? (bindings.pluginEngineChoice as { selection?: { effort?: string | null } } | null)?.selection?.effort || null
    : null;
  const recoveredPluginPermissionMode = !bindings.pluginEnginePick && recoveredPluginEngineRoute
    ? (bindings.pluginEngineChoice as { permissionMode?: string | null } | null)?.permissionMode || null
    : null;
  const createMessageSession = pageCallback('createMessageSession', {
    ...bindings, activeDraftSourceRoute, activeDraftSourceRouteId: activeDraftSourceRoute?.id ?? null, recoveredPluginEffort, recoveredPluginPermissionMode,
    recoveredPluginRouteId: !bindings.pluginEnginePick && !bindings.effectiveModelGroupId
      ? recoveredPluginEngineRoute?.id ?? null : null,
    startNewSessionCreation, worktreeCanDefer: false, isWorktreeCreateIntentCurrent: () => true, runtimeOptions: {}, prePlanPermissionModeRef: ref(null),
    t: (key: string) => key, setDraft: noop, resolveWorktreeCreateErrorKey: noop, getDeviceProvidersGen: () => 0,
    resolveSubmitGuardCatalog, reconcileNewSessionSubmitDraft, targetAgentHasFast: () => false, agentAuthGateHint: noop,
    getConnectionEpoch: noop, openLink: noop, subscribe: noop, deviceLinkStatus: 'online', getPresenceAvailability: () => true,
    prepareNewSessionCreation: async () => ({
      sessionId: 'new-task', deviceIdSnapshot: 'd1', firstMessageClientId: 'new-task-message', abortIfDeviceSwitched: async () => false,
    }),
  });
  return { createMessageSession, setError, persistNewSessionCreationDraft, startNewSessionCreation, replaceCreatedSessionRoute };
}

const sourceRouteA = {
  id: 'src:pool:A', name: 'A', parent: { id: 'pool', name: 'Pool' },
  candidates: [{ agentKind: 'pi', providerId: 'p', model: 'A' }],
};

function routedMessage(overrides: Record<string, unknown> = {}) {
  return newMessageHarness({
    draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'B' }),
    attachedSourceRouteChoice: { controlledDeviceId: 'd1', id: sourceRouteA.id },
    hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [sourceRouteA] },
    ...overrides,
  });
}

it('hands only the displayed model to direct creation when the saved route belongs to another model', async () => {
  const h = routedMessage({ draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'B', permissionMode: 'plan' }) });
  await h.createMessageSession();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(null);
  expect(h.startNewSessionCreation).toHaveBeenCalledOnce();
  const params = h.startNewSessionCreation.mock.calls[0]![0];
  expect(params.resolveModelRoute).toBeUndefined();
  expect(buildRemoteCreateSessionOptions(params.draft)).toMatchObject({ agentKind: 'pi', providerId: 'p', model: 'B' });
});

it.each([
  ['different model', {}, 'B', undefined],
  ['matching implicit route', { hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [sourceRouteA, {
    ...sourceRouteA, id: 'src:pool:B', name: 'B', candidates: [{ agentKind: 'pi', providerId: 'p', model: 'B' }],
  }] } }, 'B', 'src:pool:B'],
  ['matching model', { draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'A' }) }, 'A', sourceRouteA.id],
  ['attachment from another host', {
    draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'A' }),
    attachedSourceRouteChoice: { controlledDeviceId: 'd2', id: sourceRouteA.id },
    hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [{ ...sourceRouteA, hidden: true }] },
  }, 'A', undefined],
  ['pinned source', { draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'A' }), sourcePinned: true }, 'A', undefined],
  ['plugin over a matching built-in draft', {
    draft: newSessionDraft({ agentKind: 'pi', providerId: 'p', model: 'A' }),
    pluginEnginePick: { providerId: 'acp-plugin:demo', model: 'B', permissionMode: 'ask', effort: '' },
  }, 'B', undefined],
] as const)('persists the effective route with the new task (%s)', async (_label, overrides, model, routeId) => {
  const h = routedMessage(overrides);
  await h.createMessageSession();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(null);
  expect(h.persistNewSessionCreationDraft).toHaveBeenCalledOnce();
  const creation = h.persistNewSessionCreationDraft.mock.calls[0]![0].record.creation!;
  expect(creation.modelRoute?.routeId).toBe(routeId);
  expect(buildRemoteCreateSessionOptions(creation.draft).model).toBe(model);
});

it('carries a retained recovered plugin route into submission', async () => {
  const pluginRoute = {
    id: 'src:plugin:M', name: 'Plugin', parent: { id: 'plugin', name: 'Plugin' },
    candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:demo', model: 'M', agentDeviceId: 'peer-1' }],
  };
  const h = routedMessage({
    draft: newSessionDraft({ agentKind: 'codex', providerId: 'openai', model: 'old-model', permissionMode: 'bypassPermissions' }),
    pluginEnginePick: null,
    pluginEngineChoice: { controlledDeviceId: 'd1', permissionMode: 'ask', selection: { providerId: 'acp-plugin:demo', modelId: 'M', deviceId: 'peer-1', effort: 'high' } },
    hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [pluginRoute] },
  });
  await h.createMessageSession();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(null);
  const creation = h.persistNewSessionCreationDraft.mock.calls[0]![0].record.creation!;
  expect(creation.modelRoute).toMatchObject({ routeId: pluginRoute.id, isSourceRoute: true, requiresRouted: true });
  expect(creation.draft.effort).toBe('high');
  expect(creation.draft.permissionMode).toBe('ask');
});

it('keeps the legacy Plan intent on a recovered plugin route instead of restoring its old permission', async () => {
  const pluginRoute = {
    id: 'src:plugin:M', name: 'Plugin', parent: { id: 'plugin', name: 'Plugin' },
    candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:demo', model: 'M', agentDeviceId: 'peer-1' }],
  };
  const h = routedMessage({
    draft: newSessionDraft({ agentKind: 'codex', providerId: 'openai', model: 'old-model', permissionMode: 'plan' }),
    pluginEnginePick: null,
    pluginEngineChoice: { controlledDeviceId: 'd1', permissionMode: 'bypassPermissions', selection: { providerId: 'acp-plugin:demo', modelId: 'M', deviceId: 'peer-1', effort: 'high' } },
    hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [pluginRoute] },
    capabilities: {},
  });
  await h.createMessageSession();
  expect(h.persistNewSessionCreationDraft).not.toHaveBeenCalled();
  expect(h.startNewSessionCreation).toHaveBeenCalledOnce();
  expect(h.startNewSessionCreation.mock.calls[0]![0].draft.permissionMode).toBe('plan');
});

it('accepts create validation for a recovered plugin route without a built-in model', async () => {
  const pluginRoute = {
    id: 'src:plugin:M', name: 'Plugin', parent: { id: 'plugin', name: 'Plugin' },
    candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:demo', model: 'M', agentDeviceId: 'peer-1' }],
  };
  const draft = newSessionDraft({ agentKind: 'codex', providerId: 'openai', model: '', workspaceKind: 'dialogue' });
  const routeBindings = {
    draft,
    pluginEnginePick: null,
    effectiveModelGroupId: null,
    effectiveModelGroupName: null,
    modelGroupDraftEffort: null,
    recoveredPluginRouteId: pluginRoute.id,
    activeDraftSourceRoute: pluginRoute,
    applyPluginEnginePick,
  };
  const selectedDraft = pageCallback('selectedDraft', routeBindings)();
  expect(validateNewSessionDraft({ ...selectedDraft, firstMessage: 'run' }, {})).toBeNull();
  const h = routedMessage({
    draft,
    pluginEnginePick: null,
    pluginEngineChoice: { controlledDeviceId: 'd1', permissionMode: 'ask', selection: { providerId: 'acp-plugin:demo', modelId: 'M', deviceId: 'peer-1', effort: 'high' } },
    hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [pluginRoute] },
    validateNewSessionDraft,
  });
  await h.createMessageSession();
  expect(h.setError).toHaveBeenCalledExactlyOnceWith(null);
  expect(h.persistNewSessionCreationDraft).toHaveBeenCalledOnce();
  const creation = h.persistNewSessionCreationDraft.mock.calls[0]![0].record.creation!;
  expect(creation.modelRoute).toMatchObject({ routeId: pluginRoute.id, isSourceRoute: true, requiresRouted: true });
});

it('resolves a recovered plugin route locally when the host does not enforce requiresRouted', async () => {
  const pluginRoute = {
    id: 'src:plugin:M', name: 'Plugin', parent: { id: 'plugin', name: 'Plugin' },
    candidates: [{ agentKind: 'acp', providerId: 'acp-plugin:demo', model: 'M', agentDeviceId: 'peer-1' }],
  };
  const h = routedMessage({
    draft: newSessionDraft({ agentKind: 'codex', providerId: 'openai', model: 'old-model' }),
    pluginEnginePick: null,
    pluginEngineChoice: { controlledDeviceId: 'd1', permissionMode: 'ask', selection: { providerId: 'acp-plugin:demo', modelId: 'M', deviceId: 'peer-1', effort: 'high' } },
    hostModelGroupsPayload: { sourceRoutes: [], expandedRoutes: [pluginRoute] },
    capabilities: {},
  });
  await h.createMessageSession();
  expect(h.persistNewSessionCreationDraft).not.toHaveBeenCalled();
  expect(h.startNewSessionCreation).toHaveBeenCalledOnce();
  expect(h.startNewSessionCreation.mock.calls[0]![0].draft.effort).toBe('high');
  expect(h.startNewSessionCreation.mock.calls[0]![0].draft.permissionMode).toBe('ask');
});

it('keeps the polished words and the bubble already on screen when a new task is saved', async () => {
  const { createMessageSession, setError, persistNewSessionCreationDraft, replaceCreatedSessionRoute } = newMessageHarness();
  const refinedText = Promise.resolve('Polished words');
  await createMessageSession({ submittedText: 'spoken words', refinedText }, 'voice-bubble');
  expect(setError).toHaveBeenCalledExactlyOnceWith(null);
  expect(replaceCreatedSessionRoute).toHaveBeenCalledOnce();
  const saved = persistNewSessionCreationDraft.mock.calls[0]![0].record;
  expect(saved.creation?.draft.firstMessage).toBe('spoken words');
  expect(lateVoiceRefinementPatch(saved)).toMatchObject({
    item: { clientId: 'voice-bubble', text: 'Polished words' }, creation: { draft: { firstMessage: 'Polished words' } },
  });
});

it.each(['ios-native', 'android-webview', 'message-edit-resend'] as const)('only dismisses the task keyboard on the original Send before outbox handoff (%s)', async (editorKind) => {
  const dismiss = vi.fn();
  const nativeBlur = vi.fn();
  const setComposerVoiceHoldArmed = vi.fn();
  const doc = textComposerDocument('发送测试');
  let composerInputRef: { current: { blur(): void; flushDocument?: (isCurrent?: () => boolean) => Promise<ComposerDocument> } | null };
  let webPage: ReturnType<typeof mount>['page'] | null = null;
  let webSend: ReturnType<typeof mount>['send'] | null = null;
  if (editorKind === 'android-webview') {
    Platform.OS = 'android';
    const mounted = mount();
    mounted.send({ type: 'ready' });
    mounted.page.document = doc;
    mounted.page.snapshot.mockImplementation(() => {});
    composerInputRef = mounted.ref;
    webPage = mounted.page;
    webSend = mounted.send;
  } else {
    composerInputRef = { current: { blur: nativeBlur } };
  }
  let finishHandoff!: () => void;
  const handoffPromise = new Promise<never>((_resolve, reject) => {
    finishHandoff = () => reject(new Error('abort-after-check'));
  });
  const currentSession = { id: 's1', workingDir: '/repo', permissionMode: 'ask', planModeEnabled: false };
  const taskAutoArchive = createGhostCardTaskAutoArchive();
  taskAutoArchive.enable(currentSession.id);
  taskAutoArchive.setArmed(currentSession.id, 'card', true);
  const sendFn = pageCallback('send', {
    ...voiceDictationBindings(),
    getCurrentMobileOutboxRecords: () => [],
    hasUncreatedHostSession,
    messageEditSubmittingRef: { current: editorKind === 'message-edit-resend' },
    composerDraftHydrated: true,
    voiceState: 'idle',
    messageEditingRef: { current: null },
    sendInFlightRef: { current: false },
    sending: false,
    setSending: vi.fn(),
    remoteSessionStore: { acquireSessionMessageWork: () => ({ release: () => {} }) },
    params: {}, readRouteParam: () => undefined,
    sessionId: 's1',
    taskAutoArchive,
    deviceId: 'd1',
    deviceIdRef: { current: 'd1' },
    outboxSessionAliveRef: { current: 's1' },
    getMobileAuthOwner: () => ({ accountKey: 'a1' }),
    isMobileAuthOwnerCurrent: () => true,
    beginSendHandoff: () => () => false,
    Alert: { alert: vi.fn() },
    t: (key: string) => key,
    composerInputRef,
    queueEditingRef: { current: null },
    slashCommandsRef: { current: [] },
    composerDocumentRef: { current: editorKind === 'message-edit-resend' ? textComposerDocument('等待回退时的新输入') : doc },
    composerDocumentProjectedText,
    serializeComposerDocument: (value: ComposerDocument) => ({
      text: composerDocumentProjectedText(value), quotesEncoded: false, agentReferences: [], pastedTextRanges: [], slashCommandRanges: [],
    }),
    canUseComposer: true,
    status: 'online',
    holdBackgroundConnection: vi.fn(() => vi.fn()),
    beginBackgroundWork: vi.fn(),
    beginOutboxBackgroundSend: vi.fn(() => vi.fn()),
    attachments: [],
    attachmentsRef: { current: [] },
    pendingUploads: [{ localId: 'u1' }],
    getPendingUploadCount: () => 1,
    currentSession,
    readSessionRowNow: () => currentSession,
    outboxConnectionBlockedNow: () => false,
    outboxDispatchBlockedNow: () => false,
    invalidateHistoryRecoveryNavigation: vi.fn(),
    setError: vi.fn(),
    setComposerVoiceHoldArmed,
    Keyboard: { dismiss },
    getPendingCompanionReplyQuote: () => null,
    pendingReplyScope: 's1',
    parseMobileLocalSystemCommand: () => null,
    parseMobileDesktopCommand: () => null,
    pendingSkillSelectionRef: { current: null },
    hasPastePlaceholders: () => false,
    canConfigureSessionModel: true,
    blockedSessionModelAtSend: () => null,
    composerDeviceProviders: { retainedCatalog: null, pendingCatalog: null },
    remoteRetainedCatalog: null,
    remotePendingCatalog: null,
    commandNeedsRemoteSession: () => false,
    extractMobileSessionReferences: () => [],
    selectMobileSessionRefsForHydration: () => [],
    runtimeOptions: { planModeSupported: true },
    permissionModeOrAsk: () => 'ask',
    createOutboxClientId: () => 'cid-1',
    outboxRef: { current: [] },
    remoteSessionRunning: true,
    currentTurnStreaming: false,
    dismissPromptRecommendation: vi.fn(),
    emptyComposerDocument: () => textComposerDocument(''),
    composerDocumentsEqual,
    hydrateComposerMessageReferenceBodies: async (value: ComposerDocument) => value,
    resolvePastedSessionLinkLabel: vi.fn(),
    exitQuestionReading: vi.fn(),
    cancelRouteFocusJump: vi.fn(),
    requestMessageListFollowLatest: vi.fn(),
    beginOutboxAttachmentHandoff: () => handoffPromise,
    formatRemoteError: (err: unknown) => String(err),
  });
  const running = editorKind === 'message-edit-resend'
    ? sendFn({ documentOverride: doc, messageEditResend: true })
    : sendFn();
  if (editorKind === 'android-webview') {
    expect(webPage!.blur).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
    const requestId = webPage!.snapshot.mock.lastCall![0];
    webSend!({ type: 'snapshot', requestId, documentId: webPage!.id, document: doc, pendingPaste: false });
  }
  await new Promise((resolve) => setTimeout(resolve, 0));
  if (editorKind === 'message-edit-resend') {
    expect(setComposerVoiceHoldArmed).not.toHaveBeenCalled();
    expect(nativeBlur).not.toHaveBeenCalled();
    expect(dismiss).not.toHaveBeenCalled();
  } else {
    expect(setComposerVoiceHoldArmed).toHaveBeenCalledWith(false);
    if (editorKind === 'android-webview') expect(webPage!.blur).toHaveBeenCalledOnce();
    else expect(nativeBlur).toHaveBeenCalledOnce();
    expect(dismiss).toHaveBeenCalledOnce();
  }
  expect(taskAutoArchive.getState(currentSession.id)).toBe('cancelled');
  finishHandoff();
  await running;
});

it('dispatches only one Android Stop before the busy state commits and allows a later retry', async () => {
  const declarations = new Map<string, ts.VariableStatement>();
  const collect = (node: ts.Node) => {
    if (ts.isVariableStatement(node)) {
      for (const declaration of node.declarationList.declarations) {
        const name = declaration.name.getText(pageSource);
        if (!declarations.has(name)) declarations.set(name, node);
      }
    }
    ts.forEachChild(node, collect);
  };
  collect(pageSource);
  const declaration = (name: string) => {
    const node = declarations.get(name);
    if (!node) throw new Error(`Missing production stop declaration: ${name}`);
    return node;
  };
  const start = declaration('[stopPending, setStopPending]');
  const end = declaration('pendingImagePreview');
  const compiled = ts.transpileModule(`
    ${declaration('RouteActionButton').getText(pageSource)}
    (() => function StopButton() {
      ${declaration('[queueBusy, setQueueBusy]').getText(pageSource)}
      ${declaration('runQueueAction').getText(pageSource)}
      ${pageSource.text.slice(start.getStart(pageSource), end.getStart(pageSource))}
      const composerStopDisabled = queueBusy, composerStopDisabledReason = null, secondaryStop = false, splitComposer = false;
      ${declaration('stopTint').getText(pageSource)}
      ${declaration('renderComposerStopButton').getText(pageSource)}
      return renderComposerStopButton();
    })()
  `, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
  let failStop!: (error: Error) => void;
  const pending = new Promise<boolean>((_, reject) => { failStop = reject; });
  const stop = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(true);
  const setError = vi.fn();
  const target = document.createElement('div');
  root = createRoot(target);
  const sessionId = 'synthetic-task', deviceId = 'synthetic-device';
  const StopButton = runInNewContext(compiled, {
    React: { createElement }, forwardRef, useCallback, useRef, useState, useComposerPressFallback,
    Platform: { OS: 'android' }, makeStyles: () => ({}), useThemedStyles: () => ({}), styles: {},
    colors: {}, iconSize: {}, Square: () => null, ActivityIndicator: () => null,
    COMPOSER_CONTROL_HIT_SLOP: 0, t: (key: string) => key,
    sessionId, deviceId, outboxSessionAliveRef: { current: sessionId }, deviceIdRef: { current: deviceId },
    outboxOwner: {}, isMobileAuthOwnerCurrent: () => true, navigation: { isFocused: () => true },
    remoteStopUnavailable: false, outboxConnectionDispatchBlocked: false, playHaptic: vi.fn(),
    remoteSessionStore: { captureInputProjectionAuthorityEpoch: () => 1 }, applyProjectionIfCurrent: vi.fn(),
    setError, formatRemoteError: (error: Error) => error.message, maker: { input: { stop } },
    captureRemoteInputStop: (input: { stop: typeof stop }, _device: string, id: string, options: unknown) =>
      () => input.stop(id, options),
    Pressable: ({ children, disabled, onPress, testID }: {
      children: ReactNode; disabled: boolean; onPress?: () => void; testID: string;
    }) => createElement('button', { disabled, onClick: onPress, 'data-testid': testID }, children),
  }) as ComponentType;
  act(() => root!.render(createElement(StopButton)));
  const button = () => target.querySelector<HTMLButtonElement>('[data-testid="session.stopButton"]')!;
  act(() => { button().click(); button().click(); });
  expect(stop).toHaveBeenCalledExactlyOnceWith(sessionId, { keepQueue: true, pauseQueue: true });
  expect(button().disabled).toBe(true);
  await act(async () => failStop(new Error('fixture connection interrupted')));
  expect(setError).toHaveBeenLastCalledWith('fixture connection interrupted');
  expect(button().disabled).toBe(false);
  await act(async () => button().click());
  expect(stop).toHaveBeenCalledTimes(2);
});
