// @vitest-environment jsdom
import { useLayoutEffect } from 'react';
import { act, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { File as BrowserFile, Blob as BrowserBlob } from 'node:buffer';
import { COMPOSER_DRAFT_NEW_SESSION_KEY, type ComposerDraftChangedEvent } from '@cindy/device-link';
import { type InstalledGhost } from '../../shared/ghost';

const toastWarning = vi.hoisted(() => vi.fn());
const stageChatAttachment = vi.hoisted(() => vi.fn());
const cleanupStaged = vi.hoisted(() => vi.fn(async () => {}));
const plugins = vi.hoisted(() => ({ ghosts: [] as InstalledGhost[], call: vi.fn() }));
vi.mock('@/cindy-brain/useInstalledGhosts', () => ({ useInstalledGhosts: () => plugins.ghosts, readInstalledGhostsSnapshot: () => plugins.ghosts }));

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: vi.fn() },
  useTranslation: () => ({
    t: (key: string, vars?: Record<string, unknown>) =>
      vars ? `${key}:${JSON.stringify(vars)}` : key,
  }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { warning: toastWarning, error: vi.fn(), success: vi.fn() },
}));

import { useAttachments } from '@/hooks/useAttachments';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { parseUserContent, stringifyUserContent } from '@/lib/imageRef';
import { buildMakerUserContentBlocks, buildUserMessageAttachmentPayload, type SdkAttachmentBlock } from '@/lib/messageAttachmentPayload';
import {
  clearDraft,
  discardDraft,
  getDraft,
  moveDraftToSession,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  waitForComposerDraftHydration,
} from '@/lib/composerDraftStore';
import { appendMcpAppComposerAttachment } from '@/lib/mcpAppComposerAttachment';
import {
  __testing as dataOwnerTesting,
  setDataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';

function fileListOf(files: Array<{ name: string; size: number }>): FileList {
  const arr = files.map((f) => new BrowserFile([new Uint8Array(f.size)], f.name)) as unknown as File[];
  return Object.assign(arr, { item: (i: number) => arr[i] }) as unknown as FileList;
}

function deferred<T>(): {
  promise: Promise<T>;
  resolve: (value: T) => void;
} {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((next) => {
      resolve = next;
    }),
    resolve,
  };
}

function enableAttachmentProvider(extensions = ['.pdf']) {
  const ghost: InstalledGhost = { enabled: true, dir: '/fixture', uiCapabilityApproved: true,
    approval: { state: 'approved', revision: 'one' }, manifest: { schemaVersion: 3, id: 'parse', name: 'Parse', kind: 'chip',
      version: '1', entry: 'main.js', tools: [{ name: 'parse', description: 'Parse' }], mcpApps: {
        ui: { resources: [], tools: { parse: { visibility: ['app'] } } }, host: { contributions: [
          { id: 'parse', title: 'Parse attachment', position: 'composer.attachment', tool: 'parse', accept: { extensions } },
        ] },
      } } };
  plugins.ghosts = [ghost];
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setComposerDraftOwner(null);
  toastWarning.mockClear();
  stageChatAttachment.mockReset();
  plugins.ghosts = []; plugins.call.mockReset();
  cleanupStaged.mockClear();
  stageChatAttachment.mockResolvedValue({ success: true, path: '/cache/setup.exe.bin' });
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getFilePath: (f: { name: string }) => `/tmp/${f.name}`,
    stageChatAttachment,
    cleanupStagedChatAttachments: cleanupStaged,
    maker: { mcpApps: plugins.call },
  };
});

