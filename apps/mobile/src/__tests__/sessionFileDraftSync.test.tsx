// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { act, createElement, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_GET_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  buildAttachmentOssRef,
  type ComposerDraftAttachment,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutation,
  type ComposerDraftRecord,
} from '@cindy/device-link';
import { setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { clearQuotes, getQuotes, hydrateQuotes, resolveOrderedQuoteDraft } from '@/session/chatQuoteStore';
import {
  appendComposerNode,
  applyRemoteSyncedDraftText,
  composerDocumentProjectedText,
  composerDocumentQuotes,
  composerDocumentsEqual,
  emptyComposerDocument,
  mentionComposerNode,
  migrateLegacyComposerDraft,
  reconcileComposerProjectedText,
  resolveComposerDraftSyncAction,
  textComposerDocument,
  type ComposerDocument,
} from '@/session/composerDocument';
import { createComposerDraftSource, type ComposerDraftSource } from '@/session/composerDraftSource';
import {
  clearComposerDrafts,
  composerDraftEditedAt,
  flushComposerDraftWrites,
  isComposerDraftResidentSync,
  readComposerDocumentDraft,
  readComposerDocumentDraftSync,
  readComposerDraft,
  readComposerDraftSync,
  saveComposerDocumentDraft,
  saveComposerDraft,
} from '@/session/composerDraftStore';
import * as fileBrowserActions from '@/session/fileBrowserActions';
const {
  mergePathIntoComposerDraft,
  mergePathIntoComposerDraftAfterSyncLoad,
} = fileBrowserActions;
import {
  hasSyncedComposerDraft,
  isSyncedComposerDraftObserved,
  preserveRecoveredLocalDraft,
  readSyncedComposerDraft,
  readSyncedComposerDraftSync,
  resetSyncedComposerDraftStoreForTest,
  writeSyncedComposerDraft,
} from '@/session/syncedComposerDraftStore';
import {
  resetUseSyncedComposerDraftForTest,
  useSyncedComposerDraft,
  type UseSyncedComposerDraftResult,
} from '@/session/useSyncedComposerDraft';
import type { RemoteSerializedAttachment } from '@/session/types';
import type { ChatFileChipMenuActionKey } from '@/session/chatFileChipMenuModel';
import type { ChatFilePathTarget } from '@/session/chatFilePathContext';

const storageMap = vi.hoisted(() => new Map<string, string>());
const storageGetGate = vi.hoisted(() => ({
  current: null as null | { keyPrefix: string; promise: Promise<void>; release: () => void; fail?: boolean },
}));
const draftPushListeners = vi.hoisted(
  () => new Set<(deviceId: string, event: ComposerDraftChangedEvent) => void>(),
);

vi.mock('@/session/remoteMediaDiskCache', () => ({ imageMimeFromUrl: vi.fn() }));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => {
      const gate = storageGetGate.current;
      if (gate && key.startsWith(gate.keyPrefix)) {
        await gate.promise;
        if (gate.fail) {
          throw new Error('STORAGE_READ_FAILED');
        }
      }
      return storageMap.get(key) ?? null;
    }),
    setItem: vi.fn(async (key: string, value: string) => {
      storageMap.set(key, value);
    }),
    removeItem: vi.fn(async (key: string) => {
      storageMap.delete(key);
    }),
    getAllKeys: vi.fn(async () => [...storageMap.keys()]),
    multiGet: vi.fn(async (keys: readonly string[]) =>
      keys.map((key): [string, string | null] => [key, storageMap.get(key) ?? null])),
    multiSet: vi.fn(async (entries: readonly [string, string][]) => {
      for (const [key, value] of entries) storageMap.set(key, value);
    }),
    multiRemove: vi.fn(async (keys: readonly string[]) => {
      for (const key of keys) storageMap.delete(key);
    }),
  },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  subscribeRemoteComposerDraftChanged: (
    listener: (deviceId: string, event: ComposerDraftChangedEvent) => void,
  ) => {
    draftPushListeners.add(listener);
    return () => {
      draftPushListeners.delete(listener);
    };
  },
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const sessionPage = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');
const fileBrowserPage = readFileSync('app/files/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');
const filePreviewPage = readFileSync('app/files/preview/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');

function sliceSource(source: string, startText: string, endText: string): string {
  const start = source.indexOf(startText);
  const end = source.indexOf(endText, start);
  if (start < 0 || end < 0) throw new Error(`Missing source section: ${startText}`);
  return source.slice(start, end);
}

