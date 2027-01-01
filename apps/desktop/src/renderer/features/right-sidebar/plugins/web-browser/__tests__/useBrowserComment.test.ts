// @vitest-environment jsdom

import { act, cleanup, render, waitFor } from '@testing-library/react';
import { createElement, useLayoutEffect, useRef } from 'react';
import type { WebviewTag } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_COMMENT_CANCEL_PENDING_CHANNEL,
  BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
  BROWSER_COMMENT_COMMIT_PENDING_CHANNEL,
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_ENTER_MODE_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
  BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL,
  type BrowserCommentCommandEnvelope,
  type BrowserCommentCommandResult,
  type BrowserCommentTargetInfo,
} from '../../../../../../shared/browserComment';
import { useBrowserComment, type UseBrowserCommentResult } from '../useBrowserComment';

const draftMocks = vi.hoisted(() => ({
  append: vi.fn(),
  getDraft: vi.fn(() => ({
    text: null,
    attachments: [],
    quotes: [],
    browserComments: [],
  })),
}));

const toastMocks = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/lib/composerDraftStore', () => ({
  appendBrowserCommentToDraft: draftMocks.append,
  getDraft: draftMocks.getDraft,
}));

vi.mock('@/lib/toast', () => ({
  toast: toastMocks,
}));

vi.mock('@/features/cc-agent/newMakerDraftRightSidebar', () => ({
  composerDraftKeyForRightSidebarSession: (sessionId: string) => sessionId,
}));

type WebviewListener = (event: { channel?: string; args?: unknown[] }) => void;

interface MockWebview {
  value: WebviewTag;
  send: ReturnType<typeof vi.fn>;
  dispatchIpc: (channel: string, ...args: unknown[]) => void;
  dispatch: (type: string, event?: object) => void;
  listenerCount: (type: string) => number;
}

function makeWebview(
  sendImpl: (channel: string, payload: unknown) => void | Promise<void> = async () => undefined,
): MockWebview {
  const listeners = new Map<string, Set<WebviewListener>>();
  const send = vi.fn(sendImpl);
  const value = {
    send,
    addEventListener: (type: string, listener: WebviewListener) => {
      const current = listeners.get(type) ?? new Set<WebviewListener>();
      current.add(listener);
      listeners.set(type, current);
    },
    removeEventListener: (type: string, listener: WebviewListener) => {
      listeners.get(type)?.delete(listener);
    },
  } as unknown as WebviewTag;
  return {
    value,
    send,
    dispatchIpc: (channel, ...args) => {
      for (const listener of listeners.get('ipc-message') ?? []) {
        listener({ channel, args });
      }
    },
    dispatch: (type, event = {}) => {
      for (const listener of listeners.get(type) ?? []) listener(event);
    },
    listenerCount: (type) => listeners.get(type)?.size ?? 0,
  };
}

const TARGET: BrowserCommentTargetInfo = {
  kind: 'element',
  point: { x: 120, y: 80 },
  viewport: { width: 1280, height: 720 },
  region: null,
  selectedText: null,
  immediate: false,
  targetTag: 'button',
  targetLabel: 'Save',
  targetRole: 'button',
  targetSelector: '#save',
  targetPath: 'html > body > button#save',
  nearbyText: 'Save changes',
  themeVariant: 'light',
  designBaseline: {
    styles: { color: 'rgb(0, 0, 0)' },
    editableText: 'Save',
    provenance: {},
  },
  markerNumber: 1,
};

function HookProbe({
  webview,
  onResult,
}: {
  webview: WebviewTag | null;
  onResult: (result: UseBrowserCommentResult) => void;
}) {
  const result = useBrowserComment('tab-a', 'session-a', webview, () => 'https://example.com/');
  onResult(result);
  return null;
}

function LayoutToggleProbe({
  webview,
  armed,
  onResult,
}: {
  webview: WebviewTag | null;
  armed: boolean;
  onResult: (result: UseBrowserCommentResult) => void;
}) {
  const result = useBrowserComment('tab-a', 'session-a', webview, () => 'https://example.com/');
  const toggledRef = useRef(false);
  onResult(result);
  useLayoutEffect(() => {
    if (!armed || toggledRef.current) return;
    toggledRef.current = true;
    result.toggle();
  }, [armed, result]);
  return null;
}

