// @vitest-environment jsdom
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import { buildOutboxItem } from '@/session/sessionOutbox';
import type { RemoteSerializedAttachment } from '@/session/types';
import { useBotGroupComposerAttachments } from '@/session/useBotGroupComposerAttachments';
import {
  useMobileLocalAttachments,
  type UseMobileLocalAttachmentsResult,
} from '@/session/useMobileLocalAttachments';
import { useNewSessionIncomingShareDraft } from '@/session/useNewSessionIncomingShareDraft';

const runtime = vi.hoisted(() => ({
  platform: 'android',
  uploads: new Map<string, { resolve: () => void; reject: (error: Error) => void }>(),
  pickPhotos: vi.fn(),
  pickLibrary: vi.fn(),
  sync: undefined as any,
}));

vi.mock('react-native', () => ({
  Platform: {
    get OS() {
      return runtime.platform;
    },
  },
}));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  launchImageLibraryAsync: runtime.pickLibrary,
  VideoExportPreset: { Passthrough: 0 },
  UIImagePickerPreferredAssetRepresentationMode: { Current: 'current' },
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  deleteAsync: async () => undefined,
}));
vi.mock('@/session/deferredPhotoLibrary', () => ({
  pickDeferredLibraryPhotos: runtime.pickPhotos,
}));
vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ getAccessToken: async () => 'token' }),
}));
vi.mock('@/session/durableOutboxFiles', () => ({
  retainComposerAttachmentFile: async (_owner: string, id: string) => `file:///stage/${id}`,
}));
vi.mock('@/session/pastedImageAttachment', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  resolvePastedImageAsset: async (uri: string) => ({
    uri,
    fileName: uri.split('/').pop(),
    mimeType: 'image/png',
  }),
}));
vi.mock('@/debug/structuredDiagnosticEvents', () => ({
  recordMediaUploadFailureDiagnostic: vi.fn(),
}));
vi.mock('@/session/sentAttachmentThumbStore', () => ({
  getSentAttachmentThumbUri: () => null,
  registerSentAttachmentThumb: async () => undefined,
}));
vi.mock('@/session/mobileImagePreprocess', () => ({
  preprocessMobileImageForUpload: async (input: object) => input,
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({
  statMobileAttachmentFileSize: async () => 1000,
  discardMobileUploadedAttachment: vi.fn(),
  uploadMobileAttachmentFromFile: ({ name }: { name: string }) =>
    new Promise((resolve, reject) => {
      runtime.uploads.set(name, {
        resolve: () => resolve(attachment(name)),
        reject,
      });
    }),
}));
vi.mock('@/session/useContextSheetMediaAssets', () => ({}));
vi.mock('@/session/useSyncedComposerDraft', () => ({
  useSyncedComposerDraft: (options: unknown) => ((runtime.sync = options), { hydrated: true }),
}));
vi.mock('@/session/useIncomingShareComposer', () => ({
  useIncomingShareComposer: () => undefined,
}));

function attachment(name: string): RemoteSerializedAttachment {
  const file = {
    path: `/host/${name}`,
    ext: '.png',
    size: 1000,
    mimeType: 'image/png',
  };
  return { id: `att-${name}`, name, category: 'image', ...file };
}

const roots: Root[] = [];
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  runtime.platform = 'android';
  runtime.uploads.clear();
  runtime.pickPhotos.mockReset();
  runtime.pickLibrary.mockReset();
});
afterEach(() => act(() => roots.splice(0).forEach((root) => root.unmount())));

