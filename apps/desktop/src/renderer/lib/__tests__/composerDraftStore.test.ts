import { describe, expect, it, vi } from 'vitest';
import type { JSONContent } from '@tiptap/core';

import type { AttachedFile } from '@/lib/fileTypes';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import { createComposerDraftSaveScheduler } from '@/lib/composerDraftSaveScheduler';
import {
  appendBrowserCommentToDraft,
  appendQuoteToDraft,
  captureDraftDiscardToken,
  clearDraft,
  clearComposerVoiceDictation,
  clearDraftAndNotify,
  discardDraft,
  discardDraftTree,
  draftHasContent,
  flushComposerDraftPersistence,
  getAllDraftAttachmentUrls,
  getDraft,
  getDraftPresence,
  getComposerDraftSessionIds,
  getOrCreateRemoteOptimisticTransitionCheckpoint,
  hasComposerVoiceDictation,
  isDraftDiscardTokenCurrent,
  markComposerVoiceDictation,
  mergeIncomingAttachments,
  moveDraftToSession,
  plainTextToTiptapDoc,
  quickStartTextToTiptapDoc,
  removeRemoteOptimisticDraftFragment,
  restoreRemoteOptimisticDraft,
  saveDraft,
  saveComposerTextAfterAsyncTransition,
  setComposerDraftOwner,
  setDraftPermissionOverride,
  setBotGroupThreadAttachmentUrls,
  setBotGroupOutboxAttachmentUrls,
  setRemoteOptimisticAttachmentUrls,
  subscribeDraft,
  subscribeDraftPresence,
  subscribeAllDraftPresence,
  tiptapDocHasContent,
  type ComposerDraft,
} from '@/lib/composerDraftStore';
import { removePersistedComposerDraft } from '@/lib/composerDraftPersistence';
import { appendMcpAppComposerAttachment } from '@/lib/mcpAppComposerAttachment';
import { remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';

const emptyDoc: JSONContent = { type: 'doc', content: [{ type: 'paragraph' }] };

it('appends a local MCP attachment without replacing the existing draft', () => {
  const key = 'mcp-composer-attachment';
  const existing = {
    text: plainTextToTiptapDoc('/cindy:cindy-plugin-creator make a page'),
    attachments: [attachment('existing')],
    quotes: [],
    browserComments: [],
    builtInSkillIntent: { name: 'cindy-plugin-creator', commandName: 'cindy:cindy-plugin-creator' },
    pendingGhostId: 'plugin-1',
    focusAtEnd: true,
  } satisfies ComposerDraft;
  const added = {
    id: 'mcp-1', name: 'notes.txt', path: '/cache/notes.txt', ext: '.txt', size: 5,
    category: 'text' as const, mimeType: 'text/plain',
  };
  saveDraft(key, existing);
  appendMcpAppComposerAttachment(key, added);
  expect(getDraft(key)).toEqual({ ...existing, attachments: [...existing.attachments, added] });
  appendMcpAppComposerAttachment(key, added);
  expect(getDraft(key)?.attachments).toHaveLength(2);
  clearDraft(key);
});

it('keeps the creator skill intent and pending plugin when a browser comment is appended', () => {
  const key = 'browser-comment-keeps-draft-markers';
  const intent = { name: 'cindy-plugin-creator', commandName: 'cindy:cindy-plugin-creator' };
  const text = plainTextToTiptapDoc('/cindy:cindy-plugin-creator make a page');
  saveDraft(key, { text, attachments: [], builtInSkillIntent: intent, pendingGhostId: 'plugin-1' });
  appendBrowserCommentToDraft(key, browserComment('comment-a', 1));
  appendBrowserCommentToDraft(key, browserComment('comment-b', 2));
  expect(getDraft(key)).toMatchObject({ text, builtInSkillIntent: intent, pendingGhostId: 'plugin-1' });
  expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual(['comment-a', 'comment-b']);
  clearDraft(key);
});

it('keeps a group reply quote, topic title, mentions and an edit in progress when a browser comment is appended', () => {
  const key = 'bot-group:browser-comment';
  const groupFields = {
    botGroupQuote: {
      messageId: 'message-1',
      authorName: 'Leo',
      authorKind: 'user' as const,
      excerpt: 'original message',
      attachmentCount: 0,
      attachmentName: null,
      sequence: 7,
    },
    botGroupTopicTitle: 'Release notes',
    botGroupMentions: [{ botId: 'mimi', label: 'Mimi', start: 0 }],
    botGroupEdit: {
      clientId: 'edit-1',
      source: { groupId: 'browser-comment', clientId: 'message-2', revision: 3 },
      signature: 'signature-1',
    },
  };
  saveDraft(key, { text: plainTextToTiptapDoc('@Mimi please check'), attachments: [], ...groupFields });
  appendBrowserCommentToDraft(key, browserComment('comment-a', 1));
  expect(getDraft(key)).toMatchObject(groupFields);
  expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual(['comment-a']);
  clearDraft(key);
});

it('retains a built-in draft intent through body edits and releases it when the command changes', () => {
  const key = 'builtin-creator-intent';
  const intent = { name: 'cindy-plugin-creator', commandName: 'cindy:cindy-plugin-creator' };
  saveDraft(key, { text: plainTextToTiptapDoc('/cindy:cindy-plugin-creator Create a plugin'), attachments: [], builtInSkillIntent: intent });
  saveDraft(key, { text: plainTextToTiptapDoc('/cindy:cindy-plugin-creator Create a calendar plugin'), attachments: [] }, { silent: true });
  expect(getDraft(key)?.builtInSkillIntent).toEqual(intent);
  saveDraft(key, { text: plainTextToTiptapDoc('/custom Create a calendar plugin'), attachments: [] }, { silent: true });
  expect(getDraft(key)?.builtInSkillIntent).toBeUndefined();
  clearDraft(key);
});
const whitespaceDoc: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: '   ' }] }],
};
const textDoc: JSONContent = {
  type: 'doc',
  content: [{ type: 'paragraph', content: [{ type: 'text', text: 'hello' }] }],
};
const mentionDoc: JSONContent = {
  type: 'doc',
  content: [
    {
      type: 'paragraph',
      content: [{ type: 'mentionChip', attrs: { kind: 'file', path: 'a.ts' } }],
    },
  ],
};

const textSequenceDoc = (...values: string[]): JSONContent => ({
  type: 'doc',
  content: values.map((text) => ({
    type: 'paragraph',
    content: [{ type: 'text', text }],
  })),
});

const recoveredTextDoc = (
  recoveredValues: readonly string[],
  tailValues: readonly string[] = [],
): JSONContent => ({
  type: 'doc',
  content: [
    ...recoveredValues.flatMap((text) => [
      textSequenceDoc(text).content![0],
      { type: 'paragraph' },
    ]),
    ...(tailValues.length > 0
      ? tailValues.map((text) => textSequenceDoc(text).content![0])
      : [{ type: 'paragraph' }]),
  ],
});

const bulletListDoc = (text: string): JSONContent => ({
  type: 'doc',
  content: [
    {
      type: 'bulletList',
      content: [
        {
          type: 'listItem',
          content: [{ type: 'paragraph', content: [{ type: 'text', text }] }],
        },
      ],
    },
  ],
});

const attachment = (id: string): AttachedFile => ({
  id,
  name: `${id}.png`,
  path: `/tmp/${id}.png`,
  ext: '.png',
  size: 1,
  category: 'image',
  mimeType: 'image/png',
});
const fakeAttachment = attachment('att-1');

const browserComment = (id: string, markerNumber: number): BrowserCommentDraftItem => ({
  id,
  markerNumber,
  pageUrl: `https://example.com/${id}`,
  target: {
    kind: 'element',
    point: { x: markerNumber, y: markerNumber },
    viewport: { width: 100, height: 100 },
    region: null,
    selectedText: null,
    immediate: false,
    targetTag: 'button',
    targetLabel: id,
    targetRole: 'button',
    targetSelector: `#${id}`,
    targetPath: `html > body > #${id}`,
    nearbyText: id,
    themeVariant: 'light',
    designBaseline: null,
    markerNumber,
  },
  comment: id,
  screenshot: attachment(`${id}-shot`),
});

const draft = (over: Partial<ComposerDraft>): ComposerDraft => ({
  text: null,
  attachments: [],
  ...over,
});

