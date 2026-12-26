// @vitest-environment jsdom
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ComposerDraftChangedEvent, ComposerDraftMutation } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { useAttachments } from '@/hooks/useAttachments';
import {
  discardDraft,
  getDraft,
  mergeIncomingAttachments,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { materializeAnnotatedAttachmentsForSend } from '@/lib/annotationBurnIn';
import { buildRewindDraftAttachments } from '@/lib/rewindDraftAttachments';
import {
  cleanupStagedAttachments,
  stagePinnedAttachment,
} from '../../main/cindy-media/stagedAttachmentCore';
import { createComposerDraftStore } from '../../main/maker-host/composerDraftsCore';
import { cleanupDraftStagedFile } from '../../main/maker-host/remoteOutboxStoreCore';

vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k, i18n: { language: 'en' } }),
}));

const VALID_BLOB_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;

describe('rewound draft attachments stay shared on removal and across draft sync/restarts', () => {
  let tmpProfile: string;
  let ownerCacheDir: string;
  let draftFilePath: string;
  let cleanupStagedChatAttachments: ReturnType<typeof vi.fn>;
  let cleanupCachedImages: ReturnType<typeof vi.fn>;
  let stageChatAttachment: ReturnType<typeof vi.fn>;
  let cacheImageFromBuffer: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    localStorage.clear();
    resetComposerDraftSyncForTest();
    tmpProfile = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-rewind-shared-')));
    ownerCacheDir = path.join(tmpProfile, 'chat-attachment-cache', 'owner-a');
    fs.mkdirSync(path.join(tmpProfile, 'owner-a'), { recursive: true });
    draftFilePath = path.join(tmpProfile, 'owner-a', 'composer-drafts.json');
    setDataOwnerGeneration('owner-a', 1);

    cleanupStagedChatAttachments = vi.fn(async (filePaths: readonly string[]) => {
      await cleanupStagedAttachments(tmpProfile, ownerCacheDir, filePaths, () => true);
    });
    cleanupCachedImages = vi.fn(async () => undefined);
    stageChatAttachment = vi.fn(async ({ sourcePath, suggestedName }: { sourcePath: string; suggestedName: string }) => {
      const bytes = fs.readFileSync(sourcePath);
      const stagedPath = await stagePinnedAttachment(tmpProfile, ownerCacheDir, suggestedName, {
        expectedSize: BigInt(bytes.byteLength),
        copyTo: async (handle) => {
          await handle.writeFile(bytes);
        },
      });
      return { success: true as const, path: stagedPath };
    });
    cacheImageFromBuffer = vi.fn(async ({ sessionId }: { sessionId: string }) => ({
      url: `xdt-image://${sessionId}/pasted-001.png`,
    }));

    vi.stubGlobal('electronAPI', {
      cleanupStagedChatAttachments,
      cleanupCachedImages,
      stageChatAttachment,
      cacheImageFromBuffer,
      getFilePath: (file: File & { path?: string }) => file.path ?? '',
      ghosts: { listSync: () => ({ ghosts: [] }) },
    });
    setComposerDraftOwner('owner-a');
  });

  afterEach(() => {
    discardDraft('forked-session');
    discardDraft('other-session');
    resetComposerDraftSyncForTest();
    vi.unstubAllGlobals();
    localStorage.clear();
    fs.rmSync(tmpProfile, { recursive: true, force: true });
  });

  function attachHostDraftStore() {
    let onChangedListener: ((event: ComposerDraftChangedEvent) => void) | null = null;
    const store = createComposerDraftStore({
      resolveOwnerScope: () => 'owner-a',
      resolveProfileRoot: () => tmpProfile,
      resolveFilePath: () => draftFilePath,
      hasDataOwner: () => true,
      isLocalStagedPathAllowed: (candidate) => path.isAbsolute(candidate),
      cleanupMaterializedAttachment: (attachment) => {
        cleanupDraftStagedFile(attachment.stagedPath, path.join(tmpProfile, 'owner-a'));
      },
      onChanged: (event) => {
        onChangedListener?.(event);
      },
    });
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      composerDraft: {
        list: () => store.list(),
        get: (sessionKey: string) => store.get(sessionKey),
        mutate: (mutation: ComposerDraftMutation) => store.mutate(mutation, { caller: 'local' }),
        onChanged: (cb: (event: ComposerDraftChangedEvent) => void) => {
          onChangedListener = cb;
          return () => {
            if (onChangedListener === cb) onChangedListener = null;
          };
        },
      },
    });
    return store;
  }

  it('keeps shared staged .bin file intact on disk when removing a rewound file attachment in a forked task', async () => {
    const stagedPath = await stagePinnedAttachment(tmpProfile, ownerCacheDir, 'deploy.sh', {
      expectedSize: BigInt(Buffer.byteLength('#!/bin/sh\necho hi\n')),
      copyTo: async (handle) => {
        await handle.writeFile('#!/bin/sh\necho hi\n');
      },
    });
    expect(fs.existsSync(stagedPath)).toBe(true);

    const draftAttachments = buildRewindDraftAttachments({
      files: [{ name: 'deploy.sh', path: stagedPath }],
    });
    saveDraft('forked-session', { text: null, attachments: draftAttachments });

    const { result, unmount } = renderHook(() => useAttachments('forked-session'));
    await waitFor(() => expect(result.current.attachments).toHaveLength(1));
    const [restoredFile] = result.current.attachments;
    expect(restoredFile.path).toBe(stagedPath);
    expect(restoredFile.stagedPathShared).toBe(true);

    await act(async () => {
      result.current.removeFile(restoredFile.id);
    });
    await Promise.all(cleanupStagedChatAttachments.mock.results.map((r) => r.value));
    unmount();

    expect(fs.existsSync(stagedPath)).toBe(true);
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalled();
  });

  it('does not clean up a shared plain xdt-image:// cached image when removing a rewound image attachment', async () => {
    const sharedImageUrl = 'xdt-image://source-session/shared-001.png';
    const draftAttachments = buildRewindDraftAttachments({
      images: [{ url: sharedImageUrl, mimeType: 'image/png', originalName: 'screen.png' }],
    });
    saveDraft('forked-session', { text: null, attachments: draftAttachments });

    const { result, unmount } = renderHook(() => useAttachments('forked-session'));
    await waitFor(() => expect(result.current.attachments).toHaveLength(1));
    expect(result.current.attachments[0]?.cacheUrlShared).toBe(true);

    await act(async () => {
      result.current.removeFile(result.current.attachments[0]!.id);
      await Promise.resolve();
    });
    unmount();

    expect(cleanupCachedImages).not.toHaveBeenCalled();
  });

  it('still cleans up newly added unsent staged files and pasted cached images when removed', async () => {
    const sourceScript = path.join(tmpProfile, 'fresh-deploy.sh');
    fs.writeFileSync(sourceScript, '#!/bin/sh\necho fresh\n');

    const freshFile = new File(['#!/bin/sh\necho fresh\n'], 'fresh-deploy.sh', {
      type: 'application/x-sh',
    }) as File & { path?: string };
    Object.defineProperty(freshFile, 'path', { value: sourceScript });

    const pastedBlob = new Blob([new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10])], {
      type: 'image/png',
    });

    const { result, unmount } = renderHook(() => useAttachments('forked-session'));

    await act(async () => {
      await result.current.addFiles([freshFile]);
      await result.current.addClipboardImage(pastedBlob);
    });

    await waitFor(() => expect(result.current.attachments).toHaveLength(2));
    const addedStaged = result.current.attachments.find((item) => item.name === 'fresh-deploy.sh')!;
    const addedImage = result.current.attachments.find((item) => item.category === 'image')!;
    expect(addedStaged.stagedPathShared).toBeUndefined();
    expect(addedStaged.path.endsWith('.bin')).toBe(true);
    expect(fs.existsSync(addedStaged.path)).toBe(true);
    expect(addedImage.cacheUrlShared).toBeUndefined();
    expect(addedImage.url).toBe('xdt-image://forked-session/pasted-001.png');

    await act(async () => {
      result.current.removeFile(addedStaged.id);
      result.current.removeFile(addedImage.id);
    });
    await Promise.all(cleanupStagedChatAttachments.mock.results.map((r) => r.value));
    unmount();

    expect(cleanupStagedChatAttachments).toHaveBeenCalledWith([addedStaged.path]);
    expect(fs.existsSync(addedStaged.path)).toBe(false);
    expect(cleanupCachedImages).toHaveBeenCalledWith(['xdt-image://forked-session/pasted-001.png']);
  });

  it('preserves shared flags across host draft sync, session switching, and full app restart', async () => {
    attachHostDraftStore();
    resetComposerDraftSyncForTest();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const stagedPath = await stagePinnedAttachment(tmpProfile, ownerCacheDir, 'release.sh', {
      expectedSize: BigInt(Buffer.byteLength('#!/bin/sh\necho release\n')),
      copyTo: async (handle) => {
        await handle.writeFile('#!/bin/sh\necho release\n');
      },
    });
    expect(fs.existsSync(stagedPath)).toBe(true);

    const draftAttachments = buildRewindDraftAttachments({
      files: [{ name: 'release.sh', path: stagedPath }],
      images: [{ url: VALID_BLOB_URL, mimeType: 'image/png', originalName: 'diagram.png' }],
    });
    saveDraft('forked-session', { text: null, attachments: draftAttachments });

    await waitFor(() => {
      expect(fs.existsSync(draftFilePath)).toBe(true);
      const raw = JSON.parse(fs.readFileSync(draftFilePath, 'utf8')) as {
        drafts: Record<string, { attachments: Array<{ stagedPathShared?: boolean; cacheUrlShared?: boolean }> }>;
      };
      const persisted = raw.drafts['forked-session']?.attachments ?? [];
      expect(persisted).toHaveLength(2);
      expect(persisted.some((item) => item.stagedPathShared === true)).toBe(true);
      expect(persisted.some((item) => item.cacheUrlShared === true)).toBe(true);
    });

    const firstMount = renderHook(
      ({ sessionId }: { sessionId: string }) => useAttachments(sessionId),
      { initialProps: { sessionId: 'forked-session' } },
    );
    await waitFor(() => expect(firstMount.result.current.attachments).toHaveLength(2));
    firstMount.rerender({ sessionId: 'other-session' });
    await waitFor(() => expect(firstMount.result.current.attachments).toHaveLength(0));
    firstMount.rerender({ sessionId: 'forked-session' });
    await waitFor(() => expect(firstMount.result.current.attachments).toHaveLength(2));
    expect(firstMount.result.current.attachments.find((item) => item.path === stagedPath)?.stagedPathShared).toBe(true);
    expect(firstMount.result.current.attachments.find((item) => item.url === VALID_BLOB_URL)?.cacheUrlShared).toBe(true);
    firstMount.unmount();

    resetComposerDraftSyncForTest();
    const restartedStore = attachHostDraftStore();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const hydratedDraft = getDraft('forked-session');
    expect(hydratedDraft?.attachments).toHaveLength(2);
    expect(hydratedDraft?.attachments.find((item) => item.path === stagedPath)?.stagedPathShared).toBe(true);
    expect(hydratedDraft?.attachments.find((item) => item.url === VALID_BLOB_URL)?.cacheUrlShared).toBe(true);

    const afterRestart = renderHook(() => useAttachments('forked-session'));
    await waitFor(() => expect(afterRestart.result.current.attachments).toHaveLength(2));
    const [firstAtt, secondAtt] = afterRestart.result.current.attachments;

    await act(async () => {
      afterRestart.result.current.removeFile(firstAtt!.id);
      afterRestart.result.current.removeFile(secondAtt!.id);
    });
    await waitFor(async () => {
      const current = await restartedStore.get('forked-session');
      expect(current.draft?.attachments ?? []).toHaveLength(0);
    });
    await Promise.all(cleanupStagedChatAttachments.mock.results.map((r) => r.value));
    afterRestart.unmount();
    delete (window.electronAPI as unknown as Record<string, unknown>).composerDraft;

    expect(fs.existsSync(stagedPath)).toBe(true);
    expect(cleanupStagedChatAttachments).not.toHaveBeenCalled();
    expect(cleanupCachedImages).not.toHaveBeenCalled();
  });

  it('retains local shared flags when a host echo omits optional shared fields', () => {
    const existing = buildRewindDraftAttachments({
      files: [{ name: 'deploy.sh', path: '/tmp/chat-attachment-cache/owner-a/abc.bin' }],
      images: [{ url: 'xdt-image://source-session/shared-002.png', mimeType: 'image/png', originalName: 'shared-002.png' }],
    });
    const echoedWithoutFlags = existing.map(({ cacheUrlShared: _c, stagedPathShared: _s, ...rest }) => rest);
    const merged = mergeIncomingAttachments(existing, echoedWithoutFlags);
    expect(merged.find((item) => item.name === 'deploy.sh')?.stagedPathShared).toBe(true);
    expect(merged.find((item) => item.category === 'image')?.cacheUrlShared).toBe(true);
  });

  it('keeps a shared file inside chat-attachments/drafts intact when Host reclaims removed or cleared drafts, while deleting unshared materialized draft files', async () => {
    const draftsDir = path.join(tmpProfile, 'owner-a', 'chat-attachments', 'drafts');
    fs.mkdirSync(draftsDir, { recursive: true });
    const sharedDraftFile = path.join(draftsDir, 'remote-1111-spec.pdf');
    const unsharedDraftFile = path.join(draftsDir, 'remote-2222-temp.pdf');
    const sharedClearFile = path.join(draftsDir, 'remote-3333-notes.pdf');
    fs.writeFileSync(sharedDraftFile, 'shared-pdf-bytes');
    fs.writeFileSync(unsharedDraftFile, 'unshared-pdf-bytes');
    fs.writeFileSync(sharedClearFile, 'shared-clear-bytes');

    const store = attachHostDraftStore();
    resetComposerDraftSyncForTest();
    setComposerDraftOwner('owner-a');
    await waitForComposerDraftHydration();

    const rewoundShared = buildRewindDraftAttachments({
      files: [
        { name: 'spec.pdf', path: sharedDraftFile },
        { name: 'notes.pdf', path: sharedClearFile },
      ],
    });
    const unsharedAttachment = {
      id: 'unshared-draft-att',
      name: 'temp.pdf',
      path: unsharedDraftFile,
      ext: '.pdf',
      size: 18,
      category: 'pdf' as const,
      mimeType: 'application/pdf',
    };
    saveDraft('forked-session', {
      text: null,
      attachments: [rewoundShared[0]!, unsharedAttachment, rewoundShared[1]!],
    });

    await waitFor(async () => {
      const persisted = await store.get('forked-session');
      expect(persisted.draft?.attachments).toHaveLength(3);
    });

    const { result, unmount } = renderHook(() => useAttachments('forked-session'));
    await waitFor(() => expect(result.current.attachments).toHaveLength(3));

    const sharedAtt = result.current.attachments.find((item) => item.path === sharedDraftFile)!;
    const unsharedAtt = result.current.attachments.find((item) => item.path === unsharedDraftFile)!;
    await act(async () => {
      result.current.removeFile(sharedAtt.id);
      result.current.removeFile(unsharedAtt.id);
    });
    await waitFor(async () => {
      const current = await store.get('forked-session');
      expect(current.draft?.attachments).toHaveLength(1);
    });

    expect(fs.existsSync(sharedDraftFile)).toBe(true);
    expect(fs.existsSync(unsharedDraftFile)).toBe(false);

    await act(async () => {
      await store.mutate(
        {
          op: 'clear',
          sessionKey: 'forked-session',
          clientUpdatedAt: Date.now() + 1000,
          reason: 'manual',
        },
        { caller: 'local' },
      );
    });
    unmount();
    delete (window.electronAPI as unknown as Record<string, unknown>).composerDraft;

    expect(fs.existsSync(sharedClearFile)).toBe(true);
    expect(fs.existsSync(sharedDraftFile)).toBe(true);
  });

  it('preserves originalName when resending a rewound plain history image through privatizeSharedAttachment', async () => {
    const cacheMediaForSession = vi.fn(async () => ({
      url: `cindy-media://blobs/${'b'.repeat(64)}.png`,
      name: `${'b'.repeat(64)}.png`,
      ext: '.png',
      mimeType: 'image/png',
      size: 128,
    }));
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, {
      cacheMediaForSession,
    });

    const draftAttachments = buildRewindDraftAttachments({
      images: [
        {
          url: 'xdt-image://source-session/1700000-hash.png',
          mimeType: 'image/png',
          originalName: 'screen.png',
        },
      ],
    });
    expect(draftAttachments[0]?.cacheUrlShared).toBe(true);
    expect(draftAttachments[0]?.originalName).toBe('screen.png');

    const [materialized] =
      (await materializeAnnotatedAttachmentsForSend(draftAttachments, 'forked-session')) ?? [];

    expect(cacheMediaForSession).toHaveBeenCalledWith({
      url: 'xdt-image://source-session/1700000-hash.png',
      sessionId: 'forked-session',
    });
    expect(materialized).toMatchObject({
      url: `cindy-media://blobs/${'b'.repeat(64)}.png`,
      name: 'screen.png',
      originalName: 'screen.png',
      size: 128,
    });
    expect(materialized?.cacheUrlShared).toBeUndefined();
  });
});