afterEach(() => {
  dataOwnerTesting.reset();
  setComposerDraftOwner(null);
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('useAttachments inline rejections', () => {
  it('shows a removable placeholder before cache completion without submitting or persisting it', async () => {
    const cache = deferred<{ url: string }>();
    const cacheImageFromPath = vi.fn(() => cache.promise);
    Object.assign(window.electronAPI, { cacheImageFromPath });
    const { result, unmount } = renderHook(() => useAttachments(undefined, NEW_MAKER_DRAFT_KEY));
    let add!: Promise<void>;
    await act(async () => { add = result.current.addFiles(fileListOf([{ name: 'slow.png', size: 10 }])); });
    expect(cacheImageFromPath).toHaveBeenCalledOnce();
    expect(result.current.pendingImages).toMatchObject([{ name: 'slow.png' }]);
    expect(result.current.attachments).toHaveLength(0);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments ?? []).toHaveLength(0);
    act(() => result.current.removeFile(result.current.pendingImages![0]!.id));
    expect(result.current.pendingImages).toBeUndefined();
    await act(async () => { cache.resolve({ url: 'cindy-media://blobs/late.png' }); await add; });
    expect(result.current.attachments).toHaveLength(0);
    expect(getDraft(NEW_MAKER_DRAFT_KEY)?.attachments ?? []).toHaveLength(0);
    unmount();
  });

  it('keeps mixed batch order and skips a cancelled image even after its cache write', async () => {
    const cache = deferred<{ url: string }>();
    const cacheImageFromPath = vi.fn().mockResolvedValueOnce({ url: 'cindy-media://blobs/first.png' })
      .mockReturnValueOnce(cache.promise);
    Object.assign(window.electronAPI, { cacheImageFromPath });
    const { result, unmount } = renderHook(() => useAttachments('mixed-batch'));
    let add!: Promise<void>;
    await act(async () => {
      add = result.current.addFiles(fileListOf(['first.png', 'note.txt', 'second.png'].map(name => ({ name, size: 10 }))));
    });
    expect(cacheImageFromPath).toHaveBeenCalledTimes(2);
    expect(result.current.pendingFiles?.map(file => file.name)).toEqual(['first.png', 'note.txt', 'second.png']);
    expect(result.current.pendingImages?.map(file => file.name)).toEqual(['first.png', 'second.png']);
    act(() => result.current.removeFile(result.current.pendingImages![0]!.id));
    await act(async () => {});
    expect(result.current.attachments).toEqual([]);
    expect(result.current.pendingImages).toMatchObject([{ name: 'second.png' }]);
    await act(async () => { cache.resolve({ url: 'cindy-media://blobs/second.png' }); await add; });
    expect(result.current.pendingImages).toBeUndefined();
    expect(result.current.attachments.map(file => file.name)).toEqual(['note.txt', 'second.png']);
    unmount();
    clearDraft('mixed-batch');
  });

  it.each([
    ['document.pdf', 'slow.png'],
    ['slow.png', 'document.pdf'],
  ])('keeps the document pending after cancelling the image in %s + %s', async (first, second) => {
    const cache = deferred<{ url: string }>();
    const cacheImageFromPath = vi.fn(() => cache.promise);
    Object.assign(window.electronAPI, { cacheImageFromPath });
    const { result, unmount } = renderHook(() => useAttachments('mixed-document'));
    let add!: Promise<void>;
    await act(async () => {
      add = result.current.addFiles(fileListOf([first, second].map(name => ({ name, size: 10 }))));
    });
    expect(cacheImageFromPath).toHaveBeenCalledOnce();
    const image = result.current.pendingImages!.find(file => file.name === 'slow.png')!;
    act(() => result.current.removeFile(image.id));
    expect(result.current.attachments).toHaveLength(0);
    expect(result.current.pendingFiles).toMatchObject([{ name: 'document.pdf' }]);
    const documentId = result.current.pendingFiles![0]!.id;
    expect(result.current.pendingImages).toBeUndefined();
    await act(async () => {});
    expect(result.current.attachments.map(file => file.name)).toEqual(['document.pdf']);
    await act(async () => { await add; });
    await act(async () => { cache.resolve({ url: 'cindy-media://blobs/slow.png' }); });
    expect(result.current.pendingImages).toBeUndefined();
    expect(result.current.attachments).toMatchObject([{ id: documentId, name: 'document.pdf', category: 'pdf' }]);
    unmount();
    clearDraft('mixed-document');
  });

  it.each(['NOEXT', 'clip.webm', 'deploy.sh', 'fallback.png'])(
    'releases the batch while preparation of %s is still pending', async name => {
      const slow = Promise.withResolvers<unknown>();
      const prepare = vi.fn(() => slow.promise);
      Object.assign(window.electronAPI, {
        peekFileHeader: prepare, stageChatAttachment: prepare, cacheImageFromPath: async () => null,
        readFileForAttachment: prepare,
      });
      const { result, unmount } = renderHook(() => useAttachments(name));
      const onBeforeCommit = vi.fn();
      await act(async () => {
        void result.current.addFiles(fileListOf([name, 'doc.pdf'].map(name => ({ name, size: 10 }))), { onBeforeCommit });
      });
      expect(prepare).toHaveBeenCalledOnce();
      await act(async () => { result.current.removeFile(result.current.pendingImages!.find(file => file.name === name)!.id); });
      expect(result.current.attachments.map(file => file.name)).toEqual(['doc.pdf']);
      expect(onBeforeCommit).toHaveBeenCalledOnce();
      await act(async () => {
        if (name === 'fallback.png') slow.reject(new Error('late failure'));
        else slow.resolve({ success: true, path: '/cache/deploy.bin' });
      });
      if (name === 'deploy.sh') expect(cleanupStaged).toHaveBeenCalledWith(['/cache/deploy.bin']);
      expect(onBeforeCommit).toHaveBeenCalledOnce();
      expect(result.current.rejections).toEqual([]);
      unmount();
      clearDraft(name);
    },
  );

  it('does not restore a cancelled document when a later image finishes', async () => {
    const cache = deferred<{ url: string }>();
    Object.assign(window.electronAPI, { cacheImageFromPath: () => cache.promise });
    const { result, unmount } = renderHook(() => useAttachments('cancel-document'));
    let add!: Promise<void>;
    await act(async () => {
      add = result.current.addFiles(fileListOf([{ name: 'note.pdf', size: 10 }, { name: 'slow.png', size: 10 }]));
    });
    const pendingDocument = result.current.pendingFiles!.find(file => file.name === 'note.pdf');
    expect(pendingDocument).toBeDefined();
    act(() => result.current.removeFile(pendingDocument!.id));
    expect(result.current.pendingImages).toMatchObject([{ name: 'slow.png' }]);
    await act(async () => { cache.resolve({ url: 'cindy-media://blobs/slow.png' }); await add; });
    expect(result.current.pendingImages).toBeUndefined();
    expect(result.current.attachments).toMatchObject([{ name: 'slow.png' }]);
    unmount();
    clearDraft('cancel-document');
  });

  it('isolates pending pasted images across drafts and cancels them on discard', async () => {
    const cache = deferred<{ url: string }>();
    Object.assign(window.electronAPI, { cacheImageFromBuffer: () => cache.promise });
    const { result, rerender, unmount } = renderHook((key: string) => useAttachments(undefined, key), { initialProps: 'pending-a' });
    let add!: Promise<void>;
    await act(async () => {
      add = result.current.addClipboardImage(new BrowserBlob(['abc'], { type: 'image/png' }) as unknown as Blob);
    });
    expect(result.current.pendingImages).toHaveLength(1);
    rerender('pending-b');
    expect(result.current.pendingImages).toBeUndefined();
    rerender('pending-a');
    expect(result.current.pendingImages).toHaveLength(1);
    act(() => result.current.discardFiles());
    await act(async () => { cache.resolve({ url: 'cindy-media://blobs/late.png' }); await add; });
    expect(result.current.pendingImages).toBeUndefined();
    expect(result.current.attachments).toEqual([]);
    unmount();
    clearDraft('pending-a');
  });

  it('keeps a picked image as a media reference through new-task draft restore and send', async () => {
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const cacheImageFromPath = vi.fn(async () => ({ url }));
    const readFileForAttachment = vi.fn();
    Object.assign(window.electronAPI, { cacheImageFromPath, readFileForAttachment });
    const files = fileListOf([{ name: 'large.png', size: 5 }]);
    const sourcePath = window.electronAPI.getFilePath(files[0]!);
    const draft = renderHook(() => useAttachments(undefined, NEW_MAKER_DRAFT_KEY));
    await act(() => draft.result.current.addFiles(files));
    expect(cacheImageFromPath).toHaveBeenCalledWith({
      sessionId: NEW_MAKER_DRAFT_KEY, sourcePath, originalName: 'large.png',
    });
    expect(readFileForAttachment).not.toHaveBeenCalled();
    expect(draft.result.current.attachments).toMatchObject([{ url, path: sourcePath }]);
    expect(draft.result.current.attachments[0]).not.toHaveProperty('base64');
    draft.unmount();

    const restored = renderHook(() => useAttachments(undefined, NEW_MAKER_DRAFT_KEY));
    expect(buildMakerUserContentBlocks('', [], restored.result.current.attachments)).toEqual([
      { type: 'image', path: url, originalName: 'large.png', originalPath: sourcePath,
        mimeType: 'image/png', pathOrigin: 'desktop-host' },
    ]);
    restored.unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);
  });

  it('caches pasted bytes under the selected device draft without creating a task', async () => {
    const key = remoteNewMakerDraftKey('device-a');
    const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const cacheImageFromBuffer = vi.fn(async () => ({ url }));
    Object.assign(window.electronAPI, { cacheImageFromBuffer });
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const image = new BrowserBlob([bytes], { type: 'image/png' }) as unknown as Blob;
    const { result, unmount } = renderHook(() => useAttachments(undefined, key));
    await act(() => result.current.addClipboardImage(image));
    expect(cacheImageFromBuffer).toHaveBeenCalledWith(expect.objectContaining({
      sessionId: key, buffer: bytes, mimeType: 'image/png',
    }));
    expect(getDraft(key)?.attachments).toMatchObject([{ url, size: bytes.length }]);
    expect(result.current.attachments[0]).not.toHaveProperty('base64');
    unmount();
    clearDraft(key);
  });

  function screenshot() {
    const bytes = new Uint8Array([0, 255, 128]);
    return Object.assign(new Blob([bytes], { type: 'image/png' }), {
      arrayBuffer: vi.fn(async () => bytes.buffer),
    });
  }

  it('keeps pasted screenshots in existing chat history after a transient buffer cache failure', async () => {
    const sessionId = 'pasted-image-history';
    const url = `cindy-media://blobs/${'c'.repeat(64)}.png`;
    const cache = vi.fn().mockRejectedValueOnce(new Error('EPERM')).mockResolvedValue({ url });
    Object.assign(window.electronAPI, { cacheImageFromBuffer: cache });
    const image = screenshot();
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    await act(() => result.current.addClipboardImage(image));
    const payload = buildUserMessageAttachmentPayload(result.current.attachments);
    const content = stringifyUserContent('', payload.persistImageRefs, payload.persistFileRefs);
    expect(parseUserContent(content)).toMatchObject({ text: '', images: [{ url, mimeType: 'image/png' }] });
    expect(buildMakerUserContentBlocks('', [], payload.serializedFiles)).toMatchObject([{ type: 'image', path: url }]);
    expect(image.arrayBuffer).toHaveBeenCalledOnce();
    expect(cache).toHaveBeenCalledTimes(2);
    expect(cache.mock.calls[1]).toEqual(cache.mock.calls[0]);
    expect(toastWarning).not.toHaveBeenCalled();
    unmount();
    clearDraft(sessionId);
  });

  it('warns once and still sends the screenshot inline if the retry fails', async () => {
    const sessionId = 'pasted-image-fallback';
    const cache = vi.fn().mockRejectedValue(new Error('ENOSPC'));
    Object.assign(window.electronAPI, { cacheImageFromBuffer: cache });
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    await act(() => result.current.addClipboardImage(screenshot()));
    expect(cache).toHaveBeenCalledTimes(2);
    const payload = buildUserMessageAttachmentPayload(result.current.attachments);
    expect(buildMakerUserContentBlocks('', [], payload.serializedFiles)).toMatchObject([
      { type: 'image', base64: 'AP+A' },
    ]);
    expect(payload.persistImageRefs).toEqual([]);
    expect(toastWarning).toHaveBeenCalledExactlyOnceWith('logic.toasts.attachmentLocalCacheFailed');
    unmount();
    clearDraft(sessionId);
  });

  it('does not restore a screenshot removed during the cache retry', async () => {
    const sessionId = 'pasted-image-cancel';
    const retry = deferred<{ url: string }>();
    const cache = vi.fn().mockRejectedValueOnce(new Error('EPERM')).mockReturnValueOnce(retry.promise);
    const cleanupCachedImages = vi.fn(async () => undefined);
    Object.assign(window.electronAPI, { cacheImageFromBuffer: cache, cleanupCachedImages });
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    let add!: Promise<void>;
    await act(async () => { add = result.current.addClipboardImage(screenshot()); });
    expect(cache).toHaveBeenCalledTimes(2);
    act(() => result.current.removeFile(result.current.pendingImages![0]!.id));
    const url = `xdt-image://${sessionId}/late.png`;
    await act(async () => { retry.resolve({ url }); await add; });
    expect(result.current.attachments).toEqual([]);
    expect(cleanupCachedImages).toHaveBeenCalledWith([url]);
    expect(toastWarning).not.toHaveBeenCalled();
    unmount();
    clearDraft(sessionId);
  });

  function mockPathCacheFailure(cacheImageFromBuffer: ReturnType<typeof vi.fn>) {
    const readFileForAttachment = vi.fn(async () => ({
      success: true, data: 'AP+A', size: 3, truncated: false,
    }));
    Object.assign(window.electronAPI, {
      cacheImageFromPath: vi.fn().mockRejectedValue(new Error('EPERM')),
      readFileForAttachment,
      cacheImageFromBuffer,
    });
    return readFileForAttachment;
  }

  it('preserves image-only history on the shared local main and side chat send path after EPERM', async () => {
    const sessionId = 'local-image-history';
    const url = `cindy-media://blobs/${'b'.repeat(64)}.png`;
    const cache = vi.fn().mockResolvedValue({ url });
    const read = mockPathCacheFailure(cache);
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    await act(() => result.current.addFiles(fileListOf([{ name: 'paste.png', size: 3 }])));
    const payload = buildUserMessageAttachmentPayload(result.current.attachments);
    const content = stringifyUserContent('', payload.persistImageRefs, payload.persistFileRefs);
    const images = [{ url, mimeType: 'image/png', originalName: 'paste.png' }];
    expect(JSON.parse(content).images).toEqual(images);
    expect(parseUserContent(content)).toMatchObject({ text: '', images });
    expect(payload.serializedFiles?.[0]).not.toHaveProperty('base64');
    expect(read).toHaveBeenCalledOnce();
    expect(cache).toHaveBeenCalledExactlyOnceWith({
      sessionId, buffer: new Uint8Array([0, 255, 128]), mimeType: 'image/png', suggestedName: 'paste.png',
    });
    expect(toastWarning).not.toHaveBeenCalled();
    unmount();
    clearDraft(sessionId);
  });

  it('skips image recovery when the draft is discarded during the fallback read', async () => {
    const sessionId = 'discard-during-image-read';
    const cache = vi.fn().mockResolvedValue({ url: 'cindy-media://blobs/late.png' });
    const read = mockPathCacheFailure(cache);
    const pending = deferred<Awaited<ReturnType<typeof read>>>();
    read.mockReturnValueOnce(pending.promise);
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    let add!: Promise<void>;
    await act(async () => { add = result.current.addFiles(fileListOf([{ name: 'paste.png', size: 3 }])); });
    expect(read).toHaveBeenCalledOnce();
    act(() => discardDraft(sessionId));
    await act(async () => {
      pending.resolve({ success: true, data: 'AP+A', size: 3, truncated: false });
      await add;
    });
    expect(cache).not.toHaveBeenCalled();
    expect(result.current.attachments).toHaveLength(0);
    expect(getDraft(sessionId)?.attachments ?? []).toHaveLength(0);
    expect(toastWarning).not.toHaveBeenCalled();
    unmount();
  });

  it('keeps the send fallback and warning if buffering also fails', async () => {
    const cache = vi.fn().mockRejectedValue(new Error('unavailable'));
    mockPathCacheFailure(cache);
    const { result, unmount } = renderHook(() => useAttachments('double-failure'));
    await act(() => result.current.addFiles(fileListOf([{ name: 'paste.png', size: 3 }])));
    expect(cache).toHaveBeenCalledOnce();
    const payload = buildUserMessageAttachmentPayload(result.current.attachments);
    expect(payload.serializedFiles).toMatchObject([{ base64: 'AP+A' }]);
    expect(buildMakerUserContentBlocks('', [], payload.serializedFiles)).toMatchObject([
      { type: 'image', path: '/tmp/paste.png' },
    ]);
    expect(payload.persistImageRefs).toEqual([]);
    expect(toastWarning).toHaveBeenCalledWith('logic.toasts.attachmentLocalCacheFailed');
    unmount();
    clearDraft('double-failure');
  });

  it('logs safe controlled diagnostics and distinguishes decode vs cache failure stages', async () => {
    const cases: Array<{
      name: string;
      data: string;
      error?: unknown;
      expectedStage: 'decode' | 'cache';
      expectedCode: string;
      forbidden: string[];
    }> = [
      {
        name: 'enospc',
        data: 'AP+A',
        error: new Error("Error invoking remote method 'image-cache:from-buffer': Error: ENOSPC: no space left on device, open '/Users/secret/private.png'"),
        expectedStage: 'cache',
        expectedCode: 'ENOSPC',
        forbidden: ['/Users/secret', 'private.png', 'AP+A'],
      },
      {
        name: 'ipc-permission-denied',
        data: 'AP+A',
        error: new Error("Error invoking remote method 'image-cache:from-buffer': Error: [PERMISSION_DENIED] /Users/secret/denied.png"),
        expectedStage: 'cache',
        expectedCode: 'PERMISSION_DENIED',
        forbidden: ['/Users/secret', 'denied.png', 'AP+A'],
      },
      {
        name: 'sqlite-full',
        data: 'AP+A',
        error: new Error("Error invoking remote method 'image-cache:from-buffer': SqliteError: SQLITE_FULL: database or disk is full"),
        expectedStage: 'cache',
        expectedCode: 'SQLITE_FULL',
        forbidden: ['AP+A'],
      },
      {
        name: 'cause-eacces',
        data: 'AP+A',
        error: new Error('buffer write failed for /Users/secret/img.png', { cause: Object.assign(new Error('denied'), { code: 'EACCES' }) }),
        expectedStage: 'cache',
        expectedCode: 'EACCES',
        forbidden: ['/Users/secret', 'img.png'],
      },
      {
        name: 'unknown-sensitive',
        data: 'AP+A',
        error: new Error('secret base64 AP+A /Users/secret/img.png'),
        expectedStage: 'cache',
        expectedCode: 'UNKNOWN',
        forbidden: ['secret', 'AP+A', '/Users/secret'],
      },
      {
        name: 'decode-invalid-base64',
        data: '%%%bad-secret%%%',
        expectedStage: 'decode',
        expectedCode: 'INVALID_CHARACTER',
        forbidden: ['bad-secret', '%%%'],
      },
    ];

    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      for (const testCase of cases) {
        const logToMain = vi.fn();
        const cache = vi.fn().mockRejectedValue(testCase.error);
        const readFileForAttachment = vi.fn(async () => ({
          success: true, data: testCase.data, size: 3, truncated: false,
        }));
        Object.assign(window.electronAPI, {
          logToMain,
          cacheImageFromPath: vi.fn().mockRejectedValue(new Error('EPERM')),
          readFileForAttachment,
          cacheImageFromBuffer: cache,
        });
        const sessionId = `diag-${testCase.name}`;
        const { result, unmount } = renderHook(() => useAttachments(sessionId));
        await act(() => result.current.addFiles(fileListOf([{ name: 'paste.png', size: 3 }])));
        if (testCase.expectedStage === 'decode') {
          expect(cache).not.toHaveBeenCalled();
        } else {
          expect(cache).toHaveBeenCalledOnce();
        }
        const fallbackLogs = logToMain.mock.calls.filter(
          (call) => call[0] === 'warn' && call[1] === 'UseAttachments' && String(call[2]).includes('cacheImageFromBuffer'),
        );
        expect(fallbackLogs, testCase.name).toHaveLength(1);
        const message = String(fallbackLogs[0]![2]);
        expect(message, testCase.name).toContain(`"stage":"${testCase.expectedStage}"`);
        expect(message, testCase.name).toContain(`"code":"${testCase.expectedCode}"`);
        for (const token of testCase.forbidden) {
          expect(message, `${testCase.name} leaked ${token}`).not.toContain(token);
        }
        expect(result.current.attachments).toMatchObject([{ base64: testCase.data, name: 'paste.png' }]);
        unmount();
        clearDraft(sessionId);
      }
    } finally {
      warnSpy.mockRestore();
    }
  });

  it('releases the batch and cleans up a cancelled image during buffer recovery', async () => {
    const pending = deferred<{ url: string }>();
    const cache = vi.fn(() => pending.promise);
    mockPathCacheFailure(cache);
    const cleanupCachedImages = vi.fn(async () => undefined);
    Object.assign(window.electronAPI, { cleanupCachedImages });
    const { result, unmount } = renderHook(() => useAttachments('cancel-buffer'));
    let add!: Promise<void>;
    await act(async () => {
      add = result.current.addFiles(fileListOf([{ name: 'paste.png', size: 3 }, { name: 'doc.pdf', size: 10 }]));
    });
    expect(cache).toHaveBeenCalledOnce();
    await act(async () => { result.current.removeFile(result.current.pendingImages![0]!.id); });
    expect(result.current.attachments.map(file => file.name)).toEqual(['doc.pdf']);
    const url = 'xdt-image://cancel-buffer/late.png';
    await act(async () => { pending.resolve({ url }); await add; });
    expect(result.current.attachments.map(file => file.name)).toEqual(['doc.pdf']);
    expect(cleanupCachedImages).toHaveBeenCalledWith([url]);
    unmount();
    clearDraft('cancel-buffer');
  });

  it('falls back to inline image data when the new-task file cache fails', async () => {
    const cacheImageFromPath = vi.fn().mockRejectedValue(new Error('cache unavailable'));
    const readFileForAttachment = vi.fn(async () => ({ success: true, data: 'YWJj', size: 3 }));
    const cacheImageFromBuffer = vi.fn().mockRejectedValue(new Error('cache unavailable'));
    Object.assign(window.electronAPI, { cacheImageFromPath, readFileForAttachment, cacheImageFromBuffer });
    const { result, unmount } = renderHook(() => useAttachments(undefined, NEW_MAKER_DRAFT_KEY));
    await act(() => result.current.addFiles(fileListOf([{ name: 'fallback.png', size: 3 }])));
    expect(cacheImageFromPath).toHaveBeenCalledOnce();
    expect(readFileForAttachment).toHaveBeenCalledOnce();
    expect(cacheImageFromBuffer).toHaveBeenCalledWith(expect.objectContaining({ sessionId: NEW_MAKER_DRAFT_KEY }));
    expect(result.current.attachments).toMatchObject([{ base64: 'YWJj', name: 'fallback.png' }]);
    expect(result.current.rejections).toEqual([]);
    unmount();
    clearDraft(NEW_MAKER_DRAFT_KEY);
  });

  it('shows a MCP App attachment in the mounted composer without replacing text', () => {
    const sessionId = 'mcp-app-mounted-composer';
    const text = { type: 'doc' as const, content: [{ type: 'paragraph' as const, content: [{ type: 'text' as const, text: 'keep this draft' }] }] };
    saveDraft(sessionId, { text, attachments: [], quotes: [], browserComments: [] });
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    const added = {
      id: 'mcp-app-attachment', name: 'sample.txt', path: '/cache/sample.txt', ext: '.txt',
      size: 12, category: 'text' as const, mimeType: 'text/plain',
    };

    act(() => appendMcpAppComposerAttachment(sessionId, added));

    expect(result.current.attachments).toEqual([added]);
    expect(getDraft(sessionId)?.text).toEqual(text);
    unmount();
    clearDraft(sessionId);
  });

  it('keeps the original attachment during processing and applies the result to its own draft', async () => {
    enableAttachmentProvider();
    const pending = deferred<unknown>(); plugins.call.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useAttachments(undefined, 'plugin-attachment'));
    await act(async () => { await result.current.addFiles(fileListOf([{ name: 'input.pdf', size: 5 }])); });
    expect(result.current.attachments.map(file => file.name)).toEqual(['input.pdf']);
    expect(plugins.call).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action',
      input: { attachment: { name: 'input.pdf', bytes: new Uint8Array(5), size: 5, mimeType: 'application/pdf' } } }));
    await act(async () => pending.resolve({ handled: true, text: 'Extracted text' }));
    expect(JSON.stringify(getDraft('plugin-attachment')?.text)).toContain('Extracted text');
    expect(result.current.attachments).toEqual([]);
    act(() => discardDraft('plugin-attachment'));
  });
  it.each(['without pre-upload', 'with pre-upload'] as const)('applies an in-flight plugin result after switching devices %s', async preUpload => {
    enableAttachmentProvider();
    const pending = deferred<unknown>(); plugins.call.mockReturnValue(pending.promise);
    const { result, rerender, unmount } = renderHook(
      ({ key }: { key: string }) => useAttachments(undefined, key),
      { initialProps: { key: 'plugin-device-A' } },
    );
    await act(async () => { await result.current.addFiles(fileListOf([{ name: 'input.pdf', size: 5 }])); });
    expect(getDraft('plugin-device-A')?.attachments.map(file => file.name)).toEqual(['input.pdf']);
    act(() => {
      if (preUpload === 'with pre-upload') {
        const draft = getDraft('plugin-device-A')!;
        saveDraft('plugin-device-A', { ...draft, attachments: draft.attachments.map(file => ({
          ...file,
          remoteTargetDeviceId: 'previous-device',
          remoteStagedPath: '/remote/input.pdf',
          remoteMaterializedSourcePath: file.path,
        })) }, { silent: true });
      }
      moveDraftToSession('plugin-device-A', 'plugin-device-B', {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Typed before switching' }] }],
      });
      rerender({ key: 'plugin-device-B' });
    });
    const moved = result.current.attachments[0];
    expect(moved?.name).toBe('input.pdf');
    expect(moved).not.toHaveProperty('remoteTargetDeviceId');
    expect(moved).not.toHaveProperty('remoteStagedPath');
    await act(async () => pending.resolve({ handled: true, text: 'Extracted text', files: [
      { name: 'result.txt', path: '/cache/result.txt.bin', size: 1, mimeType: 'text/plain' },
    ] }));
    expect(plugins.call).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action' }));
    expect(JSON.stringify(getDraft('plugin-device-B')?.text)).toContain('Typed before switching');
    expect(JSON.stringify(getDraft('plugin-device-B')?.text)).toContain('Extracted text');
    expect(getDraft('plugin-device-B')?.attachments.map(file => file.name)).toEqual(['result.txt']);
    unmount();
    clearDraft('plugin-device-A');
    clearDraft('plugin-device-B');
  });
  it('cancels an in-flight plugin request when the file leaves the moved draft', async () => {
    enableAttachmentProvider();
    const pending = deferred<unknown>();
    plugins.call.mockImplementation((_session, input) => input.op === 'plugin-action' ? pending.promise : Promise.resolve({}));
    const { result, rerender, unmount } = renderHook(
      ({ key }: { key: string }) => useAttachments(undefined, key),
      { initialProps: { key: 'plugin-move-remove-A' } },
    );
    await act(async () => { await result.current.addFiles(fileListOf([{ name: 'input.pdf', size: 5 }])); });
    act(() => {
      moveDraftToSession('plugin-move-remove-A', 'plugin-move-remove-B', null);
      rerender({ key: 'plugin-move-remove-B' });
    });
    expect(plugins.call).not.toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action-cancel' }));
    act(() => result.current.removeFile(result.current.attachments[0].id));
    await act(async () => pending.resolve({ handled: true, text: 'Late text' }));
    expect(plugins.call).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action-cancel' }));
    expect(JSON.stringify(getDraft('plugin-move-remove-B')?.text ?? '')).not.toContain('Late text');
    expect(getDraft('plugin-move-remove-B')?.attachments ?? []).toEqual([]);
    unmount();
    clearDraft('plugin-move-remove-A');
    clearDraft('plugin-move-remove-B');
  });
  it.each(['same', 'replaced'] as const)('checks the actual image when a clipboard plugin receives a %s Host echo', async variant => {
    enableAttachmentProvider(['.png']);
    const pending = deferred<unknown>();
    plugins.call.mockImplementation((_session, input) => input.op === 'plugin-action' ? pending.promise : Promise.resolve({}));
    const url = `cindy-media://blobs/${'a'.repeat(64)}.png`;
    const mediaUrl = variant === 'same' ? url : url.replace('aaaa', 'bbbb');
    const sessionKey = COMPOSER_DRAFT_NEW_SESSION_KEY;
    let push!: (event: ComposerDraftChangedEvent) => void;
    const mutate = vi.fn(async () => ({ applied: true, revision: 2, draft: null }));
    Object.assign(window.electronAPI, {
      cacheImageFromBuffer: async () => ({ url }),
      composerDraft: {
        list: async () => ({ drafts: [], revision: 1, clearedBySessionKey: {} }),
        get: vi.fn(), mutate,
        onChanged: (cb: typeof push) => { push = cb; return () => {}; },
      },
    });
    setComposerDraftOwner('clipboard-echo-owner');
    await waitForComposerDraftHydration();
    const { result, unmount } = renderHook(() => useAttachments(undefined, NEW_MAKER_DRAFT_KEY));
    try {
      const image = new BrowserBlob(['abc'], { type: 'image/png' }) as unknown as Blob;
      await act(async () => result.current.addClipboardImage(image));
      expect(plugins.call).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action' }));
      const file = result.current.attachments[0]!;
      expect(file.path).toMatch(/^clipboard:/);
      expect(mutate).toHaveBeenCalledWith(expect.objectContaining({ op: 'addAttachment',
        attachment: expect.objectContaining({ id: file.id, mediaUrl: url }) }));
      const { id, name, originalName, mimeType, size, ext } = file;
      const echo = (revision: number, source: string) => act(() => push({ sessionKey, op: 'addAttachment', revision, updatedAt: 1000,
        draft: { sessionKey, revision, text: '', updatedAt: 1000, attachments: [
          { id, name, originalName, mimeType, size, ext, category: 'image', mediaUrl: source, addedAt: 1000 },
        ] } }));
      echo(3, url);
      expect(result.current.attachments[0]?.path).toBe(file.path);
      if (variant === 'replaced') {
        echo(4, mediaUrl);
        expect(result.current.attachments[0]?.path).toBe(mediaUrl);
      }
      await act(async () => pending.resolve({ handled: true, text: 'Parsed clipboard', files: [] }));
      const draft = getDraft(NEW_MAKER_DRAFT_KEY);
      if (variant === 'same') {
        expect(plugins.call).not.toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action-cancel' }));
        expect(JSON.stringify(draft?.text)).toContain('Parsed clipboard');
        expect(result.current.attachments).toHaveLength(0);
      } else {
        expect(plugins.call).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action-cancel' }));
        expect(JSON.stringify(draft?.text ?? '')).not.toContain('Parsed clipboard');
        expect(result.current.attachments[0]?.url).toBe(mediaUrl);
      }
    } finally {
      unmount();
      clearDraft(NEW_MAKER_DRAFT_KEY);
      resetComposerDraftSyncForTest();
    }
  });

  it.each(['complete', 'fail'])('protects the inactive inline input until the plugin settles: %s', async outcome => {
    enableAttachmentProvider(['.png']);
    const pending = deferred<unknown>();
    plugins.call.mockReturnValue(pending.promise);
    const cache = vi.fn(async () => ({ url: 'cindy-media://blobs/budget.png' }));
    const initialCache = vi.fn().mockRejectedValue(new Error('cache unavailable'));
    Object.assign(window.electronAPI, { cacheImageFromBuffer: initialCache });
    const source = 'plugin-budget-source';
    const { result, rerender, unmount } = renderHook(({ key }) => useAttachments(undefined, key), { initialProps: { key: source } });
    const blob = Object.assign(new Blob(['abc'], { type: 'image/png' }), { arrayBuffer: async () => new ArrayBuffer(3) });
    try {
      await act(async () => result.current.addClipboardImage(blob));
      expect(initialCache).toHaveBeenCalledOnce();
      Object.assign(window.electronAPI, { cacheImageFromBuffer: cache });
      expect(plugins.call).toHaveBeenCalledOnce();
      const input = getDraft(source)!.attachments[0]!;
      expect(input.base64).toBe('YWJj');
      act(() => rerender({ key: 'plugin-budget-away' }));
      saveDraft('plugin-budget-pressure', { text: null, attachments: [{ ...input, id: 'pressure', base64: 'YWFh'.repeat(2 * 1024 * 1024) }] });
      await new Promise<void>(resolve => setTimeout(resolve, 0));
      if (outcome === 'fail') {
        expect(cache).not.toHaveBeenCalled();
        await act(async () => pending.resolve(Promise.reject(new Error('plugin failed'))));
        await vi.waitFor(() => expect(cache).toHaveBeenCalledOnce());
        expect(getDraft(source)?.attachments[0]?.url).toBe('cindy-media://blobs/budget.png');
        return;
      }
      await act(async () => pending.resolve({ handled: true, text: 'Parsed once', files: [
        { name: 'result.txt', path: '/cache/result.txt.bin', size: 1, mimeType: 'text/plain' },
      ] }));
      expect(getDraft(source)?.attachments.map(file => file.name)).toEqual(['result.txt']);
      expect(cleanupStaged).not.toHaveBeenCalledWith(['/cache/result.txt.bin']);
      expect(JSON.stringify(getDraft(source)?.text).match(/Parsed once/g)).toHaveLength(1);
      expect(result.current.attachments).toEqual([]);
    } finally {
      unmount();
      clearDraft(source);
      clearDraft('plugin-budget-pressure');
    }
  });
  it('reads selected File bytes only for a matching provider and reuses clipboard bytes', async () => {
    const files = fileListOf([{ name: 'input.pdf', size: 5 }]);
    const read = vi.spyOn(files[0]!, 'arrayBuffer');
    const { result } = renderHook(() => useAttachments('byte-input'));
    await act(async () => { await result.current.addFiles(files); });
    expect(read).not.toHaveBeenCalled();
    expect(plugins.call).not.toHaveBeenCalled();
    enableAttachmentProvider(['.png']);
    await act(async () => { await result.current.addFiles(files); });
    expect(read).not.toHaveBeenCalled();
    enableAttachmentProvider(['.pdf', '.png']);
    plugins.call.mockResolvedValue({ handled: false });
    await act(async () => { await result.current.addFiles(files); });
    expect(read).toHaveBeenCalledOnce();
    const cached = vi.fn(async () => ({ url: 'cindy-media://blobs/clipboard.png' }));
    Object.assign(window.electronAPI, { cacheImageFromBuffer: cached });
    const blob = new BrowserBlob([new Uint8Array([1, 2, 3, 4])], { type: 'image/png' });
    const readClipboard = vi.spyOn(blob, 'arrayBuffer');
    await act(async () => { await result.current.addClipboardImage(blob as unknown as Blob); });
    expect(readClipboard).toHaveBeenCalledOnce();
    expect(cached).toHaveBeenCalledOnce();
    const input = plugins.call.mock.calls.at(-1)![1].input.attachment;
    expect(input.bytes).toEqual(new Uint8Array([1, 2, 3, 4]));
    expect(input).not.toHaveProperty('uri');
    expect(input).not.toHaveProperty('path');
    act(() => discardDraft('byte-input'));
  });
  it.each(['remove', 'owner'] as const)('does not dispatch after %s changes while File bytes are loading', async kind => {
    setDataOwnerGeneration('owner-a');
    enableAttachmentProvider();
    const pending = deferred<ArrayBuffer>();
    const files = fileListOf([{ name: 'input.pdf', size: 5 }]);
    vi.spyOn(files[0]!, 'arrayBuffer').mockReturnValue(pending.promise);
    const { result } = renderHook(() => useAttachments(undefined, 'late-file-bytes'));
    await act(async () => { await result.current.addFiles(files); });
    if (kind === 'remove') act(() => result.current.removeFile(result.current.attachments[0]!.id));
    else act(() => setDataOwnerGeneration('owner-b'));
    await act(async () => pending.resolve(new Uint8Array(5).buffer));
    expect(plugins.call).not.toHaveBeenCalled();
    act(() => discardDraft('late-file-bytes'));
  });
  it('applies the attachment result after an unrelated plugin refresh rebuilds the roster', async () => {
    enableAttachmentProvider();
    const key = 'plugin-unrelated-refresh';
    const pending = deferred<unknown>();
    plugins.call.mockReturnValue(pending.promise);
    const { result } = renderHook(() => useAttachments(undefined, key));
    await act(async () => { await result.current.addFiles(fileListOf([{ name: 'input.pdf', size: 5 }])); });
    expect(plugins.call).toHaveBeenCalledTimes(1);
    plugins.ghosts = [...structuredClone(plugins.ghosts), {
      enabled: true, dir: '/ordinary', approval: { state: 'approved', revision: 'ordinary' },
      manifest: { schemaVersion: 3, id: 'ordinary', name: 'Ordinary', kind: 'chip', version: '1', entry: 'main.js' },
    }];
    await act(async () => pending.resolve({ handled: true, text: 'Extracted after refresh', files: [
      { name: 'output.txt', path: '/cache/output.txt.bin', size: 1, mimeType: 'text/plain' },
    ] }));
    expect(JSON.stringify(getDraft(key)?.text)).toContain('Extracted after refresh');
    expect(result.current.attachments.map(file => file.name)).toEqual(['output.txt']);
    expect(getDraft(key)?.attachments).toEqual(result.current.attachments);
    expect(cleanupStaged).not.toHaveBeenCalledWith(['/cache/output.txt.bin']);
    act(() => discardDraft(key));
  });
  it.each(['remove', 'replace', 'revoke', 'disable', 'update'] as const)('discards late output and releases staged files after %s', async kind => {
    enableAttachmentProvider();
    const pending = deferred<unknown>();
    plugins.call.mockImplementation((_session, input) => input.op === 'plugin-action' ? pending.promise : Promise.resolve({}));
    const key = `plugin-late-${kind}`;
    const { result } = renderHook(() => useAttachments(undefined, key));
    await act(async () => { await result.current.addFiles(fileListOf([{ name: 'input.pdf', size: 5 }])); });
    if (kind === 'remove') act(() => result.current.removeFile(result.current.attachments[0].id));
    else if (kind === 'replace') act(() => result.current.updateFile(result.current.attachments[0]!.id, { path: '/replaced/input.pdf' }));
    else {
      plugins.ghosts = structuredClone(plugins.ghosts);
      if (kind === 'revoke') plugins.ghosts[0].approval = { state: 'invalid' };
      else if (kind === 'disable') plugins.ghosts[0].enabled = false;
      else plugins.ghosts[0].approval = { state: 'approved', revision: 'two' };
    }
    await act(async () => pending.resolve({ handled: true, text: 'Late text', files: [
      { name: 'output.txt', path: '/cache/output.txt.bin', size: 1, mimeType: 'text/plain' },
    ] }));
    expect(JSON.stringify(getDraft(key)?.text)).not.toContain('Late text');
    expect(result.current.attachments.map(file => file.name)).toEqual(kind === 'remove' ? [] : ['input.pdf']);
    expect(cleanupStaged).toHaveBeenCalledWith(['/cache/output.txt.bin']);
    act(() => discardDraft(key));
  });
  it.each(['in place', 'after a device switch'] as const)('preserves saved image annotations %s when the attachment provider finishes late', async placement => {
    enableAttachmentProvider(['.png']);
    const sourceKey = 'plugin-late-annotation-source';
    const key = placement === 'in place' ? sourceKey : 'plugin-late-annotation-target';
    const pending = deferred<unknown>();
    plugins.call.mockImplementation((_session, input) => input.op === 'plugin-action' ? pending.promise : Promise.resolve({}));
    const cleanupImages = vi.fn(async () => {});
    Object.assign(window.electronAPI, {
      cacheImageFromPath: vi.fn(async () => ({ url: 'cindy-media://blobs/photo.png' })),
      cleanupCachedImages: cleanupImages,
    });
    const { result, rerender } = renderHook(
      ({ draftKey }: { draftKey: string }) => useAttachments(sourceKey, draftKey),
      { initialProps: { draftKey: sourceKey } },
    );
    await act(async () => { await result.current.addFiles(fileListOf([{ name: 'photo.png', size: 5 }])); });
    expect(plugins.call).toHaveBeenCalledWith(sourceKey, expect.objectContaining({ op: 'plugin-action' }));
    if (key !== sourceKey) act(() => {
      moveDraftToSession(sourceKey, key, null);
      rerender({ draftKey: key });
    });
    const id = result.current.attachments[0].id;
    act(() => result.current.updateFile(id, { annotationStrokes: [{ points: [{ x: 0.1, y: 0.2 }, { x: 0.3, y: 0.4 }] }] }));
    const annotated = result.current.attachments[0];
    await act(async () => pending.resolve({ handled: true, text: 'Outdated extraction', files: [
      { name: 'output.txt', path: '/cache/output.txt.bin', size: 1, mimeType: 'text/plain' },
    ] }));
    expect(result.current.attachments).toEqual([annotated]);
    expect(getDraft(key)?.attachments).toEqual([annotated]);
    expect(JSON.stringify(getDraft(key)?.text)).not.toContain('Outdated extraction');
    expect(cleanupStaged).toHaveBeenCalledWith(['/cache/output.txt.bin']);
    expect(cleanupImages).not.toHaveBeenCalled();
    act(() => discardDraft(key));
  });
  it('does not restore sent files from a pending draft mirror', async () => {
    const key = 'draft-mirror-send';
    clearDraft(key);
    Object.assign(window.electronAPI, {
      cacheImageFromPath: vi.fn(async () => ({ url: 'cindy-media://blobs/photo.png' })),
    });
    let sent = false;
    const { result, unmount } = renderHook(() => {
      const attachments = useAttachments(key, key);
      useLayoutEffect(() => {
        if (!sent && attachments.attachments.length > 0) {
          sent = true;
          attachments.clearFiles();
        }
      }, [attachments.attachments, attachments.clearFiles]);
      return attachments;
    });
    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'photo.png', size: 7 }]));
    });
    expect(sent).toBe(true);
    expect(result.current.attachments).toHaveLength(0);
    expect(getDraft(key)?.attachments ?? []).toHaveLength(0);
    unmount();
    expect(getDraft(key)?.attachments ?? []).toHaveLength(0);
    clearDraft(key);
  });

  it('routes an empty (0-byte) file to rejections, not a toast', async () => {
    const { result } = renderHook(() => useAttachments());

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'empty.png', size: 0 }]));
    });

    expect(result.current.rejections).toHaveLength(1);
    expect(result.current.rejections[0].message).toContain('empty.png');
    expect(result.current.attachments).toHaveLength(0);
    expect(toastWarning).not.toHaveBeenCalled();
  });

  it('dismissRejection removes a single row; clearRejections empties all', async () => {
    const { result } = renderHook(() => useAttachments());

    await act(async () => {
      await result.current.addFiles(
        fileListOf([
          { name: 'a.png', size: 0 },
          { name: 'b.png', size: 0 },
        ]),
      );
    });
    expect(result.current.rejections).toHaveLength(2);

    const firstId = result.current.rejections[0].id;
    act(() => result.current.dismissRejection(firstId));
    expect(result.current.rejections).toHaveLength(1);

    act(() => result.current.clearRejections());
    expect(result.current.rejections).toHaveLength(0);
  });

  it('clears rejections on in-place session switch (same hook instance)', async () => {
    const { result, rerender } = renderHook(({ sid }: { sid: string }) => useAttachments(sid), {
      initialProps: { sid: 'session-A' },
    });

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'a.png', size: 0 }]));
    });
    expect(result.current.rejections).toHaveLength(1);

    act(() => rerender({ sid: 'session-B' }));
    expect(result.current.rejections).toHaveLength(0);
  });

  it('stages a dangerous attachment under an inert path before adding it', async () => {
    const { result } = renderHook(() => useAttachments());

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'setup.exe', size: 64 }]));
    });

    expect(stageChatAttachment).toHaveBeenCalledWith({
      sourcePath: '/tmp/setup.exe',
      suggestedName: 'setup.exe',
    });
    expect(result.current.rejections).toHaveLength(0);
    expect(result.current.attachments).toHaveLength(1);
    expect(result.current.attachments[0]).toMatchObject({
      name: 'setup.exe',
      path: '/cache/setup.exe.bin',
      ext: '.exe',
      category: 'file',
    });
  });

  it('fails closed when dangerous attachment staging fails', async () => {
    stageChatAttachment.mockResolvedValue({ success: false, code: 'copy_failed' });
    const { result } = renderHook(() => useAttachments());

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'setup.exe', size: 64 }]));
    });

    expect(result.current.attachments).toHaveLength(0);
    expect(result.current.rejections).toHaveLength(1);
    expect(result.current.rejections[0].message).toContain('setup.exe');
    expect(result.current.rejections[0].message).toContain('copy_failed');
  });

  it('restores sent attachments without dropping files added while send was in flight', async () => {
    const { result } = renderHook(() => useAttachments());

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'sent.pdf', size: 128 }]));
    });
    const sentAttachments = [...result.current.attachments];
    expect(sentAttachments).toHaveLength(1);

    act(() => result.current.clearFiles());
    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'new-during-rtt.pdf', size: 256 }]));
      result.current.restoreFiles(sentAttachments);
    });

    expect(result.current.attachments.map((attachment) => attachment.name)).toEqual([
      'sent.pdf',
      'new-during-rtt.pdf',
    ]);
  });

  it('does not mirror an old owner attachment draft into a new owner with the same key', async () => {
    const key = 'shared-owner-switch-draft';
    setDataOwnerGeneration('owner-a');
    setComposerDraftOwner('owner-a');
    const { result, rerender, unmount } = renderHook(() => useAttachments(undefined, key));

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'owner-a.pdf', size: 128 }]));
    });
    expect(result.current.attachments.map((attachment) => attachment.name)).toEqual([
      'owner-a.pdf',
    ]);

    act(() => {
      setDataOwnerGeneration('owner-b');
      setComposerDraftOwner('owner-b');
      rerender();
    });

    expect(result.current.attachments).toEqual([]);
    expect(getDraft(key)?.attachments ?? []).toEqual([]);
    unmount();

    setDataOwnerGeneration('owner-a');
    setComposerDraftOwner('owner-a');
    expect(getDraft(key)?.attachments.map((attachment) => attachment.name)).toEqual([
      'owner-a.pdf',
    ]);
    clearDraft(key);
    setDataOwnerGeneration('owner-b');
    setComposerDraftOwner('owner-b');
    clearDraft(key);
  });

  it('writes a delayed file peek back to its captured session instead of the newly opened one', async () => {
    const peek = deferred<{ success: true; actualBytes: number; data: string }>();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      getFilePath: (file: { name: string }) => `/tmp/${file.name}`,
      peekFileHeader: vi.fn(() => peek.promise),
      cleanupCachedImages: vi.fn(async () => undefined),
    };
    const { result, rerender, unmount } = renderHook(
      ({ sid }: { sid: string }) => useAttachments(sid),
      { initialProps: { sid: 'attachment-session-A' } },
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.addFiles(fileListOf([{ name: 'README', size: 5 }]));
    });
    act(() => rerender({ sid: 'attachment-session-B' }));
    await act(async () => {
      peek.resolve({ success: true, actualBytes: 5, data: 'aGVsbG8=' });
      await pending;
    });

    expect(result.current.attachments).toEqual([]);
    expect(getDraft('attachment-session-A')?.attachments).toEqual([
      expect.objectContaining({ name: 'README' }),
    ]);
    expect(getDraft('attachment-session-B')?.attachments ?? []).toEqual([]);

    unmount();
    clearDraft('attachment-session-A');
    clearDraft('attachment-session-B');
  });

  it('lets a file that finishes after a new-task device switch follow the moved draft', async () => {
    const peek = deferred<{ success: true; actualBytes: number; data: string }>();
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      getFilePath: (file: { name: string }) => `/tmp/${file.name}`,
      peekFileHeader: vi.fn(() => peek.promise),
      cleanupCachedImages: vi.fn(async () => undefined),
    };
    const { result, rerender, unmount } = renderHook(
      ({ key }: { key: string }) => useAttachments(undefined, key),
      { initialProps: { key: 'device-draft-A' } },
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.addFiles(fileListOf([{ name: 'README', size: 5 }]));
    });
    act(() => {
      moveDraftToSession('device-draft-A', 'device-draft-B', {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Typed before switching' }] }],
      });
      rerender({ key: 'device-draft-B' });
    });
    await act(async () => {
      peek.resolve({ success: true, actualBytes: 5, data: 'aGVsbG8=' });
      await pending;
    });

    expect(result.current.attachments).toEqual([expect.objectContaining({ name: 'README' })]);
    expect(getDraft('device-draft-B')?.attachments).toEqual([expect.objectContaining({ name: 'README' })]);
    expect(getDraft('device-draft-A')?.attachments ?? []).toEqual([]);

    unmount();
    clearDraft('device-draft-A');
    clearDraft('device-draft-B');
  });

  it('keeps a reopened source draft independent while an older attachment follows the move', async () => {
    const sourceKey = 'attachment-reopened-local';
    const targetKey = 'attachment-previous-remote';
    const peek = deferred<{ success: true; actualBytes: number; data: string }>();
    Object.assign(window.electronAPI, { peekFileHeader: vi.fn(() => peek.promise) });
    const initial = renderHook(() => useAttachments(undefined, sourceKey));
    let pendingFile!: Promise<void>;
    act(() => { pendingFile = initial.result.current.addFiles(fileListOf([{ name: 'README', size: 5 }])); });
    initial.unmount();
    act(() => { moveDraftToSession(sourceKey, targetKey, null); });

    const reopened = renderHook(() => useAttachments(undefined, sourceKey));
    await act(async () => { await reopened.result.current.addFiles(fileListOf([{ name: 'fresh.pdf', size: 5 }])); });
    expect(reopened.result.current.attachments.map(file => file.name)).toEqual(['fresh.pdf']);
    expect(getDraft(sourceKey)?.attachments.map(file => file.name)).toEqual(['fresh.pdf']);
    expect(getDraft(targetKey)?.attachments ?? []).toEqual([]);
    await act(async () => {
      peek.resolve({ success: true, actualBytes: 5, data: 'aGVsbG8=' });
      await pendingFile;
    });
    expect(getDraft(targetKey)?.attachments.map(file => file.name)).toEqual(['README']);
    expect(reopened.result.current.attachments.map(file => file.name)).toEqual(['fresh.pdf']);
    reopened.unmount();
    clearDraft(sourceKey);
    clearDraft(targetKey);
  });

  it.each(['sent', 'discarded'] as const)('does not revive a moved draft after it was %s', async reason => {
    const sourceKey = 'attachment-ended-source-' + reason;
    const targetKey = 'attachment-ended-target-' + reason;
    const peek = deferred<{ success: true; actualBytes: number; data: string }>();
    Object.assign(window.electronAPI, { peekFileHeader: vi.fn(() => peek.promise) });
    const { result, rerender, unmount } = renderHook(
      ({ key }: { key: string }) => useAttachments(undefined, key),
      { initialProps: { key: sourceKey } },
    );
    let pendingFile!: Promise<void>;
    act(() => { pendingFile = result.current.addFiles(fileListOf([{ name: 'README', size: 5 }])); });
    act(() => {
      moveDraftToSession(sourceKey, targetKey, null);
      rerender({ key: targetKey });
    });
    act(() => {
      if (reason === 'sent') clearDraft(targetKey, { reason });
      else discardDraft(targetKey);
    });
    await act(async () => {
      peek.resolve({ success: true, actualBytes: 5, data: 'aGVsbG8=' });
      await pendingFile;
    });
    expect(result.current.attachments).toEqual([]);
    expect(getDraft(targetKey)).toBeUndefined();
    expect(getDraft(sourceKey)?.attachments ?? []).toEqual([]);
    unmount();
    clearDraft(sourceKey);
    clearDraft(targetKey);
  });

  it('starts the plugin for a file that finishes reading after a device switch', async () => {
    enableAttachmentProvider(['.fixture']);
    const peek = deferred<{ success: true; actualBytes: number; data: string }>();
    const pendingPlugin = deferred<unknown>();
    Object.assign(window.electronAPI, { peekFileHeader: vi.fn(() => peek.promise) });
    plugins.call.mockReturnValue(pendingPlugin.promise);
    const sourceKey = 'plugin-late-file-source';
    const intermediateKey = 'plugin-late-file-intermediate';
    const targetKey = 'plugin-late-file-target';
    const { result, rerender, unmount } = renderHook(
      ({ key }: { key: string }) => useAttachments(undefined, key),
      { initialProps: { key: sourceKey } },
    );
    let pendingFile!: Promise<void>;
    act(() => { pendingFile = result.current.addFiles(fileListOf([{ name: 'input.fixture', size: 5 }])); });
    act(() => {
      moveDraftToSession(sourceKey, intermediateKey, null);
      rerender({ key: intermediateKey });
    });
    act(() => {
      moveDraftToSession(intermediateKey, targetKey, null);
      rerender({ key: targetKey });
    });
    await act(async () => {
      peek.resolve({ success: true, actualBytes: 5, data: 'aGVsbG8=' });
      await pendingFile;
    });
    expect(plugins.call).toHaveBeenCalledWith(null, expect.objectContaining({ op: 'plugin-action' }));
    await act(async () => pendingPlugin.resolve({ handled: true, text: 'Extracted after switching', files: [
      { name: 'output.txt', path: '/cache/output.txt.bin', size: 1, mimeType: 'text/plain' },
    ] }));

    expect(JSON.stringify(getDraft(targetKey)?.text)).toContain('Extracted after switching');
    expect(result.current.attachments.map(file => file.name)).toEqual(['output.txt']);
    expect(getDraft(sourceKey)?.attachments ?? []).toEqual([]);
    expect(getDraft(intermediateKey)?.attachments ?? []).toEqual([]);
    unmount();
    clearDraft(sourceKey);
    clearDraft(intermediateKey);
    clearDraft(targetKey);
  });

  it('keeps a delayed clipboard cache bound to the session captured before navigation', async () => {
    const arrayBuffer = deferred<ArrayBuffer>();
    const cacheImageFromBuffer = vi.fn(async () => ({
      url: 'xdt-image://attachment-session-A/clipboard.png',
    }));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      getFilePath: (file: { name: string }) => `/tmp/${file.name}`,
      cacheImageFromBuffer,
      cleanupCachedImages: vi.fn(async () => undefined),
    };
    const clipboardBlob = {
      type: 'image/png',
      size: 4,
      arrayBuffer: () => arrayBuffer.promise,
    } as Blob;
    const { result, rerender, unmount } = renderHook(
      ({ sid }: { sid: string }) => useAttachments(sid),
      { initialProps: { sid: 'attachment-session-A' } },
    );

    let pending!: Promise<void>;
    act(() => {
      pending = result.current.addClipboardImage(clipboardBlob);
    });
    act(() => rerender({ sid: 'attachment-session-B' }));
    await act(async () => {
      arrayBuffer.resolve(new Uint8Array([1, 2, 3, 4]).buffer);
      await pending;
    });

    expect(cacheImageFromBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId: 'attachment-session-A' }),
    );
    expect(result.current.attachments).toEqual([]);
    expect(getDraft('attachment-session-A')?.attachments).toEqual([
      expect.objectContaining({ url: 'xdt-image://attachment-session-A/clipboard.png' }),
    ]);
    expect(getDraft('attachment-session-B')?.attachments ?? []).toEqual([]);
    expect(toastWarning).not.toHaveBeenCalled();

    unmount();
    clearDraft('attachment-session-A');
    clearDraft('attachment-session-B');
  });

  it('does not recreate an attachment draft when the session draft is discarded before unmount', async () => {
    const sessionId = 'discarded-attachment-session';
    const { result, unmount } = renderHook(() => useAttachments(sessionId));

    await act(async () => {
      await result.current.addFiles(fileListOf([{ name: 'discard-me.pdf', size: 128 }]));
    });
    expect(getDraft(sessionId)?.attachments).toEqual([
      expect.objectContaining({ name: 'discard-me.pdf' }),
    ]);

    act(() => discardDraft(sessionId));
    expect(result.current.attachments).toEqual([]);
    expect(getDraft(sessionId)).toBeUndefined();

    unmount();
    expect(getDraft(sessionId)).toBeUndefined();
  });

  it('recycles a delayed clipboard cache instead of restoring a discarded session draft', async () => {
    const sessionId = 'discarded-delayed-attachment-session';
    const cached = deferred<{ url: string }>();
    const cleanupCachedImages = vi.fn(async () => undefined);
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      getFilePath: (file: { name: string }) => `/tmp/${file.name}`,
      cacheImageFromBuffer: vi.fn(() => cached.promise),
      cleanupCachedImages,
    };
    const clipboardBlob = {
      type: 'image/png',
      size: 1,
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    } as Blob;
    const { result, unmount } = renderHook(() => useAttachments(sessionId));

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.addClipboardImage(clipboardBlob);
      await Promise.resolve();
    });
    act(() => discardDraft(sessionId));
    await act(async () => {
      cached.resolve({ url: `xdt-image://${sessionId}/late.png` });
      await pending;
    });

    expect(result.current.attachments).toEqual([]);
    expect(getDraft(sessionId)).toBeUndefined();
    expect(cleanupCachedImages).toHaveBeenCalledWith([`xdt-image://${sessionId}/late.png`]);

    unmount();
    expect(getDraft(sessionId)).toBeUndefined();
  });

  it('drops and cleans a cached image when the data owner changes before completion', async () => {
    setDataOwnerGeneration('owner-a');
    setComposerDraftOwner('owner-a');
    const cached = deferred<{ url: string }>();
    const cleanupCachedImages = vi.fn(async () => undefined);
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      getFilePath: (file: { name: string }) => `/tmp/${file.name}`,
      cacheImageFromBuffer: vi.fn(() => cached.promise),
      cleanupCachedImages,
    };
    const clipboardBlob = {
      type: 'image/png',
      size: 1,
      arrayBuffer: async () => new Uint8Array([1]).buffer,
    } as Blob;
    const { result, rerender, unmount } = renderHook(() =>
      useAttachments('owner-boundary-attachment-session'),
    );

    let pending!: Promise<void>;
    await act(async () => {
      pending = result.current.addClipboardImage(clipboardBlob);
      await Promise.resolve();
    });
    act(() => {
      setDataOwnerGeneration('owner-b');
      setComposerDraftOwner('owner-b');
      rerender();
    });
    await act(async () => {
      cached.resolve({ url: 'xdt-image://owner-a/late.png' });
      await pending;
    });

    expect(result.current.attachments).toEqual([]);
    expect(cleanupCachedImages).toHaveBeenCalledWith(['xdt-image://owner-a/late.png']);
    expect(result.current.rejections).toEqual([]);

    unmount();
    clearDraft('owner-boundary-attachment-session');
    setDataOwnerGeneration('owner-a');
    setComposerDraftOwner('owner-a');
    clearDraft('owner-boundary-attachment-session');
  });

  it('classifies audio-only .webm as audio/webm through addFiles and buildMakerUserContentBlocks while keeping video .webm as video/webm', async () => {
    const audioTrack = 'ae8b8381028686415f4f505553';
    const header = '1a45dfa3874282847765626d18538067ff1654ae6b';
    const audioBytes = Buffer.from(`${header}8d${audioTrack}`, 'hex');
    const videoBytes = Buffer.from(`${header}92${audioTrack}ae83838101`, 'hex');
    const peekFileHeader = vi.fn(async ({ filePath }: { filePath: string }) => {
      if (filePath === '/tmp/voice.webm') {
        return { success: true, actualBytes: audioBytes.length, data: audioBytes.toString('base64') };
      }
      if (filePath === '/tmp/clip.webm') {
        return { success: true, actualBytes: videoBytes.length, data: videoBytes.toString('base64') };
      }
      return { success: false };
    });
    Object.assign(window.electronAPI as unknown as Record<string, unknown>, { peekFileHeader });

    const { result, unmount } = renderHook(() => useAttachments('webm-routing-session'));
    await act(async () => {
      await result.current.addFiles(fileListOf([
        { name: 'voice.webm', size: audioBytes.length },
        { name: 'clip.webm', size: videoBytes.length },
        { name: 'unreadable.webm', size: 64 },
      ]));
    });

    expect(peekFileHeader).toHaveBeenCalledTimes(3);
    expect(result.current.attachments.map((file) => ({ name: file.name, mimeType: file.mimeType }))).toEqual([
      { name: 'voice.webm', mimeType: 'audio/webm' },
      { name: 'clip.webm', mimeType: 'video/webm' },
      { name: 'unreadable.webm', mimeType: 'video/webm' },
    ]);

    const blocks = buildMakerUserContentBlocks('Analyze these', [], result.current.attachments);
    expect(
      blocks
        .filter((block): block is SdkAttachmentBlock => block.type === 'file')
        .map((block) => ({
          path: block.path,
          mimeType: block.mimeType,
        })),
    ).toEqual([
      { path: '/tmp/voice.webm', mimeType: 'audio/webm' },
      { path: '/tmp/clip.webm', mimeType: 'video/webm' },
      { path: '/tmp/unreadable.webm', mimeType: 'video/webm' },
    ]);

    unmount();
    clearDraft('webm-routing-session');
  });

  it.each([0, 1])('recovers empty clipboard bytes even when the reported size is %i', async size => {
    const bytes = new Uint8Array([137, 80, 78, 71]);
    const url = 'cindy-media://blobs/recovered.png';
    const readImageFromClipboard = vi.fn(async () => bytes.buffer);
    const cacheImageFromBuffer = vi.fn(async () => ({ url }));
    Object.assign(window.electronAPI, { readImageFromClipboard, cacheImageFromBuffer });
    const image = new BrowserBlob([], { type: 'image/png' }) as unknown as Blob;
    Object.defineProperty(image, 'size', { value: size });
    const { result, unmount } = renderHook(() => useAttachments('win-paste'));
    await act(() => result.current.addClipboardImage(image));
    expect(readImageFromClipboard).toHaveBeenCalledOnce();
    expect(cacheImageFromBuffer).toHaveBeenCalledWith(expect.objectContaining({ buffer: bytes }));
    expect(result.current.attachments).toMatchObject([{ size: bytes.byteLength, url }]);
    unmount();
    clearDraft('win-paste');
  });

  it('keeps getAttachmentsCount synchronous across addFiles commit, unrelated rerender, removeFile, and clearFiles', async () => {
    const file = new File(['pdf'], 'report.pdf', { type: 'application/pdf' });
    Object.assign(window.electronAPI, {
      getFilePath: vi.fn(() => '/tmp/report.pdf'),
      stageChatAttachment: vi.fn(async () => ({ success: false, error: 'skip' })),
      readFileForAttachment: vi.fn(async () => ({ success: true, data: '' })),
    });
    const { result, rerender, unmount } = renderHook(() => useAttachments('sync-count-session'));
    let countAtBeforeCommit = -1;
    await act(async () => {
      await result.current.addFiles([file], {
        onBeforeCommit: () => {
          countAtBeforeCommit = result.current.getAttachmentsCount();
        },
      });
      expect(result.current.getAttachmentsCount()).toBe(1);
    });
    expect(countAtBeforeCommit).toBe(0);
    rerender();
    expect(result.current.getAttachmentsCount()).toBe(1);

    const addedId = result.current.attachments[0]!.id;
    act(() => {
      result.current.removeFile(addedId);
      expect(result.current.getAttachmentsCount()).toBe(0);
    });

    await act(async () => {
      await result.current.addFiles([file]);
      expect(result.current.getAttachmentsCount()).toBe(1);
      result.current.clearFiles();
      expect(result.current.getAttachmentsCount()).toBe(0);
    });
    unmount();
    clearDraft('sync-count-session');
  });

  it('invokes onBeforeCommit after persisting a remounted draft so the reopened panel observes the new count', async () => {
    const cacheDeferred = deferred<{ url: string }>();
    const cacheImageFromPath = vi.fn(() => cacheDeferred.promise);
    Object.assign(window.electronAPI, {
      getFilePath: vi.fn(() => '/tmp/photo.png'),
      stageChatAttachment: vi.fn(async () => ({ success: false, error: 'skip' })),
      cacheImageFromPath,
    });
    const file = new File(['png'], 'photo.png', { type: 'image/png' });
    const first = renderHook(() => useAttachments('remount-session', 'remount-draft'));
    let countAtBeforeCommit = -1;
    let pendingAdd!: Promise<void>;
    act(() => {
      pendingAdd = first.result.current.addFiles([file], {
        onBeforeCommit: () => {
          countAtBeforeCommit = second.result.current.getAttachmentsCount();
        },
      });
    });
    await vi.waitFor(() => expect(cacheImageFromPath).toHaveBeenCalledOnce());
    first.unmount();

    const second = renderHook(() => useAttachments('remount-session', 'remount-draft'));
    expect(second.result.current.getAttachmentsCount()).toBe(0);

    await act(async () => {
      cacheDeferred.resolve({ url: 'xdt-image://cache/photo.png' });
      await pendingAdd;
    });

    expect(countAtBeforeCommit).toBe(1);
    expect(second.result.current.getAttachmentsCount()).toBe(1);
    second.unmount();
    clearDraft('remount-draft');
  });

  it('rejects an empty screenshot without caching or adding a file card', async () => {
    const cacheImageFromBuffer = vi.fn();
    Object.assign(window.electronAPI, { cacheImageFromBuffer, readImageFromClipboard: async () => null });
    const { result, unmount } = renderHook(() => useAttachments('empty-paste'));
    await act(() => result.current.addClipboardImage(new BrowserBlob([], { type: 'image/png' }) as unknown as Blob));
    expect(cacheImageFromBuffer).not.toHaveBeenCalled();
    expect(result.current.attachments).toEqual([]);
    expect(result.current.rejections[0]?.message).toContain('logic.fileTypes.fileEmpty');
    unmount();
    clearDraft('empty-paste');
  });
});

describe('useAttachments ephemeral scope', () => {
  it('keeps pasted images in memory without touching the session composer draft', async () => {
    const sessionId = 'ephemeral-edit-scope';
    const cacheImageFromBuffer = vi.fn(async () => ({ url: 'xdt-image://cache/pasted.png' }));
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI.cacheImageFromBuffer =
      cacheImageFromBuffer;

    const { result, unmount } = renderHook(() =>
      useAttachments(sessionId, undefined, { ephemeral: true }),
    );
    await act(async () => {
      await result.current.addClipboardImage(
        new BrowserBlob([new Uint8Array(4)], { type: 'image/png' }) as unknown as Blob,
      );
    });

    expect(result.current.attachments.map((file) => file.url)).toEqual(['xdt-image://cache/pasted.png']);
    expect(cacheImageFromBuffer).toHaveBeenCalledWith(
      expect.objectContaining({ sessionId, mimeType: 'image/png' }),
    );
    expect(getDraft(sessionId) ?? null).toBeNull();

    unmount();
    expect(getDraft(sessionId) ?? null).toBeNull();
  });
});
