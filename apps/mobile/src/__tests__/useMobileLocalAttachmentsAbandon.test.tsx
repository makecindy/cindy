// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { getMobileAuthOwner, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { revokedDevicesStore } from '@/device-link/revokedDevicesStore';
import { remoteSessionStore } from '@/session/remoteSessionStore';
import type { RemoteSerializedAttachment } from '@/session/types';
import { i18n } from '@/i18n';
import { setMobileDebugSink } from '@/debug/mobileDebugLog';
import { contextSheetMediaUploadCandidates } from '@/session/contextSheetMediaUpload';
import {
  incomingShareSlotOrder,
  type MobileLocalAttachmentUploadCandidate,
} from '@/session/mobileLocalAttachmentUpload';
import { useBotGroupComposerAttachments } from '@/session/useBotGroupComposerAttachments';
import { useComposerImageExpansion } from '@/session/useComposerImageExpansion';
import {
  useMobileLocalAttachments,
  type UseMobileLocalAttachmentsOptions,
  type UseMobileLocalAttachmentsResult,
} from '@/session/useMobileLocalAttachments';

const runtime = vi.hoisted(() => ({
  platform: 'ios',
  uploads: [] as Array<{ name: string; resolve: () => void }>,
  discarded: [] as unknown[],
  pickPhotos: vi.fn(),
  pickCamera: vi.fn(),
  pickLibrary: vi.fn(),
  pickDocument: vi.fn(),
  retain: vi.fn(async (_owner: string, id: string) => `file:///stage/${id}`),
  recordFailure: vi.fn(),
  deleteFile: vi.fn(async () => undefined),
  durablePreviewUri: null as string | null,
}));

