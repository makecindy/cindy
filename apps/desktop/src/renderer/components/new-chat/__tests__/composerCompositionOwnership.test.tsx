// @vitest-environment jsdom
import { createRequire } from 'node:module';
import type { ComponentProps, ReactNode } from 'react';
import { act, cleanup, fireEvent, render, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Editor } from '@tiptap/react';
import { EditorState, Plugin, TextSelection } from '@tiptap/pm/state';
import { Schema } from '@tiptap/pm/model';
import * as pmView from 'prosemirror-view';
import { Decoration, DecorationSet, EditorView } from 'prosemirror-view';
import { Tooltip } from '@/components/ui/tooltip';
import { clearDraft, discardDraft } from '@/lib/composerDraftStore';
import type { UseVoiceInputOptions, UseVoiceInputResult } from '@/voice-input/useVoiceInput';
import type { BotGroupMemberView, BotGroupMessageView } from '../../../../shared/botGroupChat';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { ChatInput } from '../ChatInput';
import { TestDataTransfer } from './composerClipboardTestBridge';
import { setSlashCommandRoster } from '../SlashCommandDecoration';
import { BotGroupComposer } from '@/features/bots/BotGroupComposer';
import { sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';

const harness = vi.hoisted(() => ({
  t: (key: string, options?: Record<string, unknown>) =>
    key === 'newChat.pastedText.chipLabel'
      ? `Pasted text (${String(options?.lines ?? 0)} lines)`
      : key,
  editor: null as Editor | null,
  confirm: vi.fn(),
  toastError: vi.fn(),
  toastWarning: vi.fn(),
  toastInfo: vi.fn(),
  sendReply: vi.fn(),
  sendBotGroupMessage: vi.fn(),
  cloud: {
    enabled: false,
    selfDeviceId: 'local',
    humanActorId: null,
    actors: [],
    demotedBotIds: [],
  } as CompanionCloudSnapshot,
}));

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({
    t: harness.t,
    i18n: { language: 'en-US', resolvedLanguage: 'en' },
  }),
}));
vi.mock('react-router-dom', async (original) => ({
  ...(await original<typeof import('react-router-dom')>()),
  useNavigate: () => vi.fn(),
}));
vi.mock('@/components/ui/confirm-dialog-provider', async (original) => ({
  ...(await original<typeof import('@/components/ui/confirm-dialog-provider')>()),
  useConfirmDialog: () => ({ confirm: harness.confirm }),
}));
vi.mock('@/features/bots/botStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/botStore')>()),
  useBotProfiles: () => [],
}));
vi.mock('@/features/bots/companionCloudStore', async (original) => ({
  ...(await original<typeof import('@/features/bots/companionCloudStore')>()),
  useCompanionCloud: () => harness.cloud,
}));
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({
    items,
    renderItem,
  }: {
    items: readonly unknown[];
    renderItem: (item: unknown, index: number) => ReactNode;
  }) => <div>{items.map((item, index) => <div key={index}>{renderItem(item, index)}</div>)}</div>,
}));
vi.mock('../ModelSelector', async (original) => ({
  ...(await original<typeof import('../ModelSelector')>()),
  ModelSelector: () => <span data-testid="model-selector" />,
}));
vi.mock('@/hooks/useSshCodexProviders', () => ({
  useSshCodexProviders: () => ({ providers: [], status: 'ready', refresh: () => {} }),
}));
vi.mock('../ExtraDirsButton', () => ({ ExtraDirsButton: () => null }));
vi.mock('../PermissionSelector', () => ({ PermissionSelector: () => null }));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({
  FolderPickerPopover: () => null,
  addRecentFolder: vi.fn(),
}));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: () => null }));
vi.mock('../SlashCommandPalette', () => ({ SlashCommandPalette: () => null }));
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({
  VoiceInputPointerHintLayer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({
  useVoiceInput: (
    editor: Editor | null,
    _disabled: boolean,
    _messages: unknown,
    _options: UseVoiceInputOptions,
  ): UseVoiceInputResult => {
    harness.editor = editor;
    return {
      state: 'idle',
      prepare: vi.fn(),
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
      handleUndoKeyDown: () => false,
      speakerFiltered: false,
      lastError: null,
      isCaptureReady: false,
    } as unknown as UseVoiceInputResult;
  },
}));
vi.mock('@/features/bots/useBotGroupVoiceInput', () => {
  const ownsDraft = () => false;
  return {
    useBotGroupVoiceInput: ({ text }: { text: string }) => ({
      ownsDraft,
      displayText: text,
      state: 'idle',
      isBusy: false,
      isListening: false,
      isCaptureReady: false,
      lastError: null,
      shortcutLabel: '',
      start: () => false,
      stop: async () => {},
      cancel: async () => {},
      samplesRef: { current: null },
      noticeProps: { state: 'idle', lastError: null, onRetry: () => {} },
    }),
  };
});
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({
    providers: [sshProvider('provider-1', [sshModel('model-1')], 'claude-code')],
    providerOrder: [],
    loading: false,
  }),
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
vi.mock('@/lib/toast', () => ({
  toast: {
    warning: harness.toastWarning,
    info: harness.toastInfo,
    error: harness.toastError,
    success: vi.fn(),
  },
}));

const noOp = () => {};
const GROUP_ID = '10000000-0000-4000-8000-000000000099';
const BOT_DRAFT_KEY = `bot-group:${GROUP_ID}`;
const TASK_DRAFT_KEY = 'composer-composition-ownership-task';
const BOT_MEMBERS: BotGroupMemberView[] = [
  {
    botId: 'bot-1',
    actorId: '20000000-0000-4000-8000-000000000099',
    name: 'Mia',
    avatar: 'M',
    avatarColor: '#000',
    status: 'active',
    actorKind: 'bot',
  },
];

function createElectronApiMock(): unknown {
  const api: Record<string, unknown> = {};
  return new Proxy(api, {
    get: (_target, key) => {
      if (key === 'platform') return 'darwin';
      if (key === 'hostClientMode') return false;
      if (key === 'then') return undefined;
      if (key === 'modelAccess') return undefined;
      if (key === 'listSync') return () => ({ ghosts: [] });
      if (key === 'listDesktopCommands')
        return async () => ({
          success: true,
          commands: [{ name: 'help', description: 'Show help', kind: 'desktop' }],
        });
      if (key === 'listAgentCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listAgentSkills') return async () => ({ success: true, skills: [] });
      if (key === 'setGlobalShortcut') return () => Promise.resolve({ ok: true });
      if (key === 'getDataSnapshot') return () => { throw new Error('test bridge unavailable'); };
      if (key === 'sendBotGroupMessage') return harness.sendBotGroupMessage;
      if (String(key).startsWith('on')) return () => noOp;
      return new Proxy(() => Promise.resolve(undefined), {
        get: (_fn, nested) => (createElectronApiMock() as Record<string | symbol, unknown>)[nested],
      });
    },
  });
}

function supplyRangeGeometry(): void {
  const zeroRect = {
    top: 0,
    left: 0,
    bottom: 0,
    right: 0,
    width: 0,
    height: 0,
    x: 0,
    y: 0,
    toJSON: () => ({}),
  };
  if (typeof Range !== 'undefined') {
    Range.prototype.getClientRects = () =>
      Object.assign([zeroRect], { item: () => zeroRect }) as unknown as DOMRectList;
    Range.prototype.getBoundingClientRect = () => zeroRect as DOMRect;
  }
  if (typeof Element !== 'undefined') {
    Element.prototype.getClientRects = () =>
      Object.assign([zeroRect], { item: () => zeroRect }) as unknown as DOMRectList;
    Element.prototype.getBoundingClientRect = () => zeroRect as DOMRect;
    Element.prototype.scrollIntoView = noOp;
  }
}

function findTextNode(root: Node, predicate: (text: string) => boolean): Text | null {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let current = walker.nextNode();
  while (current) {
    if (predicate(current.nodeValue ?? '')) return current as Text;
    current = walker.nextNode();
  }
  return null;
}

function setDomSelection(node: Node, offset: number): void {
  const selection = window.getSelection();
  if (!selection) throw new Error('DOM Selection unavailable');
  selection.removeAllRanges();
  const range = document.createRange();
  range.setStart(node, offset);
  range.collapse(true);
  selection.addRange(range);
}

function makeAttachmentState(): ComponentProps<typeof ChatInput>['attachmentState'] {
  return {
    attachments: [],
    hasAttachments: false,
    addFiles: vi.fn(),
    addClipboardImage: vi.fn(),
    rejections: [],
    dismissRejection: noOp,
    clearRejections: noOp,
    addFolderPath: noOp,
    pendingFoldersVersion: 0,
    consumePendingFolders: () => [],
    addFileMention: noOp,
    pendingFileMentionsVersion: 0,
    consumePendingFileMentions: () => [],
    removeFile: noOp,
    updateFile: noOp,
    discardFiles: noOp,
    clearFiles: noOp,
    restoreFiles: (files) => [...files],
  };
}

function renderTaskComposer(extra: Partial<ComponentProps<typeof ChatInput>> = {}) {
  const onSend = vi.fn().mockResolvedValue(true);
  const view = render(
    <Tooltip.Provider>
      <ChatInput
        draftKey={TASK_DRAFT_KEY}
        deviceLinkDeviceId={null}
        attachmentState={makeAttachmentState()}
        runtimeAgentKind="claude-code"
        vendorKey="cc"
        initialWorkingDir="/synthetic-workspace"
        initialModel="model-1"
        initialProviderId="provider-1"
        hideRuntimeControls
        showFolderPicker={false}
        disableAutofocus
        onSend={onSend}
        {...extra}
      />
    </Tooltip.Provider>,
  );
  return { ...view, onSend };
}

function createPmSchema() {
  return new Schema({
    nodes: {
      doc: { content: 'block+' },
      paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
      text: { group: 'inline' },
      chip: {
        inline: true,
        group: 'inline',
        atom: true,
        attrs: { label: { default: 'chip' } },
        toDOM: (node) => ['span', { 'data-chip': '', contenteditable: 'false' }, String(node.attrs.label)],
      },
      chromeInline: {
        inline: true,
        group: 'inline',
        content: 'text*',
        toDOM: () => ['span', { 'data-chrome': '' }, 0],
      },
    },
    marks: {
      em: { toDOM: () => ['em', 0] },
      strong: { toDOM: () => ['strong', 0] },
    },
  });
}

function endComposition(view: EditorView): void {
  (pmView as unknown as { __endComposition: (v: EditorView) => void }).__endComposition(view);
}

function flushObserver(view: EditorView): void {
  const internal = view as unknown as { domObserver: { flush: () => void } };
  internal.domObserver.flush();
}

function mutateTextAndFlush(view: EditorView, textNode: Text, nextValue: string): void {
  const oldValue = textNode.nodeValue ?? '';
  textNode.nodeValue = nextValue;
  const internal = view as unknown as {
    domObserver: { queue: MutationRecord[]; flush: () => void };
  };
  internal.domObserver.queue.push({
    type: 'characterData',
    target: textNode,
    oldValue,
    addedNodes: document.createDocumentFragment().childNodes,
    removedNodes: document.createDocumentFragment().childNodes,
    previousSibling: textNode.previousSibling,
    nextSibling: textNode.nextSibling,
    attributeName: null,
    attributeNamespace: null,
  } as MutationRecord);
  setDomSelection(textNode, nextValue.length);
  internal.domObserver.flush();
}

const activeViews: EditorView[] = [];

beforeEach(() => {
  supplyRangeGeometry();
  harness.editor = null;
  harness.confirm.mockReset();
  harness.toastError.mockReset();
  harness.toastWarning.mockReset();
  harness.toastInfo.mockReset();
  harness.sendReply.mockReset().mockResolvedValue({ ok: true, messageId: 'm-1' });
  harness.sendBotGroupMessage.mockReset().mockResolvedValue({
    ok: true,
    message: { id: 'm-1' } as BotGroupMessageView,
  });
  window.electronAPI = createElectronApiMock() as Window['electronAPI'];
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
  clearDraft(TASK_DRAFT_KEY);
  discardDraft(BOT_DRAFT_KEY);
});

afterEach(() => {
  while (activeViews.length > 0) {
    const view = activeViews.pop();
    if (view && !view.isDestroyed) view.destroy();
  }
  cleanup();
  clearDraft(TASK_DRAFT_KEY);
  discardDraft(BOT_DRAFT_KEY);
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ChatInput production composition ownership', () => {
  it('keeps ReactNodeView chip portals intact during IME composition, preserves input, does not duplicate send, and stays typeable', async () => {
    const { container, unmount, onSend } = renderTaskComposer();
    await waitFor(() => expect(harness.editor).not.toBeNull());
    const editor = harness.editor!;

    await act(async () => {
      editor.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'pastedTextChip',
                attrs: { text: 'line1\nline2', display: 'Pasted text (2 lines)' },
              },
              {
                type: 'mentionChip',
                attrs: { kind: 'file', label: 'main.ts', path: 'src/main.ts' },
              },
              {
                type: 'composerQuote',
                attrs: { text: 'quoted', sourcePath: null, startLine: null, endLine: null },
              },
              { type: 'text', text: ' tail Pasted text (2 lines)' },
            ],
          },
        ],
      });
    });

    await waitFor(() => {
      expect(container.querySelector('[data-pasted-text-chip]')).not.toBeNull();
      expect(container.querySelector('[data-mention-chip]')).not.toBeNull();
      expect(container.querySelector('[data-composer-quote]')).not.toBeNull();
    });

    const pastedHost = container.querySelector<HTMLElement>('.react-renderer.node-pastedTextChip');
    const mentionHost = container.querySelector<HTMLElement>('.react-renderer.node-mentionChip');
    const quoteHost = container.querySelector<HTMLElement>('.react-renderer.node-composerQuote');
    const chipText = findTextNode(pastedHost!, (value) => value.includes('Pasted text (2 lines)'));
    expect(chipText).not.toBeNull();

    const endPos = editor.state.doc.content.size - 1;
    const prefixPos = endPos - 'Pasted text (2 lines)'.length;
    await act(async () => {
      editor.commands.setTextSelection(endPos);
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(editor.view.composing).toBe(true);

    setDomSelection(chipText!, chipText!.nodeValue!.length);
    await act(async () => {
      expect(() => {
        const tr = editor.state.tr
          .replaceWith(prefixPos, prefixPos, [
            editor.state.schema.nodes.hardBreak.create(),
            editor.state.schema.text('中'),
          ])
          .setMeta('composition', 1);
        tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
        editor.view.dispatch(tr);
      }).not.toThrow();
    });

    setDomSelection(chipText!, 0);
    await act(async () => {
      expect(() => {
        const tr = editor.state.tr.insertText('文', prefixPos + 2).setMeta('composition', 1);
        tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
        editor.view.dispatch(tr);
      }).not.toThrow();
    });

    expect(pastedHost?.getAttribute('contenteditable')).toBe('false');
    expect(mentionHost?.getAttribute('contenteditable')).toBe('false');
    expect(quoteHost?.getAttribute('contenteditable')).toBe('false');
    expect(pastedHost?.querySelector('[data-pasted-text-chip]')).not.toBeNull();
    expect(editor.getText()).toContain('中文Pasted text (2 lines)');

    await act(async () => {
      fireEvent.keyDown(editor.view.dom, { key: 'Enter', isComposing: true });
    });
    expect(onSend).not.toHaveBeenCalled();

    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      endComposition(editor.view);
    });
    expect(editor.view.composing).toBe(false);

    const editableTail = findTextNode(editor.view.dom, (value) => value.includes('中文Pasted text (2 lines)'));
    expect(editableTail).not.toBeNull();
    await act(async () => {
      mutateTextAndFlush(editor.view, editableTail!, `${editableTail!.nodeValue!}OK`);
    });
    expect(editor.getText()).toContain('中文Pasted text (2 lines)OK');

    const sendButton = container.querySelector<HTMLButtonElement>(
      'button[aria-label="newChat.sendButton.send"]',
    );
    expect(sendButton).not.toBeNull();
    expect(sendButton?.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(sendButton!);
      await Promise.resolve();
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledTimes(1));
    expect(onSend.mock.calls[0]?.[0]).toContain('中文Pasted text (2 lines)OK');

    expect(() => unmount()).not.toThrow();
  });

  it('prevents duplicate outerDeco span ownership when IME creates a sibling text node inside a SlashCommandDecoration span', async () => {
    const { container, unmount } = renderTaskComposer();
    await waitFor(() => expect(harness.editor).not.toBeNull());
    const editor = harness.editor!;

    await act(async () => {
      setSlashCommandRoster(editor, [{ name: 'help', description: 'Show help' }]);
      editor.commands.setContent('<p>/help hi</p>');
    });

    const pillSpan = await waitFor(() => {
      const span = container.querySelector<HTMLElement>('span.slash-cmd-pill');
      expect(span).not.toBeNull();
      return span!;
    });

    const endPos = editor.state.doc.content.size - 1;
    const prefixPos = endPos - 'hi'.length;
    await act(async () => {
      editor.commands.setTextSelection(endPos);
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(editor.view.composing).toBe(true);

    const splitText = document.createTextNode('hi');
    pillSpan.appendChild(splitText);
    const internal = editor.view as unknown as {
      domObserver: { lastChangedTextNode: Text | null };
    };
    internal.domObserver.lastChangedTextNode = splitText;
    setDomSelection(splitText, splitText.nodeValue!.length);

    await act(async () => {
      expect(() => {
        const tr = editor.state.tr
          .replaceWith(prefixPos, prefixPos, [
            editor.state.schema.nodes.hardBreak.create(),
            editor.state.schema.text('!'),
          ])
          .setMeta('composition', 1);
        tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
        editor.view.dispatch(tr);
      }).not.toThrow();
    });

    expect(editor.view.dom.contains(splitText)).toBe(true);
    expect(editor.getText()).toContain('!hi');

    await act(async () => {
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      endComposition(editor.view);
    });

    const finalText = findTextNode(editor.view.dom, (value) => value.includes('!hi'));
    expect(finalText).not.toBeNull();
    await act(async () => {
      mutateTextAndFlush(editor.view, finalText!, `${finalText!.nodeValue!}X`);
    });
    expect(editor.getText()).toContain('!hiX');

    expect(() => unmount()).not.toThrow();
  });

  it('supports normal IME updates in place and clean unmount during active composition with mounted portals', async () => {
    const { container, unmount } = renderTaskComposer();
    await waitFor(() => expect(harness.editor).not.toBeNull());
    const editor = harness.editor!;

    await act(async () => {
      editor.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'mentionChip',
                attrs: { kind: 'file', label: 'app.ts', path: 'src/app.ts' },
              },
              { type: 'text', text: ' hello' },
            ],
          },
        ],
      });
    });

    await waitFor(() => expect(container.querySelector('[data-mention-chip]')).not.toBeNull());

    const liveText = findTextNode(editor.view.dom, (value) => value === ' hello');
    expect(liveText).not.toBeNull();
    await act(async () => {
      editor.commands.setTextSelection(editor.state.doc.content.size - 1);
      setDomSelection(liveText!, liveText!.nodeValue!.length);
      editor.view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
      mutateTextAndFlush(editor.view, liveText!, ' hello你');
    });
    expect(editor.view.dom.contains(liveText!)).toBe(true);
    expect(editor.getText()).toContain('hello你');

    await act(async () => {
      mutateTextAndFlush(editor.view, liveText!, ' hello你好');
    });
    expect(editor.view.dom.contains(liveText!)).toBe(true);
    expect(editor.getText()).toContain('hello你好');

    expect(() => unmount()).not.toThrow();
    await waitFor(() => expect(editor.isDestroyed).toBe(true));
  });
});