describe('draftHasContent', () => {
  it('treats undefined / empty / whitespace-only as no content', () => {
    expect(draftHasContent(undefined)).toBe(false);
    expect(draftHasContent(draft({ text: null }))).toBe(false);
    expect(draftHasContent(draft({ text: emptyDoc }))).toBe(false);
    expect(draftHasContent(draft({ text: whitespaceDoc }))).toBe(false);
  });

  it('counts real text as content', () => {
    expect(draftHasContent(draft({ text: textDoc }))).toBe(true);
  });

  it('counts a mentionChip node as content (mirrors isEditorEmpty)', () => {
    expect(draftHasContent(draft({ text: mentionDoc }))).toBe(true);
  });

  it('counts attachments alone (no text) as content', () => {
    expect(draftHasContent(draft({ text: emptyDoc, attachments: [fakeAttachment] }))).toBe(true);
  });

  it('counts an inline composer quote as content', () => {
    expect(
      draftHasContent(
        draft({
          text: {
            type: 'doc',
            content: [
              {
                type: 'paragraph',
                content: [{ type: 'composerQuote', attrs: { text: 'quoted' } }],
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });

  it('counts an empty structured list item as content', () => {
    expect(
      draftHasContent(
        draft({
          text: {
            type: 'doc',
            content: [
              {
                type: 'bulletList',
                content: [{ type: 'listItem', content: [{ type: 'paragraph' }] }],
              },
            ],
          },
        }),
      ),
    ).toBe(true);
  });
});

describe('owner isolation', () => {
  it('reports draft identifiers without leaking another owner or emitting per keystroke', () => {
    setComposerDraftOwner('archive-owner');
    const listener = vi.fn(); const unsubscribe = subscribeAllDraftPresence(listener);
    try {
      saveDraft('archive-draft', draft({ text: textDoc }));
      saveDraft('archive-draft', draft({ text: plainTextToTiptapDoc('more text') }));
      expect(getComposerDraftSessionIds()).toEqual(['archive-draft']);
      expect(listener).toHaveBeenCalledTimes(1);
      setComposerDraftOwner('archive-other-owner');
      expect(getComposerDraftSessionIds()).toEqual([]);
      setComposerDraftOwner('archive-owner');
      clearDraft('archive-draft');
      expect(getComposerDraftSessionIds()).toEqual([]);
      expect(listener).toHaveBeenCalledTimes(2);
    } finally { unsubscribe(); clearDraft('archive-draft'); setComposerDraftOwner(null); }
  });
  it('keeps a New Maker permission override with its draft until send or discard', () => {
    const key = '__new_maker_draft__';
    setComposerDraftOwner('owner-a');
    try {
      setDraftPermissionOverride(key, 'auto');
      expect(getDraftPresence(key)).toBe(false);
      saveDraft(key, draft({ text: textDoc }), { silent: true });
      expect(getDraft(key)?.permissionModeOverride).toBe('auto');

      setComposerDraftOwner('local-v1');
      expect(getDraft(key)).toBeUndefined();

      setComposerDraftOwner('owner-a');
      expect(getDraft(key)).toMatchObject({ text: textDoc, permissionModeOverride: 'auto' });
      clearDraftAndNotify(key);
      saveDraft(key, draft({ text: textDoc }));
      expect(getDraft(key)?.permissionModeOverride).toBeUndefined();
      setDraftPermissionOverride(key, 'auto');
      discardDraft(key);
      expect(getDraft(key)).toBeUndefined();
    } finally {
      setComposerDraftOwner('owner-a');
      clearDraft(key);
      setComposerDraftOwner(null);
    }
  });

  it('keeps the New Maker permission override on the local draft after its text moves to another device', () => {
    const key = '__new_maker_draft__';
    const remoteKey = '__new_maker_draft__:remote:mac-a';
    setComposerDraftOwner('owner-a');
    try {
      saveDraft(key, draft({ text: textDoc, pendingGhostId: 'plugin-1' }), { silent: true });
      setDraftPermissionOverride(key, 'auto');

      expect(moveDraftToSession(key, remoteKey, textDoc)).toBe(true);

      expect(getDraft(remoteKey)).toMatchObject({ text: textDoc, pendingGhostId: 'plugin-1' });
      expect(getDraft(key)?.text ?? null).toBeNull();
      expect(getDraft(key)?.permissionModeOverride).toBe('auto');
    } finally {
      clearDraft(key);
      clearDraft(remoteKey);
      setComposerDraftOwner(null);
    }
  });

  it('reports staged paths only to the attached host and marks overflowing protection as incomplete', () => {
    const reportDraftUrls = vi.fn();
    const previous = Object.getOwnPropertyDescriptor(globalThis, 'window');
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: { electronAPI: { hostClientMode: true, cindyMediaStorage: { reportDraftUrls } } },
    });
    const key = 'synthetic-stage';
    try {
      setComposerDraftOwner('attached');
      saveDraft(key, draft({ attachments: [
        { ...attachment('first'), path: '/cache/file.cmd.bin', remoteStagedPath: '/cache/other.cmd.bin' },
        { ...attachment('second'), path: '/private/original.png' },
      ] }));
      const last = () => reportDraftUrls.mock.calls.at(-1)?.[0] as string[];
      expect(last()).toEqual(expect.arrayContaining(['/cache/file.cmd.bin', '/cache/other.cmd.bin']));
      expect(last()).not.toContain('/private/original.png');
      setBotGroupOutboxAttachmentUrls([], [{ ...attachment('outbox'), path: '/cache/send.bin' }]);
      setBotGroupThreadAttachmentUrls([], [{ ...attachment('thread'), remoteStagedPath: '/cache/reply.bin' }]);
      expect(last()).toEqual(expect.arrayContaining(['/cache/send.bin', '/cache/reply.bin']));
      expect(getAllDraftAttachmentUrls().some(url => url.endsWith('.bin'))).toBe(false);
      setBotGroupOutboxAttachmentUrls([]);
      expect(last()).not.toContain('/cache/send.bin');
      expect(last()).toContain('/cache/reply.bin');
      setRemoteOptimisticAttachmentUrls(Array.from({ length: 1001 }, (_, i) => 'xdt-image://s/' + i));
      expect(last()).toEqual(['attachment-inventory:incomplete']);
      setRemoteOptimisticAttachmentUrls([]);
      expect(last()).toContain('/cache/file.cmd.bin');
      clearDraft(key);
      expect(last()).not.toContain('/cache/file.cmd.bin');
    } finally {
      setBotGroupOutboxAttachmentUrls([]);
      setBotGroupThreadAttachmentUrls([]);
      setRemoteOptimisticAttachmentUrls([]);
      clearDraft(key);
      setComposerDraftOwner(null);
      if (previous) Object.defineProperty(globalThis, 'window', previous);
      else Reflect.deleteProperty(globalThis, 'window');
    }
  });

  it('merges current-owner draft URLs with pending remote attachment URLs', () => {
    const key = 'session-draft-live-media';
    const otherOwnerKey = 'session-other-owner-draft';
    const sharedUrl = 'cindy-media://blobs/shared.png';
    const sharedSourceUrl = 'cindy-media://blobs/shared-source.png';
    const commentUrl = 'cindy-media://blobs/comment.png';
    const commentSourceUrl = 'cindy-media://blobs/comment-source.png';
    const pendingUrl = 'cindy-media://blobs/pending.png';
    const threadUrl = 'cindy-media://blobs/held-thread.png';
    const reportDraftUrls = vi.fn();
    const previousWindow = globalThis.window;
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      value: {
        electronAPI: {
          cindyMediaStorage: { reportDraftUrls },
        },
      },
    });
    try {
      setComposerDraftOwner('owner-a');
      const comment = browserComment('draft-live-comment', 1);
      comment.screenshot = {
        ...comment.screenshot,
        url: commentUrl,
        annotationSourceUrl: commentSourceUrl,
      };
      saveDraft(
        key,
        draft({
          attachments: [
            {
              ...attachment('draft-live-media'),
              url: sharedUrl,
              annotationSourceUrl: sharedSourceUrl,
            },
          ],
          browserComments: [comment],
        }),
      );
      setRemoteOptimisticAttachmentUrls([pendingUrl, pendingUrl]);
      setBotGroupThreadAttachmentUrls([threadUrl]);

      const expectedUrls = [pendingUrl, sharedUrl, sharedSourceUrl, commentUrl, commentSourceUrl];
      expect(getAllDraftAttachmentUrls().sort()).toEqual([...expectedUrls, threadUrl].sort());
      expect(reportDraftUrls).toHaveBeenLastCalledWith(expect.arrayContaining([...expectedUrls, threadUrl]));

      setComposerDraftOwner('owner-b');
      saveDraft(otherOwnerKey, draft({ text: textDoc }));
      expect(getAllDraftAttachmentUrls().sort()).toEqual(expectedUrls.sort());
      expect(reportDraftUrls).toHaveBeenLastCalledWith(expect.arrayContaining(expectedUrls));
    } finally {
      setRemoteOptimisticAttachmentUrls([]);
      setBotGroupThreadAttachmentUrls([]);
      setComposerDraftOwner('owner-b');
      clearDraft(otherOwnerKey);
      setComposerDraftOwner('owner-a');
      clearDraft(key);
      setComposerDraftOwner(null);
      if (previousWindow === undefined) {
        Reflect.deleteProperty(globalThis, 'window');
      } else {
        Object.defineProperty(globalThis, 'window', {
          configurable: true,
          value: previousWindow,
        });
      }
    }
  });
});

describe('voice dictation marker', () => {
  it('is owner scoped and resets when the draft is cleared, sent or emptied', () => {
    setComposerDraftOwner('voice-owner-a');
    try {
      markComposerVoiceDictation('voice-session');
      expect(hasComposerVoiceDictation('voice-session')).toBe(true);
      expect(hasComposerVoiceDictation('other-session')).toBe(false);
      setComposerDraftOwner('voice-owner-b');
      expect(hasComposerVoiceDictation('voice-session')).toBe(false);
      setComposerDraftOwner('voice-owner-a');
      clearDraft('voice-session');
      expect(hasComposerVoiceDictation('voice-session')).toBe(false);
      markComposerVoiceDictation('voice-session');
      clearDraftAndNotify('voice-session');
      expect(hasComposerVoiceDictation('voice-session')).toBe(false);
      markComposerVoiceDictation('voice-session');
      clearComposerVoiceDictation('voice-session');
      expect(hasComposerVoiceDictation('voice-session')).toBe(false);
      markComposerVoiceDictation(undefined);
      expect(hasComposerVoiceDictation(undefined)).toBe(false);
    } finally {
      clearComposerVoiceDictation('voice-session');
      setComposerDraftOwner(null);
    }
  });

  it('restores the marker with a failed dictated first message and only adds it', () => {
    try {
      restoreRemoteOptimisticDraft('voice-restore-dictated', {
        clientId: 'first-dictated', text: plainTextToTiptapDoc('spoken first message'),
        attachments: [], browserComments: [], voiceDictation: true,
      });
      expect(hasComposerVoiceDictation('voice-restore-dictated')).toBe(true);

      restoreRemoteOptimisticDraft('voice-restore-typed', {
        clientId: 'first-typed', text: plainTextToTiptapDoc('typed first message'),
        attachments: [], browserComments: [],
      });
      expect(hasComposerVoiceDictation('voice-restore-typed')).toBe(false);

      markComposerVoiceDictation('voice-restore-kept');
      restoreRemoteOptimisticDraft('voice-restore-kept', {
        clientId: 'first-typed-kept', text: plainTextToTiptapDoc('typed first message'),
        attachments: [], browserComments: [],
      });
      expect(hasComposerVoiceDictation('voice-restore-kept')).toBe(true);
    } finally {
      for (const key of ['voice-restore-dictated', 'voice-restore-typed', 'voice-restore-kept']) clearDraft(key);
    }
  });
});

describe('draft discard lifecycle', () => {
  it('discards a group draft tree without touching a sibling scope or another owner', () => {
    const root = 'bot-group:discard-tree';
    const child = `${root}:thread:root`;
    const pending = `${root}:thread:empty-picker`;
    const sibling = `${root}-other:thread:root`;
    const url = 'cindy-media://blobs/discarded-thread.png';
    setComposerDraftOwner('tree-owner-a');
    saveDraft(root, draft({ text: textDoc }));
    saveDraft(child, draft({ attachments: [{ ...attachment('tree-photo'), url }] }));
    saveDraft(sibling, draft({ text: textDoc }));
    const childToken = captureDraftDiscardToken(child);
    const pendingToken = captureDraftDiscardToken(pending);
    setComposerDraftOwner('tree-owner-b');
    saveDraft(child, draft({ text: textDoc }));
    setComposerDraftOwner('tree-owner-a');
    try {
      discardDraftTree(root);
      expect(getDraft(root)).toBeUndefined();
      expect(getDraft(child)).toBeUndefined();
      expect(isDraftDiscardTokenCurrent(childToken)).toBe(false);
      expect(isDraftDiscardTokenCurrent(pendingToken)).toBe(false);
      expect(getAllDraftAttachmentUrls()).not.toContain(url);
      expect(getDraft(sibling)?.text).toEqual(textDoc);
      setComposerDraftOwner('tree-owner-b');
      expect(getDraft(child)?.text).toEqual(textDoc);
    } finally {
      clearDraft(child);
      setComposerDraftOwner('tree-owner-a');
      discardDraftTree(root);
      clearDraft(sibling);
      setComposerDraftOwner(null);
    }
  });

  it('invalidates async work only for explicit discard and not an ordinary clear', () => {
    const key = 'session-draft-discard-generation';
    const beforeClear = captureDraftDiscardToken(key);
    clearDraft(key);
    expect(isDraftDiscardTokenCurrent(beforeClear)).toBe(true);

    saveDraft(key, draft({ text: textDoc }));
    const beforeDiscard = captureDraftDiscardToken(key);
    const notifiedDrafts: Array<ComposerDraft | undefined> = [];
    const unsubscribe = subscribeDraft(key, () => notifiedDrafts.push(getDraft(key)));
    discardDraft(key);
    unsubscribe();

    expect(isDraftDiscardTokenCurrent(beforeDiscard)).toBe(false);
    expect(notifiedDrafts).toEqual([{ text: null, attachments: [] }]);
    expect(getDraft(key)).toBeUndefined();
  });
});

describe('remote optimistic draft recovery', () => {
  it('restores the leading built-in identity along with failed message text', () => {
    const key = 'creator-retry';
    const intent = { name: 'cindy-plugin-creator', commandName: 'cindy-plugin-creator' };
    restoreRemoteOptimisticDraft(key, {
      clientId: 'creator-first', text: plainTextToTiptapDoc('/cindy-plugin-creator Make a plugin'),
      attachments: [], browserComments: [], builtInSkillIntent: intent,
    });
    restoreRemoteOptimisticDraft(key, {
      clientId: 'later-message', text: plainTextToTiptapDoc('/learn Also add a panel'),
      attachments: [], browserComments: [], builtInSkillIntent: { name: 'learn', commandName: 'learn' },
    });
    expect(getDraft(key)?.builtInSkillIntent).toEqual(intent);
    expect(getDraft(key)?.text?.content?.[0]).toEqual(
      plainTextToTiptapDoc('/cindy-plugin-creator Make a plugin').content![0],
    );
    clearDraft(key);
  });

  it('restores literalText with failed message text and drops it when edited', () => {
    const key = 'literal-retry';
    restoreRemoteOptimisticDraft(key, {
      clientId: 'literal-first', text: plainTextToTiptapDoc('/compact explain this command'),
      attachments: [], browserComments: [], literalText: true,
    });
    expect(getDraft(key)?.literalText).toBe(true);
    saveDraft(key, { text: plainTextToTiptapDoc('/compact explain this command'), attachments: [] }, { silent: true });
    expect(getDraft(key)?.literalText).toBe(true);
    saveDraft(key, { text: plainTextToTiptapDoc('/compact'), attachments: [] }, { silent: true });
    expect(getDraft(key)?.literalText).toBeUndefined();
    clearDraft(key);
  });

  it('removes a sent prefix while preserving newer composer input', () => {
    const current = {
      text: recoveredTextDoc(['sent'], ['newer']),
      attachments: [attachment('sent-file'), attachment('newer-file')],
      browserComments: [browserComment('sent-comment', 1), browserComment('newer-comment', 2)],
    };
    const next = removeRemoteOptimisticDraftFragment(current, {
      text: textSequenceDoc('sent'),
      attachments: [attachment('sent-file')],
      browserComments: [browserComment('sent-comment', 1)],
    });

    expect(next.text).toEqual(recoveredTextDoc([], ['newer']));
    expect(next.attachments.map((file) => file.id)).toEqual(['newer-file']);
    expect(next.browserComments.map((comment) => comment.id)).toEqual(['newer-comment']);
  });

  it('does not erase text when the user edited the sent prefix', () => {
    const current = {
      text: textSequenceDoc('sent edited'),
      attachments: [attachment('sent-file'), attachment('newer-file')],
      browserComments: [],
    };
    const next = removeRemoteOptimisticDraftFragment(current, {
      text: textSequenceDoc('sent'),
      attachments: [attachment('sent-file')],
      browserComments: [],
    });

    expect(next.text).toEqual(current.text);
    expect(next.attachments.map((file) => file.id)).toEqual(['newer-file']);
  });

  it('keeps an attachment edited in place while the deferred send settles', () => {
    const edited = { ...attachment('sent-file'), name: 'renamed.png', path: '/tmp/renamed.png' };
    const next = removeRemoteOptimisticDraftFragment(
      {
        text: recoveredTextDoc([], ['newer']),
        attachments: [edited, attachment('newer-file')],
        browserComments: [],
      },
      {
        text: textSequenceDoc('sent'),
        attachments: [attachment('sent-file')],
        browserComments: [],
      },
    );

    expect(next.attachments).toEqual([edited, attachment('newer-file')]);
  });

  it('restores text, attachments, and browser comments in FIFO order before newer input', () => {
    const key = 'session-remote-recovery-fifo';
    const attachmentA = attachment('attachment-a');
    const attachmentB = attachment('attachment-b');
    const attachmentC = attachment('attachment-c');
    const commentA = browserComment('comment-a', 1);
    const commentB = browserComment('comment-b', 2);
    const commentC = browserComment('comment-c', 3);
    saveDraft(
      key,
      draft({
        text: textSequenceDoc('C'),
        attachments: [attachmentC],
        browserComments: [commentC],
      }),
      { silent: true },
    );

    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [attachmentA],
      browserComments: [commentA],
    });
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: textSequenceDoc('B'),
      attachments: [attachmentB],
      browserComments: [commentB],
    });

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A', 'B'], ['C']));
    expect(getDraft(key)?.attachments.map((file) => file.id)).toEqual([
      'attachment-a',
      'attachment-b',
      'attachment-c',
    ]);
    expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual([
      'comment-a',
      'comment-b',
      'comment-c',
    ]);
    clearDraft(key);
  });

  it('keeps a data-owner boundary recovery batch cumulative when live state is not updated', () => {
    const key = 'session-remote-recovery-owner-boundary-batch';
    const attachmentA = attachment('attachment-a');
    const attachmentB = attachment('attachment-b');
    const attachmentC = attachment('attachment-c');
    const commentA = browserComment('comment-a', 1);
    const commentB = browserComment('comment-b', 2);
    const commentC = browserComment('comment-c', 3);
    const recoveryBatch = {};
    const staleLiveTail = {
      text: textSequenceDoc('C'),
      attachments: [attachmentC],
      browserComments: [commentC],
    };

    restoreRemoteOptimisticDraft(
      key,
      {
        clientId: 'client-a',
        text: textSequenceDoc('A'),
        attachments: [attachmentA],
        browserComments: [commentA],
      },
      staleLiveTail,
      { recoveryBatch },
    );
    restoreRemoteOptimisticDraft(
      key,
      {
        clientId: 'client-b',
        text: textSequenceDoc('B'),
        attachments: [attachmentB],
        browserComments: [commentB],
      },
      staleLiveTail,
      { recoveryBatch },
    );

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A', 'B'], ['C']));
    expect(getDraft(key)?.attachments.map((file) => file.id)).toEqual([
      'attachment-a',
      'attachment-b',
      'attachment-c',
    ]);
    expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual([
      'comment-a',
      'comment-b',
      'comment-c',
    ]);
    clearDraft(key);
  });

  it('keeps consecutive compatible list fragments in FIFO order', () => {
    const key = 'session-remote-recovery-list-fifo';
    saveDraft(key, draft({ text: bulletListDoc('C') }), { silent: true });

    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: bulletListDoc('A'),
      attachments: [],
      browserComments: [],
    });
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: bulletListDoc('B'),
      attachments: [],
      browserComments: [],
    });

    expect(getDraft(key)?.text?.content).toEqual([
      bulletListDoc('A').content![0],
      { type: 'paragraph' },
      bulletListDoc('B').content![0],
      { type: 'paragraph' },
      bulletListDoc('C').content![0],
    ]);
    clearDraft(key);
  });

  it('keeps each recovery cursor independent when one draft domain changes', () => {
    const key = 'session-remote-recovery-independent-cursors';
    const attachmentA = attachment('attachment-a');
    const attachmentB = attachment('attachment-b');
    const attachmentC = attachment('attachment-c');
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [attachmentA],
      browserComments: [],
    });
    saveDraft(
      key,
      draft({
        text: recoveredTextDoc(['A'], ['C']),
        attachments: [attachmentC],
      }),
      { silent: true },
    );

    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: textSequenceDoc('B'),
      attachments: [attachmentB],
      browserComments: [],
    });

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A', 'B'], ['C']));
    expect(getDraft(key)?.attachments.map((file) => file.id)).toEqual([
      'attachment-b',
      'attachment-c',
    ]);
    clearDraft(key);
  });

  it('keeps FIFO recovery after incremental quote and browser comment appends', () => {
    const key = 'session-remote-recovery-incremental-appends';
    const commentA = browserComment('comment-a', 1);
    const commentB = browserComment('comment-b', 2);
    const commentC = browserComment('comment-c', 3);
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [],
      browserComments: [commentA],
    });

    appendQuoteToDraft(key, { text: 'C quote' });
    appendBrowserCommentToDraft(key, commentC);
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: textSequenceDoc('B'),
      attachments: [],
      browserComments: [commentB],
    });

    expect(getDraft(key)?.text?.content).toEqual([
      textSequenceDoc('A').content![0],
      { type: 'paragraph' },
      textSequenceDoc('B').content![0],
      { type: 'paragraph' },
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerQuote',
            attrs: {
              text: 'C quote',
              sourcePath: null,
              startLine: null,
              endLine: null,
            },
          },
        ],
      },
    ]);
    expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual([
      'comment-a',
      'comment-b',
      'comment-c',
    ]);
    clearDraft(key);
  });

  it('preserves recoveries when the same async editor transition reruns while voice settles', () => {
    const key = 'session-remote-recovery-async-transition';
    const attachmentA = attachment('attachment-a');
    const attachmentB = attachment('attachment-b');
    const attachmentC = attachment('attachment-c');
    const commentA = browserComment('comment-a', 1);
    const commentB = browserComment('comment-b', 2);
    const commentC = browserComment('comment-c', 3);
    saveDraft(
      key,
      draft({
        text: textSequenceDoc('C'),
        attachments: [attachmentC],
        browserComments: [commentC],
      }),
      { silent: true },
    );
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [attachmentA],
      browserComments: [commentA],
    });
    const transition = getOrCreateRemoteOptimisticTransitionCheckpoint(null, key);
    const delayedEditorSnapshot = getDraft(key)?.text ?? null;

    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: textSequenceDoc('B'),
      attachments: [attachmentB],
      browserComments: [commentB],
    });
    const repeatedTransition = getOrCreateRemoteOptimisticTransitionCheckpoint(transition, key);
    expect(repeatedTransition).toBe(transition);
    saveComposerTextAfterAsyncTransition(key, delayedEditorSnapshot, repeatedTransition.checkpoint);

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A', 'B'], ['C']));
    expect(getDraft(key)?.attachments.map((file) => file.id)).toEqual([
      'attachment-a',
      'attachment-b',
      'attachment-c',
    ]);
    expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual([
      'comment-a',
      'comment-b',
      'comment-c',
    ]);
    clearDraft(key);
  });

  it('ignores a duplicate clientId', () => {
    const key = 'session-remote-recovery-idempotent';
    const fragment = {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [attachment('attachment-a')],
      browserComments: [browserComment('comment-a', 1)],
    };

    restoreRemoteOptimisticDraft(key, fragment);
    restoreRemoteOptimisticDraft(key, fragment);

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A']));
    expect(getDraft(key)?.attachments.map((file) => file.id)).toEqual(['attachment-a']);
    expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual(['comment-a']);
    clearDraft(key);
  });

  it('keeps the recovery cursor when the user adds newer input between failures', () => {
    const key = 'session-remote-recovery-live-input';
    const attachmentA = attachment('attachment-a');
    const attachmentB = attachment('attachment-b');
    const attachmentC = attachment('attachment-c');
    const commentA = browserComment('comment-a', 1);
    const commentB = browserComment('comment-b', 2);
    const commentC = browserComment('comment-c', 3);

    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [attachmentA],
      browserComments: [commentA],
    });
    saveDraft(
      key,
      draft({
        text: recoveredTextDoc(['A'], ['C']),
        attachments: [attachmentA, attachmentC],
        browserComments: [commentA, commentC],
      }),
      { silent: true },
    );
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: textSequenceDoc('B'),
      attachments: [attachmentB],
      browserComments: [commentB],
    });

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A', 'B'], ['C']));
    expect(getDraft(key)?.attachments.map((file) => file.id)).toEqual([
      'attachment-a',
      'attachment-b',
      'attachment-c',
    ]);
    expect(getDraft(key)?.browserComments?.map((comment) => comment.id)).toEqual([
      'comment-a',
      'comment-b',
      'comment-c',
    ]);
    clearDraft(key);
  });

  it('treats an explicit empty live override as authoritative over a stale saved draft', () => {
    const key = 'session-remote-recovery-live-empty';
    saveDraft(key, draft({ text: textSequenceDoc('stale') }), { silent: true });

    restoreRemoteOptimisticDraft(
      key,
      {
        clientId: 'client-a',
        text: textSequenceDoc('A'),
        attachments: [],
        browserComments: [],
      },
      { text: null, attachments: [], browserComments: [] },
    );

    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A']));
    clearDraft(key);
  });

  it('resets recovery cursors after clear or an external draft replacement', () => {
    const key = 'session-remote-recovery-reset';
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [attachment('attachment-a')],
      browserComments: [browserComment('comment-a', 1)],
    });
    clearDraft(key);
    saveDraft(key, draft({ text: textSequenceDoc('C') }), { silent: true });
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-b',
      text: textSequenceDoc('B'),
      attachments: [],
      browserComments: [],
    });
    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['B'], ['C']));

    saveDraft(key, draft({ text: textSequenceDoc('replacement') }));
    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-c',
      text: textSequenceDoc('C'),
      attachments: [],
      browserComments: [],
    });
    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['C'], ['replacement']));
    clearDraft(key);
  });

  it('isolates recovery state by owner and storage key', () => {
    const sharedKey = 'session-remote-recovery-owner';
    setComposerDraftOwner('owner-a');
    restoreRemoteOptimisticDraft(sharedKey, {
      clientId: 'client-a',
      text: textSequenceDoc('owner-a'),
      attachments: [],
      browserComments: [],
    });
    restoreRemoteOptimisticDraft(`${sharedKey}-other`, {
      clientId: 'client-other',
      text: textSequenceDoc('other-key'),
      attachments: [],
      browserComments: [],
    });

    setComposerDraftOwner('owner-b');
    expect(getDraft(sharedKey)).toBeUndefined();
    restoreRemoteOptimisticDraft(sharedKey, {
      clientId: 'client-b',
      text: textSequenceDoc('owner-b'),
      attachments: [],
      browserComments: [],
    });
    expect(getDraft(sharedKey)?.text).toEqual(recoveredTextDoc(['owner-b']));

    setComposerDraftOwner('owner-a');
    expect(getDraft(sharedKey)?.text).toEqual(recoveredTextDoc(['owner-a']));
    expect(getDraft(`${sharedKey}-other`)?.text).toEqual(recoveredTextDoc(['other-key']));
    clearDraft(sharedKey);
    clearDraft(`${sharedKey}-other`);
    setComposerDraftOwner('owner-b');
    clearDraft(sharedKey);
    setComposerDraftOwner(null);
  });

  it('notifies a newly mounted owner when recovery happens without a live override', () => {
    const key = 'session-remote-recovery-background-notify';
    const listener = vi.fn();
    const unsubscribe = subscribeDraft(key, listener);

    restoreRemoteOptimisticDraft(key, {
      clientId: 'client-a',
      text: textSequenceDoc('A'),
      attachments: [],
      browserComments: [],
    });

    expect(listener).toHaveBeenCalledTimes(1);
    expect(getDraft(key)?.text).toEqual(recoveredTextDoc(['A']));
    unsubscribe();
    clearDraft(key);
  });
});