vi.mock('react-native', () => ({ Platform: { get OS() { return runtime.platform; } } }));
vi.mock('react-i18next', async (importOriginal) => {
  const t = (key: string) => key;
  return { ...await importOriginal<typeof import('react-i18next')>(), useTranslation: () => ({ t }) };
});
vi.mock('expo-document-picker', () => ({ getDocumentAsync: runtime.pickDocument }));
vi.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  requestCameraPermissionsAsync: async () => ({ granted: true }),
  launchCameraAsync: runtime.pickCamera,
  launchImageLibraryAsync: runtime.pickLibrary,
  VideoExportPreset: { Passthrough: 0 },
  UIImagePickerPreferredAssetRepresentationMode: { Current: 'current' },
}));
vi.mock('@/session/deferredPhotoLibrary', () => ({ pickDeferredLibraryPhotos: runtime.pickPhotos }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ getAccessToken: async () => 'token' }) }));
vi.mock('@/session/useContextSheetMediaAssets', () => ({
  resolveContextSheetMediaAssetForUpload: async (asset: { filename: string }) => ({
    uri: `file:///photos/${asset.filename}`, filename: asset.filename, width: 10, height: 10, optimized: true,
  }),
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  deleteAsync: runtime.deleteFile,
}));
vi.mock('@/session/durableOutboxFiles', () => ({
  retainComposerAttachmentFile: runtime.retain,
}));
vi.mock('@/debug/structuredDiagnosticEvents', () => ({ recordMediaUploadFailureDiagnostic: runtime.recordFailure }));
vi.mock('@/session/sentAttachmentThumbStore', () => ({
  getSentAttachmentThumbUri: () => runtime.durablePreviewUri,
  registerSentAttachmentThumb: async () => undefined,
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({
  statMobileAttachmentFileSize: async () => 1000,
  discardMobileUploadedAttachment: (attachment: unknown) => { runtime.discarded.push(attachment); },
  uploadMobileAttachmentFromFile: (candidate: { name: string }) => new Promise((resolve) => {
    runtime.uploads.push({
      name: candidate.name,
      resolve: () => resolve({
        id: `att-${candidate.name}`,
        name: candidate.name,
        path: `cindy-oss-attach://key/${candidate.name}`,
        ext: '.png',
        size: 1000,
        category: 'image',
        mimeType: 'image/png',
      }),
    });
  }),
}));

let root: Root;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  runtime.platform = 'ios';
  runtime.uploads = [];
  runtime.discarded = [];
  runtime.pickPhotos.mockReset();
  runtime.pickCamera.mockReset();
  runtime.pickLibrary.mockReset();
  runtime.pickDocument.mockReset();
  runtime.retain.mockReset();
  runtime.recordFailure.mockReset();
  runtime.deleteFile.mockReset();
  runtime.deleteFile.mockResolvedValue(undefined);
  runtime.durablePreviewUri = null;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

function mount(
  scopeKey: string,
  upload?: UseMobileLocalAttachmentsOptions['upload'],
  draft?: Pick<UseMobileLocalAttachmentsOptions, 'deviceId' | 'draftOwner' | 'keepUploadsOnLeave' | 'deferCompletedUploads'>,
) {
  const options: UseMobileLocalAttachmentsOptions = {
    ...draft,
    upload,
    attachmentScopeKey: scopeKey,
    getAccessToken: async () => 'token',
    getAttachmentCount: () => 0,
    onUploaded: vi.fn(),
    onError: vi.fn(),
    onPicked: vi.fn(),
    onPickerSettled: vi.fn(),
  };
  const results: UseMobileLocalAttachmentsResult[] = [];
  let expansion!: ReturnType<typeof useComposerImageExpansion>;
  function Harness({ scope }: { scope: string }) {
    const local = useMobileLocalAttachments({ ...options, attachmentScopeKey: scope });
    results.push(local);
    expansion = useComposerImageExpansion(
      local.pendingUploads.filter((item) => item.kind === 'image').length + local.pastePlaceholderCount,
      local.imageSelectionRevision,
    );
    return null;
  }
  act(() => root.render(<Harness scope={scopeKey} />));
  return {
    options,
    first: results[0],
    latest: () => results.at(-1)!,
    expansion: () => expansion,
    rerender: (scope: string) => act(() => root.render(<Harness scope={scope} />)),
  };
}

const imageCandidate = (name: string, onAbandoned: () => void): MobileLocalAttachmentUploadCandidate => ({
  kind: 'image',
  uri: `file:///cache/annotation-burned/${name}`,
  name,
  size: 1000,
  mimeType: 'image/png',
  onAbandoned,
});
const flush = () => new Promise((resolve) => { setTimeout(resolve, 0); });

describe('useMobileLocalAttachments abandonment on scope change', () => {
  it.each(['paste', 'upload'])('reports %s input synchronously before React commits the tray', async kind => {
    const harness = mount('session-a');
    expect(harness.first.hasAttachmentInput()).toBe(false);
    act(() => {
      if (kind === 'paste') harness.first.beginPastePlaceholders(1);
      else harness.first.enqueueUploads([imageCandidate('a.png', vi.fn())], { token: 'token' });
      expect(harness.first.hasAttachmentInput()).toBe(true);
    });
    act(() => harness.first.discardAllPendingUploadsForScopeChange());
    expect(harness.first.hasAttachmentInput()).toBe(false);
  });

  it('reopens for a new selection during completion but not for paste materialization or retry', async () => {
    const harness = mount('session-a');
    act(() => harness.latest().enqueueUploads([imageCandidate('first.png', vi.fn())], { token: 'token' }));
    await act(async () => { await flush(); });
    expect(harness.expansion().active).toBe(true);
    act(() => harness.expansion().collapse());
    await act(async () => {
      runtime.uploads[0].resolve();
      await harness.latest().waitForPendingUploads();
      harness.latest().enqueueUploads([imageCandidate('next.png', vi.fn())], { token: 'token' });
      await flush();
    });
    expect(harness.latest().pendingUploads).toHaveLength(1);
    expect(harness.expansion().active).toBe(true);
    act(() => harness.expansion().collapse());
    act(() => harness.latest().beginPastePlaceholders(1));
    expect(harness.expansion().active).toBe(true);
    act(() => harness.expansion().collapse());
    harness.options.getAccessToken = () => new Promise(() => {});
    harness.rerender('session-a');
    await act(async () => { await harness.latest().addPastedImages(['file:///cache/paste.png']); });
    expect(harness.latest().pastePlaceholderCount).toBe(0);
    expect(harness.expansion().active).toBe(false);
    act(() => harness.latest().beginPastePlaceholders(1));
    expect(harness.expansion().active).toBe(true);
    act(() => harness.expansion().collapse());
    act(() => {
      harness.latest().failPastePlaceholders();
      harness.latest().beginPastePlaceholders(1);
    });
    expect(harness.expansion().active).toBe(true);
    act(() => harness.latest().failPastePlaceholders());
    act(() => harness.expansion().collapse());
    await act(async () => { await harness.latest().addPastedImages(['file:///cache/direct.png']); });
    expect(harness.expansion().active).toBe(true);
    act(() => harness.latest().discardAllPendingUploads());
    await act(async () => {
      harness.latest().enqueueUploads([imageCandidate('failed.png', vi.fn())], { token: Promise.resolve(null) });
      await harness.latest().waitForPendingUploads();
    });
    expect(harness.latest().pendingUploads[0].failed).toBe(true);
    act(() => harness.expansion().collapse());
    act(() => harness.latest().retryPendingUpload(harness.latest().pendingUploads[0].localId));
    expect(harness.latest().pendingUploads[0].failed).toBeFalsy();
    expect(harness.expansion().active).toBe(false);
  });

  it('keeps upload identity resolvable after source cleanup and releases it with the attachment', async () => {
    const harness = mount('session-a');
    runtime.durablePreviewUri = 'file:///durable/pasted.png';
    let localId = '';
    let attachmentAtCleanup: string | undefined;
    let deliveriesAtCleanup = 0;
    const cleanup = vi.fn(async () => {
      attachmentAtCleanup = harness.latest().getUploadedAttachmentId(localId);
      deliveriesAtCleanup = vi.mocked(harness.options.onUploaded).mock.calls.length;
    });
    act(() => harness.first.enqueueUploads([{
      ...imageCandidate('pasted.png', vi.fn()), cleanupLocalUris: cleanup,
    }], { token: 'token' }));
    await act(async () => { await flush(); });
    localId = harness.latest().pendingUploads[0].localId;
    expect(harness.latest().getUploadedAttachmentId(localId)).toBeUndefined();
    await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
    expect(cleanup).toHaveBeenCalledOnce();
    expect(attachmentAtCleanup).toBe('att-pasted.png');
    expect(deliveriesAtCleanup).toBe(1);
    expect(harness.options.onUploaded).toHaveBeenCalledWith(
      expect.objectContaining({ id: 'att-pasted.png' }),
      expect.objectContaining({ uri: 'file:///durable/pasted.png' }), localId,
    );
    expect(harness.latest().pendingUploads).toEqual([]);
    expect(harness.latest().getUploadedAttachmentId(localId)).toBe('att-pasted.png');
    act(() => harness.latest().releaseUploadedSources(['att-pasted.png']));
    expect(harness.latest().getUploadedAttachmentId(localId)).toBeUndefined();
  });

  it('tells attachments added after a voice recording starts apart from the ones already in the composer', async () => {
    const harness = mount('session-a');
    let attachments: RemoteSerializedAttachment[] = [];
    vi.mocked(harness.options.onUploaded).mockImplementation((attachment) => { attachments = [...attachments, attachment]; });
    act(() => harness.latest().enqueueUploads([imageCandidate('first.png', vi.fn())], { token: 'token' }));
    await act(async () => { await flush(); });
    const watch = () => harness.latest().watchForNewAttachments(() => attachments);

    const duringUpload = watch();
    await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
    expect(attachments.map(({ id }) => id)).toEqual(['att-first.png']);
    expect(duringUpload()).toBe(false);

    const afterUpload = watch();
    attachments = attachments.map((item) => ({ ...item, path: '/host/first.png' }));
    expect(afterUpload()).toBe(false);

    act(() => harness.latest().beginPastePlaceholders(1));
    expect(afterUpload()).toBe(true);
    const duringPaste = watch();
    await act(async () => { await harness.latest().addPastedImages(['file:///cache/paste.png']); });
    expect(duringPaste()).toBe(true);
    act(() => harness.latest().enqueueUploads([imageCandidate('next.png', vi.fn())], { token: 'token' }));
    expect(duringPaste()).toBe(true);

    act(() => harness.latest().discardAllPendingUploads());
    attachments = [];
    expect(duringPaste()).toBe(false);
  });

  it('still sees an attachment added during speech after an earlier paste placeholder fails', async () => {
    const harness = mount('session-a');
    act(() => harness.latest().beginPastePlaceholders(1));
    const watch = harness.latest().watchForNewAttachments(() => []);
    expect(watch()).toBe(false);

    act(() => harness.latest().enqueueUploads([imageCandidate('late.png', vi.fn())], { token: 'token' }));
    act(() => harness.latest().failPastePlaceholders());
    expect(harness.latest().hasPastePlaceholders()).toBe(false);
    expect(watch()).toBe(true);
  });

  it('treats a paste that lands during speech as new even when its placeholder already timed out', async () => {
    vi.useFakeTimers();
    try {
      const harness = mount('session-a');
      act(() => harness.latest().beginPastePlaceholders(1));
      const watch = harness.latest().watchForNewAttachments(() => []);
      act(() => { vi.advanceTimersByTime(61_000); });
      expect(harness.latest().hasPastePlaceholders()).toBe(false);
      await act(async () => { await harness.latest().addPastedImages(['file:///cache/late-paste.png']); });
      expect(watch()).toBe(true);
    } finally {
      vi.useRealTimers();
    }
  });

  it('puts selected photos in the tray and closes the context panel before their originals load', async () => {
    const harness = mount('session-a');
    runtime.pickPhotos.mockResolvedValue([{
      ...imageCandidate('cloud.jpg', vi.fn()),
      uri: 'data:image/jpeg;base64,preview',
      resolve: () => new Promise(() => {}),
    }]);
    await act(async () => { await harness.first.addImages('library'); });
    expect(harness.latest().pendingUploads).toHaveLength(1);
    expect(harness.latest().pendingUploads[0].previewUri).toBe('data:image/jpeg;base64,preview');
    expect(harness.options.onPicked).toHaveBeenCalledOnce();
    expect(runtime.uploads).toHaveLength(0);
  });

  it.each(['library', 'camera', 'document', 'error', 'selected'])('settles %s after releasing the picker and handing off any upload', async source => {
    const harness = mount('session-a');
    const states: boolean[] = [];
    vi.mocked(harness.options.onPickerSettled!).mockImplementation(() => states.push(harness.first.hasAttachmentInput()));
    runtime.pickPhotos.mockResolvedValue([]);
    runtime.pickCamera.mockResolvedValue({ canceled: true, assets: null });
    if (source === 'error') runtime.pickDocument.mockRejectedValue(new Error('cancelled'));
    else runtime.pickDocument.mockResolvedValue(source === 'selected'
      ? { canceled: false, assets: [{ uri: 'file:///file.pdf', name: 'file.pdf', size: 5 }] }
      : { canceled: true, assets: null });
    await act(async () => {
      if (source === 'camera' || source === 'library') await harness.first.addImages(source);
      else await harness.first.addDocument();
    });
    expect(states).toEqual([source === 'selected']);
  });

  it('maps local picker copy failures to readable copy without exposing sandbox paths', async () => {
    const harness = mount('session-a');
    runtime.pickDocument.mockRejectedValue(Object.assign(
      new Error('[E_FILE_NOT_COPIED] Could not copy file at file:///private/var/mobile/Containers/Data/Application/abc/tmp/report.xlsx to file:///cache/device-link-upload-1'),
      { code: 'E_FILE_NOT_COPIED' },
    ));
    await act(async () => { await harness.first.addDocument(); });
    const [message] = vi.mocked(harness.options.onError).mock.calls.at(-1)!;
    expect(message).toBe('composer.upload.copyFailed');
    expect(message).not.toContain('/private/var');
  });

  it('maps local upload copy failures to readable copy while keeping the failed upload retryable', async () => {
    const failingUpload = vi.fn<NonNullable<UseMobileLocalAttachmentsOptions['upload']>>(async () => {
      throw Object.assign(new Error('OUTBOX_FILE_COPY_FAILED'), { code: 'OUTBOX_FILE_COPY_FAILED' });
    });
    const harness = mount('session-a', failingUpload);
    runtime.pickDocument.mockResolvedValue({ canceled: false, assets: [{ uri: 'file:///file.xlsx', name: 'file.xlsx', size: 120 }] });
    await act(async () => {
      await harness.first.addDocument();
      await harness.latest().waitForPendingUploads();
    });
    expect(harness.options.onError).toHaveBeenLastCalledWith(i18n.t('composer.upload.copyFailed'), expect.objectContaining({ uploadLocalId: expect.any(String) }));
    expect(vi.mocked(harness.options.onError).mock.calls.at(-1)![0]).not.toContain('OUTBOX_FILE_COPY_FAILED');
    expect(harness.latest().pendingUploads).toEqual([expect.objectContaining({ name: 'file.xlsx', failed: true })]);
  });

  it.each(['library', 'camera', 'document', 'fallback-library'] as const)('reports %s input before a slot exists and ignores late selections after scope exit', async source => {
    const harness = mount('session-a');
    let finish!: (value: unknown) => void;
    const picker = source === 'library' ? runtime.pickPhotos : source === 'camera' ? runtime.pickCamera
      : source === 'fallback-library' ? runtime.pickLibrary : runtime.pickDocument;
    if (source === 'fallback-library') runtime.pickPhotos.mockResolvedValue(null);
    picker.mockReturnValue(new Promise((resolve) => { finish = resolve; }));
    let picking!: Promise<void>;
    await act(async () => { picking = source === 'document' ? harness.first.addDocument()
      : harness.first.addImages(source === 'fallback-library' ? 'library' : source); });
    expect(harness.first.getPendingUploadCount()).toBe(0);
    expect(harness.first.hasAttachmentInput()).toBe(true);
    act(() => harness.first.discardAllPendingUploadsForScopeChange());
    expect(harness.first.hasAttachmentInput()).toBe(false);
    const abandoned = vi.fn();
    await act(async () => {
      finish(source === 'library' ? [imageCandidate('late.jpg', abandoned)] : {
        canceled: false, assets: [{ uri: 'file:///late.jpg', name: 'late.jpg', fileName: 'late.jpg' }],
      });
      await picking;
    });
    if (source === 'library') expect(abandoned).toHaveBeenCalledOnce();
    expect(harness.latest().pendingUploads).toEqual([]);
    expect(harness.options.onPickerSettled).not.toHaveBeenCalled();
    expect(harness.options.onPicked).not.toHaveBeenCalled();
    expect(runtime.uploads).toHaveLength(0);
  });

  it.each(['ios', 'android'])('uploads a mixed photo, MOV and MP4 selection through the legacy fallback on %s', async platform => {
    runtime.platform = platform;
    runtime.pickPhotos.mockResolvedValue(null);
    const upload = vi.fn<NonNullable<UseMobileLocalAttachmentsOptions['upload']>>(async (candidate) => ({ ...candidate, id: candidate.name, path: 'peer-ref', category: 'file', ext: '.mov', mimeType: candidate.mimeType ?? 'application/octet-stream' }));
    const harness = mount('session-a', upload);
    runtime.pickLibrary.mockResolvedValue({ canceled: false, assets: [
      { type: 'video', uri: 'file:///library/clip.mov', fileName: 'original.MOV', mimeType: 'video/quicktime', fileSize: null },
      { type: 'video', uri: 'file:///library/clip.mp4', fileName: null, mimeType: 'video/mp4', fileSize: 2000 },
      { type: 'image', uri: 'file:///library/still.png', fileName: 'still.png', mimeType: 'image/png', fileSize: 1000, width: 32, height: 32 },
    ] });
    await act(async () => {
      await harness.first.addImages('library');
      expect(harness.latest().hasAttachmentInput()).toBe(true);
      expect(await harness.latest().waitForPendingUploads()).toEqual({ failedCount: 0, abandoned: false });
    });
    expect(runtime.pickLibrary).toHaveBeenCalledWith(expect.objectContaining({
      mediaTypes: ['images', 'videos'], allowsMultipleSelection: true, selectionLimit: 20,
      videoExportPreset: 0, preferredAssetRepresentationMode: 'current',
    }));
    expect(upload.mock.calls.map(([candidate, uri]) => [candidate.name, candidate.size, candidate.mimeType, uri])).toEqual(expect.arrayContaining([
      ['original.MOV', 1000, 'video/quicktime', 'file:///library/clip.mov'],
      ['clip.mp4', 2000, 'video/mp4', 'file:///library/clip.mp4'],
      ['still.png', 1000, 'image/png', 'file:///library/still.png'],
    ]));
    expect(harness.options.onUploaded).toHaveBeenCalledTimes(3);
    expect(harness.options.onUploaded).toHaveBeenCalledWith(expect.any(Object), expect.objectContaining({ kind: 'file', name: 'original.MOV' }), expect.any(String));
    expect(harness.options.onError).not.toHaveBeenCalledWith(expect.any(String), expect.anything());
    if (platform === 'android') expect(runtime.pickPhotos).not.toHaveBeenCalled();
  });

  it('limits video selection to the remaining slots shared with files and images', async () => {
    const harness = mount('session-a');
    runtime.pickPhotos.mockResolvedValue(null);
    harness.options.getAttachmentCount = () => 19;
    harness.rerender('session-a');
    runtime.pickLibrary.mockResolvedValue({ canceled: false, assets: [
      { type: 'video', uri: 'file:///clip.mov', fileName: 'clip.mov', fileSize: 1000 },
      { type: 'video', uri: 'file:///extra.mp4', fileName: 'extra.mp4', fileSize: 1000 },
    ] });
    await act(async () => { await harness.first.addImages('library'); });
    expect(runtime.pickLibrary).toHaveBeenCalledWith(expect.objectContaining({ selectionLimit: 1 }));
    expect(harness.latest().pendingUploads.map(item => item.name)).toEqual(['clip.mov']);
    await act(async () => { await harness.latest().addImages('library'); });
    expect(runtime.pickLibrary).toHaveBeenCalledOnce();
    expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.maxAttachments');
  });

  it('keeps a failed video in the existing retry queue and handles picker cancellation', async () => {
    const attachment: RemoteSerializedAttachment = { id: 'clip', name: 'clip.mov', path: 'peer-ref',
      ext: '.mov', size: 1000, category: 'file', mimeType: 'video/quicktime' };
    const upload = vi.fn().mockRejectedValueOnce(new Error('offline')).mockResolvedValue(attachment);
    const harness = mount('session-a', upload);
    runtime.pickPhotos.mockResolvedValue(null);
    runtime.pickLibrary.mockResolvedValueOnce({ canceled: true, assets: null });
    await act(async () => { await harness.first.addImages('library'); });
    expect(harness.first.hasAttachmentInput()).toBe(false);
    expect(upload).not.toHaveBeenCalled();
    runtime.pickLibrary.mockResolvedValueOnce({ canceled: false, assets: [
      { type: 'video', uri: 'file:///clip.mov', fileName: 'clip.mov', fileSize: 1000, mimeType: 'video/quicktime' },
    ] });
    await act(async () => {
      await harness.first.addImages('library');
      expect(await harness.latest().waitForPendingUploads()).toEqual({ failedCount: 1, abandoned: false });
    });
    expect(harness.latest().pendingUploads).toHaveLength(1);
    await act(async () => {
      harness.latest().retryPendingUpload(harness.latest().pendingUploads[0].localId);
      expect(await harness.latest().waitForPendingUploads()).toEqual({ failedCount: 0, abandoned: false });
    });
    expect(harness.options.onUploaded).toHaveBeenCalledWith(attachment, expect.objectContaining({ kind: 'file' }), expect.any(String));
  });

  it('uses a supplied direct transport while retaining the same picker queue and delivery', async () => {
    const attachment = { id: 'server-media', name: 'report.pdf', path: '', ext: 'pdf', size: 1000,
      category: 'file' as const, mimeType: 'application/pdf' };
    const upload = vi.fn(async () => attachment);
    const harness = mount('direct-group', upload);
    act(() => harness.first.enqueueUploads([{ kind: 'file', uri: 'file:///picked', name: 'report.pdf', size: 1000,
      mimeType: 'application/pdf' }], { token: 'token' }));
    await act(async () => { await flush(); });
    expect(upload).toHaveBeenCalledWith(expect.objectContaining({ name: 'report.pdf', size: 1000 }),
      'file:///picked', expect.objectContaining({ token: 'token', signal: expect.any(AbortSignal) }));
    expect(runtime.uploads).toHaveLength(0);
    expect(harness.options.onUploaded).toHaveBeenCalledWith(attachment, expect.any(Object), expect.any(String));
  });
  it('abandons a candidate enqueued from a stale scope without starting an upload', async () => {
    const harness = mount('session-a');
    act(() => harness.first.discardAllPendingUploadsForScopeChange());
    const abandoned = vi.fn();
    act(() => harness.first.enqueueUploads([imageCandidate('late.png', abandoned)], { token: 'token' }));
    await flush();
    expect(abandoned).toHaveBeenCalledTimes(1);
    expect(runtime.uploads).toHaveLength(0);
  });

  it('tells a send waiting on uploads that the composer left', async () => {
    const harness = mount('session-a');
    act(() => harness.first.enqueueUploads([imageCandidate('a.png', vi.fn())], { token: 'token' }));
    await act(async () => { await flush(); });
    const waiting = harness.latest().waitForPendingUploads();
    act(() => root.render(null));
    await expect(waiting).resolves.toEqual({ failedCount: 0, abandoned: true });
  });

  it('abandons exactly once when an upload finishes after the composer scope moved on', async () => {
    const harness = mount('session-a');
    const abandoned = vi.fn();
    act(() => harness.first.enqueueUploads([imageCandidate('a.png', abandoned)], { token: 'token' }));
    await act(async () => { await flush(); });
    expect(runtime.uploads.map((u) => u.name)).toEqual(['a.png']);
    harness.rerender('session-b');
    await act(async () => {
      runtime.uploads[0].resolve();
      await flush();
      await flush();
    });
    expect(harness.options.onUploaded).not.toHaveBeenCalled();
    expect(runtime.discarded).toHaveLength(1);
    expect(abandoned).toHaveBeenCalledTimes(1);
  });
});

it('restores share source order when concurrent uploads complete in reverse order', async () => {
  const harness = mount('session-a');
  let attachments: RemoteSerializedAttachment[] = [];
  vi.mocked(harness.options.onUploaded).mockImplementation(attachment => {
    attachments = harness.latest().insertUploadedAttachment(attachments, attachment);
  });
  act(() => harness.first.enqueueUploads(['first.pdf', 'second.pdf'].map((name, index) => ({
    kind: 'file', uri: `file:///share/${name}`, name, size: 1000,
    incomingShareOrder: { batchId: 'batch', index },
  })), { token: 'token' }));
  await act(async () => { await flush(); });
  expect(runtime.uploads).toHaveLength(2);
  await act(async () => { runtime.uploads[1].resolve(); await flush(); });
  expect(attachments.map(item => item.name)).toEqual(['second.pdf']);
  await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
  expect(attachments.map(item => item.name)).toEqual(['first.pdf', 'second.pdf']);
});

describe('recent photos added together', () => {
  const photo = (name: string) => ({ id: name, uri: `ph://${name}`, filename: `${name}.jpg` }) as never;
  const finish = (name: string) => runtime.uploads.find((upload) => upload.name === `${name}.jpg`)!.resolve();

  it('return to the picked order in the task and new-task composers', async () => {
    const harness = mount('session-a');
    let attachments: RemoteSerializedAttachment[] = [];
    vi.mocked(harness.options.onUploaded).mockImplementation((attachment) => {
      attachments = harness.latest().insertUploadedAttachment(attachments, attachment);
    });
    act(() => harness.first.enqueueUploads(
      contextSheetMediaUploadCandidates([photo('first'), photo('second')]), { token: 'token' }));
    await act(async () => { await flush(); });
    expect(runtime.uploads).toHaveLength(2);
    await act(async () => { finish('second'); await flush(); });
    expect(attachments.map((item) => item.name)).toEqual(['second.jpg']);
    await act(async () => { finish('first'); await harness.latest().waitForPendingUploads(); });
    expect(attachments.map((item) => item.name)).toEqual(['first.jpg', 'second.jpg']);
  });

  it('return to the picked order in the group composer, after what was already attached', async () => {
    let tray!: ReturnType<typeof useBotGroupComposerAttachments>;
    function Harness() {
      tray = useBotGroupComposerAttachments({ deviceId: 'device-1', onPicked: () => undefined });
      return null;
    }
    act(() => root.render(<Harness />));
    act(() => tray.toggleMediaAsset(photo('earlier')));
    await act(async () => { await flush(); });
    await act(async () => { finish('earlier'); await tray.waitForPendingUploads(); });
    act(() => { tray.armMediaTap(); tray.addMediaAssets([photo('first'), photo('second')]); });
    await act(async () => { await flush(); });
    await act(async () => { finish('second'); await flush(); });
    expect(tray.attachments.map((item) => item.name)).toEqual(['earlier.jpg', 'second.jpg']);
    await act(async () => { finish('first'); await tray.waitForPendingUploads(); });
    expect(tray.attachments.map((item) => item.name)).toEqual(['earlier.jpg', 'first.jpg', 'second.jpg']);
  });
});

it('cleans a shared file only after staging takes ownership, retaining failed originals for retry', async () => {
  const harness = mount('session-a');
  const cleanup = vi.fn(async () => {
    expect(harness.latest().getUploadedSource('att-report.pdf')?.uri).toBe('file:///stage/att-report.pdf');
    expect(harness.options.onUploaded).toHaveBeenCalledOnce();
  });
  act(() => harness.first.enqueueUploads([{
    kind: 'file', uri: 'file:///share/report.pdf', name: 'report.pdf', size: 1000, cleanupLocalUris: cleanup,
  }], { token: Promise.resolve(null) }));
  await act(async () => { await harness.latest().waitForPendingUploads(); });
  expect(cleanup).not.toHaveBeenCalled();
  const localId = harness.latest().pendingUploads[0].localId;
  act(() => harness.latest().retryPendingUpload(localId));
  await act(async () => { await flush(); });
  await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
  expect(cleanup).toHaveBeenCalledExactlyOnceWith(['file:///share/report.pdf']);
});

it('links document picker time to the ready card and starts a separate trace on retry', async () => {
  const harness = mount('session-a');
  const sink = vi.fn();
  setMobileDebugSink(sink);
  vi.useFakeTimers();
  try {
    runtime.pickDocument.mockImplementation(async () => {
      vi.advanceTimersByTime(17);
      return { canceled: false, assets: [{ uri: 'file:///cache/DocumentPicker/test.mp4', name: 'test.mp4', size: 1000 }] };
    });
    runtime.retain.mockImplementationOnce(async () => { vi.advanceTimersByTime(5); throw new Error('copy'); });
    await act(async () => { await harness.first.addDocument(); });
    await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
    await act(async () => { harness.latest().retryPendingUpload(harness.latest().pendingUploads[0].localId); });
    await act(async () => { runtime.uploads[1].resolve(); await harness.latest().waitForPendingUploads(); });
    expect(sink).toHaveBeenCalledWith('debug', 'files', ['attachment picker', { trace: expect.any(Number), ms: 17 }]);
    const events = sink.mock.calls.map(([, , args]) => args);
    const trace = events.find(([name]) => name === 'attachment picker')[1].trace;
    expect(events).toContainEqual(['attachment failed', expect.objectContaining({ trace, totalMs: 5 })]);
    expect(events).toContainEqual(['attachment ready', expect.objectContaining({ trace: expect.any(Number), totalMs: 0 })]);
    expect(events.find(([name]) => name === 'attachment ready')[1].trace).not.toBe(trace);
  } finally {
    vi.useRealTimers();
    setMobileDebugSink(undefined);
  }
});

it.each(['retry', 'remove'])('keeps a failed document recoverable after a native copy error (%s)', async action => {
  const harness = mount('session-a');
  const uri = 'file:///cache/DocumentPicker/sheet.xlsx';
  const error = new Error(Array(10).fill(`Could not copy ${uri} to file:///outbox-attachment-stage/report`).join('\n'));
  runtime.pickDocument.mockResolvedValue({ canceled: false, assets: [{ uri, name: 'sheet.xlsx', size: 1000 }] });
  runtime.retain.mockRejectedValueOnce(error);
  await act(async () => { await harness.first.addDocument(); await flush(); });
  expect(harness.options.onPicked).toHaveBeenCalledOnce();
  await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
  const [failed] = harness.latest().pendingUploads;
  expect(failed.failed).toBe(true);
  expect(harness.options.onUploaded).not.toHaveBeenCalled();
  expect(runtime.discarded).toHaveLength(1);
  expect(runtime.recordFailure).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ error, stage: 'composer' }));
  expect(harness.options.onError).toHaveBeenLastCalledWith(
    i18n.t('composer.upload.copyFailed'), { uploadLocalId: failed.localId },
  );
  if (action === 'retry') {
    await act(async () => { harness.latest().retryPendingUpload(failed.localId); await flush(); });
    expect(harness.options.onError).toHaveBeenLastCalledWith(null);
    await act(async () => { runtime.uploads[1].resolve(); await harness.latest().waitForPendingUploads(); });
    expect(harness.options.onUploaded).toHaveBeenCalledOnce();
    expect(harness.latest().getUploadedSource('att-sheet.xlsx')?.uri).toBe('file:///stage/att-sheet.xlsx');
  } else {
    act(() => harness.latest().removePendingUpload(failed.localId));
    expect(harness.options.onUploaded).not.toHaveBeenCalled();
  }
  expect(harness.latest().pendingUploads).toHaveLength(0);
});

