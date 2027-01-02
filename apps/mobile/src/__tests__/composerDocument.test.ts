import { describe, expect, it } from 'vitest';
import { formatQuoteForSend } from '@cindy/maker-shared/chat-quotes';
import { resolveBotGroupMentions } from '@cindy/maker-shared/botGroupMentions';
import { buildTodoReferenceHref } from '@cindy/maker-shared/agent-input-projection';
import {
  appendComposerNode,
  sanitizeComposerLinkLabel,
  applyRemoteSyncedDraftText,
  composerDocumentFromEncodedMessage,
  composerDocumentFromSerializedMessage,
  composerDocumentProjectedText,
  composerCaretPosition,
  composerSelectionOffset,
  displayComposerSlashRuntimeAliases,
  emptyComposerDocument,
  hydrateComposerMessageReferenceBodies,
  isLongComposerPaste,
  mentionComposerNode,
  MOBILE_LONG_PASTE_MAX_CHARS,
  migrateLegacyComposerDraft,
  pastedTextComposerNode,
  parseStoredComposerDocument,
  reconcileComposerProjectedText,
  reconcileComposerVoiceDraft,
  type ComposerDocument,
  removeComposerNode,
  replaceComposerTextRange,
  resolveComposerDraftSyncAction,
  restoreComposerSlashRuntimeAliases,
  serializeComposerDocument,
  sessionLinkComposerNode,
  slashCommandTextNode,
  textComposerDocument,
} from '@/session/composerDocument';
import { botGroupMentionMember, splitMobileBotGroupMentionSegments } from '@/session/botGroupMentions';

