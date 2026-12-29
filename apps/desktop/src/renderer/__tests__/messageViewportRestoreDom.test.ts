// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import ts from 'typescript';
import { act, fireEvent, renderHook } from '@testing-library/react';
import { Activity, createElement, useLayoutEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { flushSync } from 'react-dom';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import {
  MessageStream,
  findRestorableViewportItemIdx,
  pickIntersectingChildAnchor,
  readViewportChildAnchorClientId,
  resolveViewportRestoreMessage,
  viewportRestoreNeedsMoreContent,
  type RenderItem,
} from '../components/chat/MessageStream';
import { requestFollowLatest } from '../components/chat/autoFollowIntent';
import * as focusAnimation from '../components/chat/animateFocusScroll';
import * as messageViewport from '../components/chat/useMessageViewport';
import { findRenderItemElement, measureRestoredScrollGeometry, viewportAnchorCorrection } from '../components/chat/messageViewportCompensation';
import { ConfirmDialogProvider } from '../components/ui/confirm-dialog-provider';
import { makerChatStore, type ChatMessage, type HistoryChatMessage } from '../lib/makerChatStore';
import { useSessionMessageNavigation } from '../features/cc-agent/hooks/useSessionMessageNavigation';
import * as history from '../features/cc-agent/lib/sessionHistoryLocation';
import { storedHistoryFixture, storedSubagentHistory } from '../features/cc-agent/lib/__tests__/storedHistoryFixture';
import { toast } from '../lib/toast';
import { requestChatTaskFocus } from '../features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import * as transport from '../lib/makerTransport';
import * as makerChatModule from '../lib/makerChatStore';
import { HistoryViewController, projectHistoryView, resolveHistoryReadingTail } from '@cindy/maker-shared/message-window';
import { clearSessionScroll, invalidateSessionScrollBookmark, readSessionScroll, resetSessionScrollToLatest, saveSessionScroll, shouldRestoreSessionScrollSnapshot } from '../lib/sessionScrollStore';
import { remoteProjectsStore } from '../features/device-link/remoteProjectsStore';
import { dispatchInputDeviceAction } from '../lib/inputDeviceActions';
import { PAGE_TEXT_NAVIGATION_EVENT } from '../lib/pageTextAccess';
import { MessageNavRail } from '../components/chat/MessageNavRail';
import * as prevMessageChip from '../components/chat/PrevMessageJumpChip';
import type { Session } from '../lib/ccAgent.types';

const source = ts.createSourceFile('MessageStream.tsx', readFileSync(
  resolve(__dirname, '../components/chat/MessageStream.tsx'), 'utf8',
), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
const component = source.statements.find((node): node is ts.FunctionDeclaration =>
  ts.isFunctionDeclaration(node) && node.name?.text === 'MessageStream')!;
const names = ['measureViewportTop', 'scrollMessageToViewportTop', 'applyRestore'];
const statements = component.body!.statements.filter(node => ts.isVariableStatement(node) &&
  node.declarationList.declarations.some(d => names.includes(d.name.getText(source))));
if (statements.length !== names.length) throw new Error('Viewport callbacks not found');
const query = source.statements.find(node => ts.isFunctionDeclaration(node) && node.name?.text === 'queryMessageElement')!;
const code = ts.transpileModule([query, ...statements].map(node => node.getText(source)).join('\n') +
  '\nreturn {capture:measureViewportTop,restore:scrollMessageToViewportTop,restoreSnapshot:applyRestore};', {
  compilerOptions: { target: ts.ScriptTarget.ES2022 },
}).outputText;
const activityRestore = component.body!.statements.find(node => ts.isExpressionStatement(node)
  && ts.isCallExpression(node.expression) && node.expression.expression.getText(source) === 'useLayoutEffect'
  && node.expression.arguments[0]?.getText(source).includes('if (activityDeactivatedRef.current)')) as ts.ExpressionStatement;
const activityRestoreCode = ts.transpileModule(
  `return (${(activityRestore.expression as ts.CallExpression).arguments[0].getText(source)});`,
  { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
).outputText;

type ViewportSnapshot = Parameters<typeof resolveViewportRestoreMessage>[1];

function setup(renderItems: RenderItem[] = []) {
  const container = document.createElement('div');
  const items = container.appendChild(document.createElement('div'));
  container.scrollTop = 100;
  container.getBoundingClientRect = () => ({ top: 40 }) as DOMRect;
  const row = items.appendChild(document.createElement('div'));
  row.dataset.renderItemKey = 'msg-target';
  row.dataset.messageClientId = 'target';
  const measure = (element: HTMLElement, y: number, height = 300) => {
    element.getBoundingClientRect = () => ({ top: y - container.scrollTop,
      bottom: y - container.scrollTop + height, height }) as DOMRect;
  };
  measure(row, 120);
  Object.defineProperties(container, {
    clientHeight: { value: 400 },
    scrollHeight: { value: 2000 },
  });
  const bindings = {
    useCallback: (callback: unknown) => callback,
    messageViewportRef: { current: null }, scrollRef: { current: container }, itemsRef: { current: items },
    pickIntersectingChildAnchor, readViewportChildAnchorClientId, viewportAnchorCorrection,
    CSS: { escape: (id: string) => id }, isLoadingMore: false,
    prevScrollHeightRef: { current: 0 }, prevScrollTopAtLoadRef: { current: 0 },
    beginProgrammaticScroll: () => 1, finishProgrammaticScroll: () => false,
    requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
    restoreSnapshotRef: { current: null as ViewportSnapshot | null },
    visibleRenderItemsRef: { current: renderItems },
    findRestorableViewportItemIdx, findRenderItemElement, resolveViewportRestoreMessage,
    viewportRestoreNeedsMoreContent, windowCoversEndRef: { current: true },
    restoreLoadRef: { current: 'idle' }, refreshViewportAnchor: () => {},
    restoredScrollGeometryRef: { current: null }, measureRestoredScrollGeometry,
  };
  const callbacks = new Function(...Object.keys(bindings), code)(...Object.values(bindings));
  return { container, row, measure, snapshotRef: bindings.restoreSnapshotRef, ...callbacks };
}

describe('message viewport capture and restore across remount', () => {
  it('restores retained DOM before its unchanged reading tail finishes revalidation', () => {
    const sessionId = 'pending-retained-reading-tail';
    const view = setup([{ type: 'message', key: 'msg-target', message: {
      clientId: 'target', role: 'user', content: 'Latest question',
    } }]);
    saveSessionScroll(sessionId, {
      windowAnchorKey: null, viewportTopKey: 'msg-target', messageClientId: 'target',
      offset: 20, messageOffset: 20, isNearBottom: false,
    });
    const pendingValidation = { current: false };
    const bindings = {
      activityDeactivatedRef: { current: true }, scrollRef: { current: view.container },
      readFollowLatestRequestKey: () => 0, prevFollowLatestRequestKeyRef: { current: 0 },
      sessionId, scrollKey: sessionId, readSessionScroll, shouldRestoreSessionScrollSnapshot,
      readingTailRef: { current: undefined }, restoreSnapshotRef: view.snapshotRef,
      firstVisibleItemKeyRef: { current: null }, isNearBottomRef: { current: false },
      focusMessageClientId: undefined, bookmarkInvalidatedRef: { current: false },
      entryTailReady: false, activityTailValidationPendingRef: pendingValidation,
      restoringRef: { current: false }, restoreCancelledRef: { current: false },
      restoreLoadRef: { current: 'idle' }, applyRestoreRef: { current: view.restoreSnapshot },
      reconcileMessageViewport: () => {},
    };
    try {
      view.container.scrollTop = 0;
      new Function(...Object.keys(bindings), activityRestoreCode)(...Object.values(bindings))();
      expect(pendingValidation.current).toBe(true);
      expect(view.container.scrollTop).toBe(100);
      expect(view.row.getBoundingClientRect().top).toBe(20);
    } finally {
      clearSessionScroll(sessionId);
    }
  });

  it('captures an exact message on the render-item root and restores after a 40px group prefix', () => {
    const view = setup();
    const saved = view.capture();
    expect(saved).toEqual({ viewportTopKey: 'msg-target', offset: 20,
      messageClientId: 'target', messageOffset: 20 });
    delete view.row.dataset.messageClientId;
    view.row.dataset.renderItemKey = 'work-target';
    const message = view.row.appendChild(document.createElement('div'));
    message.dataset.messageClientId = 'target';
    view.measure(message, 160, 260);
    expect(view.restore(saved.messageClientId, saved.messageOffset)).toBe(true);
    expect(message.getBoundingClientRect().top).toBe(20);
    expect(view.container.scrollTop).toBe(140);
  });

  it('still prefers the innermost visible exact message and excludes hidden children', () => {
    const view = setup();
    const child = view.row.appendChild(document.createElement('div'));
    child.dataset.messageClientId = 'inner';
    view.measure(child, 130, 100);
    const hidden = child.appendChild(document.createElement('div'));
    hidden.dataset.messageClientId = 'hidden';
    view.measure(hidden, 135, 0);
    expect(view.capture()).toMatchObject({ messageClientId: 'inner', messageOffset: 10 });
    child.remove();
    expect(view.capture()).toMatchObject({ messageClientId: 'target', messageOffset: 20 });
  });

  it('preserves the signed gap when the first message starts below the viewport', () => {
    const view = setup();
    view.measure(view.row, 152);
    const saved = view.capture();
    expect(saved).toMatchObject({ messageClientId: 'target', messageOffset: -12 });
    view.measure(view.row, 192);
    expect(view.restore(saved.messageClientId, saved.messageOffset)).toBe(true);
    expect(view.row.getBoundingClientRect().top).toBe(52);
  });

  it('restores to the remaining card when the removed card had open details', () => {
    const groupKey = 'work-journal-old';
    const view = setup([{
      type: 'work_group', key: groupKey, teammateJournal: true, isStreaming: false,
      children: [{
        type: 'message', key: 'msg-kept', collapsedClientIds: ['old'],
        message: { clientId: 'kept', role: 'assistant', content: '',
          systemCardType: 'context-rebuild', systemCardData: { reason: 'idle-gap' } },
      }],
    }]);
    view.row.dataset.renderItemKey = groupKey;
    delete view.row.dataset.messageClientId;
    const card = view.row.appendChild(document.createElement('div'));
    card.dataset.messageClientId = 'old';
    view.measure(view.row, 100, 600);
    view.measure(card, 130, 500);
    view.container.scrollTop = 530;
    view.snapshotRef.current = view.capture();
    expect(view.snapshotRef.current).toMatchObject({ messageClientId: 'old', messageOffset: 440 });

    card.dataset.messageClientId = 'kept';
    view.measure(view.row, 100, 90);
    view.measure(card, 130, 34);
    view.container.scrollTop = 0;
    expect(view.restoreSnapshot()).toBe(true);
    expect(card.getBoundingClientRect().top).toBe(view.container.getBoundingClientRect().top);
  });

  it('clamps an expanded work_group offset when remounted collapsed', () => {
    const groupKey = 'work-tool-1';
    const view = setup([{
      type: 'work_group', key: groupKey, isStreaming: false,
      children: [{
        type: 'message', key: 'msg-tool-1',
        message: { clientId: 'tool-1', role: 'thinking', content: 'step' },
      }],
    }]);
    view.row.dataset.renderItemKey = groupKey;
    delete view.row.dataset.messageClientId;
    view.measure(view.row, 500, 40);
    view.container.scrollTop = 0;
    view.snapshotRef.current = {
      viewportTopKey: groupKey,
      offset: 1200,
      messageClientId: 'tool-1',
      messageOffset: 40,
    };

    expect(view.restoreSnapshot()).toBe(true);
    expect(view.row.getBoundingClientRect().top).toBe(view.container.getBoundingClientRect().top);
    expect(view.container.scrollTop).toBe(460);
  });

  it('falls back to scanning children when the indexed viewport row drifted', () => {
    const container = document.createElement('div');
    const items = container.appendChild(document.createElement('div'));
    container.scrollTop = 400;
    container.getBoundingClientRect = () => ({ top: 40 }) as DOMRect;
    const above = items.appendChild(document.createElement('div'));
    above.dataset.renderItemKey = 'msg-above';
    above.dataset.messageClientId = 'above';
    const actual = items.appendChild(document.createElement('div'));
    actual.dataset.renderItemKey = 'msg-actual';
    actual.dataset.messageClientId = 'actual';
    const below = items.appendChild(document.createElement('div'));
    below.dataset.renderItemKey = 'msg-below';
    below.dataset.messageClientId = 'below';
    above.getBoundingClientRect = () => ({ top: -200, bottom: 20, height: 220 }) as DOMRect;
    actual.getBoundingClientRect = () => ({ top: 20, bottom: 220, height: 200 }) as DOMRect;
    below.getBoundingClientRect = () => ({ top: 220, bottom: 420, height: 200 }) as DOMRect;

    let indexed: HTMLElement | null = above;
    const bindings = {
      useCallback: (callback: unknown) => callback,
      messageViewportRef: { current: { getViewportTopRow: () => indexed } },
      scrollRef: { current: container }, itemsRef: { current: items },
      pickIntersectingChildAnchor, readViewportChildAnchorClientId, viewportAnchorCorrection,
      CSS: { escape: (id: string) => id }, isLoadingMore: false,
      prevScrollHeightRef: { current: 0 }, prevScrollTopAtLoadRef: { current: 0 },
      beginProgrammaticScroll: () => 1, finishProgrammaticScroll: () => false,
      requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
      restoreSnapshotRef: { current: null }, visibleRenderItemsRef: { current: [] },
      findRestorableViewportItemIdx, findRenderItemElement, resolveViewportRestoreMessage,
      viewportRestoreNeedsMoreContent, windowCoversEndRef: { current: true },
      restoreLoadRef: { current: 'idle' }, refreshViewportAnchor: () => {},
      restoredScrollGeometryRef: { current: null }, measureRestoredScrollGeometry,
    };
    const { capture } = new Function(...Object.keys(bindings), code)(...Object.values(bindings));

    expect(capture()).toMatchObject({ viewportTopKey: 'msg-actual', offset: 20 });
    indexed = below;
    expect(capture()).toMatchObject({ viewportTopKey: 'msg-actual', offset: 20 });
  });
});

it('finishes a required forward-window expansion in the layout commit before paint', () => {
  const restoration = component.body!.statements.find(node => ts.isExpressionStatement(node) &&
    node.getText(source).includes('const restoredKey = resolveSavedViewportKey'))!;
  const effect = ts.transpileModule(restoration.getText(source), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const allRenderItems = Array.from({ length: 30 }, (_, i) => ({ key: `row-${i}` }));
  const restoreLoadRef = { current: 'idle' };
  const restoringRef = { current: true };
  const restoreSnapshotRef = { current: { viewportTopKey: 'row-0' } };
  const commits: number[] = [];
  function Fixture() {
    const [count, setCount] = useState(15);
    useLayoutEffect(() => { commits.push(count); });
    const bindings = {
      useLayoutEffect, restoringRef, restoreLoadRef, restoreSnapshotRef,
      historyLoaded: true, firstMountDeferred: false, historyCleared: false,
      restoreCancelledRef: { current: false }, sessionId: 'reading', restoreRevision: 0,
      allRenderItems, visibleRenderItems: allRenderItems.slice(0, count),
      restoreClientIdFromKey: () => 'source', resolveSavedViewportKey: () => 'row-0',
      setFirstVisibleItemKey: () => { throw new Error('Anchor was already mounted'); },
      setAnchoredForwardItems: setCount,
      applyRestoreRef: { current: () => {
        if (count < 30) { setCount(count + 40); return false; }
        return true;
      } },
    };
    new Function(...Object.keys(bindings), effect)(...Object.values(bindings));
    return null;
  }
  const root = createRoot(document.createElement('div'));
  try {
    act(() => flushSync(() => root.render(createElement(Fixture))));
    expect(commits).toEqual([15, 55]);
    expect(restoreLoadRef.current).toBe('settled');
  } finally {
    act(() => flushSync(() => root.unmount()));
  }
});

it('bounds synchronous expansion rounds through thousands of non-rendering rows', () => {
  const statement = component.body!.statements.find(node => ts.isVariableStatement(node) &&
    node.declarationList.declarations.some(d => d.name.getText(source) === 'applyRestore'))!;
  const effect = ts.transpileModule(statement.getText(source) + '\nreturn applyRestore;', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const container = { scrollTop: 0, scrollHeight: 800, clientHeight: 800,
    getBoundingClientRect: () => ({ top: 0 }) };
  const row = { getAttribute: () => 'anchor', getBoundingClientRect: () => ({ top: 100, height: 100 }) };
  const count = { current: 15 };
  const coversEnd = { current: false };
  const bindings = {
    useCallback: (callback: unknown) => callback,
    restoreSnapshotRef: { current: { viewportTopKey: 'anchor', offset: 0 } },
    scrollRef: { current: container }, itemsRef: { current: { children: [row] } },
    visibleRenderItemsRef: { current: [{ key: 'anchor' }] },
    findRestorableViewportItemIdx, findRenderItemElement, viewportAnchorCorrection, resolveViewportRestoreMessage,
    viewportRestoreNeedsMoreContent, windowCoversEndRef: coversEnd,
    restoreLoadRef: { current: 'idle' }, anchoredForwardItemsRef: count,
    restoredScrollGeometryRef: { current: null }, measureRestoredScrollGeometry,
    RENDER_WINDOW_GROWTH_ITEMS: 80,
    setAnchoredForwardItems: (update: (previous: number) => number) => { count.current = update(count.current); },
    beginProgrammaticScroll: () => 1, finishProgrammaticScroll: () => false,
    refreshViewportAnchor: () => null, scrollMessageToViewportTop: () => false,
    requestAnimationFrame: (callback: () => void) => { callback(); return 1; },
  };
  const restore = new Function(...Object.keys(bindings), effect)(...Object.values(bindings));
  let rounds = 0;
  while (count.current < 5000 && rounds < 50) { expect(restore()).toBe(false); rounds++; }
  expect(rounds).toBeLessThan(10);
  coversEnd.current = true;
  expect(restore()).toBe(true);
});

describe('MessageStream follow-latest lifecycle', () => {
  const recent: ChatMessage = { clientId: 'recent', role: 'user', content: 'Latest message' };
  const older: ChatMessage = { clientId: 'older', role: 'user', content: 'Earlier message' };

  function mountStream(sessionId: string, focusMessageClientId?: string,
    initialReadSource?: makerChatModule.HistoryReadSource, initialMessages = [recent],
    searchProps: Pick<React.ComponentProps<typeof MessageStream>, 'readingLocation' | 'onResumeTimeline' | 'onLoadFollowingMessages' | 'onExitReadingLocation' | 'historyVisibleAfter'
      | 'historyCleared' | 'isLoadingMore' | 'hasMoreMessages' | 'historyWindowHasIsland' | 'onLoadMore'> = {},
    retainInActivity = false, olderOffset?: (viewport: HTMLElement) => number) {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    let activityMode: 'visible' | 'hidden' = 'visible';
    const renderStream = (messages: ChatMessage[], historyReadSource = initialReadSource,
      navigation?: ReturnType<typeof useSessionMessageNavigation>) => {
      const stream = createElement(MessageStream, {
        ...searchProps, historyReadSource, sessionId, messages, workingDir: '', historyLoaded: true,
        readingLocation: navigation ? navigation.readingLocation : searchProps.readingLocation,
        onExitReadingLocation: navigation ? navigation.exitReadingLocation : searchProps.onExitReadingLocation,
        onResumeTimeline: navigation ? navigation.resumeTimeline : searchProps.onResumeTimeline,
        onLoadFollowingMessages: navigation ? navigation.loadFollowingMessages : searchProps.onLoadFollowingMessages,
        focusMessageClientId: navigation?.focusedMessageTarget?.clientId ?? focusMessageClientId,
        focusMessageRequestId: navigation?.focusedMessageTarget?.requestId,
      });
      const content = retainInActivity
        ? createElement(Activity, { mode: activityMode, children: stream })
        : stream;
      root.render(createElement(MemoryRouter, null,
        createElement(ConfirmDialogProvider, { children: createElement(TooltipProvider, null, content) }),
      ));
    };
    const setActivityMode = (mode: 'visible' | 'hidden') => { activityMode = mode; };
    vi.stubGlobal('electronAPI', { onSelectionContextMenuAddToChat: () => () => {} });
    const contentObservers = new Set<() => void>();
    vi.stubGlobal('ResizeObserver', class {
      constructor(readonly notify: () => void) {}
      observe(element: Element) {
        if (element.parentElement?.hasAttribute('data-scroll-container')) contentObservers.add(this.notify);
      }
      unobserve() {}
      disconnect() { contentObservers.delete(this.notify); }
    });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });
    let viewport: HTMLElement | null = null;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.dataset.renderItemKey === 'msg-recent') return new DOMRect(0, -20, 600, 400);
      if (this.dataset.renderItemKey === 'msg-older') {
        return new DOMRect(0, 80 + (viewport ? (olderOffset?.(viewport) ?? 0) : 0) - (viewport?.scrollTop ?? 0), 600, 400);
      }
      return originalRect.call(this);
    });
    const dispose = () => {
      act(() => root.unmount());
      container.remove();
      clearSessionScroll(sessionId);
      geometry.mockRestore();
      vi.unstubAllGlobals();
    };
    try {
      act(() => renderStream(initialMessages));
      const scrollContainer = container.querySelector<HTMLElement>('[data-scroll-container]')!;
      viewport = scrollContainer;
      const viewportHeight = 400;
      const content = scrollContainer.firstElementChild as HTMLElement;
      let contentHeight = 2000;
      let scrollTop = 0;
      Object.defineProperties(scrollContainer, {
        clientHeight: { value: viewportHeight },
        scrollHeight: { get: () => Math.max(contentHeight, parseFloat(content.style.minHeight) || 0) },
        scrollTop: {
          get: () => Math.min(scrollTop, scrollContainer.scrollHeight - viewportHeight),
          set: (top: number) => { scrollTop = Math.max(0, Math.min(top, scrollContainer.scrollHeight - viewportHeight)); },
        },
        scrollTo: { value: ({ top }: { top: number }) => { scrollContainer.scrollTop = top; } },
      });
      scrollContainer.getBoundingClientRect = () => new DOMRect(0, 0, 600, 400);
      const resizeContent = (height: number) => {
        scrollTop = scrollContainer.scrollTop;
        contentHeight = height;
      };
      const notifyResize = () => act(() => { for (const notify of contentObservers) notify(); });
      return { root, viewport: scrollContainer, renderStream, setActivityMode, dispose, resizeContent, notifyResize };
    } catch (error) {
      dispose();
      throw error;
    }
  }

  it('lets an upward gesture retry after the top scroll request rejects', async () => {
    let attempts = 0;
    const onLoadMore = async () => {
      if (++attempts === 1) throw new Error('temporary failure');
      return true;
    };
    const view = mountStream('retry-top', undefined, 'raw', [recent], { hasMoreMessages: true, onLoadMore });
    try {
      view.viewport.scrollTop = 0;
      await act(async () => { view.viewport.dispatchEvent(new Event('scroll')); });
      expect(attempts).toBe(1);
      await act(async () => { view.viewport.dispatchEvent(new WheelEvent('wheel', { deltaY: -40 })); });
      expect(attempts).toBe(2);
    } finally {
      view.dispose();
    }
  });

  it('only shows the clear marker at the beginning of the loaded timeline', () => {
    const paging = { historyCleared: true, hasMoreMessages: false, isLoadingMore: false, historyWindowHasIsland: false };
    const view = mountStream('clear-marker', undefined, 'raw', [recent], paging);
    try {
      const marker = () => view.viewport.querySelector(':scope > div > [role="status"]');
      expect(marker()).not.toBeNull();
      for (const flag of ['hasMoreMessages', 'isLoadingMore', 'historyWindowHasIsland'] as const) {
        paging[flag] = true;
        act(() => view.renderStream([recent]));
        expect(marker(), flag).toBeNull();
        paging[flag] = false;
      }
      act(() => view.renderStream([older, recent]));
      expect(marker()).not.toBeNull();
      paging.historyCleared = false;
      act(() => view.renderStream([older, recent]));
      expect(marker()).toBeNull();
    } finally {
      view.dispose();
    }
  });

  function hardwareRig(sessionId: string, initialMessages = [older, recent], onLocateNavTarget?: () => Promise<void>) {
    let now = 0;
    let frames: Array<[number, FrameRequestCallback]> = [];
    let nextFrame = 0;
    let railJump: (id: string) => void = () => {};
    let chipJump: (id: string) => void = () => {};
    const railType = (MessageNavRail as unknown as { type: (props: { onJump: (id: string) => void }) => null }).type;
    const rail = vi.spyOn(MessageNavRail as unknown as { type: typeof railType }, 'type')
      .mockImplementation((props) => { railJump = props.onJump; return null; });
    const chip = vi.spyOn(prevMessageChip, 'PrevMessageJumpChipHost')
      .mockImplementation((props) => { chipJump = props.onJump; return null; });
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const view = mountStream(sessionId, undefined, 'raw', initialMessages,
      { onLocateNavTarget } as unknown as Parameters<typeof mountStream>[4]);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push([++nextFrame, cb]); return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames = frames.filter(([key]) => key !== id); });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const root = view.viewport;
    Object.defineProperty(root, 'scrollBy', { value: ({ top }: ScrollToOptions) => { root.scrollTop += top!; } });
    const prepare = () => {
      const target = root.querySelector<HTMLElement>('[data-message-client-id="older"]')!;
      target.getBoundingClientRect = () => new DOMRect(0, 1000 - root.scrollTop, 600, 100);
      target.scrollIntoView = (options) => {
        root.scrollTop = (options as ScrollIntoViewOptions).block === 'start' ? 1000 : 850;
      };
      const question = root.querySelector<HTMLElement>('[data-user-msg-id="older"]')!;
      question.getBoundingClientRect = target.getBoundingClientRect;
      question.scrollIntoView = target.scrollIntoView;
      return target;
    };
    const step = (at: number) => {
      now = at;
      const pending = frames;
      frames = [];
      act(() => { for (const [, cb] of pending) cb(at); });
    };
    const focus = () => act(() => view.renderStream(initialMessages, 'raw',
      { focusedMessageTarget: { clientId: 'older', requestId: 1 } } as never));
    const start = (kind: 'focus' | 'question' | 'text' | 'rail') => {
      const target = prepare();
      root.scrollTop = 0;
      if (kind === 'focus') { focus(); step(50); step(100); }
      else if (kind === 'question') act(() => chipJump('older'));
      else if (kind === 'rail') act(() => railJump('older'));
      else {
        const range = document.createRange();
        range.selectNodeContents(target.appendChild(document.createElement('span')));
        range.getBoundingClientRect = () => new DOMRect(0, 1000 - root.scrollTop, 10, 10);
        act(() => { root.dispatchEvent(new CustomEvent(PAGE_TEXT_NAVIGATION_EVENT, { detail: range, cancelable: true })); });
      }
      expect(root.scrollTop).toBeGreaterThan(400);
    };
    const hardware = (input: 'command' | 'stick', direction: 'up' | 'down' = 'up') => {
      if (input === 'command') {
        act(() => { dispatchInputDeviceAction({ type: 'command',
          commandId: direction === 'up' ? 'conversation.scrollUp' : 'conversation.scrollDown' }); });
      } else {
        act(() => { dispatchInputDeviceAction({ type: 'scroll', direction, intensity: 1 }); });
        step(116);
        act(() => { dispatchInputDeviceAction({ type: 'scroll-stop' }); });
      }
      return root.scrollTop;
    };
    const settle = () => {
      act(() => { root.dispatchEvent(new Event('scrollend')); });
      for (const at of [200, 400, 900, 920, 940, 960, 980, 1000, 1020, 1040]) step(at);
      act(() => { vi.advanceTimersByTime(5000); });
      for (const at of [6000, 6020, 6040, 6060]) step(at);
    };
    const dispose = () => {
      view.dispose(); clock.mockRestore(); rail.mockRestore(); chip.mockRestore(); vi.useRealTimers();
    };
    return { view, root, prepare, step, focus, start, hardware, settle, dispose,
      railJump: (id: string) => act(() => railJump(id)) };
  }

  it.each((['focus', 'question', 'text', 'rail'] as const).flatMap(kind =>
    (['command', 'stick'] as const).flatMap(input =>
      (['up', 'down'] as const).map(direction => ({ kind, input, direction })))))(
    'keeps the hardware $input $direction position after interrupting a $kind jump', ({ kind, input, direction }) => {
      const rig = hardwareRig(`hardware-${kind}-${input}-${direction}`);
      try {
        rig.start(kind);
        const before = rig.root.scrollTop;
        const userTop = rig.hardware(input, direction);
        if (direction === 'up') expect(userTop).toBeLessThan(before);
        else expect(userTop).toBeGreaterThan(before);
        rig.settle();
        expect(rig.root.scrollTop).toBe(userTop);
      } finally {
        rig.dispose();
      }
    });

  it.each(['command', 'stick'] as const)('does not revive a pending rail jump after hardware %s input', (input) => {
    let located: () => void = () => {};
    const rig = hardwareRig(`hardware-pending-${input}`, [recent], () => new Promise<void>(resolve => { located = resolve; }));
    try {
      rig.railJump('older');
      rig.root.scrollTop = 500;
      const userTop = rig.hardware(input);
      act(() => rig.view.renderStream([older, recent]));
      rig.prepare();
      const restored = rig.root.scrollTop;
      expect(restored).toBe(userTop);
      act(() => located());
      rig.settle();
      expect(rig.root.scrollTop).toBe(userTop);
    } finally {
      rig.dispose();
    }
  });

  it.each(['focus', 'question', 'text', 'rail'] as const)('leaves a finished %s jump finished on later hardware input', (kind) => {
    const rig = hardwareRig(`hardware-finished-${kind}`);
    try {
      rig.start(kind);
      rig.settle();
      const userTop = rig.hardware('command');
      rig.settle();
      expect(rig.root.scrollTop).toBe(userTop);
    } finally {
      rig.dispose();
    }
  });

  function pendingHistorySearchRig(sessionId: string, ownsHardwareScrollActions = true) {
    let now = 0;
    let frames: Array<[number, FrameRequestCallback]> = [];
    let nextFrame = 0;
    const pendingResolvers: Array<(value: { location: history.SessionHistoryLocation | null } | null) => void> = [];
    const pendingRejectors: Array<(error: Error) => void> = [];
    const locateSpy = vi.spyOn(history, 'locateSessionHistoryHit').mockImplementation(
      () => new Promise((resolve, reject) => {
        pendingResolvers.push(resolve);
        pendingRejectors.push(reject);
      }),
    );
    const toastErrorSpy = vi.spyOn(toast, 'error').mockReturnValue('toast-id');
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const nav = renderHook(() => useSessionMessageNavigation(sessionId, null, undefined, false));
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    const mounted = mountStream(sessionId, undefined, 'raw', [older, recent], {
      ...nav.result.current,
      ownsHardwareScrollActions,
    } as never);
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      frames.push([++nextFrame, cb]); return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => { frames = frames.filter(([key]) => key !== id); });
    const clock = vi.spyOn(performance, 'now').mockImplementation(() => now);
    const root = mounted.viewport;
    Object.defineProperty(root, 'scrollBy', { value: ({ top }: ScrollToOptions) => { root.scrollTop += top!; } });
    const step = (at: number) => {
      now = at;
      const pending = frames;
      frames = [];
      act(() => { for (const [, cb] of pending) cb(at); });
    };
    const hardware = (input: 'command' | 'stick', direction: 'up' | 'down' = 'up') => {
      if (input === 'command') {
        act(() => { dispatchInputDeviceAction({ type: 'command',
          commandId: direction === 'up' ? 'conversation.scrollUp' : 'conversation.scrollDown' }); });
      } else {
        act(() => { dispatchInputDeviceAction({ type: 'scroll', direction, intensity: 1 }); });
        step(116);
        act(() => { dispatchInputDeviceAction({ type: 'scroll-stop' }); });
      }
      return root.scrollTop;
    };
    const dispose = () => {
      nav.unmount();
      mounted.dispose();
      clock.mockRestore();
      locateSpy.mockRestore();
      toastErrorSpy.mockRestore();
      focus.mockRestore();
      vi.useRealTimers();
    };
    return {
      nav, mounted, root, step, hardware, dispose,
      locateSpy, toastErrorSpy, pendingResolvers, pendingRejectors,
      startSearch: (clientId: string) => act(() => {
        requestChatTaskFocus(sessionId, clientId, 'history-search');
      }),
      makeLocation: () => ({
        sessionId,
        section: new HistoryViewController<HistoryChatMessage>({ page: vi.fn(), details: vi.fn(), expanded: vi.fn() }),
        tail: new HistoryViewController<HistoryChatMessage>({ page: vi.fn(), details: vi.fn(), expanded: vi.fn() }),
      }),
    };
  }

  it.each((['command', 'stick'] as const).flatMap(input =>
    (['up', 'down'] as const).map(direction => ({ input, direction }))))(
    'invalidates a pending standalone history search on hardware $input $direction and preserves later searches',
    async ({ input, direction }) => {
      const rig = pendingHistorySearchRig(`hardware-history-${input}-${direction}`);
      try {
        rig.root.scrollTop = 500;
        rig.startSearch('stale-hit');
        const userTop = rig.hardware(input, direction);
        if (direction === 'up') expect(userTop).toBeLessThan(500);
        else expect(userTop).toBeGreaterThan(500);
        expect(rig.locateSpy.mock.calls[0]?.[5]()).toBe(false);
        const staleLocation = rig.makeLocation();
        await act(async () => { rig.pendingResolvers[0]!({ location: staleLocation }); });
        expect(rig.nav.result.current.readingLocation).toBeNull();
        expect(rig.nav.result.current.focusedMessageTarget).toBeNull();
        expect(rig.root.scrollTop).toBe(userTop);
        expect(rig.toastErrorSpy).not.toHaveBeenCalled();

        rig.startSearch('fresh-hit');
        const freshLocation = rig.makeLocation();
        await act(async () => { rig.pendingResolvers[1]!({ location: freshLocation }); });
        expect(rig.nav.result.current.readingLocation).toBe(freshLocation);
        expect(rig.nav.result.current.focusedMessageTarget?.clientId).toBe('fresh-hit');
      } finally {
        rig.dispose();
      }
    },
  );

  it.each(['command', 'stick'] as const)(
    'does not invalidate a pending standalone history search on boundary no-op hardware %s',
    async (input) => {
      const rig = pendingHistorySearchRig(`hardware-history-boundary-${input}`);
      try {
        rig.root.scrollTop = 0;
        rig.startSearch('boundary-top-hit');
        rig.hardware(input, 'up');
        expect(rig.locateSpy.mock.calls[0]?.[5]()).toBe(true);
        const topLocation = rig.makeLocation();
        await act(async () => { rig.pendingResolvers[0]!({ location: topLocation }); });
        expect(rig.nav.result.current.readingLocation).toBe(topLocation);
        expect(rig.nav.result.current.focusedMessageTarget?.clientId).toBe('boundary-top-hit');

        rig.root.scrollTop = rig.root.scrollHeight - rig.root.clientHeight;
        rig.startSearch('boundary-bottom-hit');
        rig.hardware(input, 'down');
        expect(rig.locateSpy.mock.calls[1]?.[5]()).toBe(true);
        const bottomLocation = rig.makeLocation();
        await act(async () => { rig.pendingResolvers[1]!({ location: bottomLocation }); });
        expect(rig.nav.result.current.readingLocation).toBe(bottomLocation);
        expect(rig.nav.result.current.focusedMessageTarget?.clientId).toBe('boundary-bottom-hit');
      } finally {
        rig.dispose();
      }
    },
  );

  it('keeps an arrived history window, ignores non-owning streams, and ignores scroll-stop or stale errors', async () => {
    const owned = pendingHistorySearchRig('hardware-history-arrived');
    try {
      owned.root.scrollTop = 500;
      owned.startSearch('arrived-hit');
      const arrived = owned.makeLocation();
      await act(async () => { owned.pendingResolvers[0]!({ location: arrived }); });
      expect(owned.nav.result.current.readingLocation).toBe(arrived);
      owned.hardware('command', 'up');
      expect(owned.nav.result.current.readingLocation).toBe(arrived);

      owned.startSearch('stop-only-hit');
      act(() => { dispatchInputDeviceAction({ type: 'scroll-stop' }); });
      expect(owned.locateSpy.mock.calls[1]?.[5]()).toBe(true);
      owned.hardware('command', 'up');
      expect(owned.locateSpy.mock.calls[1]?.[5]()).toBe(false);
      await act(async () => { owned.pendingRejectors[1]!(new Error('late failure')); });
      expect(owned.toastErrorSpy).not.toHaveBeenCalled();
    } finally {
      owned.dispose();
    }

    const inactive = pendingHistorySearchRig('hardware-history-non-owner', false);
    try {
      inactive.root.scrollTop = 500;
      inactive.startSearch('non-owner-hit');
      inactive.hardware('command', 'up');
      expect(inactive.locateSpy.mock.calls[0]?.[5]()).toBe(true);
    } finally {
      inactive.dispose();
    }
  });

  it.each([
    { target: older, expectedTop: 0 },
    { target: recent, expectedTop: 12000 },
  ])('starts focus on $target.clientId from the appropriate window and cancels on leave', ({ target, expectedTop }) => {
    const cancel = vi.fn();
    let initialTop: number | undefined;
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockImplementation(({ root }) => {
      initialTop = root.scrollTop;
      return cancel;
    });
    const height = vi.spyOn(Element.prototype, 'scrollHeight', 'get').mockReturnValue(12000);
    const messages = Array.from({ length: 120 }, (_, index) => ({ ...recent, clientId: 'row-' + index }));
    const view = mountStream('initial-focus', target.clientId, 'raw', [older, ...messages, recent]);
    try {
      expect(focus).toHaveBeenCalledOnce();
      expect(focus.mock.calls[0][0].getTarget()?.dataset.messageClientId).toBe(target.clientId);
      expect(initialTop).toBe(expectedTop);
    } finally {
      view.dispose();
      height.mockRestore();
      focus.mockRestore();
    }
    expect(cancel).toHaveBeenCalledOnce();
  });

  it('retries a pending focus when a middle row loads without changing the count or tail', () => {
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const view = mountStream('delayed-focus', older.clientId, 'raw', [{ ...older, clientId: 'pending' }, recent]);
    try {
      expect(focus).not.toHaveBeenCalled();
      act(() => view.renderStream([older, recent]));
      expect(focus).toHaveBeenCalledOnce();
      expect(focus.mock.calls[0][0].getTarget()?.dataset.messageClientId).toBe(older.clientId);
      act(() => view.renderStream([older, recent]));
      expect(focus).toHaveBeenCalledOnce();
    } finally {
      view.dispose();
      focus.mockRestore();
    }
  });

  it('mounts only the visible historical section and its gap when the live tail is elsewhere', async () => {
    const target = { ...older, id: 'stored-0034', clientId: '18454-client-0034', createdAt: new Date(34).toISOString() };
    const latest = { ...recent, id: 'stored-tail', createdAt: new Date(1200).toISOString() };
    const parent = { ...target, id: 'stored-parent', clientId: 'before-promotion', createdAt: new Date(33).toISOString() };
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async before => ({ version: 1, items: projectHistoryView(before ? [parent, target] : [latest], false, true),
        nextCursor: null, hasMore: false }),
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const section = await tail.openReadingWindow('successor', row => row.id === target.id, () => true, true);
    if (!section) throw new Error('Missing projected section');
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const resume = vi.fn(async () => {});
    const loadFollowing = vi.fn(async () => 'failed' as const);
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const mounted = mountStream('search-reading-window', target.clientId, 'outline', [latest], {
      readingLocation: { tail, section }, onResumeTimeline: resume, historyVisibleAfter: 34,
      onLoadFollowingMessages: loadFollowing,
    });
    try {
      const exact = mounted.viewport.querySelector('[data-message-client-id="18454-client-0034"]');
      expect(exact).not.toBeNull();
      expect(focus.mock.calls.at(-1)?.[0].getTarget()).toBe(exact);
      expect(mounted.viewport.querySelector('[data-message-client-id="before-promotion"]')).toBeNull();
      expect(mounted.viewport.querySelector('[data-message-client-id="recent"]')).toBeNull();
      const gapButtons = () => [...mounted.viewport.querySelectorAll('[data-history-gap] button')];
      expect(gapButtons()).toHaveLength(1);
      expect(loadFollowing).not.toHaveBeenCalled();
      mounted.viewport.scrollTop = mounted.viewport.scrollHeight;
      await act(async () => { fireEvent.wheel(mounted.viewport, { deltaY: 100 }); });
      expect(loadFollowing).toHaveBeenCalledOnce();
      expect(gapButtons()).toHaveLength(2);
      await act(async () => { fireEvent.click(gapButtons()[0]); });
      expect(loadFollowing).toHaveBeenCalledTimes(2);
      expect(resume).not.toHaveBeenCalled();
      await act(async () => { fireEvent.click(gapButtons()[1]); });
      expect(resume).toHaveBeenCalledOnce();
    } finally {
      mounted.dispose();
      history.mockRestore();
      focus.mockRestore();
    }
  });

  it.each(['user', 'assistant'] as const)('scrolls to the focused subagent %s inside loaded reading-window details', async role => {
    const sessionId = `viewport-subagent-${role}`;
    const { rows, user, assistant } = storedSubagentHistory(sessionId);
    const target = role === 'user' ? user : assistant;
    const sibling = role === 'user' ? assistant : user;
    const { tail } = await storedHistoryFixture(sessionId, rows);
    const opened = await tail.openReadingWindowFrom({
      anchorId: target.clientId, anchorKind: 'clientId', inclusive: true, lazyDetails: true,
    }, row => row.clientId === target.clientId, () => true);
    if (!opened) throw new Error('Missing subagent reading window');
    const historyView = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const mounted = mountStream(sessionId, target.clientId, 'outline', [], { readingLocation: { tail, section: opened.section } });
    try {
      const exact = mounted.viewport.querySelector(`[data-message-client-id="${target.clientId}"]`);
      expect(exact).not.toBeNull();
      expect(exact?.textContent).toContain(target.content);
      expect(focus.mock.calls.at(-1)?.[0].getTarget()).toBe(exact);
      expect(mounted.viewport.querySelector(`[data-message-client-id="${sibling.clientId}"]`)).toBeNull();
    } finally {
      mounted.dispose();
      focus.mockRestore();
      historyView.mockRestore();
    }
  });

  it('keeps the reader where they scrolled when following messages are appended to a reading section', async () => {
    const rows = Array.from({ length: 16 }, (_, index): HistoryChatMessage => ({
      id: `row-${index}`, clientId: `section-${index}`, role: 'user', content: `Question ${index}`,
      createdAt: new Date(index + 1).toISOString(),
    }));
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async before => ({
        version: 1, nextCursor: null, hasMore: false,
        items: projectHistoryView(before === 'first' ? rows.slice(0, 8) : before === 'next' ? rows.slice(6) : [], false, true),
      }),
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const section = await tail.openReadingWindow('first', row => row.id === 'row-2', () => true);
    if (!section) throw new Error('Missing projected section');
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    let finishFocus: (() => void) | undefined;
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockImplementation(options => {
      finishFocus = options.onFinish;
      return () => {};
    });
    let viewport: HTMLElement | undefined;
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    const rowTop = (element: HTMLElement) => {
      const owner = element.closest<HTMLElement>('[data-message-client-id]');
      const index = Number(owner?.dataset.messageClientId?.split('-')[1]);
      return Number.isFinite(index) ? index * 200 : undefined;
    };
    HTMLElement.prototype.getBoundingClientRect = function (this: HTMLElement) {
      const top = rowTop(this);
      return top === undefined ? originalRect.call(this) : new DOMRect(0, top - (viewport?.scrollTop ?? 0), 600, 200);
    };
    HTMLElement.prototype.scrollIntoView = function (this: HTMLElement) {
      const top = rowTop(this);
      if (viewport && top !== undefined) viewport.scrollTop = top;
    };
    const mounted = mountStream('reading-append-position', 'section-2', 'outline', [], {
      readingLocation: { tail, section }, onResumeTimeline: vi.fn(async () => {}),
    });
    viewport = mounted.viewport;
    const frames = async () => {
      for (let index = 0; index < 12; index++) {
        await act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(undefined))); });
      }
    };
    try {
      await act(async () => { finishFocus?.(); });
      await frames();
      expect(mounted.viewport.scrollTop).toBe(300);
      await act(async () => {
        mounted.viewport.scrollTop = 1000;
        fireEvent.wheel(mounted.viewport, { deltaY: 600 });
        fireEvent.scroll(mounted.viewport);
      });
      await act(async () => { expect(await section.appendFollowingPage('next', () => true)).toBe(true); });
      mounted.notifyResize();
      await frames();
      expect(mounted.viewport.querySelector('[data-message-client-id="section-15"]')).not.toBeNull();
      expect(mounted.viewport.scrollTop).toBe(1000);
    } finally {
      mounted.dispose();
      HTMLElement.prototype.getBoundingClientRect = originalRect;
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
      history.mockRestore();
      focus.mockRestore();
    }
  });

  it('does not treat leaving a reading section as a reveal that jumps to the latest messages', async () => {
    const sessionId = 'reading-section-join-keeps-viewport';
    const rows = Array.from({ length: 16 }, (_, index): HistoryChatMessage => ({
      id: `join-${index}`, clientId: `section-${index}`, role: 'user', content: `Question ${index}`,
      createdAt: new Date(index + 1).toISOString(),
    }));
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async before => ({
        version: 1, nextCursor: null, hasMore: false,
        items: projectHistoryView(before === 'first' ? rows.slice(0, 8) : [], false, true),
      }),
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const section = await tail.openReadingWindow('first', row => row.id === 'join-2', () => true);
    if (!section) throw new Error('Missing projected section');
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    saveSessionScroll(sessionId, {
      windowAnchorKey: null, viewportTopKey: 'msg-section-7', offset: 0, isNearBottom: true,
    });
    const searchProps: Parameters<typeof mountStream>[4] = {
      readingLocation: { tail, section }, onResumeTimeline: vi.fn(async () => {}),
    };
    const mounted = mountStream(sessionId, undefined, 'outline', [], searchProps);
    const frames = async () => {
      for (let index = 0; index < 6; index++) {
        await act(async () => { await new Promise(resolve => requestAnimationFrame(() => resolve(undefined))); });
      }
    };
    try {
      await frames();
      await act(async () => {
        fireEvent.wheel(mounted.viewport, { deltaY: -600 });
        mounted.viewport.scrollTop = 600;
        fireEvent.scroll(mounted.viewport);
      });
      await frames();
      searchProps!.readingLocation = null;
      await act(async () => { mounted.renderStream(rows.map(({ id: _id, ...row }) => row), 'raw'); });
      await frames();
      expect(mounted.viewport.scrollTop).toBe(600);
    } finally {
      mounted.dispose();
      history.mockRestore();
    }
  });

  it('only loads the preceding turn after upward input and preserves the reading anchor', async () => {
    const earlier = { ...older, id: 'preceding-stored', clientId: 'preceding', createdAt: new Date(1).toISOString() };
    const target = { ...older, id: 'old-stored', createdAt: new Date(2).toISOString() };
    const latest = { ...recent, id: 'recent-stored', createdAt: new Date(10).toISOString() };
    const page = vi.fn(async (before?: string) => ({
      version: 1 as const, items: projectHistoryView(before ? [earlier] : [latest], false, true),
      hasMore: false, nextCursor: null,
    }));
    const tail = new HistoryViewController<HistoryChatMessage>({
      page, details: vi.fn(), expanded: vi.fn(),
      pageAfter: async () => ({ version: 1, items: projectHistoryView([target], false, true),
        hasMoreOlder: true, prevCursor: target.id, hasMoreNewer: true, nextNewerCursor: target.id, reachedStoredEnd: false }),
    });
    await tail.refresh();
    const { section } = (await tail.openReadingWindowFrom({ anchorId: target.id }, () => true, () => true))!;
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const mounted = mountStream('older-section-at-top', undefined, 'outline', [latest], { readingLocation: { tail, section } }, false,
      (viewport) => viewport.querySelector('[data-message-client-id="preceding"]') ? 40 : 0);
    try {
      const top = () => mounted.viewport.querySelector('[data-render-item-key="msg-older"]')!.getBoundingClientRect().top;
      expect(top()).toBe(80);
      act(() => { fireEvent.scroll(mounted.viewport); });
      expect(page).toHaveBeenCalledOnce();
      await act(async () => { fireEvent.wheel(mounted.viewport, { deltaY: -38 }); });
      expect(page).toHaveBeenLastCalledWith(target.id);
      expect(section.getSnapshot().hasMore).toBe(false);
      expect(mounted.viewport.querySelector('[data-message-client-id="preceding"]')).not.toBeNull();
      expect(top()).toBe(80);
      await act(async () => { fireEvent.wheel(mounted.viewport, { deltaY: -38 }); });
      expect(page).toHaveBeenCalledTimes(2);
    } finally {
      mounted.dispose();
      history.mockRestore();
    }
  });

  it('leaves a short middle section at its requested start until the user scrolls up', async () => {
    const target = { ...older, id: 'stored-old', createdAt: new Date(2).toISOString() };
    const prior = { ...older, clientId: 'prior-short', id: 'stored-prior', createdAt: new Date(1).toISOString() };
    let olderReads = 0;
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async (before) => {
        if (before) olderReads++;
        return { version: 1, items: projectHistoryView(before ? [prior] : [], false, true), hasMore: false, nextCursor: null };
      },
      pageAfter: async () => ({ version: 1, items: projectHistoryView([target], false, true),
        hasMoreOlder: true, prevCursor: target.id, hasMoreNewer: true, nextNewerCursor: target.id, reachedStoredEnd: false }),
      details: vi.fn(), expanded: vi.fn(),
    });
    const { section } = (await tail.openReadingWindowFrom({ anchorId: target.id }, () => true, () => true))!;
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(400);
    const mounted = mountStream('middle-section-short-on-mount', undefined, 'outline', [target], { readingLocation: { tail, section } });
    try {
      mounted.resizeContent(400);
      await act(async () => { await new Promise<void>((done) => requestAnimationFrame(() => done())); });
      expect(olderReads).toBe(0);
      expect(section.getSnapshot().hasMore).toBe(true);
      expect(mounted.viewport.querySelector('[data-message-client-id="prior-short"]')).toBeNull();
      await act(async () => { fireEvent.wheel(mounted.viewport, { deltaY: -36 }); });
      expect(olderReads).toBe(1);
      expect(mounted.viewport.querySelector('[data-message-client-id="prior-short"]')).not.toBeNull();
    } finally {
      mounted.dispose();
      scrollHeight.mockRestore();
      clientHeight.mockRestore();
      history.mockRestore();
    }
  });

  it('keeps a short middle section in place when the navigation index is unavailable', async () => {
    const target = { ...older, id: 'stored-old', createdAt: new Date(2).toISOString() };
    const prior = { ...older, clientId: 'prior-unindexed', id: 'stored-prior', createdAt: new Date(1).toISOString() };
    const page = vi.fn(async (before?: string) => ({ version: 1 as const,
      items: projectHistoryView(before ? [prior] : [], false, true), hasMore: false, nextCursor: null,
    }));
    const tail = new HistoryViewController<HistoryChatMessage>({ page,
      pageAfter: async () => ({ version: 1, items: projectHistoryView([target], false, true),
        hasMoreOlder: true, prevCursor: target.id, hasMoreNewer: true, nextNewerCursor: target.id, reachedStoredEnd: false }),
      details: vi.fn(), expanded: vi.fn(),
    });
    const { section } = (await tail.openReadingWindowFrom({ anchorId: target.id }, () => true, () => true))!;
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const navIndex = vi.spyOn(transport, 'navIndexPageFor').mockRejectedValue(new Error('Navigation index unavailable'));
    vi.stubGlobal('requestIdleCallback', (callback: IdleRequestCallback) => window.setTimeout(() => {
      callback({ didTimeout: false, timeRemaining: () => 50 });
    }, 0));
    vi.stubGlobal('cancelIdleCallback', (id: number) => window.clearTimeout(id));
    const clientHeight = vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(400);
    const scrollHeight = vi.spyOn(HTMLElement.prototype, 'scrollHeight', 'get').mockReturnValue(400);
    const sessionId = 'middle-section-without-nav-index';
    const mounted = mountStream(sessionId, undefined, 'outline', [target], { readingLocation: { tail, section } });
    try {
      mounted.resizeContent(400);
      await act(async () => { await Promise.resolve(); });
      await act(async () => { await new Promise<void>((done) => requestAnimationFrame(() => done())); });
      expect(navIndex).toHaveBeenCalledWith(sessionId, expect.anything());
      expect(page).not.toHaveBeenCalled();
      expect(section.getSnapshot().hasMore).toBe(true);
      expect(mounted.viewport.querySelector('[data-message-client-id="prior-unindexed"]')).toBeNull();
      await act(async () => { fireEvent.wheel(mounted.viewport, { deltaY: -36 }); });
      expect(page).toHaveBeenCalledExactlyOnceWith(target.id);
      expect(mounted.viewport.querySelector('[data-message-client-id="prior-unindexed"]')).not.toBeNull();
    } finally {
      mounted.dispose();
      navIndex.mockRestore();
      history.mockRestore();
      clientHeight.mockRestore();
      scrollHeight.mockRestore();
    }
  });

  it('preserves the last scrolled pixel when a delayed forward page changes the section layout', async () => {
    const sessionId = 'forward-loading-user-scroll';
    const target = { ...older, id: 'stored-old', createdAt: new Date(1).toISOString() };
    const following = { ...recent, clientId: 'following', id: 'stored-following', createdAt: new Date(2).toISOString() };
    const latest = { ...recent, id: 'stored-latest', createdAt: new Date(10).toISOString() };
    let complete!: () => void;
    const pending = new Promise<void>((resolve) => { complete = resolve; });
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([latest], false, true), hasMore: false, nextCursor: null }),
      pageAfter: async (options) => {
        if (!options.inclusive) await pending;
        const messages = options.inclusive ? [target] : [following];
        return { version: 1, items: projectHistoryView(messages, false, true), hasMoreOlder: false, prevCursor: null,
          hasMoreNewer: true, nextNewerCursor: messages[0].id, reachedStoredEnd: false };
      },
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const { result, unmount } = renderHook(() => useSessionMessageNavigation(sessionId, null, undefined, false));
    const mounted = mountStream(sessionId, undefined, 'outline', [latest], {}, false,
      (viewport) => viewport.querySelector('[data-message-client-id="following"]') ? 40 : 0);
    try {
      await act(async () => { expect(await result.current.locateNavRailTarget(target.clientId)).toBe(true); });
      act(() => mounted.renderStream([latest], 'outline', result.current));
      mounted.resizeContent(1100);
      await act(async () => {
        mounted.viewport.scrollTop = 120;
        fireEvent.scroll(mounted.viewport);
        fireEvent.wheel(mounted.viewport, { deltaY: 40 });
        await Promise.resolve();
      });
      expect(result.current.readingLocation?.section.getSnapshot().loadingNewer).toBe(true);
      await act(async () => {
        mounted.viewport.scrollTop = 220;
        fireEvent.scroll(mounted.viewport);
        await new Promise<void>((done) => requestAnimationFrame(() => done()));
      });
      expect(mounted.viewport.scrollTop).toBe(220);
      await act(async () => { complete(); });
      expect(mounted.viewport.querySelector('[data-message-client-id="following"]')).not.toBeNull();
      expect(result.current.readingLocation?.section.getSnapshot().loadingNewer).toBe(false);
      expect(mounted.viewport.scrollTop).toBe(260);
      expect(mounted.viewport.querySelector('[data-render-item-key="msg-older"]')?.getBoundingClientRect().top).toBe(-140);
    } finally {
      complete();
      mounted.dispose();
      unmount();
      history.mockRestore();
    }
  });

  it.each(['wheel', 'touch'] as const)('prefetches down by %s on a short section, pauses after failure, and retries by click', async (input) => {
    const target = { ...older, id: 'old-stored', createdAt: new Date(1).toISOString() };
    const latest = { ...recent, id: 'recent-stored', createdAt: new Date(10).toISOString() };
    const pageAfter = vi.fn().mockResolvedValueOnce({
      version: 1, items: projectHistoryView([target], false, true),
      hasMoreOlder: false, prevCursor: null, hasMoreNewer: true, nextNewerCursor: target.id, reachedStoredEnd: false,
    }).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce({
      version: 1, items: projectHistoryView([latest], false, true),
      hasMoreOlder: true, prevCursor: latest.id, hasMoreNewer: false, nextNewerCursor: null, reachedStoredEnd: true,
    });
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([latest], false, true), hasMore: false, nextCursor: null }),
      pageAfter, details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const { section } = (await tail.openReadingWindowFrom({ anchorId: target.id }, () => true, () => true))!;
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const load = vi.fn(async () => {
      const outcome = await section.loadNewer();
      return section.getSnapshot().newerError ? 'failed' as const : outcome === 'extended' ? outcome : 'stale' as const;
    });
    const mounted = mountStream(`short-section-prefetch-${input}`, undefined, 'outline', [latest], {
      readingLocation: { tail, section }, onResumeTimeline: async () => {}, onLoadFollowingMessages: load,
    });
    const down = () => {
      if (input === 'wheel') fireEvent.wheel(mounted.viewport, { deltaY: 38 });
      else {
        fireEvent.touchStart(mounted.viewport, { touches: [{ clientY: 100 }] });
        fireEvent.touchMove(mounted.viewport, { touches: [{ clientY: 60 }] });
        fireEvent.touchEnd(mounted.viewport);
      }
    };
    try {
      mounted.resizeContent(400);
      await act(async () => { down(); });
      expect(load).toHaveBeenCalledOnce();
      expect(section.getSnapshot().newerError).toBeInstanceOf(Error);
      await act(async () => { down(); });
      expect(load).toHaveBeenCalledOnce();
      await act(async () => { fireEvent.click(mounted.viewport.querySelector('[data-history-gap] button')!); });
      expect(load).toHaveBeenCalledTimes(2);
      expect(section.getSnapshot()).toMatchObject({ hasMoreNewer: false, newerError: null });
      expect(mounted.viewport.querySelector('[data-message-client-id="recent"]')).not.toBeNull();
    } finally {
      mounted.dispose();
      history.mockRestore();
    }
  });

  it('reanchors at the same pixel before paint when the forward section reconnects to the live tail', async () => {
    const target = { ...older, id: 'old-stored', createdAt: new Date(1).toISOString() };
    const latest = { ...recent, id: 'recent-stored', createdAt: new Date(10).toISOString() };
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, items: projectHistoryView([latest], false, true), hasMore: false, nextCursor: null }),
      pageAfter: async (opts) => ({ version: 1, items: projectHistoryView(opts.inclusive ? [target] : [latest], false, true),
        hasMoreOlder: !opts.inclusive, prevCursor: opts.inclusive ? null : latest.id,
        hasMoreNewer: !!opts.inclusive, nextNewerCursor: opts.inclusive ? target.id : null, reachedStoredEnd: !opts.inclusive }),
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const { result, unmount } = renderHook(() => useSessionMessageNavigation('reading-handoff-pixel', null, undefined, false));
    const mounted = mountStream('reading-handoff-pixel', undefined, 'outline', [latest], {}, false,
      (viewport) => viewport.querySelector('[data-history-gap]') ? 0 : 40);
    try {
      await act(async () => { await result.current.locateNavRailTarget(target.clientId); });
      act(() => mounted.renderStream([latest], 'outline', result.current));
      act(() => {
        mounted.viewport.scrollTop = 100;
        fireEvent.scroll(mounted.viewport);
      });
      const bounds = () => mounted.viewport.querySelector('[data-message-client-id="older"]')!
        .closest('[data-render-item-key]')!.getBoundingClientRect().top;
      expect(bounds()).toBe(-20);
      await act(async () => { fireEvent.click(mounted.viewport.querySelector('[data-history-gap] button')!); });
      act(() => mounted.renderStream([latest], 'outline', result.current));
      expect(result.current.readingLocation).toBeNull();
      expect(mounted.viewport.querySelector('[data-history-gap]')).toBeNull();
      expect(bounds()).toBe(-20);
      expect(mounted.viewport.scrollTop).toBe(140);
      expect(focus).not.toHaveBeenCalled();
      expect(mounted.viewport.querySelector('[data-message-client-id="recent"]')).not.toBeNull();
    } finally {
      mounted.dispose();
      unmount();
      history.mockRestore();
      focus.mockRestore();
    }
  });

  it('switches from a historical section to the same session’s sidebar hit before focusing it', async () => {
    const sessionId = 'sidebar-hit-while-reading';
    const target = { ...older, id: 'stored-old', createdAt: new Date(1).toISOString() };
    const latest = { ...recent, id: 'stored-tail', createdAt: new Date(1200).toISOString() };
    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async before => ({ version: 1, items: projectHistoryView(before ? [target] : [latest], false, true),
        nextCursor: null, hasMore: false }),
      pageAfter: async () => ({ version: 1, items: projectHistoryView([target], false, true),
        hasMoreOlder: false, prevCursor: null, hasMoreNewer: true, nextNewerCursor: target.id, reachedStoredEnd: false }),
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const snapshot = vi.spyOn(makerChatStore, 'getSnapshot').mockReturnValue({
      ...makerChatStore.getSnapshot(sessionId), messages: [latest],
    });
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const mounted = mountStream(sessionId, undefined, 'outline', [latest], { onResumeTimeline: vi.fn() });
    const { result, unmount } = renderHook(() => useSessionMessageNavigation(sessionId, null, undefined, false));
    try {
      await act(async () => { requestChatTaskFocus(sessionId, target.clientId, 'history-search'); });
      act(() => mounted.renderStream([latest], 'outline', result.current));
      const previous = result.current.readingLocation?.section;
      expect(previous?.isActive()).toBe(true);
      expect(mounted.viewport.querySelector('[data-history-gap]')).not.toBeNull();
      expect(mounted.viewport.querySelector('[data-message-client-id="recent"]')).toBeNull();
      const consumed = vi.fn();
      const jump = { kind: 'conversation-search' as const, sessionId, messageId: latest.id, messageClientId: latest.clientId };
      act(() => { result.current.jumpToSearchHit(jump, consumed); });
      act(() => mounted.renderStream([latest], 'outline', result.current));
      expect(consumed).toHaveBeenCalledTimes(1);
      expect(previous?.isActive()).toBe(false);
      expect(mounted.viewport.querySelector('[data-history-gap]')).toBeNull();
      const visible = mounted.viewport.querySelector('[data-message-client-id="recent"]');
      expect(visible).not.toBeNull();
      expect(focus.mock.calls.at(-1)?.[0].getTarget()).toBe(visible);
      const count = focus.mock.calls.length;
      act(() => { result.current.jumpToSearchHit(jump, consumed); });
      act(() => mounted.renderStream([latest], 'outline', result.current));
      expect(focus).toHaveBeenCalledTimes(count + 1);
    } finally {
      unmount();
      mounted.dispose();
      focus.mockRestore();
      snapshot.mockRestore();
      history.mockRestore();
    }
  });

  it.each([false, true])('saves the viewport on leave only for a consumed follow request (%s)', (consumeBeforeLeaving) => {
    const sessionId = `follow-on-leave-${consumeBeforeLeaving}`;
    const view = mountStream(sessionId);
    try {
      const openLatest = () => {
        resetSessionScrollToLatest(sessionId);
        requestFollowLatest(sessionId);
      };
      if (consumeBeforeLeaving) act(openLatest);
      view.viewport.scrollTop = 100;
      fireEvent.wheel(view.viewport, { deltaY: -100 });
      act(() => flushSync(() => {
        if (!consumeBeforeLeaving) openLatest();
        view.root.render(null);
      }));

      expect(readSessionScroll(sessionId)).toMatchObject({
        viewportTopKey: consumeBeforeLeaving ? 'msg-recent' : '',
        isNearBottom: !consumeBeforeLeaving,
      });
    } finally {
      view.dispose();
    }
  });

  it('stays at the latest messages when an old search target arrives later', () => {
    const sessionId = 'follow-after-missing-search-target';
    const view = mountStream(sessionId, older.clientId);
    try {
      act(() => requestFollowLatest(sessionId));
      act(() => view.renderStream([older, recent]));
      act(() => view.root.render(null));

      expect(readSessionScroll(sessionId)).toMatchObject({ isNearBottom: true });
    } finally {
      view.dispose();
    }
  });

  it('applies a follow-latest request made while retained in hidden Activity on reveal', async () => {
    const sessionId = 'follow-latest-while-retained-hidden';
    const messages = Array.from({ length: 220 }, (_, index): ChatMessage => ({
      clientId: `message-${index}`,
      role: 'user',
      content: `Message ${index}`,
    }));
    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-message-100',
      restoreClientId: 'message-100',
      offset: 20,
      isNearBottom: false,
    });
    const view = mountStream(sessionId, undefined, undefined, messages, {}, true);
    try {
      expect(view.viewport.querySelector('[data-message-client-id="message-219"]:not([data-message-placeholder])')).toBeNull();
      act(() => {
        view.setActivityMode('hidden');
        view.renderStream(messages);
      });
      act(() => {
        resetSessionScrollToLatest(sessionId);
        requestFollowLatest(sessionId);
      });
      act(() => {
        view.setActivityMode('visible');
        view.renderStream(messages);
      });
      await act(async () => {
        await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())));
      });

      expect(view.viewport.querySelector('[data-message-client-id="message-219"]:not([data-message-placeholder])')).not.toBeNull();
      expect(readSessionScroll(sessionId)).toMatchObject({ isNearBottom: true });
    } finally {
      view.dispose();
    }
  });

  it.each(['new-message', 'bookmark-invalidated'] as const)(
    'moves to the latest messages after a hidden %s event', async (event) => {
      const sessionId = `retained-hidden-${event}`;
      const messages = Array.from({ length: 220 }, (_, index): ChatMessage => ({
        clientId: `message-${index}`,
        role: 'user',
        content: `Message ${index}`,
      }));
      saveSessionScroll(sessionId, {
        windowAnchorKey: null,
        viewportTopKey: 'msg-message-100',
        restoreClientId: 'message-100',
        offset: 0,
        isNearBottom: false,
        readingTail: resolveHistoryReadingTail(undefined, messages),
      });
      const view = mountStream(sessionId, undefined, 'raw', messages, {}, true);
      const latest = event === 'new-message'
        ? [...messages, { clientId: 'message-220', role: 'assistant' as const, content: 'New reply' }]
        : messages;
      const latestClientId = event === 'new-message' ? 'message-220' : 'message-219';
      try {
        expect(view.viewport.querySelector('[data-message-client-id="message-100"]:not([data-message-placeholder])')).not.toBeNull();
        fireEvent.wheel(view.viewport, { deltaY: -20 });
        act(() => {
          view.setActivityMode('hidden');
          view.renderStream(messages, 'raw');
        });
        if (event === 'new-message') {
          act(() => view.renderStream(latest, 'raw'));
        } else {
          act(() => invalidateSessionScrollBookmark(sessionId));
        }
        act(() => {
          view.setActivityMode('visible');
          view.renderStream(latest, 'raw');
        });
        await act(async () => {
          await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())));
        });

        expect(view.viewport.querySelector(`[data-message-client-id="${latestClientId}"]:not([data-message-placeholder])`)).not.toBeNull();
        expect(readSessionScroll(sessionId)).toMatchObject({ isNearBottom: true });
      } finally {
        view.dispose();
      }
    },
  );

  it('preserves the saved reading position when the retained message tail is unchanged', async () => {
    const sessionId = 'retained-hidden-unchanged-tail';
    const messages = Array.from({ length: 220 }, (_, index): ChatMessage => ({
      clientId: `message-${index}`,
      role: 'user',
      content: `Message ${index}`,
    }));
    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-message-100',
      restoreClientId: 'message-100',
      offset: 0,
      isNearBottom: false,
      readingTail: resolveHistoryReadingTail(undefined, messages),
    });
    const view = mountStream(sessionId, undefined, 'raw', messages, {}, true);
    try {
      fireEvent.wheel(view.viewport, { deltaY: -20 });
      act(() => {
        view.setActivityMode('hidden');
        view.renderStream(messages, 'raw');
      });
      act(() => {
        view.setActivityMode('visible');
        view.renderStream(messages, 'raw');
      });
      await act(async () => {
        await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())));
      });

      expect(view.viewport.querySelector('[data-message-client-id="message-100"]:not([data-message-placeholder])')).not.toBeNull();
      expect(view.viewport.querySelector('[data-message-client-id="message-219"]:not([data-message-placeholder])')).toBeNull();
    } finally {
      view.dispose();
    }
  });

  it('restores the retained reading position while the unchanged tail is being revalidated', () => {
    const sessionId = 'retained-hidden-unchanged-pending-tail';
    const messages = [older, recent];
    const view = mountStream(sessionId, undefined, 'raw', messages, {}, true);
    try {
      fireEvent.wheel(view.viewport, { deltaY: -20 });
      view.viewport.scrollTop = 100;
      fireEvent.scroll(view.viewport);
      act(() => {
        view.setActivityMode('hidden');
        view.renderStream(messages, 'raw');
      });
      expect(readSessionScroll(sessionId)).toMatchObject({ viewportTopKey: 'msg-older', offset: 20, isNearBottom: false });
      view.viewport.scrollTop = 0;
      act(() => {
        view.setActivityMode('visible');
        view.renderStream(messages, 'outline');
      });
      expect(view.viewport.scrollTop).toBe(100);
      act(() => view.renderStream(messages, 'raw'));
      expect(view.viewport.scrollTop).toBe(100);
    } finally {
      view.dispose();
    }
  });

  it('waits for the retained reading tail before deciding whether to restore an old anchor', async () => {
    const sessionId = 'retained-hidden-tail-not-ready';
    const messages = Array.from({ length: 220 }, (_, index): ChatMessage => ({
      clientId: `message-${index}`,
      role: 'user',
      content: `Message ${index}`,
    }));
    const latest = [...messages, { clientId: 'message-220', role: 'assistant' as const, content: 'New reply' }];
    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-message-100',
      restoreClientId: 'message-100',
      offset: 0,
      isNearBottom: false,
      readingTail: resolveHistoryReadingTail(undefined, messages),
    });
    const view = mountStream(sessionId, undefined, 'outline', messages, {}, true);
    try {
      fireEvent.wheel(view.viewport, { deltaY: -20 });
      act(() => {
        view.setActivityMode('hidden');
        view.renderStream(messages, 'outline');
      });
      act(() => view.renderStream(latest, 'outline'));
      act(() => {
        view.setActivityMode('visible');
        view.renderStream(latest, 'outline');
      });

      expect(view.viewport.querySelector('[data-message-client-id="message-100"]:not([data-message-placeholder])')).not.toBeNull();
      act(() => view.renderStream(latest, 'raw'));
      await act(async () => {
        await new Promise<void>((resolveFrame) => requestAnimationFrame(() => requestAnimationFrame(() => resolveFrame())));
      });

      expect(view.viewport.querySelector('[data-message-client-id="message-220"]:not([data-message-placeholder])')).not.toBeNull();
      expect(readSessionScroll(sessionId)).toMatchObject({ isNearBottom: true });
    } finally {
      view.dispose();
    }
  });

  it('still centers a search result after the viewport corrects its scroll position mid-jump', () => {
    const useViewport = messageViewport.useMessageViewport;
    const viewportHook = vi.spyOn(messageViewport, 'useMessageViewport');
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    let correctViewport = false;
    viewportHook.mockImplementation((options) => {
      const viewport = useViewport(options);
      return { ...viewport, syncViewport: () => {
        if (correctViewport) {
          correctViewport = false;
          options.runProgrammaticScroll?.(() => { options.scrollRef.current!.scrollTop += 30; });
        }
        viewport.syncViewport();
      } };
    });
    const view = mountStream('focus-during-viewport-correction', older.clientId);
    try {
      act(() => view.renderStream([older, recent]));
      const target = view.viewport.querySelector<HTMLElement>('[data-message-client-id="older"]')!;
      target.scrollIntoView = vi.fn();
      const animation = focus.mock.calls.at(-1)![0];
      act(() => {
        correctViewport = true;
        animation.reconcile();
        animation.onFinish();
      });
      expect(correctViewport).toBe(false);
      expect(target.scrollIntoView).toHaveBeenCalledWith({ block: 'center' });
    } finally {
      view.dispose();
      focus.mockRestore();
      viewportHook.mockRestore();
    }
  });

  it('does not recreate a handled task bookmark when its mounted history view leaves', () => {
    const sessionId = 'handled-before-leaving-history';
    const view = mountStream(sessionId);
    try {
      view.viewport.scrollTop = 100;
      fireEvent.wheel(view.viewport, { deltaY: -100 });
      fireEvent.scroll(view.viewport);
      invalidateSessionScrollBookmark(sessionId);
      view.viewport.scrollTop = 80;
      fireEvent.scroll(view.viewport);
      act(() => flushSync(() => view.root.render(null)));
      expect(readSessionScroll(sessionId)).toMatchObject({ isNearBottom: true, viewportTopKey: '' });
    } finally {
      view.dispose();
    }
  });

  it('stays at the latest messages when an old reading-position lookup finishes later', async () => {
    const sessionId = 'follow-during-reading-position-lookup';
    saveSessionScroll(sessionId, {
      windowAnchorKey: null, viewportTopKey: 'msg-older',
      restoreClientId: older.clientId, offset: 20, isNearBottom: false,
    });
    let finishLookup!: (row: ChatMessage | null) => void;
    const lookup = vi.spyOn(makerChatStore, 'loadAroundMessageClientId').mockReturnValue(new Promise(resolve => {
      finishLookup = resolve;
    }));
    const view = mountStream(sessionId);
    try {
      expect(lookup).toHaveBeenCalledWith(sessionId, older.clientId, { radius: 60 });
      act(() => {
        resetSessionScrollToLatest(sessionId);
        requestFollowLatest(sessionId);
      });
      await act(async () => {
        view.renderStream([older, recent]);
        finishLookup(older);
      });

      expect(view.viewport.scrollTop).toBe(view.viewport.scrollHeight - view.viewport.clientHeight);
    } finally {
      view.dispose();
      lookup.mockRestore();
    }
  });

  it.each(['End', 'wheel'])('releases the collapsed work spacer on %s after a late scroll at the tail', (intent) => {
    const view = mountStream(`collapse-follow-${intent}`, undefined, undefined, [
      recent,
      { clientId: 'thought', role: 'thinking', content: 'Working' },
      { clientId: 'answer', role: 'assistant', content: 'Done', turnCompleted: true },
    ]);
    const { viewport } = view;
    try {
      const header = viewport.querySelector<HTMLButtonElement>('button[data-scroll-disclosure-header]')!;
      const content = viewport.firstElementChild as HTMLElement;
      const follow = () => intent === 'End'
        ? fireEvent.keyDown(header, { key: 'End' })
        : fireEvent.wheel(viewport, { deltaY: 120 });
      viewport.scrollTop = viewport.scrollHeight - viewport.clientHeight - 48;
      fireEvent.wheel(viewport, { deltaY: -48 });
      fireEvent.scroll(viewport);
      fireEvent.click(header);
      follow();
      expect(content.style.minHeight).not.toBe('');

      viewport.scrollTop = viewport.scrollHeight;
      fireEvent.click(header);
      fireEvent.scroll(viewport);
      expect(header.getAttribute('aria-expanded')).toBe('false');
      expect(content.style.minHeight).not.toBe('');
      const collapsedHeight = viewport.scrollHeight - 260;
      view.resizeContent(collapsedHeight);
      follow();
      expect(content.style.minHeight).toBe('');
      expect(viewport.scrollTop).toBe(collapsedHeight - viewport.clientHeight);
      view.resizeContent(collapsedHeight + 2 * viewport.clientHeight);
      fireEvent.scroll(viewport);
      view.notifyResize();
      expect(viewport.scrollTop).toBe(viewport.scrollHeight - viewport.clientHeight);
    } finally {
      view.dispose();
    }
  });

  const leadReply: ChatMessage = { clientId: 'lead', role: 'assistant', content: 'Report', turnCompleted: true };

  function mountLead(sessionId: string, reply = leadReply) {
    const view = mountStream(sessionId, undefined, 'raw', [reply]);
    const { viewport } = view;
    const row = viewport.querySelector<HTMLElement>(`[data-render-item-key="msg-${reply.clientId}"]`)!;
    let replyTop = 1050;
    row.getBoundingClientRect = () => new DOMRect(0, replyTop - viewport.scrollTop, 420, 750);
    view.notifyResize();
    fireEvent.scroll(viewport);
    return { ...view, row, shrinkEarlierRow(pixels: number) {
      replyTop -= pixels;
      view.resizeContent(viewport.scrollHeight - pixels);
    } };
  }

  it.each(['same', 'new'])('restores the manual bottom only for the previously read reply (%s)', (turn) => {
    const sessionId = `reopen-lead-at-bottom-${turn}`;
    const first = mountLead(sessionId);
    try {
      const { viewport } = first;
      expect(first.row.getBoundingClientRect().top).toBe(16);
      fireEvent.wheel(viewport, { deltaY: 900 });
      viewport.scrollTop = viewport.scrollHeight;
      fireEvent.scroll(viewport);
      act(() => first.root.render(null));
      expect(readSessionScroll(sessionId)?.isNearBottom).toBe(true);

      const reopened = mountLead(sessionId, turn === 'same' ? leadReply : { ...leadReply, clientId: 'next' });
      try {
        const tail = reopened.viewport;
        if (turn === 'same') {
          expect(tail.scrollTop).toBe(tail.scrollHeight - tail.clientHeight);
          reopened.resizeContent(3300);
          act(() => reopened.renderStream([leadReply, older, { ...leadReply, clientId: 'next' }, recent]));
          expect(tail.scrollTop).toBe(tail.scrollHeight - tail.clientHeight);
        } else {
          expect(reopened.row.getBoundingClientRect().top).toBe(16);
        }
      } finally {
        reopened.dispose();
      }
    } finally {
      first.dispose();
    }
  });

  it.each(['layout', 'scroll'] as const)('follows later lead turns only after passive movement (%s)', (cause) => {
    vi.useFakeTimers();
    const view = mountLead(`lead-turn-${cause}`);
    const { viewport } = view;
    try {
      act(() => vi.advanceTimersToNextFrame());
      expect(view.row.getBoundingClientRect().top).toBe(16);
      if (cause === 'layout') view.shrinkEarlierRow(45);
      viewport.scrollTop -= 45;
      fireEvent.scroll(viewport);
      const readingPosition = viewport.scrollTop;
      view.resizeContent(3300);
      act(() => view.renderStream([leadReply, older, { ...leadReply, clientId: 'next' }, recent]));
      expect(viewport.scrollTop).toBe(cause === 'layout' ? viewport.scrollHeight - viewport.clientHeight : readingPosition);
    } finally {
      view.dispose();
      vi.useRealTimers();
    }
  });

  it('treats leaving while unpinned near the bottom as following latest instead of saving a history bookmark', () => {
    const sessionId = 'leave-near-bottom-after-micro-unpin';
    const view = mountStream(sessionId);
    try {
      view.viewport.scrollTop = view.viewport.scrollHeight - view.viewport.clientHeight - 40;
      fireEvent.wheel(view.viewport, { deltaY: -20 });
      act(() => flushSync(() => {
        view.root.render(null);
      }));

      expect(readSessionScroll(sessionId)).toMatchObject({ isNearBottom: true });
    } finally {
      view.dispose();
    }
  });

  it.each(['unchanged', 'stored', 'live'] as const)('only invalidates a lazy-history bookmark if its source tail advanced (%s)', async (tail) => {
    const sessionId = `reopen-after-lazy-work-${tail}`;
    const thought: HistoryChatMessage = {
      id: 'stored-thought', clientId: 'thought', role: 'thinking', content: 'Working',
      createdAt: '2026-01-01T00:00:01Z',
    };
    const next = { ...thought, id: tail === 'live' ? 'history-live:next' : 'stored-next', clientId: 'next',
      createdAt: '2026-01-01T00:00:02Z' };
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({
        version: 1, hasMore: false, nextCursor: null,
        items: projectHistoryView([
          { ...recent, id: 'stored-recent', createdAt: '2026-01-01T00:00:00Z' },
          thought, ...(tail === 'unchanged' ? [] : [next]),
        ], tail === 'live', true),
      }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    await view.refresh();
    const lookup = vi.spyOn(makerChatStore, 'loadAroundMessageClientId').mockResolvedValue(null);
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(view);
    saveSessionScroll(sessionId, {
      windowAnchorKey: null, viewportTopKey: 'msg-older', restoreClientId: older.clientId,
      offset: 20, isNearBottom: false,
      readingTail: { storedId: thought.id },
    });
    const mounted = mountStream(sessionId);
    try {
      if (tail !== 'unchanged') {
        expect(lookup).not.toHaveBeenCalled();
        expect(readSessionScroll(sessionId)?.isNearBottom).toBe(true);
      } else {
        expect(lookup).toHaveBeenCalledExactlyOnceWith(sessionId, older.clientId, { radius: 60 });
        expect(readSessionScroll(sessionId)?.isNearBottom).toBe(false);
      }
    } finally {
      mounted.dispose();
      lookup.mockRestore();
      history.mockRestore();
      view.setActive(false);
    }
  });

  it.each(['advanced', 'unchanged', 'user scrolled', 'raw fallback'] as const)(
    'reconciles cached entry on the first fresh history (%s)', async (outcome) => {
      const sessionId = `reopen-from-disk-${outcome}`;
      const cached = { ...recent, id: 'stored-recent', createdAt: '2026-01-01T00:00:00Z' };
      const newer = { ...cached, clientId: 'newer', id: 'stored-newer', createdAt: '2026-01-01T00:00:01Z' };
      let freshRows = outcome === 'unchanged' ? [cached] : [cached, newer];
      const view = new HistoryViewController<HistoryChatMessage>({
        page: async () => {
          if (outcome === 'raw fallback') throw new Error('[UNSUPPORTED_CAPABILITY] History view unavailable');
          return { version: 1, hasMore: false, nextCursor: null, items: projectHistoryView(freshRows, false, true) };
        },
        details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
        expanded: async () => {},
      });
      await view.restoreCachedView(async () => ({
        ...view.getSnapshot(), ready: true, items: projectHistoryView([cached], false, true),
      }));
      const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(view);
      saveSessionScroll(sessionId, {
        windowAnchorKey: null, viewportTopKey: 'msg-recent', restoreClientId: recent.clientId,
        offset: 20, isNearBottom: false, readingTail: { clientId: recent.clientId },
      });
      const mounted = mountStream(sessionId, undefined, 'outline');
      try {
        expect(readSessionScroll(sessionId)?.isNearBottom).toBe(false);
        if (outcome === 'user scrolled') fireEvent.wheel(mounted.viewport, { deltaY: -20 });
        await act(async () => { await view.refresh(); });
        expect(readSessionScroll(sessionId)?.isNearBottom).toBe(outcome === 'advanced');
        if (outcome === 'raw fallback') {
          expect(view.getSnapshot().ready).toBe(false);
          history.mockReturnValue(undefined);
          act(() => mounted.renderStream([cached], 'outline'));
          expect(readSessionScroll(sessionId)?.isNearBottom).toBe(false);
          act(() => mounted.renderStream([cached, newer], 'raw'));
          expect(readSessionScroll(sessionId)?.isNearBottom).toBe(true);
        }
        if (outcome === 'unchanged') {
          freshRows = [cached, newer];
          await act(async () => { await view.refresh(); });
          expect(readSessionScroll(sessionId)?.isNearBottom).toBe(false);
        }
      } finally {
        mounted.dispose();
        history.mockRestore();
        view.setActive(false);
      }
    },
  );

  it('waits for a new raw read before invalidating a retained bookmark', () => {
    const sessionId = 'retained-raw-entry';
    saveSessionScroll(sessionId, {
      windowAnchorKey: null, viewportTopKey: '', restoreClientId: recent.clientId,
      offset: 20, isNearBottom: false, readingTail: { clientId: recent.clientId },
    });
    const retained = { kind: 'retained' } as const;
    const messages = [recent, { ...recent, clientId: 'newer' }];
    const mounted = mountStream(sessionId, undefined, retained, messages);
    try {
      mounted.viewport.scrollTop = 20;
      expect(readSessionScroll(sessionId)?.isNearBottom).toBe(false);
      expect(mounted.viewport.scrollTop).toBe(20);
      act(() => mounted.renderStream(messages, 'raw'));
      expect(readSessionScroll(sessionId)?.isNearBottom).toBe(true);
      expect(mounted.viewport.scrollTop).toBe(mounted.viewport.scrollHeight - mounted.viewport.clientHeight);
    } finally {
      mounted.dispose();
    }
  });

  it('opens at the latest message instead of a stale reading bookmark when a newer message arrived while away', () => {
    const sessionId = 'reopen-after-new-reply';
    saveSessionScroll(sessionId, {
      windowAnchorKey: null,
      viewportTopKey: 'msg-older',
      restoreClientId: older.clientId,
      offset: 20,
      isNearBottom: false,
      readingTail: { clientId: older.clientId },
    });
    const lookup = vi.spyOn(makerChatStore, 'loadAroundMessageClientId');
    const view = mountStream(sessionId);
    try {
      expect(lookup).not.toHaveBeenCalled();
      expect(readSessionScroll(sessionId)).toMatchObject({
        isNearBottom: true,
        windowAnchorKey: null,
        viewportTopKey: '',
      });
      act(() => view.renderStream([older, recent]));
      expect(view.viewport.scrollTop).toBe(view.viewport.scrollHeight - view.viewport.clientHeight);
    } finally {
      view.dispose();
      lookup.mockRestore();
    }
  });

  it('clears a stale non-bottom bookmark when leaving at bottom with unmeasurable rows', () => {
    const sessionId = 'leave-bottom-unmeasurable-pane';
    const view = mountStream(sessionId);
    try {
      saveSessionScroll(sessionId, {
        windowAnchorKey: 'msg-older',
        viewportTopKey: 'msg-older',
        offset: 80,
        isNearBottom: false,
        readingTail: { clientId: older.clientId },
      });
      const row = view.viewport.querySelector<HTMLElement>('[data-render-item-key="msg-recent"]')!;
      row.getBoundingClientRect = () => new DOMRect(0, 0, 0, 0);

      act(() => flushSync(() => {
        view.root.render(null);
      }));

      const saved = readSessionScroll(sessionId);
      expect(saved === undefined || saved.isNearBottom === true).toBe(true);
    } finally {
      view.dispose();
    }
  });

  it('retains a readingTail when saving a non-bottom bookmark before outline readiness', () => {
    const sessionId = 'leave-non-bottom-before-outline-ready';
    const view = new HistoryViewController<HistoryChatMessage>({
      page: async () => ({ version: 1, hasMore: false, nextCursor: null, items: [] }),
      details: async () => ({ version: 1, messages: [], hasMore: false, nextCursor: null }),
      expanded: async () => {},
    });
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(view);
    const mounted = mountStream(sessionId, undefined, 'outline', [older, recent]);
    try {
      mounted.viewport.scrollTop = 100;
      fireEvent.wheel(mounted.viewport, { deltaY: -100 });
      act(() => flushSync(() => {
        mounted.root.render(null);
      }));

      const saved = readSessionScroll(sessionId);
      expect(saved?.isNearBottom).toBe(false);
      expect(saved?.readingTail).toMatchObject({ clientId: recent.clientId });
    } finally {
      mounted.dispose();
      history.mockRestore();
    }
  });
});

