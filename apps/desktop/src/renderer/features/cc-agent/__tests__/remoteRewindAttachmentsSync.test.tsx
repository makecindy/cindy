// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import type { JSONContent } from '@tiptap/core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const stableTranslation = { t: (key: string) => key, i18n: { language: 'en' } };
const mocks = vi.hoisted(() => ({
  rewindPreview: vi.fn(), rewindCommit: vi.fn(), reloadMessages: vi.fn(),
  uploadLocalFile: vi.fn(), uploadBuffer: vi.fn(), resolveBlobSafe: vi.fn(), resolveImageCacheSafe: vi.fn(),
  cleanupStagedChatAttachments: vi.fn(async () => undefined), cleanupCachedImages: vi.fn(async () => undefined),
  readImageBytes: vi.fn(), readCachedImageAsBase64: vi.fn(), cacheImageFromBuffer: vi.fn(), cacheMediaForSession: vi.fn(),
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()), useTranslation: () => stableTranslation,
}));
vi.mock('@/hooks/useStableTranslation', () => ({ useStableTranslation: () => stableTranslation }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => [], useInstalledGhostByInstance: () => undefined }));
vi.mock('@/components/chat/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/components/chat/ModelLightbox', () => ({ ModelLightbox: () => null }));
vi.mock('@/components/chat/TextLightbox', () => ({ TextLightbox: () => null }));
vi.mock('@/components/chat/ToolPayloadLightbox', () => ({ ToolPayloadLightbox: () => null }));
vi.mock('@/lib/toast', () => ({ toast: { error: vi.fn(), success: vi.fn(), warning: vi.fn(), info: vi.fn() } }));
vi.mock('@/lib/sessionService', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@/lib/sessionService')>()),
  rewindPreview: mocks.rewindPreview, rewindCommit: mocks.rewindCommit,
}));
vi.mock('@/lib/makerChatStore', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/lib/makerChatStore')>();
  return { ...actual, makerChatStore: { ...actual.makerChatStore, reloadMessages: mocks.reloadMessages } };
});
vi.mock('../../../../main/device-link/mediaTransfer.desktop', () => ({
  uploadLocalFile: (...args: unknown[]) => mocks.uploadLocalFile(...args),
  uploadBuffer: (...args: unknown[]) => mocks.uploadBuffer(...args),
  removeRemote: vi.fn(async () => undefined), mimeOf: () => 'application/octet-stream',
}));
vi.mock('../../../../main/cindy-media/blobStore.desktop', () => ({ resolveSafe: (...args: unknown[]) => mocks.resolveBlobSafe(...args) }));
vi.mock('../../../../main/imageCacheStore.desktop', () => ({ resolveSafe: (...args: unknown[]) => mocks.resolveImageCacheSafe(...args) }));
vi.mock('../../../../main/device-link/outboundImageCompress', () => ({
  OUTBOUND_IMAGE_INPUT_MAX_BYTES: 10 * 1024 * 1024, mayCompressOutboundImage: () => false, compressOutboundImage: vi.fn(async () => null),
}));
vi.mock('../../../../main/logger.js', () => ({ createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../../main/utils/pinnedDirectory.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../../../main/utils/pinnedDirectory.js')>();
  const nodeFs = await import('node:fs');
  return {
    ...actual,
    pinDirectory: (_root: string, dir: string) => ({ path: dir, stat: nodeFs.statSync(dir, { bigint: true }), close() {} }),
    replacePinnedSibling: (source: string, destination: string) => {
      if (nodeFs.existsSync(destination)) nodeFs.unlinkSync(destination);
      nodeFs.renameSync(source, destination);
    },
  };
});

import { COMPOSER_DRAFT_CHANGED_CHANNEL, COMPOSER_DRAFT_GET_CHANNEL, COMPOSER_DRAFT_MUTATE_CHANNEL, type ComposerDraftMutation } from '@cindy/device-link';
import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ChatSessionFileProvider } from '@/components/chat/ChatSessionFileContext';
import { UserMessage } from '@/components/chat/UserMessage';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { Tooltip } from '@/components/ui/tooltip';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { materializeAnnotatedAttachmentsForSend } from '@/lib/annotationBurnIn';
import { plainTextToComposerDocument } from '@/lib/composerListDocument';
import {
  clearDraft, flushComposerDraftPersistence, getDraft, markRemoteDraftDeviceReconnected,
  removeRemoteOptimisticDraftFragment, resetComposerDraftSyncForTest, restoreRemoteOptimisticDraft,
  saveDraft, setComposerDraftImeComposing, setComposerDraftOwner, setComposerDraftRemoteSessionResolver,
  waitForComposerDraftHydration, watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import { buildRewindDraftAttachments, dropMissingAnnotationSources } from '@/lib/rewindDraftAttachments';
import type { AttachedFile } from '@/lib/fileTypes';
import type { FileRef, ImageRef } from '@/lib/imageRef';
import { buildUserMessageAttachmentPayload, countPathsFromOtherDevice } from '@/lib/messageAttachmentPayload';
import { rewriteToRemoteMedia } from '../../../../shared/remoteMediaUrl';
import { rewriteOutboundMedia } from '../../../../main/device-link/outboundMedia';
import { createComposerDraftStore } from '../../../../main/maker-host/composerDraftsCore';

const D = 'remote-host-a';
const OTHER = 'remote-host-b';
const BLOB_PLAIN = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const BLOB_BURNED = `cindy-media://blobs/${'b'.repeat(64)}.png`;
const BLOB_SOURCE = `cindy-media://blobs/${'c'.repeat(64)}.jpg`;
const BLOB_NEW_BURNED = `cindy-media://blobs/${'e'.repeat(64)}.png`;
const FILE = '/remote/repo/spec.pdf';

function stubImageProbe(resolver: (url: string) => boolean) {
  const probedUrls: string[] = [];
  const OriginalImage = globalThis.Image;
  class FakeImage {
    onload: (() => void) | null = null; onerror: (() => void) | null = null;
    naturalWidth = 200; naturalHeight = 100; private _src = '';
    get src() { return this._src; }
    set src(url: string) {
      this._src = url;
      if (!url.startsWith('data:')) {
        probedUrls.push(url);
        const ok = resolver(url);
        queueMicrotask(() => { if (ok) this.onload?.(); else this.onerror?.(); });
      }
    }
    decode() { return Promise.resolve(); }
  }
  Object.defineProperty(globalThis, 'Image', { configurable: true, value: FakeImage });
  return { probedUrls, restore: () => Object.defineProperty(globalThis, 'Image', { configurable: true, value: OriginalImage }) };
}

function renderForRewind(sessionId: string, content: string, images?: ImageRef[], files?: FileRef[]) {
  return render(
    <MemoryRouter><Tooltip.Provider><ConfirmDialogProvider>
      <ChatSessionFileProvider value={{ sessionId, origin: { kind: 'device', deviceId: D }, workingDir: '/remote/repo' }}>
        <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} content={content} sessionId={sessionId}
          workingDir="/remote/repo" messageClientId="msg-1" images={images} files={files} agentKind="cc" />
      </ChatSessionFileProvider>
    </ConfirmDialogProvider></Tooltip.Provider></MemoryRouter>,
  );
}

