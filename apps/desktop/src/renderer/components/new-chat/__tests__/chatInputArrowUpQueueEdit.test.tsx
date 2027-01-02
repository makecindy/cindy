// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps, ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { ChatInput } from '../ChatInput';
import {
  clearDraft,
  saveDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import { setVimModeEnabled } from '@/lib/vimModePreference';
import type { UseVoiceInputResult } from '@/voice-input/useVoiceInput';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  editor: null as Editor | null,
  listDesktopCommands: vi.fn(async () => ({
    success: true,
    commands: [{ name: 'clear', description: 'Clear', source: 'desktop' }],
  })),
  uploadChatFolder: vi.fn(),
  chatCancel: vi.fn(async () => undefined),
}));

vi.mock('@/features/bots/botStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/botStore')>()),
  useBotProfiles: () => [],
}));
vi.mock('@/features/bots/companionCloudStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/companionCloudStore')>()),
  useCompanionCloud: () => ({
    enabled: false,
    selfDeviceId: 'local',
    humanActorId: null,
    actors: [],
    demotedBotIds: [],
  }),
}));
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: h.t }),
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', async (original) => {
  const real = await original<typeof import('@/components/ui/confirm-dialog-provider')>();
  return { ...real, useConfirmDialog: () => ({ confirm: vi.fn() }) };
});
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({ items, renderItem }: { items: readonly unknown[]; renderItem: (item: unknown, index: number) => ReactNode }) => (
    <div>{items.map((item, index) => <div key={index}>{renderItem(item, index)}</div>)}</div>
  ),
}));
vi.mock('../ModelSelector', async (original) => {
  const real = await original<typeof import('../ModelSelector')>();
  return { ...real, ModelSelector: () => null };
});
vi.mock('@/hooks/useSshCodexProviders', () => ({
  useSshCodexProviders: () => ({ providers: [], status: 'ready', refresh: () => {} }),
}));
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));
vi.mock('../PermissionSelector', () => ({ PermissionSelector: () => null }));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: () => null }));
vi.mock('@/lib/atResourceService', async (original) => ({
  ...(await original<typeof import('@/lib/atResourceService')>()),
  scanAtResources: vi.fn().mockResolvedValue({ success: true, items: [], truncated: false }),
}));
vi.mock('../SlashCommandPalette', () => ({ SlashCommandPalette: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({
  useVoiceInput: () => ({
    state: 'idle',
    available: false,
    busy: false,
    error: null,
    notice: null,
    speakerFiltered: false,
    stop: vi.fn().mockResolvedValue(undefined),
    cancel: vi.fn().mockResolvedValue(undefined),
    getState: () => 'idle',
    getLastSubmittedText: () => '',
    getLastRefinement: () => null,
    isListening: false,
    isBusy: false,
    draftText: '',
    draftSource: null,
    draftRange: null,
    start: () => false,
  }) as unknown as UseVoiceInputResult,
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: [], providerOrder: [], loading: false }),
}));
vi.mock('@/hooks/useDeviceProviders', () => ({
  useDeviceProviders: () => ({ providers: [], loading: false, unsupported: false }),
}));
vi.mock('@/hooks/useConnectedSource', () => ({
  useConnectedSource: () => ({ hasConnectedSource: true, loading: false }),
}));
vi.mock('@/hooks/useAvailableAgents', () => ({
  useAvailableAgents: () => ({ agents: [], loading: false }),
}));
vi.mock('@/hooks/useAgentCapabilities', async (original) => ({
  ...(await original<typeof import('@/hooks/useAgentCapabilities')>()),
  useAgentCapabilities: () => ({ capabilities: null, loading: false }),
}));
vi.mock('@tiptap/react', async (original) => {
  const actual = await original<typeof import('@tiptap/react')>();
  return {
    ...actual,
    useEditor: (...args: Parameters<typeof actual.useEditor>) => {
      const ed = actual.useEditor(...args);
      if (ed) h.editor = ed;
      return ed;
    },
  };
});

const noOp = () => {};
const api = new Proxy(
  {},
  {
    get: (_obj, key) => {
      if (key === 'peekPendingInstall') return async () => null;
      if (key === 'listDesktopCommands') return h.listDesktopCommands;
      if (key === 'fileBrowser') {
        return {
          uploadChatFolder: h.uploadChatFolder,
          chatCancel: h.chatCancel,
          onTransferProgress: () => noOp,
        };
      }
      if (key === 'listAgentCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listAgentSkills') return async () => ({ success: true, skills: [] });
      if (key === 'listSync') return () => ({ ghosts: [] });
      if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
      if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
      if (key === 'getMicrophonePermissionCached') return () => ({ ok: true, status: 'granted' });
      if (key === 'platform') return 'darwin';
      if (key === 'modelAccess') return undefined;
      if (key === 'then') return undefined;
      if (String(key).startsWith('on')) return () => noOp;
      return new Proxy(() => Promise.resolve(undefined), {
        get: (_fn, nested) => (api as Record<PropertyKey, unknown>)[nested],
      });
    },
  },
);

