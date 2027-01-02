// @vitest-environment jsdom
import { Editor, type JSONContent } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import HardBreak from '@tiptap/extension-hard-break';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stableTranslation = { t: (key: string) => key, i18n: { language: 'en' } };
const mocks = vi.hoisted(() => ({
  forkAtMessage: vi.fn(),
  getForkCapabilities: vi.fn(async () => ({})),
  requestFork: vi.fn(),
  rewindPreview: vi.fn(async () => ({ canRewind: true, filesChanged: [], insertions: 0, deletions: 0 })),
  rewindCommit: vi.fn(),
  sessionGet: vi.fn(async () => { throw new Error('[NOT_FOUND] Session not found'); }),
  reloadMessages: vi.fn(),
  navigate: vi.fn(),
}));
vi.mock('react-router-dom', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-router-dom')>()),
  useNavigate: () => mocks.navigate,
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => stableTranslation,
}));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => stableTranslation }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  useInstalledGhostByInstance: () => undefined,
}));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));
vi.mock('@/lib/sessionService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessionService')>()),
  forkAtMessage: mocks.forkAtMessage,
  get: mocks.sessionGet,
  getForkCapabilities: mocks.getForkCapabilities,
  requestFork: mocks.requestFork,
  rewindPreview: mocks.rewindPreview,
  rewindCommit: mocks.rewindCommit,
}));

import { expandGhostCommand } from '@/cindy-brain/ghostCommand';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES, PluginUiProvider } from '@/cindy-brain/PluginUiContributions';
import { UserMessage } from '@/components/chat/UserMessage';
import { ComposerBulletList, ComposerListItem, ComposerOrderedList } from '@/components/new-chat/ComposerListNodes';
import { ComposerQuoteNode } from '@/components/new-chat/ComposerQuoteNode';
import { MentionChipNode } from '@/components/new-chat/MentionChipNode';
import { PastedTextChipNode } from '@/components/new-chat/PastedTextChipNode';
import { serializeEditorContent } from '@/components/new-chat/composerContentSerialization';
import { normalizeComposerDocumentJSON } from '@/lib/composerListDocument';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { formatQuoteForSend } from '@/lib/chatQuotes';
import { discardDraft, getDraft, resetComposerDraftSyncForTest } from '@/lib/composerDraftStore';
import { COMPOSER_QUOTE_NODE_TYPE } from '@/lib/composerQuoteDocument';
import { makerChatStore } from '@/lib/makerChatStore';
import type { AgentInputReference } from '../../../../shared/agentInputQueue';

const DRAFT_SESSION_IDS = ['source-session', 'fork-structured', 'fork-prefix', 'fork-directive', 'fork-quotes', 'fork-indented-list', 'fork-fence-table', 'fork-forwarded'];

function createComposerEditor(doc: JSONContent | null | undefined): Editor {
  const normalized = doc ? normalizeComposerDocumentJSON(doc) : { type: 'doc', content: [{ type: 'paragraph' }] };
  return new Editor({
    extensions: [Document, Paragraph, Text, HardBreak, ComposerListItem, ComposerBulletList, ComposerOrderedList, MentionChipNode, PastedTextChipNode, ComposerQuoteNode],
    content: normalized as never,
  });
}

function serializeDraft(doc: JSONContent | null | undefined) {
  const editor = createComposerEditor(doc);
  try {
    return serializeEditorContent(editor);
  } finally {
    editor.destroy();
  }
}

function collectNodesByType(doc: JSONContent | null | undefined, type: string): JSONContent[] {
  const matches: JSONContent[] = [];
  const walk = (node: JSONContent | null | undefined) => {
    if (!node) return;
    if (node.type === type) matches.push(node);
    for (const child of node.content ?? []) walk(child);
  };
  walk(doc);
  return matches;
}

function renderUserMessage(props: Partial<Parameters<typeof UserMessage>[0]>) {
  return render(
    <MemoryRouter>
      <PluginUiProvider>
        <Tooltip.Provider>
          <ConfirmDialogProvider>
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              content=""
              workingDir="C:\\workspace"
              sessionId="source-session"
              messageClientId="msg-2"
              isFirstUserMessage={false}
              {...props}
            />
          </ConfirmDialogProvider>
        </Tooltip.Provider>
      </PluginUiProvider>
    </MemoryRouter>,
  );
}

