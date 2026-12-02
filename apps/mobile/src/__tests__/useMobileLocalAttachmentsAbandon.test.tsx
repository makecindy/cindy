// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { RemoteSerializedAttachment } from '@/session/types';
import { i18n } from '@/i18n';
import { contextSheetMediaUploadCandidates } from '@/session/contextSheetMediaUpload';
import type { MobileLocalAttachmentUploadCandidate } from '@/session/mobileLocalAttachmentUpload';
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
  // The photo library hands back a local file that is already optimized.
  resolveContextSheetMediaAssetForUpload: async (asset: { filename: string }) => ({
    uri: `file:///photos/${asset.filename}`, filename: asset.filename, width: 10, height: 10, optimized: true,
  }),
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  deleteAsync: runtime.deleteFile,
}));
vi.mock('@/session/durableOutboxFiles', () => ({
  retainComposerAttachmentFile: async (_owner: string, id: string) => `file:///stage/${id}`,
}));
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
  runtime.deleteFile.mockReset();
  runtime.deleteFile.mockResolvedValue(undefined);
  runtime.durablePreviewUri = null;
  root = createRoot(document.createElement('div'));
});
afterEach(() => act(() => root.unmount()));

function mount(scopeKey: string, upload?: UseMobileLocalAttachmentsOptions['upload']) {
  const options: UseMobileLocalAttachmentsOptions = {
    upload,
    attachmentScopeKey: scopeKey,
    getAccessToken: async () => 'token',
    getAttachmentCount: () => 0,
    onUploaded: vi.fn(),
    onError: vi.fn(),
    onPicked: vi.fn(),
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

  // PR #6291: unit integration through the real selection/upload and expansion
  // hooks. Count-only tests miss a completion and addition in the same render.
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
    // Keep this upload at the token boundary, without native file conversion.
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
    // Direct paste (without a loading event) is a new selection as well.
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

  // PR #6291: the real upload hook must publish the local-id handoff before
  // reclaiming a pasted source. Tray-only tests cannot prove this ordering.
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
    if (source === 'document') expect(runtime.deleteFile).toHaveBeenCalledWith('file:///late.jpg', { idempotent: true });
    expect(harness.latest().pendingUploads).toEqual([]);
    expect(harness.options.onPicked).not.toHaveBeenCalled();
    expect(runtime.uploads).toHaveLength(0);
  });

  // unit integration: the real hook must carry library videos into the existing
  // file queue. Existing picker tests cover only images and document-provider files.
  it.each(['ios', 'android'])('uploads a mixed photo, MOV and MP4 selection through the legacy fallback on %s', async platform => {
    runtime.platform = platform;
    runtime.pickPhotos.mockResolvedValue(null);
    const upload = vi.fn<NonNullable<UseMobileLocalAttachmentsOptions['upload']>>(async (candidate) => ({ ...candidate, id: candidate.name, path: 'peer-ref', category: 'file', ext: '.mov', mimeType: candidate.mimeType ?? 'application/octet-stream' }));
    const harness = mount('session-a', upload);
    // Unknown picker size must be resolved through the existing file stat path.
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

  // Leaving the new-task page mid-upload used to send the message without its image:
  // unmount discards the upload, which does not count as a failure.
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
    // 作用域换到另一个任务,但旧任务没有被显式丢弃(防御性代际闸路径)。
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

// PR #10729 review (P1): recent photos picked together and added with the sheet's bottom button
// upload two at a time, so the tray followed upload completion instead of the picked order.
// The share case above covers the pipeline with hand-written order; these run what the three
// composers really enqueue. Minimal failing input: two photos, the second upload finishes first.
// Unit tier, real upload pipeline with the transport faked.
describe('recent photos added together', () => {
  const photo = (name: string) => ({ id: name, uri: `ph://${name}`, filename: `${name}.jpg` }) as never;
  const finish = (name: string) => runtime.uploads.find((upload) => upload.name === `${name}.jpg`)!.resolve();

  it('return to the picked order in the task and new-task composers', async () => {
    const harness = mount('session-a');
    let attachments: RemoteSerializedAttachment[] = [];
    // Both pages keep their list with insertUploadedAttachment.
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
    // A single tap first: a later batch must not be sorted in front of it.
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

// 锁屏 / 切走 App / 离开任务会让直连上传以 FILE_PEER_* 内部码失败。界面必须拿到可操作
// 的一句话,而不是下划线常量;文案 key 由 i18n 目录提供(此文件按惯例把 t mock 成 key)。
it('reports an interrupted peer upload with user-facing copy instead of the internal code', async () => {
  const harness = mount('session-a', async () => {
    throw new Error('FILE_PEER_CANCELLED');
  });
  act(() => harness.latest().enqueueUploads([{
    kind: 'file', uri: 'file:///share/report.pdf', name: 'report.pdf', size: 1000,
  }], { token: 'token' }));
  await act(async () => { await harness.latest().waitForPendingUploads(); });
  // 文案来自 locale 目录(t 在本文件 mock 成 key,但 hook 走 i18n 实例取真值)。
  expect(harness.options.onError).toHaveBeenCalledWith(
    i18n.t('composer.upload.interrupted'), { uploadLocalId: expect.any(String) },
  );
  expect(i18n.t('composer.upload.interrupted')).not.toContain('FILE_PEER');
  // 失败卡仍留在托盘,重试 / 删除入口不因换文案而消失。
  expect(harness.latest().pendingUploads).toHaveLength(1);
  expect(harness.latest().pendingUploads[0].failed).toBe(true);
});

// 取不到 token 时上传管线自己已经抛了「登录已过期,请重新登录后再上传附件」。这条文案
// 必须原样到界面:换成通用的「操作没完成」会让用户以为等等再试就好,而实际需要重新登录。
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

// DocumentPicker multi-select: real addDocument hook entry; covers multi-file batch order under
// concurrent uploads, remaining-slot cap + cache cleanup, and partial/all unreadable selections.
describe('addDocument multi-select', () => {
  it('picks multiple files and restores selected order when concurrent uploads finish out of order', async () => {
    const harness = mount('session-a');
    let attachments: RemoteSerializedAttachment[] = [];
    vi.mocked(harness.options.onUploaded).mockImplementation((attachment) => {
      attachments = harness.latest().insertUploadedAttachment(attachments, attachment);
    });
    runtime.pickDocument.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: 'file:///cache/first.pdf', name: 'first.pdf', size: 2048, mimeType: 'application/pdf' },
        { uri: 'file:///cache/second.txt', name: 'second.txt', size: 128, mimeType: 'text/plain' },
      ],
    });
    await act(async () => {
      await harness.first.addDocument();
      await flush();
    });
    expect(runtime.pickDocument).toHaveBeenCalledWith({ copyToCacheDirectory: true, multiple: true });
    expect(harness.options.onPicked).toHaveBeenCalledOnce();
    expect(harness.options.onError).toHaveBeenLastCalledWith(null);
    expect(runtime.uploads.map((upload) => upload.name)).toEqual(['first.pdf', 'second.txt']);
    await act(async () => { runtime.uploads[1].resolve(); await flush(); });
    expect(attachments.map((item) => item.name)).toEqual(['second.txt']);
    await act(async () => { runtime.uploads[0].resolve(); await harness.latest().waitForPendingUploads(); });
    expect(attachments.map((item) => item.name)).toEqual(['first.pdf', 'second.txt']);
  });

  it('caps document selection to remaining slots, drops excess cache copies, and disables multi-select at 1 slot', async () => {
    const harness = mount('session-a');
    harness.options.getAttachmentCount = () => 19;
    harness.rerender('session-a');
    runtime.pickDocument.mockResolvedValue({
      canceled: false,
      assets: [
        { uri: 'file:///cache/keep.pdf', name: 'keep.pdf', size: 512, mimeType: 'application/pdf' },
        { uri: 'file:///cache/overflow.pdf', name: 'overflow.pdf', size: 512, mimeType: 'application/pdf' },
      ],
    });
    await act(async () => { await harness.first.addDocument(); });
    expect(runtime.pickDocument).toHaveBeenCalledWith({ copyToCacheDirectory: true, multiple: false });
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['keep.pdf']);
    expect(runtime.deleteFile).toHaveBeenCalledWith('file:///cache/overflow.pdf', { idempotent: true });
    expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.maxAttachments');
    expect(harness.options.onPicked).toHaveBeenCalledOnce();
  });

  it('reports unreadable assets while still enqueuing valid files from the same batch', async () => {
    const harness = mount('session-a');
    runtime.pickDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [{ uri: 'file:///cache/nameless', name: '   ', size: 10 }],
    });
    await act(async () => { await harness.first.addDocument(); });
    expect(harness.latest().pendingUploads).toEqual([]);
    expect(harness.options.onPicked).not.toHaveBeenCalled();
    expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.noFileRead');
    expect(runtime.deleteFile).toHaveBeenCalledWith('file:///cache/nameless', { idempotent: true });

    runtime.deleteFile.mockClear();
    runtime.pickDocument.mockResolvedValueOnce({
      canceled: false,
      assets: [
        { uri: 'file:///cache/broken', name: '', size: 10 },
        { uri: 'file:///cache/valid.pdf', name: 'valid.pdf', size: 256, mimeType: 'application/pdf' },
      ],
    });
    await act(async () => { await harness.latest().addDocument(); });
    expect(harness.latest().pendingUploads.map((item) => item.name)).toEqual(['valid.pdf']);
    expect(runtime.deleteFile).toHaveBeenCalledWith('file:///cache/broken', { idempotent: true });
    expect(harness.options.onError).toHaveBeenLastCalledWith('composer.upload.noFileRead');
    expect(harness.options.onPicked).toHaveBeenCalledOnce();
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
  // Without a durable preview replacement, cleanup waits until releaseUploadedSources or unmount.
  expect(cleanupReleased).not.toHaveBeenCalled();
  expect(cleanupUnmounted).not.toHaveBeenCalled();

  // BotGroup forget / composer remove or send releases the uploaded source before unmount.
  act(() => harness.latest().releaseUploadedSources(['att-dropped.png']));
  expect(cleanupReleased).toHaveBeenCalledExactlyOnceWith(['file:///photos/dropped.png']);
  expect(cleanupUnmounted).not.toHaveBeenCalled();

  act(() => root.unmount());
  expect(cleanupReleased).toHaveBeenCalledOnce();
  expect(cleanupUnmounted).toHaveBeenCalledExactlyOnceWith(['file:///photos/original.png']);
  // Candidate's unowned photo URIs must never be deleted directly via FileSystem.deleteAsync.
  expect(runtime.deleteFile).not.toHaveBeenCalledWith('file:///photos/dropped.png', expect.anything());
  expect(runtime.deleteFile).not.toHaveBeenCalledWith('file:///photos/original.png', expect.anything());
});