describe('appendQuoteToDraft', () => {
  it('lifts legacy quote arrays into leading inline nodes', () => {
    const id = 'session-legacy-quote';
    saveDraft(
      id,
      draft({
        text: textDoc,
        quotes: [{ text: 'legacy quote', sourcePath: 'legacy.ts' }],
      }),
    );

    expect(getDraft(id)?.text?.content).toEqual([
      {
        type: 'paragraph',
        content: [
          {
            type: 'composerQuote',
            attrs: {
              text: 'legacy quote',
              sourcePath: 'legacy.ts',
              startLine: null,
              endLine: null,
            },
          },
          { type: 'text', text: 'hello' },
        ],
      },
    ]);
    expect(getDraft(id)?.quotes).toEqual([]);
    clearDraft(id);
  });

  it('preserves the ordered body while appending a new inline quote', () => {
    const id = 'session-append-quote';
    saveDraft(id, draft({ text: textDoc }));

    appendQuoteToDraft(id, { text: 'new quote', startLine: 4, endLine: 5 });

    expect(getDraft(id)).toEqual({
      text: {
        type: 'doc',
        content: [
          {
            type: 'paragraph',
            content: [
              { type: 'text', text: 'hello' },
              {
                type: 'composerQuote',
                attrs: {
                  text: 'new quote',
                  sourcePath: null,
                  startLine: 4,
                  endLine: 5,
                },
              },
            ],
          },
        ],
      },
      attachments: [],
      quotes: [],
      browserComments: [],
    });
    clearDraft(id);
  });
});