it('does not present a copy error when the document picker is cancelled', async () => {
  const harness = mount('session-a');
  runtime.pickDocument.mockResolvedValue({ canceled: true, assets: null });
  await act(async () => { await harness.first.addDocument(); });
  expect(harness.options.onPicked).not.toHaveBeenCalled();
  expect(harness.options.onError).toHaveBeenCalledExactlyOnceWith(null);
  expect(runtime.uploads).toHaveLength(0);
  expect(runtime.recordFailure).not.toHaveBeenCalled();
});

it.each([
  ['E_FILE_NOT_COPIED', 'composer.upload.copyFailed'],
  [undefined, 'composer.upload.noFileRead'],
] as const)('keeps document picker paths out of the composer and reports the original failure (%s)', async (code, message) => {
  const harness = mount('session-a');
  const error = Object.assign(new Error('file:///cache/DocumentPicker/private.xlsx'), { code });
  runtime.pickDocument.mockRejectedValueOnce(error);
  await act(async () => { await harness.first.addDocument(); });
  expect(harness.options.onError).toHaveBeenLastCalledWith(message);
  expect(runtime.recordFailure).toHaveBeenCalledExactlyOnceWith({ error, uploadKind: 'file', stage: 'composer', at: { phase: 'source' } });
  expect(harness.latest().pendingUploads).toHaveLength(0);
});

