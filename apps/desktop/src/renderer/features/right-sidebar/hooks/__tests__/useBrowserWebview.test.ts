// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useBrowserComment, type UseBrowserCommentResult } from '../../plugins/web-browser/useBrowserComment';
import {
  BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  type BrowserCommentCommandEnvelope,
  type BrowserCommentTargetInfo,
} from '../../../../../shared/browserComment';

import type { UseBrowserWebviewResult } from '../useBrowserWebview';
import {
  BROWSER_NAVIGATION_FUSE_LIMIT,
  useBrowserWebview,
} from '../useBrowserWebview';
import {
  clearAllBrowserTabNavigations,
  consumeBrowserTabNavigation,
  peekBrowserTabNavigation,
  queueBrowserTabNavigation,
  settleBrowserTabNavigation,
} from '../../lib/browserTabNavigation';
import {
  applyBrowserAutomationFeedback,
  getBrowserTabAutomationFeedback,
  resetBrowserAutomationFeedback,
} from '../../lib/browserAutomationFeedback';

interface MockWebview {
  isConnected?: boolean;
  getWebContentsId?: ReturnType<typeof vi.fn>;
  send: ReturnType<typeof vi.fn>;
  addEventListener: ReturnType<typeof vi.fn>;
  removeEventListener: ReturnType<typeof vi.fn>;
  dispatch: (type: string, event?: Record<string, unknown>, commit?: boolean) => void;
  getURL: ReturnType<typeof vi.fn>;
  loadURL: ReturnType<typeof vi.fn>;
  setAttribute: ReturnType<typeof vi.fn>;
  canGoBack: ReturnType<typeof vi.fn>;
  canGoForward: ReturnType<typeof vi.fn>;
  reload: ReturnType<typeof vi.fn>;
  goBack: ReturnType<typeof vi.fn>;
  goForward: ReturnType<typeof vi.fn>;
  stop: ReturnType<typeof vi.fn>;
}

const commentMocks = vi.hoisted(() => ({ append: vi.fn() }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/lib/composerDraftStore', () => ({
  appendBrowserCommentToDraft: commentMocks.append,
  getDraft: () => ({ browserComments: [] }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn() } }));
vi.mock('@/features/cc-agent/newMakerDraftRightSidebar', () => ({
  composerDraftKeyForRightSidebarSession: (sessionId: string) => sessionId,
}));

let mockWebview: MockWebview;

type MockPoolEntry = {
  wrapper: HTMLDivElement;
  webview: MockWebview;
  guestFailure: null | {
    kind: 'render-process-gone' | 'unresponsive';
    reason: string;
  };
};

const poolMocks = vi.hoisted(() => ({
  releaseListeners: new Set<(tabId: string) => void>(),
  entryCreatedListeners: new Set<(tabId: string) => void>(),
  currentEntry: null as MockPoolEntry | null,
  fireRelease(tabId: string) {
    this.currentEntry = null;
    for (const cb of [...this.releaseListeners]) cb(tabId);
  },
  fireEntryCreated(tabId: string) {
    for (const cb of [...this.entryCreatedListeners]) cb(tabId);
  },
}));

const bridgeMocks = vi.hoisted(() => ({
  resourceCb: null as ((event: Record<string, unknown>) => void) | null,
  consumePendingKillCause: undefined as unknown as ReturnType<typeof vi.fn>,
}));

vi.mock('../../lib/browserWebviewPool', () => ({
  browserWebviewPool: {
    acquire: vi.fn(() => {
      if (poolMocks.currentEntry) return poolMocks.currentEntry;
      const entry: MockPoolEntry = {
        wrapper: document.createElement('div'),
        webview: mockWebview,
        guestFailure: null,
      };
      poolMocks.currentEntry = entry;
      poolMocks.fireEntryCreated('tab-a');
      return entry;
    }),
    peek: vi.fn(() => poolMocks.currentEntry),
    onRelease: vi.fn((cb: (tabId: string) => void) => {
      poolMocks.releaseListeners.add(cb);
      return () => poolMocks.releaseListeners.delete(cb);
    }),
    onEntryCreated: vi.fn((cb: (tabId: string) => void) => {
      poolMocks.entryCreatedListeners.add(cb);
      return () => poolMocks.entryCreatedListeners.delete(cb);
    }),
  },
}));

vi.mock('../../lib/rsbBrowserBridge', () => {
  bridgeMocks.consumePendingKillCause = vi.fn(() => null);
  return {
    reportRsbBrowserTab: vi.fn(),
    subscribeTabResourceEvent: vi.fn(
      (_tabId: string, cb: (event: Record<string, unknown>) => void) => {
        bridgeMocks.resourceCb = cb;
        return () => {
          bridgeMocks.resourceCb = null;
        };
      },
    ),
    consumePendingKillCause: (tabId: string) => bridgeMocks.consumePendingKillCause(tabId),
  };
});