describe('draft presence subscription', () => {
  it('notifies once when a draft flips empty → non-empty, then exposes true', () => {
    const id = 'session-presence-1';
    const cb = vi.fn();
    const unsub = subscribeDraftPresence(id, cb);

    expect(getDraftPresence(id)).toBe(false);

    saveDraft(id, draft({ text: textDoc }), { silent: true });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(getDraftPresence(id)).toBe(true);

    saveDraft(id, draft({ text: { ...textDoc } }), { silent: true });
    expect(cb).toHaveBeenCalledTimes(1);

    clearDraft(id);
    expect(cb).toHaveBeenCalledTimes(2);
    expect(getDraftPresence(id)).toBe(false);

    unsub();
    clearDraft(id);
  });

  it('fires presence even for silent saves (sidebar must see keystroke saves)', () => {
    const id = 'session-presence-2';
    const cb = vi.fn();
    const unsub = subscribeDraftPresence(id, cb);

    saveDraft(id, draft({ attachments: [fakeAttachment] }), { silent: true });
    expect(cb).toHaveBeenCalledTimes(1);
    expect(getDraftPresence(id)).toBe(true);

    unsub();
    clearDraft(id);
  });

  it('stops notifying after unsubscribe', () => {
    const id = 'session-presence-3';
    const cb = vi.fn();
    const unsub = subscribeDraftPresence(id, cb);
    unsub();

    saveDraft(id, draft({ text: textDoc }), { silent: true });
    expect(cb).not.toHaveBeenCalled();

    clearDraft(id);
  });

  it('clearDraftAndNotify flips presence to false and notifies once, even with a content listener registered', () => {
    const id = 'session-presence-4';
    const presenceCb = vi.fn();
    const contentCb = vi.fn();
    const unsubPresence = subscribeDraftPresence(id, presenceCb);
    const unsubContent = subscribeDraft(id, contentCb);

    saveDraft(id, draft({ text: textDoc }), { silent: true });
    expect(presenceCb).toHaveBeenCalledTimes(1);
    expect(getDraftPresence(id)).toBe(true);

    clearDraftAndNotify(id);
    expect(contentCb).toHaveBeenCalledTimes(1);
    expect(presenceCb).toHaveBeenCalledTimes(2);
    expect(getDraftPresence(id)).toBe(false);

    clearDraftAndNotify(id);
    expect(presenceCb).toHaveBeenCalledTimes(2);

    unsubPresence();
    unsubContent();
  });

  it('treats an empty / whitespace-only document as having no content', () => {
    expect(tiptapDocHasContent(emptyDoc)).toBe(false);
    expect(tiptapDocHasContent(whitespaceDoc)).toBe(false);
    expect(tiptapDocHasContent(null)).toBe(false);
    expect(tiptapDocHasContent(textDoc)).toBe(true);
    expect(tiptapDocHasContent(mentionDoc)).toBe(true);
  });
});