async function clickRewindAndConfirm() {
  const moreBtn = screen.getByRole('button', { name: 'chat.messageActionBar.moreActions' });
  fireEvent.pointerDown(moreBtn, { button: 0, ctrlKey: false });
  fireEvent.click(await screen.findByRole('menuitem', { name: 'chat.messageActionBar.rewind' }));
  const confirmButton = await screen.findByRole('button', { name: 'chat.rewind.dialog.confirm' });
  await waitFor(() => expect((confirmButton as HTMLButtonElement).disabled).toBe(false));
  await act(async () => { fireEvent.click(confirmButton); });
  await waitFor(() => expect(mocks.rewindCommit).toHaveBeenCalledTimes(1));
  await waitFor(() => expect(mocks.reloadMessages).toHaveBeenCalledTimes(1));
}

describe('remote rewind attachments with draft sync', () => {
  let tmpRoot: string;
  let hostStore: ReturnType<typeof createComposerDraftStore>;
  let localStore: ReturnType<typeof createComposerDraftStore>;
  let remoteListeners: Set<(push: { deviceId: string; channel: string; payload: unknown }) => void>;
  let localListeners: Set<(event: unknown) => void>;
  let unwatchers: Array<() => void>;
  let hostMutations: Array<{ op: string; attachment?: Record<string, unknown>; attachmentId?: string }>;
  let remoteIds: Set<string>;
  let failHostAdd: boolean;
  const pendingCalls = new Set<Promise<unknown>>();
  const track = <T,>(p: Promise<T>): Promise<T> => {
    pendingCalls.add(p); const done = () => { pendingCalls.delete(p); }; p.then(done, done); return p;
  };
  const drain = async () => {
    await new Promise((r) => setTimeout(r, 0));
    while (pendingCalls.size) {
      await Promise.allSettled([...pendingCalls]);
      await new Promise((r) => setTimeout(r, 0));
    }
  };
  const settle = async () => {
    await drain();
    for (let i = 0; i < 4; i += 1) await new Promise((r) => setTimeout(r, 0));
    await drain();
  };
  const wrap = (store: ReturnType<typeof createComposerDraftStore>) => ({
    ...store,
    get: (...args: Parameters<typeof store.get>) => track(store.get(...args)),
    list: (...args: Parameters<typeof store.list>) => track(store.list(...args)),
    mutate: (...args: Parameters<typeof store.mutate>) => track(store.mutate(...args)),
  });
  const doc = (text: string) => plainTextToComposerDocument(text);
  const img = (id = 'x1') => ({
    id, name: 'screen.png', path: BLOB_PLAIN, ext: '.png', size: 10, category: 'image', mimeType: 'image/png',
    url: rewriteToRemoteMedia(BLOB_PLAIN, D), cacheUrlShared: true, remoteTargetDeviceId: D, remoteMediaUrl: BLOB_PLAIN,
    remoteMaterializedSourceUrl: rewriteToRemoteMedia(BLOB_PLAIN, D), remoteMaterializedSourcePath: BLOB_PLAIN,
  }) as AttachedFile;
  const pdf = (p = FILE, id = 'f1') => ({
    id, name: 'spec.pdf', path: p, ext: '.pdf', size: 10, category: 'pdf', mimeType: 'application/pdf',
    stagedPathShared: true, remoteTargetDeviceId: D, remoteStagedPath: p, remoteMaterializedSourcePath: p,
  }) as AttachedFile;
  const ids = (s: string) => (getDraft(s)?.attachments ?? []).map((a) => a.id);
  const byHost = (m: Record<string, unknown>, ctx: Parameters<typeof hostStore.mutate>[1] = { caller: 'local' } as Parameters<typeof hostStore.mutate>[1]) =>
    hostStore.mutate({ updatedAt: Date.now(), ...m } as ComposerDraftMutation, ctx);
  const other = () => byHost({ op: 'setText', sessionKey: 'another-session', text: `x${Math.random()}` });
  const put = async (s: string, text: JSONContent | null, attachments: AttachedFile[]) => {
    saveDraft(s, { text, attachments });
    // real-wait: wait for the 400ms draft text persist debounce to fire.
    await new Promise((r) => setTimeout(r, 650));
    await settle();
  };
  const start = async (s: string) => {
    remoteIds.add(s); setComposerDraftRemoteSessionResolver((sid) => (remoteIds.has(sid) ? D : null));
    await waitForComposerDraftHydration(); unwatchers.push(watchRemoteComposerDraft(D, s)); await settle();
  };
  const again = async (s: string, how: 'reconnect' | 'reopen') => {
    if (how === 'reconnect') await markRemoteDraftDeviceReconnected(D);
    else { unwatchers.pop()?.(); unwatchers.push(watchRemoteComposerDraft(D, s)); }
    await settle();
  };
  const sent = async (s: string) => { await put(s, doc('first'), []); clearDraft(s, { reason: 'sent' }); await settle(); };

  beforeEach(() => {
    vi.clearAllMocks(); pendingCalls.clear(); hostMutations = []; remoteIds = new Set();
    remoteListeners = new Set(); localListeners = new Set(); unwatchers = []; failHostAdd = false;
    localStorage.clear(); resetComposerDraftSyncForTest();
    tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-1004-r2-')));
    hostStore = wrap(createComposerDraftStore({
      resolveOwnerScope: () => 'owner-sync-1', resolveFilePath: () => path.join(tmpRoot, 'drafts.json'),
      resolveProfileRoot: () => tmpRoot,
      onChanged: (event) => { for (const l of remoteListeners) l({ deviceId: D, channel: COMPOSER_DRAFT_CHANGED_CHANNEL, payload: event }); },
    }));
    localStore = wrap(createComposerDraftStore({
      resolveOwnerScope: () => 'owner-sync-1', resolveFilePath: () => path.join(tmpRoot, 'local-drafts.json'),
      resolveProfileRoot: () => tmpRoot,
      onChanged: (event) => { for (const l of localListeners) l(event); },
    }));
    mocks.rewindPreview.mockReset().mockResolvedValue({ canRewind: true, conversationOnly: true, filesChanged: [] });
    mocks.rewindCommit.mockReset().mockResolvedValue({ sdkSessionId: 'sdk-1', updatedAt: '2026-12-31T00:00:00.000Z', userSendAt: '2026-12-31T00:00:00.000Z' });
    mocks.reloadMessages.mockReset();
    mocks.uploadLocalFile.mockReset().mockImplementation(async (localPath: string) => {
      throw Object.assign(new Error(`ENOENT: no such file or directory, stat '${localPath}'`), { code: 'ENOENT' });
    });
    mocks.uploadBuffer.mockReset();
    mocks.resolveBlobSafe.mockReset().mockImplementation((url: string) => {
      throw Object.assign(new Error(`ENOENT: local blob missing for ${url}`), { code: 'ENOENT' });
    });
    mocks.resolveImageCacheSafe.mockReset().mockImplementation((url: string) => {
      throw Object.assign(new Error(`ENOENT: local cache missing for ${url}`), { code: 'ENOENT' });
    });
    mocks.cleanupStagedChatAttachments.mockReset().mockResolvedValue(undefined);
    mocks.cleanupCachedImages.mockReset().mockResolvedValue(undefined);
    mocks.readImageBytes.mockReset().mockResolvedValue({ base64: 'AAAA', mimeType: 'image/jpeg' });
    mocks.readCachedImageAsBase64.mockReset().mockRejectedValue(new Error('local blob read must not be called'));
    mocks.cacheImageFromBuffer.mockReset().mockResolvedValue({ url: BLOB_NEW_BURNED, filename: 'shot-annotated.png' });
    mocks.cacheMediaForSession.mockReset().mockRejectedValue(new Error('remote media cache unavailable'));
    vi.stubGlobal('electronAPI', {
      hostClientMode: false,
      composerDraft: {
        get: vi.fn(async (sessionKey: string) => localStore.get(sessionKey)),
        list: vi.fn(async () => localStore.list()),
        mutate: vi.fn(async (mutation: ComposerDraftMutation) => localStore.mutate(mutation, { caller: 'local' })),
        onChanged: vi.fn((cb: (event: unknown) => void) => { localListeners.add(cb); return () => localListeners.delete(cb); }),
      },
      deviceLink: {
        invoke: (deviceId: string, channel: string, args: unknown[]) => track((async () => {
          expect(deviceId).toBe(D);
          if (channel === COMPOSER_DRAFT_GET_CHANNEL) return hostStore.get(args[0] as string);
          if (channel === COMPOSER_DRAFT_MUTATE_CHANNEL) {
            const [rewritten] = await rewriteOutboundMedia(channel, args);
            const mutation = rewritten as ComposerDraftMutation;
            hostMutations.push({ op: mutation.op, ...(mutation.op === 'addAttachment' ? { attachment: { ...(mutation.attachment as unknown as Record<string, unknown>) } } : {}), ...(mutation.op === 'removeAttachment' ? { attachmentId: mutation.attachmentId } : {}) });
            if (mutation.op === 'addAttachment' && failHostAdd) throw new Error('host offline');
            return hostStore.mutate(mutation, { caller: 'remote', sourceDeviceId: 'controller-mac' });
          }
          throw new Error(`unexpected channel: ${channel}`);
        })()),
        onRemotePush: (cb: (push: { deviceId: string; channel: string; payload: unknown }) => void) => {
          remoteListeners.add(cb); return () => remoteListeners.delete(cb);
        },
      },
      cleanupStagedChatAttachments: mocks.cleanupStagedChatAttachments,
      cleanupCachedImages: mocks.cleanupCachedImages,
      readImageBytes: mocks.readImageBytes,
      readCachedImageAsBase64: mocks.readCachedImageAsBase64,
      cacheImageFromBuffer: mocks.cacheImageFromBuffer,
      cacheMediaForSession: mocks.cacheMediaForSession,
      ghosts: { listSync: () => ({ ghosts: [] }) },
    });
    setDataOwnerGeneration('owner-sync-1', 1); setComposerDraftOwner('owner-sync-1');
    setComposerDraftRemoteSessionResolver(() => null);
  });

  afterEach(async () => {
    cleanup();
    for (const stop of unwatchers) stop();
    unwatchers = [];
    try { await drain(); } finally {
      setComposerDraftRemoteSessionResolver(undefined); resetComposerDraftSyncForTest();
      localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  it('restores remote image and file for resend without controller local reads', async () => {
    renderForRewind('sess-ui', 'please inspect both', [{ url: BLOB_PLAIN, mimeType: 'image/png', originalName: 'screen.png' }], [{ name: 'spec.pdf', path: FILE }]);
    await clickRewindAndConfirm();
    const draft = getDraft('sess-ui')!;
    expect(draft.attachments).toHaveLength(2);
    const [restoredImage, restoredFile] = draft.attachments;
    const display = rewriteToRemoteMedia(BLOB_PLAIN, D);
    expect(restoredImage).toMatchObject({ url: display, path: BLOB_PLAIN, cacheUrlShared: true, remoteTargetDeviceId: D, remoteMediaUrl: BLOB_PLAIN, remoteMaterializedSourceUrl: display, remoteMaterializedSourcePath: BLOB_PLAIN });
    expect(restoredFile).toMatchObject({ path: FILE, stagedPathShared: true, remoteTargetDeviceId: D, remoteStagedPath: FILE, remoteMaterializedSourcePath: FILE });
    const payload = buildUserMessageAttachmentPayload(draft.attachments, D);
    expect(payload.serializedFiles![0]).toMatchObject({ url: BLOB_PLAIN, path: BLOB_PLAIN, remoteMaterializedOnTarget: true });
    expect(payload.serializedFiles![1]).toMatchObject({ path: FILE, remoteMaterializedOnTarget: true });
    const rewritten = await rewriteOutboundMedia('maker:input:enqueue', ['sess-ui', { text: 'please inspect both', files: payload.serializedFiles }]);
    const wire = (rewritten[1] as { files: Array<Record<string, unknown>> }).files;
    expect(mocks.uploadLocalFile).not.toHaveBeenCalled(); expect(mocks.resolveBlobSafe).not.toHaveBeenCalled();
    expect(wire[0]).toMatchObject({ url: BLOB_PLAIN, path: BLOB_PLAIN }); expect(wire[0].remoteMaterializedOnTarget).toBeUndefined();
    expect(wire[1]).toMatchObject({ path: FILE }); expect(wire[1].remoteMaterializedOnTarget).toBeUndefined();
  });

  it('probes remote annotation source, keeps strokes editable, and uploads newly burned image', async () => {
    const sourceDisplay = rewriteToRemoteMedia(BLOB_SOURCE, D);
    const probe = stubImageProbe((url) => url === sourceDisplay);
    const drawImage = vi.fn(); const stroke = vi.fn();
    vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockImplementation(() => ({ drawImage, translate: vi.fn(), beginPath: vi.fn(), moveTo: vi.fn(), lineTo: vi.fn(), stroke, fill: vi.fn() }) as unknown as CanvasRenderingContext2D);
    vi.spyOn(HTMLCanvasElement.prototype, 'toBlob').mockImplementation((cb: BlobCallback, type?: string) => cb(new Blob(['newly-burned'], { type: type ?? 'image/png' })));
    const initial = { points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }; const added = { points: [{ x: 0.5, y: 0.6 }, { x: 0.8, y: 0.9 }] };
    try {
      renderForRewind('sess-ui-ann', 'check markup', [{ url: BLOB_BURNED, mimeType: 'image/png', originalName: 'shot-annotated.png', annotationSourceUrl: BLOB_SOURCE, annotationStrokes: [initial] }], undefined);
      await clickRewindAndConfirm();
      expect(probe.probedUrls).toContain(sourceDisplay); expect(probe.probedUrls).not.toContain(BLOB_SOURCE);
      const [restored] = getDraft('sess-ui-ann')!.attachments;
      expect(restored).toMatchObject({ url: sourceDisplay, path: BLOB_SOURCE, cacheUrlShared: true, annotationStrokes: [initial], remoteTargetDeviceId: D, remoteMediaUrl: BLOB_SOURCE, remoteMaterializedSourceUrl: sourceDisplay, remoteMaterializedSourcePath: BLOB_SOURCE });
      expect(restored.annotated).toBeUndefined(); expect(restored.baseAnnotated).toBeUndefined();
      const [burned] = (await materializeAnnotatedAttachmentsForSend([{ ...restored, annotationStrokes: [initial, added] }], 'sess-ui-ann', { stripAnnotationMeta: true }))!;
      expect(mocks.readImageBytes).toHaveBeenCalledWith({ url: sourceDisplay }); expect(mocks.readCachedImageAsBase64).not.toHaveBeenCalled();
      expect(drawImage).toHaveBeenCalledTimes(1); expect(stroke).toHaveBeenCalledTimes(4);
      expect(burned).toMatchObject({ url: BLOB_NEW_BURNED, annotated: true });
      expect(burned.remoteTargetDeviceId).toBeUndefined(); expect(burned.remoteMediaUrl).toBeUndefined(); expect(burned.annotationStrokes).toBeUndefined();
      const localBurned = path.join(tmpRoot, 'burned.png'); fs.writeFileSync(localBurned, 'newly-burned');
      mocks.resolveBlobSafe.mockImplementation((url: string) => { if (url === BLOB_NEW_BURNED) return { absPath: localBurned, mimeType: 'image/png' }; throw Object.assign(new Error(`unexpected blob ${url}`), { code: 'ENOENT' }); });
      mocks.uploadLocalFile.mockResolvedValueOnce({ key: 'uploads/new-burned.png', contentType: 'image/png', size: 12, sha256: 'f'.repeat(64) });
      const payload = buildUserMessageAttachmentPayload([burned], D);
      expect(payload.serializedFiles![0].remoteMaterializedOnTarget).toBeUndefined();
      await rewriteOutboundMedia('maker:input:enqueue', ['sess-ui-ann', { text: 'check markup', files: payload.serializedFiles }]);
      expect(mocks.uploadLocalFile).toHaveBeenCalledWith(localBurned, expect.objectContaining({ contentType: 'image/jpeg' }));
    } finally { probe.restore(); }
  });

  it('falls back to the remote burned image when annotation source is missing', async () => {
    const sourceDisplay = rewriteToRemoteMedia(BLOB_SOURCE, D);
    const images = await dropMissingAnnotationSources([{ url: BLOB_BURNED, mimeType: 'image/png', originalName: 'shot-annotated.png', annotationSourceUrl: BLOB_SOURCE, annotationStrokes: [{ points: [{ x: 0, y: 0 }, { x: 1, y: 1 }] }] }], async (url) => url !== sourceDisplay, D);
    const built = buildRewindDraftAttachments({ images, remoteDeviceId: D });
    expect(built[0]).toMatchObject({ url: rewriteToRemoteMedia(BLOB_BURNED, D), path: BLOB_BURNED, baseAnnotated: true, remoteTargetDeviceId: D, remoteMediaUrl: BLOB_BURNED, remoteMaterializedSourceUrl: rewriteToRemoteMedia(BLOB_BURNED, D), remoteMaterializedSourcePath: BLOB_BURNED });
    expect(buildUserMessageAttachmentPayload(built, D).serializedFiles![0].remoteMaterializedOnTarget).toBe(true);
  });

  it('adds images to host and restores them from host; keeps plain files local and resendable, and local deletion stays deleted', async () => {
    const s = 'sess-s1'; await start(s);
    await put(s, doc('look'), [{ ...img(), baseAnnotated: true }, pdf()]);
    await waitFor(() => expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(1));
    const add = hostMutations.find((m) => m.op === 'addAttachment')!.attachment!;
    expect(add).toMatchObject({ id: 'x1', mediaUrl: BLOB_PLAIN, cacheUrlShared: true });
    expect(add.remoteMaterializedOnTarget).toBeUndefined(); expect(add.stagedPath).toBeUndefined();
    expect((await hostStore.get(s)).draft?.attachments.map((a) => a.id)).toEqual(['x1']);
    await byHost({ op: 'setText', sessionKey: s, text: 'look 2' }); await settle();
    expect(ids(s)).toEqual(['x1', 'f1']);
    expect(getDraft(s)!.attachments.find((a) => a.id === 'x1')?.baseAnnotated).toBe(true);
    const draft = getDraft(s)!;
    const payload = buildUserMessageAttachmentPayload(draft.attachments, D);
    const uploads = mocks.uploadLocalFile.mock.calls.length;
    const rewritten = await rewriteOutboundMedia('maker:input:enqueue', [s, { text: 'look 2', files: payload.serializedFiles }]);
    expect(mocks.uploadLocalFile).toHaveBeenCalledTimes(uploads);
    const wire = (rewritten[1] as { files: Array<Record<string, unknown>> }).files;
    expect(wire.find((f) => f.path === FILE)!.remoteMaterializedOnTarget).toBeUndefined();
    await put(s, draft.text, draft.attachments.filter((a) => a.id !== 'f1'));
    await byHost({ op: 'setText', sessionKey: s, text: 'look 3' }); await settle(); await again(s, 'reconnect');
    expect(ids(s)).toEqual(['x1']);
    expect(hostMutations.some((m) => m.op === 'removeAttachment')).toBe(false);
    for (const stop of unwatchers.splice(0)) stop();
    resetComposerDraftSyncForTest(); await waitForComposerDraftHydration(); unwatchers.push(watchRemoteComposerDraft(D, s)); await settle();
    expect(ids(s)).toEqual(['x1']);
    expect(getDraft(s)!.attachments[0]).toMatchObject({ remoteTargetDeviceId: D, remoteMediaUrl: BLOB_PLAIN, cacheUrlShared: true });
    const localKey = 'sess-s1-local';
    await put(localKey, doc('local'), [{ id: 'l1', name: 'a.png', path: BLOB_BURNED, url: BLOB_BURNED, ext: '.png', size: 5, category: 'image', mimeType: 'image/png', cacheUrlShared: true, baseAnnotated: true } as AttachedFile]);
    await localStore.mutate({ op: 'setText', sessionKey: localKey, text: 'local 2', updatedAt: Date.now() } as ComposerDraftMutation, { caller: 'local' });
    await settle();
    const localAttachment = getDraft(localKey)?.attachments[0];
    expect(localAttachment?.baseAnnotated).toBeUndefined();
    expect(buildUserMessageAttachmentPayload([localAttachment!], undefined).serializedFiles![0].annotated).toBeUndefined();
  });

  it('does not treat a plain-file-only draft as a pending upload or block sending', async () => {
    const s = 'sess-s2'; await start(s);
    await put(s, null, [pdf()]);
    expect(ids(s)).toEqual(['f1']);
    expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);
    expect((await hostStore.get(s)).draft).toBeNull();
    await markRemoteDraftDeviceReconnected(D); await settle();
    expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);
    const payload = buildUserMessageAttachmentPayload(getDraft(s)!.attachments, D);
    expect(payload.serializedFiles![0]).toMatchObject({ path: FILE, remoteMaterializedOnTarget: true });
    const uploads = mocks.uploadLocalFile.mock.calls.length;
    await rewriteOutboundMedia('maker:input:enqueue', [s, { text: '', files: payload.serializedFiles }]);
    expect(mocks.uploadLocalFile).toHaveBeenCalledTimes(uploads);
  });

  it('keeps a local file across a replayed old clear, and still clears on a real new clear', async () => {
    for (const how of ['reconnect', 'reopen'] as const) for (const otherWrite of [false, true]) {
      const s = `sess-s3-${how}-${otherWrite}`; await start(s); await sent(s);
      await put(s, null, [pdf()]); expect(ids(s)).toEqual(['f1']);
      if (otherWrite) await other();
      await again(s, how); expect(ids(s)).toEqual(['f1']);
      await byHost({ op: 'clear', sessionKey: s, reason: 'sent' }); await settle();
      expect(ids(s)).toEqual([]);
    }
  });

  it('keeps a local file when emptying the draft text records a host clear', async () => {
    for (const how of ['reconnect', 'reopen'] as const) {
      const s = `sess-s4-${how}`; await start(s); await sent(s);
      await put(s, doc('look'), [pdf()]);
      await put(s, null, getDraft(s)!.attachments);
      expect(ids(s)).toEqual(['f1']);
      await again(s, how); expect(ids(s)).toEqual(['f1']);
    }
  });

  it('keeps a local file when the host removes its last image and records a clear', async () => {
    for (const how of ['reconnect', 'reopen'] as const) {
      const s = `sess-s5-${how}`; hostMutations.length = 0; await start(s); await sent(s);
      await put(s, null, [img(), pdf()]);
      await waitFor(() => expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(1));
      await byHost({ op: 'removeAttachment', sessionKey: s, attachmentId: 'x1' }); await settle();
      expect(ids(s)).toEqual(['f1']);
      await again(s, how); expect(ids(s)).toEqual(['f1']);
    }
  });

  it('treats an empty signature as unconfirmed and re-adds the image after reconnect', async () => {
    const s = 'sess-s6'; await start(s);
    await put(s, doc('t'), [img()]);
    expect((await hostStore.get(s)).draft?.attachments.map((a) => a.id)).toEqual(['x1']);
    const api = (window as unknown as { electronAPI: { deviceLink: { invoke: (d: string, c: string, a: unknown[]) => Promise<unknown> } } }).electronAPI;
    const inv = api.deviceLink.invoke; let mode = 'lose';
    api.deviceLink.invoke = async (d: string, c: string, a: unknown[]) => {
      if (mode === 'lose' && (a[0] as { op?: string } | undefined)?.op === 'removeAttachment') { await inv(d, c, a); mode = 'down'; throw new Error('link lost'); }
      if (mode === 'down') throw new Error('link lost');
      return inv(d, c, a);
    };
    const keep = getDraft(s)!.attachments; const listeners = [...remoteListeners]; remoteListeners.clear();
    await put(s, doc('t'), []); await put(s, doc('t'), keep);
    expect(ids(s)).toEqual(['x1']);
    expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(1);
    mode = 'up'; for (const l of listeners) remoteListeners.add(l);
    await again(s, 'reconnect');
    await waitFor(() => expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(2));
    expect(ids(s)).toEqual(['x1']);
    expect((await hostStore.get(s)).draft?.attachments.map((a) => a.id)).toEqual(['x1']);
  });

  it('clears a local file on a real host clear and never revives it on later pushes', async () => {
    for (const who of ['host', 'third'] as const) {
      const s = `sess-s7-${who}`; await start(s);
      await put(s, doc('look'), [pdf()]); expect(ids(s)).toEqual(['f1']);
      await byHost({ op: 'clear', sessionKey: s, reason: 'sent' }, who === 'host' ? { caller: 'local' } : { caller: 'remote', sourceDeviceId: 'third' }); await settle();
      expect(ids(s)).toEqual([]);
      await byHost({ op: 'setText', sessionKey: s, text: 'new' }); await settle();
      expect(ids(s)).toEqual([]);
    }
  });

  it('does not add old-device image or file to another device and keeps them locally', async () => {
    const s = 'sess-s8'; await start(s);
    const otherImg = { ...img('x2'), url: rewriteToRemoteMedia(BLOB_PLAIN, OTHER), remoteTargetDeviceId: OTHER } as AttachedFile;
    const otherPdf = { ...pdf(FILE, 'f2'), remoteTargetDeviceId: OTHER } as AttachedFile;
    await put(s, doc('other'), [otherImg, otherPdf]);
    expect(ids(s)).toEqual(['x2', 'f2']);
    expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);
    await byHost({ op: 'setText', sessionKey: s, text: 'other 2' }); await settle();
    expect(ids(s)).toEqual(['x2', 'f2']);
    await again(s, 'reconnect');
    expect(hostMutations.filter((m) => m.op === 'addAttachment')).toHaveLength(0);
    expect(mocks.resolveBlobSafe).not.toHaveBeenCalled();
    expect(mocks.uploadLocalFile).not.toHaveBeenCalled();
    const draft = getDraft(s)!;
    const payload = buildUserMessageAttachmentPayload(draft.attachments, D);
    expect(payload.serializedFiles!.every((f) => f.remoteMaterializedOnTarget === undefined)).toBe(true);
    expect(countPathsFromOtherDevice(payload.serializedFiles, draft.attachments, 'device')).toBe(1);
  });

  it('clears text and attachments when an offline deletion meets a host send', async () => {
    for (const who of ['host', 'third'] as const) {
      const s = `sess-s10-${who}`; await start(s);
      await put(s, doc('look'), []);
      const hostImg = (id: string) => ({ id, name: `${id}.png`, mimeType: 'image/png', size: 10, ext: '.png', category: 'image', mediaUrl: BLOB_PLAIN });
      for (const id of ['h1', 'h2']) await byHost({ op: 'addAttachment', sessionKey: s, attachment: hostImg(id) });
      await settle(); expect(ids(s)).toEqual(['h1', 'h2']);
      const listeners = [...remoteListeners]; remoteListeners.clear();
      const api = (window as unknown as { electronAPI: { deviceLink: { invoke: (d: string, c: string, a: unknown[]) => Promise<unknown> } } }).electronAPI;
      const inv = api.deviceLink.invoke; let offline = true;
      api.deviceLink.invoke = async (d, c, a) => { if (offline) throw new Error('link lost'); return inv(d, c, a); };
      await put(s, getDraft(s)!.text, getDraft(s)!.attachments.filter((a) => a.id !== 'h1'));
      expect(ids(s)).toEqual(['h2']);
      await byHost({ op: 'clear', sessionKey: s, reason: 'sent' }, who === 'host' ? { caller: 'local' } : { caller: 'remote', sourceDeviceId: 'third' });
      offline = false; for (const l of listeners) remoteListeners.add(l);
      await again(s, 'reconnect');
      expect(ids(s)).toEqual([]);
      expect(getDraft(s)?.text ?? null).toBeNull();
    }
  });

  it('clears remaining attachments when a rejected empty-text reply meets a host send', async () => {
    const s = 'sess-s12'; await start(s);
    await put(s, doc('look'), []);
    await byHost({ op: 'addAttachment', sessionKey: s, attachment: { id: 'h1', name: 'h1.png', mimeType: 'image/png', size: 10, ext: '.png', category: 'image', mediaUrl: BLOB_PLAIN } });
    await settle(); expect(ids(s)).toEqual(['h1']);
    const listeners = [...remoteListeners]; remoteListeners.clear();
    const api = (window as unknown as { electronAPI: { deviceLink: { invoke: (d: string, c: string, a: unknown[]) => Promise<unknown> } } }).electronAPI;
    const inv = api.deviceLink.invoke; let offline = true;
    api.deviceLink.invoke = async (d, c, a) => { if (offline) throw new Error('link lost'); return inv(d, c, a); };
    await put(s, null, getDraft(s)!.attachments);
    await byHost({ op: 'clear', sessionKey: s, reason: 'sent' }, { caller: 'remote', sourceDeviceId: 'third' });
    offline = false; for (const l of listeners) remoteListeners.add(l);
    await again(s, 'reconnect');
    expect(ids(s)).toEqual([]);
    expect(getDraft(s)?.text ?? null).toBeNull();
  });

  it('clears text and attachments when a host send arrives during IME composition', async () => {
    const s = 'sess-s11'; await start(s);
    await put(s, doc('look'), []);
    await byHost({ op: 'addAttachment', sessionKey: s, attachment: { id: 'h1', name: 'h1.png', mimeType: 'image/png', size: 10, ext: '.png', category: 'image', mediaUrl: BLOB_PLAIN } });
    await settle(); expect(ids(s)).toEqual(['h1']);
    const tok = {}; setComposerDraftImeComposing(true, 'some-other-session', undefined, undefined, tok);
    await byHost({ op: 'clear', sessionKey: s, reason: 'sent' }); await other(); await again(s, 'reopen');
    expect(ids(s)).toEqual([]);
    setComposerDraftImeComposing(false, 'some-other-session', 'cancelled', undefined, tok);
    await settle(); await again(s, 'reopen');
    expect(ids(s)).toEqual([]);
    expect(getDraft(s)?.text ?? null).toBeNull();
  });

  it('clears after a successful send and after a restored failed-send draft is removed', async () => {
    const s = 'sess-s9'; await start(s);
    await put(s, doc('look'), [img(), pdf()]);
    const before = getDraft(s)!;
    clearDraft(s, { reason: 'sent' }); await settle();
    await byHost({ op: 'setText', sessionKey: s, text: 'late' }); await settle();
    await again(s, 'reconnect'); expect(ids(s)).toEqual([]);
    await byHost({ op: 'clear', sessionKey: s, reason: 'manual' }); await settle();
    restoreRemoteOptimisticDraft(s, { clientId: 'c1', text: before.text, attachments: before.attachments, browserComments: [] });
    flushComposerDraftPersistence(); await settle();
    expect(ids(s)).toEqual(['x1', 'f1']);
    const now = getDraft(s)!;
    const removed = removeRemoteOptimisticDraftFragment(
      { text: now.text, attachments: now.attachments, browserComments: [] },
      { text: before.text, attachments: before.attachments, browserComments: [] },
    );
    saveDraft(s, { text: removed.text, attachments: [...removed.attachments] }); flushComposerDraftPersistence(); await settle();
    await again(s, 'reconnect'); expect(ids(s)).toEqual([]);
  });
});
