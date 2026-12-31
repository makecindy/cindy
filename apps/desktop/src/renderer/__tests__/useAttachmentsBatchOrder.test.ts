// @vitest-environment jsdom
import { act, renderHook } from '@testing-library/react';
import type { DragEvent } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { File as BrowserFile } from 'node:buffer';

const toastWarning = vi.hoisted(() => vi.fn());
const stageChatAttachment = vi.hoisted(() => vi.fn());
const cleanupStaged = vi.hoisted(() => vi.fn(async () => undefined));
const isGlobalDropIntercepted = vi.hoisted(() => vi.fn(() => false));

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

vi.mock('@/cindy-brain/useInstalledGhosts', () => ({
  useInstalledGhosts: () => [],
  readInstalledGhostsSnapshot: () => [],
}));

vi.mock('@/lib/globalDropIntercept', () => ({
  isGlobalDropIntercepted,
}));

import { useAttachments } from '@/hooks/useAttachments';
import {
  BOT_GROUP_ATTACHMENT_MAX_BYTES,
  useGroupAttachmentDrop,
} from '@/hooks/useGroupAttachmentDrop';
import { BOT_GROUP_ATTACHMENTS_MAX } from '../../shared/botGroupChat';
import { clearDraft, getDraft, setComposerDraftOwner } from '@/lib/composerDraftStore';
import { buildUserMessageAttachmentPayload } from '@/lib/messageAttachmentPayload';
import { __testing as dataOwnerTesting } from '@/contexts/dataOwnerGeneration';

const PNG_HEADER_BASE64 = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d,
]).toString('base64');
const PLAIN_TEXT_BASE64 = Buffer.from('plain text payload').toString('base64');

function makeBrowserFile(name: string, size: number, path?: string): File & { path?: string } {
  const file = new BrowserFile([new Uint8Array(size)], name) as unknown as File & { path?: string };
  if (path) file.path = path;
  return file;
}

function fileListFromInstances(arr: Array<File & { path?: string }>): FileList {
  return Object.assign([...arr], { item: (i: number) => arr[i] }) as unknown as FileList;
}

function fileListOf(files: Array<{ name: string; size: number; path?: string }>): FileList {
  return fileListFromInstances(files.map((f) => makeBrowserFile(f.name, f.size, f.path)));
}

function makeDropFile(name: string, size = 128): File {
  const file = new File(['x'], name);
  Object.defineProperty(file, 'size', { value: size });
  return file;
}

function makeDropEvent(files: File[]): DragEvent<HTMLElement> {
  const items = files.map((file) => ({
    kind: 'file',
    type: file.type,
    getAsFile: () => file,
    webkitGetAsEntry: () => ({ isDirectory: false }),
  })) as unknown as DataTransferItemList;
  const dataTransfer = {
    types: ['Files'],
    files: files as unknown as FileList,
    items,
    getData: () => '',
    dropEffect: 'none',
  } as unknown as DataTransfer;
  return {
    dataTransfer,
    nativeEvent: {} as globalThis.DragEvent,
    preventDefault: vi.fn(),
    stopPropagation: vi.fn(),
  } as unknown as DragEvent<HTMLElement>;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  return {
    promise: new Promise<T>((next) => {
      resolve = next;
    }),
    resolve,
  };
}

beforeEach(() => {
  dataOwnerTesting.reset();
  setComposerDraftOwner(null);
  toastWarning.mockClear();
  stageChatAttachment.mockReset();
  cleanupStaged.mockClear();
  isGlobalDropIntercepted.mockReturnValue(false);
  stageChatAttachment.mockImplementation(async ({ sourcePath }: { sourcePath: string }) => ({
    success: true,
    path: `/staged${sourcePath}`,
  }));
  (window as unknown as { electronAPI: unknown }).electronAPI = {
    getFilePath: (f: { name: string; path?: string }) => f.path ?? `/tmp/${f.name}`,
    stageChatAttachment,
    cleanupStagedChatAttachments: cleanupStaged,
    peekFileHeader: vi.fn(async ({ filePath }: { filePath: string }) => ({
      success: true,
      actualBytes: 8,
      data: filePath.includes('noext-png') ? PNG_HEADER_BASE64 : PLAIN_TEXT_BASE64,
    })),
    cacheImageFromPath: vi.fn(async ({ originalName }: { originalName: string }) => ({
      url: `cindy-media://blobs/${originalName}`,
    })),
  };
});