it.each(['library', 'camera'] as const)('keeps image picker paths out of the composer and reports the original failure (%s)', async source => {
  const harness = mount('session-a');
  const error = Object.assign(
    new Error("Failed to read a file 'file:///data/user/0/app/cache/ImagePicker/private.jpg'"),
    { code: 'ERR_FAILED_TO_READ_FILE' },
  );
  if (source === 'library') {
    runtime.pickPhotos.mockResolvedValue(null);
    runtime.pickLibrary.mockRejectedValueOnce(error);
  } else {
    runtime.pickCamera.mockRejectedValueOnce(error);
  }
  await act(async () => { await harness.first.addImages(source); });
  expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.noFileRead');
  expect(runtime.recordFailure).toHaveBeenCalledExactlyOnceWith({ error, uploadKind: 'image', stage: 'composer', at: { phase: 'source' } });
  expect(harness.latest().pendingUploads).toHaveLength(0);
});

it('maps image picker copy failures without dropping localized picker errors', async () => {
  const harness = mount('session-a');
  runtime.pickPhotos.mockResolvedValue(null);
  const copyError = Object.assign(
    new Error("Failed to write a file 'file:///cache/ImagePicker/private.jpg'"),
    { code: 'E_FILE_NOT_COPIED' },
  );
  runtime.pickLibrary.mockRejectedValueOnce(copyError);
  await act(async () => { await harness.first.addImages('library'); });
  expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.copyFailed');
  expect(runtime.recordFailure).toHaveBeenCalledExactlyOnceWith({ error: copyError, uploadKind: 'image', stage: 'composer', at: { phase: 'source' } });
  runtime.recordFailure.mockReset();
  runtime.pickLibrary.mockRejectedValueOnce(new Error(i18n.t('composer.upload.noImageRead')));
  await act(async () => { await harness.first.addImages('library'); });
  expect(harness.options.onError).toHaveBeenLastCalledWith(i18n.t('composer.upload.noImageRead'));
  expect(runtime.recordFailure).not.toHaveBeenCalled();
});

