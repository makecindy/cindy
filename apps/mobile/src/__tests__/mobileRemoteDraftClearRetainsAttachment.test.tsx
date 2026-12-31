// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DurableOutboxRecord } from '@/session/durableOutbox';
import { incomingShareSlotOrder } from '@/session/mobileLocalAttachmentUpload';
import type { RemoteSerializedAttachment } from '@/session/types';
import {
  useMobileLocalAttachments,
  type UseMobileLocalAttachmentsResult,
} from '@/session/useMobileLocalAttachments';
import { useNewSessionIncomingShareDraft } from '@/session/useNewSessionIncomingShareDraft';

const runtime = vi.hoisted(() => ({
  files: new Map<string, string>(),
  retained: new Map<string, string>(),
  records: [] as DurableOutboxRecord[],
  beforeCopy: async () => {},
  sync: undefined as { onRemoteCleared: () => void } | undefined,
  sequence: 0,
}));

vi.mock('react-native', () => ({ Platform: { OS: 'android' } }));
vi.mock('react-i18next', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  useTranslation: () => ({ t: (key: string) => key }),
}));
vi.mock('expo-document-picker', () => ({ getDocumentAsync: vi.fn() }));
vi.mock('expo-image-picker', () => ({
  requestMediaLibraryPermissionsAsync: async () => ({ granted: true }),
  launchImageLibraryAsync: vi.fn(),
  VideoExportPreset: { Passthrough: 0 },
  UIImagePickerPreferredAssetRepresentationMode: { Current: 'current' },
}));
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  cacheDirectory: 'file:///cache/',
  deleteAsync: async (uri: string | readonly string[]) => {
    for (const value of typeof uri === 'string' ? [uri] : uri) runtime.files.delete(value);
  },
}));
vi.mock('@/i18n', () => ({ i18n: { t: (key: string) => key } }));
vi.mock('@/auth/authOwnerGeneration', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  getMobileAuthOwner: () => ({ accountKey: 'acct-1', generation: 1 }),
  isMobileAuthOwnerCurrent: () => true,
}));
vi.mock('@/session/newSessionAttachmentUploads', () => ({
  creationEditorAttachment: () => null,
}));
vi.mock('@/session/mobileDurableOutbox', () => ({
  getCurrentMobileOutboxRecords: () => runtime.records,
  mobileDurableOutbox: {
    add: vi.fn(async (record: DurableOutboxRecord) => {
      runtime.records.push(record);
      return record;
    }),
  },
}));
vi.mock('@/session/durableOutboxFiles', () => ({
  durableOutboxUploadUri: (record: DurableOutboxRecord, upload: { fileName: string }) =>
    `file:///outbox/${record.item.clientId}/${upload.fileName}`,
  outboxAttachmentNeedsLocalBytes: () => true,
  removeRetainedOutboxFiles: async (record: DurableOutboxRecord) => {
    for (const upload of record.uploads) {
      runtime.retained.delete(`file:///outbox/${record.item.clientId}/${upload.fileName}`);
    }
  },
  retainComposerAttachmentFile: async (_owner: string, id: string) => {
    const uri = `file:///stage/${id}`;
    runtime.files.set(uri, 'bytes');
    return uri;
  },
  retainOutboxFile: async (
    record: DurableOutboxRecord,
    slot: number,
    source: { uri: string; name: string; size: number; kind: 'image' | 'file' },
  ) => {
    await runtime.beforeCopy();
    if (!runtime.files.has(source.uri)) throw new Error('OUTBOX_FILE_COPY_FAILED');
    const upload = {
      slot,
      fileName: `slot-${slot}-${++runtime.sequence}.png`,
      name: source.name,
      size: source.size,
      kind: source.kind,
    };
    runtime.retained.set(`file:///outbox/${record.item.clientId}/${upload.fileName}`, source.uri);
    return upload;
  },
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({
  statMobileAttachmentFileSize: async () => 10,
  discardMobileUploadedAttachment: vi.fn(),
  uploadMobileAttachmentFromFile: vi.fn(),
}));
vi.mock('@/session/mobileImagePreprocess', () => ({
  preprocessMobileImageForUpload: async (input: object) => input,
}));
vi.mock('@/session/sentAttachmentThumbStore', () => ({
  getSentAttachmentThumbUri: () => null,
  registerSentAttachmentThumb: async () => undefined,
}));
vi.mock('@/session/deferredPhotoLibrary', () => ({ pickDeferredLibraryPhotos: vi.fn() }));
vi.mock('@/debug/structuredDiagnosticEvents', () => ({
  recordMediaUploadFailureDiagnostic: vi.fn(),
}));
vi.mock('@/session/useSyncedComposerDraft', () => ({
  useSyncedComposerDraft: (options: unknown) => {
    runtime.sync = options as { onRemoteCleared: () => void };
    return { hydrated: true };
  },
}));
vi.mock('@/session/useIncomingShareComposer', () => ({
  useIncomingShareComposer: () => undefined,
}));

const roots: Root[] = [];
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  runtime.files.clear();
  runtime.retained.clear();
  runtime.records = [];
  runtime.beforeCopy = async () => {};
  runtime.sync = undefined;
  runtime.sequence = 0;
});
afterEach(() => act(() => roots.splice(0).forEach((root) => root.unmount())));

