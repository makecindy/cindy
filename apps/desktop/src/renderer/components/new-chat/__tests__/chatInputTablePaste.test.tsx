// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { Editor } from '@tiptap/react';
import katex from 'katex';
import remarkGfm from 'remark-gfm';
import remarkParse from 'remark-parse';
import type { ComponentProps, ReactNode } from 'react';
import { unified } from 'unified';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import { clearDraft } from '@/lib/composerDraftStore';
import { signComposerHtml } from '@/lib/composerClipboardOrigin';
import { useAttachments, type UseAttachmentsReturn } from '@/hooks/useAttachments';
import { sshModel, sshProvider } from '@/features/cc-agent/__tests__/sshModelFixtures';
import type { UseVoiceInputResult } from '@/voice-input/useVoiceInput';

import { ChatInput } from '../ChatInput';
import type { ExtraDirsButton } from '../ExtraDirsButton';
import type { ModelSelector } from '../ModelSelector';
import type { PastedTextChipAttrs } from '../PastedTextChipNode';
import type { PermissionSelector } from '../PermissionSelector';
import type { SlashCommandPalette } from '../SlashCommandPalette';
import { serializeEditorContent } from '../composerContentSerialization';
import { LONG_PASTE_LINE_THRESHOLD } from '../longPasteText';
import { createTestComposerClipboard } from './composerClipboardTestBridge';

