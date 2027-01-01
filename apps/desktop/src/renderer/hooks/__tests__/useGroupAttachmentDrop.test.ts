/** @vitest-environment jsdom */

import { act, renderHook } from '@testing-library/react';
import type { DragEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  t: vi.fn((key: string, _vars?: Record<string, unknown>) => key),
  toastWarning: vi.fn(),
  attachGhostMediaToSession: vi.fn(),
  isGlobalDropIntercepted: vi.fn(() => false),
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: mocks.t }),
}));

vi.mock('@/lib/toast', () => ({
  toast: { warning: mocks.toastWarning, error: vi.fn(), success: vi.fn() },
}));

vi.mock('@/cindy-brain/ghostMediaHandover', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@/cindy-brain/ghostMediaHandover')>();
  return {
    ...actual,
    attachGhostMediaToSession: mocks.attachGhostMediaToSession,
  };
});

vi.mock('@/lib/globalDropIntercept', () => ({
  isGlobalDropIntercepted: mocks.isGlobalDropIntercepted,
}));

import { discardDraft } from '@/lib/composerDraftStore';
import { COMPOSER_ATTACHMENT_MIME } from '@/lib/composerDrop';
import {
  BOT_GROUP_ATTACHMENT_MAX_BYTES,
  isGroupAttachmentDrag,
  useGroupAttachmentDrop,
} from '../useGroupAttachmentDrop';
import { GHOST_MEDIA_HANDOVER_MIME } from '../../../shared/ghost';