it('reports an interrupted peer upload with user-facing copy instead of the internal code', async () => {
  const harness = mount('session-a', async () => {
    throw new Error('FILE_PEER_CANCELLED');
  });
  act(() => harness.latest().enqueueUploads([{
    kind: 'file', uri: 'file:///share/report.pdf', name: 'report.pdf', size: 1000,
  }], { token: 'token' }));
  await act(async () => { await harness.latest().waitForPendingUploads(); });
  expect(harness.options.onError).toHaveBeenCalledWith(
    i18n.t('composer.upload.interrupted'), { uploadLocalId: expect.any(String) },
  );
  expect(i18n.t('composer.upload.interrupted')).not.toContain('FILE_PEER');
  expect(harness.latest().pendingUploads).toHaveLength(1);
  expect(harness.latest().pendingUploads[0].failed).toBe(true);
});

it('keeps the pipeline sign-in prompt instead of collapsing it to generic copy', async () => {
  const harness = mount('session-a');
  act(() => harness.latest().enqueueUploads([{
    kind: 'file', uri: 'file:///share/report.pdf', name: 'report.pdf', size: 1000,
  }], { token: Promise.resolve(null) }));
  await act(async () => { await harness.latest().waitForPendingUploads(); });
  const signInPrompt = i18n.t('composer.upload.sessionExpiredFile');
  expect(signInPrompt).not.toBe(i18n.t('deviceLink.remoteError.unclassified'));
  expect(harness.options.onError).toHaveBeenCalledWith(
    signInPrompt, { uploadLocalId: expect.any(String) },
  );
});