function makeAttachmentState(
  overrides: Partial<ComponentProps<typeof ChatInput>['attachmentState']> = {},
): ComponentProps<typeof ChatInput>['attachmentState'] {
  const attachments = overrides.attachments ?? [];
  return {
    attachments,
    pendingFiles: overrides.pendingFiles ?? [],
    pendingImages: overrides.pendingImages ?? [],
    hasAttachments: overrides.hasAttachments ?? attachments.length > 0,
    addFiles: vi.fn(async () => undefined),
    addClipboardImage: vi.fn(async () => undefined),
    rejections: [],
    dismissRejection: vi.fn(),
    clearRejections: vi.fn(),
    addFolderPath: vi.fn(),
    pendingFoldersVersion: 0,
    consumePendingFolders: () => [],
    addFileMention: vi.fn(),
    pendingFileMentionsVersion: 0,
    consumePendingFileMentions: () => [],
    removeFile: vi.fn(),
    updateFile: vi.fn(),
    discardFiles: vi.fn(),
    restoreFiles: (files) => [...files],
    clearFiles: vi.fn(),
    ...overrides,
  };
}

function makeAttachedFile(id = 'att-1'): AttachedFile {
  return {
    id,
    name: 'note.png',
    path: '/tmp/note.png',
    ext: '.png',
    size: 128,
    category: 'image',
    mimeType: 'image/png',
    url: 'xdt-image://test/note.png',
  };
}

function renderComposer(overrides: Partial<ComponentProps<typeof ChatInput>> = {}) {
  const sessionId = overrides.sessionId ?? 'session-arrow-up';
  return render(
    <ChatInput
      sessionId={sessionId}
      draftKey={overrides.draftKey ?? sessionId}
      deviceLinkDeviceId={null}
      runtimeAgentKind="codex"
      vendorKey="codex"
      initialWorkingDir="/synthetic-workspace"
      initialModel="gpt-test"
      initialProviderId="openai"
      attachmentState={overrides.attachmentState ?? makeAttachmentState()}
      hideRuntimeControls
      showFolderPicker={false}
      disableAutofocus
      onSend={vi.fn()}
      {...overrides}
    />,
  );
}

function dispatchKeyDown(
  key: string,
  init: KeyboardEventInit & { keyCode?: number } = {},
): KeyboardEvent {
  const editor = h.editor!;
  const event = new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true, ...init });
  if (init.keyCode !== undefined) {
    Object.defineProperty(event, 'keyCode', { value: init.keyCode });
  }
  act(() => {
    editor.view.dom.dispatchEvent(event);
  });
  return event;
}

beforeEach(() => {
  h.editor = null;
  h.uploadChatFolder.mockReset();
  h.chatCancel.mockReset().mockResolvedValue(undefined);
  setComposerDraftOwner('arrow-up-test-owner');
  setVimModeEnabled(false);
  clearDraft('session-arrow-up');
  vi.stubGlobal('electronAPI', api);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
});

afterEach(() => {
  setVimModeEnabled(false);
  cleanup();
  vi.unstubAllGlobals();
});

