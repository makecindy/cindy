// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { createElement, useState } from 'react';
import { Editor, Extension } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { ComposerEscapePassthrough } from '@/components/new-chat/composerEscape';
import type { WebviewTag } from 'electron';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_COMMENT_CANCEL_PENDING_CHANNEL,
  BROWSER_COMMENT_COMMAND_RESULT_CHANNEL,
  BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL,
  BROWSER_COMMENT_ENTER_MODE_CHANNEL,
  BROWSER_COMMENT_EXIT_MODE_CHANNEL,
  BROWSER_COMMENT_MODE_EXITED_CHANNEL,
  type BrowserCommentCommandEnvelope,
  type BrowserCommentTargetInfo,
} from '../../../../../../shared/browserComment';
import { useRightSidebarMaximizeEscape } from '@/components/layout/useRightSidebarMaximizeEscape';
import { acquireAppInteractionLock } from '@/lib/appInteractionLock';
import { VIM_HINTS_ACTIVE_DATASET_KEY } from '@/lib/vimModePreference';
import type { UseBrowserWebviewResult } from '../../../hooks/useBrowserWebview';
import type { TabKindHostContext } from '../../../types';
import { BrowserTabBody } from '../BrowserTabBody';
import { BrowserCommentPopover } from '../BrowserCommentPopover';
import {
  shouldBrowserCommentHandleHostEscape,
  shouldFocusWebviewForCommentSelection,
} from '../lib/browserCommentEscape';

const voiceMocks = vi.hoisted(() => ({
  isBusy: false,
}));

const toastMocks = vi.hoisted(() => ({
  error: vi.fn(),
  success: vi.fn(),
}));

let browserState: UseBrowserWebviewResult;

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string) => key,
  }),
}));

vi.mock('@/lib/toast', () => ({ toast: toastMocks }));

vi.mock('@/voice-input/useFieldVoiceInput', () => ({
  useFieldVoiceInput: ({ value }: { value: string }) => ({
    displayText: value,
    isBusy: voiceMocks.isBusy,
    stop: vi.fn(async () => value),
    buttonProps: {
      state: 'idle',
      disabled: false,
      onToggle: vi.fn(),
    },
    noticeProps: {
      notice: null,
    },
  }),
}));

vi.mock('@/voice-input/VoiceInputButton', () => ({
  VoiceInputButton: () => createElement('button', { type: 'button', 'aria-label': 'voice' }),
}));

vi.mock('@/voice-input/FieldVoiceInputNotice', () => ({
  FieldVoiceInputNotice: () => null,
}));

vi.mock('@/components/ui/dropdown-menu', () => {
  const react = require('react') as typeof import('react');
  return {
    DropdownMenu: ({
      children,
      onOpenChange,
    }: {
      children: React.ReactNode;
      onOpenChange?: (open: boolean) => void;
    }) =>
      react.createElement(
        react.Fragment,
        null,
        react.createElement('button', {
          type: 'button',
          'aria-label': 'mock.dropdown.open',
          onClick: () => onOpenChange?.(true),
        }),
        react.createElement('button', {
          type: 'button',
          'aria-label': 'mock.dropdown.close',
          onClick: () => onOpenChange?.(false),
        }),
        children,
      ),
    DropdownMenuSub: () => null,
    DropdownMenuSubTrigger: () => null,
    DropdownMenuSubContent: () => null,
    DropdownMenuTrigger: ({ children }: { children: React.ReactNode }) =>
      react.createElement(react.Fragment, null, children),
    DropdownMenuContent: ({ children }: { children: React.ReactNode }) =>
      react.createElement('div', null, children),
    DropdownMenuItem: ({
      children,
      onSelect,
      disabled,
    }: {
      children: React.ReactNode;
      onSelect?: () => void;
      disabled?: boolean;
    }) =>
      react.createElement(
        'button',
        { type: 'button', disabled, onClick: () => onSelect?.() },
        children,
      ),
  };
});

vi.mock('../../../hooks/useBrowserWebview', () => ({
  useBrowserWebview: () => browserState,
}));

vi.mock('../../../hooks/useNativePopupSurface', () => ({
  useNativePopupSurface: () => ({
    webview: null,
    wrapper: null,
    url: '',
    title: '',
    favicon: null,
    isLoading: false,
    canGoBack: false,
    canGoForward: false,
    isAudible: false,
    crash: null,
    resourceAlert: false,
    dismissResourceAlert: vi.fn(),
    navigate: vi.fn(),
    reload: vi.fn(),
    stop: vi.fn(),
    goBack: vi.fn(),
    goForward: vi.fn(),
    closed: false,
  }),
}));

