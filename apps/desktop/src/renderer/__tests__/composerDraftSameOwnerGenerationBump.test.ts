import { readFileSync } from 'node:fs';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { JSONContent } from '@tiptap/core';

import {
  __testing as dataOwnerTesting,
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  isDataOwnerIdCurrent,
  setDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import {
  appendQuoteToDraft,
  clearDraft,
  getDraft,
  saveDraft,
  setComposerDraftOwner,
  subscribeDraft,
} from '@/lib/composerDraftStore';
import { COMPOSER_QUOTE_NODE_TYPE } from '@/lib/composerQuoteDocument';

const chatInput = readFileSync(
  path.join(path.resolve(__dirname, '..'), 'components/new-chat/ChatInput.tsx'),
  'utf8',
).replace(/\r\n?/g, '\n');

function extractBetween(source: string, start: string, end: string): string {
  const from = source.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  const to = source.indexOf(end, from);
  expect(to).toBeGreaterThan(from);
  return source.slice(from, to);
}

describe('isDataOwnerIdCurrent', () => {
  afterEach(() => {
    dataOwnerTesting.reset();
  });

  it('stays current across a same-owner generation bump, unlike the exact check', () => {
    setDataOwnerGeneration('owner-a', 1);
    const captured = { dataOwnerId: 'owner-a', generation: 1 } as const;
    expect(isDataOwnerGenerationCurrent(captured)).toBe(true);
    expect(isDataOwnerIdCurrent(captured)).toBe(true);

    setDataOwnerGeneration('owner-a', 2);
    expect(isDataOwnerGenerationCurrent(captured)).toBe(false);
    expect(isDataOwnerIdCurrent(captured)).toBe(true);
  });

  it('still rejects a real owner change or sign-out boundary', () => {
    setDataOwnerGeneration('owner-a', 1);
    const captured = { dataOwnerId: 'owner-a', generation: 1 } as const;

    setDataOwnerGeneration(null);
    expect(isDataOwnerIdCurrent(captured)).toBe(false);

    setDataOwnerGeneration('owner-b');
    expect(isDataOwnerIdCurrent(captured)).toBe(false);
  });
});

type OwnerGuard = (owner: DataOwnerGeneration) => boolean;

function makeTextDoc(text: string): JSONContent {
  return { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text }] }] };
}

function docHasQuote(doc: JSONContent | null | undefined): boolean {
  if (!doc) return false;
  if (doc.type === COMPOSER_QUOTE_NODE_TYPE) return true;
  return (doc.content ?? []).some(docHasQuote);
}

function mountComposer(sessionId: string, guard: OwnerGuard) {
  const ownerAtEditorReady = getDataOwnerGeneration();
  let editorDoc: JSONContent | null = null;
  const editorSetContentCalls: JSONContent[] = [];

  const unsubscribe = subscribeDraft(sessionId, () => {
    if (!guard(ownerAtEditorReady)) return;
    const draft = getDraft(sessionId);
    if (!draft?.text) return;
    editorDoc = draft.text;
    editorSetContentCalls.push(draft.text);
  });

  return {
    type(text: string): boolean {
      editorDoc = makeTextDoc(text);
      if (!guard(ownerAtEditorReady)) return false;
      const existing = getDraft(sessionId);
      saveDraft(
        sessionId,
        { text: editorDoc, attachments: existing?.attachments ?? [] },
        { silent: true },
      );
      return true;
    },
    unmount(): boolean {
      unsubscribe();
      if (!guard(ownerAtEditorReady)) return false;
      const existing = getDraft(sessionId);
      if (!editorDoc && !existing) return false;
      saveDraft(
        sessionId,
        { text: editorDoc, attachments: existing?.attachments ?? [] },
        { silent: true },
      );
      return true;
    },
    get editorDoc() {
      return editorDoc;
    },
    get setContentCalls() {
      return editorSetContentCalls;
    },
  };
}