function makeFile(name: string, size = 128, type = 'application/pdf'): File {
  const file = new File(['x'], name, { type });
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

function makeFileItem(file: File, isDirectory = false): DataTransferItem {
  return {
    kind: 'file',
    type: file.type,
    getAsFile: () => file,
    webkitGetAsEntry: () => ({ isDirectory }),
  } as unknown as DataTransferItem;
}

function makeDragEvent(dataTransfer: Partial<DataTransfer>): DragEvent<HTMLElement> {
  const preventDefault = vi.fn();
  const stopPropagation = vi.fn();
  const dt = {
    types: [] as string[],
    files: [] as unknown as FileList,
    items: [] as unknown as DataTransferItemList,
    getData: () => '',
    dropEffect: 'none',
    ...dataTransfer,
  };
  return {
    dataTransfer: dt as DataTransfer,
    nativeEvent: {} as globalThis.DragEvent,
    preventDefault,
    stopPropagation,
  } as unknown as DragEvent<HTMLElement>;
}

describe('isGroupAttachmentDrag', () => {
  it('recognizes OS file drags and Ghost media drags while ignoring web links and composer-internal drags', () => {
    expect(isGroupAttachmentDrag({ types: ['Files'], getData: () => '' })).toBe(true);
    expect(isGroupAttachmentDrag({ types: [GHOST_MEDIA_HANDOVER_MIME], getData: () => '' })).toBe(true);
    expect(
      isGroupAttachmentDrag({
        types: ['text/uri-list'],
        getData: (type: string) =>
          type === 'text/uri-list' ? `cindy-ghost://helper/media/${'a'.repeat(64)}.png` : '',
      }),
    ).toBe(true);
    expect(
      isGroupAttachmentDrag({
        types: ['text/uri-list'],
        getData: (type: string) => (type === 'text/uri-list' ? 'https://example.com' : ''),
      }),
    ).toBe(false);
    expect(isGroupAttachmentDrag({ types: ['text/uri-list'], getData: () => '' })).toBe(false);
    expect(
      isGroupAttachmentDrag({
        types: ['Files', COMPOSER_ATTACHMENT_MIME],
        getData: () => '',
      }),
    ).toBe(false);
  });
});

describe('useGroupAttachmentDrop', () => {
  const classifyPath = vi.fn();
  const getFilePath = vi.fn((file: File) => `/tmp/${file.name}`);

  beforeEach(() => {
    vi.clearAllMocks();
    mocks.isGlobalDropIntercepted.mockReturnValue(false);
    classifyPath.mockResolvedValue({ kind: 'other' });
    vi.stubGlobal('electronAPI', {
      getFilePath,
      localDb: {
        sessionShare: {
          classifyPath,
        },
      },
    });
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('tracks nested drag counter and resets overlay on Escape, blur, dragend, or web link drag', () => {
    const addFiles = vi.fn();
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:r1',
        enabled: true,
        attachmentsCount: 0,
        addFiles,
      }),
    );

    const webLinkEvent = makeDragEvent({
      types: ['text/uri-list'],
      getData: (type: string) => (type === 'text/uri-list' ? 'https://example.com' : ''),
    });
    act(() => {
      result.current.dropHandlers.onDragEnter(webLinkEvent);
      result.current.dropHandlers.onDrop(webLinkEvent);
    });
    expect(result.current.dragOver).toBe(false);
    expect(webLinkEvent.preventDefault).not.toHaveBeenCalled();
    expect(addFiles).not.toHaveBeenCalled();

    const fileDrag = makeDragEvent({ types: ['Files'] });
    act(() => {
      result.current.dropHandlers.onDragEnter(fileDrag);
      result.current.dropHandlers.onDragEnter(fileDrag);
    });
    expect(result.current.dragOver).toBe(true);

    act(() => {
      result.current.dropHandlers.onDragLeave(fileDrag);
    });
    expect(result.current.dragOver).toBe(true);

    act(() => {
      window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' }));
    });
    expect(result.current.dragOver).toBe(false);

    act(() => {
      result.current.dropHandlers.onDragEnter(fileDrag);
    });
    expect(result.current.dragOver).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('dragend'));
    });
    expect(result.current.dragOver).toBe(false);

    act(() => {
      result.current.dropHandlers.onDragEnter(fileDrag);
    });
    expect(result.current.dragOver).toBe(true);
    act(() => {
      window.dispatchEvent(new Event('blur'));
    });
    expect(result.current.dragOver).toBe(false);
  });

  it('blocks drops when disabled while preventing default and stopping propagation', () => {
    const addFiles = vi.fn();
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:r1',
        enabled: false,
        attachmentsCount: 0,
        addFiles,
      }),
    );

    const file = makeFile('invoice.pdf');
    const enterEvent = makeDragEvent({ types: ['Files'] });
    const overEvent = makeDragEvent({ types: ['Files'] });
    const dropEvent = makeDragEvent({
      types: ['Files'],
      files: [file] as unknown as FileList,
      items: [makeFileItem(file)] as unknown as DataTransferItemList,
    });

    act(() => {
      result.current.dropHandlers.onDragEnter(enterEvent);
      result.current.dropHandlers.onDragOver(overEvent);
      result.current.dropHandlers.onDrop(dropEvent);
    });

    expect(result.current.dragOver).toBe(false);
    expect(enterEvent.preventDefault).toHaveBeenCalledOnce();
    expect(enterEvent.stopPropagation).toHaveBeenCalledOnce();
    expect(overEvent.preventDefault).toHaveBeenCalledOnce();
    expect(overEvent.stopPropagation).toHaveBeenCalledOnce();
    expect(overEvent.dataTransfer.dropEffect).toBe('none');
    expect(dropEvent.preventDefault).toHaveBeenCalledOnce();
    expect(dropEvent.stopPropagation).toHaveBeenCalledOnce();
    expect(addFiles).not.toHaveBeenCalled();
    expect(mocks.attachGhostMediaToSession).not.toHaveBeenCalled();
  });

  it('discards late async path classification and marks Ghost media handover stale after switching scope', async () => {
    const addFiles = vi.fn();
    let resolveClassify!: (value: { kind: 'share' | 'directory' | 'other' }) => void;
    classifyPath.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveClassify = resolve;
        }),
    );

    const { result, rerender } = renderHook(
      ({ scopeKey, enabled }: { scopeKey: string; enabled: boolean }) =>
        useGroupAttachmentDrop({
          scopeKey,
          enabled,
          attachmentsCount: 0,
          addFiles,
        }),
      { initialProps: { scopeKey: 'bot-group:g1:thread:r1', enabled: true } },
    );

    const file = makeFile('late.pdf');
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: [file] as unknown as FileList,
          items: [] as unknown as DataTransferItemList,
        }),
      );
    });

    rerender({ scopeKey: 'bot-group:g1:thread:r2', enabled: true });

    await act(async () => {
      resolveClassify({ kind: 'other' });
      await Promise.resolve();
    });
    expect(addFiles).not.toHaveBeenCalled();
    expect(mocks.toastWarning).not.toHaveBeenCalled();

    const ghostUri = `cindy-ghost://helper/media/${'b'.repeat(64)}.png`;
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['text/uri-list', GHOST_MEDIA_HANDOVER_MIME],
          getData: (type: string) =>
            type === 'text/uri-list'
              ? ghostUri
              : type === GHOST_MEDIA_HANDOVER_MIME
                ? JSON.stringify({ uri: ghostUri, sourceToken: 'tok-1' })
                : '',
        }),
      );
    });
    expect(mocks.attachGhostMediaToSession).toHaveBeenCalledOnce();
    const options = mocks.attachGhostMediaToSession.mock.calls[0]?.[3] as { isCurrent: () => boolean };
    expect(options.isCurrent()).toBe(true);

    rerender({ scopeKey: 'bot-group:g1:thread:r3', enabled: true });
    expect(options.isCurrent()).toBe(false);
  });

  it('rejects oversized files and excess files above 20 while attaching only valid files within limit', () => {
    const addFiles = vi.fn();
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:r1',
        enabled: true,
        attachmentsCount: 0,
        addFiles,
      }),
    );

    const files21 = Array.from({ length: 21 }, (_, idx) => makeFile(`doc-${idx}.pdf`, 1024));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: files21 as unknown as FileList,
          items: files21.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });

    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(20);
    expect(result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.composer.tooManyAttachments',
    );

    addFiles.mockClear();
    const oversized = makeFile('huge.pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: [oversized] as unknown as FileList,
          items: [makeFileItem(oversized)] as unknown as DataTransferItemList,
        }),
      );
    });

    expect(addFiles).not.toHaveBeenCalled();
    expect(result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.errors.attachmentTooLarge',
    );

    const rejectionId = result.current.dropRejections[0]!.id;
    act(() => {
      result.current.dismissDropRejection(rejectionId);
    });
    expect(result.current.dropRejections).toHaveLength(0);
  });

  it('classifies unclassified folder drops via sessionShare.classifyPath and warns without attaching', async () => {
    const addFiles = vi.fn();
    classifyPath.mockResolvedValueOnce({ kind: 'directory' });

    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:r1',
        enabled: true,
        attachmentsCount: 0,
        addFiles,
      }),
    );

    const folder = makeFile('docs-folder', 0, '');
    await act(async () => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: [folder] as unknown as FileList,
          items: [] as unknown as DataTransferItemList,
        }),
      );
      await Promise.resolve();
    });

    expect(classifyPath).toHaveBeenCalledWith({ path: '/tmp/docs-folder' });
    expect(mocks.toastWarning).toHaveBeenCalledWith('bots.groupChat.composer.folderNotSupported');
    expect(addFiles).not.toHaveBeenCalled();
  });

  it('enforces the 20-file cap across rapid consecutive drops and concurrent classifyPath updates', async () => {
    const resolvers: Array<() => void> = [];
    const addFiles = vi.fn((_files: readonly File[]) => new Promise<void>((resolve) => {
      resolvers.push(resolve);
    }));
    const { result, rerender } = renderHook(
      ({ attachmentsCount }: { attachmentsCount: number }) =>
        useGroupAttachmentDrop({
          scopeKey: 'bot-group:g1:thread:r1',
          enabled: true,
          attachmentsCount,
          addFiles,
        }),
      { initialProps: { attachmentsCount: 0 } },
    );

    const first15 = Array.from({ length: 15 }, (_, idx) => makeFile(`a-${idx}.pdf`, 128));
    const next10 = Array.from({ length: 10 }, (_, idx) => makeFile(`b-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: first15 as unknown as FileList,
          items: first15.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: next10 as unknown as FileList,
          items: next10.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });

    expect(addFiles).toHaveBeenCalledTimes(2);
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(15);
    expect(addFiles.mock.calls[1]?.[0]).toHaveLength(5);
    expect(result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.composer.tooManyAttachments',
    );

    await act(async () => {
      for (const resolve of resolvers) resolve();
      await Promise.resolve();
    });

    addFiles.mockReset();
    addFiles.mockResolvedValue(undefined);
    const classifyResolvers: Array<(value: { kind: 'share' | 'directory' | 'other' }) => void> = [];
    classifyPath.mockImplementation(
      () => new Promise((resolve) => {
        classifyResolvers.push(resolve);
      }),
    );

    rerender({ attachmentsCount: 0 });
    const unclassified10 = Array.from({ length: 10 }, (_, idx) => makeFile(`u-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: unclassified10 as unknown as FileList,
          items: [] as unknown as DataTransferItemList,
        }),
      );
    });

    rerender({ attachmentsCount: 15 });
    await act(async () => {
      for (const resolve of classifyResolvers) resolve({ kind: 'other' });
      await Promise.resolve();
    });

    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(5);
  });

  it('reads live getAttachmentsCount across onBeforeCommit handoff, clears, removals, and rejections before rerender', async () => {
    let liveCount = 0;
    const addResolvers: Array<{
      files: readonly File[];
      onBeforeCommit?: () => void;
      resolve: () => void;
      reject: (err: Error) => void;
    }> = [];
    const addFiles = vi.fn(
      (files: readonly File[], options?: { onBeforeCommit?: () => void }) =>
        new Promise<void>((resolve, reject) => {
          addResolvers.push({ files, onBeforeCommit: options?.onBeforeCommit, resolve, reject });
        }),
    );
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:r1',
        enabled: true,
        attachmentsCount: 0,
        getAttachmentsCount: () => liveCount,
        addFiles,
      }),
    );

    const classifyResolvers: Array<(value: { kind: 'share' | 'directory' | 'other' }) => void> = [];
    classifyPath.mockImplementation(
      () => new Promise((resolve) => {
        classifyResolvers.push(resolve);
      }),
    );

    const first15 = Array.from({ length: 15 }, (_, idx) => makeFile(`live-${idx}.pdf`, 128));
    const second10 = Array.from({ length: 10 }, (_, idx) => makeFile(`gap-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: first15 as unknown as FileList,
          items: first15.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: second10 as unknown as FileList,
          items: [] as unknown as DataTransferItemList,
        }),
      );
    });

    await act(async () => {
      const first = addResolvers[0]!;
      first.onBeforeCommit?.();
      liveCount += first.files.length;
      first.resolve();
      await Promise.resolve();
    });
    await act(async () => {
      for (const resolve of classifyResolvers) resolve({ kind: 'other' });
      await Promise.resolve();
    });

    expect(addFiles).toHaveBeenCalledTimes(2);
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(15);
    expect(addFiles.mock.calls[1]?.[0]).toHaveLength(5);
    expect(result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.composer.tooManyAttachments',
    );

    await act(async () => {
      addResolvers[1]!.reject(new Error('read failed'));
      await Promise.resolve();
    });
    liveCount = 0;

    const batch20 = Array.from({ length: 20 }, (_, idx) => makeFile(`clear-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: batch20 as unknown as FileList,
          items: batch20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledTimes(3);
    expect(addFiles.mock.calls[2]?.[0]).toHaveLength(20);

    await act(async () => {
      addResolvers[2]!.resolve();
      await Promise.resolve();
    });

    liveCount = 5;
    const add3 = Array.from({ length: 3 }, (_, idx) => makeFile(`delta-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: add3 as unknown as FileList,
          items: add3.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    await act(async () => {
      const batch = addResolvers[3]!;
      batch.onBeforeCommit?.();
      liveCount += batch.files.length;
      liveCount -= 2;
      batch.resolve();
      await Promise.resolve();
    });

    const fill20 = Array.from({ length: 20 }, (_, idx) => makeFile(`fill-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: fill20 as unknown as FileList,
          items: fill20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledTimes(5);
    expect(addFiles.mock.calls[4]?.[0]).toHaveLength(14);
    await act(async () => {
      addResolvers[4]!.resolve();
      await Promise.resolve();
    });
  });

  it('resets dragOver on capture-phase drop even when a sibling target stops propagation', () => {
    const addFiles = vi.fn();
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:r1',
        enabled: true,
        attachmentsCount: 0,
        addFiles,
      }),
    );

    act(() => {
      result.current.dropHandlers.onDragEnter(makeDragEvent({ types: ['Files'] }));
    });
    expect(result.current.dragOver).toBe(true);

    const sibling = document.createElement('div');
    document.body.appendChild(sibling);
    const stopDrop = (event: Event) => {
      event.stopPropagation();
    };
    sibling.addEventListener('drop', stopDrop);
    try {
      act(() => {
        sibling.dispatchEvent(new Event('drop', { bubbles: true, cancelable: true }));
      });
      expect(result.current.dragOver).toBe(false);
    } finally {
      sibling.removeEventListener('drop', stopDrop);
      sibling.remove();
    }
  });

  it('releases reserved slots when enabled toggles false and back to true during pending addFiles', async () => {
    let resolvePending!: () => void;
    const addFiles = vi.fn((_files: readonly File[]) => new Promise<void>((resolve) => {
      resolvePending = resolve;
    }));
    const { result, rerender } = renderHook(
      ({ enabled, attachmentsCount }: { enabled: boolean; attachmentsCount: number }) =>
        useGroupAttachmentDrop({
          scopeKey: 'bot-group:g1:thread:r1',
          enabled,
          attachmentsCount,
          addFiles,
        }),
      { initialProps: { enabled: true, attachmentsCount: 0 } },
    );

    const files20 = Array.from({ length: 20 }, (_, idx) => makeFile(`batch1-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: files20 as unknown as FileList,
          items: files20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(20);

    rerender({ enabled: false, attachmentsCount: 0 });
    rerender({ enabled: true, attachmentsCount: 0 });

    await act(async () => {
      resolvePending();
      await Promise.resolve();
    });

    addFiles.mockReset();
    addFiles.mockResolvedValue(undefined);
    const nextBatch20 = Array.from({ length: 20 }, (_, idx) => makeFile(`batch2-${idx}.pdf`, 128));
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: nextBatch20 as unknown as FileList,
          items: nextBatch20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });

    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(20);
    expect(result.current.dropRejections).toHaveLength(0);
  });

  it('preserves pending drop slots across unmount and remount for the same thread scope', async () => {
    let liveCount = 0;
    const resolvers: Array<{
      files: readonly File[];
      onBeforeCommit?: () => void;
      resolve: () => void;
    }> = [];
    const addFiles = vi.fn(
      (files: readonly File[], options?: { onBeforeCommit?: () => void }) =>
        new Promise<void>((resolve) => {
          resolvers.push({ files, onBeforeCommit: options?.onBeforeCommit, resolve });
        }),
    );

    const first = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:remount',
        enabled: true,
        attachmentsCount: 0,
        getAttachmentsCount: () => liveCount,
        addFiles,
      }),
    );
    const images15 = Array.from({ length: 15 }, (_, idx) => makeFile(`img-${idx}.png`, 128, 'image/png'));
    act(() => {
      first.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: images15 as unknown as FileList,
          items: images15.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(15);
    first.unmount();

    const second = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:remount',
        enabled: true,
        attachmentsCount: 0,
        getAttachmentsCount: () => liveCount,
        addFiles,
      }),
    );
    const pdfs20 = Array.from({ length: 20 }, (_, idx) => makeFile(`doc-${idx}.pdf`, 128));
    act(() => {
      second.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: pdfs20 as unknown as FileList,
          items: pdfs20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledTimes(2);
    expect(addFiles.mock.calls[1]?.[0]).toHaveLength(5);
    expect(second.result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.composer.tooManyAttachments',
    );

    await act(async () => {
      liveCount += resolvers[0]!.files.length;
      resolvers[0]!.onBeforeCommit?.();
      resolvers[0]!.resolve();
      await Promise.resolve();
    });

    const extra = [makeFile('extra.pdf', 128)];
    act(() => {
      second.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: extra as unknown as FileList,
          items: extra.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledTimes(2);

    await act(async () => {
      liveCount = 0;
      resolvers[1]!.resolve();
      await Promise.resolve();
    });

    const fresh20 = Array.from({ length: 20 }, (_, idx) => makeFile(`fresh-${idx}.pdf`, 128));
    act(() => {
      second.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: fresh20 as unknown as FileList,
          items: fresh20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledTimes(3);
    expect(addFiles.mock.calls[2]?.[0]).toHaveLength(20);

    await act(async () => {
      resolvers[2]!.resolve();
      await Promise.resolve();
    });
    second.unmount();
  });

  it('excludes zero-byte files before allocating remaining attachment slots', () => {
    const addFiles = vi.fn();
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:empty-slot',
        enabled: true,
        attachmentsCount: 19,
        addFiles,
      }),
    );

    const empty = makeFile('empty.txt', 0, 'text/plain');
    const report = makeFile('report.pdf', 128, 'application/pdf');
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: [empty, report] as unknown as FileList,
          items: [makeFileItem(empty), makeFileItem(report)] as unknown as DataTransferItemList,
        }),
      );
    });

    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toEqual([report]);
    expect(result.current.dropRejections.map((r) => r.message)).toEqual([
      'logic.toasts.attachmentReadError',
    ]);
    expect(mocks.t).toHaveBeenCalledWith('logic.toasts.attachmentReadError', {
      name: 'empty.txt',
      reason: 'logic.fileTypes.fileEmpty',
    });
  });

  it('counts Ghost media handovers against the 20-attachment cap and reserves slots during concurrent drops', async () => {
    const uri = `cindy-ghost://helper/media/${'b'.repeat(64)}.png`;
    const ghostResolvers: Array<{
      onBeforeCommit?: () => void;
      resolve: () => void;
    }> = [];
    mocks.attachGhostMediaToSession.mockImplementation(
      (_source: unknown, _scope: string, _t: unknown, options?: { onBeforeCommit?: () => void }) =>
        new Promise<void>((resolve) => {
          ghostResolvers.push({ onBeforeCommit: options?.onBeforeCommit, resolve });
        }),
    );

    const addFiles = vi.fn().mockResolvedValue(undefined);
    const { result, rerender } = renderHook(
      ({ attachmentsCount }: { attachmentsCount: number }) =>
        useGroupAttachmentDrop({
          scopeKey: 'bot-group:g1:thread:ghost-cap',
          enabled: true,
          attachmentsCount,
          addFiles,
        }),
      { initialProps: { attachmentsCount: 20 } },
    );

    const makeGhostDrop = () =>
      makeDragEvent({
        types: [GHOST_MEDIA_HANDOVER_MIME, 'text/uri-list'],
        getData: (type: string) =>
          type === GHOST_MEDIA_HANDOVER_MIME
            ? JSON.stringify({ uri, sourceToken: 'tok-cap' })
            : type === 'text/uri-list'
              ? uri
              : '',
      });

    act(() => {
      result.current.dropHandlers.onDrop(makeGhostDrop());
    });
    expect(mocks.attachGhostMediaToSession).not.toHaveBeenCalled();
    expect(result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.composer.tooManyAttachments',
    );

    rerender({ attachmentsCount: 19 });
    act(() => {
      result.current.dropHandlers.onDrop(makeGhostDrop());
    });
    expect(mocks.attachGhostMediaToSession).toHaveBeenCalledOnce();
    expect(result.current.dropRejections).toHaveLength(0);

    const extra = [makeFile('extra.pdf', 128)];
    act(() => {
      result.current.dropHandlers.onDrop(makeGhostDrop());
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: extra as unknown as FileList,
          items: extra.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(mocks.attachGhostMediaToSession).toHaveBeenCalledOnce();
    expect(addFiles).not.toHaveBeenCalled();
    expect(result.current.dropRejections.map((r) => r.message)).toContain(
      'bots.groupChat.composer.tooManyAttachments',
    );

    await act(async () => {
      ghostResolvers[0]!.onBeforeCommit?.();
      ghostResolvers[0]!.resolve();
      await Promise.resolve();
    });

    rerender({ attachmentsCount: 19 });
    act(() => {
      result.current.dropHandlers.onDrop(makeGhostDrop());
    });
    expect(mocks.attachGhostMediaToSession).toHaveBeenCalledTimes(2);

    await act(async () => {
      ghostResolvers[1]!.resolve();
      await Promise.resolve();
    });
  });

  it('invalidates pending reservations when the draft is discarded so the recreated draft starts empty', async () => {
    const scopeKey = 'bot-group:g1:thread:discard-reset';
    const resolvers: Array<() => void> = [];
    const addFiles = vi.fn((_files: readonly File[]) => new Promise<void>((resolve) => {
      resolvers.push(resolve);
    }));
    const classifyResolvers: Array<(value: { kind: 'share' | 'directory' | 'other' }) => void> = [];
    classifyPath.mockImplementation(
      () => new Promise((resolve) => {
        classifyResolvers.push(resolve);
      }),
    );

    const first = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey,
        enabled: true,
        attachmentsCount: 0,
        addFiles,
      }),
    );

    const images15 = Array.from({ length: 15 }, (_, idx) => makeFile(`disc-${idx}.png`, 128, 'image/png'));
    const lateUnclassified = [makeFile('late.pdf', 128)];
    act(() => {
      first.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: images15 as unknown as FileList,
          items: images15.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
      first.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: lateUnclassified as unknown as FileList,
          items: [] as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledOnce();
    expect(addFiles.mock.calls[0]?.[0]).toHaveLength(15);

    discardDraft(scopeKey, { reason: 'deleted' });

    await act(async () => {
      for (const resolve of classifyResolvers) resolve({ kind: 'other' });
      await Promise.resolve();
    });
    expect(addFiles).toHaveBeenCalledOnce();

    first.unmount();

    const reopened = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey,
        enabled: true,
        attachmentsCount: 0,
        addFiles,
      }),
    );
    const fresh20 = Array.from({ length: 20 }, (_, idx) => makeFile(`after-discard-${idx}.pdf`, 128));
    act(() => {
      reopened.result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: fresh20 as unknown as FileList,
          items: fresh20.map((f) => makeFileItem(f)) as unknown as DataTransferItemList,
        }),
      );
    });
    expect(addFiles).toHaveBeenCalledTimes(2);
    expect(addFiles.mock.calls[1]?.[0]).toHaveLength(20);
    expect(reopened.result.current.dropRejections).toHaveLength(0);

    await act(async () => {
      for (const resolve of resolvers) resolve();
      await Promise.resolve();
    });
    reopened.unmount();
  });

  it('clears dropRejections via clearDropRejections and invokes clearRejections on drop', () => {
    const addFiles = vi.fn();
    const clearRejections = vi.fn();
    const { result } = renderHook(() =>
      useGroupAttachmentDrop({
        scopeKey: 'bot-group:g1:thread:clear-test',
        enabled: true,
        attachmentsCount: 0,
        addFiles,
        clearRejections,
      }),
    );

    const huge = makeFile('oversized.pdf', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1);
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: ['Files'],
          files: [huge] as unknown as FileList,
          items: [makeFileItem(huge)] as unknown as DataTransferItemList,
        }),
      );
    });
    expect(clearRejections).toHaveBeenCalledTimes(1);
    expect(result.current.dropRejections).toHaveLength(1);

    act(() => {
      result.current.clearDropRejections();
    });
    expect(result.current.dropRejections).toHaveLength(0);

    const uri = `cindy-ghost://helper/media/${'b'.repeat(64)}.png`;
    const handover = JSON.stringify({ uri, sourceToken: 'tok-clear' });
    act(() => {
      result.current.dropHandlers.onDrop(
        makeDragEvent({
          types: [GHOST_MEDIA_HANDOVER_MIME, 'text/uri-list'],
          getData: (type: string) => (type === GHOST_MEDIA_HANDOVER_MIME ? handover : type === 'text/uri-list' ? uri : ''),
        }),
      );
    });
    expect(clearRejections).toHaveBeenCalledTimes(2);
  });
});