const compiledSessionHarness = ts.transpileModule(`
${sliceSource(sessionPage, 'function readImmediateComposerDraftScope(', 'const MemoizedSessionScreenContent')}
(function useSessionFileDraftSync({ sessionId, deviceId, params, remoteHistoryAvailable, invoke, t }) {
  const routeDraft = params.draft ?? null;
  const routeFocusComposerRequestKey = params.focusComposerRequestKey ?? null;
  const preserveLocalDraftOnRebind = false;
  const auth = { deviceId: 'mobile-phone' };
  const [queueEditing, setQueueEditing] = useState(false);
  const [messageEditing, setMessageEditing] = useState(false);
  const isCompanionSubpage = false;
  const deviceName = 'Mac';
  ${sliceSource(sessionPage, 'const [attachments, setAttachments] = useState', 'const [goalBusy, setGoalBusy]')}
  const composerAnnotationsRef = useRef(null);
  const insertUploadedAttachment = (current, item) => [...current, item];
  const { onUploaded } = { ${sliceSource(sessionPage, 'onUploaded: (rawAttachment, candidate) => {', 'onError: setAttachmentError,')} };
  useLayoutEffect(() => {
    if (restoredUpload) onUploaded(restoredUpload, { kind: 'image', uri: 'file:///preview.png', sourceId: 'photo' });
  }, []);
  const setChipMenuTarget = () => undefined;
  const openChatPathTarget = () => undefined;
  const shareChipFile = async () => undefined;
  const showTransientNotice = () => undefined;
  ${sliceSource(sessionPage, 'const activeComposerDraftScopeKey = ', 'const conversationShareSvgRef')}
  ${sliceSource(sessionPage, 'const applyComposerDocument = useCallback(', 'const applyRichComposerChange = useCallback(')}
  ${sliceSource(sessionPage, 'useEffect(() => {\n    const key = activeComposerDraftScopeKey;', 'useEffect(() => {\n    if (!composerDraftHydrated')}
  ${sliceSource(sessionPage, 'const syncedComposerDraft = useSyncedComposerDraft({', 'const shareLightboxImage =')}
  ${sliceSource(sessionPage, 'const handleChipMenuAction = useCallback(', 'handleChipMenuActionRef.current = handleChipMenuAction;')}
  return {
    applyComposerDocument,
    composerDraftHydrated,
    composerDraftSource,
    handleChipMenuAction,
    setQueueEditing,
    setMessageEditing,
    syncedComposerDraft,
    attachments,
    attachmentPreviews,
    mediaAssetAttachments,
  };
});
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const compiledFileBrowserActions = ts.transpileModule(`
(function useFileBrowserSendActions({ sessionId, deviceId, relPath, router, screenFocused = true }) {
  const setContextItem = () => undefined;
  const absolutePathOf = (p) => '/repo/' + p;
  ${sliceSource(fileBrowserPage, 'const sendToSessionScopeRef = useRef(', 'const exportRunRef = useRef')}
  const setTitleMenuOpen = () => undefined;
  ${sliceSource(fileBrowserPage, 'const sendCurrentDirToSession = useCallback(', 'const setViewModePersist = useCallback(')}
  return { sendItemToSession, sendCurrentDirToSession };
});
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

const compiledFilePreviewAction = ts.transpileModule(`
(function useFilePreviewSendAction({ sessionId, deviceId, router, screenFocused = true }) {
  ${sliceSource(filePreviewPage, 'const sendToSessionScopeRef = useRef(', 'const lightboxImages = useMemo(')}
  return { sendToSession };
});
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;

interface RouteParams {
  draft?: string;
  focusComposerRequestKey?: string;
}

interface SessionHarnessProps {
  sessionId: string;
  deviceId: string;
  params: RouteParams;
  remoteHistoryAvailable: boolean;
  invoke: RemoteInvoke;
  t: (key: string) => string;
}

interface SessionHarnessState {
  applyComposerDocument: (document: ComposerDocument, options?: { persist?: boolean; preserveEditedAt?: boolean }) => void;
  composerDraftHydrated: boolean;
  composerDraftSource: ComposerDraftSource;
  handleChipMenuAction: (key: ChatFileChipMenuActionKey, target: ChatFilePathTarget) => void;
  setQueueEditing: (active: boolean) => void;
  setMessageEditing: (active: boolean) => void;
  syncedComposerDraft: UseSyncedComposerDraftResult;
  attachments: RemoteSerializedAttachment[];
  attachmentPreviews: Record<string, string>;
  mediaAssetAttachments: Record<string, string>;
}

function createHostDraftBackend() {
  const drafts = new Map<string, ComposerDraftRecord>();
  let nextRevision = 1;
  let failNextSetText = false;
  const calls: Array<{ channel: string; op?: string; text?: string; baseRevision?: number }> = [];

  const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
    if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
      const sessionKey = String(args[0] ?? '');
      calls.push({ channel });
      const draft = drafts.get(sessionKey) ?? null;
      return {
        sessionKey,
        revision: draft?.revision ?? Math.max(0, nextRevision - 1),
        draft: draft ? { ...draft, attachments: [...draft.attachments] } : null,
      };
    }
    if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
      const mutation = args[0] as ComposerDraftMutation;
      calls.push({
        channel,
        op: mutation.op,
        ...('text' in mutation ? { text: mutation.text } : {}),
        ...('baseRevision' in mutation ? { baseRevision: mutation.baseRevision } : {}),
      });
      if (mutation.op === 'setText') {
        if (failNextSetText) {
          failNextSetText = false;
          throw new Error('TRANSIENT_SET_TEXT_FAILURE');
        }
        const existing = drafts.get(mutation.sessionKey) ?? null;
        if (
          existing
          && mutation.baseRevision !== undefined
          && mutation.baseRevision < existing.revision
          && (mutation.updatedAt ?? Date.now()) < existing.updatedAt
        ) {
          return {
            applied: false,
            revision: existing.revision,
            draft: { ...existing, attachments: [...existing.attachments] },
          };
        }
        const revision = nextRevision++;
        const attachments: ComposerDraftAttachment[] = existing ? [...existing.attachments] : [];
        if (mutation.text.trim().length === 0 && attachments.length === 0) {
          drafts.delete(mutation.sessionKey);
          return { applied: true, revision, draft: null, clearedAt: Date.now() };
        }
        const next: ComposerDraftRecord = {
          sessionKey: mutation.sessionKey,
          text: mutation.text,
          attachments,
          revision,
          updatedAt: mutation.updatedAt ?? Date.now(),
          sourceDeviceId: 'mobile-phone',
        };
        drafts.set(mutation.sessionKey, next);
        return {
          applied: true,
          revision,
          draft: { ...next, attachments: [...next.attachments] },
        };
      }
      if (mutation.op === 'addAttachment') {
        const revision = nextRevision++;
        const next: ComposerDraftRecord = {
          sessionKey: mutation.sessionKey,
          text: drafts.get(mutation.sessionKey)?.text ?? '',
          attachments: [{ ...mutation.attachment, addedAt: Date.now() }],
          revision,
          updatedAt: Date.now(),
          sourceDeviceId: 'mobile-phone',
        };
        drafts.set(mutation.sessionKey, next);
        return { applied: true, revision, draft: next };
      }
      if (mutation.op === 'clear') {
        const revision = nextRevision++;
        drafts.delete(mutation.sessionKey);
        return { applied: true, revision, draft: null, clearedAt: Date.now() };
      }
    }
    throw new Error(`Unexpected channel: ${channel}`);
  });

  return {
    calls,
    drafts,
    invoke: invoke as unknown as RemoteInvoke,
    failNextSetTextOnce() {
      failNextSetText = true;
    },
    seedDesktopDraft(sessionKey: string, text: string, attachments: ComposerDraftAttachment[] = []) {
      const revision = nextRevision++;
      const record: ComposerDraftRecord = {
        sessionKey,
        text,
        attachments,
        revision,
        updatedAt: Date.now(),
        sourceDeviceId: 'desktop-host',
      };
      drafts.set(sessionKey, record);
      return record;
    },
  };
}

let root: Root | undefined;
const extraRoots: Root[] = [];

async function settleAsync(ms = 0) {
  await act(async () => {
    if (ms > 0) await vi.advanceTimersByTimeAsync(ms);
    for (let turn = 0; turn < 30; turn += 1) await Promise.resolve();
  });
}

async function mountSyncedSession(
  sessionId: string,
  host: ReturnType<typeof createHostDraftBackend>,
  initialParams: RouteParams = {},
  initialRemoteHistoryAvailable = true,
  mountOptions?: { invoke?: RemoteInvoke; keepExistingRoot?: boolean; restoredUpload?: RemoteSerializedAttachment },
) {
  const deviceId = 'mac-host';
  const applyToInput = vi.fn();
  const queueEditingRef: { current: object | null } = { current: null };
  const messageEditingRef: { current: object | null } = { current: null };
  const sendInFlightRef = { current: false };
  const useSessionFileDraftSync = runInNewContext(compiledSessionHarness, {
    takeUploadedSource: () => undefined,
    deliverCompletedUploads: () => undefined,
    sessionRemovedKeyRef: { current: null },
    currentSession: undefined,
    restoredUpload: mountOptions?.restoredUpload,
    useLayoutEffect,
    useRemoteDraftImagePreviews: () => undefined,
    useCallback,
    useEffect,
    useRef,
    useState,
    Platform: { OS: 'ios' },
    readRouteParam: () => null,
    clearQuotes,
    getQuotes,
    hydrateQuotes,
    resolveOrderedQuoteDraft,
    appendComposerNode,
    applyRemoteSyncedDraftText,
    composerDocumentProjectedText,
    composerDocumentsEqual,
    migrateLegacyComposerDraft,
    reconcileComposerProjectedText,
    resolveComposerDraftSyncAction,
    textComposerDocument,
    createComposerDraftSource,
    composerDraftEditedAt,
    flushComposerDraftWrites,
    isComposerDraftResidentSync,
    readComposerDocumentDraft,
    readComposerDocumentDraftSync,
    readComposerDraft,
    readComposerDraftSync,
    saveComposerDocumentDraft,
    saveComposerDraft,
    isSyncedComposerDraftObserved,
    preserveRecoveredLocalDraft,
    readSyncedComposerDraft,
    useSyncedComposerDraft,
    appendPathToComposerDocument: (fileBrowserActions as Record<string, unknown>).appendPathToComposerDocument,
    mergePathIntoComposerDraft,
    isSharedTaskPeer: () => false,
    parentRelPath: () => '',
    Clipboard: { setStringAsync: async () => true },
    Alert: { alert: () => undefined },
    router: { push: () => undefined },
    composerInputRef: { current: { applyDocumentAndSetSelectionToEnd: applyToInput } },
    queueEditingRef,
    messageEditingRef,
    pendingSkillSelectionRef: { current: null },
    voiceDictionaryLearningTrackerRef: { current: null },
    voiceDictationMarks: { noteDraft: () => undefined },
    voiceDictationScope: () => sessionId,
    sendInFlightRef,
    getMobileAuthOwner: () => ({ accountKey: 'acct-1', generation: 1 }),
    isMobileAuthOwnerCurrent: () => true,
    reconcileMobileOutboxDrafts: async () => undefined,
    formatRemoteError: String,
    setError: (message: string) => {
      throw new Error(message);
    },
  }) as (props: SessionHarnessProps) => SessionHarnessState;

  let navigatedParams: RouteParams | null = null;
  const router = {
    navigate: vi.fn((target: { pathname: string; params: Record<string, string> }) => {
      navigatedParams = {
        draft: target.params.draft,
        focusComposerRequestKey: target.params.focusComposerRequestKey,
      };
    }),
  };

  const buildFileBrowserActions = runInNewContext(compiledFileBrowserActions, {
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useRef: <T,>(initial: T) => ({ current: initial }),
    useFocusEffect: (effect: () => (() => void) | void) => {
      effect();
    },
    buildMobileRemoteFileAttachment: () => null,
    queueComposerAttachment: () => undefined,
    mergePathIntoComposerDraftAfterSyncLoad,
  }) as (ctx: { sessionId: string; deviceId: string; relPath: string; router: typeof router; screenFocused?: boolean }) => {
    sendItemToSession: (item: { kind: 'file' | 'dir'; relPath: string; thumb: string; sizeBytes: number }) => void;
    sendCurrentDirToSession: () => void;
  };

  const buildFilePreviewAction = runInNewContext(compiledFilePreviewAction, {
    useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
    useRef: <T,>(initial: T) => ({ current: initial }),
    useFocusEffect: (effect: () => (() => void) | void) => {
      effect();
    },
    mergePathIntoComposerDraftAfterSyncLoad,
  }) as (ctx: { sessionId: string; deviceId: string; router: typeof router; screenFocused?: boolean }) => {
    sendToSession: (item: { relPath: string }) => void;
  };

  let state: SessionHarnessState | undefined;
  function Screen(props: SessionHarnessProps) {
    state = useSessionFileDraftSync(props);
    return null;
  }
  const current = () => {
    if (!state) throw new Error('Session screen is not mounted');
    return state;
  };

  let props: SessionHarnessProps = {
    sessionId,
    deviceId,
    params: initialParams,
    remoteHistoryAvailable: initialRemoteHistoryAvailable,
    invoke: mountOptions?.invoke ?? host.invoke,
    t: (key) => key,
  };

  const mountedRoot = createRoot(document.createElement('div'));
  if (mountOptions?.keepExistingRoot) {
    extraRoots.push(mountedRoot);
  } else {
    root = mountedRoot;
  }

  const render = async (next: Partial<SessionHarnessProps> = {}) => {
    props = { ...props, ...next };
    act(() => mountedRoot.render(createElement(Screen, { ...props })));
    await settleAsync();
    expect(current().composerDraftHydrated).toBe(true);
  };

  await render();

  return {
    deviceId,
    render,
    current,
    applyToInput,
    unmount: () => {
      act(() => mountedRoot.unmount());
      if (root === mountedRoot) root = undefined;
    },
    typeDocument: async (document: ComposerDocument, waitMs = 500) => {
      act(() => current().applyComposerDocument(document));
      await settleAsync(waitMs);
    },
    sendFromFileBrowser: async (relPath: string, kind: 'file' | 'dir' = 'file') => {
      navigatedParams = null;
      const { sendItemToSession } = buildFileBrowserActions({ sessionId, deviceId, relPath: '', router });
      sendItemToSession({ kind, relPath, thumb: 'text', sizeBytes: 120 });
      await settleAsync();
      expect(navigatedParams).not.toBeNull();
      await render({ params: navigatedParams! });
      await settleAsync(500);
    },
    sendCurrentDirFromFileBrowser: async (relPath: string) => {
      navigatedParams = null;
      const { sendCurrentDirToSession } = buildFileBrowserActions({ sessionId, deviceId, relPath, router });
      sendCurrentDirToSession();
      await settleAsync();
      expect(navigatedParams).not.toBeNull();
      await render({ params: navigatedParams! });
      await settleAsync(500);
    },
    sendFromFilePreview: async (relPath: string) => {
      navigatedParams = null;
      const { sendToSession } = buildFilePreviewAction({ sessionId, deviceId, router });
      sendToSession({ relPath });
      await settleAsync();
      expect(navigatedParams).not.toBeNull();
      await render({ params: navigatedParams! });
      await settleAsync(500);
    },
    longPressChatFile: async (relPath: string, kind: 'file' | 'directory' = 'file', waitMs = 0) => {
      act(() => {
        current().handleChipMenuAction('sendToSession', {
          absPath: `/repo/${relPath}`,
          relPath,
          kind,
        });
      });
      await settleAsync(waitMs);
    },
    beginEdit: async (mode: 'queue' | 'message', editingText: string) => {
      const stashedDocument = current().composerDraftSource.getSnapshot().document;
      const ref = mode === 'queue' ? queueEditingRef : messageEditingRef;
      ref.current = { clientId: `${mode}-1`, stashedDocument };
      act(() => {
        if (mode === 'queue') current().setQueueEditing(true);
        else current().setMessageEditing(true);
        current().applyComposerDocument(textComposerDocument(editingText), { persist: false });
      });
      await settleAsync();
      return stashedDocument;
    },
    cancelEdit: async (mode: 'queue' | 'message', stashedDocument: ComposerDocument) => {
      const ref = mode === 'queue' ? queueEditingRef : messageEditingRef;
      ref.current = null;
      act(() => {
        if (mode === 'queue') current().setQueueEditing(false);
        else current().setMessageEditing(false);
        current().applyComposerDocument(stashedDocument);
      });
      await settleAsync(500);
    },
    saveEdit: async (mode: 'queue' | 'message', stashedDocument: ComposerDocument) => {
      const submittedDocument = current().composerDraftSource.getSnapshot().document;
      const submittedText = composerDocumentProjectedText(submittedDocument);
      const ref = mode === 'queue' ? queueEditingRef : messageEditingRef;
      ref.current = null;
      act(() => {
        if (mode === 'queue') current().setQueueEditing(false);
        else current().setMessageEditing(false);
        current().applyComposerDocument(stashedDocument);
      });
      await settleAsync(500);
      return { submittedText, submittedDocument };
    },
    switchSession: async (nextSessionId: string) => {
      queueEditingRef.current = null;
      messageEditingRef.current = null;
      act(() => {
        current().setQueueEditing(false);
        current().setMessageEditing(false);
      });
      await render({ sessionId: nextSessionId, params: {} });
      await settleAsync(500);
    },
    disconnect: async () => {
      await render({ remoteHistoryAvailable: false });
    },
    clearAsSent: async () => {
      sendInFlightRef.current = true;
      try {
        act(() => current().applyComposerDocument(emptyComposerDocument()));
      } finally {
        sendInFlightRef.current = false;
      }
      await settleAsync();
    },
    reconnect: async () => {
      await render({ remoteHistoryAvailable: true });
      await settleAsync(500);
    },
    inputText: () => current().composerDraftSource.getSnapshot().draft,
    document: () => current().composerDraftSource.getSnapshot().document,
    mentions: () => current().composerDraftSource.getSnapshot().document.nodes.filter((node) => node.type === 'mention'),
  };
}

describe('session file send draft sync', () => {
  beforeEach(async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-12-28T10:00:00.000Z'));
    storageGetGate.current?.release();
    storageGetGate.current = null;
    storageMap.clear();
    draftPushListeners.clear();
    setMobileAuthOwner('acct-1');
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    await clearComposerDrafts();
  });

  afterEach(async () => {
    storageGetGate.current?.release();
    storageGetGate.current = null;
    act(() => {
      root?.unmount();
      while (extraRoots.length > 0) extraRoots.pop()?.unmount();
    });
    root = undefined;
    await flushComposerDraftWrites();
    await clearComposerDrafts();
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    vi.useRealTimers();
  });

  it('keeps file sent from file browser and syncs it to desktop when composer already has synced text', async () => {
    const sessionId = 'file-browser-with-existing-text';
    const host = createHostDraftBackend();
    const session = await mountSyncedSession(sessionId, host);

    await session.typeDocument(textComposerDocument('帮我看看'));
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看');
    expect(readSyncedComposerDraftSync(session.deviceId, sessionId)?.dirtyText).toBeUndefined();

    await session.sendFromFileBrowser('src/a.ts');

    expect(session.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(session.mentions()).toMatchObject([{ kind: 'file', raw: '@src/a.ts' }]);
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/a.ts ');
    expect(readComposerDraftSync(sessionId)).toBe('帮我看看 @src/a.ts ');
  });

  it('keeps file sent from preview screen and directory sent from file browser when composer already has synced text', async () => {
    const sessionId = 'file-preview-and-dir-with-existing-text';
    const host = createHostDraftBackend();
    const session = await mountSyncedSession(sessionId, host);

    await session.typeDocument(textComposerDocument('帮我看看'));
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看');

    await session.sendFromFilePreview('src/preview.ts');
    expect(session.inputText()).toBe('帮我看看 @src/preview.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/preview.ts ');

    await session.sendCurrentDirFromFileBrowser('src/components');
    expect(session.inputText()).toBe('帮我看看 @src/preview.ts @src/components/ ');
    expect(session.mentions()).toMatchObject([
      { kind: 'file', raw: '@src/preview.ts' },
      { kind: 'dir', raw: '@src/components/' },
    ]);
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/preview.ts @src/components/ ');
  });

  it('keeps file added by long-pressing a chat file chip across disconnect and reconnect', async () => {
    const sessionId = 'chat-chip-long-press-reconnect';
    const host = createHostDraftBackend();
    const session = await mountSyncedSession(sessionId, host);

    await session.typeDocument(textComposerDocument('帮我看看'));
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看');

    await session.disconnect();
    await session.longPressChatFile('src/a.ts');
    expect(session.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看');

    await session.reconnect();

    expect(session.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(session.mentions()).toMatchObject([{ kind: 'file', raw: '@src/a.ts' }]);
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/a.ts ');
    expect(readComposerDraftSync(sessionId)).toBe('帮我看看 @src/a.ts ');
  });

  it('preserves existing quote and mention nodes when sending another file to chat', async () => {
    const sessionId = 'preserve-structured-nodes';
    const host = createHostDraftBackend();
    const session = await mountSyncedSession(sessionId, host);

    let structured = textComposerDocument('帮我看看 ');
    structured = appendComposerNode(structured, { type: 'quote', quote: { text: 'quoted snippet', sourcePath: 'README.md' } });
    structured = appendComposerNode(structured, mentionComposerNode({ type: 'file', relPath: 'src/existing.ts' }));
    structured = appendComposerNode(structured, { type: 'text', text: ' ' });
    await session.typeDocument(structured);
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/existing.ts ');

    await session.sendFromFileBrowser('src/next.ts');

    expect(session.inputText()).toBe('帮我看看 @src/existing.ts @src/next.ts ');
    expect(composerDocumentQuotes(session.document())).toEqual([
      { text: 'quoted snippet', sourcePath: 'README.md' },
    ]);
    expect(session.mentions()).toMatchObject([
      { kind: 'file', raw: '@src/existing.ts' },
      { kind: 'file', raw: '@src/next.ts' },
    ]);
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/existing.ts @src/next.ts ');
  });

  it('handles empty composer, duplicate file path, and existing synced attachments cleanly', async () => {
    const sessionId = 'controls-empty-duplicate-attachments';
    const host = createHostDraftBackend();
    const session = await mountSyncedSession(sessionId, host);

    await session.sendFromFileBrowser('src/a.ts');
    expect(session.inputText()).toBe('@src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('@src/a.ts ');

    const mutateCountBeforeDuplicate = host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL).length;
    await session.sendFromFileBrowser('src/a.ts');
    expect(session.inputText()).toBe('@src/a.ts ');
    expect(session.mentions()).toHaveLength(1);
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(mutateCountBeforeDuplicate);

    const attachment: ComposerDraftAttachment = {
      id: 'att-1',
      name: 'photo.png',
      ext: '.png',
      size: 1024,
      category: 'image',
      mimeType: 'image/png',
      stagedPath: '/tmp/photo.png',
      addedAt: 1000,
    };
    const synced = readSyncedComposerDraftSync(session.deviceId, sessionId)!;
    writeSyncedComposerDraft(session.deviceId, sessionId, {
      ...synced,
      attachments: [attachment],
    }, { immediate: true });
    host.drafts.set(sessionId, {
      ...host.drafts.get(sessionId)!,
      attachments: [attachment],
    });

    await session.sendFromFileBrowser('src/b.ts');
    expect(session.inputText()).toBe('@src/a.ts @src/b.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('@src/a.ts @src/b.ts ');
    expect(host.drafts.get(sessionId)?.attachments).toEqual([attachment]);
    expect(readSyncedComposerDraftSync(session.deviceId, sessionId)?.attachments).toEqual([attachment]);
  });

  it('syncs file added by long-pressing a chat file chip while online without duplicating repeat presses', async () => {
    const sessionId = 'chat-chip-online-sync';
    const host = createHostDraftBackend();
    const session = await mountSyncedSession(sessionId, host);

    await session.typeDocument(textComposerDocument('帮我看看'));
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看');

    await session.longPressChatFile('src/a.ts');
    await settleAsync(500);
    expect(session.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/a.ts ');

    const mutateCount = host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL).length;
    await session.longPressChatFile('src/a.ts');
    await settleAsync(500);
    expect(session.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toHaveLength(mutateCount);
  });

  it.each([true, false])('keeps a restored upload across a cached clear and respects a later desktop clear (online=%s)', async (online) => {
    const sessionId = 'restored-after-send';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'previous draft');
    const first = await mountSyncedSession(sessionId, host);
    await first.disconnect();
    await first.clearAsSent();
    first.unmount();
    expect(readSyncedComposerDraftSync(first.deviceId, sessionId)?.pendingClear?.reason).toBe('sent');

    const path = buildAttachmentOssRef({
      ossKey: 'uploads/photo.png', mimeType: 'image/png', originalName: 'photo.png', size: 2048, sha256: 'f'.repeat(64),
    });
    let releaseGet!: () => void;
    const delayedGet = new Promise<void>(resolve => { releaseGet = resolve; });
    const session = await mountSyncedSession(sessionId, host, {}, online, {
      invoke: async <T,>(deviceId: string, channel: string, args?: unknown[]) => {
        const result = await host.invoke<T>(deviceId, channel, args);
        if (online && channel === COMPOSER_DRAFT_GET_CHANNEL) await delayedGet;
        return result;
      },
      restoredUpload: { id: 'new', name: 'photo.png', path, url: path, ext: '.png', size: 2048, category: 'image', mimeType: 'image/png' },
    });
    expect(session.current().attachments.map(item => item.id)).toEqual(['new']);
    if (!online) await session.reconnect();
    expect(host.calls.map(call => call.op).filter(Boolean)).toEqual(['clear', 'addAttachment']);
    await act(async () => { releaseGet(); });
    expect(session.current().attachments.map(item => item.id)).toEqual(['new']);
    expect(session.inputText()).toBe('');
    expect(session.current().attachmentPreviews).toEqual({ new: 'file:///preview.png' });
    expect(session.current().mediaAssetAttachments).toEqual({ photo: 'new' });
    expect(host.calls.map(call => call.op).filter(Boolean)).toEqual(['clear', 'addAttachment']);
    const draft = host.drafts.get(sessionId)!;
    expect(draft.attachments.map(item => item.id)).toEqual(['new']);

    act(() => {
      for (const listener of draftPushListeners) {
        listener(session.deviceId, {
          sessionKey: sessionId, op: 'clear', draft: null, revision: draft.revision + 1,
          updatedAt: Date.now(), clearedAt: Date.now(), sourceDeviceId: 'desktop-host',
        });
      }
    });
    expect(session.current().attachments).toEqual([]);
    expect(session.current().attachmentPreviews).toEqual({});
    expect(session.current().mediaAssetAttachments).toEqual({});
  });

  it('preserves pending clear metadata when adding a file path offline before reconnecting', async () => {
    const sessionId = 'file-browser-after-pending-clear';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'previous draft');
    const session = await mountSyncedSession(sessionId, host);
    expect(session.inputText()).toBe('previous draft');

    await session.disconnect();
    await session.clearAsSent();
    expect(session.inputText()).toBe('');
    expect(readSyncedComposerDraftSync(session.deviceId, sessionId)?.pendingClear?.reason).toBe('sent');

    await session.sendFromFileBrowser('src/a.ts');
    expect(session.inputText()).toBe('@src/a.ts ');
    expect(readSyncedComposerDraftSync(session.deviceId, sessionId)).toMatchObject({
      text: '@src/a.ts ',
      dirtyText: true,
      pendingClear: expect.objectContaining({ reason: 'sent' }),
    });

    await session.reconnect();
    expect(session.inputText()).toBe('@src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('@src/a.ts ');
    const ops = host.calls
      .filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)
      .map((call) => call.op);
    expect(ops).toEqual(['clear', 'setText']);
  });

  it('does not overwrite an existing desktop draft when sending from preview on an unopened task', async () => {
    const sessionId = 'unopened-task-preview-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'desktop important draft');

    let navigatedParams: RouteParams | null = null;
    const router = {
      navigate: vi.fn((target: { pathname: string; params: Record<string, string> }) => {
        navigatedParams = {
          draft: target.params.draft,
          focusComposerRequestKey: target.params.focusComposerRequestKey,
        };
      }),
    };
    const buildFilePreviewAction = runInNewContext(compiledFilePreviewAction, {
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useRef: <T,>(initial: T) => ({ current: initial }),
      useFocusEffect: (effect: () => (() => void) | void) => {
        effect();
      },
      mergePathIntoComposerDraftAfterSyncLoad,
    }) as (ctx: { sessionId: string; deviceId: string; router: typeof router; screenFocused?: boolean }) => {
      sendToSession: (item: { relPath: string }) => void;
    };

    const { sendToSession } = buildFilePreviewAction({ sessionId, deviceId, router });
    sendToSession({ relPath: 'src/a.ts' });
    await settleAsync();
    expect(navigatedParams).not.toBeNull();
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toBeUndefined();

    const session = await mountSyncedSession(sessionId, host, navigatedParams!);
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
    expect(session.inputText()).toBe('desktop important draft');
  });

  it('does not overwrite an existing desktop draft when home badge preloaded synced cache before unopened preview send', async () => {
    const sessionId = 'unopened-task-after-cold-badge-read';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const seeded = host.seedDesktopDraft(sessionId, 'desktop important draft');
    writeSyncedComposerDraft(deviceId, sessionId, {
      deviceId,
      sessionKey: sessionId,
      text: seeded.text,
      attachments: [],
      revision: seeded.revision,
      updatedAt: seeded.updatedAt,
    }, { immediate: true });
    await settleAsync();
    resetSyncedComposerDraftStoreForTest();
    expect(await hasSyncedComposerDraft(sessionId, deviceId)).toBe(true);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('desktop important draft');

    const merged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('@src/a.ts ');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'desktop important draft',
      revision: seeded.revision,
    });
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    const session = await mountSyncedSession(sessionId, host, {
      draft: merged,
      focusComposerRequestKey: 'unopened-after-badge',
    });
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
    expect(session.inputText()).toBe('desktop important draft');
  });

  it('does not overwrite an existing desktop draft after the observed task draft is evicted from composerDraftStore LRU', async () => {
    const sessionId = 'evicted-observed-task-preview-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'desktop important draft');

    const visited = await mountSyncedSession(sessionId, host);
    expect(visited.inputText()).toBe('desktop important draft');
    await flushComposerDraftWrites(sessionId);
    act(() => root?.unmount());
    root = undefined;

    for (let i = 0; i < 65; i += 1) {
      const otherId = `evict-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();
    expect(readComposerDocumentDraftSync(sessionId)).toBeNull();

    const firstMerged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(firstMerged).toBe('@src/a.ts ');
    const secondMerged = mergePathIntoComposerDraft(sessionId, 'src/b.ts', 'file', deviceId);
    expect(secondMerged).toBe('@src/a.ts @src/b.ts ');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('desktop important draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    host.calls.length = 0;
    const reopened = await mountSyncedSession(sessionId, host, {
      draft: secondMerged,
      focusComposerRequestKey: 'after-eviction',
    });
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
    expect(reopened.inputText()).toBe('desktop important draft');
  });

  it('preserves an unsynced offline draft when its composerDraftStore entry was evicted before preview send', async () => {
    const sessionId = 'evicted-offline-dirty-draft';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();

    const session = await mountSyncedSession(sessionId, host);
    await session.disconnect();
    await session.typeDocument(textComposerDocument('offline important draft'));
    await flushComposerDraftWrites(sessionId);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'offline important draft',
      dirtyText: true,
    });
    act(() => root?.unmount());
    root = undefined;

    for (let i = 0; i < 65; i += 1) {
      const otherId = `evict-offline-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();

    vi.advanceTimersByTime(1000);
    const merged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('@src/a.ts ');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'offline important draft',
      dirtyText: true,
    });

    const reopened = await mountSyncedSession(sessionId, host, {
      draft: merged,
      focusComposerRequestKey: 'after-offline-eviction',
    });
    await settleAsync(500);

    expect(host.drafts.get(sessionId)?.text).toBe('offline important draft');
    expect(reopened.inputText()).toBe('offline important draft');
  });

  it('does not re-mark observation during offline hydrateLocal when cached draft text was not restored before a second file send', async () => {
    const sessionId = 'evicted-offline-two-step-file-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'desktop important draft');

    const visited = await mountSyncedSession(sessionId, host);
    expect(visited.inputText()).toBe('desktop important draft');
    await flushComposerDraftWrites(sessionId);
    act(() => root?.unmount());
    root = undefined;

    for (let i = 0; i < 65; i += 1) {
      const otherId = `evict-two-step-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();
    expect(readComposerDocumentDraftSync(sessionId)).toBeNull();
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('desktop important draft');

    host.calls.length = 0;
    const firstMerged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(firstMerged).toBe('@src/a.ts ');

    const offlineSession = await mountSyncedSession(
      sessionId,
      host,
      { draft: firstMerged, focusComposerRequestKey: 'offline-first-file' },
      false,
    );
    expect(offlineSession.inputText()).toBe('@src/a.ts ');

    await offlineSession.sendFromFileBrowser('src/b.ts');
    expect(offlineSession.inputText()).toBe('@src/a.ts @src/b.ts ');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('desktop important draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    await offlineSession.reconnect();

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
    expect(offlineSession.inputText()).toBe('desktop important draft');
  });

  it('keeps deferred pending text unobserved after a failed setText and successful GET with attachment before a second file send', async () => {
    const sessionId = 'evicted-failed-settext-get-with-attachment';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const attachment: ComposerDraftAttachment = {
      id: 'att-keep',
      name: 'spec.png',
      ext: '.png',
      size: 2048,
      category: 'image',
      mimeType: 'image/png',
      stagedPath: '/tmp/spec.png',
      addedAt: 1000,
    };
    host.seedDesktopDraft(sessionId, '', [attachment]);

    const visited = await mountSyncedSession(sessionId, host);
    await visited.disconnect();
    await visited.typeDocument(textComposerDocument('unsent important text'));
    await flushComposerDraftWrites(sessionId);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'unsent important text',
      dirtyText: true,
      attachments: [attachment],
    });
    act(() => root?.unmount());
    root = undefined;

    for (let i = 0; i < 65; i += 1) {
      const otherId = `evict-att-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();

    const firstMerged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(firstMerged).toBe('@src/a.ts ');

    const session = await mountSyncedSession(
      sessionId,
      host,
      { draft: firstMerged, focusComposerRequestKey: 'offline-first-with-att' },
      false,
    );
    expect(session.inputText()).toBe('@src/a.ts ');

    host.failNextSetTextOnce();
    await session.reconnect();
    expect(session.inputText()).toBe('@src/a.ts ');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'unsent important text',
      dirtyText: true,
    });

    await session.disconnect();
    await session.sendFromFileBrowser('src/b.ts');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'unsent important text',
      dirtyText: true,
    });

    await session.reconnect();
    expect(host.drafts.get(sessionId)?.text).toBe('unsent important text');
    expect(host.drafts.get(sessionId)?.attachments).toEqual([attachment]);
    expect(session.inputText()).toBe('unsent important text');
  });

  it('keeps deferred pending text unobserved after a failed setText and empty GET before a second file send', async () => {
    const sessionId = 'evicted-failed-settext-empty-get';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();

    const visited = await mountSyncedSession(sessionId, host);
    await visited.disconnect();
    await visited.typeDocument(textComposerDocument('unsent text without attachment'));
    await flushComposerDraftWrites(sessionId);
    act(() => root?.unmount());
    root = undefined;

    for (let i = 0; i < 65; i += 1) {
      const otherId = `evict-empty-get-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();

    const firstMerged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    const session = await mountSyncedSession(
      sessionId,
      host,
      { draft: firstMerged, focusComposerRequestKey: 'offline-first-empty-get' },
      false,
    );

    host.failNextSetTextOnce();
    await session.reconnect();
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'unsent text without attachment',
      dirtyText: true,
    });

    await session.disconnect();
    await session.sendFromFileBrowser('src/b.ts');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'unsent text without attachment',
      dirtyText: true,
    });

    await session.reconnect();
    expect(host.drafts.get(sessionId)?.text).toBe('unsent text without attachment');
    expect(session.inputText()).toBe('unsent text without attachment');
  });

  it('keeps the observation guard when sending a chat file chip on an evicted task reopened offline', async () => {
    const sessionId = 'evicted-offline-chat-chip-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'desktop important draft');

    const visited = await mountSyncedSession(sessionId, host);
    expect(visited.inputText()).toBe('desktop important draft');
    await flushComposerDraftWrites(sessionId);
    act(() => root?.unmount());
    root = undefined;

    for (let i = 0; i < 65; i += 1) {
      const otherId = `evict-chip-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();

    host.calls.length = 0;
    const firstMerged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(firstMerged).toBe('@src/a.ts ');

    const offlineSession = await mountSyncedSession(
      sessionId,
      host,
      { draft: firstMerged, focusComposerRequestKey: 'offline-before-chip' },
      false,
    );
    expect(offlineSession.inputText()).toBe('@src/a.ts ');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await offlineSession.longPressChatFile('src/b.ts');
    expect(offlineSession.inputText()).toBe('@src/a.ts @src/b.ts ');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('desktop important draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    await offlineSession.reconnect();
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
    expect(offlineSession.inputText()).toBe('desktop important draft');
  });

  it('reloads evicted synchronized attachments from disk instead of overwriting them when sending a file', async () => {
    const sessionId = 'evicted-synced-cache-keeps-attachments';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const attachment: ComposerDraftAttachment = {
      id: 'att-disk-1',
      name: 'diagram.png',
      ext: '.png',
      size: 4096,
      category: 'image',
      mimeType: 'image/png',
      stagedPath: '/tmp/diagram.png',
      addedAt: 1000,
    };
    host.seedDesktopDraft(sessionId, '帮我看看', [attachment]);

    const visited = await mountSyncedSession(sessionId, host, {}, true, { keepExistingRoot: true });
    expect(visited.inputText()).toBe('帮我看看');
    expect(visited.current().attachments).toHaveLength(1);
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);

    for (let i = 0; i < 129; i += 1) {
      writeSyncedComposerDraft(deviceId, `synced-evict-${i}`, {
        deviceId,
        sessionKey: `synced-evict-${i}`,
        text: `dirty-${i}`,
        attachments: [],
        revision: 1,
        updatedAt: 2000 + i,
        dirtyText: true,
      }, { immediate: true });
    }
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toBeUndefined();
    expect(readComposerDraftSync(sessionId)).toBe('帮我看看');

    const merged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('帮我看看 @src/a.ts ');
    await settleAsync();
    visited.unmount();

    const reopenedOffline = await mountSyncedSession(
      sessionId,
      host,
      { draft: merged, focusComposerRequestKey: 'offline-after-synced-evict' },
      false,
    );
    await settleAsync();

    expect(reopenedOffline.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(reopenedOffline.current().attachments.map((item) => item.id)).toEqual(['att-disk-1']);
    expect(await readSyncedComposerDraft(deviceId, sessionId)).toMatchObject({
      text: '帮我看看 @src/a.ts ',
      dirtyText: true,
      attachments: [attachment],
    });
  });

  it('does not overwrite desktop draft when sending a chat file chip on a still-mounted session whose local cache was evicted', async () => {
    const sessionId = 'mounted-evicted-chat-chip-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'desktop important draft');

    const session = await mountSyncedSession(sessionId, host);
    expect(session.inputText()).toBe('desktop important draft');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);
    await flushComposerDraftWrites(sessionId);

    for (let i = 0; i < 65; i += 1) {
      const otherId = `mounted-evict-other-${i}`;
      const otherDoc = textComposerDocument(`other draft ${i}`);
      saveComposerDocumentDraft(otherId, otherDoc);
      saveComposerDraft(otherId, `other draft ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(readComposerDraftSync(sessionId)).toBeNull();
    expect(isComposerDraftResidentSync(sessionId)).toBe(false);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    host.calls.length = 0;
    await session.longPressChatFile('src/a.ts');
    await settleAsync(500);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('desktop important draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    await session.longPressChatFile('src/b.ts');
    await settleAsync(500);
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop important draft');
  });

  it('preserves foreground pending edit when a retained composer receives a delayed GET before a chat file chip send', async () => {
    const sessionId = 'dual-mounted-delayed-get-chat-chip';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const oldHostDraft = host.seedDesktopDraft(sessionId, 'old host text');

    let resolveRetainedGet: ((value: unknown) => void) | undefined;
    const retainedInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return new Promise((resolve) => {
          resolveRetainedGet = resolve;
        });
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    const retained = await mountSyncedSession(sessionId, host, {}, true, {
      invoke: retainedInvoke,
      keepExistingRoot: true,
    });
    expect(resolveRetainedGet).toBeDefined();

    const foreground = await mountSyncedSession(sessionId, host, {}, false);
    await foreground.typeDocument(textComposerDocument('foreground complete unsent edit'), 0);
    expect(readComposerDraftSync(sessionId)).toBe('foreground complete unsent edit');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'foreground complete unsent edit',
      dirtyText: true,
    });

    await act(async () => {
      resolveRetainedGet!({
        sessionKey: sessionId,
        revision: oldHostDraft.revision,
        draft: { ...oldHostDraft, attachments: [] },
      });
      await Promise.resolve();
    });
    await settleAsync();

    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'foreground complete unsent edit',
      dirtyText: true,
    });

    await foreground.longPressChatFile('src/a.ts');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'foreground complete unsent edit',
      dirtyText: true,
    });

    await foreground.reconnect();
    expect(host.drafts.get(sessionId)?.text).toBe('foreground complete unsent edit');
    retained.unmount();
  });

  it('keeps an unobserved offline dirty draft unobserved when a retained composer receives a delayed GET', async () => {
    const sessionId = 'dual-mounted-unobserved-offline-dirty';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const oldHostDraft = host.seedDesktopDraft(sessionId, 'old host text');

    let resolveRetainedGet: ((value: unknown) => void) | undefined;
    const retainedInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return new Promise((resolve) => {
          resolveRetainedGet = resolve;
        });
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    const retained = await mountSyncedSession(sessionId, host, {}, true, {
      invoke: retainedInvoke,
      keepExistingRoot: true,
    });
    expect(resolveRetainedGet).toBeDefined();

    const visited = await mountSyncedSession(sessionId, host, {}, false);
    await visited.typeDocument(textComposerDocument('offline complete draft'), 0);
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);
    visited.unmount();

    for (let i = 0; i < 65; i += 1) {
      const otherId = `dual-evict-other-${i}`;
      saveComposerDocumentDraft(otherId, textComposerDocument(`other ${i}`));
      saveComposerDraft(otherId, `other ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    expect(isComposerDraftResidentSync(sessionId)).toBe(false);

    const previewMerged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(previewMerged).toBe('@src/a.ts ');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    const foreground = await mountSyncedSession(
      sessionId,
      host,
      { draft: previewMerged, focusComposerRequestKey: 'offline-dual-reopen' },
      false,
    );
    expect(foreground.inputText()).toBe('@src/a.ts ');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await act(async () => {
      resolveRetainedGet!({
        sessionKey: sessionId,
        revision: oldHostDraft.revision,
        draft: { ...oldHostDraft, attachments: [] },
      });
      await Promise.resolve();
    });
    await settleAsync();

    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await foreground.longPressChatFile('src/b.ts');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'offline complete draft',
      dirtyText: true,
    });

    await foreground.reconnect();
    expect(host.drafts.get(sessionId)?.text).toBe('offline complete draft');
    retained.unmount();
  });

  it('keeps foreground pending edit unobserved when a retained composer receives an attachment push or empty GET', async () => {
    const sessionId = 'dual-mounted-attachment-push-and-empty-get';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();

    let resolveRetainedGet: ((value: unknown) => void) | undefined;
    const retainedInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return new Promise((resolve) => {
          resolveRetainedGet = resolve;
        });
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    const retained = await mountSyncedSession(sessionId, host, {}, true, {
      invoke: retainedInvoke,
      keepExistingRoot: true,
    });
    expect(resolveRetainedGet).toBeDefined();

    const foreground = await mountSyncedSession(sessionId, host, {}, false);
    await foreground.typeDocument(textComposerDocument('foreground unsent edit'), 0);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    act(() => {
      for (const listener of draftPushListeners) {
        listener(deviceId, {
          sessionKey: sessionId,
          op: 'addAttachment',
          revision: 1,
          updatedAt: 1000,
          draft: {
            sessionKey: sessionId,
            text: '',
            attachments: [
              {
                id: 'att-push-1',
                name: 'note.txt',
                ext: '.txt',
                size: 16,
                category: 'file',
                mimeType: 'text/plain',
                stagedPath: '/tmp/note.txt',
                addedAt: 1000,
              },
            ],
            revision: 1,
            updatedAt: 1000,
          },
        });
      }
    });
    await settleAsync();
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await act(async () => {
      resolveRetainedGet!({
        sessionKey: sessionId,
        revision: 1,
        draft: null,
      });
      await Promise.resolve();
    });
    await settleAsync();
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await foreground.longPressChatFile('src/c.ts');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'foreground unsent edit',
      dirtyText: true,
    });

    await foreground.reconnect();
    expect(host.drafts.get(sessionId)?.text).toBe('foreground unsent edit');
    retained.unmount();
  });

  it('does not restore observation after a foreground write settles when a retained composer polluted the resident cache', async () => {
    const sessionId = 'dual-mounted-polluted-cache-after-write-settles';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const oldHostDraft = host.seedDesktopDraft(sessionId, 'old host text');

    let resolveRetainedGet: ((value: unknown) => void) | undefined;
    const retainedInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        return new Promise((resolve) => {
          resolveRetainedGet = resolve;
        });
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    const retained = await mountSyncedSession(sessionId, host, {}, true, {
      invoke: retainedInvoke,
      keepExistingRoot: true,
    });
    expect(resolveRetainedGet).toBeDefined();

    const foreground = await mountSyncedSession(sessionId, host, {}, true);
    expect(foreground.inputText()).toBe('old host text');

    await foreground.typeDocument(textComposerDocument('foreground complete draft'), 0);
    expect(host.drafts.get(sessionId)?.text).toBe('old host text');
    expect(readComposerDraftSync(sessionId)).toBe('foreground complete draft');

    await act(async () => {
      resolveRetainedGet!({
        sessionKey: sessionId,
        revision: oldHostDraft.revision,
        draft: { ...oldHostDraft, attachments: [] },
      });
      await Promise.resolve();
    });
    await settleAsync();
    expect(readComposerDraftSync(sessionId)).toBe('old host text');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    retained.unmount();

    await settleAsync(500);
    expect(host.drafts.get(sessionId)?.text).toBe('foreground complete draft');

    const settledHostDraft = host.drafts.get(sessionId)!;
    act(() => {
      for (const listener of draftPushListeners) {
        listener(deviceId, {
          sessionKey: sessionId,
          op: 'setText',
          revision: settledHostDraft.revision,
          updatedAt: settledHostDraft.updatedAt,
          draft: { ...settledHostDraft, attachments: [] },
        });
      }
    });
    await settleAsync();

    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    host.calls.length = 0;
    await foreground.longPressChatFile('src/a.ts');
    await settleAsync(500);
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('foreground complete draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('foreground complete draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    mergePathIntoComposerDraft(sessionId, 'src/b.ts', 'file', deviceId);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('foreground complete draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();
  });

  it('preserves evicted synchronized attachments when sending a chat file chip before offline synchronized hydration finishes', async () => {
    const sessionId = 'offline-reopen-chip-send-before-synced-hydrate';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const attachment: ComposerDraftAttachment = {
      id: 'att-offline-reopen-1',
      name: 'diagram.png',
      ext: '.png',
      size: 4096,
      category: 'image',
      mimeType: 'image/png',
      stagedPath: '/tmp/diagram.png',
      addedAt: 1000,
    };
    host.seedDesktopDraft(sessionId, '帮我看看', [attachment]);

    const visited = await mountSyncedSession(sessionId, host, {}, true, { keepExistingRoot: true });
    expect(visited.inputText()).toBe('帮我看看');
    expect(visited.current().attachments.map((item) => item.id)).toEqual(['att-offline-reopen-1']);
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);
    await visited.disconnect();

    for (let i = 0; i < 65; i += 1) {
      const otherId = `both-evict-local-${i}`;
      saveComposerDocumentDraft(otherId, textComposerDocument(`local ${i}`));
      saveComposerDraft(otherId, `local ${i}`);
      await flushComposerDraftWrites(otherId);
    }
    for (let i = 0; i < 129; i += 1) {
      writeSyncedComposerDraft(deviceId, `both-evict-synced-${i}`, {
        deviceId,
        sessionKey: `both-evict-synced-${i}`,
        text: `dirty-${i}`,
        attachments: [],
        revision: 1,
        updatedAt: 2000 + i,
        dirtyText: true,
      }, { immediate: true });
    }
    expect(isComposerDraftResidentSync(sessionId)).toBe(false);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toBeUndefined();
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    let releaseSyncedRead!: () => void;
    const syncedReadGate = new Promise<void>((resolve) => {
      releaseSyncedRead = resolve;
    });
    storageGetGate.current = {
      keyPrefix: '@cindy/synced-composer-drafts:v1:',
      promise: syncedReadGate,
      release: releaseSyncedRead,
    };

    const reopenedOffline = await mountSyncedSession(sessionId, host, {}, false);
    expect(reopenedOffline.inputText()).toBe('帮我看看');
    expect(isComposerDraftResidentSync(sessionId)).toBe(true);
    expect(reopenedOffline.current().syncedComposerDraft.hydrated).toBe(false);

    await reopenedOffline.longPressChatFile('src/a.ts');
    expect(reopenedOffline.inputText()).toBe('帮我看看 @src/a.ts ');

    storageGetGate.current = null;
    releaseSyncedRead();
    await settleAsync(300);

    expect(reopenedOffline.current().syncedComposerDraft.hydrated).toBe(true);
    expect(reopenedOffline.inputText()).toBe('帮我看看 @src/a.ts ');
    expect(reopenedOffline.current().attachments.map((item) => item.id)).toEqual(['att-offline-reopen-1']);
    expect(await readSyncedComposerDraft(deviceId, sessionId)).toMatchObject({
      text: '帮我看看 @src/a.ts ',
      dirtyText: true,
      attachments: [attachment],
      revision: 1,
    });

    visited.unmount();
    await reopenedOffline.reconnect();
    expect(host.drafts.get(sessionId)?.text).toBe('帮我看看 @src/a.ts ');
    expect(host.drafts.get(sessionId)?.attachments).toEqual([attachment]);
  });

  it('does not overwrite a newer desktop draft when sending from artifact preview to a closed previously visited task', async () => {
    const sessionId = 'closed-task-artifact-preview-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'old desktop draft');

    const visited = await mountSyncedSession(sessionId, host);
    expect(visited.inputText()).toBe('old desktop draft');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);
    visited.unmount();

    expect(readComposerDraftSync(sessionId)).toBe('old desktop draft');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.text).toBe('old desktop draft');

    vi.advanceTimersByTime(1000);
    host.seedDesktopDraft(sessionId, 'newer desktop draft edited while closed');
    vi.advanceTimersByTime(1000);

    host.calls.length = 0;
    const merged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('old desktop draft @src/a.ts ');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    const reopened = await mountSyncedSession(sessionId, host, {
      draft: merged,
      focusComposerRequestKey: 'reopen-closed-task-preview-send',
    });
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('newer desktop draft edited while closed');
    expect(reopened.inputText()).toBe('newer desktop draft edited while closed');
  });

  it('does not mark a clean cache observed during online reopen before the initial remote GET finishes', async () => {
    const sessionId = 'online-reopen-clean-cache-before-get';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'old desktop draft');

    const visited = await mountSyncedSession(sessionId, host);
    expect(visited.inputText()).toBe('old desktop draft');
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);
    visited.unmount();

    vi.advanceTimersByTime(1000);
    const newerHostDraft = host.seedDesktopDraft(sessionId, 'newer desktop draft edited while closed');
    vi.advanceTimersByTime(1000);

    let resolveInitialGet: ((value: unknown) => void) | undefined;
    const delayedGetInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL && !resolveInitialGet) {
        return new Promise((resolve) => {
          resolveInitialGet = resolve;
        });
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    host.calls.length = 0;
    const reopened = await mountSyncedSession(sessionId, host, {}, true, { invoke: delayedGetInvoke });
    expect(resolveInitialGet).toBeDefined();
    expect(reopened.current().syncedComposerDraft.hydrated).toBe(false);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    const merged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('old desktop draft @src/a.ts ');
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    await act(async () => {
      resolveInitialGet!({
        sessionKey: sessionId,
        revision: newerHostDraft.revision,
        draft: { ...newerHostDraft, attachments: [] },
      });
      await Promise.resolve();
    });
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('newer desktop draft edited while closed');
    expect(reopened.inputText()).toBe('newer desktop draft edited while closed');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);
  });

  it('preserves a file appended from artifact preview onto a closed task with a resident text-only dirty offline draft', async () => {
    const sessionId = 'closed-dirty-text-only-preview-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'old desktop draft');

    const visited = await mountSyncedSession(sessionId, host);
    await visited.disconnect();
    await visited.typeDocument(textComposerDocument('offline text-only draft'), 0);
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);
    visited.unmount();

    expect(isComposerDraftResidentSync(sessionId)).toBe(true);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toMatchObject({
      text: 'offline text-only draft',
      dirtyText: true,
      attachments: [],
    });

    vi.advanceTimersByTime(1000);
    const merged = mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('offline text-only draft @src/a.ts ');

    const reopened = await mountSyncedSession(sessionId, host, {
      draft: merged,
      focusComposerRequestKey: 'reopen-closed-dirty-text-only',
    });
    await settleAsync(500);

    expect(reopened.inputText()).toBe('offline text-only draft @src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('offline text-only draft @src/a.ts ');
  });

  it('invalidates draft sync authorization on reconnect until the reconnect GET completes', async () => {
    const sessionId = 'mounted-reconnect-before-get-chat-file-send';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'old desktop draft');

    let getCount = 0;
    let resolveReconnectGet: ((value: unknown) => void) | undefined;
    const reconnectGateInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        getCount += 1;
        if (getCount === 2) {
          return new Promise((resolve) => {
            resolveReconnectGet = resolve;
          });
        }
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    const session = await mountSyncedSession(sessionId, host, {}, true, { invoke: reconnectGateInvoke });
    expect(session.inputText()).toBe('old desktop draft');
    expect(session.current().syncedComposerDraft.hydrated).toBe(true);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    await session.disconnect();

    vi.advanceTimersByTime(1000);
    const newerHostDraft = host.seedDesktopDraft(sessionId, 'newer desktop draft edited while offline');
    vi.advanceTimersByTime(1000);

    host.calls.length = 0;
    await session.render({ remoteHistoryAvailable: true });
    expect(resolveReconnectGet).toBeDefined();
    expect(session.current().syncedComposerDraft.hydrated).toBe(false);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await session.longPressChatFile('src/a.ts');
    await settleAsync(500);
    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    mergePathIntoComposerDraft(sessionId, 'src/b.ts', 'file', deviceId);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    await act(async () => {
      resolveReconnectGet!({
        sessionKey: sessionId,
        revision: newerHostDraft.revision,
        draft: { ...newerHostDraft, attachments: [] },
      });
      await Promise.resolve();
    });
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('newer desktop draft edited while offline');
    expect(session.inputText()).toBe('newer desktop draft edited while offline');
    expect(session.current().syncedComposerDraft.hydrated).toBe(true);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    await session.longPressChatFile('src/c.ts');
    await settleAsync(500);
    expect(session.inputText()).toBe('newer desktop draft edited while offline @src/c.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('newer desktop draft edited while offline @src/c.ts ');
  });

  it('waits for synced metadata to load on offline reopen before appending from file browser', async () => {
    const sessionId = 'offline-reopen-pending-synced-load';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'old desktop draft');

    const visited = await mountSyncedSession(sessionId, host);
    await visited.disconnect();
    await visited.typeDocument(textComposerDocument('offline text-only draft'), 0);
    await flushComposerDraftWrites(sessionId);
    await settleAsync(300);
    visited.unmount();

    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
    saveComposerDocumentDraft(sessionId, textComposerDocument('offline text-only draft'), { preserveEditedAt: true });
    saveComposerDraft(sessionId, 'offline text-only draft');

    expect(isComposerDraftResidentSync(sessionId)).toBe(true);
    expect(composerDraftEditedAt(readComposerDocumentDraftSync(sessionId)!)).toBeUndefined();
    expect(readSyncedComposerDraftSync(deviceId, sessionId)).toBeUndefined();

    let releaseSyncedRead!: () => void;
    const syncedReadGate = new Promise<void>((resolve) => {
      releaseSyncedRead = resolve;
    });
    storageGetGate.current = {
      keyPrefix: '@cindy/synced-composer-drafts:v1:',
      promise: syncedReadGate,
      release: releaseSyncedRead,
    };

    vi.advanceTimersByTime(1000);

    let navigated: RouteParams | null = null;
    const testRouter = {
      navigate: vi.fn((target: { pathname: string; params: Record<string, string> }) => {
        navigated = {
          draft: target.params.draft,
          focusComposerRequestKey: target.params.focusComposerRequestKey,
        };
      }),
    };
    let focusCleanup: (() => void) | undefined;
    const buildBrowser = runInNewContext(compiledFileBrowserActions, {
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useRef: <T,>(initial: T) => ({ current: initial }),
      useFocusEffect: (effect: () => (() => void) | void) => {
        const cleanup = effect();
        if (typeof cleanup === 'function') focusCleanup = cleanup;
      },
      buildMobileRemoteFileAttachment: () => null,
      queueComposerAttachment: () => undefined,
      mergePathIntoComposerDraftAfterSyncLoad,
    }) as (ctx: { sessionId: string; deviceId: string; relPath: string; router: typeof testRouter; screenFocused?: boolean }) => {
      sendItemToSession: (item: { kind: 'file' | 'dir'; relPath: string; thumb: string; sizeBytes: number }) => void;
    };
    const { sendItemToSession } = buildBrowser({ sessionId, deviceId, relPath: '', router: testRouter });

    sendItemToSession({ kind: 'file', relPath: 'src/a.ts', thumb: 'text', sizeBytes: 120 });
    await settleAsync();
    expect(navigated).toBeNull();

    storageGetGate.current = null;
    releaseSyncedRead();
    await settleAsync(100);

    expect(navigated).not.toBeNull();
    expect(navigated!.draft).toBe('offline text-only draft @src/a.ts ');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    const reopened = await mountSyncedSession(sessionId, host, navigated!, false);
    await reopened.reconnect();

    expect(reopened.inputText()).toBe('offline text-only draft @src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('offline text-only draft @src/a.ts ');
    focusCleanup?.();
  });

  it('guards deferred file browser append against typing, leaving, account switching, read failure, and clean cache', async () => {
    const deviceId = 'mac-host';

    const createGate = (fail = false) => {
      let release!: () => void;
      const promise = new Promise<void>((resolve) => {
        release = resolve;
      });
      storageGetGate.current = {
        keyPrefix: '@cindy/synced-composer-drafts:v1:',
        promise,
        release,
        fail,
      };
      return () => {
        storageGetGate.current = null;
        release();
      };
    };

    const seedColdDiskState = async (
      sessionId: string,
      text: string,
      dirtyText: boolean,
    ) => {
      writeSyncedComposerDraft(
        deviceId,
        sessionId,
        {
          deviceId,
          sessionKey: sessionId,
          text,
          attachments: [],
          revision: 2,
          updatedAt: Date.now() - 2_000,
          ...(dirtyText ? { dirtyText: true } : {}),
        },
        { immediate: true },
      );
      await settleAsync(50);
      resetSyncedComposerDraftStoreForTest();
      resetUseSyncedComposerDraftForTest();
      saveComposerDocumentDraft(sessionId, textComposerDocument(text), { preserveEditedAt: true });
      saveComposerDraft(sessionId, text);
    };

    const typingSession = 'deferred-append-while-typing';
    await seedColdDiskState(typingSession, 'offline base', true);
    const releaseTyping = createGate();
    const typingPromise = mergePathIntoComposerDraftAfterSyncLoad(typingSession, 'src/a.ts', 'file', deviceId);
    await settleAsync();
    saveComposerDocumentDraft(typingSession, textComposerDocument('offline base more typing'));
    saveComposerDraft(typingSession, 'offline base more typing');
    releaseTyping();
    expect(await typingPromise).toBe('offline base more typing @src/a.ts ');
    expect(composerDraftEditedAt(readComposerDocumentDraftSync(typingSession)!)).toBeDefined();

    const leavingSession = 'deferred-append-while-leaving';
    await seedColdDiskState(leavingSession, 'stay untouched', true);
    const releaseLeaving = createGate();
    const leavingRouter = { navigate: vi.fn() };
    let blurLeaving: (() => void) | undefined;
    const buildLeavingBrowser = runInNewContext(compiledFileBrowserActions, {
      useCallback: <T extends (...args: never[]) => unknown>(fn: T) => fn,
      useRef: <T,>(initial: T) => ({ current: initial }),
      useFocusEffect: (effect: () => (() => void) | void) => {
        const cleanup = effect();
        if (typeof cleanup === 'function') blurLeaving = cleanup;
      },
      buildMobileRemoteFileAttachment: () => null,
      queueComposerAttachment: () => undefined,
      mergePathIntoComposerDraftAfterSyncLoad,
    }) as (ctx: { sessionId: string; deviceId: string; relPath: string; router: typeof leavingRouter; screenFocused?: boolean }) => {
      sendItemToSession: (item: { kind: 'file' | 'dir'; relPath: string; thumb: string; sizeBytes: number }) => void;
    };
    const { sendItemToSession: sendWhileLeaving } = buildLeavingBrowser({
      sessionId: leavingSession,
      deviceId,
      relPath: '',
      router: leavingRouter,
    });
    sendWhileLeaving({ kind: 'file', relPath: 'src/a.ts', thumb: 'text', sizeBytes: 120 });
    await settleAsync();
    blurLeaving?.();
    releaseLeaving();
    await settleAsync(100);
    expect(leavingRouter.navigate).not.toHaveBeenCalled();
    expect(readComposerDraftSync(leavingSession)).toBe('stay untouched');

    const switchSession = 'deferred-append-account-switch';
    await seedColdDiskState(switchSession, 'acct1 draft', true);
    const releaseSwitch = createGate();
    const switchPromise = mergePathIntoComposerDraftAfterSyncLoad(switchSession, 'src/a.ts', 'file', deviceId);
    await settleAsync();
    setMobileAuthOwner('acct-2');
    saveComposerDocumentDraft(switchSession, textComposerDocument('acct2 draft'));
    saveComposerDraft(switchSession, 'acct2 draft');
    releaseSwitch();
    expect(await switchPromise).toBeNull();
    expect(readComposerDraftSync(switchSession)).toBe('acct2 draft');
    setMobileAuthOwner('acct-1');

    const failSession = 'deferred-append-read-failure';
    await seedColdDiskState(failSession, 'keep existing text', true);
    const releaseFail = createGate(true);
    const failPromise = mergePathIntoComposerDraftAfterSyncLoad(failSession, 'src/a.ts', 'file', deviceId);
    await settleAsync();
    releaseFail();
    expect(await failPromise).toBe('keep existing text @src/a.ts ');
    expect(composerDraftEditedAt(readComposerDocumentDraftSync(failSession)!)).toBeUndefined();
    expect(readSyncedComposerDraftSync(deviceId, failSession)?.dirtyText).toBeUndefined();

    const cleanSession = 'deferred-append-clean-disk-cache';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(cleanSession, 'old clean draft');
    host.seedDesktopDraft(cleanSession, 'newer desktop draft');
    await seedColdDiskState(cleanSession, 'old clean draft', false);
    const releaseClean = createGate();
    const cleanPromise = mergePathIntoComposerDraftAfterSyncLoad(cleanSession, 'src/a.ts', 'file', deviceId);
    await settleAsync();
    releaseClean();
    const cleanMerged = await cleanPromise;
    expect(cleanMerged).toBe('old clean draft @src/a.ts ');
    expect(composerDraftEditedAt(readComposerDocumentDraftSync(cleanSession)!)).toBeUndefined();
    expect(readSyncedComposerDraftSync(deviceId, cleanSession)?.dirtyText).toBeUndefined();
    const cleanReopened = await mountSyncedSession(cleanSession, host, {
      draft: cleanMerged!,
      focusComposerRequestKey: 'reopen-clean-disk-cache',
    });
    expect(cleanReopened.inputText()).toBe('newer desktop draft');
    expect(host.drafts.get(cleanSession)?.text).toBe('newer desktop draft');
  });

  it('fences late pre-disconnect setText observation to its reconnect generation', async () => {
    const deviceId = 'mac-host';

    const runLateSetTextCase = async (sessionId: string, desktopChangedWhileOffline: boolean) => {
      const host = createHostDraftBackend();
      host.seedDesktopDraft(sessionId, 'initial draft');

      let getCount = 0;
      let heldSetTextResult: unknown;
      let resolvePreDisconnectSetText: ((value: unknown) => void) | undefined;
      let resolveReconnectGet: ((value: unknown) => void) | undefined;
      const gatedInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
        if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
          getCount += 1;
          if (getCount === 2) {
            return new Promise((resolve) => {
              resolveReconnectGet = resolve;
            });
          }
        }
        if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL && !resolvePreDisconnectSetText) {
          const mutation = args[0] as ComposerDraftMutation;
          if (mutation.op === 'setText') {
            heldSetTextResult = await host.invoke(targetDeviceId, channel, args);
            return new Promise((resolve) => {
              resolvePreDisconnectSetText = resolve;
            });
          }
        }
        return host.invoke(targetDeviceId, channel, args);
      }) as unknown as RemoteInvoke;

      const session = await mountSyncedSession(sessionId, host, {}, true, { invoke: gatedInvoke });
      await session.typeDocument(textComposerDocument('mobile pre-disconnect text'), 500);
      expect(resolvePreDisconnectSetText).toBeDefined();

      const appliedDraft = host.drafts.get(sessionId)!;
      await act(async () => {
        for (const listener of draftPushListeners) {
          listener(deviceId, {
            sessionKey: sessionId,
            op: 'setText',
            revision: appliedDraft.revision,
            updatedAt: appliedDraft.updatedAt,
            sourceDeviceId: 'mobile-phone',
            draft: { ...appliedDraft, attachments: [] },
          });
        }
        await Promise.resolve();
      });
      expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

      await session.disconnect();

      vi.advanceTimersByTime(1000);
      const expectedAfterReconnect = desktopChangedWhileOffline
        ? host.seedDesktopDraft(sessionId, 'desktop edited during disconnect')
        : host.drafts.get(sessionId)!;
      vi.advanceTimersByTime(1000);

      host.calls.length = 0;
      await session.render({ remoteHistoryAvailable: true });
      expect(resolveReconnectGet).toBeDefined();
      expect(session.current().syncedComposerDraft.hydrated).toBe(false);
      expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

      await act(async () => {
        resolvePreDisconnectSetText!(heldSetTextResult);
        await Promise.resolve();
      });
      await settleAsync(100);

      expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

      if (desktopChangedWhileOffline) {
        mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
        expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();
      }

      await act(async () => {
        resolveReconnectGet!({
          sessionKey: sessionId,
          revision: expectedAfterReconnect.revision,
          draft: { ...expectedAfterReconnect, attachments: [] },
        });
        await Promise.resolve();
      });
      await settleAsync(500);

      if (desktopChangedWhileOffline) {
        expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
        expect(host.drafts.get(sessionId)?.text).toBe('desktop edited during disconnect');
        expect(session.inputText()).toBe('desktop edited during disconnect');
        expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);
      } else {
        expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);
        await session.sendFromFileBrowser('src/b.ts');
        expect(session.inputText()).toBe('mobile pre-disconnect text @src/b.ts ');
        expect(host.drafts.get(sessionId)?.text).toBe('mobile pre-disconnect text @src/b.ts ');
      }
      session.unmount();
    };

    await runLateSetTextCase('late-settext-desktop-edited', true);
    await runLateSetTextCase('late-settext-desktop-unchanged', false);
  });

  it('keeps replayed pushes unobserved until reconnect GET completes and allows observation on post-GET pushes', async () => {
    const sessionId = 'replayed-push-before-reconnect-get';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    const initialDraft = host.seedDesktopDraft(sessionId, 'initial draft');

    let getCount = 0;
    let resolveReconnectGet: ((value: unknown) => void) | undefined;
    const gatedInvoke = vi.fn(async (targetDeviceId: string, channel: string, args: unknown[]) => {
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) {
        getCount += 1;
        if (getCount === 2) {
          return new Promise((resolve) => {
            resolveReconnectGet = resolve;
          });
        }
      }
      return host.invoke(targetDeviceId, channel, args);
    }) as unknown as RemoteInvoke;

    const session = await mountSyncedSession(sessionId, host, {}, true, { invoke: gatedInvoke });
    expect(session.inputText()).toBe('initial draft');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    await session.disconnect();

    vi.advanceTimersByTime(1000);
    const newerHostDraft = host.seedDesktopDraft(sessionId, 'desktop newer draft');
    vi.advanceTimersByTime(1000);

    host.calls.length = 0;
    await session.render({ remoteHistoryAvailable: true });
    expect(resolveReconnectGet).toBeDefined();
    expect(session.current().syncedComposerDraft.hydrated).toBe(false);
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);

    await act(async () => {
      for (const listener of draftPushListeners) {
        listener(deviceId, {
          sessionKey: sessionId,
          op: 'setText',
          revision: initialDraft.revision,
          updatedAt: initialDraft.updatedAt,
          sourceDeviceId: 'desktop-host',
          draft: { ...initialDraft, attachments: [] },
        });
      }
      await Promise.resolve();
    });
    await settleAsync(100);

    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(false);
    mergePathIntoComposerDraft(sessionId, 'src/a.ts', 'file', deviceId);
    expect(readSyncedComposerDraftSync(deviceId, sessionId)?.dirtyText).toBeUndefined();

    await act(async () => {
      resolveReconnectGet!({
        sessionKey: sessionId,
        revision: newerHostDraft.revision,
        draft: { ...newerHostDraft, attachments: [] },
      });
      await Promise.resolve();
    });
    await settleAsync(500);

    expect(host.calls.filter((call) => call.channel === COMPOSER_DRAFT_MUTATE_CHANNEL)).toEqual([]);
    expect(host.drafts.get(sessionId)?.text).toBe('desktop newer draft');
    expect(session.inputText()).toBe('desktop newer draft');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    vi.advanceTimersByTime(1000);
    const postGetPushDraft = host.seedDesktopDraft(sessionId, 'desktop pushed after get');
    await act(async () => {
      for (const listener of draftPushListeners) {
        listener(deviceId, {
          sessionKey: sessionId,
          op: 'setText',
          revision: postGetPushDraft.revision,
          updatedAt: postGetPushDraft.updatedAt,
          sourceDeviceId: 'desktop-host',
          draft: { ...postGetPushDraft, attachments: [] },
        });
      }
      await Promise.resolve();
    });
    await settleAsync(100);

    expect(session.inputText()).toBe('desktop pushed after get');
    expect(isSyncedComposerDraftObserved(deviceId, sessionId)).toBe(true);

    await session.sendFromFileBrowser('src/b.ts');
    expect(session.inputText()).toBe('desktop pushed after get @src/b.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('desktop pushed after get @src/b.ts ');
  });

  it('preserves recovery editedAt on non-prefix local edits when appending a file path', async () => {
    const sessionId = 'non-prefix-offline-edit-file-append';
    const deviceId = 'mac-host';
    const host = createHostDraftBackend();
    host.seedDesktopDraft(sessionId, 'old desktop draft');

    writeSyncedComposerDraft(
      deviceId,
      sessionId,
      {
        deviceId,
        sessionKey: sessionId,
        text: 'old prefix body',
        attachments: [],
        revision: 2,
        updatedAt: Date.now(),
        dirtyText: true,
      },
      { immediate: true },
    );
    await settleAsync(50);
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();

    vi.advanceTimersByTime(1000);
    const editedDoc = textComposerDocument('rewritten body');
    saveComposerDocumentDraft(sessionId, editedDoc);
    saveComposerDraft(sessionId, 'rewritten body');
    const originalEditedAt = composerDraftEditedAt(editedDoc);
    expect(originalEditedAt).toBeDefined();

    vi.advanceTimersByTime(1000);
    const merged = await mergePathIntoComposerDraftAfterSyncLoad(sessionId, 'src/a.ts', 'file', deviceId);
    expect(merged).toBe('rewritten body @src/a.ts ');
    expect(composerDraftEditedAt(readComposerDocumentDraftSync(sessionId)!)).toBe(originalEditedAt);

    const reopened = await mountSyncedSession(sessionId, host, {
      draft: merged!,
      focusComposerRequestKey: 'reopen-non-prefix-edit',
    }, false);
    await reopened.reconnect();

    expect(reopened.inputText()).toBe('rewritten body @src/a.ts ');
    expect(host.drafts.get(sessionId)?.text).toBe('rewritten body @src/a.ts ');
  });

  describe('sendToSession file chip while editing queued or sent messages', () => {
    it.each(['queue', 'message'] as const)(
      'appends file reference to active %s edit without overwriting or mutating non-empty stashed draft, and restores original draft on cancel',
      async (mode) => {
        const sessionId = `edit-${mode}-non-empty-stash`;
        const host = createHostDraftBackend();
        const session = await mountSyncedSession(sessionId, host);

        await session.typeDocument(textComposerDocument('stashed normal draft'));
        expect(readComposerDraftSync(sessionId)).toBe('stashed normal draft');
        expect(host.drafts.get(sessionId)?.text).toBe('stashed normal draft');

        const stashed = await session.beginEdit(mode, 'fix login bug');
        expect(session.inputText()).toBe('fix login bug');

        await session.longPressChatFile('src/auth.ts');
        expect(session.inputText()).toBe('fix login bug @src/auth.ts ');
        expect(session.mentions()).toMatchObject([{ kind: 'file', raw: '@src/auth.ts' }]);
        expect(readComposerDraftSync(sessionId)).toBe('stashed normal draft');
        expect(host.drafts.get(sessionId)?.text).toBe('stashed normal draft');

        await session.cancelEdit(mode, stashed);
        expect(session.inputText()).toBe('stashed normal draft');
        expect(readComposerDraftSync(sessionId)).toBe('stashed normal draft');
        expect(host.drafts.get(sessionId)?.text).toBe('stashed normal draft');
      },
    );

    it.each(['queue', 'message'] as const)(
      'appends file reference to active %s edit when stashed draft is empty and submits edited body plus mention on save',
      async (mode) => {
        const sessionId = `edit-${mode}-empty-stash-save`;
        const host = createHostDraftBackend();
        const session = await mountSyncedSession(sessionId, host);

        expect(readComposerDraftSync(sessionId) ?? '').toBe('');
        const stashed = await session.beginEdit(mode, 'update readme');

        await session.longPressChatFile('README.md');
        expect(session.inputText()).toBe('update readme @README.md ');
        expect(readComposerDraftSync(sessionId) ?? '').toBe('');
        expect(host.drafts.get(sessionId)).toBeUndefined();

        const { submittedText, submittedDocument } = await session.saveEdit(mode, stashed);
        expect(submittedText).toBe('update readme @README.md ');
        expect(submittedDocument.nodes.filter((node) => node.type === 'mention')).toMatchObject([
          { kind: 'file', raw: '@README.md' },
        ]);
        expect(session.inputText()).toBe('');
        expect(readComposerDraftSync(sessionId) ?? '').toBe('');
      },
    );

    it('appends two files consecutively without duplicating an already-present path, and handles directories, spaces, and Chinese paths', async () => {
      const sessionId = 'edit-queue-multi-special-paths';
      const host = createHostDraftBackend();
      const session = await mountSyncedSession(sessionId, host);

      await session.typeDocument(textComposerDocument('原草稿'));
      const stashed = await session.beginEdit('queue', '核对修改');

      await session.longPressChatFile('src/a.ts');
      await session.longPressChatFile('src/b.ts');
      await session.longPressChatFile('src/a.ts');
      await session.longPressChatFile('src/utils', 'directory');
      await session.longPressChatFile('docs/my notes.md');
      await session.longPressChatFile('文档/设计 方案.md');

      const expected = '核对修改 @src/a.ts @src/b.ts @src/utils/ @"docs/my notes.md" @"文档/设计 方案.md" ';
      expect(session.inputText()).toBe(expected);
      expect(session.mentions()).toMatchObject([
        { kind: 'file', raw: '@src/a.ts' },
        { kind: 'file', raw: '@src/b.ts' },
        { kind: 'dir', raw: '@src/utils/' },
        { kind: 'file', raw: '@"docs/my notes.md"' },
        { kind: 'file', raw: '@"文档/设计 方案.md"' },
      ]);
      expect(readComposerDraftSync(sessionId)).toBe('原草稿');
      expect(host.drafts.get(sessionId)?.text).toBe('原草稿');

      const { submittedText } = await session.saveEdit('queue', stashed);
      expect(submittedText).toBe(expected);
      expect(session.inputText()).toBe('原草稿');
      expect(readComposerDraftSync(sessionId)).toBe('原草稿');
    });

    it('resumes normal sendToSession behavior after switching sessions mid-edit without polluting the previous session draft', async () => {
      const sessionA = 'edit-switch-session-a';
      const sessionB = 'edit-switch-session-b';
      const host = createHostDraftBackend();
      const session = await mountSyncedSession(sessionA, host);

      await session.typeDocument(textComposerDocument('A normal draft'));
      await session.beginEdit('queue', 'A queued edit');
      await session.longPressChatFile('src/a.ts');
      expect(session.inputText()).toBe('A queued edit @src/a.ts ');
      expect(readComposerDraftSync(sessionA)).toBe('A normal draft');

      await session.switchSession(sessionB);
      await session.typeDocument(textComposerDocument('B normal draft'));
      await session.longPressChatFile('src/b.ts', 'file', 500);

      expect(session.inputText()).toBe('B normal draft @src/b.ts ');
      expect(readComposerDraftSync(sessionB)).toBe('B normal draft @src/b.ts ');
      expect(host.drafts.get(sessionB)?.text).toBe('B normal draft @src/b.ts ');
      expect(readComposerDraftSync(sessionA)).toBe('A normal draft');
      expect(host.drafts.get(sessionA)?.text).toBe('A normal draft');
    });
  });
});