describe('composer draft flow across a same-owner generation bump', () => {
  const SESSION = 'session-quote-a';

  beforeEach(() => {
    dataOwnerTesting.reset();
    setDataOwnerGeneration('owner-a', 1);
    setComposerDraftOwner('owner-a');
    clearDraft(SESSION);
  });

  afterEach(() => {
    clearDraft(SESSION);
    setComposerDraftOwner(null);
    dataOwnerTesting.reset();
  });

  it('reproduces the bug with the exact-generation guard: quote never reaches the editor', () => {
    const composer = mountComposer(SESSION, isDataOwnerGenerationCurrent);
    expect(composer.type('hello')).toBe(true);

    setDataOwnerGeneration('owner-a', 2);

    appendQuoteToDraft(SESSION, { text: 'selected text' });
    expect(docHasQuote(getDraft(SESSION)?.text)).toBe(true);
    expect(composer.setContentCalls).toHaveLength(0);
    expect(docHasQuote(composer.editorDoc)).toBe(false);
    expect(composer.type('hello world')).toBe(false);
    expect(composer.unmount()).toBe(false);
  });

  it('with the owner-id guard: "add to chat" and keystroke saves keep working after the bump', () => {
    const composer = mountComposer(SESSION, isDataOwnerIdCurrent);
    expect(composer.type('hello')).toBe(true);

    setDataOwnerGeneration('owner-a', 2);

    appendQuoteToDraft(SESSION, { text: 'selected text' });
    expect(composer.setContentCalls).toHaveLength(1);
    expect(docHasQuote(composer.editorDoc)).toBe(true);

    expect(composer.type('hello world')).toBe(true);
    expect(getDraft(SESSION)?.text).toEqual(makeTextDoc('hello world'));
    expect(composer.unmount()).toBe(true);
  });

  it('with the owner-id guard: a real owner change still fences the stale editor', () => {
    const composer = mountComposer(SESSION, isDataOwnerIdCurrent);
    expect(composer.type('hello')).toBe(true);

    setDataOwnerGeneration(null);
    expect(composer.type('leak?')).toBe(false);
    setDataOwnerGeneration('owner-b');
    setComposerDraftOwner('owner-b');

    appendQuoteToDraft(SESSION, { text: 'owner-b quote' });
    expect(composer.setContentCalls).toHaveLength(0);
    expect(composer.type('leak?')).toBe(false);
    expect(composer.unmount()).toBe(false);
    expect(getDraft(SESSION)?.text).not.toEqual(makeTextDoc('leak?'));
    expect(docHasQuote(getDraft(SESSION)?.text)).toBe(true);
    clearDraft(SESSION);
  });
});

describe('ChatInput editor-lifetime draft guards use owner id only', () => {
  it('keystroke draft saves survive a same-owner generation bump', () => {
    const block = extractBetween(
      chatInput,
      'const dataOwnerAtSchedule = editorDataOwnerRef.current;',
      'scheduleCaretScroll(ed);',
    );
    expect(block).toContain('if (!isDataOwnerIdCurrent(dataOwnerAtSchedule)) return;');
    expect(block).not.toContain('isDataOwnerGenerationCurrent(dataOwnerAtSchedule)');
  });

  it('unmount draft snapshot survives a same-owner generation bump', () => {
    const block = extractBetween(
      chatInput,
      'const dataOwnerAtEffect = editorDataOwnerRef.current;',
      'draftSaveSchedulerRef.current?.flush();',
    );
    expect(block).toContain('if (!isDataOwnerIdCurrent(dataOwnerAtEffect))');
    expect(block).not.toContain('isDataOwnerGenerationCurrent(dataOwnerAtEffect)');
  });

  it('external draft writes (selection quote / rewind pre-fill) still reach the editor', () => {
    const block = extractBetween(
      chatInput,
      'const dataOwnerAtSubscription = editorDataOwnerRef.current;',
      'const draft = getComposerDraft(storageKey);',
    );
    expect(block).toContain('return subscribeComposerDraft(storageKey, () => {');
    expect(block).toContain('if (!isDataOwnerIdCurrent(dataOwnerAtSubscription)) return;');
    expect(block).not.toContain('isDataOwnerGenerationCurrent(dataOwnerAtSubscription)');
  });

  it('keeps the exact generation fence for the in-flight optimistic send restore', () => {
    expect(chatInput).toContain('!isDataOwnerGenerationCurrent(dataOwnerAtOptimisticClear)');
  });
});
