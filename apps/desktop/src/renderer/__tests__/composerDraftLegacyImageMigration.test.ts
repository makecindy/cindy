// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  COMPOSER_DRAFT_NEW_SESSION_KEY,
  type ComposerDraftChangedEvent,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import { Editor } from '@tiptap/core';
import Document from '@tiptap/extension-document';
import Paragraph from '@tiptap/extension-paragraph';
import Text from '@tiptap/extension-text';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { composerDocIsEmpty } from '@/components/new-chat/composerDocState';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { captureNewTaskDraftSubmission } from '@/features/cc-agent/newTaskDraftSubmission';
import { useAttachments } from '@/hooks/useAttachments';
import { materializeAnnotatedAttachmentsForSend } from '@/lib/annotationBurnIn';
import { createComposerDraftSaveScheduler } from '@/lib/composerDraftSaveScheduler';
import {
  clearDraft,
  clearDraftAndNotify,
  getDraft,
  plainTextToTiptapDoc,
  registerDraftFlush,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftImeComposing,
  setComposerDraftOwner,
  subscribeDraft,
  syncDraftAttachments,
  tiptapDocHasContent,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { buildRewindDraftAttachments } from '@/lib/rewindDraftAttachments';
import {
  composerDraftMediaUrls,
  createComposerDraftStore,
} from '../../main/maker-host/composerDraftsCore';

const VALID_BLOB_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const MIGRATED_BLOB_URL = `cindy-media://blobs/${'b'.repeat(64)}.png`;
const LEGACY_XDT_URL = 'xdt-image://source-session/legacy-001.png';
const LEGACY_ANNOTATED_SOURCE_URL = 'xdt-image://source-session/annotated-orig.png';

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

describe('composer draft local legacy xdt-image:// migration', () => {
  let tmpProfile: string;
  let draftFilePath: string;
  let legacyDiskPath: string;
  let cleanupCachedImages: ReturnType<typeof vi.fn>;
  let reportDraftUrls: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    resetComposerDraftSyncForTest();
    tmpProfile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-266-')));
    fs.mkdirSync(path.join(tmpProfile, 'owner-a'), { recursive: true });
    fs.mkdirSync(path.join(tmpProfile, 'owner-b'), { recursive: true });
    draftFilePath = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    const legacyDir = path.join(tmpProfile, 'image-cache', 'source-session');
    fs.mkdirSync(legacyDir, { recursive: true });
    legacyDiskPath = path.join(legacyDir, 'legacy-001.png');
    fs.writeFileSync(legacyDiskPath, Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]));
    setDataOwnerGeneration('owner-a', 1);
    cleanupCachedImages = vi.fn(async () => {});
    reportDraftUrls = vi.fn();
    vi.stubGlobal('electronAPI', {
      ghosts: { listSync: () => ({ ghosts: [] }) },
      cleanupCachedImages,
      cleanupStagedChatAttachments: vi.fn(async () => {}),
      cindyMediaStorage: { reportDraftUrls },
    });
  });

  afterEach(() => {
    resetComposerDraftSyncForTest();
    vi.unstubAllGlobals();
    localStorage.clear();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  });

  function attachRealHostDraftStore(options: {
    ownerScope?: () => string;
    cacheMediaForSession?: ReturnType<typeof vi.fn>;
    interceptMutate?: (
      mutation: ComposerDraftMutation,
      proceed: () => ReturnType<ReturnType<typeof createComposerDraftStore>['mutate']>,
    ) => ReturnType<ReturnType<typeof createComposerDraftStore>['mutate']>;
  } = {}) {
    let onChangedListener: ((event: ComposerDraftChangedEvent) => void) | null = null;
    const ownerScope = options.ownerScope ?? (() => 'owner-a');
    const store = createComposerDraftStore({
      resolveOwnerScope: ownerScope,
      resolveProfileRoot: () => tmpProfile,
      resolveFilePath: () => path.join(tmpProfile, ownerScope(), 'composer-drafts.json'),
      hasDataOwner: () => true,
      isLocalStagedPathAllowed: (candidate) => path.isAbsolute(candidate),
      onChanged: (event) => {
        onChangedListener?.(event);
      },
    });
    const mutations: ComposerDraftMutation[] = [];
    const mutateErrors: Array<{ mutation: ComposerDraftMutation; error: unknown }> = [];
    const mutateSpy = vi.fn(async (mutation: ComposerDraftMutation) => {
      mutations.push(mutation);
      const proceed = () => store.mutate(mutation, { caller: 'local' });
      try {
        return options.interceptMutate ? await options.interceptMutate(mutation, proceed) : await proceed();
      } catch (error) {
        mutateErrors.push({ mutation, error });
        throw error;
      }
    });
    const cacheMediaForSession = options.cacheMediaForSession ?? vi.fn(async ({ url }: { url: string; sessionId: string }) => ({
      url: MIGRATED_BLOB_URL,
      name: path.basename(url),
      ext: '.png',
      mimeType: 'image/png',
      size: 128,
    }));
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      cacheMediaForSession,
      composerDraft: {
        list: () => store.list(),
        get: (sessionKey: string) => store.get(sessionKey),
        mutate: mutateSpy,
        onChanged: (cb: (event: ComposerDraftChangedEvent) => void) => {
          onChangedListener = cb;
          return () => {
            if (onChangedListener === cb) onChangedListener = null;
          };
        },
      },
    });
    return { store, mutations, mutateErrors, mutateSpy, cacheMediaForSession, emitChanged: (event: ComposerDraftChangedEvent) => onChangedListener?.(event) };
  }

  it.each(['typing', 'clearing', 'composing'])('keeps a pending editor save when migrating while %s', async mode => {
    const key = 'session-266';
    const gate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const host = attachRealHostDraftStore({ cacheMediaForSession: vi.fn(() => gate.promise) });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();
    const text = plainTextToTiptapDoc('ab');
    const attachments = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'legacy.png' }],
    });
    saveDraft(key, { text, attachments });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledOnce());

    const scheduler = createComposerDraftSaveScheduler();
    const editor = new Editor({ extensions: [Document, Paragraph, Text], content: text });
    const unregister = registerDraftFlush(key, scheduler.flush);
    const restore = vi.fn();
    const unsubscribe = subscribeDraft(key, () => {
      const next = getDraft(key)?.text;
      const live = composerDocIsEmpty(editor.state.doc) ? null : editor.getJSON();
      if (JSON.stringify(tiptapDocHasContent(next) ? next : null) === JSON.stringify(live)) return;
      restore();
      if (next) editor.commands.setContent(next);
      else editor.commands.clearContent();
    });
    try {
      if (mode === 'composing') setComposerDraftImeComposing(true, key);
      if (mode === 'clearing') editor.commands.clearContent();
      else editor.chain().setTextSelection(2).insertContent('中').run();
      const cursor = editor.state.selection.from;
      scheduler.schedule(() => saveDraft(key, {
        text: editor.getJSON(), attachments: getDraft(key)?.attachments ?? [],
      }, { silent: true }));
      gate.resolve({ url: MIGRATED_BLOB_URL, name: 'legacy.png', ext: '.png', mimeType: 'image/png', size: 64 });
      await waitFor(() => expect(getDraft(key)?.attachments[0]?.url).toBe(MIGRATED_BLOB_URL));
      scheduler.flush();
      expect(editor.getText()).toBe(mode === 'clearing' ? '' : 'a中b');
      expect(editor.state.selection.from).toBe(cursor);
      expect(restore).not.toHaveBeenCalled();
      expect(tiptapDocHasContent(getDraft(key)?.text)).toBe(mode !== 'clearing');
      if (mode === 'composing') setComposerDraftImeComposing(false, key, 'confirmed', editor.getJSON());
      await waitFor(async () => {
        const { draft } = await host.store.get(key);
        expect(draft?.attachments.map((file) => file.mediaUrl)).toEqual([MIGRATED_BLOB_URL]);
        expect(draft?.text).toBe(editor.getText());
      });
      expect(host.cacheMediaForSession).toHaveBeenCalledOnce();
    } finally {
      unsubscribe();
      unregister();
      scheduler.cancel();
      editor.destroy();
    }
  });

  it('migrates rewound xdt-image:// to cindy-media://blobs/, persists across restart, and never deletes original file on removal', async () => {
    const firstBoot = attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [
        { url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'legacy.png' },
        { url: VALID_BLOB_URL, mimeType: 'image/png', originalName: 'modern.png' },
      ],
    });
    const legacyId = rewound[0]!.id;
    const modernId = rewound[1]!.id;

    saveDraft('session-266', { text: plainTextToTiptapDoc('rewind text'), attachments: rewound });

    await waitFor(() => {
      expect(firstBoot.mutateErrors).toHaveLength(0);
      expect(fs.existsSync(draftFilePath)).toBe(true);
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8')) as {
        drafts: Record<string, { attachments: Array<{ id: string; mediaUrl?: string; cacheUrlShared?: boolean }> }>;
      };
      expect(raw.drafts['session-266']?.attachments).toHaveLength(2);
    });

    expect(firstBoot.cacheMediaForSession).toHaveBeenCalledExactlyOnceWith({
      url: LEGACY_XDT_URL,
      sessionId: 'session-266',
    });
    const live = getDraft('session-266');
    expect(live?.attachments.map((a) => ({ id: a.id, url: a.url, cacheUrlShared: a.cacheUrlShared }))).toEqual([
      { id: legacyId, url: MIGRATED_BLOB_URL, cacheUrlShared: true },
      { id: modernId, url: VALID_BLOB_URL, cacheUrlShared: true },
    ]);

    resetComposerDraftSyncForTest();
    const secondBoot = attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const restored = getDraft('session-266');
    expect(restored?.attachments).toHaveLength(2);
    const restoredLegacy = restored?.attachments.find((a) => a.id === legacyId);
    expect(restoredLegacy).toMatchObject({
      id: legacyId,
      url: MIGRATED_BLOB_URL,
      originalName: 'legacy.png',
      cacheUrlShared: true,
    });

    const { result, unmount } = renderHook(() => useAttachments('session-266'));
    await waitFor(() => expect(result.current.attachments).toHaveLength(2));
    await act(async () => {
      result.current.removeFile(legacyId);
    });
    await waitFor(async () => {
      const current = await secondBoot.store.get('session-266');
      expect(current.draft?.attachments.map((a) => a.id)).toEqual([modernId]);
    });
    unmount();

    expect(cleanupCachedImages).not.toHaveBeenCalled();
    expect(fs.existsSync(legacyDiskPath)).toBe(true);
  });

  it('preserves attachment id, order, and presence when Host pushes arrive during conversion and before addAttachment confirmation', async () => {
    const cacheGate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const addLegacyGate = deferred<void>();
    let legacyAddStarted = false;
    let legacyId = '';

    const host = attachRealHostDraftStore({
      cacheMediaForSession: vi.fn(() => cacheGate.promise),
      interceptMutate: async (mutation, proceed) => {
        if (mutation.op === 'addAttachment' && mutation.attachment.id === legacyId) {
          legacyAddStarted = true;
          await addLegacyGate.promise;
        }
        return proceed();
      },
    });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [
        { url: VALID_BLOB_URL, mimeType: 'image/png', originalName: 'first-modern.png' },
        { url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'second-legacy.png' },
      ],
    });
    const modernId = rewound[0]!.id;
    legacyId = rewound[1]!.id;

    saveDraft('session-266', { text: null, attachments: rewound });

    await waitFor(() => {
      expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1);
      expect(host.mutations.some((m) => m.op === 'addAttachment' && m.attachment.id === modernId)).toBe(true);
    });

    const afterModernPush = getDraft('session-266');
    expect(afterModernPush?.attachments.map((a) => ({ id: a.id, url: a.url }))).toEqual([
      { id: modernId, url: VALID_BLOB_URL },
      { id: legacyId, url: LEGACY_XDT_URL },
    ]);

    host.emitChanged({
      op: 'removeAttachment',
      sessionKey: 'session-266',
      revision: 99,
      updatedAt: Date.now(),
      draft: { sessionKey: 'session-266', text: '', attachments: [], revision: 99, updatedAt: Date.now() },
    });
    expect(getDraft('session-266')?.attachments.map((a) => a.id)).toContain(legacyId);

    cacheGate.resolve({
      url: MIGRATED_BLOB_URL,
      name: 'second-legacy.png',
      ext: '.png',
      mimeType: 'image/png',
      size: 256,
    });

    await waitFor(() => {
      expect(legacyAddStarted).toBe(true);
    });

    host.emitChanged({
      op: 'setText',
      sessionKey: 'session-266',
      revision: 100,
      updatedAt: Date.now(),
      draft: {
        sessionKey: 'session-266',
        text: 'from another window',
        attachments: [
          {
            id: modernId,
            name: 'modern.png',
            mimeType: 'image/png',
            size: 0,
            ext: '.png',
            category: 'image',
            mediaUrl: VALID_BLOB_URL,
            cacheUrlShared: true,
            addedAt: Date.now(),
          },
        ],
        revision: 100,
        updatedAt: Date.now(),
      },
    });

    expect(getDraft('session-266')?.attachments.map((a) => ({ id: a.id, url: a.url }))).toEqual([
      { id: modernId, url: VALID_BLOB_URL },
      { id: legacyId, url: MIGRATED_BLOB_URL },
    ]);

    addLegacyGate.resolve();
    await waitFor(() => {
      expect(host.mutateErrors).toHaveLength(0);
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8')) as {
        drafts: Record<string, { attachments: Array<{ id: string }> }>;
      };
      expect(raw.drafts['session-266']?.attachments.map((a) => a.id)).toEqual([modernId, legacyId]);
    });
    expect(getDraft('session-266')?.attachments.map((a) => ({ id: a.id, url: a.url }))).toEqual([
      { id: modernId, url: VALID_BLOB_URL },
      { id: legacyId, url: MIGRATED_BLOB_URL },
    ]);
  });

  it('discards late conversion results when the attachment is removed, draft is cleared/sent, or account switches', async () => {
    let activeOwner = 'owner-a';
    const gateRemove = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const gateClear = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const gateOwner = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const gates = [gateRemove, gateClear, gateOwner];
    let gateIdx = 0;

    const host = attachRealHostDraftStore({
      ownerScope: () => activeOwner,
      cacheMediaForSession: vi.fn(() => gates[gateIdx++]!.promise),
    });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const att1 = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'one.png' }],
    });
    saveDraft('session-266', { text: plainTextToTiptapDoc('keep text'), attachments: att1 });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1));
    saveDraft('session-266', { text: plainTextToTiptapDoc('keep text'), attachments: [] });
    gateRemove.resolve({ url: MIGRATED_BLOB_URL, name: 'one.png', ext: '.png', mimeType: 'image/png', size: 64 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getDraft('session-266')?.attachments).toEqual([]);
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);

    const att2 = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'two.png' }],
    });
    saveDraft('session-266', { text: plainTextToTiptapDoc('sent text'), attachments: att2 });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(2));
    clearDraft('session-266', { reason: 'sent' });
    gateClear.resolve({ url: MIGRATED_BLOB_URL, name: 'two.png', ext: '.png', mimeType: 'image/png', size: 64 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getDraft('session-266')).toBeUndefined();
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);

    const att3 = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'three.png' }],
    });
    saveDraft('session-266', { text: plainTextToTiptapDoc('owner-a text'), attachments: att3 });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(3));
    activeOwner = 'owner-b';
    setDataOwnerGeneration('owner-b', 2);
    setComposerDraftOwner('owner-b');
    await waitForComposerDraftHydration();
    gateOwner.resolve({ url: MIGRATED_BLOB_URL, name: 'three.png', ext: '.png', mimeType: 'image/png', size: 64 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(getDraft('session-266')).toBeUndefined();
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);
  });

  it('deduplicates concurrent sync triggers and does not loop or double-add after URL migration', async () => {
    const gate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const host = attachRealHostDraftStore({
      cacheMediaForSession: vi.fn(() => gate.promise),
    });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'dedup.png' }],
    });
    saveDraft('session-266', { text: plainTextToTiptapDoc('a'), attachments: rewound });
    syncDraftAttachments('session-266');
    saveDraft('session-266', { text: plainTextToTiptapDoc('ab'), attachments: rewound });
    expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1);

    gate.resolve({ url: MIGRATED_BLOB_URL, name: 'dedup.png', ext: '.png', mimeType: 'image/png', size: 99 });
    await waitFor(() => {
      expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(1);
    });

    const migratedAttachments = getDraft('session-266')!.attachments;
    saveDraft('session-266', { text: plainTextToTiptapDoc('abc'), attachments: migratedAttachments });
    syncDraftAttachments('session-266');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1);
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(1);
  });

  it('keeps the attachment in draft, warns, avoids fabricating stagedPath, and does not retry infinitely when conversion fails', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const host = attachRealHostDraftStore({
      cacheMediaForSession: vi.fn(async () => {
        throw new Error("Error invoking remote method 'media:cache-for-session': Error: [INTERNAL] read failed: /private/owner/missing.png");
      }),
    });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'missing.png' }],
    });
    saveDraft('session-266', { text: plainTextToTiptapDoc('still here'), attachments: rewound });

    await waitFor(() => {
      expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1);
      expect(warnSpy).toHaveBeenCalled();
    });
    expect(JSON.stringify(warnSpy.mock.calls)).not.toMatch(/read failed|private|missing\.png/);
    expect(warnSpy).toHaveBeenCalledWith(expect.any(String), 'legacy draft image migration failed', { code: 'INTERNAL' });

    saveDraft('session-266', { text: plainTextToTiptapDoc('still here edited'), attachments: getDraft('session-266')!.attachments });
    syncDraftAttachments('session-266');
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1);
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);
    expect(getDraft('session-266')?.attachments[0]?.url).toBe(LEGACY_XDT_URL);
    warnSpy.mockRestore();
  });

  it('migrates legacy images in new-task drafts (__new__), reports the new blob URL for GC protection, and restores across restart', async () => {
    const host = attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'new-task.png' }],
    });
    saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('new task'), attachments: rewound });

    await waitFor(() => {
      expect(fs.existsSync(draftFilePath)).toBe(true);
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8'));
      expect(composerDraftMediaUrls(raw).has(MIGRATED_BLOB_URL)).toBe(true);
    });

    expect(host.cacheMediaForSession).toHaveBeenCalledExactlyOnceWith({
      url: LEGACY_XDT_URL,
      sessionId: COMPOSER_DRAFT_NEW_SESSION_KEY,
    });
    expect(reportDraftUrls.mock.calls.some(([urls]) => Array.isArray(urls) && urls.includes(MIGRATED_BLOB_URL))).toBe(true);

    resetComposerDraftSyncForTest();
    attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((a) => a.url)).toEqual([MIGRATED_BLOB_URL]);
  });

  it('migrates rewound annotated xdt-image:// source while keeping annotations editable and sendable', async () => {
    const host = attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const strokes = [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.5, y: 0.6 }] }];
    const rewound = buildRewindDraftAttachments({
      images: [
        {
          url: LEGACY_XDT_URL,
          annotationSourceUrl: LEGACY_ANNOTATED_SOURCE_URL,
          annotationStrokes: strokes,
          mimeType: 'image/png',
          originalName: 'annotated.png',
        },
      ],
    });
    expect(rewound[0]?.url).toBe(LEGACY_ANNOTATED_SOURCE_URL);
    expect(rewound[0]?.annotationStrokes).toEqual(strokes);

    saveDraft('session-266', { text: plainTextToTiptapDoc('annotated'), attachments: rewound });

    await waitFor(() => {
      expect(fs.existsSync(draftFilePath)).toBe(true);
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8')) as {
        drafts: Record<string, { attachments: Array<{ mediaUrl?: string }> }>;
      };
      expect(raw.drafts['session-266']?.attachments[0]?.mediaUrl).toBe(MIGRATED_BLOB_URL);
    });

    expect(host.cacheMediaForSession).toHaveBeenCalledExactlyOnceWith({
      url: LEGACY_ANNOTATED_SOURCE_URL,
      sessionId: 'session-266',
    });
    const live = getDraft('session-266')?.attachments[0];
    expect(live?.url).toBe(MIGRATED_BLOB_URL);
    expect(live?.annotationStrokes).toEqual(strokes);

    const burnedBlobUrl = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const readCachedImageAsBase64 = vi.fn(async () => ({ base64: 'AAAA', mimeType: 'image/png' }));
    const cacheImageFromBuffer = vi.fn(async () => ({ url: burnedBlobUrl, filename: 'burned.png' }));
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      readCachedImageAsBase64,
      cacheImageFromBuffer,
    });
    const decodeDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'decode');
    const naturalWidthDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalWidth');
    const naturalHeightDesc = Object.getOwnPropertyDescriptor(HTMLImageElement.prototype, 'naturalHeight');
    Object.defineProperty(HTMLImageElement.prototype, 'decode', { configurable: true, value: () => Promise.resolve() });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', { configurable: true, value: 100 });
    Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', { configurable: true, value: 80 });
    const ctxSpy = vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(
      () => ({ drawImage: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke: vi.fn(), save: vi.fn(), restore: vi.fn() }) as unknown as CanvasRenderingContext2D,
    );
    const toBlobSpy = vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb) => {
      cb(new Blob([new Uint8Array([137, 80, 78, 71])], { type: 'image/png' }));
    });
    try {
      const sent = await materializeAnnotatedAttachmentsForSend([live!], 'session-266');
      expect(readCachedImageAsBase64).toHaveBeenCalledWith({ url: MIGRATED_BLOB_URL });
      expect(cacheImageFromBuffer).toHaveBeenCalledTimes(1);
      expect(sent?.[0]).toMatchObject({
        url: burnedBlobUrl,
        annotated: true,
        annotationSourceUrl: MIGRATED_BLOB_URL,
        annotationStrokes: strokes,
      });
    } finally {
      ctxSpy.mockRestore();
      toBlobSpy.mockRestore();
      if (decodeDesc) Object.defineProperty(HTMLImageElement.prototype, 'decode', decodeDesc);
      else delete (HTMLImageElement.prototype as unknown as Record<string, unknown>).decode;
      if (naturalWidthDesc) Object.defineProperty(HTMLImageElement.prototype, 'naturalWidth', naturalWidthDesc);
      if (naturalHeightDesc) Object.defineProperty(HTMLImageElement.prototype, 'naturalHeight', naturalHeightDesc);
    }

    resetComposerDraftSyncForTest();
    attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();
    expect(getDraft('session-266')?.attachments[0]?.url).toBe(MIGRATED_BLOB_URL);
  });

  it('clears stale pending migration when the same owner generation changes so later sync retries and persists', async () => {
    const firstGate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const secondGate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const thirdGate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    let callCount = 0;
    const host = attachRealHostDraftStore({
      cacheMediaForSession: vi.fn(() => {
        callCount += 1;
        if (callCount === 1) return firstGate.promise;
        if (callCount === 2) return secondGate.promise;
        return thirdGate.promise;
      }),
    });
    (window.electronAPI as unknown as Record<string, unknown>).hostClientMode = false;
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'relogin.png' }],
    });
    const legacyId = rewound[0]!.id;
    saveDraft('session-266', { text: plainTextToTiptapDoc('relogin draft'), attachments: rewound });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1));

    setDataOwnerGeneration('owner-a', 2);
    firstGate.resolve({ url: MIGRATED_BLOB_URL, name: 'relogin.png', ext: '.png', mimeType: 'image/png', size: 128 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(getDraft('session-266')?.attachments[0]?.url).toBe(LEGACY_XDT_URL);
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);

    syncDraftAttachments('session-266');
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(2));

    setDataOwnerGeneration('owner-a', 3);
    secondGate.reject(new Error('stale generation failure'));
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    syncDraftAttachments('session-266');
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(3));

    thirdGate.resolve({ url: MIGRATED_BLOB_URL, name: 'relogin.png', ext: '.png', mimeType: 'image/png', size: 128 });
    await waitFor(() => {
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8')) as {
        drafts: Record<string, { attachments: Array<{ id: string; mediaUrl?: string }> }>;
      };
      expect(raw.drafts['session-266']?.attachments).toEqual([
        expect.objectContaining({ id: legacyId, mediaUrl: MIGRATED_BLOB_URL }),
      ]);
    });
  });

  it('keeps a failed legacy image in the composer when text is empty and another attachment is removed', async () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const host = attachRealHostDraftStore({
      cacheMediaForSession: vi.fn(async () => { throw new Error('ENOENT: missing legacy file'); }),
    });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [
        { url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'broken-legacy.png' },
        { url: VALID_BLOB_URL, mimeType: 'image/png', originalName: 'valid-modern.png' },
      ],
    });
    const legacyId = rewound[0]!.id;
    const modernId = rewound[1]!.id;

    saveDraft('session-266', { text: null, attachments: rewound });

    await waitFor(async () => {
      expect(host.cacheMediaForSession).toHaveBeenCalledTimes(1);
      const current = await host.store.get('session-266');
      expect(current.draft?.attachments.map((a) => a.id)).toEqual([modernId]);
    });

    const { result, unmount } = renderHook(() => useAttachments('session-266'));
    await waitFor(() => expect(result.current.attachments).toHaveLength(2));
    await act(async () => {
      result.current.removeFile(modernId);
    });

    await waitFor(async () => {
      const current = await host.store.get('session-266');
      expect(current.draft).toBeNull();
    });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });

    expect(getDraft('session-266')?.attachments.map((a) => ({ id: a.id, url: a.url }))).toEqual([
      { id: legacyId, url: LEGACY_XDT_URL },
    ]);
    expect(result.current.attachments.map((a) => a.id)).toEqual([legacyId]);
    expect(warnSpy).toHaveBeenCalledWith(expect.any(String), 'legacy draft image migration failed', { code: 'UNKNOWN' });
    unmount();
    warnSpy.mockRestore();
  });

  it('preserves original attachment order on disk and after restart when legacy images finish converting out of order', async () => {
    const legacy1 = 'xdt-image://source-session/order-1.png';
    const legacy2 = 'xdt-image://source-session/order-2.png';
    const legacy3 = 'xdt-image://source-session/order-3.png';
    const blob1 = `cindy-media://blobs/${'1'.repeat(64)}.png`;
    const blob2 = `cindy-media://blobs/${'2'.repeat(64)}.png`;
    const blob3 = `cindy-media://blobs/${'3'.repeat(64)}.png`;
    const gates = new Map([
      [legacy1, deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>()],
      [legacy2, deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>()],
      [legacy3, deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>()],
    ]);

    const host = attachRealHostDraftStore({
      cacheMediaForSession: vi.fn(({ url }: { url: string }) => gates.get(url)!.promise),
    });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewound = buildRewindDraftAttachments({
      images: [
        { url: legacy1, mimeType: 'image/png', originalName: 'order-1.png' },
        { url: legacy2, mimeType: 'image/png', originalName: 'order-2.png' },
        { url: legacy3, mimeType: 'image/png', originalName: 'order-3.png' },
      ],
    });
    const [id1, id2, id3] = rewound.map((a) => a.id);

    saveDraft('session-266', { text: plainTextToTiptapDoc('ordered'), attachments: rewound });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledTimes(3));

    gates.get(legacy2)!.resolve({ url: blob2, name: 'order-2.png', ext: '.png', mimeType: 'image/png', size: 20 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    gates.get(legacy3)!.resolve({ url: blob3, name: 'order-3.png', ext: '.png', mimeType: 'image/png', size: 30 });
    await act(async () => { await Promise.resolve(); await Promise.resolve(); });
    expect(host.mutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);

    gates.get(legacy1)!.resolve({ url: blob1, name: 'order-1.png', ext: '.png', mimeType: 'image/png', size: 10 });
    await waitFor(() => {
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8')) as {
        drafts: Record<string, { attachments: Array<{ id: string; mediaUrl?: string }> }>;
      };
      expect(raw.drafts['session-266']?.attachments.map((a) => [a.id, a.mediaUrl])).toEqual([
        [id1, blob1],
        [id2, blob2],
        [id3, blob3],
      ]);
    });

    resetComposerDraftSyncForTest();
    attachRealHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();
    expect(getDraft('session-266')?.attachments.map((a) => [a.id, a.url])).toEqual([
      [id1, blob1],
      [id2, blob2],
      [id3, blob3],
    ]);
  });

  it.each(['removes the only saved image', 'signs in again as the same owner'] as const)('keeps and saves an image queued behind a converting one when the user %s', async (action) => {
    const gate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const host = attachRealHostDraftStore({ cacheMediaForSession: vi.fn(() => gate.promise) });
    (window.electronAPI as unknown as Record<string, unknown>).hostClientMode = false;
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();
    const queuedUrl = `cindy-media://blobs/${'d'.repeat(64)}.png`;
    const files = buildRewindDraftAttachments({
      images: [VALID_BLOB_URL, LEGACY_XDT_URL, queuedUrl].map((url) => ({ url, mimeType: 'image/png', originalName: 'image.png' })),
    });
    const [savedId, legacyId, queuedId] = files.map((file) => file.id);
    const savedIds = async () => (await host.store.get('session-266')).draft?.attachments.map((file) => file.id);
    saveDraft('session-266', { text: null, attachments: files });
    await waitFor(async () => expect(await savedIds()).toEqual([savedId]));

    const removing = action === 'removes the only saved image';
    const { result, unmount } = renderHook(() => useAttachments('session-266'));
    if (removing) {
      await act(async () => { result.current.removeFile(savedId!); });
      await waitFor(async () => expect((await host.store.get('session-266')).draft).toBeNull());
      await act(async () => { await Promise.resolve(); });
    } else {
      setDataOwnerGeneration('owner-a', 2);
    }
    const expected = removing ? [legacyId, queuedId] : [savedId, legacyId, queuedId];
    expect(getDraft('session-266')?.attachments.map((file) => file.id)).toEqual(expected);
    gate.resolve({ url: MIGRATED_BLOB_URL, name: 'image.png', ext: '.png', mimeType: 'image/png', size: 64 });
    await waitFor(async () => expect(await savedIds()).toEqual(expected));
    unmount();
  });

  it.each(['nothing', 'the text', 'the image address', 'the annotation', 'the image list'] as const)('settles a new-task draft whose image converted during submission when the user changes %s', async change => {
    const gate = deferred<{ url: string; name: string; ext: string; mimeType: string; size: number }>();
    const host = attachRealHostDraftStore({ cacheMediaForSession: vi.fn(() => gate.promise) });
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();
    const attachments = buildRewindDraftAttachments({
      images: [{ url: LEGACY_XDT_URL, mimeType: 'image/png', originalName: 'legacy.png' }],
    });
    const text = plainTextToTiptapDoc('send this');
    saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments });
    await waitFor(() => expect(host.cacheMediaForSession).toHaveBeenCalledOnce());

    const submission = captureNewTaskDraftSubmission(NEW_MAKER_DRAFT_KEY, () => true,
      () => clearDraftAndNotify(NEW_MAKER_DRAFT_KEY, { reason: 'sent' }));
    gate.resolve({ url: MIGRATED_BLOB_URL, name: 'legacy.png', ext: '.png', mimeType: 'image/png', size: 64 });
    await waitFor(async () => {
      const { draft } = await host.store.get(COMPOSER_DRAFT_NEW_SESSION_KEY);
      expect(draft?.attachments.map((file) => file.mediaUrl)).toEqual([MIGRATED_BLOB_URL]);
    });
    const migrated = getDraft(NEW_MAKER_DRAFT_KEY)!.attachments;
    if (change === 'the text') {
      saveDraft(NEW_MAKER_DRAFT_KEY, { text: plainTextToTiptapDoc('send this instead'), attachments: migrated });
    }
    if (change === 'the image address') {
      saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments: [{ ...migrated[0]!, url: VALID_BLOB_URL, path: VALID_BLOB_URL }] });
    }
    if (change === 'the annotation') {
      saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments: [{ ...migrated[0]!, annotationStrokes: [{ points: [{ x: 0, y: 0 }], color: '#000', width: 1 }] as never }] });
    }
    if (change === 'the image list') saveDraft(NEW_MAKER_DRAFT_KEY, { text, attachments: [] });
    submission.clearIfUnchanged();

    if (change === 'nothing') {
      expect(getDraft(NEW_MAKER_DRAFT_KEY)).toBeUndefined();
      await waitFor(async () => expect((await host.store.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft).toBeNull());
    } else {
      expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments.map((file) => file.url))
        .toEqual(change === 'the image list' ? [] : [change === 'the image address' ? VALID_BLOB_URL : MIGRATED_BLOB_URL]);
      await waitFor(async () => {
        const persisted = (await host.store.get(COMPOSER_DRAFT_NEW_SESSION_KEY)).draft;
        expect(persisted?.attachments.map((file) => file.mediaUrl))
          .toEqual(change === 'the image list' ? [] : [change === 'the image address' ? VALID_BLOB_URL : MIGRATED_BLOB_URL]);
        if (change === 'the annotation') {
          expect(persisted?.attachments[0]?.annotationStrokes).toEqual([{ points: [{ x: 0, y: 0 }] }]);
        }
      });
    }
  });
});