describe('MessageStream buddy DM nav-index scope', () => {
  const buddyMessages: ChatMessage[] = Array.from({ length: 5 }, (_, index) => ({
    clientId: `dm-u${index + 1}`,
    role: 'user',
    content: `伙伴私聊提问 ${index + 1}`,
    createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString(),
  }));

  async function runCase(opts: {
    sessionId: string;
    simplifiedBotConversation: boolean;
    remoteDeviceId?: string;
    hasMoreMessages?: boolean;
  }) {
    const navIndex = vi.fn().mockResolvedValue({ entries: [], hasMore: false, nextCursor: null, clearedAtMs: null });
    const invoke = vi.fn().mockResolvedValue({ entries: [], hasMore: false, nextCursor: null, clearedAtMs: null });
    const onLoadMore = vi.fn().mockResolvedValue(false);
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => {},
      localDb: {
        messages: { navIndex, onDeleted: () => () => {} },
      },
      deviceLink: { invoke, onRemotePush: () => () => {} },
    });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const rafQueue: Array<FrameRequestCallback | null> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = null;
    });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-scroll-container')) return new DOMRect(0, 0, 1100, 700);
      return originalRect.call(this);
    });
    const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.hasAttribute('data-scroll-container') ? 700 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.hasAttribute('data-scroll-container') ? 2400 : 0;
      },
    });
    if (opts.remoteDeviceId) {
      remoteProjectsStore.setDeviceSessions(opts.remoteDeviceId, 'RemoteMac', [
        { id: opts.sessionId } as unknown as Session,
      ]);
    }
    try {
      await act(async () => {
        const stream = createElement(MessageStream, {
          sessionId: opts.sessionId,
          ownerDeviceId: opts.remoteDeviceId ?? null,
          simplifiedBotConversation: opts.simplifiedBotConversation,
          messages: buddyMessages,
          workingDir: '',
          historyLoaded: true,
          hasMoreMessages: opts.hasMoreMessages ?? true,
          onLoadMore,
        });
        root.render(
          createElement(
            MemoryRouter,
            null,
            createElement(ConfirmDialogProvider, {
              children: createElement(TooltipProvider, null, stream),
            }),
          ),
        );
        await Promise.resolve();
      });
      await act(async () => {
        for (let idx = 0; idx < rafQueue.length && idx < 16; idx += 1) {
          const cb = rafQueue[idx];
          rafQueue[idx] = null;
          cb?.(0);
        }
        await Promise.resolve();
      });
      const tickCount = container.querySelectorAll('[data-message-nav-index]').length;
      const invokedChannels = invoke.mock.calls.map((call) => call[1]);
      return { tickCount, navIndex, invokedChannels, onLoadMore };
    } finally {
      act(() => root.unmount());
      container.remove();
      remoteProjectsStore.clear();
      geometry.mockRestore();
      if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
      vi.unstubAllGlobals();
    }
  }

  it('本机伙伴私聊保留已载入提问刻度，不触发全量索引或历史分页', async () => {
    const result = await runCase({
      sessionId: 'local-buddy-dm-nav',
      simplifiedBotConversation: true,
    });
    expect(result.tickCount).toBe(5);
    expect(result.navIndex).not.toHaveBeenCalled();
    expect(result.invokedChannels).not.toContain('local-db:messages:nav-index');
    expect(result.invokedChannels).not.toContain('local-db:history:messages');
    expect(result.onLoadMore).not.toHaveBeenCalled();
  });

  it('远端伙伴私聊保留已载入提问刻度，不触发远端全量索引或旧端历史分页', async () => {
    const result = await runCase({
      sessionId: 'remote-buddy-dm-nav',
      simplifiedBotConversation: true,
      remoteDeviceId: 'remote-buddy-host',
    });
    expect(result.tickCount).toBe(5);
    expect(result.navIndex).not.toHaveBeenCalled();
    expect(result.invokedChannels).not.toContain('local-db:messages:nav-index');
    expect(result.invokedChannels).not.toContain('local-db:history:messages');
    expect(result.onLoadMore).not.toHaveBeenCalled();
  });

  it('普通任务存在未加载历史时拉取分页索引，已完整加载的任务直接复用已有刻度不发起索引请求', async () => {
    const loadedResult = await runCase({
      sessionId: 'ordinary-task-fully-loaded',
      simplifiedBotConversation: false,
      hasMoreMessages: false,
    });
    expect(loadedResult.tickCount).toBe(5);
    expect(loadedResult.navIndex).not.toHaveBeenCalled();

    const unloadedResult = await runCase({
      sessionId: 'ordinary-task-nav',
      simplifiedBotConversation: false,
      hasMoreMessages: true,
    });
    expect(unloadedResult.navIndex).toHaveBeenCalledWith('ordinary-task-nav', { clearedAtMs: null });
  });

  it('点击未加载刻度后若用户滚动正文，历史加载完成不得再把视口拉回旧目标', async () => {
    const indexedEntries = Array.from({ length: 5 }, (_, index) => ({
      id: `idx-u${index + 1}`,
      preview: `第 ${index + 1} 问`,
      sender: { createdAt: new Date(1_700_000_000_000 + index * 1000).toISOString() },
      isOwn: true,
    }));
    const loadedMessages: ChatMessage[] = indexedEntries.slice(1).map((entry, index) => ({
      clientId: entry.id,
      role: 'user',
      content: entry.preview,
      createdAt: new Date(1_700_000_001_000 + index * 1000).toISOString(),
    }));
    const allMessages: ChatMessage[] = [
      {
        clientId: 'idx-u1',
        role: 'user',
        content: '第 1 问',
        createdAt: new Date(1_700_000_000_000).toISOString(),
      },
      ...loadedMessages,
    ];
    let resolveLoad!: (value: ChatMessage | null) => void;
    const loadAroundSpy = vi
      .spyOn(makerChatStore, 'loadAroundMessageClientId')
      .mockImplementation(() => new Promise<ChatMessage | null>((resolve) => { resolveLoad = resolve; }));

    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const navIndex = vi.fn().mockResolvedValue({
      entries: indexedEntries,
      hasMore: false,
      nextCursor: null,
      clearedAtMs: null,
    });
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => {},
      localDb: {
        messages: { navIndex, onDeleted: () => () => {} },
      },
      deviceLink: { invoke: vi.fn().mockResolvedValue([]), onRemotePush: () => () => {} },
    });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const rafQueue: Array<FrameRequestCallback | null> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = null;
    });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-scroll-container')) return new DOMRect(0, 0, 1100, 700);
      if (this.getAttribute('data-message-client-id') === 'idx-u1') return new DOMRect(0, 120, 800, 40);
      return originalRect.call(this);
    });
    const originalClientHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'clientHeight');
    const originalScrollHeight = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'scrollHeight');
    Object.defineProperty(HTMLElement.prototype, 'clientHeight', {
      configurable: true,
      get() {
        return this.hasAttribute('data-scroll-container') ? 700 : 0;
      },
    });
    Object.defineProperty(HTMLElement.prototype, 'scrollHeight', {
      configurable: true,
      get() {
        return this.hasAttribute('data-scroll-container') ? 2400 : 0;
      },
    });

    const flushRaf = async () => {
      await act(async () => {
        for (let idx = 0; idx < rafQueue.length && idx < 32; idx += 1) {
          const cb = rafQueue[idx];
          rafQueue[idx] = null;
          cb?.(0);
        }
        await Promise.resolve();
      });
    };
    const renderStream = async (messages: ChatMessage[]) => {
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            null,
            createElement(ConfirmDialogProvider, {
              children: createElement(
                TooltipProvider,
                null,
                createElement(MessageStream, {
                  sessionId: 'rail-jump-cancel-session',
                  messages,
                  workingDir: '',
                  historyLoaded: true,
                  hasMoreMessages: true,
                }),
              ),
            }),
          ),
        );
        await Promise.resolve();
      });
      await flushRaf();
    };

    try {
      await renderStream(loadedMessages);
      const scrollEl = container.querySelector<HTMLElement>('[data-scroll-container]')!;
      const scrollToSpy = vi.fn();
      scrollEl.scrollTo = scrollToSpy as unknown as typeof scrollEl.scrollTo;

      const firstTick = container.querySelector<HTMLButtonElement>('[data-message-nav-index="0"]')!;
      await act(async () => {
        fireEvent.click(firstTick);
        await Promise.resolve();
      });
      expect(loadAroundSpy).toHaveBeenCalledWith(
        'rail-jump-cancel-session',
        'idx-u1',
        { radius: 60, skipBackfill: true },
        expect.any(Function),
      );
      const isCurrent = loadAroundSpy.mock.calls[0]?.[3];
      expect(isCurrent?.()).toBe(true);

      await act(async () => {
        fireEvent.wheel(scrollEl, { deltaY: -120 });
        await Promise.resolve();
      });
      expect(isCurrent?.()).toBe(false);
      scrollToSpy.mockClear();

      await act(async () => {
        resolveLoad(allMessages[0]);
        await Promise.resolve();
      });
      await renderStream(allMessages);

      expect(scrollToSpy).not.toHaveBeenCalled();
    } finally {
      loadAroundSpy.mockRestore();
      act(() => root.unmount());
      container.remove();
      geometry.mockRestore();
      if (originalClientHeight) Object.defineProperty(HTMLElement.prototype, 'clientHeight', originalClientHeight);
      if (originalScrollHeight) Object.defineProperty(HTMLElement.prototype, 'scrollHeight', originalScrollHeight);
      vi.unstubAllGlobals();
    }
  });

  it('远端导航索引因短暂断连失败后，设备重连时自动重试并补齐未加载刻度', async () => {
    const remoteDeviceId = 'dev-reconnect-nav';
    const sessionId = 'remote-reconnect-nav-session';
    const remoteSession = {
      id: sessionId,
      title: '远端重连测试',
      workingDir: '',
      createdAt: new Date(1000).toISOString(),
      updatedAt: new Date(5000).toISOString(),
    } as unknown as Session;
    remoteProjectsStore.setDeviceSessions(remoteDeviceId, 'ReconnectMac', [remoteSession]);
    remoteProjectsStore.markDeviceDisconnected(remoteDeviceId);

    const loadedMessages: ChatMessage[] = Array.from({ length: 4 }, (_, i) => ({
      clientId: `rec-u${i + 2}`,
      role: 'user',
      content: `第 ${i + 2} 问`,
      createdAt: new Date(2000 + i * 1000).toISOString(),
    }));
    const fullEntries = [
      { id: 'rec-u1', preview: '第 1 问', isOwn: true, sender: { createdAt: new Date(1000).toISOString() } },
      ...loadedMessages.map((m) => ({
        id: m.clientId,
        preview: m.content,
        isOwn: true,
        sender: { createdAt: m.createdAt },
      })),
    ];

    const invoke = vi.fn()
      .mockRejectedValueOnce(new Error('[DEVICE_LINK_NOT_CONNECTED] offline'))
      .mockResolvedValueOnce({
        entries: fullEntries,
        hasMore: false,
        nextCursor: null,
        clearedAtMs: null,
      });

    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => {},
      localDb: { messages: { navIndex: vi.fn(), onDeleted: () => () => {} } },
      deviceLink: { invoke, onRemotePush: () => () => {} },
    });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const rafQueue: Array<FrameRequestCallback | null> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = null;
    });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-scroll-container')) return new DOMRect(0, 0, 1100, 700);
      return originalRect.call(this);
    });

    const flushRaf = async () => {
      await act(async () => {
        for (let idx = 0; idx < rafQueue.length && idx < 32; idx += 1) {
          const cb = rafQueue[idx];
          rafQueue[idx] = null;
          cb?.(0);
        }
        await Promise.resolve();
      });
    };

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            null,
            createElement(ConfirmDialogProvider, {
              children: createElement(
                TooltipProvider,
                null,
                createElement(MessageStream, {
                  sessionId,
                  ownerDeviceId: remoteDeviceId,
                  messages: loadedMessages,
                  workingDir: '',
                  historyLoaded: true,
                  hasMoreMessages: true,
                }),
              ),
            }),
          ),
        );
        await Promise.resolve();
      });
      await flushRaf();
      expect(invoke).toHaveBeenCalledTimes(1);
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4);

      await act(async () => {
        remoteProjectsStore.markDeviceConnecting(remoteDeviceId);
        await Promise.resolve();
      });
      expect(invoke).toHaveBeenCalledTimes(1);

      await act(async () => {
        remoteProjectsStore.setDeviceSessions(remoteDeviceId, 'ReconnectMac', [remoteSession]);
        await vi.advanceTimersByTimeAsync(160);
      });
      await flushRaf();

      expect(invoke).toHaveBeenCalledTimes(2);
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(5);
    } finally {
      vi.useRealTimers();
      act(() => root.unmount());
      container.remove();
      geometry.mockRestore();
      remoteProjectsStore.clear();
      vi.unstubAllGlobals();
    }
  });

  it('快照后新增提问被窗口裁剪时保留导航刻度并刷新权威索引，显式删除则不保留', async () => {
    const sessionId = 'trim-post-snapshot-nav-session';
    const makeUser = (n: number): ChatMessage => ({
      clientId: `trim-u${n}`,
      role: 'user',
      content: `第 ${n} 问`,
      createdAt: new Date(1000 * n).toISOString(),
    });
    const toEntry = (m: ChatMessage) => ({
      id: m.clientId,
      preview: m.content,
      isOwn: true,
      sender: { createdAt: m.createdAt },
    });

    const initialMessages = [makeUser(1), makeUser(2), makeUser(3), makeUser(4)];
    const u5 = makeUser(5);
    const u6 = makeUser(6);
    const u7 = makeUser(7);

    let resolveRefresh: ((rows: { entries: ReturnType<typeof toEntry>[]; hasMore: boolean; nextCursor: null; clearedAtMs: null }) => void) | null = null;
    const navIndex = vi.fn()
      .mockImplementationOnce(
        () =>
          new Promise<{ entries: ReturnType<typeof toEntry>[]; hasMore: boolean; nextCursor: null; clearedAtMs: null }>((resolve) => {
            resolveRefresh = resolve;
          }),
      )
      .mockResolvedValueOnce({
        entries: [...initialMessages, u5, u6].map(toEntry),
        hasMore: false,
        nextCursor: null,
        clearedAtMs: null,
      });

    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    vi.stubGlobal('electronAPI', {
      onSelectionContextMenuAddToChat: () => () => {},
      localDb: { messages: { navIndex, onDeleted: () => () => {} } },
    });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    const rafQueue: Array<FrameRequestCallback | null> = [];
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = null;
    });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)', addEventListener() {}, removeEventListener() {},
    }));
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-scroll-container')) return new DOMRect(0, 0, 1100, 700);
      return originalRect.call(this);
    });

    const flushRaf = async () => {
      await act(async () => {
        for (let idx = 0; idx < rafQueue.length && idx < 32; idx += 1) {
          const cb = rafQueue[idx];
          rafQueue[idx] = null;
          cb?.(0);
        }
        await Promise.resolve();
      });
    };

    const renderStream = (messages: ChatMessage[], hasMoreMessages: boolean) =>
      act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            null,
            createElement(ConfirmDialogProvider, {
              children: createElement(
                TooltipProvider,
                null,
                createElement(MessageStream, {
                  sessionId,
                  messages,
                  workingDir: '',
                  historyLoaded: true,
                  hasMoreMessages,
                }),
              ),
            }),
          ),
        );
        await Promise.resolve();
      });

    try {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      await renderStream(initialMessages, false);
      await flushRaf();
      expect(navIndex).toHaveBeenCalledTimes(0);
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4);

      await renderStream([...initialMessages, u5, u6], false);
      await flushRaf();
      expect(navIndex).toHaveBeenCalledTimes(0);
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(6);

      await renderStream([u6], true);
      await flushRaf();
      expect(navIndex).toHaveBeenCalledTimes(1);

      await act(async () => {
        resolveRefresh?.({
          entries: [...initialMessages, u5, u6].map(toEntry),
          hasMore: false,
          nextCursor: null,
          clearedAtMs: null,
        });
        await Promise.resolve();
      });
      await flushRaf();
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(6);

      await renderStream([u6, u7], true);
      await flushRaf();
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(7);

      await act(async () => {
        makerChatStore.removeMessageByClientId(sessionId, u7.clientId);
        await vi.advanceTimersByTimeAsync(160);
      });
      await renderStream([u6], true);
      await flushRaf();
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(6);
      expect(navIndex).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
      act(() => root.unmount());
      container.remove();
      geometry.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it('routes nav rail jumps out of an active historical reading section or through section.locate', async () => {
    const sessionId = 'nav-rail-reading-section';
    const makeUser = (index: number, ms: number): HistoryChatMessage => ({
      id: `stored-u${index}`,
      clientId: `u${index}`,
      role: 'user',
      content: `prompt-${index}`,
      createdAt: new Date(ms).toISOString(),
    });
    const u1 = makeUser(1, 100);
    const u2 = makeUser(2, 200);
    const u3 = makeUser(3, 300);
    const u4 = makeUser(4, 400);
    const toEntry = (message: HistoryChatMessage) => ({
      id: message.clientId,
      preview: message.content,
      isOwn: true,
      sender: {
        createdAt: message.createdAt,
      },
    });
    const navEntries = [u1, u2, u3, u4].map(toEntry);
    vi.spyOn(transport, 'navIndexPageFor').mockResolvedValue({
      entries: navEntries,
      hasMore: false,
      nextCursor: null,
      clearedAtMs: null,
      source: 'native',
    });

    const tail = new HistoryViewController<HistoryChatMessage>({
      page: async (before) => {
        if (before === 'after-u2' || before === 'before-u3') {
          return {
            version: 1,
            items: projectHistoryView([u2], false, true),
            nextCursor: 'before-u2',
            hasMore: true,
          };
        }
        if (before === 'before-u2') {
          return {
            version: 1,
            items: projectHistoryView([u1], false, true),
            nextCursor: null,
            hasMore: false,
          };
        }
        return {
          version: 1,
          items: projectHistoryView([u3, u4], false, true),
          nextCursor: 'before-u3',
          hasMore: true,
        };
      },
      details: vi.fn(),
      expanded: vi.fn(),
    });
    await tail.refresh();
    const section = await tail.openReadingWindow('after-u2', (row) => row.clientId === u2.clientId, () => true);
    if (!section) throw new Error('Missing projected section');

    const historySpy = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const loadAroundSpy = vi.spyOn(makerChatStore, 'loadAroundMessageClientId').mockResolvedValue(null);
    const aroundSpy = vi.spyOn(transport, 'aroundMessagesByClientIdFor').mockResolvedValue([
      { ...u1, sessionId, role: 'user', agentMeta: null, toolUseId: null },
    ]);

    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const rafQueue: Array<FrameRequestCallback | null> = [];
    vi.stubGlobal('electronAPI', { onSelectionContextMenuAddToChat: () => () => {} });
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      unobserve() {}
      disconnect() {}
    });
    vi.stubGlobal('requestAnimationFrame', (cb: FrameRequestCallback) => {
      rafQueue.push(cb);
      return rafQueue.length;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => {
      if (id > 0 && id <= rafQueue.length) rafQueue[id - 1] = null;
    });
    vi.stubGlobal('matchMedia', (query: string) => ({
      matches: query === '(prefers-reduced-motion: reduce)',
      addEventListener() {},
      removeEventListener() {},
    }));
    vi.stubGlobal('CSS', { ...globalThis.CSS, escape: (id: string) => id });

    const scrollCalls: Array<{ top: number; behavior?: ScrollBehavior }> = [];
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const geometry = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(function (this: HTMLElement) {
      if (this.hasAttribute('data-scroll-container')) return new DOMRect(0, 0, 1100, 700);
      if (this.dataset.messageClientId === 'u4') return new DOMRect(0, 420, 600, 80);
      if (this.dataset.messageClientId === 'u1') return new DOMRect(0, 180, 600, 80);
      return originalRect.call(this);
    });

    const flushRaf = async () => {
      await act(async () => {
        for (let idx = 0; idx < rafQueue.length && idx < 32; idx += 1) {
          const cb = rafQueue[idx];
          rafQueue[idx] = null;
          cb?.(0);
        }
        await Promise.resolve();
      });
    };

    let currentReading: { section: HistoryViewController<HistoryChatMessage>; tail: HistoryViewController<HistoryChatMessage> } | null = {
      tail,
      section,
    };
    const renderWith = (
      reading: typeof currentReading,
      onExitReadingLocation?: () => void,
    ) =>
      act(async () => {
        root.render(
          createElement(
            MemoryRouter,
            null,
            createElement(ConfirmDialogProvider, {
              children: createElement(
                TooltipProvider,
                null,
                createElement(MessageStream, {
                  sessionId,
                  messages: [u3, u4],
                  workingDir: '',
                  historyLoaded: true,
                  historyReadSource: 'outline',
                  readingLocation: reading,
                  onExitReadingLocation,
                }),
              ),
            }),
          ),
        );
        await Promise.resolve();
      });

    try {
      const exitReading = vi.fn(() => {
        currentReading = null;
      });
      await renderWith(currentReading, exitReading);
      await flushRaf();

      const viewport = container.querySelector('[data-scroll-container]') as HTMLElement;
      viewport.scrollTo = ((opts: ScrollToOptions) => {
        scrollCalls.push({ top: opts.top ?? 0, behavior: opts.behavior });
      }) as HTMLElement['scrollTo'];

      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4);
      expect(container.querySelector('[data-message-client-id="u4"]')).toBeNull();

      const u1Tick = container.querySelector('[data-message-nav-index="0"]') as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(u1Tick);
        await Promise.resolve();
      });
      expect(loadAroundSpy).toHaveBeenCalledWith(
        sessionId,
        'u1',
        { radius: 60, skipBackfill: true },
        expect.any(Function),
      );
      expect(exitReading).not.toHaveBeenCalled();

      const u4Tick = container.querySelector('[data-message-nav-index="3"]') as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(u4Tick);
        await Promise.resolve();
      });
      expect(exitReading).toHaveBeenCalledTimes(1);
      expect(loadAroundSpy).toHaveBeenCalledTimes(1);

      await renderWith(currentReading, exitReading);
      await flushRaf();
      expect(container.querySelector('[data-message-client-id="u4"]')).not.toBeNull();
      expect(scrollCalls.length).toBeGreaterThan(0);

      const earliestSection = await tail.openReadingWindow('before-u2', (row) => row.clientId === u1.clientId, () => true);
      if (!earliestSection) throw new Error('Missing earliest section');
      expect(earliestSection.getSnapshot().hasMore).toBe(false);
      currentReading = { tail, section: earliestSection };
      await renderWith(currentReading, exitReading);
      await flushRaf();
      expect(container.querySelectorAll('[data-message-nav-index]')).toHaveLength(4);

      const u2Tick = container.querySelector('[data-message-nav-index="1"]') as HTMLButtonElement;
      loadAroundSpy.mockImplementationOnce(async () => {
        await tail.refresh(true);
        return u2;
      });
      const prevScrolls = scrollCalls.length;
      await act(async () => {
        fireEvent.click(u2Tick);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(exitReading).toHaveBeenCalledTimes(2);
      await renderWith(currentReading, exitReading);
      await flushRaf();
      expect(container.querySelector('[data-message-client-id="u2"]')).not.toBeNull();
      expect(scrollCalls.length).toBeGreaterThan(prevScrolls);

      const fallbackSection = await tail.openReadingWindow('after-u2', (row) => row.clientId === u2.clientId, () => true);
      if (!fallbackSection) throw new Error('Missing fallback section');
      const locateSpy = vi.spyOn(fallbackSection, 'locate');
      await renderWith({ tail, section: fallbackSection }, undefined);
      await flushRaf();

      const u1FallbackTick = container.querySelector('[data-message-nav-index="0"]') as HTMLButtonElement;
      await act(async () => {
        fireEvent.click(u1FallbackTick);
        await Promise.resolve();
        await Promise.resolve();
      });
      expect(locateSpy).toHaveBeenCalledWith('u1', u1.createdAt, expect.any(Function));
      expect(container.querySelector('[data-message-client-id="u1"]')).not.toBeNull();
    } finally {
      act(() => root.unmount());
      container.remove();
      geometry.mockRestore();
      historySpy.mockRestore();
      loadAroundSpy.mockRestore();
      aroundSpy.mockRestore();
      vi.unstubAllGlobals();
    }
  });
});