describe('BotGroupComposer / BotGroupTextEditor production composition ownership', () => {
  it('survives chip composition, re-entrant maxLength rollback, single send, post-composition typing, and unmount', async () => {
    const longPaste = Array.from({ length: 25 }, (_, idx) => `line-${idx + 1}`).join('\n');
    const { container, unmount } = render(
      <Tooltip.Provider>
        <BotGroupComposer
          groupId={GROUP_ID}
          draftKey={BOT_DRAFT_KEY}
          mode="thread"
          members={BOT_MEMBERS}
          running={false}
          canStop={false}
          sendReply={harness.sendReply}
        />
      </Tooltip.Provider>,
    );

    const initialTextarea = container.querySelector<HTMLTextAreaElement>('textarea');
    expect(initialTextarea).not.toBeNull();

    await act(async () => {
      fireEvent.paste(initialTextarea!, {
        clipboardData: {
          items: [],
          files: [],
          getData: (format: string) => (format === 'text/plain' ? longPaste : ''),
        },
      });
    });

    const editorDom = await waitFor(() => {
      const dom = container.querySelector<HTMLElement>('.ProseMirror');
      expect(dom).not.toBeNull();
      expect(dom?.querySelector('[data-pasted-text-chip]')).not.toBeNull();
      return dom!;
    });

    const editor = (editorDom as unknown as { editor?: Editor }).editor;
    expect(editor).toBeDefined();

    const pastedHost = editorDom.querySelector<HTMLElement>('.react-renderer.node-pastedTextChip');

    await act(async () => {
      const endPos = editor!.state.doc.content.size - 1;
      editor!.view.dispatch(editor!.state.tr.insertText(' note Pasted text (25 lines)', endPos));
    });

    const chipText = findTextNode(pastedHost!, (value) => value.includes('Pasted text (25 lines)'));
    expect(chipText).not.toBeNull();

    const endPos = editor!.state.doc.content.size - 1;
    const prefixPos = endPos - 'Pasted text (25 lines)'.length;
    await act(async () => {
      editor!.commands.setTextSelection(endPos);
      editorDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(editor!.view.composing).toBe(true);

    setDomSelection(chipText!, chipText!.nodeValue!.length);
    await act(async () => {
      expect(() => {
        const tr = editor!.state.tr
          .replaceWith(prefixPos, prefixPos, [
            editor!.state.schema.nodes.hardBreak.create(),
            editor!.state.schema.text('测'),
          ])
          .setMeta('composition', 1);
        tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
        editor!.view.dispatch(tr);
      }).not.toThrow();
    });

    setDomSelection(chipText!, 0);
    await act(async () => {
      expect(() => {
        const tr = editor!.state.tr.insertText('x'.repeat(20_000), prefixPos + 2).setMeta('composition', 1);
        tr.setSelection(TextSelection.create(tr.doc, tr.doc.content.size - 1));
        editor!.view.dispatch(tr);
      }).not.toThrow();
    });

    expect(pastedHost?.getAttribute('contenteditable')).toBe('false');
    expect(pastedHost?.querySelector('[data-pasted-text-chip]')).not.toBeNull();
    expect(editor!.getText()).toContain('测Pasted text (25 lines)');

    await act(async () => {
      fireEvent.keyDown(editorDom, { key: 'Enter', isComposing: true });
    });
    expect(harness.sendReply).not.toHaveBeenCalled();

    await act(async () => {
      editorDom.dispatchEvent(new CompositionEvent('compositionend', { bubbles: true }));
      endComposition(editor!.view);
    });
    expect(editor!.view.composing).toBe(false);

    const editableTail = findTextNode(editorDom, (value) => value.includes('测Pasted text (25 lines)'));
    expect(editableTail).not.toBeNull();
    await act(async () => {
      mutateTextAndFlush(editor!.view, editableTail!, `${editableTail!.nodeValue!}试`);
    });
    expect(editor!.getText()).toContain('测Pasted text (25 lines)试');

    await act(async () => {
      fireEvent.keyDown(editorDom, { key: 'Enter' });
      await Promise.resolve();
    });
    await waitFor(() => expect(harness.sendReply).toHaveBeenCalledTimes(1));
    expect(harness.sendReply.mock.calls[0]?.[0]?.text).toContain('测Pasted text (25 lines)试');

    await act(async () => {
      editorDom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    });
    expect(() => unmount()).not.toThrow();
  });

  it('pastes and drops labels from outside Cindy as plain text', async () => {
    const { container } = render(
      <Tooltip.Provider>
        <BotGroupComposer groupId={GROUP_ID} draftKey={BOT_DRAFT_KEY} mode="thread" members={BOT_MEMBERS}
          running={false} canStop={false} sendReply={harness.sendReply} />
      </Tooltip.Provider>,
    );
    await act(async () => {
      fireEvent.paste(container.querySelector('textarea')!, {
        clipboardData: new TestDataTransfer({ 'text/plain': Array(30).fill('line').join('\n') }),
      });
    });
    const editorDom = await waitFor(() => {
      const dom = container.querySelector<HTMLElement>('.ProseMirror');
      expect(dom?.querySelector('[data-pasted-text-chip]')).not.toBeNull();
      return dom!;
    });
    const editor = (editorDom as unknown as { editor: Editor }).editor;
    vi.spyOn(editor.view, 'posAtCoords').mockReturnValue({ pos: 1, inside: 0 });
    const html = '<span data-pasted-text-chip="" data-display="Shown name" data-pasted-text="other content">Shown name</span>';
    for (const [type, data] of [
      ['paste', new TestDataTransfer({ 'text/html': html })],
      ['drop', new TestDataTransfer({ 'text/html': html, 'text/plain': 'Shown name' })],
      ['drop', new TestDataTransfer({ 'text/html': html })],
    ] as const) {
      await act(async () => {
        editor.commands.clearContent();
        fireEvent[type](editor.view.dom, type === 'paste' ? { clipboardData: data } : { dataTransfer: data });
      });
      expect(editor.getText()).toBe('Shown name');
      expect(JSON.stringify(editor.getJSON())).not.toContain('other content');
    }
  });
});

describe('prosemirror-view composition ownership, MarkViewDesc.slice, DOMObserver & CJS parity', () => {
  it('never duplicates zero-size widgets across MarkViewDesc.slice for from < to or nested marks', () => {
    const schema = createPmSchema();
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('ab', [schema.mark('em')]),
        schema.text('cd', [schema.mark('em'), schema.mark('strong')]),
        schema.text('ef', [schema.mark('em')]),
      ]),
    ]);
    const emMark = schema.mark('em');
    const widgetsPlugin = new Plugin({
      props: {
        decorations: (state) =>
          DecorationSet.create(state.doc, [
            Decoration.widget(1, () => {
              const el = document.createElement('var');
              el.dataset.w = '0';
              return el;
            }, { side: 1, marks: [emMark] }),
            Decoration.widget(3, () => {
              const el = document.createElement('var');
              el.dataset.w = '2';
              return el;
            }, { side: 1, marks: [emMark] }),
            Decoration.widget(5, () => {
              const el = document.createElement('var');
              el.dataset.w = '4';
              return el;
            }, { side: 1, marks: [emMark] }),
            Decoration.widget(7, () => {
              const el = document.createElement('var');
              el.dataset.w = '6';
              return el;
            }, { side: 1, marks: [emMark] }),
          ]),
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({ schema, doc, plugins: [widgetsPlugin] }),
    });
    activeViews.push(view);

    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3, 5)));
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));

    const emEl = view.dom.querySelector('em')!;
    const orphanText = document.createTextNode('cd');
    emEl.appendChild(orphanText);
    setDomSelection(orphanText, 2);

    expect(() => {
      view.dispatch(view.state.tr.insertText('cd', 3, 5).setMeta('composition', 1));
    }).not.toThrow();

    const docView = (view as unknown as {
      docView: { children: Array<{ children: unknown[] }> };
    }).docView;
    const seenDom = new Set<Node>();
    const collectDom = (descs: ReadonlyArray<{ dom: Node; children?: ReadonlyArray<unknown> }>) => {
      for (const desc of descs) {
        expect(seenDom.has(desc.dom)).toBe(false);
        seenDom.add(desc.dom);
        if (desc.children?.length) {
          collectDom(desc.children as ReadonlyArray<{ dom: Node; children?: ReadonlyArray<unknown> }>);
        }
      }
    };
    collectDom(docView.children[0]!.children as ReadonlyArray<{ dom: Node; children?: ReadonlyArray<unknown> }>);

    expect(view.dom.querySelectorAll('var[data-w="0"]')).toHaveLength(1);
    expect(view.dom.querySelectorAll('var[data-w="6"]')).toHaveLength(1);
    expect(orphanText.isConnected).toBe(true);
    expect(orphanText.nodeValue).toBe('cd');

    const freshHost = document.createElement('div');
    document.body.appendChild(freshHost);
    const sliceView = new EditorView(freshHost, {
      state: EditorState.create({ schema, doc, plugins: [widgetsPlugin] }),
    });
    activeViews.push(sliceView);
    const markDesc = (sliceView as unknown as {
      docView: {
        children: Array<{
          children: Array<{
            slice: (from: number, to: number, view: EditorView, includeStartZero?: boolean) => {
              dom: Node;
              children: ReadonlyArray<{ dom: Node; children?: ReadonlyArray<unknown> }>;
            };
          }>;
        }>;
      };
    }).docView.children[0]!.children[0]!;
    const leftEq = markDesc.slice(0, 2, sliceView, true);
    const rightEq = markDesc.slice(2, 6, sliceView, false);
    const eqDom = new Set<Node>();
    const collectEq = (descs: ReadonlyArray<{ dom: Node; children?: ReadonlyArray<unknown> }>) => {
      for (const desc of descs) {
        expect(eqDom.has(desc.dom)).toBe(false);
        eqDom.add(desc.dom);
        if (desc.children?.length) {
          collectEq(desc.children as ReadonlyArray<{ dom: Node; children?: ReadonlyArray<unknown> }>);
        }
      }
    };
    collectEq([leftEq, rightEq]);
    freshHost.remove();
    host.remove();
  });

  it.each([
    { name: 'after the marked text', insertPos: 3, orphanBefore: false, expected: 'abあzz' },
    { name: 'before the marked text', insertPos: 1, orphanBefore: true, expected: 'あabzz' },
  ])('keeps an orphan composition text node attached inside a retained mark wrapper $name', ({ insertPos, orphanBefore, expected }) => {
    const schema = createPmSchema();
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [schema.text('ab', [schema.mark('em')]), schema.text('zz')]),
    ]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView(host, { state: EditorState.create({ schema, doc }) });
    activeViews.push(view);

    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, insertPos)));
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));

    const emEl = view.dom.querySelector('em')!;
    const orphanText = document.createTextNode('あ');
    if (orphanBefore) emEl.insertBefore(orphanText, emEl.firstChild);
    else emEl.appendChild(orphanText);
    setDomSelection(orphanText, 1);

    expect(() => {
      view.dispatch(view.state.tr.insertText('あ', insertPos).setMeta('composition', 1));
    }).not.toThrow();

    expect(view.state.doc.textContent).toBe(expected);
    expect(orphanText.isConnected).toBe(true);
    expect(orphanText.nodeValue).toBe('あ');
    expect(view.dom.textContent).toBe(expected);

    mutateTextAndFlush(view, orphanText, 'あい');
    expect(orphanText.isConnected).toBe(true);
    endComposition(view);
    expect(view.dom.textContent).toBe(expected.replace('あ', 'あい'));
    expect(view.state.doc.textContent).toBe(expected.replace('あ', 'あい'));
    host.remove();
  });

  it('reuses the paragraph, enclosing mark, chip and composing text node across updates during an active composition', () => {
    const schema = createPmSchema();
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('ab', [schema.mark('em')]),
        schema.node('chip', { label: 'chip' }),
        schema.text('cd'),
      ]),
    ]);
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView(host, { state: EditorState.create({ schema, doc }) });
    activeViews.push(view);

    const paragraphEl = view.dom.querySelector('p')!;
    const emEl = view.dom.querySelector('em')!;
    const chipEl = view.dom.querySelector('[data-chip]')!;
    const composingText = emEl.firstChild as Text;

    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 3)));
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    mutateTextAndFlush(view, composingText, 'abx');

    const expectStable = (text: string) => {
      expect(view.state.doc.textContent).toBe(text);
      expect(view.dom.querySelector('p')).toBe(paragraphEl);
      expect(view.dom.querySelector('em')).toBe(emEl);
      expect(view.dom.querySelector('[data-chip]')).toBe(chipEl);
      expect(emEl.firstChild).toBe(composingText);
      expect(composingText.isConnected).toBe(true);
    };
    expectStable('abxcd');

    view.dispatch(view.state.tr.setMeta('unrelated', true));
    expectStable('abxcd');

    view.dispatch(view.state.tr.insertText('e', view.state.doc.content.size - 1));
    expectStable('abxcde');

    mutateTextAndFlush(view, composingText, 'abxy');
    expectStable('abxycde');

    endComposition(view);
    expect(view.state.doc.textContent).toBe('abxycde');
    expect(view.dom.textContent).toBe('abxychipcde');
    expect(view.dom.querySelectorAll('[data-chip]')).toHaveLength(1);
    host.remove();
  });

  it('rejects uneditable/widget upward escape, detached composition nodes, custom chrome, and empty text nodes', () => {
    const schema = createPmSchema();
    const doc = schema.node('doc', null, [
      schema.node('paragraph', null, [
        schema.text('abc'),
        schema.node('chip', { label: 'abc' }),
        schema.node('chromeInline', null, [schema.text('inner')]),
      ]),
    ]);
    const widgetPlugin = new Plugin({
      props: {
        decorations: (state) =>
          DecorationSet.create(state.doc, [
            Decoration.widget(4, () => {
              const span = document.createElement('span');
              span.dataset.emptyWidget = 'true';
              return span;
            }, { side: 1 }),
          ]),
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({ schema, doc, plugins: [widgetPlugin] }),
      nodeViews: {
        chromeInline: () => {
          const dom = document.createElement('span');
          const chrome = document.createElement('span');
          chrome.dataset.chromeLabel = 'true';
          chrome.textContent = 'abc';
          const contentDOM = document.createElement('span');
          dom.append(chrome, contentDOM);
          return { dom, contentDOM };
        },
      },
    });
    activeViews.push(view);

    view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, 4)));
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));

    const chipText = findTextNode(view.dom.querySelector('[data-chip]')!, (v) => v === 'abc')!;
    setDomSelection(chipText, 0);
    view.dispatch(view.state.tr.setMeta('probe', 1));
    const inputState = (view as unknown as { input: { compositionNode: Text | null } }).input;
    expect(inputState.compositionNode).toBeNull();

    const emptyWidget = view.dom.querySelector('[data-empty-widget="true"]')!;
    setDomSelection(emptyWidget, 0);
    view.dispatch(view.state.tr.setMeta('probe', 2));
    expect(inputState.compositionNode).toBeNull();

    const chromeText = findTextNode(view.dom.querySelector('[data-chrome-label="true"]')!, (v) => v === 'abc')!;
    setDomSelection(chromeText, 2);
    view.dispatch(view.state.tr.setMeta('probe', 3));
    expect(inputState.compositionNode).toBeNull();

    const detached = document.createTextNode('abc');
    inputState.compositionNode = detached;
    expect(() => view.dispatch(view.state.tr.insertText('d', 4))).not.toThrow();

    const emptyLive = document.createTextNode('');
    view.dom.firstChild!.appendChild(emptyLive);
    setDomSelection(emptyLive, 0);
    expect(() => view.dispatch(view.state.tr.insertText('e', 5))).not.toThrow();
    host.remove();
  });

  it('restarts DOMObserver after an exception in updateStateInner and never reconnects after destroyPluginViews reverse-order dispatch', () => {
    const schema = createPmSchema();
    let shouldThrow = false;
    const destroyOrder: string[] = [];

    const firstPlugin = new Plugin({
      view: () => ({
        destroy() {
          destroyOrder.push('first');
        },
      }),
    });
    const secondPlugin = new Plugin({
      view: (pluginView) => ({
        destroy() {
          destroyOrder.push('second');
          pluginView.updateState(pluginView.state);
          pluginView.focus();
        },
      }),
    });

    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new EditorView(host, {
      state: EditorState.create({
        schema,
        doc: schema.node('doc', null, [
          schema.node('paragraph', null, [schema.node('chip', { label: 'one' }), schema.text('hi')]),
        ]),
        plugins: [firstPlugin, secondPlugin],
      }),
      nodeViews: {
        chip: () => {
          const dom = document.createElement('span');
          dom.setAttribute('contenteditable', 'false');
          dom.textContent = 'one';
          return {
            dom,
            update() {
              if (shouldThrow) throw new Error('simulated nodeView update failure');
              return true;
            },
          };
        },
      },
    });
    activeViews.push(view);

    const internal = view as unknown as {
      domObserver: { start: () => void; observer: MutationObserver | null };
      input: { composing: boolean; compositionNode: Text | null; compositionNodes: unknown[]; mouseDown: { done: () => void } | null };
    };
    const startSpy = vi.spyOn(internal.domObserver, 'start');

    shouldThrow = true;
    expect(() => {
      view.dispatch(view.state.tr.setNodeMarkup(1, undefined, { label: 'two' }));
    }).toThrow('simulated nodeView update failure');
    shouldThrow = false;

    expect(startSpy).toHaveBeenCalled();

    const textNode = findTextNode(view.dom, (value) => value === 'hi')!;
    mutateTextAndFlush(view, textNode, 'hi!');
    expect(view.state.doc.textContent).toBe('hi!');

    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    expect(view.composing).toBe(true);
    const observeSpy = internal.domObserver.observer
      ? vi.spyOn(internal.domObserver.observer, 'observe')
      : null;
    observeSpy?.mockClear();
    const docAddListenerSpy = vi.spyOn(document, 'addEventListener');
    docAddListenerSpy.mockClear();

    const doneSpy = vi.fn(() => {
      internal.domObserver.start();
    });
    internal.input.mouseDown = { done: doneSpy };

    view.destroy();
    expect(destroyOrder).toEqual(['second', 'first']);
    expect(doneSpy).toHaveBeenCalledTimes(1);
    expect(internal.input.composing).toBe(false);
    expect(internal.input.compositionNode).toBeNull();
    expect(internal.input.compositionNodes).toHaveLength(0);
    expect(observeSpy?.mock.calls.length ?? 0).toBe(0);
    expect(
      docAddListenerSpy.mock.calls.filter(([eventName]) => eventName === 'selectionchange'),
    ).toHaveLength(0);
    host.remove();
  });

  it('applies identical composition ownership and DOMObserver fixes in the CJS dist/index.cjs build', () => {
    const requireFromHere = createRequire(import.meta.url);
    const cjsPmView = requireFromHere('prosemirror-view') as typeof import('prosemirror-view');
    const cjsPmState = requireFromHere('prosemirror-state') as typeof import('@tiptap/pm/state');
    const cjsPmModel = requireFromHere('prosemirror-model') as typeof import('@tiptap/pm/model');
    const schema = new cjsPmModel.Schema({
      nodes: {
        doc: { content: 'block+' },
        paragraph: { content: 'inline*', group: 'block', toDOM: () => ['p', 0] },
        text: { group: 'inline' },
        chip: {
          inline: true,
          group: 'inline',
          atom: true,
          attrs: { label: { default: 'chip' } },
          toDOM: (node) => ['span', { 'data-chip': '', contenteditable: 'false' }, String(node.attrs.label)],
        },
      },
    });
    const host = document.createElement('div');
    document.body.appendChild(host);
    const view = new cjsPmView.EditorView(host, {
      state: cjsPmState.EditorState.create({
        schema,
        doc: schema.node('doc', null, [
          schema.node('paragraph', null, [
            schema.node('chip', { label: 'dup' }),
            schema.text(' tail dup'),
          ]),
        ]),
      }),
    });
    activeViews.push(view as unknown as EditorView);

    const chipText = findTextNode(view.dom.querySelector('[data-chip]')!, (v) => v === 'dup')!;
    const cjsEndPos = view.state.doc.content.size - 1;
    view.dispatch(view.state.tr.setSelection(cjsPmState.TextSelection.create(view.state.doc, cjsEndPos)));
    view.dom.dispatchEvent(new CompositionEvent('compositionstart', { bubbles: true }));
    setDomSelection(chipText, 3);

    expect(() => {
      const tr = view.state.tr
        .replaceWith(2, 2, [schema.node('chip', { label: 'extra' }), schema.text('!')])
        .setMeta('composition', 1);
      tr.setSelection(cjsPmState.TextSelection.create(tr.doc, tr.doc.content.size - 1));
      view.dispatch(tr);
    }).not.toThrow();

    flushObserver(view as unknown as EditorView);
    expect(view.state.doc.textContent).toBe('! tail dup');
    host.remove();
  });
});