function mountLocalAttachments() {
  let latest!: UseMobileLocalAttachmentsResult;
  let attachments: RemoteSerializedAttachment[] = [];
  function Harness() {
    const local = useMobileLocalAttachments({
      attachmentScopeKey: 'session-1',
      deviceId: 'device-1',
      getAccessToken: async () => 'token',
      getAttachmentCount: () => attachments.length,
      onUploaded: (attachment) => {
        attachments = local.insertUploadedAttachment(attachments, attachment);
      },
      onError: () => undefined,
      upload: async (candidate) => ({
        id: `att-${candidate.name}`,
        name: candidate.name,
        path: `cindy-oss-attach://host/${candidate.name}`,
        ext: '.png',
        size: candidate.size,
        category: 'image',
        mimeType: 'image/png',
        url: `cindy-oss-attach://host/${candidate.name}`,
      }),
    });
    latest = local;
    return null;
  }
  const root = createRoot(document.createElement('div'));
  roots.push(root);
  act(() => root.render(<Harness />));
  return { local: () => latest, attachments: () => attachments };
}

async function settle() {
  await act(async () => {
    for (let turn = 0; turn < 20; turn += 1) await Promise.resolve();
  });
}

async function uploadAttachment(composer: ReturnType<typeof mountLocalAttachments>) {
  const name = 'photo.png';
  act(() => {
    composer.local().enqueueUploads([{
      kind: 'image',
      uri: 'file:///upload/photo.png',
      name,
      size: 10,
      mimeType: 'image/png',
    }], { token: 'token' });
  });
  await settle();
  const attachment = composer.attachments()[0]!;
  expect(attachment.name).toBe(name);
  expect(composer.local().getUploadedSource(attachment.id)).toBeDefined();
  return attachment;
}

function outboxRecord(attachment: RemoteSerializedAttachment): DurableOutboxRecord {
  return {
    version: 1,
    accountId: 'acct-1',
    deviceId: 'device-1',
    createdAt: 1,
    state: 'queued',
    uploads: [],
    creation: {
      draft: { firstMessage: 'hello' } as never,
      needsHostCreation: true,
      deviceName: 'PC',
    },
    item: {
      clientId: 'client-1',
      sessionId: 'session-1',
      text: 'hello',
      attachmentSlots: [attachment],
      slotMeta: [{ kind: 'image', previewUri: null }],
      slotByLocalId: {},
      waitingIds: [],
      failedIds: [],
      agentReferences: [],
      pastedTextRanges: [],
      slashCommandRanges: [],
      quotesEncoded: false,
    },
  } as unknown as DurableOutboxRecord;
}

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => { resolve = done; });
  return { promise, resolve };
}