describe('ChatInput ArrowUp queue edit shortcut', () => {
  it('triggers editing the latest queued message when empty even with empty history', async () => {
    const onEditLatestQueuedMessage = vi.fn(() => true);
    renderComposer({ messages: [], onEditLatestQueuedMessage });
    await waitFor(() => expect(h.editor).toBeTruthy());

    const event = dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).toHaveBeenCalledTimes(1);
    expect(event.defaultPrevented).toBe(true);
  });

  it('falls back to browsing history when no queued message is editable', async () => {
    const onEditLatestQueuedMessage = vi.fn(() => false);
    renderComposer({
      messages: [
        { role: 'user', content: 'older prompt' },
        { role: 'user', content: 'latest prompt' },
      ],
      onEditLatestQueuedMessage,
    });
    await waitFor(() => expect(h.editor).toBeTruthy());

    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.editor!.getText()).toBe('latest prompt');

    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.editor!.getText()).toBe('older prompt');

    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('latest prompt');
    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('');
  });

  it('does not trigger queue edit while already browsing history until returning to empty', async () => {
    let editable = false;
    const onEditLatestQueuedMessage = vi.fn(() => editable);
    renderComposer({
      messages: [
        { role: 'user', content: 'first sent' },
        { role: 'user', content: 'second sent' },
      ],
      onEditLatestQueuedMessage,
    });
    await waitFor(() => expect(h.editor).toBeTruthy());

    dispatchKeyDown('ArrowUp');
    expect(h.editor!.getText()).toBe('second sent');

    editable = true;
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).toHaveBeenCalledTimes(1);
    expect(h.editor!.getText()).toBe('first sent');

    dispatchKeyDown('ArrowDown');
    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('');

    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).toHaveBeenCalledTimes(2);
  });

  it('does not trigger queue edit when composer has text, chips, inline quotes, attachments, pending files, or stored draft quotes', async () => {
    const onEditLatestQueuedMessage = vi.fn(() => true);
    const view = renderComposer({ onEditLatestQueuedMessage });
    await waitFor(() => expect(h.editor).toBeTruthy());

    act(() => { h.editor!.commands.setContent('some text'); });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'mentionChip', attrs: { kind: 'file', label: 'a.ts', path: 'a.ts' } }] }],
      });
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'pastedTextChip', attrs: { text: 'a\nb', display: 'Pasted' } }] }],
      });
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'composerQuote', attrs: { text: 'quoted' } }] }],
      });
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => { h.editor!.commands.clearContent(); });
    view.rerender(
      <ChatInput
        sessionId="session-arrow-up"
        draftKey="session-arrow-up"
        deviceLinkDeviceId={null}
        runtimeAgentKind="codex"
        vendorKey="codex"
        initialWorkingDir="/synthetic-workspace"
        initialModel="gpt-test"
        initialProviderId="openai"
        attachmentState={makeAttachmentState({ attachments: [makeAttachedFile()] })}
        hideRuntimeControls
        showFolderPicker={false}
        disableAutofocus
        onSend={vi.fn()}
        onEditLatestQueuedMessage={onEditLatestQueuedMessage}
      />,
    );
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    view.rerender(
      <ChatInput
        sessionId="session-arrow-up"
        draftKey="session-arrow-up"
        deviceLinkDeviceId={null}
        runtimeAgentKind="codex"
        vendorKey="codex"
        initialWorkingDir="/synthetic-workspace"
        initialModel="gpt-test"
        initialProviderId="openai"
        attachmentState={makeAttachmentState({ pendingFiles: [{ id: 'p1', name: 'uploading.pdf' }] })}
        hideRuntimeControls
        showFolderPicker={false}
        disableAutofocus
        onSend={vi.fn()}
        onEditLatestQueuedMessage={onEditLatestQueuedMessage}
      />,
    );
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    view.rerender(
      <ChatInput
        sessionId="session-arrow-up"
        draftKey="session-arrow-up"
        deviceLinkDeviceId={null}
        runtimeAgentKind="codex"
        vendorKey="codex"
        initialWorkingDir="/synthetic-workspace"
        initialModel="gpt-test"
        initialProviderId="openai"
        attachmentState={makeAttachmentState()}
        hideRuntimeControls
        showFolderPicker={false}
        disableAutofocus
        onSend={vi.fn()}
        onEditLatestQueuedMessage={onEditLatestQueuedMessage}
      />,
    );
    act(() => {
      saveDraft('session-arrow-up', {
        text: null,
        attachments: [],
        quotes: [{ text: 'legacy quote' }],
        browserComments: [],
      });
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => {
      saveDraft('session-arrow-up', {
        text: null,
        attachments: [],
        quotes: [],
        browserComments: [
          {
            id: 'bc-1',
            markerNumber: 1,
            pageUrl: 'https://example.com',
            target: {
              kind: 'element',
              point: { x: 10, y: 20 },
              viewport: { width: 1280, height: 800 },
              region: null,
              selectedText: null,
              immediate: false,
              targetTag: 'div',
              targetLabel: 'Heading',
              targetRole: null,
              targetSelector: '#main',
              targetPath: 'body > #main',
              nearbyText: null,
              themeVariant: null,
              designBaseline: null,
              markerNumber: 1,
            },
            comment: 'Fix alignment',
            screenshot: makeAttachedFile('bc-img-1'),
          },
        ],
      });
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
  });

  it('ignores modified ArrowUp, IME composition, and open slash or mention menus', async () => {
    const onEditLatestQueuedMessage = vi.fn(() => true);
    renderComposer({ onEditLatestQueuedMessage });
    await waitFor(() => expect(h.editor).toBeTruthy());

    dispatchKeyDown('ArrowUp', { shiftKey: true });
    dispatchKeyDown('ArrowUp', { altKey: true });
    dispatchKeyDown('ArrowUp', { ctrlKey: true });
    dispatchKeyDown('ArrowUp', { metaKey: true });
    dispatchKeyDown('ArrowUp', { repeat: true });
    dispatchKeyDown('ArrowUp', { isComposing: true });
    dispatchKeyDown('ArrowUp', { keyCode: 229 });
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => {
      h.editor!.view.dom.dispatchEvent(new Event('compositionstart', { bubbles: true }));
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
    act(() => {
      h.editor!.view.dom.dispatchEvent(new Event('compositionend', { bubbles: true }));
    });

    act(() => {
      h.editor!.commands.setContent('/');
      h.editor!.commands.focus('end');
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    act(() => {
      h.editor!.commands.setContent('@');
      h.editor!.commands.focus('end');
    });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
  });

  it('keeps Vim normal mode ahead of ArrowUp queue edit while allowing insert mode', async () => {
    setVimModeEnabled(true);
    const onEditLatestQueuedMessage = vi.fn(() => true);
    renderComposer({ onEditLatestQueuedMessage });
    await waitFor(() => expect(h.editor).toBeTruthy());

    dispatchKeyDown('Escape');
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    dispatchKeyDown('i');
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).toHaveBeenCalledTimes(1);
  });

  it('does not trigger queue edit when disabled, sendBlocked, or saving', async () => {
    const onEditLatestQueuedMessage = vi.fn(() => true);
    const view = renderComposer({ disabled: true, onEditLatestQueuedMessage });
    await waitFor(() => expect(h.editor).toBeTruthy());

    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    view.rerender(
      <ChatInput
        sessionId="session-arrow-up"
        draftKey="session-arrow-up"
        deviceLinkDeviceId={null}
        runtimeAgentKind="codex"
        vendorKey="codex"
        initialWorkingDir="/synthetic-workspace"
        initialModel="gpt-test"
        initialProviderId="openai"
        attachmentState={makeAttachmentState()}
        hideRuntimeControls
        showFolderPicker={false}
        disableAutofocus
        sendBlocked
        onSend={vi.fn()}
        onEditLatestQueuedMessage={onEditLatestQueuedMessage}
      />,
    );
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();

    view.rerender(
      <ChatInput
        sessionId="session-arrow-up"
        draftKey="session-arrow-up"
        deviceLinkDeviceId={null}
        runtimeAgentKind="codex"
        vendorKey="codex"
        initialWorkingDir="/synthetic-workspace"
        initialModel="gpt-test"
        initialProviderId="openai"
        attachmentState={makeAttachmentState()}
        hideRuntimeControls
        showFolderPicker={false}
        disableAutofocus
        queueEditingClientId="q-1"
        queueEditSaving
        onSend={vi.fn()}
        onEditLatestQueuedMessage={onEditLatestQueuedMessage}
      />,
    );
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
  });

  it('does not jump to another queued message or overwrite with history when pressing ArrowUp while editing a queued message', async () => {
    const onEditLatestQueuedMessage = vi.fn(() => true);
    renderComposer({
      queueEditingClientId: 'q-1',
      messages: [{ role: 'user', content: 'old history entry' }],
      onEditLatestQueuedMessage,
    });
    await waitFor(() => expect(h.editor).toBeTruthy());

    act(() => { h.editor!.commands.setContent('editing draft'); });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
    expect(h.editor!.getText()).toBe('editing draft');

    act(() => { h.editor!.commands.clearContent(); });
    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
    expect(h.editor!.getText()).toBe('');

    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('');
  });

  it('does not trigger queue edit or cancel an active remote folder upload on ArrowUp', async () => {
    let consumed = false;
    h.uploadChatFolder.mockReturnValue(new Promise(() => {}));
    const onEditLatestQueuedMessage = vi.fn(() => true);
    renderComposer({
      deviceLinkDeviceId: 'remote-dev-1',
      attachmentState: makeAttachmentState({
        pendingFoldersVersion: 1,
        consumePendingFolders: () => {
          if (consumed) return [];
          consumed = true;
          return [{ path: '/tmp/folder-a', source: 'local', file: new File([], 'folder-a') }];
        },
      }),
      onEditLatestQueuedMessage,
    });

    await waitFor(() => {
      expect(h.editor).toBeTruthy();
      expect(h.uploadChatFolder).toHaveBeenCalledTimes(1);
    });

    dispatchKeyDown('ArrowUp');
    expect(onEditLatestQueuedMessage).not.toHaveBeenCalled();
    expect(h.chatCancel).not.toHaveBeenCalled();
  });
});