async function triggerRewindAndConfirm() {
  const moreBtn = screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' });
  fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.rewind' }));
  const confirmBtn = await screen.findByRole('button', { name: 'chat.rewind.dialog.confirm' });
  await act(async () => {
    fireEvent.click(confirmBtn);
  });
  await waitFor(() => expect(mocks.rewindCommit).toHaveBeenCalledTimes(1));
}

async function triggerForkAndConfirm(targetSessionId: string) {
  mocks.forkAtMessage.mockResolvedValueOnce({ id: targetSessionId });
  fireEvent.click(screen.getByRole('button', { name: 'chat.messageActionBar.fork' }));
  const confirmBtn = await screen.findByRole('button', { name: 'chat.messageActionBar.forkConfirm' });
  await act(async () => {
    fireEvent.click(confirmBtn);
  });
  await waitFor(() => expect(mocks.navigate).toHaveBeenCalledWith(`/cc-agent/${targetSessionId}`));
}

function makeRange(text: string, needle: string, display = 'Pasted text') {
  const start = text.indexOf(needle);
  return { start, end: start + needle.length, display };
}

function messageRef(text: string, href: string, sessionId: string, messageClientId: string, label: string): AgentInputReference {
  const start = text.indexOf(href);
  return { kind: 'message', start, end: start + href.length, href, sessionId, messageClientId, text: label };
}

function botRef(text: string, wire: string, botId: string, name: string): AgentInputReference {
  const start = text.indexOf(wire);
  return { kind: 'bot', start, end: start + wire.length, href: `cindy://bot/${botId}`, botId, name };
}