afterEach(() => {
  dataOwnerTesting.reset();
  setComposerDraftOwner(null);
  delete (window as unknown as { electronAPI?: unknown }).electronAPI;
});

describe('existing useAttachments rejections, scope isolation, and group drop limits', () => {
  it('preserves order when every file in the batch has a known extension', async () => {
    const sessionId = 'existing-all-known';
    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    await act(async () => {
      await result.current.addFiles(fileListOf([
        { name: 'first.png', size: 32 },
        { name: 'spec.pdf', size: 32 },
        { name: 'summary.md', size: 32 },
      ]));
    });
    expect(result.current.attachments.map((file) => file.name)).toEqual([
      'first.png',
      'spec.pdf',
      'summary.md',
    ]);
    unmount();
    clearDraft(sessionId);
  });

  it('rejects empty files, failed header peeks, and failed staging while keeping valid files', async () => {
    const sessionId = 'existing-rejections';
    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(async ({ filePath }: { filePath: string }) => {
        if (filePath.includes('bad-noext')) return { success: false };
        return { success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 };
      }),
      stageChatAttachment: vi.fn(async ({ sourcePath }: { sourcePath: string }) => {
        if (sourcePath.includes('deploy.sh')) return { success: false, code: 'EACCES' };
        return { success: true, path: `/staged${sourcePath}` };
      }),
    });

    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    await act(async () => {
      await result.current.addFiles(fileListOf([
        { name: 'empty-zero', size: 0 },
        { name: 'first-noext', size: 16 },
        { name: 'bad-noext', size: 16 },
        { name: 'doc.pdf', size: 16 },
        { name: 'deploy.sh', size: 16 },
        { name: 'tail-noext', size: 16 },
      ]));
    });
    expect(result.current.attachments.map((file) => file.name).sort()).toEqual([
      'doc.pdf',
      'first-noext',
      'tail-noext',
    ]);
    expect(result.current.rejections).toHaveLength(3);
    unmount();
    clearDraft(sessionId);
  });

  it('does not leak an in-flight extensionless batch into the new conversation after switching sessions', async () => {
    const peekGate = deferred<{ success: true; actualBytes: number; data: string }>();
    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(() => peekGate.promise),
    });

    const { result, rerender, unmount } = renderHook(
      ({ sessionId }: { sessionId: string }) => useAttachments(sessionId),
      { initialProps: { sessionId: 'existing-session-a' } },
    );

    let pendingAdd!: Promise<void>;
    await act(async () => {
      pendingAdd = result.current.addFiles(fileListOf([
        { name: 'noext-a', size: 16 },
        { name: 'spec.pdf', size: 16 },
        { name: 'noext-b', size: 16 },
      ]));
    });

    rerender({ sessionId: 'existing-session-b' });
    expect(result.current.pendingFiles).toBeUndefined();
    expect(result.current.attachments).toEqual([]);

    await act(async () => {
      peekGate.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      await pendingAdd;
    });

    expect(result.current.attachments).toEqual([]);
    expect(getDraft('existing-session-b')?.attachments ?? []).toEqual([]);
    expect(getDraft('existing-session-a')?.attachments.map((file) => file.name).sort()).toEqual([
      'noext-a',
      'noext-b',
      'spec.pdf',
    ]);
    unmount();
    clearDraft('existing-session-a');
    clearDraft('existing-session-b');
  });

  it('keeps the exact same subset and rejections under group drop count and size limits', async () => {
    const scopeKey = 'bot-group:g1:existing-limits';
    const { result, unmount } = renderHook(() => {
      const attachmentState = useAttachments(scopeKey, scopeKey);
      const drop = useGroupAttachmentDrop({
        scopeKey,
        enabled: true,
        attachmentsCount: attachmentState.attachments.length,
        getAttachmentsCount: attachmentState.getAttachmentsCount,
        addFiles: attachmentState.addFiles,
        clearRejections: attachmentState.clearRejections,
      });
      return { attachmentState, drop };
    });

    const validFiles: File[] = [];
    for (let index = 0; index < BOT_GROUP_ATTACHMENTS_MAX + 2; index += 1) {
      const name = index % 4 === 0 ? `noext-${index + 1}` : `doc-${index + 1}.pdf`;
      validFiles.push(makeDropFile(name, 64));
    }
    const droppedFiles = [
      validFiles[0]!,
      makeDropFile('too-big.bin', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1),
      validFiles[1]!,
      makeDropFile('zero-empty', 0),
      ...validFiles.slice(2),
    ];

    await act(async () => {
      result.current.drop.dropHandlers.onDrop(makeDropEvent(droppedFiles));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const expectedKeptNames = validFiles.slice(0, BOT_GROUP_ATTACHMENTS_MAX).map((file) => file.name);
    expect(result.current.attachmentState.attachments.map((file) => file.name).sort()).toEqual(
      [...expectedKeptNames].sort(),
    );
    expect(result.current.drop.dropRejections.map((item) => item.message)).toEqual(
      expect.arrayContaining([
        'bots.groupChat.errors.attachmentTooLarge',
        expect.stringContaining('logic.toasts.attachmentReadError'),
        expect.stringContaining('bots.groupChat.composer.tooManyAttachments'),
      ]),
    );
    unmount();
    clearDraft(scopeKey);
  });
});