describe('remote draft clear during attachment retention', () => {
  it('keeps an uploaded source alive while a new-session draft copies it to the outbox', async () => {
    const composer = mountLocalAttachments();
    const attachment = await uploadAttachment(composer);
    const attachmentsRef = { current: [attachment] };
    let cleared = false;
    function NewSessionHookHarness() {
      const options = {
        selectedDeviceId: 'device-1',
        invoke: async () => undefined as never,
        connected: false,
        paused: false,
        focused: false,
        preferencesLoaded: true,
        creating: false,
        creatingRef: { current: false },
        incomingShareBatch: null,
        deviceSettled: true,
        selectDevice: () => undefined,
        firstMessageRef: { current: '' },
        firstMessageSelectionRef: { current: { start: 0, end: 0 } },
        setFirstMessage: () => undefined,
        setFirstMessageAndSelection: () => undefined,
        attachmentsRef,
        attachmentCount: 1,
        setAttachments: () => { cleared = true; },
        setAttachmentPreviews: () => undefined,
        setMediaAssetAttachments: () => undefined,
        editRecoveredDraft: () => undefined,
        voiceDictionaryLearningTrackerRef: { current: null },
        setDraft: () => undefined,
        enqueueUploads: composer.local().enqueueUploads,
        getUploadedSource: composer.local().getUploadedSource,
        releaseUploadedSources: composer.local().releaseUploadedSources,
        getPendingUploadCount: () => 0,
        onAttachmentError: () => undefined,
      };
      useNewSessionIncomingShareDraft(options);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    roots.push(root);
    act(() => root.render(<NewSessionHookHarness />));
    expect(runtime.sync).toBeDefined();

    const copyStarted = deferred();
    const copyGate = deferred();
    runtime.beforeCopy = async () => {
      copyStarted.resolve();
      await copyGate.promise;
    };
    const persist = (async () => {
      const { persistNewSessionCreationDraft } = await import('@/session/persistNewSessionCreationDraft');
      return persistNewSessionCreationDraft({
        record: outboxRecord(attachment),
        recovering: null,
        getUploadedSource: composer.local().getUploadedSource,
        isCurrent: () => true,
      });
    })();
    await copyStarted.promise;
    act(() => runtime.sync!.onRemoteCleared());
    expect(cleared).toBe(true);
    expect(attachmentsRef.current).toEqual([]);
    copyGate.resolve();
    const saved = await persist;
    expect(saved?.uploads).toHaveLength(1);
    expect(runtime.retained.size).toBe(1);
  });

  it('keeps an uploaded source alive while an existing-session draft copies it to the outbox', async () => {
    const composer = mountLocalAttachments();
    const attachment = await uploadAttachment(composer);
    const sessionSource = readFileSync('app/sessions/[sessionId].tsx', 'utf8').replace(/\r\n/g, '\n');
    const start = sessionSource.indexOf('  const syncedComposerDraft = useSyncedComposerDraft({');
    const end = sessionSource.indexOf('  syncedComposerDraftRef.current = syncedComposerDraft;', start);
    expect(start).toBeGreaterThan(0);
    expect(end).toBeGreaterThan(start);
    const block = sessionSource.slice(start, end);
    const compiled = ts.transpileModule(`
function buildExistingSessionDraft(ctx) {
  const { preserveLocalDraftOnRebind, localDeviceId, auth, deviceId, sessionId, invoke, remoteHistoryAvailable, isSharedTaskPeer, queueEditing, messageEditing, isCompanionSubpage, composerDraftHydrated, draftRef, attachmentsRef, applyRemoteSyncedDraftText, composerDocumentRef, applyComposerDocument, replaceComposerDraft, setAttachments, setAttachmentPreviews, setMediaAssetAttachments, getUploadedSource, incomingShareSlotOrder, releaseUploadedSources, useSyncedComposerDraft } = ctx;
${block}
  return syncedComposerDraft;
}
`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    const buildExistingSessionDraft = new Function(`${compiled}; return buildExistingSessionDraft;`)() as (
      ctx: Record<string, unknown>,
    ) => unknown;
    const attachmentsRef = { current: [attachment] };
    let captured: { onRemoteCleared: () => void } | undefined;
    let replaced = false;
    buildExistingSessionDraft({
      preserveLocalDraftOnRebind: false,
      localDeviceId: 'phone-1',
      auth: { deviceId: 'phone-1' },
      deviceId: 'device-1',
      sessionId: 'session-1',
      invoke: async () => undefined,
      remoteHistoryAvailable: true,
      isSharedTaskPeer: () => false,
      queueEditing: false,
      messageEditing: false,
      isCompanionSubpage: false,
      composerDraftHydrated: true,
      draftRef: { current: '' },
      attachmentsRef,
      applyRemoteSyncedDraftText: (_doc: unknown, text: string) => text,
      composerDocumentRef: { current: '' },
      applyComposerDocument: () => undefined,
      replaceComposerDraft: () => { replaced = true; },
      setAttachments: () => undefined,
      setAttachmentPreviews: () => undefined,
      setMediaAssetAttachments: () => undefined,
      getUploadedSource: composer.local().getUploadedSource,
      incomingShareSlotOrder,
      releaseUploadedSources: composer.local().releaseUploadedSources,
      useSyncedComposerDraft: (options: unknown) => {
        captured = options as { onRemoteCleared: () => void };
        return { hydrated: true };
      },
    });
    expect(captured).toBeDefined();

    const copyStarted = deferred();
    const copyGate = deferred();
    runtime.beforeCopy = async () => {
      copyStarted.resolve();
      await copyGate.promise;
    };
    const persist = (async () => {
      const { persistNewSessionCreationDraft } = await import('@/session/persistNewSessionCreationDraft');
      return persistNewSessionCreationDraft({
        record: outboxRecord(attachment),
        recovering: null,
        getUploadedSource: composer.local().getUploadedSource,
        isCurrent: () => true,
      });
    })();
    await copyStarted.promise;
    act(() => captured!.onRemoteCleared());
    expect(replaced).toBe(true);
    expect(attachmentsRef.current).toEqual([]);
    copyGate.resolve();
    const saved = await persist;
    expect(saved?.uploads).toHaveLength(1);
    expect(runtime.retained.size).toBe(1);
  });
});