const h = vi.hoisted(() => ({
  t: (key: string, params?: Record<string, unknown>) =>
    params && 'lines' in params ? `${key}:${String(params.lines)}` : key,
  confirm: vi.fn(),
  editor: null as Editor | null,
  localProviders: [] as ProviderView[],
  composerClipboard: null as ReturnType<typeof createTestComposerClipboard> | null,
  addClipboardImage: vi.fn(),
  addFiles: vi.fn(),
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
  return { ...real, useConfirmDialog: () => ({ confirm: h.confirm }) };
});
vi.mock('@/components/sidebar/SortableList', () => ({
  SortableList: ({
    items,
    renderItem,
  }: {
    items: readonly unknown[];
    renderItem: (item: unknown, index: number) => ReactNode;
  }) => (
    <div>
      {items.map((item, index) => (
        <div key={index}>{renderItem(item, index)}</div>
      ))}
    </div>
  ),
}));
vi.mock('../ModelSelector', async (original) => {
  const real = await original<typeof import('../ModelSelector')>();
  return {
    ...real,
    ModelSelector: (props: ComponentProps<typeof ModelSelector>) => (
      <span data-testid="model-selector">{props.modelId}</span>
    ),
  };
});
vi.mock('@/hooks/useSshCodexProviders', () => ({
  useSshCodexProviders: () => ({ providers: [], status: 'ready', refresh: () => {} }),
}));
vi.mock('../ExtraDirsButton', () => ({
  ExtraDirsButton: ({ disabled }: ComponentProps<typeof ExtraDirsButton>) => (
    <button aria-label="extra-dirs" disabled={disabled} />
  ),
}));
vi.mock('../PermissionSelector', () => ({
  PermissionSelector: ({ disabled }: ComponentProps<typeof PermissionSelector>) => (
    <button data-testid="permission-selector" disabled={disabled} />
  ),
}));
vi.mock('../NewGoalDialog', () => ({ NewGoalDialog: () => null }));
vi.mock('../FolderPickerPopover', () => ({ FolderPickerPopover: () => null, addRecentFolder: vi.fn() }));
vi.mock('../AtMentionPanel', () => ({ AtMentionPanel: () => null }));
vi.mock('@/lib/atResourceService', async (original) => ({
  ...(await original<typeof import('@/lib/atResourceService')>()),
  scanAtResources: vi.fn().mockResolvedValue({ success: true, items: [], truncated: false }),
}));
vi.mock('../SlashCommandPalette', () => ({
  SlashCommandPalette: (props: ComponentProps<typeof SlashCommandPalette>) => (
    <div data-testid="test-slash-palette" data-query={props.query} />
  ),
}));
vi.mock('@/voice-input/VoiceInputPointerHintLayer', () => ({
  VoiceInputPointerHintLayer: ({ children }: { children: ReactNode }) => <>{children}</>,
}));
vi.mock('@/voice-input/VoiceInputStatusNotice', () => ({ VoiceInputStatusNotice: () => null }));
vi.mock('@/voice-input/useVoiceInput', () => ({
  useVoiceInput: (editor: Editor | null): UseVoiceInputResult => {
    h.editor = editor;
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
    } as unknown as UseVoiceInputResult;
  },
}));
vi.mock('@/hooks/useProviders', () => ({
  useProviders: () => ({ providers: h.localProviders, providerOrder: [], loading: false }),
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

const noOp = () => {};
const api = new Proxy(
  {},
  {
    get: (_obj, key) => {
      if (key === 'composerClipboard') return h.composerClipboard;
      if (key === 'peekPendingInstall') return async () => null;
      if (key === 'cleanupStagedChatAttachments') return async () => undefined;
      if (key === 'cleanupCachedImages') return async () => undefined;
      if (key === 'getFilePath') return (f: File & { path?: string }) => f.path ?? '';
      if (key === 'listAgentSkills') return async () => ({ success: true, skills: [] });
      if (key === 'listDesktopCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listAgentCommands') return async () => ({ success: true, commands: [] });
      if (key === 'listSync') return () => ({ ghosts: [] });
      if (key === 'getDataSnapshot') {
        return () => {
          throw new Error('test bridge unavailable');
        };
      }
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

function supplyRangeGeometry() {
  const createRange = document.createRange.bind(document);
  vi.spyOn(document, 'createRange').mockImplementation(() => {
    const range = createRange();
    const rect = new DOMRect();
    range.getClientRects = () =>
      Object.assign([rect], { item: (index: number) => (index === 0 ? rect : null) });
    range.getBoundingClientRect = () => rect;
    return range;
  });
}

interface FakeClipboardItemSpec {
  kind: 'file' | 'string';
  type: string;
  file?: File;
}

function makeLocalFile(name: string, filePath: string, type = 'image/png'): File {
  const file = new File(['file-bytes'], name, { type });
  Object.defineProperty(file, 'path', { value: filePath });
  return file;
}

async function dispatchPaste(
  editor: Editor,
  payload: {
    html?: string;
    text?: string;
    items?: FakeClipboardItemSpec[];
  },
): Promise<ClipboardEvent> {
  const itemList = (payload.items ?? []).map((spec) => ({
    kind: spec.kind,
    type: spec.type,
    getAsFile: () => spec.file ?? null,
    webkitGetAsEntry: () => null,
  }));
  const clipboardData = {
    getData: (mime: string) => {
      if (mime === 'text/html') return payload.html ?? '';
      if (mime === 'text/plain') return payload.text ?? '';
      return '';
    },
    items: itemList,
  };
  const event = new Event('paste', { bubbles: true, cancelable: true }) as ClipboardEvent;
  Object.defineProperty(event, 'clipboardData', { value: clipboardData });
  await act(async () => {
    editor.view.dom.dispatchEvent(event);
    await Promise.resolve();
  });
  return event;
}

function expectSinglePastedTextChipAttrs(editor: Editor): PastedTextChipAttrs {
  const paragraphContent = editor.getJSON().content?.[0]?.content ?? [];
  expect(paragraphContent).toHaveLength(1);
  const node = paragraphContent[0];
  if (!node || node.type !== 'pastedTextChip' || !('attrs' in node)) {
    throw new Error(`Expected pastedTextChip node, got ${JSON.stringify(node)}`);
  }
  const attrs = node.attrs as Partial<PastedTextChipAttrs> | undefined;
  if (typeof attrs?.text !== 'string' || typeof attrs?.display !== 'string') {
    throw new Error(`Expected pastedTextChip attrs, got ${JSON.stringify(node.attrs)}`);
  }
  return { text: attrs.text, display: attrs.display };
}

const SESSION_ID = 'task-table-paste-test';
const SAMPLE_TABLE_HTML =
  '<html><body><table><tbody><tr><td>Item</td><td>Qty</td></tr><tr><td>Apple</td><td>3</td></tr></tbody></table></body></html>';
const SAMPLE_TABLE_TSV = 'Item\tQty\nApple\t3';
const SAMPLE_TABLE_MD = '| Item | Qty |\n| --- | --- |\n| Apple | 3 |';

function TestComposer({ onSend }: { onSend: ComponentProps<typeof ChatInput>['onSend'] }) {
  const base = useAttachments(SESSION_ID);
  const attachmentState: UseAttachmentsReturn = {
    ...base,
    addClipboardImage: async (blob: Blob) => {
      h.addClipboardImage(blob);
    },
    addFiles: async (files, options) => {
      h.addFiles(Array.from(files), options);
    },
  };
  return (
    <ChatInput
      sessionId={SESSION_ID}
      deviceLinkDeviceId={null}
      runtimeAgentKind="codex"
      vendorKey="codex"
      initialWorkingDir="/synthetic-workspace"
      initialModel="gpt-6.2-sol"
      initialProviderId="openai"
      attachmentState={attachmentState}
      hideRuntimeControls
      showFolderPicker={false}
      disableAutofocus
      onSend={onSend}
    />
  );
}

beforeEach(() => {
  h.editor = null;
  h.localProviders = [sshProvider('openai', [sshModel('gpt-6.2-sol')], 'codex')];
  h.composerClipboard = createTestComposerClipboard();
  h.addClipboardImage.mockReset();
  h.addFiles.mockReset();
  window.electronAPI = api as unknown as typeof window.electronAPI;
  vi.stubGlobal(
    'ResizeObserver',
    class {
      observe() {}
      unobserve() {}
      disconnect() {}
    },
  );
  supplyRangeGeometry();
});

afterEach(() => {
  cleanup();
  clearDraft(SESSION_ID);
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('ChatInput table paste integration', () => {
  it('converts spreadsheet HTML + preview image to Markdown table, skips image attachment, and sends Markdown', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    const previewPng = new File(['png-bytes'], 'preview.png', { type: 'image/png' });
    await dispatchPaste(h.editor!, {
      html: SAMPLE_TABLE_HTML,
      text: SAMPLE_TABLE_TSV,
      items: [{ kind: 'file', type: 'image/png', file: previewPng }],
    });

    expect(h.addClipboardImage).not.toHaveBeenCalled();
    expect(serializeEditorContent(h.editor!).text).toBe(SAMPLE_TABLE_MD);

    const sendButton = screen.getByRole('button', { name: 'newChat.sendButton.send' });
    await act(async () => {
      fireEvent.click(sendButton);
    });
    await waitFor(() => expect(onSend).toHaveBeenCalledOnce());
    expect(onSend.mock.calls[0]?.[0]).toBe(SAMPLE_TABLE_MD);
  });

  it('preserves pure image paste, browser copy image, and copied file with real path', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    const screenshot = new File(['png-bytes'], 'shot.png', { type: 'image/png' });
    await dispatchPaste(h.editor!, {
      items: [{ kind: 'file', type: 'image/png', file: screenshot }],
    });
    expect(h.addClipboardImage).toHaveBeenCalledTimes(1);

    const browserImage = new File(['png-bytes'], 'copied.png', { type: 'image/png' });
    await dispatchPaste(h.editor!, {
      html: '<meta charset="utf-8"><img src="https://example.com/a.png">',
      items: [{ kind: 'file', type: 'image/png', file: browserImage }],
    });
    expect(h.addClipboardImage).toHaveBeenCalledTimes(2);

    const diskFile = makeLocalFile('sheet.png', '/synthetic-workspace/sheet.png', 'image/png');
    await dispatchPaste(h.editor!, {
      html: SAMPLE_TABLE_HTML,
      text: SAMPLE_TABLE_TSV,
      items: [{ kind: 'file', type: 'image/png', file: diskFile }],
    });
    expect(h.addFiles).toHaveBeenCalledOnce();
    expect(serializeEditorContent(h.editor!).text).toBe('');
  });

  it('folds a long converted table into a pastedTextChip containing the Markdown table', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    const bodyRows = Array.from(
      { length: LONG_PASTE_LINE_THRESHOLD },
      (_, index) => `<tr><td>Row ${index + 1}</td><td>${index + 1}</td></tr>`,
    ).join('');
    const html = `<table><tr><td>Name</td><td>Num</td></tr>${bodyRows}</table>`;

    await dispatchPaste(h.editor!, { html, text: 'Name\tNum\nRow 1\t1' });

    const chipAttrs = expectSinglePastedTextChipAttrs(h.editor!);

    const expectedLines = [
      '| Name | Num |',
      '| --- | --- |',
      ...Array.from(
        { length: LONG_PASTE_LINE_THRESHOLD },
        (_, index) => `| Row ${index + 1} | ${index + 1} |`,
      ),
    ];
    const expectedMd = expectedLines.join('\n');
    expect(chipAttrs.text).toBe(expectedMd);
    expect(chipAttrs.display).toBe(
      `newChat.pastedText.chipLabel:${expectedLines.length}`,
    );
    expect(serializeEditorContent(h.editor!).text).toBe(expectedMd);

    await act(async () => {
      h.editor!.commands.setContent('<p>请看大表</p>');
      h.editor!.commands.setTextSelection(5);
    });
    await dispatchPaste(h.editor!, { html, text: 'Name\tNum\nRow 1\t1' });
    expect(serializeEditorContent(h.editor!).text).toBe(`请看大表\n\n${expectedMd}`);

    await act(async () => {
      h.editor!.commands.undo();
    });
    expect(serializeEditorContent(h.editor!).text).toBe('请看大表');
  });

  it('separates pasted tables from preceding and following text, handles selectAll, and reverts in one undo', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent('<p>前面后面</p>');
      h.editor!.commands.setTextSelection(3);
    });

    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`前面\n\n${SAMPLE_TABLE_MD}\n\n后面`);

    await act(async () => {
      h.editor!.commands.undo();
    });
    expect(serializeEditorContent(h.editor!).text).toBe('前面后面');

    await act(async () => {
      h.editor!.commands.setContent('<p>先看下表</p>');
      h.editor!.commands.setTextSelection(5);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`先看下表\n\n${SAMPLE_TABLE_MD}`);

    await act(async () => {
      h.editor!.commands.setContent('<p>已有换行<br></p>');
      h.editor!.commands.setTextSelection(6);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`已有换行\n\n${SAMPLE_TABLE_MD}`);

    await act(async () => {
      h.editor!.commands.setContent('<p>已有空行<br><br></p>');
      h.editor!.commands.setTextSelection(7);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`已有空行\n\n${SAMPLE_TABLE_MD}`);

    await act(async () => {
      h.editor!.commands.setContent('<p>请总结</p>');
      h.editor!.commands.setTextSelection(1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`${SAMPLE_TABLE_MD}\n\n请总结`);

    await act(async () => {
      h.editor!.commands.setContent('<p>旧内容</p>');
      h.editor!.commands.selectAll();
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(SAMPLE_TABLE_MD);
  });

  it('does not convert tables when cursor is inside a fenced code block or a list', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent('<p>```<br></p>');
      h.editor!.commands.setTextSelection(5);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`\`\`\`\n${SAMPLE_TABLE_TSV}`);

    await act(async () => {
      h.editor!.commands.setContent('<p>~~~<br></p>');
      h.editor!.commands.setTextSelection(5);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`~~~\n${SAMPLE_TABLE_TSV}`);

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'item ' }] }],
              },
            ],
          },
        ],
      });
      h.editor!.commands.setTextSelection(8);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe('- item Item\tQty\n  Apple\t3');

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'orderedList',
            attrs: { start: 1, marker: '.', separator: ' ' },
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'step ' }] }],
              },
            ],
          },
        ],
      });
      h.editor!.commands.setTextSelection(8);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe('1. step Item\tQty\n   Apple\t3');
  });

  it('keeps paste-as-plain-text, own composer chips, and chat-only table copies working as expected', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await dispatchPaste(h.editor!, { text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(SAMPLE_TABLE_TSV);

    await act(async () => {
      h.editor!.commands.clearContent();
    });
    const chipHtml =
      '<p data-pm-slice="1 1 []"><span data-pasted-text-chip="" data-display="Saved (2)" data-pasted-text="line1\nline2">Saved (2)</span></p>';
    const signed = signComposerHtml(chipHtml)!;
    await dispatchPaste(h.editor!, { html: signed, text: 'line1\nline2' });
    expect(expectSinglePastedTextChipAttrs(h.editor!)).toEqual({
      text: 'line1\nline2',
      display: 'Saved (2)',
    });

    await act(async () => {
      h.editor!.commands.clearContent();
    });
    const chatTableHtml = [
      '<table><thead><tr><th>Metric</th><th>Formula</th></tr></thead>',
      `<tbody><tr><td>Root</td><td>${katex.renderToString('\\sqrt{x^2 + 1}')}</td></tr></tbody></table>`,
    ].join('');
    await dispatchPaste(h.editor!, { html: chatTableHtml, text: 'Metric\tFormula\nRoot\t√(x^2+1)' });
    expect(serializeEditorContent(h.editor!).text).toBe(
      '| Metric | Formula |\n| --- | --- |\n| Root | \\sqrt{x^2 + 1} |',
    );
  });

  it('ignores data-cindy-original-cell on both short tables and folded long tables', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    const shortHtml =
      '<table><tr><th>Item</th><th>Value</th></tr><tr><td>Alpha</td><td data-cindy-original-cell="alternate">42</td></tr></table>';
    await dispatchPaste(h.editor!, { html: shortHtml, text: 'Item\tValue\nAlpha\t42' });
    expect(serializeEditorContent(h.editor!).text).toBe(
      '| Item | Value |\n| --- | --- |\n| Alpha | 42 |',
    );

    await act(async () => {
      h.editor!.commands.clearContent();
    });
    const longRows = Array.from(
      { length: LONG_PASTE_LINE_THRESHOLD },
      (_, index) =>
        `<tr><td>Row ${index + 1}</td><td data-cindy-original-cell="alternate-${index + 1}">${index + 1}</td></tr>`,
    ).join('');
    const longHtml = `<table><tr><th>Name</th><th>Num</th></tr>${longRows}</table>`;
    await dispatchPaste(h.editor!, { html: longHtml, text: 'Name\tNum\nRow 1\t1' });
    const chipAttrs = expectSinglePastedTextChipAttrs(h.editor!);
    expect(chipAttrs.text).not.toContain('alternate');
    expect(chipAttrs.text).toContain('| Row 1 | 1 |');
  });

  it('falls back to original paste when a table cell contains unsupported controls', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    const previewPng = new File(['png-bytes'], 'preview.png', { type: 'image/png' });
    const controlTableHtml =
      '<table><tr><th>Field</th><th>Value</th></tr><tr><td>Qty</td><td><input value="42"></td></tr></table>';
    await dispatchPaste(h.editor!, {
      html: controlTableHtml,
      text: 'Field\tValue\nQty\t42',
      items: [{ kind: 'file', type: 'image/png', file: previewPng }],
    });
    expect(h.addClipboardImage).toHaveBeenCalledOnce();
    expect(serializeEditorContent(h.editor!).text).toBe('');

    const preTableHtml =
      '<table><tr><th>Lang</th><th>Snippet</th></tr><tr><td>Py</td><td><pre>print("a  b")</pre></td></tr></table>';
    const prePlainText = 'Lang\tSnippet\nPy\tprint("a  b")';
    await dispatchPaste(h.editor!, {
      html: preTableHtml,
      text: prePlainText,
    });
    expect(serializeEditorContent(h.editor!).text).toBe(prePlainText);

    await act(async () => {
      h.editor!.commands.clearContent();
    });
    const hiddenCellHtml =
      '<table><tr><th>Item</th><th>Qty</th></tr><tr><td>Apple</td><td><span hidden>extra</span>3</td></tr></table>';
    await dispatchPaste(h.editor!, {
      html: hiddenCellHtml,
      text: SAMPLE_TABLE_TSV,
    });
    expect(serializeEditorContent(h.editor!).text).toBe(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('extra');

    await act(async () => {
      h.editor!.commands.clearContent();
    });
    h.addClipboardImage.mockReset();
    const mathPreviewPng = new File(['png-bytes'], 'math.png', { type: 'image/png' });
    const mathNoTexHtml =
      '<table><tr><th>Expr</th><th>Note</th></tr><tr><td><math><mfrac><mn>1</mn><mn>2</mn></mfrac></math></td><td>Half</td></tr></table>';
    await dispatchPaste(h.editor!, {
      html: mathNoTexHtml,
      text: 'Expr\tNote\n1/2\tHalf',
      items: [{ kind: 'file', type: 'image/png', file: mathPreviewPng }],
    });
    expect(h.addClipboardImage).toHaveBeenCalledOnce();
    expect(serializeEditorContent(h.editor!).text).toBe('');
  });

  it('respects unclosed and closed code fences inside folded pastedTextChip nodes', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    const openFenceText = '```ts\nconst x = 1;';
    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'pastedTextChip',
                attrs: { text: openFenceText, display: 'Pasted (2)' },
              },
              { type: 'hardBreak' },
            ],
          },
        ],
      });
      h.editor!.commands.setTextSelection(3);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`${openFenceText}\n${SAMPLE_TABLE_TSV}`);

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'pastedTextChip',
                attrs: { text: openFenceText, display: 'Pasted (2)' },
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(4);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`${openFenceText}\n${SAMPLE_TABLE_TSV}`);

    const closedFenceText = '```ts\nconst x = 1;\n```';
    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'pastedTextChip',
                attrs: { text: closedFenceText, display: 'Pasted (3)' },
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(4);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(
      `${closedFenceText}\n\n${SAMPLE_TABLE_MD}`,
    );

    const crlfOpenFenceText = '```ts\r\nconst x = 1;';
    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'pastedTextChip',
                attrs: { text: crlfOpenFenceText, display: 'Pasted (2)' },
              },
              { type: 'hardBreak' },
            ],
          },
        ],
      });
      h.editor!.commands.setTextSelection(3);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(
      `${crlfOpenFenceText}\n${SAMPLE_TABLE_TSV}`,
    );

    const crlfClosedFenceText = '```ts\r\nconst x = 1;\r\n```';
    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              {
                type: 'pastedTextChip',
                attrs: { text: crlfClosedFenceText, display: 'Pasted (3)' },
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(4);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(
      `${crlfClosedFenceText}\n\n${SAMPLE_TABLE_MD}`,
    );
  });

  it('breaks out of an indented blank line before inserting a table header', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'intro' },
              { type: 'hardBreak' },
              { type: 'hardBreak' },
              { type: 'text', text: '    ' },
            ],
          },
        ],
      });
      h.editor!.commands.setTextSelection(12);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    const afterBlankIndent = serializeEditorContent(h.editor!).text;
    expect(afterBlankIndent).toBe(`intro\n\n    \n${SAMPLE_TABLE_MD}`);
    const blankIndentTree = unified()
      .use(remarkParse)
      .use(remarkGfm, { singleTilde: false })
      .parse(afterBlankIndent);
    expect(blankIndentTree.children.map((node) => node.type)).toEqual(['paragraph', 'table']);

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: '    ' }] }],
      });
      h.editor!.commands.setTextSelection(5);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    const rawDocAfterLeadingIndent = h.editor!.state.doc.textBetween(
      0,
      h.editor!.state.doc.content.size,
      '\n',
      '\n',
    );
    expect(rawDocAfterLeadingIndent).toBe(`    \n${SAMPLE_TABLE_MD}`);
    const afterLeadingIndent = serializeEditorContent(h.editor!).text;
    expect(afterLeadingIndent).toBe(SAMPLE_TABLE_MD);
    const leadingIndentTree = unified()
      .use(remarkParse)
      .use(remarkGfm, { singleTilde: false })
      .parse(rawDocAfterLeadingIndent);
    expect(leadingIndentTree.children.map((node) => node.type)).toEqual(['table']);
  });

  it('keeps raw TSV when pasting an HTML table after a ~~~ line with a mentionChip inside an unclosed fence', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: '~~~' },
              { type: 'hardBreak' },
              { type: 'text', text: '~~~ ' },
              {
                type: 'mentionChip',
                attrs: { kind: 'file', path: 'README.md', label: 'README.md' },
              },
              { type: 'hardBreak' },
            ],
          },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toBe(`~~~\n~~~ @README.md\n${SAMPLE_TABLE_TSV}`);
  });

  it('keeps raw TSV when a top-level fence opens before a list closer and reopens after it', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '~~~' }] },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'item' },
                      { type: 'hardBreak' },
                      { type: 'text', text: '~~~' },
                    ],
                  },
                ],
              },
            ],
          },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '~~~' }, { type: 'hardBreak' }],
          },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when the initial draft fence has four leading spaces', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '    ~~~' }, { type: 'hardBreak' }],
          },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when a top-level fence stays open before a list item starting with ~~~', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '~~~' }] },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: '~~~' }] }],
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when a list closes an outer fence and then opens another fence', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '~~~' }] },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'item' },
                      { type: 'hardBreak' },
                      { type: 'text', text: '~~~' },
                      { type: 'hardBreak' },
                      { type: 'text', text: 'x' },
                      { type: 'hardBreak' },
                      { type: 'text', text: '~~~' },
                    ],
                  },
                ],
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when a top-level fence stays open before an orderedList starting at 10', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '~~~' }] },
          {
            type: 'orderedList',
            attrs: { start: 10 },
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'item' },
                      { type: 'hardBreak' },
                      { type: 'text', text: '~~~' },
                    ],
                  },
                ],
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when a top-level fence stays open before a nested bulletList containing ~~~', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '~~~' }] },
          {
            type: 'bulletList',
            content: [
              {
                type: 'listItem',
                content: [
                  { type: 'paragraph', content: [{ type: 'text', text: 'outer' }] },
                  {
                    type: 'bulletList',
                    content: [
                      {
                        type: 'listItem',
                        content: [{ type: 'paragraph', content: [{ type: 'text', text: '~~~' }] }],
                      },
                    ],
                  },
                ],
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when a top-level fence stays open before a list item with a multi-space separator', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [{ type: 'text', text: '~~~' }] },
          {
            type: 'bulletList',
            attrs: { marker: '-', separator: '   ' },
            content: [
              {
                type: 'listItem',
                content: [
                  {
                    type: 'paragraph',
                    content: [
                      { type: 'text', text: 'item' },
                      { type: 'hardBreak' },
                      { type: 'text', text: '~~~' },
                    ],
                  },
                ],
              },
            ],
          },
          { type: 'paragraph', content: [] },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });

  it('keeps raw TSV when an empty initial paragraph precedes a four-space-indented opening fence', async () => {
    const onSend = vi.fn().mockResolvedValue(true);
    render(<TestComposer onSend={onSend} />);
    await waitFor(() => expect(h.editor).not.toBeNull());

    await act(async () => {
      h.editor!.commands.setContent({
        type: 'doc',
        content: [
          { type: 'paragraph', content: [] },
          {
            type: 'paragraph',
            content: [{ type: 'text', text: '    ~~~' }, { type: 'hardBreak' }],
          },
        ],
      });
      h.editor!.commands.setTextSelection(h.editor!.state.doc.content.size - 1);
    });
    await dispatchPaste(h.editor!, { html: SAMPLE_TABLE_HTML, text: SAMPLE_TABLE_TSV });
    expect(serializeEditorContent(h.editor!).text).toContain(SAMPLE_TABLE_TSV);
    expect(serializeEditorContent(h.editor!).text).not.toContain('| Item | Qty |');
  });
});