describe('quickStartTextToTiptapDoc', () => {
  it('returns empty doc for empty string', () => {
    expect(quickStartTextToTiptapDoc('')).toEqual(emptyDoc);
  });

  it('wraps single-line text with quickStartPill mark', () => {
    const doc = quickStartTextToTiptapDoc('探索并理解代码');
    expect(doc.type).toBe('doc');
    expect(doc.content).toHaveLength(1);
    const para = doc.content![0];
    expect(para.type).toBe('paragraph');
    expect(para.content).toHaveLength(1);
    const textNode = para.content![0];
    expect(textNode.type).toBe('text');
    expect(textNode.text).toBe('探索并理解代码');
    expect(textNode.marks).toEqual([{ type: 'quickStartPill' }]);
  });

  it('applies mark to each line in multi-line text', () => {
    const doc = quickStartTextToTiptapDoc('line1\nline2');
    expect(doc.content).toHaveLength(2);
    for (const para of doc.content!) {
      if (para.content) {
        for (const node of para.content) {
          expect(node.marks).toEqual([{ type: 'quickStartPill' }]);
        }
      }
    }
  });

  it('preserves empty lines as empty paragraphs (no mark)', () => {
    const doc = quickStartTextToTiptapDoc('a\n\nb');
    expect(doc.content).toHaveLength(3);
    expect(doc.content![1].content).toBeUndefined();
  });

  it('differs from plainTextToTiptapDoc by having marks', () => {
    const plain = plainTextToTiptapDoc('hello');
    const marked = quickStartTextToTiptapDoc('hello');
    const plainText = plain.content![0].content![0];
    const markedText = marked.content![0].content![0];
    expect(plainText.marks).toBeUndefined();
    expect(markedText.marks).toEqual([{ type: 'quickStartPill' }]);
  });

  it('goes through plainText normalization (lists become bulletList nodes) and marks leaf text', () => {
    const doc = quickStartTextToTiptapDoc('- item1\n- item2');
    const textNodes: { text?: string; marks?: unknown[] }[] = [];
    const walk = (n: JSONContent) => {
      if (n.type === 'text') textNodes.push({ text: n.text, marks: n.marks });
      (n.content ?? []).forEach(walk);
    };
    walk(doc);
    expect(textNodes.length).toBeGreaterThanOrEqual(2);
    for (const tn of textNodes) {
      expect(tn.marks).toEqual(expect.arrayContaining([{ type: 'quickStartPill' }]));
    }
  });
});