function makeMockWebview(initialUrl: string): MockWebview {
  const listeners = new Map<string, Set<(event: Record<string, unknown>) => void>>();
  let committedUrl = initialUrl;
  return {
    send: vi.fn(),
    addEventListener: vi.fn((type: string, listener: (event: Record<string, unknown>) => void) => {
      const set = listeners.get(type) ?? new Set();
      set.add(listener);
      listeners.set(type, set);
    }),
    removeEventListener: vi.fn((type: string, listener: (event: Record<string, unknown>) => void) => {
      listeners.get(type)?.delete(listener);
    }),
    dispatch: (type: string, event: Record<string, unknown> = {}, commit = true) => {
      if (commit && typeof event.url === 'string' && (
        type === 'did-navigate' || (type === 'did-navigate-in-page' && event.isMainFrame === true)
      )) {
        committedUrl = event.url;
      }
      for (const listener of listeners.get(type) ?? []) {
        listener(event);
      }
    },
    getURL: vi.fn(() => committedUrl),
    loadURL: vi.fn(),
    setAttribute: vi.fn(),
    canGoBack: vi.fn(() => false),
    canGoForward: vi.fn(() => false),
    reload: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    stop: vi.fn(),
  };
}

function HookProbe({
  onResult,
  visible,
}: {
  onResult: (result: UseBrowserWebviewResult) => void;
  visible?: boolean;
}) {
  const result = useBrowserWebview('tab-a', 'session-a', visible);
  onResult(result);
  return null;
}

function CommentProbe({ onResult }: {
  onResult: (browser: UseBrowserWebviewResult, comment: UseBrowserCommentResult) => void;
}) {
  const browser = useBrowserWebview('tab-a', 'session-a', true);
  const comment = useBrowserComment('tab-a', 'session-a', browser.webview, () => browser.url);
  onResult(browser, comment);
  return null;
}