describe('pasted images arriving while a picker is open', () => {
  it.each(['library', 'document'] as const)('enqueues slow-pasted images without dropping them or unlocking the open %s picker', async (source) => {
    const harness = mount('session-a');
    let finishPicker!: (value: unknown) => void;
    const picker = source === 'library' ? runtime.pickPhotos : runtime.pickDocument;
    picker.mockReturnValue(new Promise((resolve) => { finishPicker = resolve; }));

    act(() => harness.first.beginPastePlaceholders(1));
    let picking!: Promise<void>;
    await act(async () => {
      picking = source === 'library' ? harness.latest().addImages('library') : harness.latest().addDocument();
    });
    expect(picker).toHaveBeenCalledOnce();

    const pastedUri = 'file:///cache/cindy-composer-paste-slow.png';
    await act(async () => {
      await harness.latest().addPastedImages([pastedUri]);
      await flush();
    });

    expect(harness.latest().pastePlaceholderCount).toBe(0);
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['pasted-image-1.png']);
    expect(runtime.deleteFile).not.toHaveBeenCalledWith(pastedUri, expect.anything());

    await act(async () => {
      runtime.uploads[0].resolve();
      await harness.latest().waitForPendingUploads();
    });
    expect(harness.options.onUploaded).toHaveBeenCalledOnce();
    expect(harness.latest().hasAttachmentInput()).toBe(true);
    await act(async () => {
      await (source === 'library' ? harness.latest().addImages('library') : harness.latest().addDocument());
    });
    expect(picker).toHaveBeenCalledOnce();

    await act(async () => {
      finishPicker(source === 'library'
        ? [imageCandidate('picked.jpg', vi.fn())]
        : { canceled: false, assets: [{ uri: 'file:///docs/spec.pdf', name: 'spec.pdf', size: 1000 }] });
      await picking;
    });
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual([
      source === 'library' ? 'picked.jpg' : 'spec.pdf',
    ]);
  });

  it('re-checks live remaining slots and reports maxAttachments on both full and partial truncation after a concurrent paste', async () => {
    const harness = mount('session-a');
    harness.options.getAttachmentCount = () => 18;
    harness.rerender('session-a');
    let finishPicker!: (value: unknown) => void;
    runtime.pickPhotos.mockReturnValue(new Promise((resolve) => { finishPicker = resolve; }));

    let picking!: Promise<void>;
    await act(async () => { picking = harness.latest().addImages('library'); });
    await act(async () => {
      await harness.latest().addPastedImages(['file:///cache/cindy-composer-paste-one.png']);
    });
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['pasted-image-1.png']);

    const keptAbandoned = vi.fn();
    const overflowAbandoned = vi.fn();
    await act(async () => {
      finishPicker([imageCandidate('kept.jpg', keptAbandoned), imageCandidate('overflow.jpg', overflowAbandoned)]);
      await picking;
    });
    expect(keptAbandoned).not.toHaveBeenCalled();
    expect(overflowAbandoned).toHaveBeenCalledOnce();
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['pasted-image-1.png', 'kept.jpg']);
    expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.maxAttachments');
  });
});

describe('rejected native picker copies', () => {
  it.each(['document', 'library', 'camera'] as const)('cleans %s cache copies when the last slot is filled, but preserves source URIs', async (source) => {
    runtime.platform = 'android';
    const harness = mount('session-a');
    harness.options.getAttachmentCount = () => 19;
    harness.rerender('session-a');
    const picker = source === 'document' ? runtime.pickDocument : source === 'camera' ? runtime.pickCamera : runtime.pickLibrary;
    let finishPicker!: (value: unknown) => void;
    picker.mockReturnValue(new Promise((resolve) => { finishPicker = resolve; }));
    let picking!: Promise<void>;
    await act(async () => { picking = source === 'document' ? harness.latest().addDocument() : harness.latest().addImages(source); });
    await act(async () => { await harness.latest().addPastedImages(['file:///cache/cindy-composer-paste-one.png']); });
    const directory = source === 'document' ? 'DocumentPicker' : 'ImagePicker';
    const uri = `file:///cache/${directory}/rejected.png`;
    await act(async () => {
      finishPicker({ canceled: false, assets: [
        { uri, name: 'rejected.png', fileName: 'rejected.png', size: 1000 },
        { uri: 'file:///docs/original.png', name: 'original.png' },
        { uri: 'content://photos/original', name: 'original.png' },
        ...['', '../outside.png', '%2e%2e%2foutside.png'].map((leaf) => ({
          uri: `file:///cache/${directory}/${leaf}`, name: 'unowned.png',
        })),
      ] });
      await picking;
    });
    expect(runtime.deleteFile).toHaveBeenCalledExactlyOnceWith(uri, { idempotent: true });
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['pasted-image-1.png']);
    expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.maxAttachments');
    expect(harness.options.onPicked).not.toHaveBeenCalled();
  });

  it.each(['document', 'library'] as const)('cleans late %s results after changing attachment scope', async (source) => {
    runtime.platform = 'android';
    const harness = mount('session-a');
    const picker = source === 'document' ? runtime.pickDocument : runtime.pickLibrary;
    let finishPicker!: (value: unknown) => void;
    picker.mockReturnValue(new Promise((resolve) => { finishPicker = resolve; }));
    let picking!: Promise<void>;
    await act(async () => { picking = source === 'document' ? harness.latest().addDocument() : harness.latest().addImages(source); });
    harness.rerender('session-b');
    const uri = `file:///cache/${source === 'document' ? 'DocumentPicker' : 'ImagePicker'}/late.png`;
    await act(async () => {
      finishPicker({ canceled: false, assets: [{ uri, name: 'late.png', fileName: 'late.png', size: 1000 }] });
      await picking;
    });
    expect(runtime.deleteFile).toHaveBeenCalledExactlyOnceWith(uri, { idempotent: true });
    expect(harness.latest().pendingUploads).toEqual([]);
    expect(harness.options.onPicked).not.toHaveBeenCalled();
  });

  it('cleans only overflow library copies, keeping the accepted preview alive', async () => {
    runtime.platform = 'android';
    const harness = mount('session-a');
    harness.options.getAttachmentCount = () => 18;
    harness.rerender('session-a');
    let finishPicker!: (value: unknown) => void;
    runtime.pickLibrary.mockReturnValue(new Promise((resolve) => { finishPicker = resolve; }));
    let picking!: Promise<void>;
    await act(async () => { picking = harness.latest().addImages('library'); });
    await act(async () => { await harness.latest().addPastedImages(['file:///cache/cindy-composer-paste-one.png']); });
    await act(async () => {
      finishPicker({ canceled: false, assets: ['kept', 'overflow'].map((name) => ({
        uri: `file:///cache/ImagePicker/${name}.jpg`, fileName: `${name}.jpg`, fileSize: 1000,
      })) });
      await picking;
    });
    expect(runtime.deleteFile).toHaveBeenCalledExactlyOnceWith('file:///cache/ImagePicker/overflow.jpg', { idempotent: true });
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['pasted-image-1.png', 'kept.jpg']);
  });
});

