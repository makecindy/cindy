// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_MUTATE_CHANNEL,
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import {
  formatBrowserCommentsForSend,
  removeBrowserCommentAndRepairChains,
  type BrowserCommentDraftItem,
} from '@/lib/browserComments';
import {
  appendBrowserCommentToDraft,
  clearDraft,
  flushComposerDraftPersistence,
  getDraft,
  plainTextToTiptapDoc,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  setComposerDraftRemoteSessionResolver,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';
import {
  composerDraftMediaUrls,
  createComposerDraftStore,
} from '../../main/maker-host/composerDraftsCore';

const SCREENSHOT_BLOB_1 = `cindy-media://blobs/${'1'.repeat(64)}.png`;
const SCREENSHOT_BLOB_2 = `cindy-media://blobs/${'2'.repeat(64)}.png`;
const ATTACHMENT_BLOB = `cindy-media://blobs/${'3'.repeat(64)}.png`;

function makeBrowserComment(overrides: Partial<BrowserCommentDraftItem> = {}): BrowserCommentDraftItem {
  const markerNumber = overrides.markerNumber ?? 1;
  return {
    id: overrides.id ?? `comment-${markerNumber}`,
    ...(overrides.sourcePageId ? { sourcePageId: overrides.sourcePageId } : {}),
    markerNumber,
    pageUrl: overrides.pageUrl ?? 'https://example.com/dashboard',
    target: overrides.target ?? {
      kind: 'element',
      point: { x: 120, y: 240 },
      viewport: { width: 1280, height: 720 },
      region: null,
      selectedText: null,
      immediate: false,
      targetTag: 'button',
      targetLabel: 'Save',
      targetRole: 'button',
      targetSelector: '#save-btn',
      targetPath: 'html > body > main > button',
      nearbyText: 'Settings',
      themeVariant: 'dark',
      designBaseline: {
        styles: { color: 'rgb(0, 0, 0)' },
        editableText: 'Save',
        provenance: { color: '.btn-primary' },
      },
      markerNumber,
    },
    comment: overrides.comment ?? 'align button spacing',
    screenshot: overrides.screenshot ?? {
      id: `shot-${markerNumber}`,
      name: `browser-comment-${markerNumber}.png`,
      path: `clipboard://browser-comment-${markerNumber}`,
      ext: '.png',
      size: 2048,
      category: 'image',
      mimeType: 'image/png',
      url: SCREENSHOT_BLOB_1,
      originalName: `browser-comment-${markerNumber}.png`,
    },
    ...(overrides.styleChanges ? { styleChanges: overrides.styleChanges } : {}),
  };
}

function makeRegularAttachment(id = 'att-1'): AttachedFile {
  return {
    id,
    name: 'diagram.png',
    path: 'clipboard://diagram.png',
    ext: '.png',
    size: 4096,
    category: 'image',
    mimeType: 'image/png',
    url: ATTACHMENT_BLOB,
    originalName: 'diagram.png',
  };
}

describe('composer draft browserComments persistence', () => {
  let tmpProfile: string;
  let availableBlobs: Set<string>;
  let remoteInvoke: ReturnType<typeof vi.fn>;
  let remotePushCb: {
    current: ((push: { deviceId: string; channel: string; payload: unknown }) => void) | null;
  };
  let pendingStoreOps: Set<Promise<void>>;
  let releaseTestGates: Array<() => void>;

  function trackStoreOp<T>(op: Promise<T>): Promise<T> {
    const tracked = op.then(
      () => undefined,
      () => undefined,
    );
    pendingStoreOps.add(tracked);
    void tracked.finally(() => {
      pendingStoreOps.delete(tracked);
    });
    return op;
  }

  function createTrackedDraftStore(options: Parameters<typeof createComposerDraftStore>[0]) {
    const raw = createComposerDraftStore(options);
    return {
      ...raw,
      get: (...args: Parameters<typeof raw.get>) => trackStoreOp(raw.get(...args)),
      list: () => trackStoreOp(raw.list()),
      listSnapshot: () => trackStoreOp(raw.listSnapshot()),
      mutate: (...args: Parameters<typeof raw.mutate>) => trackStoreOp(raw.mutate(...args)),
      clearForLifecycle: (...args: Parameters<typeof raw.clearForLifecycle>) =>
        trackStoreOp(raw.clearForLifecycle(...args)),
    };
  }

  beforeEach(() => {
    pendingStoreOps = new Set();
    releaseTestGates = [];
    localStorage.clear();
    resetComposerDraftSyncForTest();
    setComposerDraftRemoteSessionResolver(undefined);
    tmpProfile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bc-draft-')));
    fs.mkdirSync(path.join(tmpProfile, 'owner-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpProfile, 'owner-b'), { recursive: true });
    availableBlobs = new Set([SCREENSHOT_BLOB_1, SCREENSHOT_BLOB_2, ATTACHMENT_BLOB]);
    setDataOwnerGeneration('owner-a', 1);
    remoteInvoke = vi.fn(async () => ({
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      draft: null,
      revision: 0,
    }));
    remotePushCb = { current: null };
    vi.stubGlobal('electronAPI', {
      ghosts: { listSync: () => ({ ghosts: [] }) },
      cleanupCachedImages: vi.fn(async () => {}),
      cleanupStagedChatAttachments: vi.fn(async () => {}),
      cindyMediaStorage: { reportDraftUrls: vi.fn() },
      deviceLink: {
        invoke: remoteInvoke,
        onRemotePush: (cb: (push: { deviceId: string; channel: string; payload: unknown }) => void) => {
          remotePushCb.current = cb;
          return () => {
            if (remotePushCb.current === cb) remotePushCb.current = null;
          };
        },
      },
    });
  });

  afterEach(async () => {
    setComposerDraftRemoteSessionResolver(undefined);
    resetComposerDraftSyncForTest();
    for (const release of releaseTestGates.splice(0)) release();
    while (pendingStoreOps.size > 0) {
      await Promise.all([...pendingStoreOps]);
    }
    vi.unstubAllGlobals();
    localStorage.clear();
    await fs.promises.rm(tmpProfile, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
  });

  function attachHostDraftStore(options: { ownerScope?: () => string } = {}) {
    const onChangedListener: { current: ((event: ComposerDraftChangedEvent) => void) | null } = {
      current: null,
    };
    const ownerScope = options.ownerScope ?? (() => 'owner-a');
    const store = createTrackedDraftStore({
      resolveOwnerScope: ownerScope,
      resolveProfileRoot: () => tmpProfile,
      resolveFilePath: () => path.join(tmpProfile, ownerScope(), 'composer-drafts.json'),
      hasDataOwner: () => true,
      isLocalStagedPathAllowed: (candidate) => path.isAbsolute(candidate),
      assertMediaAvailable: (url) => {
        if (!availableBlobs.has(url)) {
          throw new Error('Outbox attachment is unavailable');
        }
      },
      onChanged: (event) => {
        onChangedListener.current?.(event);
      },
    });
    const mutations: ComposerDraftMutation[] = [];
    const mutateSpy = vi.fn(async (mutation: ComposerDraftMutation) => {
      mutations.push(mutation);
      return store.mutate(mutation, { caller: 'local' });
    });
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      composerDraft: {
        list: () => store.list(),
        get: (sessionKey: string) => store.get(sessionKey),
        mutate: mutateSpy,
        onChanged: (cb: (event: ComposerDraftChangedEvent) => void) => {
          onChangedListener.current = cb;
          return () => {
            if (onChangedListener.current === cb) onChangedListener.current = null;
          };
        },
      },
    });
    return {
      store,
      mutations,
      mutateSpy,
      emitChanged: (event: ComposerDraftChangedEvent) => onChangedListener.current?.(event),
    };
  }

  it('persists browserComments across restart without embedding base64 and protects screenshot blobs', async () => {
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const comment = makeBrowserComment({
      sourcePageId: 'page-before-restart',
      styleChanges: [{ property: 'color', previousValue: 'rgb(0, 0, 0)', value: '#2563eb' }],
      screenshot: {
        id: 'shot-1',
        name: 'browser-comment-1.png',
        path: 'clipboard://browser-comment-1',
        ext: '.png',
        size: 2048,
        category: 'image',
        mimeType: 'image/png',
        url: SCREENSHOT_BLOB_1,
        originalName: 'browser-comment-1.png',
        base64: 'SHOULD_NOT_BE_PERSISTED_IN_DRAFT_JSON',
      },
    });
    const regularAtt = makeRegularAttachment();
    saveDraft('sess-restart', {
      text: plainTextToTiptapDoc('fix header'),
      attachments: [regularAtt],
      browserComments: [comment],
    });
    flushComposerDraftPersistence();

    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    const rawText = await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).toContain('align button spacing');
      expect(raw).toContain('fix header');
      expect(raw).toContain(ATTACHMENT_BLOB);
      return raw;
    });

    expect(rawText).not.toContain('SHOULD_NOT_BE_PERSISTED_IN_DRAFT_JSON');
    const protectedUrls = composerDraftMediaUrls(JSON.parse(rawText));
    expect(protectedUrls.has(SCREENSHOT_BLOB_1)).toBe(true);
    expect(protectedUrls.has(ATTACHMENT_BLOB)).toBe(true);

    resetComposerDraftSyncForTest();
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft('sess-restart');
    expect(restored?.attachments.map((file) => file.id)).toEqual(['att-1']);
    expect(restored?.browserComments).toHaveLength(1);
    const restoredComment = restored!.browserComments![0]!;
    expect(restoredComment.id).toBe('comment-1');
    expect(restoredComment.sourcePageId).toBe('page-before-restart');
    expect(restoredComment.markerNumber).toBe(1);
    expect(restoredComment.pageUrl).toBe('https://example.com/dashboard');
    expect(restoredComment.comment).toBe('align button spacing');
    expect(restoredComment.target).toEqual(comment.target);
    expect(restoredComment.styleChanges).toEqual(comment.styleChanges);
    expect(restoredComment.screenshot.url).toBe(SCREENSHOT_BLOB_1);
    expect(restoredComment.screenshot.base64).toBeUndefined();
  });

  it('persists a draft that contains only browserComments and restores it after restart', async () => {
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const comment = makeBrowserComment();
    appendBrowserCommentToDraft(NEW_MAKER_DRAFT_KEY, comment);

    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      expect(fs.existsSync(draftFile)).toBe(true);
      expect(fs.readFileSync(draftFile, 'utf8')).toContain('comment-1');
    });

    resetComposerDraftSyncForTest();
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft(NEW_MAKER_DRAFT_KEY);
    expect(restored?.browserComments).toHaveLength(1);
    expect(restored?.browserComments?.[0]?.id).toBe('comment-1');
  });

  it('removes persisted browserComments after sending so they do not reappear on restart', async () => {
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    appendBrowserCommentToDraft('sess-sent', makeBrowserComment());
    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      expect(fs.existsSync(draftFile)).toBe(true);
      expect(fs.readFileSync(draftFile, 'utf8')).toContain('comment-1');
    });

    clearDraft('sess-sent', { reason: 'sent' });
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as { drafts: Record<string, unknown> };
      expect(parsed.drafts['sess-sent']).toBeUndefined();
    });

    resetComposerDraftSyncForTest();
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    expect(getDraft('sess-sent')).toBeUndefined();
  });

  it('removes deleted browserComments from disk so they do not reappear after restart', async () => {
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const first = makeBrowserComment({ id: 'comment-1', markerNumber: 1, comment: 'first issue' });
    const second = makeBrowserComment({
      id: 'comment-2',
      markerNumber: 2,
      comment: 'second issue',
      screenshot: {
        id: 'shot-2',
        name: 'browser-comment-2.png',
        path: 'clipboard://browser-comment-2',
        ext: '.png',
        size: 1024,
        category: 'image',
        mimeType: 'image/png',
        url: SCREENSHOT_BLOB_2,
        originalName: 'browser-comment-2.png',
      },
    });
    saveDraft('sess-delete', {
      text: plainTextToTiptapDoc('keep text'),
      attachments: [],
      browserComments: [first, second],
    });
    flushComposerDraftPersistence();

    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).toContain('comment-1');
      expect(raw).toContain('comment-2');
    });

    saveDraft('sess-delete', {
      text: plainTextToTiptapDoc('keep text'),
      attachments: [],
      browserComments: removeBrowserCommentAndRepairChains([first, second], 'comment-1'),
    });
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).not.toContain('comment-1');
      expect(raw).toContain('comment-2');
    });

    saveDraft('sess-delete', {
      text: plainTextToTiptapDoc('keep text'),
      attachments: [],
      browserComments: [],
    });
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).not.toContain('comment-2');
    });

    resetComposerDraftSyncForTest();
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft('sess-delete');
    expect(restored?.text).toEqual(plainTextToTiptapDoc('keep text'));
    expect(restored?.browserComments ?? []).toEqual([]);
  });

  it('degrades gracefully when a persisted comment screenshot file is missing on disk', async () => {
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    saveDraft('sess-missing-shot', {
      text: plainTextToTiptapDoc('keep my text'),
      attachments: [makeRegularAttachment()],
      browserComments: [makeBrowserComment()],
    });
    flushComposerDraftPersistence();

    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).toContain('comment-1');
      expect(raw).toContain('keep my text');
    });

    availableBlobs.delete(SCREENSHOT_BLOB_1);

    resetComposerDraftSyncForTest();
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft('sess-missing-shot');
    expect(restored?.text).toEqual(plainTextToTiptapDoc('keep my text'));
    expect(restored?.attachments.map((file) => file.id)).toEqual(['att-1']);
    expect(restored?.browserComments).toHaveLength(1);
    expect(restored?.browserComments?.[0]?.comment).toBe('align button spacing');
    expect(restored?.browserComments?.[0]?.screenshot.url).toBeUndefined();
    const formatted = formatBrowserCommentsForSend(restored!.browserComments!, 'keep my text');
    expect(formatted).toContain('align button spacing');
    expect(formatted).not.toContain('attached as a labeled image');
  });

  it('reads legacy composer-drafts.json files without browserComments unchanged', async () => {
    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    const now = Date.now();
    fs.writeFileSync(
      draftFile,
      JSON.stringify({
        version: 1,
        nextRevision: 3,
        drafts: {
          'sess-legacy': {
            sessionKey: 'sess-legacy',
            text: 'legacy draft text',
            attachments: [
              {
                id: 'att-legacy',
                name: 'diagram.png',
                mimeType: 'image/png',
                size: 4096,
                ext: '.png',
                category: 'image',
                mediaUrl: ATTACHMENT_BLOB,
                addedAt: now,
              },
            ],
            revision: 2,
            updatedAt: now,
          },
        },
        clearedAt: {},
        clearedRevision: {},
      }),
      'utf8',
    );

    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft('sess-legacy');
    expect(restored?.attachments.map((file) => file.id)).toEqual(['att-legacy']);
    expect(restored?.browserComments ?? []).toEqual([]);
  });

  it('isolates browserComments across tasks, accounts, and multi-window pushes without leaking to remote hosts', async () => {
    let activeOwner = 'owner-a';
    const hostA = attachHostDraftStore({ ownerScope: () => activeOwner });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    appendBrowserCommentToDraft('sess-1', makeBrowserComment({ id: 'comment-a', comment: 'owner a comment' }));
    const ownerAFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      expect(fs.existsSync(ownerAFile)).toBe(true);
      expect(fs.readFileSync(ownerAFile, 'utf8')).toContain('comment-a');
    });

    expect(getDraft('sess-2')?.browserComments ?? []).toEqual([]);

    const remoteKey = remoteNewMakerDraftKey('peer-mac');
    appendBrowserCommentToDraft(remoteKey, makeBrowserComment({ id: 'comment-remote' }));
    flushComposerDraftPersistence();
    await Promise.resolve();
    const remoteBrowserCommentMutates = remoteInvoke.mock.calls.filter(([, channel, args]) => {
      if (channel !== COMPOSER_DRAFT_MUTATE_CHANNEL) return false;
      const mutation = Array.isArray(args) ? (args[0] as Record<string, unknown> | undefined) : undefined;
      return (
        mutation?.op === 'setBrowserComments' ||
        mutation?.op === 'addAttachment' ||
        JSON.stringify(mutation ?? {}).includes('comment-remote')
      );
    });
    expect(remoteBrowserCommentMutates).toEqual([]);

    hostA.emitChanged({
      sessionKey: 'sess-1',
      op: 'addAttachment',
      revision: 99,
      updatedAt: Date.now(),
      draft: {
        sessionKey: 'sess-1',
        text: '',
        attachments: [],
        browserComments: [
          {
            id: 'comment-window-2',
            markerNumber: 2,
            pageUrl: 'https://example.com/other',
            target: makeBrowserComment({ markerNumber: 2 }).target,
            comment: 'from second window',
            screenshot: {
              id: 'shot-w2',
              name: 'browser-comment-2.png',
              mimeType: 'image/png',
              size: 1024,
              ext: '.png',
              category: 'image',
              mediaUrl: SCREENSHOT_BLOB_2,
              addedAt: Date.now(),
            },
          },
        ],
        revision: 99,
        updatedAt: Date.now(),
      },
    });
    expect(getDraft('sess-1')?.browserComments?.map((item) => item.id)).toEqual(['comment-window-2']);
    expect(getDraft('sess-2')?.browserComments ?? []).toEqual([]);

    activeOwner = 'owner-b';
    setDataOwnerGeneration('owner-b', 2);
    setComposerDraftOwner('owner-b');
    await waitForComposerDraftHydration();

    expect(getDraft('sess-1')).toBeUndefined();
    expect(fs.existsSync(path.join(tmpProfile, 'owner-b', 'composer-drafts.json'))).toBe(false);
  });

  it('preserves in-flight local browserComments across concurrent host text pushes and flushes queued updates in order', async () => {
    let releaseFirstWrite!: () => void;
    let firstWriteStarted!: () => void;
    const firstStartedPromise = new Promise<void>((resolve) => {
      firstWriteStarted = resolve;
    });
    const firstGate = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    releaseTestGates.push(releaseFirstWrite);
    const onChangedListener: { current: ((event: ComposerDraftChangedEvent) => void) | null } = {
      current: null,
    };
    const store = createTrackedDraftStore({
      resolveOwnerScope: () => 'owner-a',
      resolveProfileRoot: () => tmpProfile,
      resolveFilePath: () => path.join(tmpProfile, 'owner-a', 'composer-drafts.json'),
      hasDataOwner: () => true,
      isLocalStagedPathAllowed: (candidate) => path.isAbsolute(candidate),
      onChanged: (event) => {
        onChangedListener.current?.(event);
      },
    });
    let heldOnce = false;
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      composerDraft: {
        list: () => store.list(),
        get: (sessionKey: string) => store.get(sessionKey),
        mutate: vi.fn((mutation: ComposerDraftMutation) =>
          trackStoreOp(
            (async () => {
              if (mutation.op === 'setBrowserComments' && !heldOnce) {
                heldOnce = true;
                firstWriteStarted();
                await firstGate;
              }
              return store.mutate(mutation, { caller: 'local' });
            })(),
          ),
        ),
        onChanged: (cb: (event: ComposerDraftChangedEvent) => void) => {
          onChangedListener.current = cb;
          return () => {
            if (onChangedListener.current === cb) onChangedListener.current = null;
          };
        },
      },
    });

    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const first = makeBrowserComment({ id: 'comment-race-1', markerNumber: 1, comment: 'first' });
    const second = makeBrowserComment({ id: 'comment-race-2', markerNumber: 2, comment: 'second' });
    appendBrowserCommentToDraft('sess-race', first);
    await firstStartedPromise;

    appendBrowserCommentToDraft('sess-race', second);
    onChangedListener.current?.({
      sessionKey: 'sess-race',
      op: 'setText',
      revision: 1,
      updatedAt: Date.now(),
      draft: {
        sessionKey: 'sess-race',
        text: 'from other window',
        attachments: [],
        revision: 1,
        updatedAt: Date.now(),
      },
    });
    expect(getDraft('sess-race')?.browserComments?.map((item) => item.id)).toEqual([
      'comment-race-1',
      'comment-race-2',
    ]);

    releaseFirstWrite();
    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).toContain('comment-race-1');
      expect(raw).toContain('comment-race-2');
    });
  });

  it('keeps local browserComments when a remote device sends or manually clears, but clears them on remote deleted or local clear across windows', async () => {
    const host = attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const comment = makeBrowserComment({ id: 'comment-keep-remote', comment: 'unsent local web comment' });
    saveDraft('sess-remote-clear', {
      text: plainTextToTiptapDoc('text sent from phone'),
      attachments: [makeRegularAttachment()],
      browserComments: [comment],
    });
    flushComposerDraftPersistence();

    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).toContain('text sent from phone');
      expect(raw).toContain('comment-keep-remote');
    });

    const remoteSentRes = await host.store.mutate(
      { op: 'clear', sessionKey: 'sess-remote-clear', reason: 'sent', updatedAt: Date.now() + 100 },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(
      Boolean(
        remoteSentRes.applied ||
          (remoteSentRes.draft === null && remoteSentRes.clearedAt !== undefined),
      ),
    ).toBe(true);
    expect(remoteSentRes.draft).toBeNull();

    expect(getDraft('sess-remote-clear')?.text).toBeNull();
    expect(getDraft('sess-remote-clear')?.attachments).toEqual([]);
    expect(getDraft('sess-remote-clear')?.browserComments?.map((item) => item.id)).toEqual([
      'comment-keep-remote',
    ]);

    resetComposerDraftSyncForTest();
    const hostAfterRestart = attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    expect(getDraft('sess-remote-clear')?.text).toBeNull();
    expect(getDraft('sess-remote-clear')?.attachments).toEqual([]);
    expect(getDraft('sess-remote-clear')?.browserComments?.map((item) => item.id)).toEqual([
      'comment-keep-remote',
    ]);

    await hostAfterRestart.store.mutate(
      { op: 'clear', sessionKey: 'sess-remote-clear', reason: 'deleted', updatedAt: Date.now() + 200 },
      { caller: 'remote', sourceDeviceId: 'phone-1' },
    );
    expect(getDraft('sess-remote-clear')).toBeUndefined();

    saveDraft('sess-local-win2', {
      text: plainTextToTiptapDoc('desktop text'),
      attachments: [],
      browserComments: [makeBrowserComment({ id: 'comment-win2' })],
    });
    flushComposerDraftPersistence();
    await vi.waitFor(() => {
      expect(fs.readFileSync(draftFile, 'utf8')).toContain('comment-win2');
    });

    await hostAfterRestart.store.mutate(
      { op: 'clear', sessionKey: 'sess-local-win2', reason: 'sent', updatedAt: Date.now() + 300 },
      { caller: 'local' },
    );
    expect(getDraft('sess-local-win2')).toBeUndefined();
  });

  it('persists browserComments with long auxiliary page fields without truncating user comments or dropping sibling comments', async () => {
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const longEditableText = 'A'.repeat(25_000);
    const longProvenance = `selector ${'.cls'.repeat(2_000)}, https://example.com/app.css`;
    const longPageUrl = `https://example.com/page?state=${'q'.repeat(12_000)}`;
    const userComment = 'keep every character of user comment intact';
    const richComment = makeBrowserComment({
      id: 'comment-long-aux',
      markerNumber: 1,
      pageUrl: longPageUrl,
      comment: userComment,
      target: {
        ...makeBrowserComment({ markerNumber: 1 }).target,
        targetSelector: `#${'id'.repeat(3_000)}`,
        designBaseline: {
          styles: { color: 'rgb(0, 0, 0)' },
          editableText: longEditableText,
          provenance: { color: longProvenance },
        },
      },
      styleChanges: [
        { property: 'text content', previousValue: longEditableText, value: 'updated text' },
      ],
    });
    const siblingComment = makeBrowserComment({
      id: 'comment-sibling',
      markerNumber: 2,
      comment: 'sibling still saved',
    });

    saveDraft('sess-long-aux', {
      text: null,
      attachments: [],
      browserComments: [richComment, siblingComment],
    });

    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    await vi.waitFor(() => {
      const raw = fs.readFileSync(draftFile, 'utf8');
      expect(raw).toContain('comment-long-aux');
      expect(raw).toContain('comment-sibling');
    });

    resetComposerDraftSyncForTest();
    attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft('sess-long-aux')?.browserComments ?? [];
    expect(restored.map((item) => item.id)).toEqual(['comment-long-aux', 'comment-sibling']);
    expect(restored[0]?.comment).toBe(userComment);
    expect(restored[1]?.comment).toBe('sibling still saved');

    const oversizedComment = makeBrowserComment({
      id: 'comment-oversized-user',
      markerNumber: 3,
      comment: 'U'.repeat(300_000),
    });
    saveDraft('sess-partial-oversized', {
      text: null,
      attachments: [],
      browserComments: [siblingComment, oversizedComment],
    });
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { browserComments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-partial-oversized']?.browserComments?.map((item) => item.id)).toEqual([
        'comment-sibling',
      ]);
    });
    expect(getDraft('sess-partial-oversized')?.browserComments?.map((item) => item.id)).toEqual([
      'comment-sibling',
      'comment-oversized-user',
    ]);
  });

  it('preserves controller-local browserComments when another device clears a remote task or remote new-task draft, while clearing them on local send', async () => {
    attachHostDraftStore();
    setComposerDraftRemoteSessionResolver((sessionId) =>
      sessionId === 'remote-task-1' ? 'peer-mac' : null,
    );
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const remoteTaskComment = makeBrowserComment({ id: 'bc-remote-task', comment: 'unsent on remote task' });
    saveDraft('remote-task-1', {
      text: plainTextToTiptapDoc('remote task text'),
      attachments: [],
      browserComments: [remoteTaskComment],
    });
    remotePushCb.current?.({
      deviceId: 'peer-mac',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: 'remote-task-1',
        op: 'clear',
        draft: null,
        revision: 10,
        updatedAt: Date.now(),
        clearedAt: Date.now(),
        sourceDeviceId: 'phone-1',
      },
    });
    expect(getDraft('remote-task-1')?.text).toBeNull();
    expect(getDraft('remote-task-1')?.attachments).toEqual([]);
    expect(getDraft('remote-task-1')?.browserComments?.map((item) => item.id)).toEqual(['bc-remote-task']);

    clearDraft('remote-task-1', { reason: 'sent' });
    expect(getDraft('remote-task-1')).toBeUndefined();

    const remoteNewKey = remoteNewMakerDraftKey('peer-mac');
    const remoteNewComment = makeBrowserComment({ id: 'bc-remote-new', comment: 'unsent on remote new draft' });
    saveDraft(remoteNewKey, {
      text: plainTextToTiptapDoc('remote new task text'),
      attachments: [],
      browserComments: [remoteNewComment],
    });
    remotePushCb.current?.({
      deviceId: 'peer-mac',
      channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
        op: 'clear',
        draft: null,
        revision: 11,
        updatedAt: Date.now(),
        clearedAt: Date.now(),
        sourceDeviceId: 'phone-1',
      },
    });
    expect(getDraft(remoteNewKey)?.text).toBeNull();
    expect(getDraft(remoteNewKey)?.attachments).toEqual([]);
    expect(getDraft(remoteNewKey)?.browserComments?.map((item) => item.id)).toEqual(['bc-remote-new']);

    clearDraft(remoteNewKey, { reason: 'sent' });
    expect(getDraft(remoteNewKey)).toBeUndefined();
  });

  it('preserves an in-flight non-image attachment when deleting browserComments from 2 to 1 to 0 in the same window or another window', async () => {
    const onChangedListener: { current: ((event: ComposerDraftChangedEvent) => void) | null } = {
      current: null,
    };
    const draftFile = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    const store = createTrackedDraftStore({
      resolveOwnerScope: () => 'owner-a',
      resolveProfileRoot: () => tmpProfile,
      resolveFilePath: () => draftFile,
      hasDataOwner: () => true,
      isLocalStagedPathAllowed: (candidate) => path.isAbsolute(candidate),
      onChanged: (event) => {
        onChangedListener.current?.(event);
      },
    });
    const addGates = new Map<string, { started: () => void; startedPromise: Promise<void>; release: () => void; gate: Promise<void> }>();
    const createGate = (id: string) => {
      let started!: () => void;
      const startedPromise = new Promise<void>((resolve) => {
        started = resolve;
      });
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      releaseTestGates.push(release);
      const entry = { started, startedPromise, release, gate };
      addGates.set(id, entry);
      return entry;
    };

    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      composerDraft: {
        list: () => store.list(),
        get: (sessionKey: string) => store.get(sessionKey),
        mutate: vi.fn((mutation: ComposerDraftMutation) =>
          trackStoreOp(
            (async () => {
              if (mutation.op === 'addAttachment') {
                const gate = addGates.get(mutation.attachment.id);
                if (gate) {
                  gate.started();
                  await gate.gate;
                }
              }
              return store.mutate(mutation, { caller: 'local' });
            })(),
          ),
        ),
        onChanged: (cb: (event: ComposerDraftChangedEvent) => void) => {
          onChangedListener.current = cb;
          return () => {
            if (onChangedListener.current === cb) onChangedListener.current = null;
          };
        },
      },
    });

    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const makePdf = (id: string): AttachedFile => ({
      id,
      name: `${id}.pdf`,
      path: path.join(tmpProfile, `${id}.pdf`),
      ext: '.pdf',
      size: 512,
      category: 'pdf',
      mimeType: 'application/pdf',
    });
    const c1 = makeBrowserComment({ id: 'bc-del-1', markerNumber: 1, comment: 'first' });
    const c2 = makeBrowserComment({ id: 'bc-del-2', markerNumber: 2, comment: 'second' });

    saveDraft('sess-same-win', { text: null, attachments: [], browserComments: [c1, c2] });
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { browserComments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-same-win']?.browserComments?.map((item) => item.id)).toEqual([
        'bc-del-1',
        'bc-del-2',
      ]);
    });

    const sameWinGate = createGate('att-same-win');
    const sameWinPdf = makePdf('att-same-win');
    saveDraft('sess-same-win', { text: null, attachments: [sameWinPdf], browserComments: [c1, c2] });
    await sameWinGate.startedPromise;

    saveDraft('sess-same-win', { text: null, attachments: [sameWinPdf], browserComments: [c2] });
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { browserComments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-same-win']?.browserComments?.map((item) => item.id)).toEqual(['bc-del-2']);
    });
    expect(getDraft('sess-same-win')?.attachments.map((file) => file.id)).toEqual(['att-same-win']);

    saveDraft('sess-same-win', { text: null, attachments: [sameWinPdf], browserComments: [] });
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { browserComments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-same-win']).toBeUndefined();
    });
    expect(getDraft('sess-same-win')?.attachments.map((file) => file.id)).toEqual(['att-same-win']);

    sameWinGate.release();
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { attachments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-same-win']?.attachments?.map((file) => file.id)).toEqual(['att-same-win']);
    });
    expect(getDraft('sess-same-win')?.attachments.map((file) => file.id)).toEqual(['att-same-win']);

    saveDraft('sess-other-win', { text: null, attachments: [], browserComments: [c1, c2] });
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { browserComments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-other-win']?.browserComments?.map((item) => item.id)).toEqual([
        'bc-del-1',
        'bc-del-2',
      ]);
    });

    const otherWinGate = createGate('att-other-win');
    const otherWinPdf = makePdf('att-other-win');
    saveDraft('sess-other-win', { text: null, attachments: [otherWinPdf], browserComments: [c1, c2] });
    await otherWinGate.startedPromise;

    const currentRecord = (await store.get('sess-other-win')).draft;
    const hostC2 = currentRecord?.browserComments?.[1];
    expect(hostC2).toBeDefined();
    await store.mutate(
      { op: 'setBrowserComments', sessionKey: 'sess-other-win', browserComments: [hostC2!] },
      { caller: 'local' },
    );
    expect(getDraft('sess-other-win')?.attachments.map((file) => file.id)).toEqual(['att-other-win']);

    await store.mutate(
      { op: 'setBrowserComments', sessionKey: 'sess-other-win', browserComments: [] },
      { caller: 'local' },
    );
    expect(getDraft('sess-other-win')?.attachments.map((file) => file.id)).toEqual(['att-other-win']);

    otherWinGate.release();
    await vi.waitFor(() => {
      const parsed = JSON.parse(fs.readFileSync(draftFile, 'utf8')) as {
        drafts?: Record<string, { attachments?: Array<{ id: string }> }>;
      };
      expect(parsed.drafts?.['sess-other-win']?.attachments?.map((file) => file.id)).toEqual(['att-other-win']);
    });
    expect(getDraft('sess-other-win')?.attachments.map((file) => file.id)).toEqual(['att-other-win']);
  });
});