describe('useAttachments mixed batch order with extensionless files', () => {
  it.each([
    {
      label: 'leading extensionless file',
      names: ['NOEXT', 'spec.pdf', 'summary.md'],
    },
    {
      label: 'middle extensionless file',
      names: ['first.png', 'NOEXT', 'second.pdf'],
    },
    {
      label: 'multiple mixed extensionless and known files including inferred png',
      names: ['noext-png', 'first.png', 'noext-plain', 'spec.pdf', 'noext-tail'],
    },
  ])('keeps pending placeholder order and committed order for $label', async ({ names }) => {
    const sessionId = `order-${names.join('-')}`;
    const peekGate = deferred<{ success: true; actualBytes: number; data: string }>();
    const firstUnknown = names.find((name) => !name.includes('.'))!;
    const peekFileHeader = vi.fn(({ filePath }: { filePath: string }) =>
      filePath.includes(firstUnknown)
        ? peekGate.promise
        : Promise.resolve({
            success: true,
            actualBytes: 8,
            data: filePath.includes('noext-png') ? PNG_HEADER_BASE64 : PLAIN_TEXT_BASE64,
          }),
    );
    Object.assign(window.electronAPI, { peekFileHeader });

    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    let pendingAdd!: Promise<void>;
    await act(async () => {
      pendingAdd = result.current.addFiles(fileListOf(names.map((name) => ({ name, size: 32 }))));
    });
    expect(result.current.pendingFiles?.map((file) => file.name)).toEqual(names);

    await act(async () => {
      peekGate.resolve({
        success: true,
        actualBytes: 8,
        data: firstUnknown.includes('noext-png') ? PNG_HEADER_BASE64 : PLAIN_TEXT_BASE64,
      });
      await pendingAdd;
    });

    expect(result.current.pendingFiles).toBeUndefined();
    expect(result.current.attachments.map((file) => file.name)).toEqual(names);
    expect(getDraft(sessionId)?.attachments.map((file) => file.name)).toEqual(names);
    const payload = buildUserMessageAttachmentPayload(result.current.attachments);
    expect(payload.serializedFiles?.map((file) => file.name)).toEqual(names);
    if (names.includes('noext-png')) {
      expect(result.current.attachments[0]).toMatchObject({
        name: 'noext-png',
        category: 'image',
        ext: '.png',
        url: 'cindy-media://blobs/noext-png',
      });
    }
    unmount();
    clearDraft(sessionId);
  });

  it('keeps placeholder identity and remaining order when extensionless A, empty B, and normal C fail or cancel', async () => {
    const sessionId = 'order-abc-failure-and-cancel';
    const peekGate = deferred<{ success: boolean; actualBytes?: number; data?: string }>();
    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(({ filePath }: { filePath: string }) => {
        if (filePath.includes('noext-a')) return peekGate.promise;
        if (filePath.includes('bad-noext')) return Promise.resolve({ success: false });
        return Promise.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      }),
      stageChatAttachment: vi.fn(async ({ sourcePath }: { sourcePath: string }) => {
        if (sourcePath.includes('deploy.sh')) return { success: false, code: 'EACCES' };
        return { success: true, path: `/staged${sourcePath}` };
      }),
    });

    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    let pendingAdd!: Promise<void>;
    await act(async () => {
      pendingAdd = result.current.addFiles(fileListOf([
        { name: 'noext-a', size: 16 },
        { name: 'empty-b', size: 0 },
        { name: 'normal-c.pdf', size: 16 },
      ]));
    });
    expect(result.current.pendingFiles?.map((file) => file.name)).toEqual(['noext-a', 'normal-c.pdf']);
    const pendingIdA = result.current.pendingFiles![0]!.id;
    const pendingIdC = result.current.pendingFiles![1]!.id;
    expect(pendingIdA).not.toBe(pendingIdC);

    act(() => result.current.removeFile(pendingIdA));
    await act(async () => {
      peekGate.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      await pendingAdd;
    });
    expect(result.current.attachments).toMatchObject([{ id: pendingIdC, name: 'normal-c.pdf' }]);
    expect(result.current.rejections).toHaveLength(1);

    await act(async () => {
      result.current.clearFiles();
      await result.current.addFiles(fileListOf([
        { name: 'empty-zero', size: 0 },
        { name: 'first-noext', size: 16 },
        { name: 'bad-noext', size: 16 },
        { name: 'doc.pdf', size: 16 },
        { name: 'deploy.sh', size: 16 },
        { name: 'tail-noext', size: 16 },
      ]));
    });
    expect(result.current.attachments.map((file) => file.name)).toEqual([
      'first-noext',
      'doc.pdf',
      'tail-noext',
    ]);
    expect(result.current.rejections).toHaveLength(3);
    unmount();
    clearDraft(sessionId);
  });

  it('tracks duplicate same-named extensionless files and repeated identical File references by per-read index', async () => {
    const sessionId = 'order-duplicate-names-and-same-ref';
    const firstPeek = deferred<{ success: true; actualBytes: number; data: string }>();
    const secondPeek = deferred<{ success: true; actualBytes: number; data: string }>();
    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(({ filePath }: { filePath: string }) =>
        filePath === '/dir1/dup' ? firstPeek.promise : secondPeek.promise,
      ),
    });

    const { result, unmount } = renderHook(() => useAttachments(sessionId));
    let firstAdd!: Promise<void>;
    await act(async () => {
      firstAdd = result.current.addFiles(fileListOf([
        { name: 'dup', size: 16, path: '/dir1/dup' },
        { name: 'spec.pdf', size: 16, path: '/tmp/spec.pdf' },
        { name: 'dup', size: 16, path: '/dir2/dup' },
      ]));
    });
    expect(result.current.pendingFiles?.map((file) => file.name)).toEqual(['dup', 'spec.pdf', 'dup']);
    const firstDupId = result.current.pendingFiles![0]!.id;
    act(() => result.current.removeFile(firstDupId));
    await act(async () => {
      firstPeek.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      secondPeek.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      await firstAdd;
    });
    expect(result.current.attachments.map((file) => file.path)).toEqual(['/tmp/spec.pdf', '/dir2/dup']);

    const sameRefGate1 = deferred<{ success: true; actualBytes: number; data: string }>();
    const sameRefGate2 = deferred<{ success: true; actualBytes: number; data: string }>();
    let sameRefCalls = 0;
    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(() => (++sameRefCalls === 1 ? sameRefGate1.promise : sameRefGate2.promise)),
    });
    const sharedFile = makeBrowserFile('dup-ref', 16, '/same/dup-ref');
    const middlePdf = makeBrowserFile('spec.pdf', 16, '/tmp/spec.pdf');
    let sameRefAdd!: Promise<void>;
    await act(async () => {
      result.current.clearFiles();
      sameRefAdd = result.current.addFiles(fileListFromInstances([sharedFile, middlePdf, sharedFile]));
    });
    expect(result.current.pendingFiles?.map((file) => file.name)).toEqual(['dup-ref', 'spec.pdf', 'dup-ref']);
    const [slot0Id, slot1Id, slot2Id] = result.current.pendingFiles!.map((file) => file.id);
    expect(new Set([slot0Id, slot1Id, slot2Id]).size).toBe(3);

    act(() => result.current.removeFile(slot0Id!));
    await act(async () => {
      sameRefGate1.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      sameRefGate2.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      await sameRefAdd;
    });
    expect(result.current.attachments.map((file) => [file.id, file.name])).toEqual([
      [slot1Id, 'spec.pdf'],
      [slot2Id, 'dup-ref'],
    ]);

    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(async () => ({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 })),
    });
    await act(async () => {
      result.current.clearFiles();
      await result.current.addFiles(fileListFromInstances([sharedFile, middlePdf, sharedFile]));
    });
    expect(result.current.attachments.map((file) => file.name)).toEqual(['dup-ref', 'spec.pdf', 'dup-ref']);
    unmount();
    clearDraft(sessionId);
  });

  it('preserves original batch order inside the original session draft after switching sessions during peek', async () => {
    const peekGate = deferred<{ success: true; actualBytes: number; data: string }>();
    Object.assign(window.electronAPI, {
      peekFileHeader: vi.fn(() => peekGate.promise),
    });

    const { result, rerender, unmount } = renderHook(
      ({ sessionId }: { sessionId: string }) => useAttachments(sessionId),
      { initialProps: { sessionId: 'order-session-a' } },
    );

    let pendingAdd!: Promise<void>;
    await act(async () => {
      pendingAdd = result.current.addFiles(fileListOf([
        { name: 'noext-a', size: 16 },
        { name: 'spec.pdf', size: 16 },
        { name: 'noext-b', size: 16 },
      ]));
    });
    expect(result.current.pendingFiles?.map((file) => file.name)).toEqual([
      'noext-a',
      'spec.pdf',
      'noext-b',
    ]);

    rerender({ sessionId: 'order-session-b' });
    await act(async () => {
      peekGate.resolve({ success: true, actualBytes: 8, data: PLAIN_TEXT_BASE64 });
      await pendingAdd;
    });

    expect(getDraft('order-session-b')?.attachments ?? []).toEqual([]);
    expect(getDraft('order-session-a')?.attachments.map((file) => file.name)).toEqual([
      'noext-a',
      'spec.pdf',
      'noext-b',
    ]);
    unmount();
    clearDraft('order-session-a');
    clearDraft('order-session-b');
  });

  it('preserves original dropped order for the kept subset under group drop count and size limits', async () => {
    const scopeKey = 'bot-group:g1:order-limits';
    const { result, unmount } = renderHook(() => {
      const attachmentState = useAttachments(scopeKey, scopeKey);
      const drop = useGroupAttachmentDrop({
        scopeKey,
        enabled: true,
        attachmentsCount: attachmentState.attachments.length,
        getAttachmentsCount: attachmentState.getAttachmentsCount,
        addFiles: attachmentState.addFiles,
        clearRejections: attachmentState.clearRejections,
      });
      return { attachmentState, drop };
    });

    const validFiles: File[] = [];
    for (let index = 0; index < BOT_GROUP_ATTACHMENTS_MAX + 2; index += 1) {
      const name = index % 4 === 0 ? `noext-${index + 1}` : `doc-${index + 1}.pdf`;
      validFiles.push(makeDropFile(name, 64));
    }
    const droppedFiles = [
      validFiles[0]!,
      makeDropFile('too-big.bin', BOT_GROUP_ATTACHMENT_MAX_BYTES + 1),
      validFiles[1]!,
      makeDropFile('zero-empty', 0),
      ...validFiles.slice(2),
    ];

    await act(async () => {
      result.current.drop.dropHandlers.onDrop(makeDropEvent(droppedFiles));
      await new Promise((resolve) => setTimeout(resolve, 0));
    });

    const expectedKeptNames = validFiles.slice(0, BOT_GROUP_ATTACHMENTS_MAX).map((file) => file.name);
    expect(result.current.attachmentState.attachments.map((file) => file.name)).toEqual(expectedKeptNames);
    unmount();
    clearDraft(scopeKey);
  });
});