it('releases deferred candidate.cleanupLocalUris when preview is dropped or on unmount without deleting unowned URIs directly', async () => {
  const harness = mount('session-a');
  const cleanupReleased = vi.fn(async () => undefined);
  const cleanupUnmounted = vi.fn(async () => undefined);
  act(() => harness.first.enqueueUploads([
    {
      kind: 'image',
      uri: 'file:///photos/dropped.png',
      name: 'dropped.png',
      size: 1000,
      mimeType: 'image/png',
      cleanupLocalUris: cleanupReleased,
    },
    {
      kind: 'image',
      uri: 'file:///photos/original.png',
      name: 'original.png',
      size: 1000,
      mimeType: 'image/png',
      cleanupLocalUris: cleanupUnmounted,
    },
  ], { token: 'token' }));
  await act(async () => { await flush(); });
  await act(async () => {
    runtime.uploads[0].resolve();
    runtime.uploads[1].resolve();
    await harness.latest().waitForPendingUploads();
  });
  expect(cleanupReleased).not.toHaveBeenCalled();
  expect(cleanupUnmounted).not.toHaveBeenCalled();

  act(() => harness.latest().releaseUploadedSources(['att-dropped.png']));
  expect(cleanupReleased).toHaveBeenCalledExactlyOnceWith(['file:///photos/dropped.png']);
  expect(cleanupUnmounted).not.toHaveBeenCalled();

  act(() => root.unmount());
  expect(cleanupReleased).toHaveBeenCalledOnce();
  expect(cleanupUnmounted).toHaveBeenCalledExactlyOnceWith(['file:///photos/original.png']);
  expect(runtime.deleteFile).not.toHaveBeenCalledWith('file:///photos/dropped.png', expect.anything());
  expect(runtime.deleteFile).not.toHaveBeenCalledWith('file:///photos/original.png', expect.anything());
});