describe('useBrowserWebview', () => {
  beforeEach(() => {
    mockWebview = makeMockWebview('https://www.taptap.cn/');
    poolMocks.currentEntry = null;
  });

  afterEach(() => {
    clearAllBrowserTabNavigations();
    cleanup();
    vi.clearAllMocks();
    vi.unstubAllGlobals();
    poolMocks.releaseListeners.clear();
    poolMocks.entryCreatedListeners.clear();
    bridgeMocks.resourceCb = null;
  });

  it('does not materialize a tab without explicit visibility', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    const acquire = vi.mocked(browserWebviewPool.acquire);
    let result: UseBrowserWebviewResult | null = null;

    render(createElement(HookProbe, { onResult: (next) => { result = next; } }));

    expect(acquire).not.toHaveBeenCalled();
    expect(result!.wrapper).toBeNull();
    expect(result!.webview).toBeNull();
  });

  it('does not materialize a hidden tab until it becomes visible', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    const acquire = vi.mocked(browserWebviewPool.acquire);
    let result: UseBrowserWebviewResult | null = null;
    const view = render(
      createElement(HookProbe, { visible: false, onResult: (next) => { result = next; } }),
    );

    expect(acquire).not.toHaveBeenCalled();
    expect(result!.wrapper).toBeNull();

    view.rerender(
      createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }),
    );

    expect(acquire).toHaveBeenCalledTimes(1);
    expect(result!.wrapper).not.toBeNull();
    expect(result!.webview).toBe(mockWebview);
  });

  it('keeps an existing wrapper stable when a visible tab becomes hidden', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    const existing: MockPoolEntry = {
      wrapper: document.createElement('div'),
      webview: mockWebview,
      guestFailure: null,
    };
    poolMocks.currentEntry = existing;
    let result: UseBrowserWebviewResult | null = null;

    const view = render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    expect(browserWebviewPool.acquire).toHaveBeenCalledOnce();
    expect(result!.wrapper).toBe(existing.wrapper);
    expect(result!.webview).toBe(mockWebview);

    view.rerender(createElement(HookProbe, {
      visible: false,
      onResult: (next) => { result = next; },
    }));

    expect(result!.wrapper).toBe(existing.wrapper);
    expect(result!.webview).toBe(mockWebview);
  });

  it('observes an entry explicitly created while hidden without navigating it', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: false,
      onResult: (next) => { result = next; },
    }));

    act(() => {
      browserWebviewPool.acquire('tab-a');
    });

    expect(browserWebviewPool.acquire).toHaveBeenCalledOnce();
    expect(result!.wrapper).not.toBeNull();
    expect(result!.webview).toBe(mockWebview);
    expect(mockWebview.addEventListener).toHaveBeenCalledWith(
      'render-process-gone',
      expect.any(Function),
    );
    expect(mockWebview.loadURL).not.toHaveBeenCalled();
  });

  it('restores a guest crash captured before hidden hook listeners bind', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    bridgeMocks.consumePendingKillCause.mockReturnValueOnce('memory');
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: false,
      onResult: (next) => { result = next; },
    }));

    act(() => {
      const entry = browserWebviewPool.acquire('tab-a');
      entry.guestFailure = { kind: 'render-process-gone', reason: 'killed' };
    });

    expect(result!.crash).toEqual({ reason: 'killed', cause: 'resource-memory' });
  });

  it.each(['link', 'same document'])('keeps a guest %s navigation ahead of an uncommitted preview', (kind) => {
    let browser!: UseBrowserWebviewResult;
    render(createElement(HookProbe, { visible: true, onResult: (value) => { browser = value; } }));
    const pending = queueBrowserTabNavigation('tab-a', 'https://example.com/preview', { deferred: true });
    const destination = kind === 'link' ? 'https://example.com/linked' : 'https://www.taptap.cn/#linked';
    act(() => {
      if (kind === 'link') {
        mockWebview.dispatch('will-navigate', { url: destination });
        expect(peekBrowserTabNavigation('tab-a')).toBeUndefined();
        mockWebview.dispatch('did-navigate', { url: destination });
      } else {
        mockWebview.dispatch('did-navigate-in-page', { url: destination, isMainFrame: true });
      }
      settleBrowserTabNavigation('tab-a', pending, true);
    });
    expect(browser.url).toBe(destination);
    expect(consumeBrowserTabNavigation('tab-a')).toBeUndefined();
  });

  it('keeps the deferred preview through child events, host navigation and hidden guest navigation', async () => {
    let browser!: UseBrowserWebviewResult;
    const onResult = (value: UseBrowserWebviewResult) => { browser = value; };
    const hostTarget = 'https://www.taptap.cn/#host';
    const hostLoad = Promise.withResolvers<void>();
    mockWebview.loadURL.mockReturnValueOnce(hostLoad.promise);
    const view = render(createElement(HookProbe, { visible: true, onResult }));
    act(() => browser.navigate(hostTarget));
    const pending = queueBrowserTabNavigation('tab-a', 'https://example.com/preview', { deferred: true });
    act(() => {
      mockWebview.dispatch('did-navigate-in-page', { url: 'https://child.example.com/#linked', isMainFrame: false });
      mockWebview.dispatch('did-navigate-in-page', { url: hostTarget, isMainFrame: true });
    });
    expect(peekBrowserTabNavigation('tab-a')).toBe(pending);
    await act(async () => hostLoad.resolve());
    view.rerender(createElement(HookProbe, { visible: false, onResult }));
    act(() => {
      mockWebview.dispatch('will-navigate', { url: 'https://example.com/background' });
      mockWebview.dispatch('did-navigate-in-page', { url: 'https://www.taptap.cn/#background', isMainFrame: true });
    });
    expect(peekBrowserTabNavigation('tab-a')).toBe(pending);
  });

  it('keeps the top-level comment URL after child navigation and follows main navigation', async () => {
    let browser: UseBrowserWebviewResult | null = null;
    let comment: UseBrowserCommentResult | null = null;
    vi.stubGlobal('electronAPI', {
      rsbBrowserBridge: {
        captureScreenshotData: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]) })),
      },
      cacheImageFromBuffer: vi.fn(async () => ({ url: 'xdt-image://cached/comment.png' })),
    });
    mockWebview.send.mockImplementation((command: string, envelope: BrowserCommentCommandEnvelope) => {
      queueMicrotask(() => mockWebview.dispatch('ipc-message', {
        channel: BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
        args: [{ requestId: envelope.requestId, command, ok: true }],
      }));
    });
    render(createElement(CommentProbe, {
      onResult: (nextBrowser, nextComment) => { browser = nextBrowser; comment = nextComment; },
    }));
    act(() => comment!.toggle());
    await waitFor(() => expect(comment!.mode).toBe('selecting'));
    mockWebview.canGoBack.mockReturnValue(true);
    act(() => mockWebview.dispatch('did-navigate-in-page', {
      url: 'https://child.example.com/frame#tick', isMainFrame: false,
    }));
    expect(browser!.url).toBe('https://www.taptap.cn/');
    expect(browser!.canGoBack).toBe(true);
    expect(comment!.mode).toBe('selecting');
    const target: BrowserCommentTargetInfo = {
      kind: 'element', markerNumber: 1, point: { x: 10, y: 20 },
      viewport: { width: 800, height: 600 }, region: null, selectedText: null,
      immediate: false, targetTag: 'button', targetLabel: 'Save', targetRole: 'button',
      targetSelector: '#save', targetPath: 'html > body > button', nearbyText: 'Save',
      themeVariant: 'light', designBaseline: null,
    };
    act(() => mockWebview.dispatch('ipc-message', {
      channel: BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, args: [target],
    }));
    act(() => comment!.submit('Keep this target'));
    await waitFor(() => expect(commentMocks.append).toHaveBeenCalledOnce());
    expect(commentMocks.append.mock.calls[0]?.[1]).toMatchObject({
      pageUrl: 'https://www.taptap.cn/', target, comment: 'Keep this target',
    });
    await waitFor(() => expect(comment!.mode).toBe('selecting'));
    act(() => mockWebview.dispatch('did-navigate-in-page', {
      url: 'https://www.taptap.cn/#next', isMainFrame: true,
    }));
    expect(browser!.url).toBe('https://www.taptap.cn/#next');
    expect(comment!.mode).toBe('off');
  });

  it('restores the real webview URL when an optimistic navigation is aborted', async () => {
    const pending = Promise.withResolvers<void>();
    mockWebview.loadURL.mockReturnValueOnce(pending.promise);
    let result: UseBrowserWebviewResult | null = null;
    const current = () => {
      if (result === null) throw new Error('hook result was not captured');
      return result;
    };
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    expect(current().url).toBe('https://www.taptap.cn/');

    act(() => {
      current().navigate('https://www.google.com/');
    });
    expect(current().url).toBe('https://www.google.com/');

    act(() => {
      mockWebview.dispatch('did-fail-load', { errorCode: -3 });
    });
    expect(current().url).toBe('https://www.google.com/');
    expect(current().isLoading).toBe(true);

    await act(async () => pending.reject(new Error('ERR_ABORTED (-3) loading requested URL')));

    expect(current().url).toBe('https://www.taptap.cn/');
    expect(current().isLoading).toBe(false);
  });

  it('does not publish redirect intermediates as committed URLs', () => {
    let result: UseBrowserWebviewResult | null = null;
    const current = () => {
      if (result === null) throw new Error('hook result was not captured');
      return result;
    };
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => {
      mockWebview.dispatch('did-redirect-navigation', {
        url: 'https://accounts.example.com/authorize',
      });
    });
    expect(current().url).toBe('https://www.taptap.cn/');

    act(() => {
      mockWebview.dispatch('did-navigate', {
        url: 'https://www.taptap.cn/auth/callback',
      });
    });
    expect(current().url).toBe('https://www.taptap.cn/auth/callback');
  });

  it('stops programmatic navigation bursts and reload clears the fuse', () => {
    let result: UseBrowserWebviewResult | null = null;
    const current = () => {
      if (result === null) throw new Error('hook result was not captured');
      return result;
    };
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => {
      for (let i = 0; i <= BROWSER_NAVIGATION_FUSE_LIMIT; i += 1) {
        current().navigate(`https://example.com/${i}`);
      }
    });

    expect(mockWebview.loadURL).toHaveBeenCalledTimes(BROWSER_NAVIGATION_FUSE_LIMIT);
    expect(mockWebview.stop).toHaveBeenCalledOnce();
    expect(current().crash).toEqual({ reason: 'navigation-loop' });
    expect(current().isLoading).toBe(false);
    expect(current().url).toBe('https://www.taptap.cn/');

    act(() => current().reload());
    expect(mockWebview.reload).toHaveBeenCalledOnce();
    expect(current().crash).toBeNull();

    act(() => current().navigate('https://example.com/recovered'));
    expect(mockWebview.loadURL).toHaveBeenCalledTimes(BROWSER_NAVIGATION_FUSE_LIMIT + 1);
  });

  it('shows loading immediately on reload and resets after stop-loading', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => result!.reload());
    expect(mockWebview.reload).toHaveBeenCalledOnce();
    expect(result!.isLoading).toBe(true);

    act(() => mockWebview.dispatch('did-stop-loading'));
    expect(result!.isLoading).toBe(false);
  });

  it('keeps an uncommitted target when a preview requests a reload and reloads after commit', async () => {
    const target = 'https://example.com/slow-preview';
    let finishLoad!: () => void;
    mockWebview.loadURL.mockReturnValueOnce(new Promise<void>((resolve) => { finishLoad = resolve; }));
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));
    act(() => result!.navigate(target));

    act(() => {
      expect(result!.reuseNavigation('https://example.com/other-preview', true)).toBe(false);
      expect(result!.reuseNavigation(target, true)).toBe(true);
    });
    expect(mockWebview.getURL()).toBe('https://www.taptap.cn/');
    expect(mockWebview.loadURL).toHaveBeenCalledExactlyOnceWith(target);
    expect(mockWebview.reload).not.toHaveBeenCalled();
    expect(result!.url).toBe(target);

    await act(async () => {
      mockWebview.dispatch('did-navigate', { url: target });
      finishLoad();
    });
    act(() => { expect(result!.reuseNavigation(target, true)).toBe(true); });
    expect(mockWebview.reload).toHaveBeenCalledOnce();
    expect(result!.url).toBe(target);
  });

  it('rolls back optimistic loading when reload throws', () => {
    mockWebview.reload.mockImplementationOnce(() => {
      throw new Error('detached');
    });
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => result!.reload());
    expect(result!.isLoading).toBe(false);
  });

  it.each([
    ['stop', true], ['stop', false], ['reload', true], ['reload', false],
    ['goBack', false], ['goForward', false],
  ] as const)('%s reconciles an optimistic address (guest URL available: %s)', async (command, canReadGuestUrl) => {
    const pending = Promise.withResolvers<void>();
    mockWebview.loadURL.mockReturnValueOnce(pending.promise);
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => result!.navigate('https://example.com/pending'));
    expect(result!.url).toBe('https://example.com/pending');
    const committedUrl = 'https://example.com/committed';
    mockWebview.getURL.mockImplementationOnce(() => {
      if (!canReadGuestUrl) throw new Error('detached');
      return committedUrl;
    });
    if (command === 'goBack' || command === 'goForward') {
      mockWebview[command].mockImplementationOnce(() => { throw new Error('Invalid guestInstanceId: 7'); });
    }

    act(() => result![command]());
    const restoredUrl = canReadGuestUrl ? committedUrl : 'https://www.taptap.cn/';
    expect(mockWebview[command]).toHaveBeenCalledOnce();
    expect(result!.url).toBe(restoredUrl);
    expect(result!.isLoading).toBe(command === 'reload');

    await act(async () => pending.reject(new Error('ERR_ABORTED (-3) loading superseded URL')));
    expect(result!.url).toBe(restoredUrl);
    expect(result!.isLoading).toBe(command === 'reload');
    expect(mockWebview.setAttribute).not.toHaveBeenCalled();
  });

  it.each(['did-navigate', 'did-navigate-in-page'])(
    'accepts the current guest address on %s after a failed request',
    async (event) => {
      const pending = Promise.withResolvers<void>();
      mockWebview.loadURL.mockReturnValueOnce(pending.promise);
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      const committedUrl = 'https://www.taptap.cn/';
      const requestedUrl = 'https://example.com/unavailable';
      act(() => result!.navigate(requestedUrl));
      act(() => {
        mockWebview.dispatch(event, { url: committedUrl.slice(0, -1), isMainFrame: true }, false);
        mockWebview.dispatch('did-stop-loading');
      });
      expect(result!.url).toBe(requestedUrl);
      expect(result!.isLoading).toBe(true);
      await act(async () => pending.reject(new Error('ERR_CONNECTION_REFUSED (-102)')));
      act(() => mockWebview.dispatch(event, { url: 'https://example.com/obsolete', isMainFrame: true }, false));
      expect(result!.url).toBe(requestedUrl);

      act(() => mockWebview.dispatch(event, { url: committedUrl, isMainFrame: true }));
      expect(result!.url).toBe(committedUrl);
      expect(mockWebview.setAttribute).not.toHaveBeenCalled();
    },
  );

  it('keeps the committed address fallback across two failed requests', async () => {
    const first = Promise.withResolvers<void>();
    const second = Promise.withResolvers<void>();
    mockWebview.loadURL.mockReturnValueOnce(first.promise).mockReturnValueOnce(second.promise);
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => result!.navigate('https://example.com/first'));
    mockWebview.getURL.mockImplementation(() => { throw new Error('detached'); });
    act(() => result!.navigate('https://example.com/second'));
    await act(async () => {
      second.reject(new Error('ERR_ABORTED (-3) loading second URL'));
      first.reject(new Error('Invalid guestInstanceId: 7'));
    });

    expect(result!.url).toBe('https://www.taptap.cn/');
    expect(result!.isLoading).toBe(false);
    expect(mockWebview.setAttribute).not.toHaveBeenCalled();
  });

  it('leaves loading immediately when the user stops the page', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => result!.reload());
    expect(result!.isLoading).toBe(true);

    act(() => result!.stop());
    expect(mockWebview.stop).toHaveBeenCalledOnce();
    expect(result!.isLoading).toBe(false);
  });

  it('distinguishes an unobserved favicon from an explicitly missing favicon', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    expect(result!.favicon).toBeNull();

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['', 'https://www.taptap.cn/favicon.ico'],
      });
    });
    expect(result!.favicon).toBe('https://www.taptap.cn/favicon.ico');

    act(() => {
      mockWebview.dispatch('page-favicon-updated', { favicons: [] });
    });
    expect(result!.favicon).toBe('');
  });

  it('skips non-persistable favicon candidates and keeps a safe fallback', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: [
          `data:image/png;base64,${'x'.repeat(20 * 1024)}`,
          'blob:https://example.com/favicon',
          `https://example.com/${'x'.repeat(20 * 1024)}`,
          'https://example.com/favicon.ico',
        ],
      });
    });
    expect(result!.favicon).toBe('https://example.com/favicon.ico');
  });

  it('persists small data: favicons and returns null when every candidate is non-persistable', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['data:image/png;base64,eA=='],
      });
    });
    expect(result!.favicon).toBe('data:image/png;base64,eA==');

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['blob:https://example.com/favicon'],
      });
    });
    expect(result!.favicon).toBeNull();

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['file:///etc/passwd', 'javascript:alert(1)'],
      });
    });
    expect(result!.favicon).toBeNull();
  });

  it('does not treat a suppressed stale navigation report as a missing favicon', () => {
    mockWebview.loadURL.mockReturnValueOnce(Promise.withResolvers<void>().promise);
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['https://www.taptap.cn/favicon.ico'],
      });
      result!.navigate('https://example.com/');
    });
    expect(result!.favicon).toBeNull();

    act(() => {
      mockWebview.dispatch('did-navigate', { url: 'https://www.taptap.cn/' });
    });
    expect(result!.favicon).toBeNull();
    expect(result!.url).toBe('https://example.com/');
  });

  it('clears a stale favicon after guest navigation but keeps reload state independent', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, {
      visible: true,
      onResult: (next) => { result = next; },
    }));

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['https://www.taptap.cn/favicon.ico'],
      });
    });
    expect(result!.favicon).toBe('https://www.taptap.cn/favicon.ico');

    act(() => {
      mockWebview.dispatch('did-navigate', { url: 'https://example.com/' });
    });
    expect(result!.favicon).toBe('');

    act(() => {
      mockWebview.dispatch('page-favicon-updated', {
        favicons: ['https://example.com/favicon.ico'],
      });
      result!.reload();
    });
    expect(result!.favicon).toBe('https://example.com/favicon.ico');
    expect(result!.isLoading).toBe(true);
  });

  it('re-acquires a fresh pool entry when an evicted tab becomes visible again', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    const acquire = vi.mocked(browserWebviewPool.acquire);
    let result: UseBrowserWebviewResult | null = null;
    const view = render(
      createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }),
    );
    expect(acquire).toHaveBeenCalledTimes(1);
    const firstWrapper = result!.wrapper;
    const firstWebview = result!.webview;

    act(() => {
      for (let i = 0; i <= BROWSER_NAVIGATION_FUSE_LIMIT; i += 1) {
        result!.navigate(`https://example.com/old-${i}`);
      }
    });
    expect(result!.crash).toEqual({ reason: 'navigation-loop' });

    view.rerender(
      createElement(HookProbe, { visible: false, onResult: (next) => { result = next; } }),
    );

    act(() => poolMocks.fireRelease('tab-a'));
    expect(acquire).toHaveBeenCalledTimes(1);
    expect(result!.webview).toBeNull();

    mockWebview = makeMockWebview('');
    view.rerender(
      createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }),
    );
    expect(acquire).toHaveBeenCalledTimes(2);
    expect(result!.wrapper).not.toBe(firstWrapper);
    expect(result!.webview).not.toBe(firstWebview);
    expect(result!.webview).toBe(mockWebview);
    expect(result!.url).toBe('');
    expect(result!.crash).toBeNull();

    act(() => result!.navigate('https://example.com/replacement'));
    expect(mockWebview.loadURL).toHaveBeenCalledWith('https://example.com/replacement');
  });

  it('does not re-acquire when a foreign tab is released', async () => {
    const { browserWebviewPool } = await import('../../lib/browserWebviewPool');
    const acquire = vi.mocked(browserWebviewPool.acquire);
    render(createElement(HookProbe, { visible: true, onResult: () => undefined }));
    expect(acquire).toHaveBeenCalledTimes(1);
    act(() => poolMocks.fireRelease('tab-other'));
    expect(acquire).toHaveBeenCalledTimes(1);
  });

  it('marks a watchdog kill as resource-memory when the notice arrived first', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    bridgeMocks.consumePendingKillCause.mockReturnValueOnce('memory');
    act(() => {
      mockWebview.dispatch('render-process-gone', { details: { reason: 'killed' } });
    });
    expect(result!.crash).toEqual({ reason: 'killed', cause: 'resource-memory' });
  });

  it('upgrades the crash when gone + late notice land in the same React batch', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => {
      mockWebview.dispatch('render-process-gone', { details: { reason: 'killed' } });
      bridgeMocks.resourceCb?.({ tabId: 'tab-a', kind: 'kill-notice', cause: 'memory' });
    });
    expect(result!.crash).toEqual({ reason: 'killed', cause: 'resource-memory' });
  });

  it('upgrades an existing crash on a late kill-notice and consumes the pending cause', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => {
      mockWebview.dispatch('render-process-gone', { details: { reason: 'killed' } });
    });
    expect(result!.crash).toEqual({ reason: 'killed' });

    const callsBefore = bridgeMocks.consumePendingKillCause.mock.calls.length;
    act(() => {
      bridgeMocks.resourceCb?.({ tabId: 'tab-a', kind: 'kill-notice', cause: 'memory' });
    });
    expect(result!.crash).toEqual({ reason: 'killed', cause: 'resource-memory' });
    expect(bridgeMocks.consumePendingKillCause.mock.calls.length).toBe(callsBefore + 1);
  });

  it('shows and dismisses the cpu resource alert', () => {
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => {
      bridgeMocks.resourceCb?.({ tabId: 'tab-a', kind: 'cpu-alert', cpuPercent: 95 });
    });
    expect(result!.resourceAlert).toEqual({ cpuPercent: 95 });

    act(() => result!.dismissResourceAlert());
    expect(result!.resourceAlert).toBeNull();
  });

  it('consumes async ERR_CONNECTION_REFUSED loadURL rejections without duplicating src navigation', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      mockWebview.isConnected = true;
      mockWebview.loadURL = (() =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_CONNECTION_REFUSED (-102) loading 'http://localhost:3000/app/demo-ui-split'",
          ),
        )) as unknown as ReturnType<typeof vi.fn>;
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('http://localhost:3000/app/demo-ui-split'));
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      expect(unhandled).toEqual([]);
      expect(mockWebview.setAttribute).not.toHaveBeenCalled();
      expect(result!.isLoading).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ignores stale async loadURL rejections after a newer navigation starts', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectFirst!: (reason: Error) => void;
      const firstPromise = new Promise<void>((_resolve, reject) => {
        rejectFirst = reject;
      });
      const secondPromise = new Promise<void>(() => undefined);
      let callIndex = 0;
      mockWebview.isConnected = true;
      mockWebview.loadURL = (() =>
        callIndex++ === 0 ? firstPromise : secondPromise) as unknown as ReturnType<typeof vi.fn>;
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('http://localhost:3000/first'));
      act(() => result!.navigate('https://example.com/second'));
      rejectFirst(
        new Error(
          "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: ERR_ABORTED (-3) loading 'http://localhost:3000/first'",
        ),
      );
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      expect(unhandled).toEqual([]);
      expect(mockWebview.setAttribute).not.toHaveBeenCalled();
      expect(result!.isLoading).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it.each(['did-navigate', 'did-stop-loading', 'did-fail-load'])(
    'recovers the current guest after a late %s from the previous load',
    async (event) => {
      const pending = Promise.withResolvers<void>();
      mockWebview.loadURL.mockReturnValueOnce(pending.promise);
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('https://example.com/recover'));
      act(() => {
        mockWebview.dispatch(event, {
          url: 'https://www.taptap.cn/',
          validatedURL: 'https://www.taptap.cn/',
          errorCode: -3,
          isMainFrame: true,
        });
        mockWebview.dispatch('did-start-loading');
      });
      await act(async () => pending.reject(new Error('Invalid guestInstanceId: 7')));

      expect(result!.url).toBe('https://example.com/recover');
      expect(mockWebview.setAttribute).toHaveBeenCalledExactlyOnceWith('src', 'https://example.com/recover');
      expect(result!.isLoading).toBe(false);
    },
  );

  it.each(['did-navigate', 'did-navigate-in-page'])(
    'settles the current rejection after %s changes the observed URL',
    async (event) => {
      const pending = Promise.withResolvers<void>();
      mockWebview.loadURL.mockReturnValueOnce(pending.promise);
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('https://example.com/requested'));
      act(() => mockWebview.dispatch(event, { url: 'https://example.com/observed', isMainFrame: true }));
      await act(async () => pending.reject(new Error('Invalid guestInstanceId: 7')));

      expect(result!.url).toBe('https://example.com/observed');
      expect(result!.isLoading).toBe(false);
      expect(mockWebview.setAttribute).not.toHaveBeenCalled();
    },
  );

  it.each([true, false])('settles a redirect back to the previous URL (success: %s)', async (succeeds) => {
    const pending = Promise.withResolvers<void>();
    const previousUrl = 'https://www.taptap.cn/';
    const requestedUrl = 'https://example.com/redirect';
    mockWebview.loadURL.mockReturnValueOnce(pending.promise);
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => result!.navigate(requestedUrl));
    act(() => {
      mockWebview.dispatch('did-redirect-navigation', { url: previousUrl, isMainFrame: true });
      if (succeeds) mockWebview.dispatch('did-navigate', { url: previousUrl });
      else mockWebview.dispatch('did-fail-load', { errorCode: -3, validatedURL: previousUrl, isMainFrame: true });
    });
    expect(result!.url).toBe(requestedUrl);

    await act(async () => {
      if (succeeds) {
        pending.resolve();
        mockWebview.dispatch('did-stop-loading');
      } else {
        pending.reject(new Error('ERR_ABORTED (-3) loading redirected URL'));
      }
    });

    expect(result!.url).toBe(previousUrl);
    expect(result!.isLoading).toBe(false);
    expect(mockWebview.setAttribute).not.toHaveBeenCalled();
  });

  it.each(['reload', 'src fallback'])(
    'does not let an unowned failure settle a load during %s',
    async (recovery) => {
      const pending = Promise.withResolvers<void>();
      mockWebview.loadURL.mockReturnValueOnce(pending.promise);
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));
      act(() => result!.navigate('https://example.com/requested'));

      if (recovery === 'reload') {
        act(() => result!.reload());
        await act(async () => pending.reject(new Error('ERR_ABORTED (-3) loading superseded URL')));
      } else {
        await act(async () => pending.reject(new Error('Invalid guestInstanceId: 7')));
        expect(mockWebview.setAttribute).toHaveBeenCalledExactlyOnceWith('src', 'https://example.com/requested');
        act(() => mockWebview.dispatch('did-start-loading'));
      }

      const activeUrl = result!.url;
      act(() => mockWebview.dispatch('did-fail-load', {
        errorCode: -3,
        validatedURL: 'https://www.taptap.cn/',
        isMainFrame: true,
      }));
      expect(result!.url).toBe(activeUrl);
      expect(result!.isLoading).toBe(true);

      act(() => mockWebview.dispatch('did-stop-loading'));
      expect(result!.isLoading).toBe(false);
    },
  );

  it('falls back once to src attribute when loadURL rejects with Invalid guestInstanceId on a connected unattached webview', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      mockWebview.isConnected = true;
      mockWebview.getWebContentsId = vi.fn(() => {
        throw new Error(
          'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.',
        );
      });
      mockWebview.loadURL = (() =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: Invalid guestInstanceId: 7",
          ),
        )) as unknown as ReturnType<typeof vi.fn>;
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('https://example.com/recover'));
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      expect(unhandled).toEqual([]);
      expect(mockWebview.setAttribute).toHaveBeenCalledTimes(1);
      expect(mockWebview.setAttribute).toHaveBeenCalledWith('src', 'https://example.com/recover');
      expect(result!.isLoading).toBe(false);
      act(() => mockWebview.dispatch('did-start-loading'));
      expect(result!.isLoading).toBe(true);
      act(() => mockWebview.dispatch('did-stop-loading'));
      expect(result!.isLoading).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('resets loading without retrying src when loadURL rejects with the same dead guestInstanceId', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      mockWebview.isConnected = true;
      mockWebview.getWebContentsId = vi.fn(() => 7);
      mockWebview.loadURL = (() =>
        Promise.reject(
          new Error(
            "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: Invalid guestInstanceId: 7",
          ),
        )) as unknown as ReturnType<typeof vi.fn>;
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('https://example.com/dead-guest'));
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      expect(unhandled).toEqual([]);
      expect(mockWebview.setAttribute).not.toHaveBeenCalled();
      expect(result!.isLoading).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('resets loading without touching a disconnected webview on Invalid guestInstanceId rejection', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectLoad!: (reason: Error) => void;
      mockWebview.isConnected = true;
      mockWebview.loadURL = (() =>
        new Promise<void>((_resolve, reject) => {
          rejectLoad = reject;
        })) as unknown as ReturnType<typeof vi.fn>;
      let result: UseBrowserWebviewResult | null = null;
      render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

      act(() => result!.navigate('https://example.com/detached'));
      mockWebview.isConnected = false;
      rejectLoad(
        new Error(
          "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: Invalid guestInstanceId: 7",
        ),
      );
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      expect(unhandled).toEqual([]);
      expect(mockWebview.setAttribute).not.toHaveBeenCalled();
      expect(result!.isLoading).toBe(false);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('ignores Invalid guestInstanceId rejection from an evicted webview without clobbering its replacement', async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on('unhandledRejection', onUnhandled);
    try {
      let rejectOld!: (reason: Error) => void;
      const oldWebview = mockWebview;
      oldWebview.isConnected = true;
      oldWebview.loadURL = (() =>
        new Promise<void>((_resolve, reject) => {
          rejectOld = reject;
        })) as unknown as ReturnType<typeof vi.fn>;
      let result: UseBrowserWebviewResult | null = null;
      const view = render(
        createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }),
      );

      act(() => result!.navigate('https://example.com/old'));
      const replacementWebview = makeMockWebview('');
      replacementWebview.isConnected = true;
      replacementWebview.loadURL = (() =>
        new Promise<void>(() => undefined)) as unknown as ReturnType<typeof vi.fn>;
      mockWebview = replacementWebview;

      act(() => poolMocks.fireRelease('tab-a'));
      view.rerender(
        createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }),
      );
      act(() => result!.navigate('https://example.com/replacement'));

      rejectOld(
        new Error(
          "Error invoking remote method 'GUEST_VIEW_MANAGER_CALL': Error: Invalid guestInstanceId: 7",
        ),
      );
      await act(async () => {
        await new Promise<void>((resolve) => setImmediate(resolve));
      });

      expect(unhandled).toEqual([]);
      expect(oldWebview.setAttribute).not.toHaveBeenCalled();
      expect(result!.isLoading).toBe(true);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('falls back to src on synchronous loadURL throw when connected and skips disconnected webviews', () => {
    mockWebview.isConnected = true;
    mockWebview.loadURL.mockImplementationOnce(() => {
      throw new Error(
        'The WebView must be attached to the DOM and the dom-ready event emitted before this method can be called.',
      );
    });
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    act(() => result!.navigate('https://example.com/sync-fallback'));
    expect(mockWebview.setAttribute).toHaveBeenCalledExactlyOnceWith(
      'src',
      'https://example.com/sync-fallback',
    );
    expect(result!.isLoading).toBe(false);

    mockWebview.setAttribute.mockClear();
    mockWebview.loadURL.mockClear();
    mockWebview.isConnected = false;

    act(() => result!.navigate('https://example.com/disconnected'));
    expect(mockWebview.loadURL).not.toHaveBeenCalled();
    expect(mockWebview.setAttribute).not.toHaveBeenCalled();
    expect(result!.isLoading).toBe(false);
  });

  it('guards goBack and goForward against throwing or disconnected webviews', () => {
    mockWebview.isConnected = true;
    mockWebview.goBack.mockImplementationOnce(() => {
      throw new Error('Invalid guestInstanceId: 7');
    });
    mockWebview.goForward.mockImplementationOnce(() => {
      throw new Error('Invalid guestInstanceId: 7');
    });
    let result: UseBrowserWebviewResult | null = null;
    render(createElement(HookProbe, { visible: true, onResult: (next) => { result = next; } }));

    expect(() => act(() => result!.goBack())).not.toThrow();
    expect(() => act(() => result!.goForward())).not.toThrow();

    mockWebview.goBack.mockClear();
    mockWebview.goForward.mockClear();
    mockWebview.isConnected = false;

    expect(() => act(() => result!.goBack())).not.toThrow();
    expect(() => act(() => result!.goForward())).not.toThrow();
    expect(mockWebview.goBack).not.toHaveBeenCalled();
    expect(mockWebview.goForward).not.toHaveBeenCalled();
  });

  it('clears automation cursor on guest main-frame navigation and crash while keeping control glow', () => {
    resetBrowserAutomationFeedback();
    try {
      render(createElement(HookProbe, { visible: true, onResult: () => undefined }));

      applyBrowserAutomationFeedback({ kind: 'control-state', tabId: 'tab-a', active: true });
      applyBrowserAutomationFeedback({
        kind: 'cursor',
        tabId: 'tab-a',
        cursor: { x: 120, y: 180, action: 'click', pressed: false, seq: 1 },
      });
      expect(getBrowserTabAutomationFeedback('tab-a').cursor).not.toBeNull();

      act(() => {
        mockWebview.dispatch('did-navigate', { url: 'https://www.taptap.cn/next' });
      });
      expect(getBrowserTabAutomationFeedback('tab-a')).toEqual({
        controlled: true,
        cursor: null,
      });

      applyBrowserAutomationFeedback({
        kind: 'cursor',
        tabId: 'tab-a',
        cursor: { x: 64, y: 96, action: 'hover', pressed: false, seq: 2 },
      });
      expect(getBrowserTabAutomationFeedback('tab-a').cursor).not.toBeNull();

      act(() => {
        mockWebview.dispatch('render-process-gone', { details: { reason: 'crashed' } });
      });
      expect(getBrowserTabAutomationFeedback('tab-a')).toEqual({
        controlled: true,
        cursor: null,
      });
    } finally {
      resetBrowserAutomationFeedback();
    }
  });
});
