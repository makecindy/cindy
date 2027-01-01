// @vitest-environment jsdom
import { act, createElement, useCallback, useEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { afterEach, expect, it, vi } from 'vitest';
import { clearQuotes, getQuotes, hydrateQuotes, resolveOrderedQuoteDraft } from '@/session/chatQuoteStore';
import {
  appendComposerNode, composerDocumentHasContent, composerDocumentProjectedText, composerDocumentsEqual, emptyComposerDocument,
  migrateLegacyComposerDraft, resolveComposerDraftSyncAction, textComposerDocument, type ComposerDocument,
} from '@/session/composerDocument';
import { createComposerDraftSource, type ComposerDraftSource } from '@/session/composerDraftSource';
import {
  composerDraftEditedAt, flushComposerDraftWrites, readComposerDocumentDraft, readComposerDocumentDraftSync,
  readComposerDraft, readComposerDraftSync, saveComposerDocumentDraft, saveComposerDraft,
} from '@/session/composerDraftStore';
import { mergePathIntoComposerDraft } from '@/session/fileBrowserActions';

vi.mock('@/session/remoteMediaDiskCache', () => ({ imageMimeFromUrl: vi.fn() }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async () => null),
    setItem: vi.fn(async () => undefined),
    removeItem: vi.fn(async () => undefined),
    multiGet: vi.fn(async (keys: readonly string[]) => keys.map((key) => [key, null])),
    multiSet: vi.fn(async () => undefined),
    multiRemove: vi.fn(async () => undefined),
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

interface RouteParams {
  draft?: string;
  focusComposerRequestKey?: string;
}

interface ScreenProps {
  sessionId: string;
  deviceId: string;
  params: RouteParams;
  t: (key: string) => string;
}

interface ScreenState {
  applyComposerDocument: (document: ComposerDocument, options?: { persist?: boolean }) => void;
  composerDraftHydrated: boolean;
  composerDraftSource: ComposerDraftSource;
}

const page = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');

function pageSlice(startText: string, endText: string): string {
  const start = page.indexOf(startText);
  const end = page.indexOf(endText, start);
  if (start < 0 || end < 0) throw new Error(`Missing page section: ${startText}`);
  return page.slice(start, end);
}

const compiledScreen = ts.transpileModule(`
${pageSlice('function readImmediateComposerDraftScope(', 'const MemoizedSessionScreenContent')}
(function useSessionComposerDraft({ sessionId, deviceId, params, t }) {
  const routeDraft = params.draft ?? null;
  const routeFocusComposerRequestKey = params.focusComposerRequestKey ?? null;
  ${pageSlice('const activeComposerDraftScopeKey = ', 'const conversationShareSvgRef')}
  ${pageSlice('const applyComposerDocument = useCallback(', 'const applyComposerDraft = useCallback(')}
  ${pageSlice('useEffect(() => {\n    const key = activeComposerDraftScopeKey;', 'useEffect(() => {\n    if (!composerDraftHydrated')}
  return { applyComposerDocument, composerDraftHydrated, composerDraftSource };
});
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

let root: Root | undefined;
afterEach(async () => {
  act(() => root?.unmount());
  root = undefined;
  await flushComposerDraftWrites();
});

async function mountSession(sessionId: string) {
  const applyToInput = vi.fn();
  const queueEditingRef: { current: object | null } = { current: null };
  const messageEditingRef: { current: object | null } = { current: null };
  const useSessionComposerDraft = runInNewContext(compiledScreen, {
    useCallback, useEffect, useRef, useState,
    Platform: { OS: 'ios' }, readRouteParam: () => null,
    clearQuotes, getQuotes, hydrateQuotes, resolveOrderedQuoteDraft,
    appendComposerNode, composerDocumentHasContent, composerDocumentProjectedText, composerDocumentsEqual,
    migrateLegacyComposerDraft, resolveComposerDraftSyncAction, createComposerDraftSource,
    composerDraftEditedAt, flushComposerDraftWrites, readComposerDocumentDraft, readComposerDocumentDraftSync,
    readComposerDraft, readComposerDraftSync, saveComposerDocumentDraft, saveComposerDraft,
    composerInputRef: { current: { applyDocumentAndSetSelectionToEnd: applyToInput } },
    queueEditingRef, messageEditingRef,
    recoveredCompanionSource: { current: null }, companionSendNeedsConfirmation: false,
    pendingSkillSelectionRef: { current: null },
    voiceDictionaryLearningTrackerRef: { current: null },
    voiceDictationMarks: { noteDraft: () => undefined },
    voiceDictationScope: () => sessionId,
    sendInFlightRef: { current: false },
    syncedComposerDraftRef: { current: null },
    getMobileAuthOwner: () => ({}),
    isMobileAuthOwnerCurrent: () => true,
    reconcileMobileOutboxDrafts: async () => undefined,
    readSyncedComposerDraft: async () => undefined,
    preserveRecoveredLocalDraft: () => undefined,
    formatRemoteError: String,
    setError: (message: string) => { throw new Error(message); },
  }) as (props: ScreenProps) => ScreenState;

  let state: ScreenState | undefined;
  function Screen(props: ScreenProps) {
    state = useSessionComposerDraft(props);
    return null;
  }
  const current = () => {
    if (!state) throw new Error('Session screen is not mounted');
    return state;
  };
  let props: ScreenProps = { sessionId, deviceId: 'mac', params: {}, t: (key) => key };
  const render = async (next: Partial<ScreenProps> = {}) => {
    props = { ...props, ...next };
    act(() => root?.render(createElement(Screen, { ...props })));
    await act(async () => {
      for (let turn = 0; turn < 50; turn += 1) await Promise.resolve();
    });
    expect(current().composerDraftHydrated).toBe(true);
  };

  root = createRoot(document.createElement('div'));
  await render();
  return {
    applyToInput, messageEditingRef, queueEditingRef, render,
    addFile: (requestKey: string) => render({
      params: { draft: mergePathIntoComposerDraft(sessionId, 'src/app.ts'), focusComposerRequestKey: requestKey },
    }),
    replaceInput: (document: ComposerDocument, options?: { persist?: boolean }) =>
      act(() => current().applyComposerDocument(document, options)),
    inputText: () => current().composerDraftSource.getSnapshot().draft,
    mentions: () => current().composerDraftSource.getSnapshot().document.nodes.filter((node) => node.type === 'mention'),
  };
}

it('adds the same file again after the input was emptied', async () => {
  const session = await mountSession('repeat-after-clear');
  await session.addFile('first');
  expect(session.inputText()).toBe('@src/app.ts ');

  session.replaceInput(emptyComposerDocument());
  expect(session.inputText()).toBe('');
  session.applyToInput.mockClear();

  await session.addFile('second');
  expect(session.inputText()).toBe('@src/app.ts ');
  expect(session.mentions()).toHaveLength(1);
  expect(session.applyToInput).toHaveBeenCalledTimes(1);
  expect(composerDocumentProjectedText(session.applyToInput.mock.calls[0]![0])).toBe('@src/app.ts ');

  session.replaceInput(emptyComposerDocument());
  await session.addFile('third');
  expect(session.inputText()).toBe('@src/app.ts ');
});

it('does not insert a handled request again on unrelated renders', async () => {
  const session = await mountSession('unrelated-renders');
  await session.addFile('first');
  session.replaceInput(emptyComposerDocument());
  await session.addFile('second');
  session.applyToInput.mockClear();

  await session.render({ t: (key) => `translated:${key}` });
  expect(session.mentions()).toHaveLength(1);

  session.replaceInput(emptyComposerDocument());
  await session.render();
  await session.render({ t: (key) => key, deviceId: 'other-mac' });
  expect(session.inputText()).toBe('');
  expect(readComposerDocumentDraftSync('unrelated-renders')).toBeNull();
  expect(session.applyToInput).not.toHaveBeenCalled();
});

it('keeps an emptied input empty when a new request only repeats the old draft text', async () => {
  const session = await mountSession('focus-only-request');
  await session.addFile('first');
  session.replaceInput(emptyComposerDocument());
  await session.render({ params: { draft: '@src/app.ts ', focusComposerRequestKey: 'focus-only' } });
  expect(session.inputText()).toBe('');
});

it.each(['queueEditingRef', 'messageEditingRef'] as const)('leaves the text being edited alone while %s is active', async (editing) => {
  const session = await mountSession(`editing-${editing}`);
  await session.addFile('first');
  session.replaceInput(emptyComposerDocument());
  session[editing].current = {};
  session.replaceInput(textComposerDocument('message being edited'), { persist: false });
  await session.addFile('second');
  expect(session.inputText()).toBe('message being edited');
});