describe('UserMessage structured reference and pasted-text draft restore on rewind and fork', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    localStorage.clear();
    resetComposerDraftSyncForTest();
    if (typeof globalThis.ResizeObserver === 'undefined') {
      class StubResizeObserver {
        observe() {}
        unobserve() {}
        disconnect() {}
      }
      vi.stubGlobal('ResizeObserver', StubResizeObserver);
    }
    vi.spyOn(makerChatStore, 'reloadMessages').mockImplementation(mocks.reloadMessages);
    mocks.rewindCommit.mockResolvedValue({
      id: 'source-session',
      sdkSessionId: 'sdk-1',
      updatedAt: '2026-12-31T00:00:00.000Z',
      userSendAt: '2026-12-31T00:00:00.000Z',
    });
  });

  afterEach(() => {
    cleanup();
    resetComposerDraftSyncForTest();
    vi.unstubAllGlobals();
    for (const id of DRAFT_SESSION_IDS) discardDraft(id);
    vi.restoreAllMocks();
    localStorage.clear();
  });

  it('restores references and pasted chip on rewind', async () => {
    const msgHref = 'cindy://session/ref-sess?message=ref-msg-1';
    const sessHref = 'cindy://session/plan-sess';
    const sessWire = `[Release Plan](${sessHref})`;
    const botWire = '[Alex](cindy://bot/bot-1)';
    const pastedBody = 'const answer = 42;\nconsole.log(answer);';
    const content = `Check ${msgHref}, ${sessWire}, ${botWire} with ${pastedBody}`;
    const agentReferences: AgentInputReference[] = [
      messageRef(content, msgHref, 'ref-sess', 'ref-msg-1', 'Original quoted reply body'),
      { kind: 'session', start: content.indexOf(sessWire), end: content.indexOf(sessWire) + sessWire.length, href: sessHref, sessionId: 'plan-sess', title: 'Release Plan' },
      botRef(content, botWire, 'bot-1', 'Alex'),
    ];
    const pastedTextRanges = [makeRange(content, pastedBody, 'Pasted text (2 lines)')];
    renderUserMessage({ content, agentReferences, pastedTextRanges });
    await triggerRewindAndConfirm();
    const draft = getDraft('source-session');
    expect(collectNodesByType(draft?.text, 'mentionChip')).toHaveLength(3);
    expect(collectNodesByType(draft?.text, 'pastedTextChip')).toHaveLength(1);
    const serialized = serializeDraft(draft?.text);
    expect(serialized.text).toBe(content);
    expect(serialized.agentReferences).toEqual(agentReferences);
    expect(serialized.pastedTextRanges).toEqual(pastedTextRanges);
  });

  it('restores references and pasted chip on fork', async () => {
    const msgHref = 'cindy://session/ref-sess?message=ref-msg-2';
    const botWire = '[Nova](cindy://bot/bot-nova)';
    const pastedBody = 'line-a\nline-b\nline-c';
    const content = `Fork ${msgHref} and ${botWire}: ${pastedBody}`;
    const agentReferences: AgentInputReference[] = [
      messageRef(content, msgHref, 'ref-sess', 'ref-msg-2', 'Forked context snippet'),
      botRef(content, botWire, 'bot-nova', 'Nova'),
    ];
    const pastedTextRanges = [makeRange(content, pastedBody, 'Pasted text (3 lines)')];
    renderUserMessage({ content, agentReferences, pastedTextRanges });
    await triggerForkAndConfirm('fork-structured');
    const draft = getDraft('fork-structured');
    expect(collectNodesByType(draft?.text, 'mentionChip')).toHaveLength(2);
    expect(collectNodesByType(draft?.text, 'pastedTextChip')).toHaveLength(1);
    const serialized = serializeDraft(draft?.text);
    expect(serialized.text).toBe(content);
    expect(serialized.agentReferences).toEqual(agentReferences);
    expect(serialized.pastedTextRanges).toEqual(pastedTextRanges);
  });

  it('rebases UTF-16 ranges after stripping a duplicated prefix and drops ranges crossing the stripped boundary', async () => {
    const msgHref = 'cindy://session/ref-emoji?message=msg-emoji';
    const pastedBody = 'pasted payload 🎯';
    const body = `😀🚀 inspect ${msgHref} with ${pastedBody}`;
    const prefix = `<thread_context>${body}</thread_context>\n`;
    const content = `${prefix}${body}`;
    const prefixHrefStart = prefix.indexOf(msgHref);
    const bodyHrefStart = prefix.length + body.indexOf(msgHref);
    const bodyPastedStart = prefix.length + body.indexOf(pastedBody);
    const agentReferences: AgentInputReference[] = [
      { kind: 'message', start: prefixHrefStart, end: prefixHrefStart + msgHref.length, href: msgHref, sessionId: 'ref-emoji', messageClientId: 'msg-emoji', text: 'Prefix duplicate should not be applied' },
      { kind: 'message', start: bodyHrefStart, end: bodyHrefStart + msgHref.length, href: msgHref, sessionId: 'ref-emoji', messageClientId: 'msg-emoji', text: 'Real body reference after emoji' },
    ];
    const pastedTextRanges = [
      { start: prefix.length - 6, end: prefix.length + 4, display: 'Boundary crossing paste' },
      { start: bodyPastedStart, end: bodyPastedStart + pastedBody.length, display: 'Pasted text (emoji)' },
    ];
    renderUserMessage({ content, hookSource: { im: 'slack', contentFormat: 'user-text' }, agentReferences, pastedTextRanges });
    await triggerRewindAndConfirm();
    const rewindSerialized = serializeDraft(getDraft('source-session')?.text);
    const expectedRef = { ...agentReferences[1], start: body.indexOf(msgHref), end: body.indexOf(msgHref) + msgHref.length };
    const expectedPaste = { ...pastedTextRanges[1], start: body.indexOf(pastedBody), end: body.indexOf(pastedBody) + pastedBody.length };
    expect(rewindSerialized.text).toBe(body);
    expect(rewindSerialized.agentReferences).toEqual([expectedRef]);
    expect(rewindSerialized.pastedTextRanges).toEqual([expectedPaste]);
    await triggerForkAndConfirm('fork-prefix');
    const forkSerialized = serializeDraft(getDraft('fork-prefix')?.text);
    expect(forkSerialized.text).toBe(body);
    expect(forkSerialized.agentReferences).toEqual([expectedRef]);
    expect(forkSerialized.pastedTextRanges).toEqual([expectedPaste]);
  });

  it('keeps body chips after stripping a trailing ghost directive and drops ranges crossing into it', async () => {
    const msgHref = 'cindy://session/ref-dir?message=msg-dir';
    const pastedBody = 'snippet body';
    const body = `$run 😀 check ${msgHref} and ${pastedBody}`;
    const content = expandGhostCommand(body, [
      { manifest: { id: 'ghost-runner', name: 'Runner', command: 'run' }, enabled: true },
    ]);
    expect(content).not.toBe(body);
    const agentReferences = [messageRef(body, msgHref, 'ref-dir', 'msg-dir', 'Directive body reference')];
    const pastedTextRanges = [
      makeRange(body, pastedBody, 'Pasted body'),
      { start: body.length - 4, end: body.length + 10, display: 'Crosses into directive' },
    ];
    renderUserMessage({ content, agentReferences, pastedTextRanges });
    await triggerForkAndConfirm('fork-directive');
    const serialized = serializeDraft(getDraft('fork-directive')?.text);
    expect(serialized.text).toBe(body);
    expect(serialized.agentReferences).toEqual(agentReferences);
    expect(serialized.pastedTextRanges).toEqual([pastedTextRanges[0]]);
  });

  it('keeps one quote block alongside reference and pasted chips on rewind and fork', async () => {
    const quote = { text: 'Selected code line', sourcePath: 'docs/spec.md', startLine: 4, endLine: 6 };
    const msgHref = 'cindy://session/ref-q?message=msg-q';
    const pastedBody = 'long pasted output';
    const content = `${formatQuoteForSend(quote)}\n\nCompare ${msgHref} with ${pastedBody}`;
    const agentReferences = [messageRef(content, msgHref, 'ref-q', 'msg-q', 'Quoted message ref')];
    const pastedTextRanges = [makeRange(content, pastedBody, 'Pasted text (output)')];
    renderUserMessage({ content, quotesEncoded: true, agentReferences, pastedTextRanges });
    await triggerRewindAndConfirm();
    const rewindDraft = getDraft('source-session');
    expect(collectNodesByType(rewindDraft?.text, COMPOSER_QUOTE_NODE_TYPE)).toHaveLength(1);
    expect(collectNodesByType(rewindDraft?.text, 'mentionChip')).toHaveLength(1);
    expect(collectNodesByType(rewindDraft?.text, 'pastedTextChip')).toHaveLength(1);
    const rewindSerialized = serializeDraft(rewindDraft?.text);
    expect(rewindSerialized.hasQuotes).toBe(true);
    expect(rewindSerialized.text).toBe(content);
    expect(rewindSerialized.agentReferences).toEqual(agentReferences);
    expect(rewindSerialized.pastedTextRanges).toEqual(pastedTextRanges);
    await triggerForkAndConfirm('fork-quotes');
    const forkSerialized = serializeDraft(getDraft('fork-quotes')?.text);
    expect(forkSerialized.hasQuotes).toBe(true);
    expect(forkSerialized.text).toBe(content);
    expect(forkSerialized.agentReferences).toEqual(agentReferences);
    expect(forkSerialized.pastedTextRanges).toEqual(pastedTextRanges);
  });

  it('keeps quote-only messages unchanged on rewind', async () => {
    const quote = { text: 'Only quote text', sourcePath: 'README.md', startLine: 1, endLine: 2 };
    const content = `${formatQuoteForSend(quote)}\n\nPlain reply`;
    renderUserMessage({ content, quotesEncoded: true });
    await triggerRewindAndConfirm();
    const draft = getDraft('source-session');
    expect(collectNodesByType(draft?.text, COMPOSER_QUOTE_NODE_TYPE)).toHaveLength(1);
    const serialized = serializeDraft(draft?.text);
    expect(serialized.hasQuotes).toBe(true);
    expect(serialized.text).toBe(content);
    expect(serialized.agentReferences).toEqual([]);
    expect(serialized.pastedTextRanges).toEqual([]);
  });

  it('keeps forwarded session messages verbatim on rewind and fork', async () => {
    const href = 'cindy://session/ref-fwd?message=m1';
    const content = ['[Source] Main thread', `User’s original words:"Inspect ${href}"`, 'Agent supplement:"Forwarded summary"'].join('\n');
    const agentReferences = [messageRef(content, href, 'ref-fwd', 'm1', 'Should stay verbatim')];
    renderUserMessage({ content, automationOrigin: { kind: 'session' }, agentReferences });
    await triggerRewindAndConfirm();
    expect(collectNodesByType(getDraft('source-session')?.text, 'mentionChip')).toHaveLength(0);
    expect(serializeDraft(getDraft('source-session')?.text).text).toBe(content);
    await triggerForkAndConfirm('fork-forwarded');
    expect(serializeDraft(getDraft('fork-forwarded')?.text).text).toBe(content);
  });

  it('falls back to plain text for multiline list pastes or fenced pastes and keeps ordinary pastes as chips', async () => {
    const cases = [
      { content: '1. see cindy://session/ref-list?message=msg-list line1\n   line2', paste: 'line1\n   line2', chip: 0 },
      { content: '- item alpha\n  beta', paste: 'alpha\n  beta', chip: 0 },
      { content: '- outer nested1\n    nested2\n    nested3\n  - child', paste: 'nested1\n    nested2\n    nested3', chip: 0 },
      { content: '```ts\nconst x = 1;\nconst y = 2;\n```', paste: 'const x = 1;\nconst y = 2;', chip: 0 },
      { content: 'Review this block:\nfirst\nsecond', paste: 'first\nsecond', chip: 1 },
      { content: '1. check inline value', paste: 'inline value', chip: 1 },
    ];
    for (const item of cases) {
      discardDraft('source-session');
      mocks.rewindCommit.mockClear();
      const view = renderUserMessage({ content: item.content, pastedTextRanges: [makeRange(item.content, item.paste, 'Pasted text (3 lines)')] });
      await triggerRewindAndConfirm();
      const draft = getDraft('source-session');
      expect(collectNodesByType(draft?.text, 'pastedTextChip'), item.content).toHaveLength(item.chip);
      expect(serializeDraft(draft?.text).text).toBe(item.content);
      view.unmount();
    }
  });

  it('keeps the quote block when a multiline list paste falls back to plain text', async () => {
    const paste = 'row1\n   row2';
    const content = `${formatQuoteForSend({ text: 'quoted header', sourcePath: 'src/app.ts', startLine: 1, endLine: 2 })}\n\n1. inspect ${paste}`;
    renderUserMessage({ content, quotesEncoded: true, pastedTextRanges: [makeRange(content, paste)] });
    await triggerRewindAndConfirm();
    await triggerForkAndConfirm('fork-quotes');
    for (const id of ['source-session', 'fork-quotes']) {
      const doc = getDraft(id)?.text;
      expect(collectNodesByType(doc, COMPOSER_QUOTE_NODE_TYPE)).toHaveLength(1);
      expect(collectNodesByType(doc, 'pastedTextChip')).toHaveLength(0);
      expect(serializeDraft(doc).text).toBe(content);
    }
  });

  it('keeps indented list quotes and multiline pastes unchanged across rewind and fork', async () => {
    const pastedText = 'if (x) {\n    run();\n}';
    const quote = { type: COMPOSER_QUOTE_NODE_TYPE, attrs: { text: 'quoted line', sourcePath: null, startLine: null, endLine: null } };
    const paste = { type: 'pastedTextChip', attrs: { text: pastedText, display: 'Pasted text (3 lines)' } };
    const cases: { label: string; doc: JSONContent }[] = [
      {
        label: 'indented bullet',
        doc: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: '- outer' }] },
            { type: 'paragraph', content: [{ type: 'text', text: '  - nested ' }, quote, paste] },
          ],
        },
      },
      {
        label: 'indented ordered list',
        doc: {
          type: 'doc',
          content: [
            { type: 'paragraph', content: [{ type: 'text', text: '1. outer' }] },
            { type: 'paragraph', content: [{ type: 'text', text: '   1. nested ' }, quote, paste] },
          ],
        },
      },
    ];
    for (const item of cases) {
      discardDraft('source-session');
      discardDraft('fork-indented-list');
      mocks.rewindCommit.mockClear();
      const sent = serializeDraft(item.doc);
      const view = renderUserMessage({
        content: sent.text,
        quotesEncoded: true,
        agentReferences: sent.agentReferences,
        pastedTextRanges: sent.pastedTextRanges,
      });
      await triggerRewindAndConfirm();
      expect(serializeDraft(getDraft('source-session')?.text).text, item.label).toBe(sent.text);
      await triggerForkAndConfirm('fork-indented-list');
      expect(serializeDraft(getDraft('fork-indented-list')?.text).text, item.label).toBe(sent.text);
      view.unmount();
    }
  });

  it('falls back for fence-adjacent or unsafe list pastes and keeps chips elsewhere on rewind and fork', async () => {
    const quote = formatQuoteForSend({ text: 'quoted line', sourcePath: 'src/app.ts', startLine: 1, endLine: 2 });
    const quotedItem = quote.split('\n').map((line) => `  ${line}`).join('\n');
    const actualPaste = 'use `code` x';
    const bareQuote = formatQuoteForSend({ text: 'quoted line' });
    const listQuote = bareQuote.split('\n').map((line) => `  ${line}`).join('\n');
    const cases = [
      { label: 'open fence and list quote after backticks in paste', content: '```example ' + actualPaste + '\n- Review \n' + listQuote, paste: actualPaste, chips: 0, quotes: 1, quotesEncoded: true },
      { label: 'closed fence and outside quote after backticks in paste', content: '```example ' + actualPaste + '\nmiddle\n```\n- Review \n\n' + bareQuote, paste: actualPaste, chips: 0, quotes: 1, quotesEncoded: true },
      { label: 'manual open, paste closes', content: '```ts\nconst x = 1;\n```', paste: 'const x = 1;\n```', chips: 0, quotes: 0 },
      { label: 'paste opens, manual closes', content: '```ts\nconst x = 1;\n```', paste: '```ts\nconst x = 1;', chips: 0, quotes: 0 },
      { label: 'tilde fence', content: '~~~py\nx = 1\n~~~', paste: 'x = 1\n~~~', chips: 0, quotes: 0 },
      { label: 'half marker in paste', content: 'pasted\n```ts\nconst x = 1;\n```', paste: 'pasted\n``', chips: 0, quotes: 0 },
      { label: 'fence then quoted list item', content: '```ts\nconst x = 1;\n```\n- item\n' + quotedItem, paste: 'const x = 1;\n', chips: 0, quotes: 1, quotesEncoded: true },
      { label: 'full code block paste', content: '```ts\nconst x = 1;\nconst y = 2;\n```', paste: '```ts\nconst x = 1;\nconst y = 2;\n```', chips: 0, quotes: 0 },
      { label: 'paste inside fence away from markers', content: '```ts\nmanual before\nconst x = 1;\nconst y = 2;\nmanual after\n```', paste: 'const x = 1;\nconst y = 2;', chips: 1, quotes: 0 },
      { label: 'inline backticks outside fence', content: 'Use `tick` here', paste: 'Use `tick` here', chips: 1, quotes: 0 },
      { label: 'list paste starts with marker', content: '- item - pasted', paste: '- pasted', chips: 0, quotes: 0 },
      { label: 'list paste starts with quote marker', content: '- item > quoted', paste: '> quoted', chips: 0, quotes: 0 },
      { label: 'list paste starts with whitespace', content: '- item  indented', paste: ' indented', chips: 0, quotes: 0 },
    ];
    for (const item of cases) {
      for (const target of ['source-session', 'fork-fence-table'] as const) {
        discardDraft(target);
        mocks.rewindCommit.mockClear();
        const view = renderUserMessage({ content: item.content, quotesEncoded: item.quotesEncoded, pastedTextRanges: [makeRange(item.content, item.paste, 'Pasted text')] });
        if (target === 'source-session') await triggerRewindAndConfirm();
        else await triggerForkAndConfirm(target);
        const doc = getDraft(target)?.text;
        expect(serializeDraft(doc).text, item.label).toBe(item.content);
        expect(collectNodesByType(doc, 'pastedTextChip'), item.label).toHaveLength(item.chips);
        expect(collectNodesByType(doc, COMPOSER_QUOTE_NODE_TYPE), item.label).toHaveLength(item.quotes);
        view.unmount();
      }
    }
  });
});