describe('restart persistence (text only)', () => {
  class MemoryStorage implements Storage {
    private readonly map = new Map<string, string>();
    readonly changes: Array<{ key: string; oldValue: string | null; newValue: string | null }> = [];
    get length() { return this.map.size; }
    clear() { this.map.clear(); }
    getItem(key: string) { return this.map.get(key) ?? null; }
    key(index: number) { return [...this.map.keys()][index] ?? null; }
    removeItem(key: string) {
      if (!this.map.has(key)) return;
      this.changes.push({ key, oldValue: this.getItem(key), newValue: null });
      this.map.delete(key);
    }
    setItem(key: string, value: string) {
      this.changes.push({ key, oldValue: this.getItem(key), newValue: String(value) });
      this.map.set(key, String(value));
    }
  }

  async function restart() {
    // reset-modules: composerDraftStore 的内存草稿表与已读回账号集合（模拟应用重启）
    vi.resetModules();
    return import('@/lib/composerDraftStore');
  }

  function captureStorageEvents() {
    const handlers: Array<(event: StorageEvent) => void> = [];
    vi.stubGlobal('addEventListener', (type: string, handler: (event: StorageEvent) => void) => {
      if (type === 'storage') handlers.push(handler);
    });
    return (key: string, newValue: string | null, oldValue: string | null = null) => {
      for (const handler of handlers) handler({ key, oldValue, newValue } as StorageEvent);
    };
  }

  function asOtherWindow(storage: MemoryStorage, dispatchStorage: ReturnType<typeof captureStorageEvents>, write: () => void) {
    const from = storage.changes.length;
    write();
    for (const { key, oldValue, newValue } of storage.changes.slice(from)) dispatchStorage(key, newValue, oldValue);
  }

  it.each(['storage', 'host'])('round-trips literal slash questions through %s until edited', async backend => {
    const key = 'literal-restart';
    const text = plainTextToTiptapDoc('/compact explain this command');
    let records: unknown[] = [];
    vi.stubGlobal('localStorage', new MemoryStorage());
    vi.stubGlobal('window', {});
    if (backend === 'host') {
      vi.stubGlobal('window', { electronAPI: { composerDraft: {
        list: async () => ({ drafts: records, revision: records.length, clearedBySessionKey: {} }),
        mutate: async (mutation: { sessionKey: string; text: string; richDoc: JSONContent }) => {
          const record = { ...mutation, richDocText: mutation.text, updatedAt: Date.now(), revision: 1, attachments: [] };
          records = [record];
          return { applied: true, draft: record, revision: 1 };
        },
      } } });
    }
    async function open() {
      const store = await restart();
      store.setComposerDraftOwner('literal-owner');
      await store.waitForComposerDraftHydration();
      return store;
    }
    try {
      const first = await open();
      first.saveDraft(key, draft({ text, literalText: true }));
      first.flushComposerDraftPersistence();
      await Promise.resolve();
      if (backend === 'host') vi.stubGlobal('localStorage', new MemoryStorage());
      const second = await open();
      expect(second.getDraft(key)).toMatchObject({ text, literalText: true });
      expect(second.getDraft(key)?.text).toEqual(text);
      const edited = plainTextToTiptapDoc('/compact');
      second.saveDraft(key, draft({ text: edited }), { silent: true });
      second.flushComposerDraftPersistence();
      await Promise.resolve();
      const third = await open();
      expect(third.getDraft(key)?.text).toEqual(edited);
      expect(third.getDraft(key)?.literalText).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('restores task text for the same account only, without attachments or scoped composers', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', new MemoryStorage());
    try {
      setComposerDraftOwner('persist-alice');
      saveDraft('persist-task', draft({
        text: plainTextToTiptapDoc('unsent words'),
        attachments: [attachment('photo')],
      }), { silent: true });
      saveDraft('bot-group:g1', draft({ text: plainTextToTiptapDoc('group words') }), { silent: true });
      vi.advanceTimersByTime(400);

      const fresh = await restart();
      fresh.setComposerDraftOwner('persist-bob');
      expect(fresh.getDraft('persist-task')).toBeUndefined();
      fresh.setComposerDraftOwner('persist-alice');
      expect(fresh.getDraft('persist-task')).toEqual({
        text: plainTextToTiptapDoc('unsent words'),
        attachments: [],
      });
      expect(fresh.getDraftPresence('persist-task')).toBe(true);
      expect(fresh.getDraft('bot-group:g1')).toBeUndefined();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      setComposerDraftOwner(null);
    }
  });

  it('forgets text after send, and flushes a pending edit when the window closes', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('localStorage', new MemoryStorage());
    try {
      setComposerDraftOwner('persist-carol');
      saveDraft('sent-task', draft({ text: plainTextToTiptapDoc('sent') }), { silent: true });
      vi.advanceTimersByTime(400);
      clearDraft('sent-task');
      saveDraft('closing-task', draft({ text: plainTextToTiptapDoc('typed just now') }), { silent: true });
      flushComposerDraftPersistence();

      const fresh = await restart();
      fresh.setComposerDraftOwner('persist-carol');
      expect(fresh.getDraft('sent-task')).toBeUndefined();
      expect(fresh.getDraft('closing-task')?.text).toEqual(plainTextToTiptapDoc('typed just now'));
      fresh.clearDraft('closing-task');
      expect(fresh.getDraftPresence('closing-task')).toBe(false);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      setComposerDraftOwner(null);
    }
  });

  it.each(['old', null])('keeps newer persisted text instead of saving an unchanged %s snapshot', async (previousText) => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchStorage = captureStorageEvents();
    try {
      const diskKey = 'cindy.composerDraft.v1:owner:persist-erin:shared-task';
      const stored = (text: string) => JSON.stringify({ v: 1, text: plainTextToTiptapDoc(text), updatedAt: Date.now() });
      if (previousText !== null) storage.setItem(diskKey, stored(previousText));
      const staleWindow = await restart();
      staleWindow.setComposerDraftOwner('persist-erin');
      const snapshot = staleWindow.getDraft('shared-task')?.text ?? null;

      const externalValue = stored('new');
      storage.setItem(diskKey, externalValue);
      staleWindow.saveDraft('shared-task', draft({ text: snapshot }), { silent: true });
      vi.advanceTimersByTime(400);
      staleWindow.flushComposerDraftPersistence();
      expect(JSON.parse(storage.getItem(diskKey)!).text).toEqual(plainTextToTiptapDoc('new'));

      const localText = plainTextToTiptapDoc('latest local edit');
      staleWindow.saveDraft('shared-task', draft({ text: localText }), { silent: true });
      staleWindow.flushComposerDraftPersistence();
      dispatchStorage(diskKey, externalValue);
      expect(staleWindow.getDraft('shared-task')?.text).toEqual(localText);
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      setComposerDraftOwner(null);
    }
  });

  it('mirrors external writes and sends while unchanged local snapshots await persistence', async () => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchStorage = captureStorageEvents();
    try {
      const diskKey = 'cindy.composerDraft.v1:owner:persist-finn:shared-task';
      const otherWindowWrites = (newValue: string | null) => asOtherWindow(storage, dispatchStorage, () => {
        if (newValue === null) removePersistedComposerDraft('owner:persist-finn:shared-task');
        else storage.setItem(diskKey, newValue);
      });
      storage.setItem(diskKey, JSON.stringify({ v: 1, text: plainTextToTiptapDoc('old'), updatedAt: Date.now() }));
      const thisWindow = await restart();
      thisWindow.setComposerDraftOwner('persist-finn');
      const onExternalWrite = vi.fn();
      const unsubscribe = thisWindow.subscribeDraft('shared-task', onExternalWrite);
      const snapshot = () => thisWindow.saveDraft('shared-task', draft({
        text: thisWindow.getDraft('shared-task')?.text ?? null,
      }), { silent: true });

      snapshot();
      otherWindowWrites(JSON.stringify({ v: 1, text: plainTextToTiptapDoc('new'), updatedAt: Date.now() }));
      expect(thisWindow.getDraft('shared-task')?.text).toEqual(plainTextToTiptapDoc('new'));
      expect(onExternalWrite).toHaveBeenCalledTimes(1);

      snapshot();
      otherWindowWrites(null);
      expect(thisWindow.getDraftPresence('shared-task')).toBe(false);
      expect(onExternalWrite).toHaveBeenCalledTimes(2);
      snapshot();
      thisWindow.flushComposerDraftPersistence();
      expect(storage.getItem(diskKey)).toBeNull();
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      setComposerDraftOwner(null);
    }
  });

  it.each(['write', 'delete'] as const)('preserves pending editor input during an external %s', async (operation) => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchStorage = captureStorageEvents();
    try {
      const diskKey = 'cindy.composerDraft.v1:owner:persist-gray:shared-task';
      const stored = (text: string) => JSON.stringify({ v: 1, text: plainTextToTiptapDoc(text), updatedAt: Date.now() });
      storage.setItem(diskKey, stored('old'));
      const thisWindow = await restart();
      thisWindow.setComposerDraftOwner('persist-gray');
      const scheduler = createComposerDraftSaveScheduler({
        setTimer: (callback, delay) => Number(setTimeout(callback, delay)),
        clearTimer: clearTimeout,
      });
      const unregister = thisWindow.registerDraftFlush('shared-task', scheduler.flush);
      const localText = plainTextToTiptapDoc('local typing');
      let editorText: JSONContent | null = localText;
      const unsubscribe = thisWindow.subscribeDraft('shared-task', () => {
        editorText = thisWindow.getDraft('shared-task')?.text ?? null;
      });
      scheduler.schedule(() => thisWindow.saveDraft('shared-task', draft({ text: editorText }), { silent: true }));

      asOtherWindow(storage, dispatchStorage, () => {
        if (operation === 'delete') removePersistedComposerDraft('owner:persist-gray:shared-task');
        else storage.setItem(diskKey, stored('external text'));
      });

      expect(editorText).toEqual(localText);
      vi.advanceTimersByTime(400);
      expect(JSON.parse(storage.getItem(diskKey)!).text).toEqual(localText);
      unsubscribe();
      unregister();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      setComposerDraftOwner(null);
    }
  });

  it.each(['expired', 'over the cap'] as const)('keeps a mirrored draft when another window evicts it as %s', async (reason) => {
    vi.useFakeTimers();
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchStorage = captureStorageEvents();
    try {
      const prefix = 'cindy.composerDraft.v1:owner:persist-hana:';
      const stored = (text: string, updatedAt: number) => JSON.stringify({ v: 1, text: plainTextToTiptapDoc(text), updatedAt });
      const now = Date.now();
      storage.setItem(`${prefix}kept-task`, stored('still unsent', now - 60_000));
      if (reason === 'over the cap') {
        for (let index = 1; index < 200; index += 1) storage.setItem(`${prefix}task-${index}`, stored('other', now));
      }
      const thisWindow = await restart();
      thisWindow.setComposerDraftOwner('persist-hana');
      const onEditorReset = vi.fn();
      const unsubscribe = thisWindow.subscribeDraft('kept-task', onEditorReset);

      if (reason === 'expired') vi.setSystemTime(now + 31 * 24 * 60 * 60 * 1000);
      else storage.setItem(`${prefix}task-200`, stored('newest', now));
      vi.stubGlobal('addEventListener', () => {});
      const otherWindow = await restart();
      asOtherWindow(storage, dispatchStorage, () => otherWindow.setComposerDraftOwner('persist-hana'));

      expect(storage.getItem(`${prefix}kept-task`)).toBeNull();
      expect(thisWindow.getDraft('kept-task')?.text).toEqual(plainTextToTiptapDoc('still unsent'));
      expect(thisWindow.getDraftPresence('kept-task')).toBe(true);
      expect(onEditorReset).not.toHaveBeenCalled();

      asOtherWindow(storage, dispatchStorage, () => removePersistedComposerDraft('owner:persist-hana:kept-task'));
      expect(thisWindow.getDraft('kept-task')?.text ?? null).toBeNull();
      expect(thisWindow.getDraftPresence('kept-task')).toBe(false);
      expect(storage.getItem(`${prefix}kept-task`)).toBeNull();
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
      vi.useRealTimers();
      setComposerDraftOwner(null);
    }
  });

  it('drops entries untouched for longer than the retention window', async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    try {
      const key = 'cindy.composerDraft.v1:owner:persist-dave:old-task';
      storage.setItem(key, JSON.stringify({
        v: 1,
        text: plainTextToTiptapDoc('old'),
        updatedAt: Date.now() - 31 * 24 * 60 * 60 * 1000,
      }));
      const fresh = await restart();
      fresh.setComposerDraftOwner('persist-dave');
      expect(fresh.getDraft('old-task')).toBeUndefined();
      expect(storage.getItem(key)).toBeNull();
    } finally {
      vi.unstubAllGlobals();
      setComposerDraftOwner(null);
    }
  });

  it('forwards explicit sent clear reason to host composer draft sync while defaulting discards to manual', async () => {
    const mutate = vi.fn(async (_mutation: unknown) => ({ applied: true, draft: null, revision: 1 }));
    const list = vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} }));
    vi.stubGlobal('window', {
      electronAPI: {
        composerDraft: { mutate, list },
      },
    });
    try {
      setComposerDraftOwner('reason-owner');
      await Promise.resolve();
      mutate.mockClear();

      saveDraft('send-session', draft({ text: plainTextToTiptapDoc('ship it') }), { silent: true });
      clearDraft('send-session', { reason: 'sent' });
      saveDraft('handoff-session', draft({ text: plainTextToTiptapDoc('handoff') }), { silent: true });
      clearDraftAndNotify('handoff-session', { reason: 'sent' });
      saveDraft('discard-session', draft({ text: plainTextToTiptapDoc('drop it') }), { silent: true });
      clearDraft('discard-session');

      const clearMutations = mutate.mock.calls
        .map(([mutation]) => mutation as { op: string; sessionKey: string; reason?: string })
        .filter((mutation) => mutation.op === 'clear');
      expect(clearMutations).toEqual([
        expect.objectContaining({ op: 'clear', sessionKey: 'send-session', reason: 'sent' }),
        expect.objectContaining({ op: 'clear', sessionKey: 'handoff-session', reason: 'sent' }),
        expect.objectContaining({ op: 'clear', sessionKey: 'discard-session', reason: 'manual' }),
      ]);
    } finally {
      vi.unstubAllGlobals();
      setComposerDraftOwner(null);
    }
  });

  it('keeps attachment array identity and suppresses notifications when host-sync echoes unchanged remote draft', async () => {
    const remoteListeners = new Set<(push: { deviceId: string; channel: string; payload: unknown }) => void>();
    const list = vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} }));
    const mutate = vi.fn(async () => ({ applied: true, draft: null, revision: 1 }));
    vi.stubGlobal('window', {
      electronAPI: {
        composerDraft: { mutate, list, onChanged: () => () => {} },
        deviceLink: {
          invoke: vi.fn(async () => ({ draft: null, revision: 0 })),
          onRemotePush: (cb: (push: { deviceId: string; channel: string; payload: unknown }) => void) => {
            remoteListeners.add(cb);
            return () => { remoteListeners.delete(cb); };
          },
        },
      },
    });
    const deviceId = 'mac-studio';
    const remoteKey = remoteNewMakerDraftKey(deviceId);
    const mediaUrl = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    try {
      const fresh = await restart();
      fresh.setComposerDraftOwner('echo-owner');
      await Promise.resolve();
      const record = {
        sessionKey: '__new__',
        text: 'hello',
        attachments: [
          {
            id: 'att-img-1',
            name: 'shot.png',
            mimeType: 'image/png',
            size: 128,
            ext: '.png',
            category: 'image',
            mediaUrl,
            addedAt: 2000,
          },
        ],
        revision: 2,
        updatedAt: 2000,
      };
      for (const cb of remoteListeners) {
        cb({
          deviceId,
          channel: 'maker:composer-draft:changed',
          payload: { ...record, op: 'setText', draft: record },
        });
      }
      const initialAttachments = fresh.getDraft(remoteKey)?.attachments;
      expect(initialAttachments).toHaveLength(1);

      const listener = vi.fn();
      const unsubscribe = fresh.subscribeDraft(remoteKey, listener);
      for (const cb of remoteListeners) {
        cb({
          deviceId,
          channel: 'maker:composer-draft:changed',
          payload: { ...record, op: 'setText', draft: record },
        });
      }
      expect(listener).not.toHaveBeenCalled();
      expect(fresh.getDraft(remoteKey)?.attachments).toBe(initialAttachments);
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
      setComposerDraftOwner(null);
    }
  });

  it('passes distinct DraftChangeSource values for clear, local, and storage-sync updates', async () => {
    const storage = new MemoryStorage();
    vi.stubGlobal('localStorage', storage);
    const dispatchStorage = captureStorageEvents();
    const owner = 'source-owner';
    const hydratedKey = `cindy.composerDraft.v1:owner:${owner}:hydrated-task`;
    const sharedKey = `cindy.composerDraft.v1:owner:${owner}:shared-task`;
    storage.setItem(
      hydratedKey,
      JSON.stringify({ v: 1, text: plainTextToTiptapDoc('persisted'), updatedAt: Date.now() }),
    );
    try {
      vi.stubGlobal('window', {
        electronAPI: {
          composerDraft: {
            list: () => new Promise(() => {}),
            mutate: vi.fn(async () => ({ applied: true, draft: null, revision: 1 })),
            onChanged: () => () => {},
          },
        },
      });
      const fresh = await restart();
      fresh.setComposerDraftOwner(owner);
      const hydratedSources: string[] = [];
      const unsubHydrated = fresh.subscribeDraft('hydrated-task', (source) => {
        hydratedSources.push(source);
      });
      vi.stubGlobal('window', {});
      fresh.setComposerDraftOwner(owner);
      expect(hydratedSources).toEqual(['storage-sync']);

      const sharedSources: string[] = [];
      const unsubShared = fresh.subscribeDraft('shared-task', (source) => {
        sharedSources.push(source);
      });
      asOtherWindow(storage, dispatchStorage, () => {
        storage.setItem(
          sharedKey,
          JSON.stringify({ v: 1, text: plainTextToTiptapDoc('from other window'), updatedAt: Date.now() }),
        );
      });
      asOtherWindow(storage, dispatchStorage, () => {
        removePersistedComposerDraft(`owner:${owner}:shared-task`);
      });
      fresh.saveDraft('shared-task', draft({ text: plainTextToTiptapDoc('local edit') }));
      fresh.clearDraftAndNotify('shared-task');
      expect(sharedSources).toEqual(['storage-sync', 'storage-sync', 'local', 'clear']);

      unsubHydrated();
      unsubShared();
    } finally {
      vi.unstubAllGlobals();
      setComposerDraftOwner(null);
    }
  });

  it('suppresses host-sync notifications when clearing or syncing an already-empty draft', async () => {
    const remoteListeners = new Set<(push: { deviceId: string; channel: string; payload: unknown }) => void>();
    const list = vi.fn(async () => ({ drafts: [], revision: 0, clearedBySessionKey: {} }));
    const mutate = vi.fn(async () => ({ applied: true, draft: null, revision: 1 }));
    vi.stubGlobal('window', {
      electronAPI: {
        composerDraft: { mutate, list, onChanged: () => () => {} },
        deviceLink: {
          invoke: vi.fn(async () => ({ draft: null, revision: 0 })),
          onRemotePush: (cb: (push: { deviceId: string; channel: string; payload: unknown }) => void) => {
            remoteListeners.add(cb);
            return () => { remoteListeners.delete(cb); };
          },
        },
      },
    });
    const deviceId = 'mac-empty';
    const remoteKey = remoteNewMakerDraftKey(deviceId);
    const push = (payload: unknown) => {
      for (const cb of remoteListeners) {
        cb({ deviceId, channel: 'maker:composer-draft:changed', payload });
      }
    };
    try {
      const fresh = await restart();
      fresh.setComposerDraftOwner('empty-clear-owner');
      await Promise.resolve();
      const sources: string[] = [];
      const unsubscribe = fresh.subscribeDraft(remoteKey, (source) => {
        sources.push(source);
      });

      push({ sessionKey: '__new__', op: 'clear', revision: 1, updatedAt: 1000 });
      push({
        sessionKey: '__new__',
        op: 'setText',
        revision: 2,
        updatedAt: 2000,
        draft: { sessionKey: '__new__', text: '', attachments: [], revision: 2, updatedAt: 2000 },
      });
      expect(sources).toEqual([]);

      push({
        sessionKey: '__new__',
        op: 'setText',
        revision: 3,
        updatedAt: 3000,
        draft: { sessionKey: '__new__', text: 'remote text', attachments: [], revision: 3, updatedAt: 3000 },
      });
      push({ sessionKey: '__new__', op: 'clear', revision: 4, updatedAt: 4000 });
      expect(sources).toEqual(['host-sync', 'host-sync']);
      expect(fresh.getDraft(remoteKey)).toBeUndefined();
      unsubscribe();
    } finally {
      vi.unstubAllGlobals();
      setComposerDraftOwner(null);
    }
  });

  it('preserves both clipboard path and cacheUrlShared when a synced clipboard image echoes back', () => {
    const blobUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const existing: AttachedFile = {
      id: 'clip-shared-1',
      name: 'clipboard-1.png',
      path: 'clipboard://paste-1',
      ext: '.png',
      size: 64,
      category: 'image',
      mimeType: 'image/png',
      url: blobUrl,
      cacheUrlShared: true,
    };
    const incoming: AttachedFile = {
      id: 'clip-shared-1',
      name: 'clipboard-1.png',
      path: blobUrl,
      ext: '.png',
      size: 64,
      category: 'image',
      mimeType: 'image/png',
      url: blobUrl,
    };
    const first = mergeIncomingAttachments([existing], [incoming]);
    expect(first).toHaveLength(1);
    expect(first[0]?.path).toBe('clipboard://paste-1');
    expect(first[0]?.cacheUrlShared).toBe(true);
    const second = mergeIncomingAttachments(first, [incoming]);
    expect(second).toHaveLength(1);
    expect(second[0]?.path).toBe('clipboard://paste-1');
    expect(second[0]?.cacheUrlShared).toBe(true);
  });
});