function render<T>(useValue: () => T): () => T {
  let value!: T;
  function Harness() {
    value = useValue();
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  act(() => root.render(<Harness />));
  return () => value;
}

function mountComposer() {
  let attachments: RemoteSerializedAttachment[] = [];
  const local: () => UseMobileLocalAttachmentsResult = render(() =>
    useMobileLocalAttachments({
      attachmentScopeKey: 'session-1',
      deviceId: 'device-1',
      getAccessToken: async () => 'token',
      getAttachmentCount: () => attachments.length,
      onUploaded: (item) => (attachments = local().insertUploadedAttachment(attachments, item)),
      onError: () => undefined,
    }),
  );
  return { local, attachments: () => attachments };
}

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
const run = (step: () => unknown) =>
  act(async () => {
    await step();
    await flush();
  });
const finish = (name: string) => run(() => runtime.uploads.get(name)!.resolve());
const names = (items: readonly { name?: string }[]) => items.map((item) => item.name);

function select(source: string, files: string[]) {
  const video = (name: string) => name.endsWith('.mp4');
  runtime.platform = source === 'ios' ? 'ios' : 'android';
  runtime.pickPhotos.mockResolvedValueOnce(
    files.map((name) => ({
      kind: 'image',
      uri: `file:///ios/${name}`,
      name,
      size: 1000,
    })),
  );
  runtime.pickLibrary.mockResolvedValueOnce({
    canceled: false,
    assets: files.map((name) => ({
      uri: `file:///lib/${name}`,
      fileName: name,
      fileSize: 1000,
      mimeType: video(name) ? 'video/mp4' : 'image/png',
      type: video(name) ? 'video' : 'image',
    })),
  });
}

async function sendOrder(composer: ReturnType<typeof mountComposer>) {
  const handoff = await composer.local().beginOutboxAttachmentHandoff();
  let pending!: Awaited<ReturnType<typeof handoff.prepare>>;
  await run(async () => (pending = await handoff.prepare()));
  const ready = composer.attachments();
  const item = buildOutboxItem({
    clientId: 'client-1',
    sessionId: 'session-1',
    text: 'send now',
    permissionModeAtSend: 'default',
    readyAttachments: ready,
    readyPreviews: ready.map(() => null),
    attachmentOrder: incomingShareSlotOrder([
      ...ready.map((entry) => composer.local().getUploadedSource(entry.id)?.incomingShareOrder),
      ...pending.map(({ source }) => source.incomingShareOrder),
    ]),
    claimedUploads: pending.map(({ localId, source }) => ({
      localId,
      kind: source.kind,
      previewUri: source.uri,
      name: source.name,
      failed: false,
    })),
  });
  act(() => handoff.release(false));
  return names(item.slotMeta);
}

describe('picked order when uploads finish out of order', () => {
  it.each([
    ['library', ['clip.mp4', 'b.png', 'c.png']],
    ['ios', ['a.png', 'b.png', 'c.png']],
    ['paste', ['p1.png', 'p2.png', 'p3.png']],
  ])('%s: holds for a send mid-upload and after a retry', async (source, files) => {
    const [first, second, third] = files as [string, string, string];
    const composer = mountComposer();
    select(source, files);
    await run(() =>
      source === 'paste'
        ? composer.local().addPastedImages(files.map((name) => `file:///paste/${name}`))
        : composer.local().addImages('library'),
    );
    if (source === 'library') {
      expect(runtime.pickLibrary).toHaveBeenLastCalledWith(
        expect.objectContaining({ orderedSelection: true }),
      );
    }
    await finish(second);
    expect(await sendOrder(composer)).toEqual(files);

    await run(() => runtime.uploads.get(first)!.reject(new Error('network error')));
    await finish(third);
    const failed = composer.local().pendingUploads.find((entry) => entry.failed)!;
    await run(() => composer.local().retryPendingUpload(failed.localId));
    await finish(first);
    expect(names(composer.attachments())).toEqual(files);
  });

  it('keeps each batch together when two picks overlap, and leaves a single pick unmarked', async () => {
    const composer = mountComposer();
    for (const batch of [['a1.png', 'a2.png'], ['b1.png', 'b2.png'], ['one.png']]) {
      select('library', batch);
      await run(() => composer.local().addImages('library'));
    }
    for (const name of ['b1.png', 'a2.png', 'a1.png', 'b2.png', 'one.png']) await finish(name);
    expect(names(composer.attachments())).toEqual(['b1.png', 'b2.png', 'a1.png', 'a2.png', 'one.png']);
    expect(composer.local().getUploadedSource('att-one.png')?.incomingShareOrder).toBeUndefined();
  });

  it('holds in the group chat composer when a message is sent mid-upload', async () => {
    const tray = render(() =>
      useBotGroupComposerAttachments({
        deviceId: 'device-1',
        onPicked: () => undefined,
      }),
    );
    select('ios', ['g1.png', 'g2.png', 'g3.png']);
    await run(() => tray().addImages('library'));
    await finish('g2.png');
    const handoff = await tray().beginOutboxAttachmentHandoff();
    let pending!: Awaited<ReturnType<typeof handoff.prepare>>;
    await run(async () => (pending = await handoff.prepare()));
    const sources = [
      ...tray().attachments.map((item) => ({
        ...tray().getUploadedSource(item.id)!,
        name: item.name,
      })),
      ...pending.map(({ source }) => source),
    ];
    const order = incomingShareSlotOrder(sources.map((source) => source.incomingShareOrder));
    expect(order.map((index) => sources[index]!.name)).toEqual(['g1.png', 'g2.png', 'g3.png']);
    act(() => handoff.release(false));
  });
});

describe('new task draft that comes back from the desktop in upload order', () => {
  it('restores the picked order and frees uploaded sources without dropping an upload', async () => {
    const composer = mountComposer();
    select('library', ['a.png', 'b.png', 'c.png', 'late.png']);
    await run(() => composer.local().addImages('library'));
    for (const name of ['c.png', 'b.png', 'a.png']) await finish(name);

    const attachmentsRef = { current: composer.attachments() };
    const setAttachments = vi.fn();
    const noop = () => undefined;
    const { enqueueUploads, getUploadedSource, releaseUploadedSources, getPendingUploadCount } =
      composer.local();
    render(() =>
      useNewSessionIncomingShareDraft({
        selectedDeviceId: '',
        invoke: () => new Promise<never>(noop),
        connected: false,
        paused: false,
        focused: false,
        preferencesLoaded: true,
        creating: false,
        creatingRef: { current: false },
        incomingShareBatch: null,
        deviceSettled: false,
        selectDevice: noop,
        firstMessageRef: { current: '' },
        firstMessageSelectionRef: { current: { start: 0, end: 0 } },
        setFirstMessage: noop,
        setFirstMessageAndSelection: noop,
        attachmentsRef,
        attachmentCount: 3,
        setAttachments,
        setAttachmentPreviews: noop,
        setMediaAssetAttachments: noop,
        editRecoveredDraft: noop,
        voiceDictionaryLearningTrackerRef: { current: null },
        setDraft: noop,
        enqueueUploads,
        getUploadedSource,
        releaseUploadedSources,
        getPendingUploadCount,
        onAttachmentError: noop,
      }),
    );

    const [a, b, c, desk] = ['a.png', 'b.png', 'c.png', 'desk.pdf'].map(attachment);
    act(() => runtime.sync.onApplyRemoteAttachments([c, desk, b, a]));
    expect(names(attachmentsRef.current)).toEqual(['a.png', 'desk.pdf', 'b.png', 'c.png']);
    expect(setAttachments).toHaveBeenLastCalledWith(attachmentsRef.current);
    const uploaded = [a!, b!, c!].map((item) => item.id);
    for (const id of uploaded) expect(composer.local().getUploadedSource(id)).toBeDefined();

    act(() => runtime.sync.onRemoteCleared());
    for (const id of uploaded) expect(composer.local().getUploadedSource(id)).toBeUndefined();
    expect(composer.local().pendingUploads.map((entry) => entry.name)).toEqual(['late.png']);
    await finish('late.png');
    expect(names(composer.attachments())).toContain('late.png');
  });
});
