// @vitest-environment jsdom
import { act, cleanup, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComponentProps, ReactNode } from 'react';
import type { Editor } from '@tiptap/react';
import { ChatInput } from '../ChatInput';
import {
  clearDraft,
  setComposerDraftOwner,
} from '@/lib/composerDraftStore';
import type { UseVoiceInputResult } from '@/voice-input/useVoiceInput';

const h = vi.hoisted(() => ({
  t: (key: string) => key,
  editor: null as Editor | null,
  listDesktopCommands: vi.fn(async () => ({
    success: true,
    commands: [{ name: 'clear', description: 'Clear', source: 'desktop' }],
  })),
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
  setComposerDraftOwner('arrow-up-test-owner');
  clearDraft('session-arrow-up');
  vi.stubGlobal('electronAPI', api);
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  Object.defineProperty(HTMLElement.prototype, 'scrollIntoView', { configurable: true, value: () => {} });
  Object.defineProperty(Range.prototype, 'getClientRects', { configurable: true, value: () => [] });
  Object.defineProperty(Range.prototype, 'getBoundingClientRect', { configurable: true, value: () => new DOMRect() });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ChatInput history arrow keys', () => {
  it('browses sent history from an empty composer', async () => {
    renderComposer({
      messages: [
        { role: 'user', content: 'older prompt' },
        { role: 'user', content: 'latest prompt' },
      ],
    });
    await waitFor(() => expect(h.editor).toBeTruthy());

    dispatchKeyDown('ArrowUp');
    expect(h.editor!.getText()).toBe('latest prompt');
    dispatchKeyDown('ArrowUp');
    expect(h.editor!.getText()).toBe('older prompt');
    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('latest prompt');
    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('');
  });

  it('does not overwrite a queued message edit with history', async () => {
    renderComposer({
      queueEditingClientId: 'q-1',
      messages: [{ role: 'user', content: 'old history entry' }],
    });
    await waitFor(() => expect(h.editor).toBeTruthy());

    act(() => { h.editor!.commands.setContent('editing draft'); });
    dispatchKeyDown('ArrowUp');
    expect(h.editor!.getText()).toBe('editing draft');

    act(() => { h.editor!.commands.clearContent(); });
    dispatchKeyDown('ArrowUp');
    expect(h.editor!.getText()).toBe('');
    dispatchKeyDown('ArrowDown');
    expect(h.editor!.getText()).toBe('');
  });
});