function lastCommand(mock: MockWebview): {
  command: string;
  envelope: BrowserCommentCommandEnvelope;
} {
  const call = mock.send.mock.calls.at(-1);
  if (!call) throw new Error('expected a WebView command');
  return {
    command: call[0] as string,
    envelope: call[1] as BrowserCommentCommandEnvelope,
  };
}

async function acknowledgeLastCommand(mock: MockWebview, ok = true): Promise<void> {
  const { command, envelope } = lastCommand(mock);
  const result: BrowserCommentCommandResult = {
    requestId: envelope.requestId,
    command: command as BrowserCommentCommandResult['command'],
    ok,
  };
  await act(async () => {
    mock.dispatchIpc(BROWSER_COMMENT_COMMAND_RESULT_CHANNEL, result);
  });
}

async function enterSelecting(
  mock: MockWebview,
  getResult: () => UseBrowserCommentResult,
): Promise<void> {
  act(() => getResult().toggle());
  expect(lastCommand(mock).command).toBe(BROWSER_COMMENT_ENTER_MODE_CHANNEL);
  await acknowledgeLastCommand(mock);
  expect(getResult().mode).toBe('selecting');
}

describe('useBrowserComment', () => {
  beforeEach(() => {
    draftMocks.append.mockReset();
    draftMocks.getDraft.mockClear();
    toastMocks.success.mockReset();
    toastMocks.error.mockReset();
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        rsbBrowserBridge: {
          captureScreenshotData: vi.fn(async () => ({ data: new Uint8Array([1, 2, 3]) })),
        },
        cacheImageFromBuffer: vi.fn(async () => ({ url: 'xdt-image://cached/comment.png' })),
      },
    });
  });

  afterEach(() => {
    vi.useRealTimers();
    cleanup();
    vi.clearAllMocks();
  });

  it('tracks a live page across placements and isolates other sessions, reloads and reopens', async () => {
    async function capture(view: MockWebview, session: string, pane?: 'top' | 'bottom') {
      let result: UseBrowserCommentResult;
      function Probe() {
        result = useBrowserComment('same-tab', session, view.value, () => 'https://example.test', true, pane);
        return null;
      }
      const probe = render(createElement(Probe));
      await enterSelecting(view, () => result);
      act(() => view.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
      act(() => result.submit('Edit'));
      await acknowledgeLastCommand(view);
      await acknowledgeLastCommand(view);
      const draft = draftMocks.append.mock.calls.at(-1)![1];
      expect(draft.sourcePageId).toEqual(expect.any(String));
      expect(draft.screenshot.name).not.toContain(draft.sourcePageId);
      return { id: draft.sourcePageId, unmount: probe.unmount };
    }

    const view = makeWebview();
    const first = await capture(view, 'session-a', 'top');
    first.unmount();
    const moved = await capture(view, 'session-a', 'bottom');
    expect(moved.id).toBe(first.id);
    moved.unmount();
    const merged = await capture(view, 'session-a');
    expect(merged.id).toBe(first.id);
    merged.unmount();
    const other = await capture(view, 'session-b');
    expect(other.id).not.toBe(first.id);
    other.unmount();
    const resumed = await capture(view, 'session-a');
    expect(resumed.id).toBe(first.id);
    act(() => view.dispatch('did-navigate'));
    resumed.unmount();
    const reloaded = await capture(view, 'session-a');
    expect(reloaded.id).not.toBe(first.id);
    reloaded.unmount();
    const reopened = await capture(makeWebview(), 'session-a');
    expect(reopened.id).not.toBe(reloaded.id);
  });

  it('keeps simultaneous element and region captures distinct in one draft', async () => {
    const upper = makeWebview();
    const lower = makeWebview();
    let a: UseBrowserCommentResult;
    let b: UseBrowserCommentResult;
    function Pair() {
      a = useBrowserComment('first', 'session-a', upper.value, () => 'https://example.test/a', true, 'top');
      b = useBrowserComment('second', 'session-a', lower.value, () => 'https://example.test/b', true, 'bottom');
      return null;
    }
    render(createElement(Pair));
    await enterSelecting(upper, () => a);
    await enterSelecting(lower, () => b);
    act(() => {
      upper.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET);
      lower.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, {
        ...TARGET, kind: 'region', region: { x: 4, y: 5, width: 40, height: 50 },
      });
    });
    act(() => {
      a.submit('Keep');
      b.submit('Change');
    });
    expect(lastCommand(lower).envelope.payload).toMatchObject({ markerNumber: 2 });
    await acknowledgeLastCommand(lower);
    await acknowledgeLastCommand(upper);
    expect(draftMocks.append.mock.calls).toMatchObject([
      ['session-a', { markerNumber: 2, pageUrl: 'https://example.test/b', target: { kind: 'region', markerNumber: 2 }, screenshot: { name: 'browser-comment-2-bottom.png' } }],
      ['session-a', { markerNumber: 1, pageUrl: 'https://example.test/a', target: { kind: 'element', markerNumber: 1 }, screenshot: { name: 'browser-comment-1-top.png' } }],
    ]);
    expect(window.electronAPI.rsbBrowserBridge.captureScreenshotData).toHaveBeenNthCalledWith(1, { tabId: 'second' });
    expect(window.electronAPI.rsbBrowserBridge.captureScreenshotData).toHaveBeenNthCalledWith(2, { tabId: 'first' });
    await acknowledgeLastCommand(lower);
    await acknowledgeLastCommand(upper);
  });

  it('binds events to each WebView generation and accepts selections after replacement', async () => {
    const first = makeWebview();
    const second = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    const view = render(
      createElement(HookProbe, {
        webview: first.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    await enterSelecting(first, () => result!);
    act(() => first.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
    expect(result!.mode).toBe('pending');
    act(() =>
      result!.updateEditorDraft({
        text: 'Keep this unsent comment',
        styleEdits: { color: '#ff0000' },
        textEdit: 'Updated label',
      }),
    );

    view.rerender(
      createElement(HookProbe, {
        webview: second.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    expect(result!.mode).toBe('off');
    expect(first.listenerCount('ipc-message')).toBe(0);
    expect(second.listenerCount('ipc-message')).toBe(1);
    expect(result!.editorDraft).toEqual({
      text: 'Keep this unsent comment',
      styleEdits: { color: '#ff0000' },
      textEdit: 'Updated label',
    });

    act(() => result!.toggle());
    await acknowledgeLastCommand(second, false);
    expect(result!.mode).toBe('off');
    expect(result!.editorDraft).toEqual({
      text: 'Keep this unsent comment',
      styleEdits: { color: '#ff0000' },
      textEdit: 'Updated label',
    });

    await enterSelecting(second, () => result!);
    act(() => second.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
    expect(result!.mode).toBe('pending');
    expect(result!.editorDraft.text).toBe('Keep this unsent comment');
  });

  it('does not claim comment mode when enter-mode delivery fails', async () => {
    const webview = makeWebview(async () => {
      throw new Error('detached');
    });
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    act(() => result!.toggle());
    expect(result!.mode).toBe('starting');
    await waitFor(() => expect(result!.mode).toBe('off'));
    expect(toastMocks.error).toHaveBeenCalledWith('rightSidebar.browser.commentFailed');
  });

  it('waits for ACKs when WebView send returns void', async () => {
    const webview = makeWebview(() => undefined);
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    act(() => result!.toggle());
    expect(result!.mode).toBe('starting');
    expect(toastMocks.error).not.toHaveBeenCalled();

    await acknowledgeLastCommand(webview);
    expect(result!.mode).toBe('selecting');

    act(() => result!.resetDesign());
    act(() => result!.toggle());
    expect(result!.mode).toBe('off');
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it('uses the replacement WebView for commands issued from the same layout commit', () => {
    const first = makeWebview();
    const second = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    const view = render(
      createElement(LayoutToggleProbe, {
        webview: first.value,
        armed: false,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    view.rerender(
      createElement(LayoutToggleProbe, {
        webview: second.value,
        armed: true,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    expect(result!.mode).toBe('starting');
    expect(first.send).not.toHaveBeenCalled();
    expect(lastCommand(second).command).toBe(BROWSER_COMMENT_ENTER_MODE_CHANNEL);
  });

  it('preserves an existing text selection emitted before the enter ACK', async () => {
    const webview = makeWebview();
    const textTarget: BrowserCommentTargetInfo = {
      ...TARGET,
      kind: 'text',
      selectedText: 'Already selected before comment mode opened',
      targetTag: 'p',
      targetLabel: 'Already selected before comment mode opened',
      targetRole: null,
      targetSelector: 'p:nth-of-type(1)',
      targetPath: 'html > body > p:nth-of-type(1)',
      designBaseline: null,
    };
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    act(() => result!.toggle());
    expect(result!.mode).toBe('starting');

    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, textTarget));
    expect(result!.mode).toBe('starting');
    expect(result!.pendingTarget).toBeNull();

    await acknowledgeLastCommand(webview);

    expect(result!.mode).toBe('pending');
    expect(result!.pendingTarget).toEqual(textTarget);
  });

  it('discards a startup selection when enter-mode is rejected', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    act(() => result!.toggle());
    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
    await acknowledgeLastCommand(webview, false);

    expect(result!.mode).toBe('off');
    expect(result!.pendingTarget).toBeNull();

    await enterSelecting(webview, () => result!);
    expect(result!.pendingTarget).toBeNull();
  });

  it('returns to off when a delivered enter command is never acknowledged', async () => {
    vi.useFakeTimers();
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    act(() => result!.toggle());
    expect(result!.mode).toBe('starting');
    await act(async () => {
      await vi.advanceTimersByTimeAsync(2_000);
    });

    expect(result!.mode).toBe('off');
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
    expect(toastMocks.error).toHaveBeenCalledWith('rightSidebar.browser.commentFailed');
  });

  it('keeps the pending target mounted when screenshot preparation fails', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(webview, () => result!);
    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));

    act(() => result!.submit('Do not lose this comment'));
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL);
    await acknowledgeLastCommand(webview, false);

    expect(result!.mode).toBe('pending');
    expect(result!.pendingTarget).toEqual(TARGET);
    expect(draftMocks.append).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('rightSidebar.browser.commentFailed');
  });

  it('clears the recoverable editor draft after an explicit cancel', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(webview, () => result!);
    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
    act(() =>
      result!.updateEditorDraft({
        text: 'Discard me',
        styleEdits: { color: '#ff0000' },
        textEdit: 'Discarded label',
      }),
    );

    act(() => result!.cancelPending());
    expect(result!.mode).toBe('cancelling');
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
    const callsBeforeSubmit = webview.send.mock.calls.length;
    act(() => result!.submit('Must not race the pending cancellation'));
    expect(webview.send).toHaveBeenCalledTimes(callsBeforeSubmit);
    await acknowledgeLastCommand(webview);

    expect(result!.mode).toBe('selecting');
    expect(result!.pendingTarget).toBeNull();
    expect(result!.editorDraft).toEqual({
      text: '',
      styleEdits: {},
      textEdit: null,
    });
  });

  it('keeps the pending target mounted when capture fails after preparation', async () => {
    vi.mocked(window.electronAPI.rsbBrowserBridge.captureScreenshotData).mockRejectedValueOnce(
      new Error('capture failed'),
    );
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(webview, () => result!);
    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));

    act(() => result!.submit('Keep this draft in the popover'));
    await acknowledgeLastCommand(webview);

    await waitFor(() => expect(result!.mode).toBe('pending'));
    expect(result!.pendingTarget).toEqual(TARGET);
    expect(draftMocks.append).not.toHaveBeenCalled();
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_PREPARE_SCREENSHOT_CHANNEL);
    expect(toastMocks.error).toHaveBeenCalledWith('rightSidebar.browser.commentFailed');
  });

  it('cancels an immediate marker and resumes selecting when capture fails', async () => {
    vi.mocked(window.electronAPI.rsbBrowserBridge.captureScreenshotData).mockRejectedValueOnce(
      new Error('capture failed'),
    );
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(webview, () => result!);
    act(() =>
      webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, {
        ...TARGET,
        immediate: true,
      }),
    );

    expect(result!.mode).toBe('submitting');
    await acknowledgeLastCommand(webview);
    await waitFor(() => {
      expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
    });
    await acknowledgeLastCommand(webview);

    expect(result!.mode).toBe('selecting');
    expect(result!.pendingTarget).toBeNull();
    expect(draftMocks.append).not.toHaveBeenCalled();
    expect(toastMocks.error).toHaveBeenCalledWith('rightSidebar.browser.commentFailed');
  });

  it('opens the Popover instead of discarding a recovered draft on immediate selection', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    act(() =>
      result!.updateEditorDraft({
        text: 'Recovered comment',
        styleEdits: { color: '#ff0000' },
        textEdit: null,
      }),
    );
    await enterSelecting(webview, () => result!);
    const callsBeforeSelection = webview.send.mock.calls.length;

    act(() =>
      webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, {
        ...TARGET,
        immediate: true,
      }),
    );

    expect(result!.mode).toBe('pending');
    expect(result!.pendingTarget).toEqual({
      ...TARGET,
      immediate: false,
    });
    expect(result!.editorDraft).toEqual({
      text: 'Recovered comment',
      styleEdits: { color: '#ff0000' },
      textEdit: null,
    });
    expect(webview.send).toHaveBeenCalledTimes(callsBeforeSelection);
    expect(draftMocks.append).not.toHaveBeenCalled();
  });

  it('preserves recovered design edits until a compatible target is selected', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    const recoveredDraft = {
      text: 'Keep the comment too',
      styleEdits: { color: '#ff0000' },
      textEdit: 'Recovered label',
    };
    act(() => result!.updateEditorDraft(recoveredDraft));
    await enterSelecting(webview, () => result!);

    act(() =>
      webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, {
        ...TARGET,
        kind: 'region',
        designBaseline: null,
      }),
    );

    expect(result!.mode).toBe('cancelling');
    expect(result!.pendingTarget).toBeNull();
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
    await acknowledgeLastCommand(webview);

    expect(result!.mode).toBe('selecting');
    expect(result!.editorDraft).toEqual(recoveredDraft);
    expect(draftMocks.append).not.toHaveBeenCalled();

    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
    expect(result!.mode).toBe('pending');
    expect(result!.pendingTarget).toEqual(TARGET);
    expect(result!.editorDraft).toEqual(recoveredDraft);
  });

  it('keeps recovered design edits when incompatible-target cleanup fails', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    const recoveredDraft = {
      text: '',
      styleEdits: { color: '#ff0000' },
      textEdit: 'Recovered label',
    };
    act(() => result!.updateEditorDraft(recoveredDraft));
    await enterSelecting(webview, () => result!);

    act(() =>
      webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, {
        ...TARGET,
        designBaseline: null,
      }),
    );
    await acknowledgeLastCommand(webview, false);

    expect(result!.mode).toBe('off');
    expect(result!.editorDraft).toEqual(recoveredDraft);
    expect(toastMocks.error).toHaveBeenCalledWith('rightSidebar.browser.commentFailed');
    expect(draftMocks.append).not.toHaveBeenCalled();
  });

  it('writes the Composer draft once and waits for guest commit acknowledgement', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(webview, () => result!);
    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));

    act(() => result!.submit('Move this button'));
    await acknowledgeLastCommand(webview);
    await waitFor(() => {
      expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL);
    });

    expect(draftMocks.append).toHaveBeenCalledOnce();
    expect(draftMocks.append.mock.calls[0]?.[1]).toMatchObject({
      comment: 'Move this button',
      target: TARGET,
    });
    expect(result!.mode).toBe('submitting');

    await acknowledgeLastCommand(webview);
    expect(result!.mode).toBe('selecting');
    expect(result!.pendingTarget).toBeNull();
    expect(result!.editorDraft).toEqual({
      text: '',
      styleEdits: {},
      textEdit: null,
    });
    expect(toastMocks.success).toHaveBeenCalledWith('rightSidebar.browser.commentAdded');
  });

  it('keeps an already-written comment and exits cleanly when guest commit fails', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(webview, () => result!);
    act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));

    act(() => result!.submit('Preserve the committed draft'));
    await acknowledgeLastCommand(webview);
    await waitFor(() => {
      expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL);
    });
    await acknowledgeLastCommand(webview, false);

    expect(draftMocks.append).toHaveBeenCalledOnce();
    expect(result!.mode).toBe('off');
    expect(result!.pendingTarget).toBeNull();
    expect(toastMocks.success).toHaveBeenCalledWith('rightSidebar.browser.commentAdded');
  });

  it('reports a committed draft as success when the WebView is replaced before commit ACK', async () => {
    const first = makeWebview();
    const second = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    const view = render(
      createElement(HookProbe, {
        webview: first.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );
    await enterSelecting(first, () => result!);
    act(() => first.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));

    act(() => result!.submit('Keep the committed draft'));
    await acknowledgeLastCommand(first);
    await waitFor(() => {
      expect(lastCommand(first).command).toBe(BROWSER_COMMENT_COMMIT_PENDING_CHANNEL);
    });
    expect(draftMocks.append).toHaveBeenCalledOnce();

    view.rerender(
      createElement(HookProbe, {
        webview: second.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    await waitFor(() => expect(result!.mode).toBe('off'));
    expect(result!.pendingTarget).toBeNull();
    expect(draftMocks.append).toHaveBeenCalledOnce();
    expect(toastMocks.success).toHaveBeenCalledOnce();
    expect(toastMocks.success).toHaveBeenCalledWith('rightSidebar.browser.commentAdded');
    expect(toastMocks.error).not.toHaveBeenCalled();
  });

  it.each(['did-navigate', 'did-navigate-in-page'])(
    'exits on main-frame %s and ignores the old generation afterwards',
    async (eventName) => {
      const webview = makeWebview();
      let result: UseBrowserCommentResult | null = null;
      render(
        createElement(HookProbe, {
          webview: webview.value,
          onResult: (next) => {
            result = next;
          },
        }),
      );
      await enterSelecting(webview, () => result!);
      act(() =>
        result!.updateEditorDraft({
          text: 'Recover after navigation',
          styleEdits: {},
          textEdit: null,
        }),
      );

      act(() => webview.dispatch(eventName, { isMainFrame: true }));

      expect(result!.mode).toBe('off');
      expect(result!.editorDraft.text).toBe('Recover after navigation');
      act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
      expect(result!.pendingTarget).toBeNull();
    },
  );

  it.each(['did-navigate', 'did-navigate-in-page'])(
    'stays off after main-frame %s races the enter acknowledgement',
    async (eventName) => {
      const webview = makeWebview();
      let result: UseBrowserCommentResult | null = null;
      render(createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => { result = next; },
      }));
      act(() => result!.toggle());
      const { command, envelope } = lastCommand(webview);
      expect(result!.mode).toBe('starting');
      act(() => webview.dispatch(eventName, { isMainFrame: true }));
      await act(async () => webview.dispatchIpc(BROWSER_COMMENT_COMMAND_RESULT_CHANNEL, {
        requestId: envelope.requestId, command, ok: true,
      }));
      expect(result!.mode).toBe('off');
      act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
      expect(result!.pendingTarget).toBeNull();
    },
  );

  it.each(['starting', 'selecting', 'pending'] as const)(
    'keeps %s comments usable across child-frame navigation', async (phase) => {
      const webview = makeWebview();
      let result: UseBrowserCommentResult | null = null;
      render(createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => { result = next; },
      }));
      act(() => result!.toggle());
      if (phase !== 'starting') await acknowledgeLastCommand(webview);
      if (phase === 'pending') {
        act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
        act(() => result!.updateEditorDraft({
          text: 'Keep editing across child navigation', styleEdits: {}, textEdit: null,
        }));
      }
      const sendsBeforeNavigation = webview.send.mock.calls.length;
      act(() => webview.dispatch('did-navigate-in-page', {
        isMainFrame: false, url: 'https://example.com/child#tick',
      }));
      expect(result!.mode).toBe(phase);
      expect(webview.send).toHaveBeenCalledTimes(sendsBeforeNavigation);
      if (phase === 'starting') await acknowledgeLastCommand(webview);
      if (phase !== 'pending') {
        act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
      } else {
        expect(result!.editorDraft.text).toBe('Keep editing across child navigation');
      }
      expect(result!.mode).toBe('pending');
      expect(result!.pendingTarget).toEqual(TARGET);
      act(() => result!.cancelPending());
      await acknowledgeLastCommand(webview);
      expect(result!.mode).toBe('selecting');
      expect(result!.pendingTarget).toBeNull();
    },
  );

  it('exits idempotently via exit() without re-entering when already off', async () => {
    const webview = makeWebview();
    let result: UseBrowserCommentResult | null = null;
    render(
      createElement(HookProbe, {
        webview: webview.value,
        onResult: (next) => {
          result = next;
        },
      }),
    );

    act(() => result!.exit());
    expect(result!.mode).toBe('off');
    expect(webview.send).not.toHaveBeenCalled();

    await enterSelecting(webview, () => result!);
    act(() => result!.exit());
    expect(result!.mode).toBe('off');
    expect(lastCommand(webview).command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);

    const sendsAfterExit = webview.send.mock.calls.length;
    act(() => result!.exit());
    expect(result!.mode).toBe('off');
    expect(webview.send).toHaveBeenCalledTimes(sendsAfterExit);
  });
});