describe('unsent uploads across conversation navigation', () => {
  const source: MobileLocalAttachmentUploadCandidate = {
    kind: 'file', name: 'plan.pdf', size: 1000, uri: 'file:///cache/plan.pdf',
  };
  const open = (
    sessionId = 'a',
    upload?: UseMobileLocalAttachmentsOptions['upload'],
    keep = true,
    deviceId = 'desktop',
  ) => mount(sessionId, upload, {
    draftOwner: getMobileAuthOwner(), deviceId, keepUploadsOnLeave: () => keep,
  });
  const leave = () => act(() => root.render(null));
  const pick = async (harness: ReturnType<typeof mount>, candidate = source) => {
    await act(async () => {
      harness.latest().enqueueUploads([candidate], { token: 'token' });
      await flush();
    });
  };
  beforeEach(() => setMobileAuthOwner('test-draft'));
  afterEach(() => {
    leave();
    setMobileAuthOwner(null);
    revokedDevicesStore.clearAll();
    vi.useRealTimers();
  });

  it('continues progress away from the original conversation and reattaches to the same transfer', async () => {
    const transfer = Promise.withResolvers<RemoteSerializedAttachment>();
    const upload = vi.fn<NonNullable<UseMobileLocalAttachmentsOptions['upload']>>((_candidate, _uri, opts) => {
      opts.onProgress?.(240, 1000);
      return transfer.promise;
    });
    const first = open('a', upload);
    await pick(first);
    const pending = first.latest().pendingUploads[0];
    expect(pending.progress).toEqual({ loaded: 240, total: 1000 });
    leave();
    const other = open('b');
    upload.mock.calls[0][2].onProgress?.(570, 1000);
    expect(other.latest().pendingUploads).toEqual([]);
    leave();
    expect(open('a', undefined, true, 'another-desktop').latest().pendingUploads).toEqual([]);
    leave();
    const back = open('a', upload);
    expect(back.latest().pendingUploads).toEqual([{ ...pending, progress: { loaded: 570, total: 1000 } }]);
    expect(upload.mock.calls[0][2].signal?.aborted).toBe(false);
    await act(async () => {
      transfer.resolve({
        id: 'plan', name: source.name, size: source.size, category: 'file', ext: 'pdf',
        path: 'peer:plan', mimeType: 'application/pdf',
      });
      await back.latest().waitForPendingUploads();
    });
    expect(upload).toHaveBeenCalledOnce();
    expect(first.options.onUploaded).not.toHaveBeenCalled();
    expect(back.options.onUploaded).toHaveBeenCalledOnce();
  });

  it('delivers only files completed while away, exactly once', async () => {
    const first = open();
    await pick(first);
    await act(async () => {
      runtime.uploads[0].resolve();
      await first.latest().waitForPendingUploads();
    });
    const abandoned = vi.fn();
    await pick(first, { ...source, name: 'second.pdf', uri: 'file:///cache/second.pdf', onAbandoned: abandoned });
    leave();
    runtime.uploads[1].resolve();
    await flush();
    expect(first.options.onUploaded).toHaveBeenCalledOnce();
    const back = open();
    expect(back.options.onUploaded).toHaveBeenCalledOnce();
    expect(back.options.onUploaded).toHaveBeenCalledWith(
      expect.objectContaining({ name: 'second.pdf' }), expect.any(Object), expect.any(String),
    );
    leave();
    expect(open().options.onUploaded).not.toHaveBeenCalled();
    expect(abandoned).not.toHaveBeenCalled();
  });

  it('delivers to the current composer when navigation overlaps the local file copy', async () => {
    const copy = Promise.withResolvers<string>();
    runtime.retain.mockReturnValueOnce(copy.promise);
    const first = open();
    await pick(first);
    await act(async () => { runtime.uploads[0].resolve(); await flush(); });
    expect(runtime.retain).toHaveBeenCalledOnce();
    leave();
    const back = open();
    await act(async () => {
      copy.resolve('file:///stage/plan.pdf');
      await back.latest().waitForPendingUploads();
    });
    expect(first.options.onUploaded).not.toHaveBeenCalled();
    expect(back.options.onUploaded).toHaveBeenCalledOnce();
    expect(back.latest().getUploadedSource('att-plan.pdf')?.uri).toBe('file:///stage/plan.pdf');
  });

  it('keeps completed uploads through another switch before the draft is ready', async () => {
    const first = open();
    await pick(first);
    leave();
    runtime.uploads[0].resolve();
    await flush();

    let ready = false;
    const openBeforeDraft = () => mount('a', undefined, {
      draftOwner: getMobileAuthOwner(), deviceId: 'desktop',
      keepUploadsOnLeave: () => true, deferCompletedUploads: () => !ready,
    });
    const beforeDraft = openBeforeDraft();
    expect(beforeDraft.options.onUploaded).not.toHaveBeenCalled();
    leave();
    const reopened = openBeforeDraft();
    expect(reopened.options.onUploaded).not.toHaveBeenCalled();
    ready = true;
    act(() => { reopened.latest().deliverCompletedUploads(); });
    act(() => { reopened.latest().deliverCompletedUploads(); });
    expect(reopened.options.onUploaded).toHaveBeenCalledOnce();
    expect(reopened.latest().getUploadedSource('att-plan.pdf')).toBeDefined();
    expect(runtime.discarded).toEqual([]);
  });

  it('keeps a transferred draft source through navigation and an outbox copy', async () => {
    const first = open();
    await pick(first);
    await act(async () => { runtime.uploads[0].resolve(); await first.latest().waitForPendingUploads(); });
    const id = 'att-plan.pdf';
    const staged = first.latest().takeUploadedSource(id)!;
    expect(staged.candidate.uri).toBe('file:///stage/att-plan.pdf');
    expect(first.latest().getUploadedSource(id)).toBeUndefined();
    first.latest().releaseUploadedSources([id]);
    leave();
    await flush();
    expect(runtime.deleteFile).not.toHaveBeenCalledWith(staged.candidate.uri, { idempotent: true });
    const releaseCopy = staged.retain();
    staged.release();
    expect(runtime.deleteFile).not.toHaveBeenCalledWith(staged.candidate.uri, { idempotent: true });
    releaseCopy();
    expect(runtime.deleteFile).toHaveBeenCalledWith(staged.candidate.uri, { idempotent: true });
  });

  it('retains incomingShareOrder after preupload handoff and staged byte release', async () => {
    const first = open();
    const batchId = 'share-batch-1';
    await act(async () => {
      first.latest().enqueueUploads([
        {
          ...source, kind: 'image', name: 'first.png', uri: 'file:///picker/first.png',
          mimeType: 'image/png', incomingShareOrder: { batchId, index: 0 },
        },
        {
          ...source, kind: 'image', name: 'second.png', uri: 'file:///picker/second.png',
          mimeType: 'image/png', incomingShareOrder: { batchId, index: 1 },
        },
      ], { token: 'token-1' });
    });
    await act(async () => { runtime.uploads[1].resolve(); await flush(); });
    const laterId = 'att-second.png';
    const staged = first.latest().takeUploadedSource(laterId)!;
    expect(staged).toBeDefined();
    staged.release();
    expect(first.latest().getUploadedSource(laterId)).toBeUndefined();
    expect(first.latest().getUploadedIncomingShareOrder(laterId)).toEqual({ batchId, index: 1 });
    const pendingOrder = first.latest().getUploadPreview()[0]?.incomingShareOrder;
    expect(pendingOrder).toEqual({ batchId, index: 0 });
    expect(incomingShareSlotOrder([
      first.latest().getUploadedIncomingShareOrder(laterId),
      pendingOrder,
    ])).toEqual([1, 0]);
    first.latest().releaseUploadedSources([laterId]);
    expect(first.latest().getUploadedIncomingShareOrder(laterId)).toBeUndefined();
  });

  it.each(['editing', 'logout', 'revoke', 'archived', 'deleted'])('abandons the transfer on %s', async mode => {
    const abandoned = vi.fn();
    const first = open('a', undefined, mode !== 'editing');
    await pick(first, { ...source, onAbandoned: abandoned });
    leave();
    if (mode === 'archived' || mode === 'deleted') {
      remoteSessionStore.applySessionPatch('desktop', 'a', { status: mode });
    }
    if (mode === 'logout') {
      setMobileAuthOwner(null);
      setMobileAuthOwner('test-draft');
    }
    if (mode === 'revoke') {
      revokedDevicesStore.markRevoked('desktop');
      revokedDevicesStore.clearRevoked('desktop');
    }
    runtime.uploads[0].resolve();
    await flush();
    expect(abandoned).toHaveBeenCalledOnce();
    const back = open();
    expect(back.latest().pendingUploads).toEqual([]);
    expect(back.options.onUploaded).not.toHaveBeenCalled();
    expect(runtime.discarded).toHaveLength(1);
  });

  it('expires an undelivered file after five minutes idle, excluding time spent uploading', async () => {
    const first = open();
    await pick(first);
    vi.useFakeTimers();
    leave();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    runtime.uploads[0].resolve();
    await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
    expect(runtime.discarded).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2);
    expect(runtime.discarded).toEqual([expect.objectContaining({ name: source.name })]);
    expect(runtime.deleteFile).toHaveBeenCalledWith('file:///stage/att-plan.pdf', { idempotent: true });
    expect(open().options.onUploaded).not.toHaveBeenCalled();
  });

  it.each(['expiry', 'logout'])('abandons each completed but undelivered annotation once on %s', async mode => {
    const first = open();
    const failedCleanup = vi.fn(() => { throw new Error('cleanup failed'); });
    const abandoned = vi.fn();
    await pick(first, imageCandidate('first.png', failedCleanup));
    await pick(first, imageCandidate('second.png', abandoned));
    vi.useFakeTimers();
    leave();
    for (const upload of runtime.uploads) upload.resolve();
    await vi.advanceTimersByTimeAsync(0);
    expect(first.options.onUploaded).not.toHaveBeenCalled();
    expect(abandoned).not.toHaveBeenCalled();
    if (mode === 'logout') setMobileAuthOwner(null);
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(failedCleanup).toHaveBeenCalledOnce();
    expect(abandoned).toHaveBeenCalledOnce();
    expect(runtime.discarded).toHaveLength(mode === 'logout' ? 0 : 2);
    expect(runtime.deleteFile).toHaveBeenCalledWith('file:///stage/att-second.png', { idempotent: true });
  });

  it('abandons a detached upload once if logout interrupts controller delivery', async () => {
    const first = open();
    const abandoned = vi.fn();
    await pick(first, {
      ...source,
      cleanupLocalUris: async () => setMobileAuthOwner(null),
      onAbandoned: abandoned,
    });
    leave();
    runtime.uploads[0].resolve();
    await flush();
    expect(first.options.onUploaded).not.toHaveBeenCalled();
    expect(abandoned).toHaveBeenCalledOnce();
  });

  it.each([true, false])('only drops the stay-in-conversation warning when uploads persist (%s)', async keep => {
    const first = open('a', async () => { throw new Error('FILE_PEER_CANCELLED'); }, keep);
    await pick(first);
    const failed = first.latest().pendingUploads[0];
    expect(failed.failed).toBe(true);
    expect(first.options.onError).toHaveBeenCalledWith(
      keep ? i18n.t('composer.attachments.uploadFailed', { name: source.name }) : i18n.t('composer.upload.interrupted'),
      { uploadLocalId: failed.localId },
    );
  });
});