describe('mobile composer document', () => {
  it.each(['@', '＠'])('keeps a session title containing %s from mentioning anyone, however often it is cleaned', (marker) => {
    const once = sanitizeComposerLinkLabel(`${marker}小满 的会`);
    expect(once).toBe('＠\uFEFF小满 的会');
    expect(sanitizeComposerLinkLabel(once)).toBe(once);
    const { text } = serializeComposerDocument({ version: 1, nodes: [
      { type: 'session-link', href: 'cindy://session/s1', label: `${marker}小满 的会`, titled: true },
    ] });
    expect(text).toBe(`[${once}](cindy://session/s1)`);
    expect(resolveBotGroupMentions(text, { members: [{ botId: 'xiaoman', name: '小满' }], allLabels: [] }).botIds)
      .toEqual([]);
  });

  it('highlights full-width mentions in mobile group messages', () => {
    const member = { botId: 'xiaoman', name: '小满' } as never;
    const context = { members: [member], mentions: { all: false, botIds: ['xiaoman'] }, serverBacked: false,
      labels: ['小满'], allLabels: [], allBotsLabels: [], onPress: () => {} };
    for (const known of [undefined, context]) {
      expect(splitMobileBotGroupMentionSegments('＠小满 和 ＠小满', ['小满'], known)
        .filter(part => part.mention).map(part => part.text)).toEqual(['＠小满', '＠小满']);
    }
    expect(botGroupMentionMember('＠小满', context)).toBe(member);
  });

  it.each([
    [0, 2, 0, 1, 'voice'],
    [1, 1, 0, 1, 'avoiceb'],
    [1, 1, 0, 0, 'avoice|b'],
    [1, 1, 1, 1, 'a|voiceb'],
    [0, 1, 0, 0, 'voice|b'],
    [1, 2, 1, 1, 'a|voice'],
  ])('replaces structural voice selection [%i, %i] atoms [%i, %i]', (start, end, atomStart, atomEnd, expected) => {
    const initialDocument: ComposerDocument = { version: 1, nodes: [
      { type: 'text', text: 'a' }, { type: 'quote', quote: { text: 'quote' } }, { type: 'text', text: 'b' },
    ] };
    const result = reconcileComposerVoiceDraft(initialDocument, {
      draft: 'ab'.slice(0, start) + 'voice' + 'ab'.slice(end), initialDocument,
      initialSelection: { start, end, atomRange: { start: atomStart, end: atomEnd } }, insertionEnd: start + 5,
    });
    expect(result.nodes.map((node) => node.type === 'quote' ? '|' : node.type === 'text' ? node.text : '?').join('')).toBe(expected);
  });

  it('removes only the selected quote among consecutive zero-width atoms', () => {
    const initialDocument: ComposerDocument = { version: 1, nodes: ['one', 'two', 'three'].map((text) => ({ type: 'quote', quote: { text } })) };
    const result = reconcileComposerVoiceDraft(initialDocument, {
      draft: 'voice', initialDocument, initialSelection: { start: 0, end: 0, atomRange: { start: 1, end: 2 } }, insertionEnd: 5,
    });
    expect(result.nodes).toEqual([initialDocument.nodes[0], { type: 'text', text: 'voice' }, initialDocument.nodes[2]]);
    expect(serializeComposerDocument(result).text).not.toContain('two');
  });

  it('keeps repeated streaming text on the original side of an unselected quote', () => {
    const initialDocument: ComposerDocument = { version: 1, nodes: [
      { type: 'text', text: 'a' }, { type: 'quote', quote: { text: 'quote' } }, { type: 'text', text: 'a' },
    ] };
    const update = { draft: 'aa', initialDocument, initialSelection: { start: 0, end: 1, atomRange: { start: 0, end: 0 } }, insertionEnd: 1 };
    const first = reconcileComposerVoiceDraft(initialDocument, update);
    const next = reconcileComposerVoiceDraft(first, { ...update, draft: 'aaa', replacement: { start: 0, end: 1, text: 'aa' } });
    expect(next.nodes).toEqual([{ type: 'text', text: 'aa' }, initialDocument.nodes[1], { type: 'text', text: 'a' }]);
  });

  it('does not reuse captured atom selection after the document was edited', () => {
    const initialDocument: ComposerDocument = { version: 1, nodes: [{ type: 'quote', quote: { text: 'keep' } }] };
    const edited = appendComposerNode(initialDocument, { type: 'text', text: 'typed' });
    const result = reconcileComposerVoiceDraft(edited, {
      draft: 'typed\nvoice', initialDocument, initialSelection: { start: 0, end: 0, atomRange: { start: 0, end: 1 } }, insertionEnd: 11,
    });
    expect(result.nodes[0]).toEqual(initialDocument.nodes[0]);
    expect(composerDocumentProjectedText(result)).toBe('typed\nvoice');
  });

  it('resolves compact prefixes through long pasted content and semantic reference projections', () => {
    const document = { version: 1 as const, nodes: [
      { type: 'text' as const, text: '前🙂后' },
      { type: 'quote' as const, quote: { text: '引用' } },
      { type: 'pasted-text' as const, text: '文'.repeat(4_000_000), display: '长文本' },
      { type: 'session-link' as const, href: 'https://example.com/task', label: '标题', titled: true },
    ] };
    expect(composerSelectionOffset(document, { textLength: 3, atomCount: 1 })).toBe(3);
    expect(composerSelectionOffset(document, { textLength: 4, atomCount: 2 })).toBe(4_000_004);
    expect(composerSelectionOffset(document, { textLength: 4, atomCount: 3 }))
      .toBe(composerDocumentProjectedText(document).length);
    expect(composerSelectionOffset(document, { textLength: 5, atomCount: 0 })).toBeNull();
    expect(composerSelectionOffset(document, { textLength: 0, atomCount: 4 })).toBeNull();
  });
  it('locates a dictated caret using projected chip lengths and skips zero-width quotes', () => {
    const document = { version: 1 as const, nodes: [
      { type: 'quote' as const, quote: { text: '引用' } },
      { type: 'session-link' as const, href: 'https://example.com/task', label: '标题', titled: true },
      { type: 'text' as const, text: '插入后文' },
    ] };
    const prefix = '[标题](https://example.com/task)';
    expect(composerCaretPosition(document, prefix.length + 2)).toEqual({ nodeIndex: 2, offset: 2 });
    expect(composerCaretPosition(textComposerDocument('甲🙂乙'), 3)).toEqual({ nodeIndex: 0, offset: 3 });
  });
  it('roundtrips interleaved quote and text nodes without leaking private markers', () => {
    const quoteA = { text: 'alpha' };
    const quoteB = { text: 'beta', sourcePath: 'src/b.ts', startLine: 4, endLine: 5 };
    const encoded = `${formatQuoteForSend(quoteA)}\n\nreply a\n\n${formatQuoteForSend(quoteB)}\n\nreply b`;
    const document = composerDocumentFromEncodedMessage(encoded);

    expect(document.nodes.map((node) => node.type)).toEqual(['quote', 'text', 'quote', 'text']);
    expect(composerDocumentProjectedText(document)).toBe('reply areply b');
    expect(serializeComposerDocument(document)).toMatchObject({ text: encoded, quotesEncoded: true });
  });

  it('migrates legacy quotes before the plain text draft', () => {
    const migrated = migrateLegacyComposerDraft('answer', [{ text: 'quoted' }]);
    expect(migrated.nodes.map((node) => node.type)).toEqual(['quote', 'text']);
    expect(serializeComposerDocument(migrated).text).toBe(
      `${formatQuoteForSend({ text: 'quoted' })}\n\nanswer`,
    );
  });

  it('keeps mentions and message links atomic while serializing desktop-compatible text', () => {
    let document = textComposerDocument('read ');
    document = appendComposerNode(document, mentionComposerNode({
      type: 'file',
      name: 'design notes.md',
      relPath: 'docs/design notes.md',
    }));
    document = appendComposerNode(document, { type: 'text', text: ' then ' });
    document = appendComposerNode(document, sessionLinkComposerNode({
      href: 'cindy://session/s-1?message=m-2',
      label: 'the target message',
      titled: true,
    }));

    expect(serializeComposerDocument(document).text).toBe(
      'read @"docs/design notes.md" then cindy://session/s-1?message=m-2',
    );
    expect(removeComposerNode(document, 1).nodes.map((node) => node.type)).toEqual([
      'text', 'session-link',
    ]);
    expect(mentionComposerNode({ type: 'file', relPath: 'docs/fallback.md' }).label).toBe(
      'docs/fallback.md',
    );
  });

  it('awaits missing message-chip bodies before send serialization', async () => {
    const href = 'cindy://session/session-a?message=message-a';
    const document = {
      version: 1 as const,
      nodes: [
        { type: 'text' as const, text: 'inspect ' },
        sessionLinkComposerNode({ href, label: 'message-a' }),
      ],
    };

    const hydrated = await hydrateComposerMessageReferenceBodies(
      document,
      async () => ({
        label: 'Target message',
        agentText: 'Complete target body',
      }),
    );

    expect(serializeComposerDocument(hydrated).agentReferences).toEqual([
      expect.objectContaining({
        kind: 'message',
        href,
        text: 'Complete target body',
      }),
    ]);
    expect(document.nodes[1]).not.toHaveProperty('agentText');
  });

  it('tracks slash decorations as editable text ranges and invalidates them after edits', () => {
    const document = {
      version: 1 as const,
      nodes: [slashCommandTextNode('compact'), { type: 'text' as const, text: ' now' }],
    };
    const serialized = serializeComposerDocument(document);
    expect(serialized.slashCommandRanges).toEqual([{ start: 0, end: 8 }]);
    expect(serialized.text.slice(0, 8)).toBe('/compact');

    const edited = replaceComposerTextRange(document, 7, 8, [{ type: 'text', text: 'x' }]);
    expect(serializeComposerDocument(edited).slashCommandRanges).toEqual([]);
    expect(serializeComposerDocument(edited).text).toBe('/compacx now');
  });

  it('edits sent runtime slash aliases by their label and resends the wire name', () => {
    const wire = '/cindy-plugin-cindy-github:pr';
    const sent = composerDocumentFromSerializedMessage(`${wire} 跟进`, {
      slashCommandRanges: [{ start: 0, end: wire.length }],
    });
    const { document, aliases } = displayComposerSlashRuntimeAliases(sent);
    expect(composerDocumentProjectedText(document)).toBe('/pr 跟进');

    const edited = replaceComposerTextRange(document, 4, 6, [{ type: 'text', text: '看看' }]);
    expect(serializeComposerDocument(restoreComposerSlashRuntimeAliases(edited, aliases))).toMatchObject({
      text: `${wire} 看看`,
      slashCommandRanges: [{ start: 0, end: wire.length }],
    });
    const retyped = replaceComposerTextRange(document, 1, 3, [{ type: 'text', text: 'help' }]);
    expect(serializeComposerDocument(restoreComposerSlashRuntimeAliases(retyped, aliases)).text)
      .toBe('/help 跟进');
  });

  it('keeps each same-named plugin command on its own wire name when editing', () => {
    const first = '/cindy-plugin-a:pr';
    const second = '/cindy-plugin-b:pr';
    const text = `${first} then ${second}`;
    const sent = composerDocumentFromSerializedMessage(text, {
      slashCommandRanges: [
        { start: 0, end: first.length },
        { start: first.length + 6, end: text.length },
      ],
    });
    const { document, aliases } = displayComposerSlashRuntimeAliases(sent);
    expect(composerDocumentProjectedText(document)).toBe('/pr then /pr');
    expect(serializeComposerDocument(restoreComposerSlashRuntimeAliases(document, aliases)).text).toBe(text);

    const removed = replaceComposerTextRange(document, 0, 3, [{ type: 'text', text: '' }]);
    expect(composerDocumentProjectedText(restoreComposerSlashRuntimeAliases(removed, aliases)))
      .toBe(' then /pr');
  });

  it('serializes long paste atoms with exact presentation ranges', () => {
    let document = textComposerDocument('before ');
    document = appendComposerNode(document, pastedTextComposerNode('first\nsecond'));
    document = appendComposerNode(document, { type: 'text', text: ' after' });
    const serialized = serializeComposerDocument(document);
    expect(serialized.text).toBe('before first\nsecond after');
    expect(serialized.pastedTextRanges).toEqual([{
      start: 7,
      end: 19,
      display: 'Pasted text (2 lines)',
    }]);
    expect(isLongComposerPaste(Array(24).fill('line').join('\n'))).toBe(true);
    expect(isLongComposerPaste('x'.repeat(MOBILE_LONG_PASTE_MAX_CHARS + 1))).toBe(true);
    expect(isLongComposerPaste('short')).toBe(false);
  });

  it('restores quote, pasted-text and slash metadata into one document', () => {
    const quote = formatQuoteForSend({ text: 'quoted' });
    const encoded = `/help before\n\n${quote}\n\nlong\ntext after`;
    const pasteStart = encoded.indexOf('long\ntext');
    const restored = composerDocumentFromSerializedMessage(encoded, {
      quotesEncoded: true,
      pastedTextRanges: [{
        start: pasteStart,
        end: pasteStart + 9,
        display: 'Pasted text (2 lines)',
      }],
      slashCommandRanges: [{ start: 0, end: 5 }],
    });

    expect(restored.nodes.map((node) => node.type)).toEqual([
      'text', 'text', 'quote', 'pasted-text', 'text',
    ]);
    expect(serializeComposerDocument(restored)).toEqual({
      text: encoded,
      quotesEncoded: true,
      agentReferences: [],
      pastedTextRanges: [{
        start: pasteStart,
        end: pasteStart + 9,
        display: 'Pasted text (2 lines)',
      }],
      slashCommandRanges: [{ start: 0, end: 5 }],
    });
  });

  it('restores sent ranges on repeated body text after a CRLF quote', () => {
    const body = '/help payload';
    const quote = formatQuoteForSend({ text: [body, '', body].join('\n') });
    const encoded = [quote, body].join('\n\n');
    const content = encoded.replaceAll('\n', '\r\n');
    const bodyStart = content.length - body.length;
    const restored = composerDocumentFromSerializedMessage(content, {
      quotesEncoded: true,
      pastedTextRanges: [{ start: bodyStart + 6, end: content.length, display: 'Pasted text' }],
      slashCommandRanges: [{ start: bodyStart, end: bodyStart + 5 }],
    });
    const serializedBodyStart = encoded.length - body.length;

    expect(serializeComposerDocument(restored)).toEqual({
      text: encoded,
      quotesEncoded: true,
      agentReferences: [],
      pastedTextRanges: [{ start: serializedBodyStart + 6, end: encoded.length, display: 'Pasted text' }],
      slashCommandRanges: [{ start: serializedBodyStart, end: serializedBodyStart + 5 }],
    });
  });

  it('roundtrips message, conversation and project references while keeping deep-link wire text', () => {
    const messageHref = 'cindy://session/session-a?message=message-a';
    const sessionHref = 'cindy://session/session-b';
    const projectHref = 'cindy://project/%2Frepos%2Fcindy';
    const fullMessage = `Target body ${'x'.repeat(300)}`;
    const document = {
      version: 1 as const,
      nodes: [
        { type: 'text' as const, text: 'inspect ' },
        sessionLinkComposerNode({
          href: messageHref,
          label: 'compact label',
          agentText: fullMessage,
        }),
        { type: 'text' as const, text: ' continue ' },
        sessionLinkComposerNode({
          href: sessionHref,
          label: 'Planning',
          titled: true,
        }),
        { type: 'text' as const, text: ' project ' },
        {
          type: 'mention' as const,
          kind: 'project' as const,
          label: 'Cindy',
          raw: projectHref,
          href: projectHref,
          workingDir: '/stale/path',
        },
      ],
    };

    const serialized = serializeComposerDocument(document);
    expect(serialized.text).toBe(
      `inspect ${messageHref} continue [Planning](${sessionHref}) project ${projectHref}`,
    );
    expect(serialized.agentReferences).toEqual([
      expect.objectContaining({
        kind: 'message',
        href: messageHref,
        text: fullMessage,
      }),
      expect.objectContaining({
        kind: 'session',
        href: sessionHref,
        title: 'Planning',
      }),
      expect.objectContaining({
        kind: 'project',
        href: projectHref,
        name: 'Cindy',
        workingDir: '/repos/cindy',
      }),
    ]);

    const restored = composerDocumentFromSerializedMessage(serialized.text, {
      agentReferences: serialized.agentReferences,
    });
    expect(serializeComposerDocument(restored)).toEqual(serialized);
  });

  it('keeps an older quoted todo as the same structured reference as Desktop and restores it for editing', () => {
    const href = buildTodoReferenceHref('bot-1', 't 1');
    const node = { type: 'mention' as const, kind: 'todo' as const, label: 'Reply [Lizi]', raw: `[Reply \\[Lizi\\]](${href})`, href };
    const serialized = serializeComposerDocument({ version: 1, nodes: [node, { type: 'text', text: ' 改到周五' }] });
    expect(serialized.text).toBe(`[Reply \\[Lizi\\]](${node.href}) 改到周五`);
    expect(serialized.agentReferences).toEqual([expect.objectContaining({
      kind: 'todo', botId: 'bot-1', todoId: 't 1', title: 'Reply [Lizi]', start: 0,
    })]);
    const restored = composerDocumentFromSerializedMessage(serialized.text, { agentReferences: serialized.agentReferences });
    expect(restored.nodes[0]).toMatchObject({ type: 'mention', kind: 'todo', label: 'Reply [Lizi]' });
    expect(serializeComposerDocument(restored)).toEqual(serialized);
    expect(parseStoredComposerDocument({ version: 1, nodes: [node] })?.nodes[0]).toMatchObject({ kind: 'todo' });
    expect(parseStoredComposerDocument({ version: 1, nodes: [{ ...node, href: 'https://example.com' }] })?.nodes).toEqual([]);
  });

  it('keeps unsupported Desktop Plugin references as exact editable wire text', () => {
    const href = 'cindy://plugin-resource/issues/search_issues/ISSUE-1';
    const text = `[Fix login](${href})`;
    const restored = composerDocumentFromSerializedMessage(text, {
      agentReferences: [{
        kind: 'plugin-resource',
        start: 0,
        end: text.length,
        href,
        ghostId: 'issues',
        tool: 'search_issues',
        resourceId: 'ISSUE-1',
        pluginName: 'Issue Tracker',
        label: 'Fix login',
      }],
    });

    expect(composerDocumentProjectedText(restored)).toBe(text);
    expect(serializeComposerDocument(restored)).toMatchObject({
      text,
      agentReferences: [],
    });
  });

  it('replaces projected text without changing the surrounding atom', () => {
    const document = {
      version: 1 as const,
      nodes: [
        { type: 'text' as const, text: 'a' },
        { type: 'quote' as const, quote: { text: 'q' } },
        { type: 'text' as const, text: 'b' },
      ],
    };
    expect(replaceComposerTextRange(document, 0, 1, [{ type: 'text', text: 'x' }]).nodes).toEqual([
      { type: 'text', text: 'x' },
      { type: 'quote', quote: { text: 'q' } },
      { type: 'text', text: 'b' },
    ]);
    expect(replaceComposerTextRange(document, 0, 2, [{ type: 'text', text: 'x' }]).nodes).toEqual([
      { type: 'text', text: 'x' },
      { type: 'quote', quote: { text: 'q' } },
    ]);
  });

  it('preserves quote atoms while voice text appends and clears the whole document explicitly', () => {
    const document = migrateLegacyComposerDraft('hello', [{ text: 'quote' }]);
    expect(reconcileComposerProjectedText(document, 'hello world').nodes.map((node) => node.type)).toEqual([
      'quote', 'text',
    ]);
    expect(reconcileComposerProjectedText(document, '').nodes).toEqual([]);
  });

  it('drops malformed persisted atom fields at the document boundary', () => {
    const restored = parseStoredComposerDocument({
      version: 1,
      nodes: [
        { type: 'mention', kind: 'file', label: 42, raw: '@"a"' },
        { type: 'session-link', href: 'cindy://session/s-1', label: 'session', titled: 'yes' },
        { type: 'pasted-text', text: 'paste', display: false },
        { type: 'quote', quote: { text: 'quote', sourcePath: 'a.ts', startLine: 8, endLine: 3 } },
        { type: 'mention', kind: 'file', label: 'a', raw: '@"a"' },
        { type: 'quote', quote: { text: 'valid', sourcePath: 'a.ts', startLine: 3, endLine: 8 } },
      ],
    });

    expect(restored?.nodes).toEqual([
      { type: 'mention', kind: 'file', label: 'a', raw: '@"a"' },
      { type: 'quote', quote: { text: 'valid', sourcePath: 'a.ts', startLine: 3, endLine: 8 } },
    ]);
  });

  it('skips text sync when only non-projected quote nodes change and keeps send clears accurate', () => {
    const quoteOnly = appendComposerNode(emptyComposerDocument(), { type: 'quote', quote: { text: '原回复' } });
    expect(resolveComposerDraftSyncAction('', quoteOnly, false)).toEqual({ kind: 'none' });
    expect(resolveComposerDraftSyncAction('', quoteOnly, true)).toEqual({ kind: 'none' });

    const textWithQuote = appendComposerNode(textComposerDocument('你好'), { type: 'quote', quote: { text: '原回复' } });
    expect(resolveComposerDraftSyncAction('你好', textWithQuote, false)).toEqual({ kind: 'none' });
    expect(resolveComposerDraftSyncAction('你好', textComposerDocument('你好'), false)).toEqual({ kind: 'none' });

    const edited = appendComposerNode(quoteOnly, { type: 'text', text: '继续问' });
    expect(resolveComposerDraftSyncAction('', edited, false)).toEqual({ kind: 'syncText', text: '继续问' });
    expect(resolveComposerDraftSyncAction('继续问', quoteOnly, false)).toEqual({ kind: 'syncText', text: '' });

    expect(resolveComposerDraftSyncAction('继续问', emptyComposerDocument(), true)).toEqual({ kind: 'clear', reason: 'sent' });
    expect(resolveComposerDraftSyncAction('', emptyComposerDocument(), true)).toEqual({ kind: 'clear', reason: 'sent' });
    expect(resolveComposerDraftSyncAction('/goal test', quoteOnly, true)).toEqual({ kind: 'clear', reason: 'sent' });
  });

  it('preserves rich atoms on identical remote draft text and keeps local quotes when hydrating text', () => {
    const quote = { text: '选中片段' };
    const messageLink = sessionLinkComposerNode({
      href: 'cindy://session/s-1?message=m-1',
      label: '原消息',
      titled: true,
      agentText: '原消息正文',
    });
    const richDoc: ComposerDocument = {
      version: 1,
      nodes: [
        { type: 'quote', quote },
        messageLink,
        { type: 'text', text: '你好' },
      ],
    };
    const projected = composerDocumentProjectedText(richDoc);
    expect(applyRemoteSyncedDraftText(richDoc, projected)).toBe(richDoc);

    const quoteOnly: ComposerDocument = { version: 1, nodes: [{ type: 'quote', quote }] };
    expect(applyRemoteSyncedDraftText(quoteOnly, '')).toBe(quoteOnly);
    expect(applyRemoteSyncedDraftText(quoteOnly, '   ')).toBe(quoteOnly);
    expect(applyRemoteSyncedDraftText(quoteOnly, '电脑端已有草稿')).toEqual({
      version: 1,
      nodes: [{ type: 'quote', quote }, { type: 'text', text: '电脑端已有草稿' }],
    });

    const quoteWithWhitespace: ComposerDocument = {
      version: 1,
      nodes: [{ type: 'quote', quote }, { type: 'text', text: '   ' }],
    };
    expect(applyRemoteSyncedDraftText(quoteWithWhitespace, '')).toBe(quoteWithWhitespace);
    expect(applyRemoteSyncedDraftText(quoteWithWhitespace, '电脑端已有草稿')).toEqual({
      version: 1,
      nodes: [{ type: 'quote', quote }, { type: 'text', text: '电脑端已有草稿' }],
    });

    expect(applyRemoteSyncedDraftText(richDoc, '来自另一台设备')).toEqual(
      textComposerDocument('来自另一台设备'),
    );
    expect(applyRemoteSyncedDraftText(richDoc, '')).toEqual(emptyComposerDocument());
  });
});