vi.mock('../useLocalHtmlAutoReload', () => ({
  useLocalHtmlAutoReload: vi.fn(),
}));

vi.mock('../../../hooks/useBrowserWebviewSlotSync', () => ({
  useBrowserWebviewSlotSync: vi.fn(),
}));

vi.mock('../../../hooks/useBrowserWebviewSwipe', () => ({
  useBrowserWebviewSwipe: () => null,
}));

vi.mock('../../../lib/rsbBrowserBridge', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../../lib/rsbBrowserBridge')>(),
  forceKillBrowserTab: vi.fn(),
  setForegroundBrowserTab: vi.fn(),
}));

interface MockWebviewController {
  value: WebviewTag;
  send: ReturnType<typeof vi.fn>;
  focus: ReturnType<typeof vi.fn>;
  dispatchIpc: (channel: string, ...args: unknown[]) => void;
  lastCommand: () => { command: string; envelope: BrowserCommentCommandEnvelope };
  ackLastCommand: (ok?: boolean) => Promise<void>;
}

const TARGET: BrowserCommentTargetInfo = {
  kind: 'element',
  point: { x: 100, y: 80 },
  viewport: { width: 1280, height: 720 },
  region: null,
  selectedText: null,
  immediate: false,
  targetTag: 'button',
  targetLabel: 'Save',
  targetRole: 'button',
  targetSelector: '#save-btn',
  targetPath: 'html > body > button#save-btn',
  nearbyText: 'Save changes',
  themeVariant: 'light',
  designBaseline: {
    styles: { color: 'rgb(0, 0, 0)' },
    editableText: 'Save',
    provenance: {},
  },
  markerNumber: 1,
};

function makeWebview(): MockWebviewController {
  const node = document.createElement('webview');
  node.tabIndex = 0;
  const send = vi.fn();
  const focus = vi.fn(node.focus.bind(node));
  const value = Object.assign(node, { send, focus }) as WebviewTag;

  const dispatchIpc = (channel: string, ...args: unknown[]) => {
    value.dispatchEvent(Object.assign(new Event('ipc-message'), { channel, args }));
  };

  const lastCommand = () => {
    const call = send.mock.calls.at(-1);
    if (!call) throw new Error('expected at least one webview.send call');
    return {
      command: call[0] as string,
      envelope: call[1] as BrowserCommentCommandEnvelope,
    };
  };

  const ackLastCommand = async (ok = true) => {
    const { command, envelope } = lastCommand();
    await act(async () => {
      dispatchIpc(BROWSER_COMMENT_COMMAND_RESULT_CHANNEL, {
        requestId: envelope.requestId,
        command,
        ok,
      });
    });
  };

  return { value, send, focus, dispatchIpc, lastCommand, ackLastCommand };
}

function makeCtx(): TabKindHostContext {
  return {
    tabId: 'tab-escape',
    sessionId: 'session-escape',
    workdir: '',
    remoteHostId: null,
    deviceLinkDeviceId: null,
    patchState: vi.fn(),
    onVisibilityChange: vi.fn(() => () => undefined),
    setCloseInterceptor: vi.fn(),
  };
}

function dispatchEscape(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
  const event = new KeyboardEvent('keydown', {
    key: 'Escape',
    bubbles: true,
    cancelable: true,
    ...init,
  });
  act(() => {
    target.dispatchEvent(event);
  });
  return event;
}

