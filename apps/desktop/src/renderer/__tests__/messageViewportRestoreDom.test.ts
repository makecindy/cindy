// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { Provider as TooltipProvider } from '@radix-ui/react-tooltip';
import ts from 'typescript';
import { act, fireEvent, renderHook } from '@testing-library/react';
import { createElement, useLayoutEffect, useState } from 'react';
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
import { requestChatTaskFocus } from '../features/right-sidebar/plugins/background-tasks/chatTaskFocusIntent';
import * as transport from '../lib/makerTransport';
import * as makerChatModule from '../lib/makerChatStore';
import { HistoryViewController, projectHistoryView } from '@cindy/maker-shared/message-window';
import { clearSessionScroll, invalidateSessionScrollBookmark, readSessionScroll, resetSessionScrollToLatest, saveSessionScroll } from '../lib/sessionScrollStore';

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
    searchProps: Pick<React.ComponentProps<typeof MessageStream>, 'readingLocation' | 'onResumeTimeline' | 'historyVisibleAfter'> = {}) {
    const container = document.body.appendChild(document.createElement('div'));
    const root = createRoot(container);
    const renderStream = (messages: ChatMessage[], historyReadSource = initialReadSource,
      navigation?: ReturnType<typeof useSessionMessageNavigation>) => {
      const stream = createElement(MessageStream, {
        ...searchProps, historyReadSource, sessionId, messages, workingDir: '', historyLoaded: true,
        readingLocation: navigation ? navigation.readingLocation : searchProps.readingLocation,
        focusMessageClientId: navigation?.focusedMessageTarget?.clientId ?? focusMessageClientId,
        focusMessageRequestId: navigation?.focusedMessageTarget?.requestId,
      });
      root.render(createElement(MemoryRouter, null,
        createElement(ConfirmDialogProvider, { children: createElement(TooltipProvider, null, stream) }),
      ));
    };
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
        return new DOMRect(0, 80 - (viewport?.scrollTop ?? 0), 600, 400);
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
      return { root, viewport: scrollContainer, renderStream, dispose, resizeContent, notifyResize };
    } catch (error) {
      dispose();
      throw error;
    }
  }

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
    const section = await tail.openReadingWindow('successor', row => row.id === target.id, () => true);
    if (!section) throw new Error('Missing projected section');
    const history = vi.spyOn(makerChatModule, 'getRemoteHistoryView').mockReturnValue(tail);
    const resume = vi.fn(async () => {});
    const focus = vi.spyOn(focusAnimation, 'animateFocusScroll').mockReturnValue(() => {});
    const mounted = mountStream('search-reading-window', target.clientId, 'outline', [latest], {
      readingLocation: { tail, section }, onResumeTimeline: resume, historyVisibleAfter: 34,
    });
    try {
      const exact = mounted.viewport.querySelector('[data-message-client-id="18454-client-0034"]');
      expect(exact).not.toBeNull();
      expect(focus.mock.calls.at(-1)?.[0].getTarget()).toBe(exact);
      expect(mounted.viewport.querySelector('[data-message-client-id="before-promotion"]')).toBeNull();
      expect(mounted.viewport.querySelector('[data-message-client-id="recent"]')).toBeNull();
      const gap = mounted.viewport.querySelector('[data-history-gap] button');
      expect(gap).not.toBeNull();
      await act(async () => { fireEvent.click(gap!); });
      expect(resume).toHaveBeenCalledWith(target);
    } finally {
      mounted.dispose();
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
      details: vi.fn(), expanded: vi.fn(),
    });
    await tail.refresh();
    const row = { ...target, sessionId, role: 'user' as const, agentMeta: null, toolUseId: null };
    const around = vi.spyOn(transport, 'aroundMessagesByClientIdFor').mockResolvedValue([
      row, { ...row, id: 'next', clientId: 'next' },
    ]);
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
      around.mockRestore();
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