describe('BrowserTabBody host Escape handling for page comments', () => {
  let webview: MockWebviewController;
  let wrapper: HTMLDivElement;

  beforeEach(() => {
    voiceMocks.isBusy = false;
    webview = makeWebview();
    wrapper = document.createElement('div');
    document.body.appendChild(wrapper);
    browserState = {
      webview: webview.value,
      wrapper,
      url: 'file:///tmp/page.html',
      title: 'Page comment check',
      favicon: null,
      isLoading: false,
      canGoBack: false,
      canGoForward: false,
      isAudible: false,
      crash: null,
      resourceAlert: null,
      dismissResourceAlert: vi.fn(),
      navigate: vi.fn(),
      reload: vi.fn(),
      reuseNavigation: () => false,
      stop: vi.fn(),
      goBack: vi.fn(),
      goForward: vi.fn(),
    };
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        onRsbBrowserFocusUrlBar: vi.fn(() => () => undefined),
        onRsbBrowserCommand: vi.fn(() => () => undefined),
        rsbBrowserBridge: {
          captureScreenshot: vi.fn(),
          captureScreenshotData: vi.fn(),
        },
        cacheImageFromBuffer: vi.fn(),
        openFileInBrowser: vi.fn(),
        openExternal: vi.fn(),
      },
    });
  });

  afterEach(() => {
    cleanup();
    wrapper.remove();
    delete document.body.dataset.appShortcutRecording;
    delete document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY];
    vi.clearAllMocks();
  });

  async function enterSelectingMode() {
    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
    expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_ENTER_MODE_CHANNEL);
    await webview.ackLastCommand(true);
    expect(screen.getByText('rightSidebar.browser.commentModeHint')).toBeTruthy();
  }

  it('exits selecting mode on Esc from host body, toolbar button, right-sidebar pane, and idle chat composer, and allows re-entry', async () => {
    render(
      createElement(
        'div',
        null,
        createElement(
          'div',
          { 'data-chat-input-root': '' },
          createElement('div', {
            className: 'ProseMirror',
            contentEditable: 'true',
            'data-testid': 'chat-composer',
          }),
        ),
        createElement(
          'aside',
          { 'data-panel-drag-root': 'right-tabs' },
          createElement('button', { type: 'button' }, 'pane-tab'),
          createElement(BrowserTabBody, {
            state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
            ctx: makeCtx(),
            active: true,
            shellVisible: true,
          }),
        ),
      ),
    );

    const targets: EventTarget[] = [
      document.body,
      screen.getByRole('button', { name: 'rightSidebar.browser.comment' }),
      screen.getByRole('button', { name: 'pane-tab' }),
      screen.getByTestId('chat-composer'),
    ];

    for (const target of targets) {
      await enterSelectingMode();
      const event = dispatchEscape(target);
      expect(event.defaultPrevented).toBe(true);
      expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
      expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
      expect(screen.getByRole('button', { name: 'rightSidebar.browser.comment' })).toBeTruthy();
    }
  });

  it.each(['starting', 'selecting', 'pending'] as const)(
    'handles idle Escape through real TipTap in %s mode',
    async (mode) => {
      render(createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(), active: true, shellVisible: true,
      }));
      const composer = document.createElement('div');
      composer.dataset.chatInputRoot = '';
      document.body.appendChild(composer);
      const editor = new Editor({
        element: composer,
        extensions: [Document, Paragraph, Text, ComposerEscapePassthrough],
      });
      try {
        if (mode === 'starting') {
          fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
        } else {
          await enterSelectingMode();
        }
        if (mode === 'pending') {
          act(() => webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET));
          expect(screen.getByPlaceholderText('rightSidebar.browser.commentPlaceholder')).toBeTruthy();
        }
        editor.view.dom.focus();
        const event = dispatchEscape(editor.view.dom, { keyCode: 27 });
        expect(event.defaultPrevented).toBe(true);
        expect(webview.lastCommand().command).toBe(mode === 'pending'
          ? BROWSER_COMMENT_CANCEL_PENDING_CHANNEL : BROWSER_COMMENT_EXIT_MODE_CHANNEL);
        if (mode === 'pending') {
          await webview.ackLastCommand(true);
          editor.view.dom.focus();
          dispatchEscape(editor.view.dom, { keyCode: 27 });
          expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
        }
        expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
      } finally {
        editor.destroy();
        composer.remove();
      }
    },
  );

  it.each(['handler', 'plugin', 'capture', 'repeat', 'modified', 'IME', 'overlay'] as const)(
    'yields real TipTap Escape to %s',
    async (consumer) => {
      render(createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(), active: true, shellVisible: true,
      }));
      const composer = document.createElement('div');
      composer.dataset.chatInputRoot = '';
      document.body.appendChild(composer);
      const consume = vi.fn(() => true);
      const editor = new Editor({
        element: composer,
        extensions: [Document, Paragraph, Text, ComposerEscapePassthrough, Extension.create({
          name: 'escapeConsumer', priority: 0,
          addKeyboardShortcuts: () => ({ Escape: () => consumer === 'plugin' && consume() }),
        })],
        editorProps: { handleKeyDown: () => consumer === 'handler' ? consume() : false },
      });
      const onCapture = (event: KeyboardEvent) => {
        if (consumer === 'capture') event.preventDefault();
      };
      const overlay = document.createElement('div');
      if (consumer === 'overlay') {
        overlay.setAttribute('role', 'dialog');
        overlay.setAttribute('aria-modal', 'true');
      }
      window.addEventListener('keydown', onCapture, true);
      try {
        await enterSelectingMode();
        document.body.appendChild(overlay);
        const count = webview.send.mock.calls.length;
        dispatchEscape(editor.view.dom, {
          keyCode: 27, repeat: consumer === 'repeat',
          ctrlKey: consumer === 'modified', isComposing: consumer === 'IME',
        });
        expect(webview.send.mock.calls.length).toBe(count);
        expect(screen.getByText('rightSidebar.browser.commentModeHint')).toBeTruthy();
        if (consumer === 'handler' || consumer === 'plugin') expect(consume).toHaveBeenCalledOnce();
      } finally {
        window.removeEventListener('keydown', onCapture, true);
        editor.destroy();
        composer.remove();
        overlay.remove();
      }
    },
  );

  it('exits during starting before enter ACK and ignores the late enter acknowledgement', async () => {
    render(
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: true,
        shellVisible: true,
      }),
    );

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.comment' }));
    const enterCmd = webview.lastCommand();
    expect(enterCmd.command).toBe(BROWSER_COMMENT_ENTER_MODE_CHANNEL);

    const event = dispatchEscape(document.body);
    expect(event.defaultPrevented).toBe(true);
    expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);

    await act(async () => {
      webview.dispatchIpc(BROWSER_COMMENT_COMMAND_RESULT_CHANNEL, {
        requestId: enterCmd.envelope.requestId,
        command: enterCmd.command,
        ok: true,
      });
    });

    expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
    expect(screen.getByRole('button', { name: 'rightSidebar.browser.comment' })).toBeTruthy();
  });

  function MaximizedHarness() {
    const [maximized, setMaximized] = useState(true);
    useRightSidebarMaximizeEscape(maximized, () => setMaximized(false));
    return createElement(
      'div',
      { 'data-maximized': String(maximized) },
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: true,
        shellVisible: true,
      }),
    );
  }

  it('uses layered Esc for pending popover (style input, button, or host body) and right-sidebar maximize', async () => {
    const { container } = render(createElement(MaximizedHarness));
    const harness = container.firstElementChild as HTMLElement;

    await enterSelectingMode();
    act(() => {
      webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET);
    });
    expect(screen.getByPlaceholderText('rightSidebar.browser.commentPlaceholder')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'rightSidebar.browser.styleTweaksExpand' }));
    const styleTextInput = screen.getByDisplayValue('Save');
    styleTextInput.focus();

    const firstEsc = dispatchEscape(styleTextInput);
    expect(firstEsc.defaultPrevented).toBe(true);
    expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
    expect(harness.dataset.maximized).toBe('true');

    const sendsDuringCancel = webview.send.mock.calls.length;
    const duringCancelEsc = dispatchEscape(document.body);
    expect(duringCancelEsc.defaultPrevented).toBe(true);
    expect(webview.send.mock.calls.length).toBe(sendsDuringCancel);
    expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
    expect(harness.dataset.maximized).toBe('true');

    await webview.ackLastCommand(true);
    expect(screen.getByText('rightSidebar.browser.commentModeHint')).toBeTruthy();
    expect(harness.dataset.maximized).toBe('true');

    const secondEsc = dispatchEscape(document.body);
    expect(secondEsc.defaultPrevented).toBe(true);
    expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
    expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
    expect(harness.dataset.maximized).toBe('true');

    const thirdEsc = dispatchEscape(document.body);
    expect(thirdEsc.defaultPrevented).toBe(true);
    expect(harness.dataset.maximized).toBe('false');
  });

  it('returns focus from the guest so the next Escape exits maximize', async () => {
    wrapper.appendChild(webview.value);
    const { container } = render(createElement(MaximizedHarness));
    const harness = container.firstElementChild as HTMLElement;
    await enterSelectingMode();
    expect(document.activeElement).toBe(webview.value);

    act(() => webview.dispatchIpc(BROWSER_COMMENT_MODE_EXITED_CHANNEL));

    expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
    expect(document.activeElement).not.toBe(webview.value);
    expect(harness.dataset.maximized).toBe('true');
    const nextEscape = dispatchEscape(document.activeElement!);
    expect(nextEscape.defaultPrevented).toBe(true);
    expect(harness.dataset.maximized).toBe('false');
  });

  it('preserves host focus when the guest exit arrives after focus has moved', async () => {
    wrapper.appendChild(webview.value);
    render(createElement(MaximizedHarness));
    await enterSelectingMode();
    expect(document.activeElement).toBe(webview.value);
    const address = screen.getByRole('button', { name: 'file:///tmp/page.html' });
    address.focus();

    act(() => webview.dispatchIpc(BROWSER_COMMENT_MODE_EXITED_CHANNEL));

    expect(document.activeElement).toBe(address);
  });

  it('releases guest focus when exiting comment mode via the toolbar toggle so the next Escape exits maximize', async () => {
    wrapper.appendChild(webview.value);
    const { container } = render(createElement(MaximizedHarness));
    const harness = container.firstElementChild as HTMLElement;
    await enterSelectingMode();
    expect(document.activeElement).toBe(webview.value);

    const exitButton = screen.getByRole('button', { name: 'rightSidebar.browser.exitCommentMode' });
    fireEvent.mouseDown(exitButton);
    fireEvent.click(exitButton);

    expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
    expect(document.activeElement).not.toBe(webview.value);
    expect(harness.dataset.maximized).toBe('true');
    const nextEscape = dispatchEscape(document.activeElement!);
    expect(nextEscape.defaultPrevented).toBe(true);
    expect(harness.dataset.maximized).toBe('false');
  });

  it('releases guest focus on navigation exit while preserving focus already moved to the host', async () => {
    wrapper.appendChild(webview.value);
    render(createElement(MaximizedHarness));
    await enterSelectingMode();
    expect(document.activeElement).toBe(webview.value);

    act(() => {
      webview.value.dispatchEvent(new Event('did-navigate'));
    });

    expect(screen.queryByText('rightSidebar.browser.commentModeHint')).toBeNull();
    expect(document.activeElement).not.toBe(webview.value);

    await enterSelectingMode();
    expect(document.activeElement).toBe(webview.value);
    const address = screen.getByRole('button', { name: 'file:///tmp/page.html' });
    address.focus();

    const exitButton = screen.getByRole('button', { name: 'rightSidebar.browser.exitCommentMode' });
    fireEvent.mouseDown(exitButton);
    fireEvent.click(exitButton);

    expect(document.activeElement).toBe(address);
  });

  it('cancels pending popover when Esc fires on host body outside the popover, unless voice is busy', async () => {
    const view = render(
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: true,
        shellVisible: true,
      }),
    );

    await enterSelectingMode();
    voiceMocks.isBusy = true;
    act(() => {
      webview.dispatchIpc(BROWSER_COMMENT_ELEMENT_SELECTED_CHANNEL, TARGET);
    });
    const sendCountBefore = webview.send.mock.calls.length;

    fireEvent.keyDown(screen.getByPlaceholderText('rightSidebar.browser.commentPlaceholder'), {
      key: 'Escape',
    });
    dispatchEscape(document.body);
    expect(webview.send.mock.calls.length).toBe(sendCountBefore);

    voiceMocks.isBusy = false;
    view.rerender(
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: true,
        shellVisible: true,
      }),
    );
    const event = dispatchEscape(document.body);
    expect(event.defaultPrevented).toBe(true);
    expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_CANCEL_PENDING_CHANNEL);
  });

  it('yields Esc to address bar edit, dropdown overlays, dialogs, hover-safe tooltips, and consumed chat events', async () => {
    const onChatEscape = vi.fn((event: KeyboardEvent) => {
      event.preventDefault();
    });
    render(
      createElement(
        'div',
        null,
        createElement(
          'div',
          { 'data-chat-input-root': '' },
          createElement('div', {
            className: 'ProseMirror',
            contentEditable: 'true',
            'data-testid': 'consumed-composer',
          }),
        ),
        createElement(BrowserTabBody, {
          state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
          ctx: makeCtx(),
          active: true,
          shellVisible: true,
        }),
      ),
    );

    await enterSelectingMode();
    const sendCountBefore = webview.send.mock.calls.length;

    fireEvent.click(screen.getByRole('button', { name: 'file:///tmp/page.html' }));
    const urlInput = screen.getByRole('textbox');
    fireEvent.keyDown(urlInput, { key: 'Escape' });
    expect(webview.send.mock.calls.length).toBe(sendCountBefore);
    expect(screen.getByText('rightSidebar.browser.commentModeHint')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'mock.dropdown.open' }));
    dispatchEscape(document.body);
    expect(webview.send.mock.calls.length).toBe(sendCountBefore);
    fireEvent.click(screen.getByRole('button', { name: 'mock.dropdown.close' }));

    const consumedComposer = screen.getByTestId('consumed-composer');
    consumedComposer.addEventListener('keydown', onChatEscape);
    dispatchEscape(consumedComposer);
    consumedComposer.removeEventListener('keydown', onChatEscape);
    expect(onChatEscape).toHaveBeenCalledOnce();
    expect(webview.send.mock.calls.length).toBe(sendCountBefore);

    const tooltipWrapper = document.createElement('div');
    tooltipWrapper.setAttribute('data-radix-popper-content-wrapper', '');
    const tooltipRole = document.createElement('span');
    tooltipRole.setAttribute('role', 'tooltip');
    tooltipWrapper.appendChild(tooltipRole);
    document.body.appendChild(tooltipWrapper);
    try {
      const event = dispatchEscape(document.body);
      expect(event.defaultPrevented).toBe(true);
      expect(webview.lastCommand().command).toBe(BROWSER_COMMENT_EXIT_MODE_CHANNEL);
    } finally {
      tooltipWrapper.remove();
    }
  });

  it('does not submit comment when pressing Enter on popover buttons', () => {
    const onSubmit = vi.fn();
    const onCancel = vi.fn();
    render(
      createElement(BrowserCommentPopover, {
        anchor: { x: 100, y: 80 },
        submitting: false,
        designBaseline: TARGET.designBaseline,
        editorDraft: { text: 'Has text', styleEdits: {}, textEdit: null },
        onEditorDraftChange: vi.fn(),
        onSubmit,
        onCancel,
        onPreviewDesign: vi.fn(),
        onResetDesign: vi.fn(),
      }),
    );

    const cancelButton = screen.getByRole('button', { name: 'rightSidebar.browser.commentCancel' });
    fireEvent.keyDown(cancelButton, { key: 'Enter' });
    expect(onSubmit).not.toHaveBeenCalled();

    fireEvent.keyDown(cancelButton, { key: 'Escape' });
    expect(onCancel).toHaveBeenCalledOnce();
  });

  it('ignores hidden/inactive tabs on Esc', async () => {
    const view = render(
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: true,
        shellVisible: true,
      }),
    );
    await enterSelectingMode();

    view.rerender(
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: false,
        shellVisible: true,
      }),
    );
    const sendsAfterHide = webview.send.mock.calls.length;
    const event = dispatchEscape(document.body);
    expect(event.defaultPrevented).toBe(false);
    expect(webview.send.mock.calls.length).toBe(sendsAfterHide);
  });

  it('focuses webview upon entering selecting mode unless the user is editing the address bar', async () => {
    render(
      createElement(BrowserTabBody, {
        state: { url: 'file:///tmp/page.html', title: 'Page', favicon: null, isAudible: false },
        ctx: makeCtx(),
        active: true,
        shellVisible: true,
      }),
    );

    await enterSelectingMode();
    expect(webview.focus).toHaveBeenCalledWith({ preventScroll: true });

    dispatchEscape(document.body);
    webview.focus.mockClear();

    fireEvent.click(screen.getByRole('button', { name: 'file:///tmp/page.html' }));
    const urlInput = screen.getByRole('textbox');
    urlInput.focus();
    expect(document.activeElement).toBe(urlInput);

    await enterSelectingMode();
    expect(webview.focus).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(urlInput);
  });
});

describe('shouldBrowserCommentHandleHostEscape guard matrix', () => {
  afterEach(() => {
    document.body.replaceChildren();
    delete document.body.dataset.appShortcutRecording;
    delete document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY];
  });

  function makeEvent(target: EventTarget, init: KeyboardEventInit = {}): KeyboardEvent {
    const event = new KeyboardEvent('keydown', {
      key: 'Escape',
      bubbles: true,
      cancelable: true,
      ...init,
    });
    Object.defineProperty(event, 'target', { value: target });
    return event;
  }

  it.each([
    ['repeat', { repeat: true }],
    ['IME isComposing', { isComposing: true }],
    ['IME keyCode 229', { keyCode: 229 }],
    ['Ctrl+Esc', { ctrlKey: true }],
    ['Shift+Esc', { shiftKey: true }],
    ['Alt+Esc', { altKey: true }],
    ['Meta+Esc', { metaKey: true }],
    ['non-Escape key', { key: 'Enter' }],
  ])('rejects %s', (_label, init) => {
    const root = document.createElement('div');
    document.body.appendChild(root);
    expect(
      shouldBrowserCommentHandleHostEscape(makeEvent(document.body, init), {
        root,
        wrapper: null,
        chromeOverlayOpen: false,
      }),
    ).toBe(false);
  });

  it('rejects shortcut recording, interaction locks, vim hints, modal dialogs, xterm, CodeMirror, inputs, foreign contenteditable, and unrelated cards', () => {
    const root = document.createElement('div');
    const outsideButton = document.createElement('button');
    const xterm = document.createElement('div');
    xterm.className = 'xterm';
    const xtermInner = document.createElement('div');
    xterm.appendChild(xtermInner);
    const cm = document.createElement('div');
    cm.className = 'cm-editor';
    const cmInner = document.createElement('div');
    cm.appendChild(cmInner);
    const plainInput = document.createElement('input');
    const foreignEditable = document.createElement('div');
    foreignEditable.setAttribute('contenteditable', 'true');
    document.body.append(root, outsideButton, xterm, cm, plainInput, foreignEditable);

    const ctx = { root, wrapper: null, chromeOverlayOpen: false };
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(outsideButton), ctx)).toBe(false);
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(xtermInner), ctx)).toBe(false);
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(cmInner), ctx)).toBe(false);
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(plainInput), ctx)).toBe(false);
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(foreignEditable), ctx)).toBe(false);

    document.body.dataset.appShortcutRecording = '1';
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(document.body), ctx)).toBe(false);
    delete document.body.dataset.appShortcutRecording;

    const releaseLock = acquireAppInteractionLock();
    try {
      expect(shouldBrowserCommentHandleHostEscape(makeEvent(document.body), ctx)).toBe(false);
    } finally {
      releaseLock();
    }

    document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY] = '1';
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(document.body), ctx)).toBe(false);
    delete document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY];

    const dialog = document.createElement('div');
    dialog.setAttribute('role', 'dialog');
    dialog.setAttribute('data-state', 'open');
    document.body.appendChild(dialog);
    expect(shouldBrowserCommentHandleHostEscape(makeEvent(document.body), ctx)).toBe(false);
    dialog.remove();

    expect(shouldBrowserCommentHandleHostEscape(makeEvent(document.body), ctx)).toBe(true);
  });

  it('transfers focus to webview from body or chat composer without stealing URL bar or modal input focus', () => {
    const root = document.createElement('div');
    const chatRoot = document.createElement('div');
    chatRoot.setAttribute('data-chat-input-root', '');
    const chatEditor = document.createElement('div');
    chatEditor.setAttribute('contenteditable', 'true');
    chatEditor.tabIndex = 0;
    chatRoot.appendChild(chatEditor);
    const urlInput = document.createElement('input');
    const foreignEditable = document.createElement('div');
    foreignEditable.setAttribute('contenteditable', 'true');
    foreignEditable.tabIndex = 0;
    document.body.append(root, chatRoot, urlInput, foreignEditable);

    const ctx = { root, wrapper: null, chromeOverlayOpen: false };
    expect(shouldFocusWebviewForCommentSelection(ctx)).toBe(true);

    chatEditor.focus();
    expect(shouldFocusWebviewForCommentSelection(ctx)).toBe(true);

    urlInput.focus();
    expect(shouldFocusWebviewForCommentSelection(ctx)).toBe(false);

    foreignEditable.focus();
    expect(shouldFocusWebviewForCommentSelection(ctx)).toBe(false);

    chatEditor.focus();
    expect(
      shouldFocusWebviewForCommentSelection({ root, wrapper: null, chromeOverlayOpen: true }),
    ).toBe(false);
  });
});
