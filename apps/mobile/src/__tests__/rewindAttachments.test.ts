// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import * as FileSystem from 'expo-file-system/legacy';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import ts from 'typescript';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ComposerDraftAttachment } from '@cindy/device-link';
import { subscribeRemoteComposerDraftChanged } from '@/device-link/DeviceLinkContext';
import type { RemoteInvoke } from '@/device-link/mobileMakerTransport';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent, setMobileAuthOwner } from '@/auth/authOwnerGeneration';
import { buildMobileUploadedAttachment } from '@/session/attachments';
import { mergeMessageEditDraft } from '@/session/messageEdit';
import {
  hasSyncedComposerDraft, resetSyncedComposerDraftStoreForTest, readSyncedComposerDraft, readSyncedComposerDraftSync,
  captureReplacementDraft, hasStashedRewindAttachments, localDraftAttachment, removeCachedRewindAttachments, retireDraftUploads,
} from '@/session/syncedComposerDraftStore';
import { mobileDurableOutbox } from '@/session/mobileDurableOutbox';
import { DURABLE_OUTBOX_PREFIX, persistDurableUploadResult, type DurableOutboxRecord } from '@/session/durableOutbox';
import { initializeOutboxFiles, retainComposerUploads, durableOutboxUploadUri } from '@/session/durableOutboxFiles';
import { claimDraftUpload, initializeDraftUploads } from '@/session/rewindDraftUploads';
import * as syncedDraft from '@/session/useSyncedComposerDraft';
import {
  composerDocumentFromSerializedMessage, composerDocumentHasContent, composerDocumentProjectedText, composerDocumentsEqual,
  emptyComposerDocument, normalizeComposerDocument, resolveComposerDraftSyncAction, serializeComposerDocument, textComposerDocument,
} from '@/session/composerDocument';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { buildMediaPayload } from '@/session/messagePayload';
import { ComposerAttachmentPreview } from '@/session/ComposerAttachmentPreview';
import { resolveMobileRemoteMedia } from '@/session/remoteMedia';
import { canAnnotateImageMime } from '@/session/imageAnnotationModel';
import type { MobileMessageGalleryImage } from '@/session/messageGallery';
import { buildQueuedMessageForEngine } from '@/session/inputProjection';
import { buildOutboxItem, outboxItemAttachments } from '@/session/sessionOutbox';
import * as rewind from '@/session/rewindPreview';
import * as rewindSource from '@/session/rewindAttachmentSource';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';

const { resetUseSyncedComposerDraftForTest, retirePendingComposerDraft, useRemoteDraftImagePreviews, useSyncedComposerDraft } = syncedDraft;
const bytes = vi.hoisted(() => new Map<string, string>());
vi.mock('expo-file-system', () => {
  class File {
    uri: string;
    constructor(...parts: string[]) { this.uri = parts.join('/'); }
    get name() { return this.uri.split('/').at(-1); }
    get exists() { return bytes.has(this.uri); }
    get size() { return bytes.get(this.uri)?.length; }
    delete() { bytes.delete(this.uri); }
    moveSync(target: File) {
      bytes.set(target.uri, bytes.get(this.uri)!);
      this.delete();
    }
  }
  class Directory {
    uri: string;
    constructor(...parts: string[]) { this.uri = parts.join('/'); }
    exists = true;
    create() {}
    list() { return [...bytes.keys()].filter(uri => uri.startsWith(this.uri + '/')).map(uri => new File(uri)); }
  }
  return { File, Directory, Paths: { document: 'file:///docs' } };
});
vi.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///docs/',
  makeDirectoryAsync: async () => {},
  getInfoAsync: async (uri: string) => ({
    exists: bytes.has(uri) || [...bytes.keys()].some(key => key.startsWith(uri)), size: bytes.get(uri)?.length, isDirectory: uri.endsWith('/'),
  }),
  readDirectoryAsync: async (uri: string) => [...new Set([...bytes.keys()].filter(key => key.startsWith(uri))
    .map(key => decodeURIComponent(key.slice(uri.length).split('/')[0])))],
  copyAsync: async ({ from, to }: { from: string; to: string }) => {
    if (!bytes.has(from)) throw new Error('source missing');
    bytes.set(to, bytes.get(from)!);
  },
  deleteAsync: async (uri: string) => { bytes.delete(uri); },
}));
vi.mock('@/session/mobileAttachmentUpload', () => ({ discardMobileUploadedAttachment: vi.fn() }));
const failAdd = vi.hoisted(() => ({ current: false }));
const disk = vi.hoisted(() => new Map<string, string>());
const readItem = vi.hoisted(() => vi.fn(async (key: string) => disk.get(key) ?? null));
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getAllKeys: async () => [...disk.keys()],
    multiGet: async (keys: string[]) => keys.map(key => [key, disk.get(key) ?? null]),
    getItem: readItem,
    setItem: async (key: string, value: string) => {
      if (failAdd.current && key.startsWith(DURABLE_OUTBOX_PREFIX)) throw new Error('save failed');
      disk.set(key, value);
    },
    removeItem: async (key: string) => { disk.delete(key); },
  },
}));
vi.mock('@/device-link/DeviceLinkContext', () => ({ subscribeRemoteComposerDraftChanged: vi.fn(() => () => {}) }));
vi.mock('@/session/ImageLightbox', () => ({ ImageLightbox: () => null }));
vi.mock('@/session/RemoteAttachmentPreview', () => ({ RemoteAttachmentPreview: () => null }));

function callbacks(path: string, names: string[]) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const compiled = new Map<string, string>();
  function visit(node: ts.Node) {
    if ((ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) && node.name
      && ts.isIdentifier(node.name) && names.includes(node.name.text)) {
      const body = ts.isFunctionDeclaration(node) ? node.getText(source)
        : node.initializer && ts.isCallExpression(node.initializer) && node.initializer.arguments[0].getText(source);
      if (!body) throw new Error('Missing callback body ' + node.name.text);
      compiled.set(node.name.text, ts.transpileModule('return (' + body + ');', {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return (name: string, bindings: Record<string, unknown>) => {
    const code = compiled.get(name);
    if (!code) throw new Error('Missing production callback ' + name);
    return new Function(...Object.keys(bindings), code)(...Object.values(bindings));
  };
}

const bubble = callbacks('src/session/MessageRenderer.tsx', ['selectControlAction', 'selectMenuAction']);
const page = callbacks('app/sessions/[sessionId].tsx', [
  'previewRewindAtMessage', 'confirmRewind', 'cancelRewind', 'applyComposerDocument',
  'composerAttachmentPreviews', 'composerGalleryImages', 'restoreMessageEditStash', 'exitQueueEdit', 'syncedComposerDraft',
  'persistMessageEditDraft', 'getLocalDraftAttachment', 'readRouteParam', 'send',
]);
const createdAt = '2026-01-01T00:00:00Z';
const session: RemoteSession = {
  id: 's1', userId: 'user', title: '', workingDir: '/repo', workspaceKind: 'project', model: 'model',
  effort: '', permissionMode: 'ask', fastMode: false, status: 'active', agentKind: 'pi',
  createdAt, updatedAt: createdAt, userSendAt: null,
};
const image = { url: 'xdt-image://s1/shot.png', originalName: 'shot.png', mimeType: 'image/png' };
const picked: RemoteSerializedAttachment = {
  id: 'mine', name: 'mine.txt', category: 'text', ext: '.txt', path: '/repo/mine.txt', mimeType: 'text/plain', size: 0,
};
const file = { name: 'notes.md', path: '/repo/notes.md' };
const inline = {
  originalName: 'pixel.png', mimeType: 'image/png',
  base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
};

function draftLookup(scope = {
  deviceId: 'host', sessionId: session.id, deviceIdRef: { current: 'host' }, outboxSessionAliveRef: { current: session.id },
}) {
  return page('getLocalDraftAttachment', { ...scope, localDraftAttachment, isMobileAuthOwnerCurrent, outboxOwner: getMobileAuthOwner() });
}

function gallery(attachments: RemoteSerializedAttachment[], attachmentPreviews: Record<string, string> = {}) {
  const composerAttachmentPreviews = page('composerAttachmentPreviews', {
    attachments, attachmentPreviews, ...rewindSource, getLocalDraftAttachment: draftLookup(),
  })();
  const images: MobileMessageGalleryImage[] = page('composerGalleryImages', {
    attachments, composerAttachmentPreviews, buildMediaPayload, ...rewindSource, sessionId: session.id,
    composerAnnotations: { trayImageSourceUri: (_id: string, preview: string) => preview },
  })();
  return images;
}

function fixture() {
  const b = {
    getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: vi.fn(() => true),
    deviceIdRef: { current: 'host' }, outboxSessionAliveRef: { current: session.id },
    takeStagedUpload: undefined, hasAttachmentInput: vi.fn(() => false), composerDocumentsEqual, t: (key: string) => key,
    queueEditingRef: { current: null }, messageEditingRef: { current: null as object | null },
    ...rewind, sessionId: session.id, deviceId: 'host', messageActionBusy: null,
    maker: {
      rewindPreview: vi.fn(async (): Promise<rewind.RewindPreviewPayload> => ({ canRewind: true, conversationOnly: true })),
      rewindCommit: vi.fn(async () => session),
    },
    rewindRequestSeqRef: { current: 0 }, rewindState: { kind: 'idle' } as rewind.RewindPreviewState,
    setRewindState: (state: rewind.RewindPreviewState) => { b.rewindState = state; },
    remoteSessionStore: { applySessionPatch: vi.fn(), invalidateSessionMessageWindow: vi.fn() },
    setMessageActionBusy: vi.fn(), requestSync: vi.fn(async () => {}), setError: vi.fn(), formatRemoteError: String,
    composerDocumentRef: { current: emptyComposerDocument() }, draftRef: { current: '' },
    composerDraftSource: { setDocument: vi.fn() }, voiceDictionaryLearningTrackerRef: { current: null },
    pendingSkillSelectionRef: { current: null }, voiceDictationMarks: { clear: vi.fn(), noteDraft: vi.fn() },
    voiceDictationScope: () => session.id, saveComposerDocumentDraft: vi.fn(), saveComposerDraft: vi.fn(),
    clearQuotes: vi.fn(), sendInFlightRef: { current: false },
    syncedComposerDraftRef: { current: null as syncedDraft.UseSyncedComposerDraftResult | null },
    composerDocumentProjectedText, resolveComposerDraftSyncAction,
    attachmentsRef: { current: [] as RemoteSerializedAttachment[] }, setAttachments: vi.fn(), setAttachmentError: vi.fn(),
  };
  const applyComposerDocument = page('applyComposerDocument', b);
  async function preview(content: object) {
    const [message] = normalizeRemoteMessages([{
      id: '2', clientId: 'm2', sessionId: session.id, role: 'user', toolUseId: null, agentMeta: null,
      content: JSON.stringify(content), createdAt,
    }]);
    const onPreviewRewind = vi.fn(page('previewRewindAtMessage', b));
    const clientId = message.source.clientId;
    const selectControlAction = bubble('selectControlAction', {
      item: { message }, clientId, actions: { onPreviewRewind }, draftBody: message.body,
      composerDraftDocument: composerDocumentFromSerializedMessage(message.body, message),
      draftText: message.body, messageQuotes: [],
    });
    bubble('selectMenuAction', { selectControlAction, clientId })('rewind');
    expect(onPreviewRewind).toHaveBeenCalledOnce();
    await onPreviewRewind.mock.results[0].value;
  }
  const cancel = () => page('cancelRewind', b)();
  const confirmation = () => page('confirmRewind', { ...b, applyComposerDocument, cancelRewind: cancel });
  const confirm = () => confirmation()();
  async function resend() {
    const draft = serializeComposerDocument(b.composerDocumentRef.current);
    const item = buildOutboxItem({
      ...draft, clientId: 'new', sessionId: session.id, permissionModeAtSend: session.permissionMode,
      readyAttachments: b.attachmentsRef.current, claimedUploads: [],
    });
    return buildQueuedMessageForEngine({ listAgentSkills: vi.fn() }, session, item.text, new Date(createdAt),
      item.clientId, { attachments: outboxItemAttachments(item), quotesEncoded: item.quotesEncoded });
  }
  return { b, preview, cancel, confirmation, confirm, applyComposerDocument, resend };
}

describe('reopening a rewound draft', () => {
  const staged = new Map<string, string>();
  const invoke = vi.fn(async (): Promise<unknown> => ({ sessionKey: 's1', draft: null, revision: 4, clearedAt: 1 }));
  let root: ReturnType<typeof createRoot> | undefined;
  beforeEach(async () => {
    Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
    vi.useFakeTimers();
    setMobileAuthOwner('account');
    failAdd.current = false;
    await mobileDurableOutbox.activate('');
    disk.clear();
    invoke.mockClear();
    staged.clear();
    bytes.clear();
    await initializeDraftUploads();
  });
  function unmount() {
    act(() => root?.unmount());
    root = undefined;
  }
  function leave() {
    unmount();
    for (const uri of staged.values()) bytes.delete(uri);
    staged.clear();
    resetSyncedComposerDraftStoreForTest();
    resetUseSyncedComposerDraftForTest();
  }
  const defaultInvoke = invoke.getMockImplementation()!;
  afterEach(() => {
    invoke.mockImplementation(defaultInvoke);
    leave();
    vi.useRealTimers();
  });
  async function open(deviceId = 'host', sessionKey = 's1', connected = false, busy?: string, initialText = '') {
    const h = fixture();
    const { b } = h;
    if (initialText) h.applyComposerDocument(textComposerDocument(initialText), { persist: false });
    if (busy === 'uploading') b.hasAttachmentInput.mockReturnValue(true);
    if (busy === 'picked') b.attachmentsRef.current = [picked];
    if (busy === 'typing') b.draftRef.current = 'mine';
    const resolvePreviewUrl = vi.fn(async (_url: string) => 'file:///thumbnail.png');
    const previews: Record<string, string> = {};
    function Composer(props: { connected: boolean; paused?: boolean }) {
      b.syncedComposerDraftRef.current = useSyncedComposerDraft({
        deviceId, sessionKey, localDeviceId: 'phone', ...props, invoke: invoke as unknown as RemoteInvoke,
        getCurrentText: () => b.draftRef.current,
        getCurrentAttachments: () => b.attachmentsRef.current,
        hasPendingAttachmentInput: b.hasAttachmentInput,
        takeStagedUpload: (id, claim) => {
          const uri = staged.get(id);
          if (uri && claim(uri)) staged.delete(id);
        },
        onApplyRemoteText: text => h.applyComposerDocument(textComposerDocument(text), { persist: false }),
        onApplyRemoteAttachments: files => { b.attachmentsRef.current = files; },
        onRemoteCleared: () => { b.attachmentsRef.current = []; },
      });
      useRemoteDraftImagePreviews({
        enabled: props.connected, scopeKey: deviceId + ':' + sessionKey, rewindSessionId: sessionKey,
        attachments: b.attachmentsRef.current, attachmentPreviews: previews, resolvePreviewUrl,
        setAttachmentPreviews: update => Object.assign(previews, update(previews)),
      });
      return null;
    }
    root = createRoot(document.createElement('div'));
    const render = (props: Parameters<typeof Composer>[0]) => act(async () => root?.render(createElement(Composer, props)));
    await render({ connected });
    return { ...h, render, resolvePreviewUrl, previews };
  }

  async function reopenAndResend() {
    leave();
    const reopened = await open();
    return reopened.resend();
  }

  it('restores a file-only draft even when the host reports the same prior clear', async () => {
    const h = await open('host', 's1', true);
    await h.preview({ text: '', files: [file] });
    await h.confirm();
    leave();
    expect(await hasSyncedComposerDraft('s1', 'host')).toBe(true);
    const next = await open('host', 's1', true);
    expect((await next.resend()).files).toMatchObject([file]);
    expect(invoke.mock.calls).toHaveLength(2);
    next.b.sendInFlightRef.current = true;
    next.applyComposerDocument(emptyComposerDocument());
    leave();
    expect((await open()).b.attachmentsRef.current).toEqual([]);
  });

  it.each(['confirmed', 'reopened'])('previews only scoped images and opens originals from the %s draft', async stage => {
    const h = await open();
    const png = 'data:image/png;base64,' + inline.base64;
    const gif = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///ywAAAAAAQABAAACAUwAOw==';
    await h.preview({ text: '', images: [inline, image, { url: gif, originalName: 'second.gif' }], files: [file] });
    await h.confirm();
    if (stage === 'reopened') leave();
    const current = stage === 'reopened' ? await open() : h;
    const attachments = current.b.attachmentsRef.current;
    const [first, remote, second] = attachments;
    const pending = gallery(attachments);
    await current.render({ connected: true });
    const { previews } = current;
    expect(current.resolvePreviewUrl).toHaveBeenCalledExactlyOnceWith(image.url);
    expect(previews).toEqual({ [remote.id]: 'file:///thumbnail.png' });
    expect(pending.map(item => item.key)).toEqual([first.id, remote.id, second.id]);
    const images = gallery(attachments, previews);
    const annotation = { submitLabel: 'Save', onSubmit() {} };
    const preview = ComposerAttachmentPreview({
      attachments, images, selectedId: first.id, annotation, resolveRemoteMedia: vi.fn(), onClose() {},
    })!;
    expect(preview.props.children.props).toMatchObject({ initialImageKey: first.id, initialUrl: png, annotation });
    expect(images.map(item => item.url)).toEqual([png, image.url, gif]);
    expect(images[1]).toMatchObject({
      previewUri: previews[remote.id], payload: { media: { url: image.url, previewable: false, mimeType: 'image/png' } },
    });
    const resolveRemoteMedia = vi.fn();
    const cached = ComposerAttachmentPreview({
      attachments, images, selectedId: remote.id, annotation, resolveRemoteMedia, onClose() {},
    })!;
    expect(cached.props.children.props).toMatchObject({
      initialImageKey: remote.id, initialUrl: image.url, onResolveRemoteMedia: resolveRemoteMedia, annotation,
    });
    expect(canAnnotateImageMime(images[0].payload.media.mimeType)).toBe(true);
    expect(canAnnotateImageMime(images[2].payload.media.mimeType)).toBe(false);
    expect(gallery(attachments.slice(1), previews).map(item => item.key)).toEqual([remote.id, second.id]);
    expect(gallery([{ ...first, id: 'picked' }])).toEqual([]);
    const sent = await current.resend();
    expect(JSON.parse(sent.persistedContent).images).toEqual([
      inline, image, { originalName: 'second.gif', mimeType: 'image/gif', base64: gif.split(',')[1] },
    ]);
    expect([...disk.values()].join('')).not.toContain('data:image/');
    expect([...disk.values()].join('')).not.toContain(previews[remote.id]);
  });

  it('never requests preview URLs outside the restored image sources', async () => {
    const h = await open();
    await h.preview({ text: '', images: [image] });
    await h.confirm();
    const [remote] = h.b.attachmentsRef.current;
    const invalid = ['xdt-image://s2/shot.png', 'xdt-image://s1/%2e%2e', 'https://invalid.example/image.png'];
    h.b.attachmentsRef.current = [
      ...invalid.map((url, index) => ({ ...remote, id: 'rewind:bad:' + index, url, path: url })),
      { ...remote, id: 'picked' }, { ...remote, path: '/different' },
    ];
    await h.render({ connected: true });
    expect(h.resolvePreviewUrl).not.toHaveBeenCalled();
    expect(gallery(h.b.attachmentsRef.current)).toEqual([]);
  });

  it.each(['picked', 'uploading', 'typing'])('does not mix cached attachments into new input (%s)', async busy => {
    const h = await open();
    await h.preview({ text: 'before', images: [image, inline], files: [file] });
    await h.confirm();
    leave();
    const next = await open('host', 's1', false, busy);
    expect(next.b.attachmentsRef.current).toEqual(busy === 'picked' ? [picked] : []);
    expect(next.b.draftRef.current).toBe(busy === 'typing' ? 'mine' : '');
    const replacement = busy === 'typing' ? 'before' : 'replacement';
    next.applyComposerDocument(textComposerDocument(replacement));
    await vi.advanceTimersByTimeAsync(500);
    const sent = await reopenAndResend();
    expect(sent.text).toBe(replacement);
    expect(sent.files?.filter(item => item.id !== picked.id) ?? []).toEqual([]);
    expect(sent.chatMessage.images ?? []).toEqual([]);
    expect(JSON.parse(sent.persistedContent).images ?? []).toEqual([]);
  });

  it('honors a later clear from the host', async () => {
    const h = await open('host', 's1', true);
    await h.preview({ text: '', images: [image] });
    await h.confirm();
    leave();
    invoke.mockResolvedValueOnce({ sessionKey: 'other', draft: null, revision: 5, clearedAt: 2 });
    expect((await open('host', 's1', true)).b.attachmentsRef.current).toMatchObject([{ url: image.url }]);
    leave();
    invoke.mockResolvedValueOnce({ sessionKey: 's1', draft: null, revision: 5, clearedAt: 1 });
    expect((await open('host', 's1', true)).b.attachmentsRef.current).toMatchObject([{ url: image.url }]);
    leave();
    invoke.mockResolvedValueOnce({ sessionKey: 's1', draft: null, revision: 6, clearedAt: 2 });
    expect((await open('host', 's1', true)).b.attachmentsRef.current).toEqual([]);
    leave();
    expect(await hasSyncedComposerDraft('s1', 'host')).toBe(false);
  });

  it.each(['mounted', 'unmounted', 'already empty', 'missing time', 'push before timeout', 'push after timeout',
    'older first', 'newer first', 'older last while away', 'stale last', 'older push only'])(
    'keeps an attachment-only rewind across delayed sent clear receipts (%s)', async mode => {
      const h = await open('host', 's1', true, undefined, 'previous message');
      const beginSend = () => {
        let finish!: (response: unknown) => void;
        invoke.mockReturnValueOnce(new Promise((resolve, reject) => {
          finish = response => response instanceof Error ? reject(response) : resolve(response);
        }));
        h.b.sendInFlightRef.current = true;
        h.applyComposerDocument(emptyComposerDocument());
        h.b.sendInFlightRef.current = false;
        expect(invoke).toHaveBeenLastCalledWith('host', 'maker:composer-draft:mutate', [
          expect.objectContaining({ op: 'clear', reason: 'sent', sessionKey: 's1' }),
        ]);
        return (response: unknown) => act(async () => finish(response));
      };
      const first = beginSend();
      const second = ['older first', 'newer first', 'older last while away', 'stale last', 'older push only'].includes(mode)
        ? beginSend() : undefined;
      await h.preview({ text: '', images: [image], files: [file] });
      await h.confirm();
      const empty = { sessionKey: 's1', draft: null, revision: 6, clearedAt: 3 };
      const previous = { applied: true, draft: null, revision: 5, clearedAt: 2 };
      if (mode === 'unmounted' || mode === 'older last while away') unmount();
      const echo = (sourceDeviceId?: string) => act(() => vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0](
        'host', { ...empty, op: 'clear', updatedAt: 3, sourceDeviceId },
      ));
      if (mode.startsWith('push') || mode === 'older push only') {
        if (second) await second(previous);
        if (mode !== 'push after timeout') echo('phone');
        await first(new Error('timeout'));
        if (mode === 'push after timeout') echo('phone');
      } else if (second && mode !== 'older first') {
        await second(mode === 'stale last' ? { ...empty, applied: true } : previous);
        await first(mode === 'stale last' ? previous : { ...empty, applied: true });
      } else {
        if (second) await first(previous);
        await (second ?? first)({ ...empty, applied: mode !== 'already empty', clearedAt: mode === 'missing time' ? undefined : 3 });
      }
      leave();
      const cached = await readSyncedComposerDraft('host', 's1');
      for (const revision of [6, 8]) {
        invoke.mockResolvedValueOnce({ ...empty, revision });
        const next = await open('host', 's1', true);
        if (revision === 6 && mode === 'mounted') echo('phone');
        if (revision === 6 && mode === 'unmounted') echo();
        expect((await next.resend()).files).toMatchObject([{ url: image.url }, file]);
        leave();
      }
      expect(cached?.revision).toBe(6);
      if (mode !== 'missing time') expect(cached?.hostClearedAt).toBe(3);
      expect(cached?.pendingClear).toBeUndefined();
      invoke.mockResolvedValueOnce({ ...empty, revision: 9, clearedAt: 4 });
      expect((await open('host', 's1', true)).b.attachmentsRef.current).toEqual([]);
      expect(invoke).toHaveBeenCalledTimes(second ? 6 : 5);
    },
  );

  async function rewindWithSyncedText() {
    const h = await open('host', 's1', true);
    await h.preview({ text: 'describe', images: [image], files: [file] });
    await h.confirm();
    const draft = { sessionKey: 's1', revision: 5, text: 'describe', attachments: [], updatedAt: 2 };
    invoke.mockResolvedValueOnce({ applied: true, revision: 5, draft });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    return { h, draft };
  }

  it.each(['mounted', 'in flight', 'at unmount', 'empty host'])(
    'retains local attachments across an empty text receipt and a higher global revision (%s)', async timing => {
      const { h } = await rewindWithSyncedText();
      let finish!: (reply: unknown) => void;
      invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
      h.applyComposerDocument(emptyComposerDocument());
      if (timing !== 'at unmount') await act(async () => { await vi.advanceTimersByTimeAsync(500); });
      if (timing !== 'mounted') unmount();
      expect(invoke).toHaveBeenLastCalledWith('host', 'maker:composer-draft:mutate', [
        expect.objectContaining({ op: 'setText', text: '', baseRevision: 5 }),
      ]);
      const empty = { draft: null, revision: 6, clearedAt: 3 };
      await act(async () => finish({ ...empty, applied: timing !== 'empty host' }));
      leave();
      invoke.mockResolvedValueOnce({ ...empty, sessionKey: 's1', revision: 7 });
      const next = await open('host', 's1', true);
      expect(next.b.draftRef.current).toBe('');
      expect((await next.resend()).files).toMatchObject([{ url: image.url }, file]);
      leave();
      invoke.mockResolvedValueOnce({ ...empty, sessionKey: 's1', revision: 8, clearedAt: 4 });
      expect((await open('host', 's1', true)).b.attachmentsRef.current).toEqual([]);
    },
  );

  it('does not replay skipped offline text over a different draft on reconnect', async () => {
    const h = await open();
    await h.preview({ text: 'before', files: [file] });
    await h.confirm();
    leave();
    const next = await open('host', 's1', true, 'typing');
    expect(invoke).toHaveBeenCalledExactlyOnceWith('host', 'maker:composer-draft:get', ['s1']);
    expect(next.b.draftRef.current).toBe('mine');
    expect((await reopenAndResend()).files).toMatchObject([file]);
  });

  async function pickFor(next: Awaited<ReturnType<typeof open>>, name: string, position = next.b.attachmentsRef.current.length) {
    const upload = buildMobileUploadedAttachment({ ossKey: 'new/' + name, name, size: 3, sha256: name[0].repeat(64) })!;
    const uri = 'file:///docs/outbox-attachment-stage/test/' + encodeURIComponent(upload.id).replace(/\./g, '%2E');
    staged.set(upload.id, uri);
    bytes.set(uri, 'x-' + name[0]);
    next.b.attachmentsRef.current.splice(position, 0, upload);
    await act(async () => {
      next.b.syncedComposerDraftRef.current!.syncUploadedAttachment(upload);
      await vi.advanceTimersByTimeAsync(500);
    });
    return upload;
  }

  async function startReplacement(hidden: number, delay?: 'a' | 'b' | 'both') {
    const { draft } = await rewindThenUpload();
    await vi.advanceTimersByTimeAsync(500);
    leave();
    const old = Array.from({ length: hidden }, (_, i) => ({ ...draft.attachments[0], id: 'old-' + i }));
    const snapshot = { ...draft, attachments: [...old] };
    const key = [...disk.keys()].find(k => k.endsWith(':host:s1'))!;
    disk.set(key, JSON.stringify({ ...JSON.parse(disk.get(key)!), attachments: old }));
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    const writes: string[] = [];
    const original = invoke.getMockImplementation()!;
    invoke.mockImplementation(async (...args: unknown[]) => {
      const [, channel, params] = args as [string, string, [string | { op: string; text: string; attachment: ComposerDraftAttachment; attachmentId: string }]];
      const mutation = params[0];
      if (typeof mutation === 'string') return mutation === 's1' ? { ...snapshot, draft: snapshot } : original();
      writes.push(mutation.op);
      if (mutation.op === 'setText') {
        snapshot.text = mutation.text;
        snapshot.revision++;
        return { applied: true, draft: { ...snapshot, attachments: [...snapshot.attachments] }, revision: snapshot.revision };
      }
      if (mutation.op === 'removeAttachment') {
        const id = mutation.attachmentId;
        if (old.some(file => file.id === id)) throw new Error('unexpected old upload removal');
        snapshot.attachments = snapshot.attachments.filter(file => file.id !== id);
        snapshot.revision++;
        return { applied: true, draft: { ...snapshot, attachments: [...snapshot.attachments] }, revision: snapshot.revision };
      }
      if (channel !== 'maker:composer-draft:mutate' || mutation.op !== 'addAttachment') throw new Error('unexpected mutation');
      const { id, name, mimeType, size, ext, category } = mutation.attachment;
      if (delay === 'both' || delay === name[0]) await blocked;
      if (snapshot.attachments.length >= 20) throw Object.assign(new Error('draft attachment limit reached'), { code: 'INVALID_PARAMS' });
      const attachment = { id, name, mimeType, size, ext, category, addedAt: 3, ...(category === 'image'
        ? { mediaUrl: 'cindy-media://blobs/' + name[0].repeat(64) + '.png' }
        : { stagedPath: '/host/drafts/b.txt' }) };
      snapshot.attachments.push(attachment);
      snapshot.revision++;
      return { applied: true, draft: { ...snapshot, attachments: [...snapshot.attachments] }, revision: snapshot.revision, attachment };
    });
    const next = await open('host', 's1', true, 'uploading');
    next.b.hasAttachmentInput.mockReturnValue(false);
    const pick = (name: string, position?: number) => pickFor(next, name, position);
    return { next, snapshot, writes, finish, old, pick };
  }

  async function fillDraft(hidden: number, kind: 'png' | 'txt', delay?: 'a' | 'b') {
    const replacement = await startReplacement(hidden, delay);
    const a = await replacement.pick('a.png');
    const b = await replacement.pick('b.' + kind);
    return { ...replacement, a, b };
  }

  it.each([18, 19].flatMap(count => (['png', 'txt'] as const).map(kind => ({ count, kind }))))(
    'keeps the replacement after $count skipped host uploads ($kind)', async ({ count, kind }) => {
      const { a, b, snapshot, writes, old } = await fillDraft(count, kind);
      expect(readSyncedComposerDraftSync('host', 's1')?.localUploads?.map(upload => upload.id) ?? []).toEqual(count === 19 ? [b.id] : []);
      const expected = [a.name, b.name];
      for (const connected of [false, true]) {
        leave();
        const next = await open();
        if (connected) await next.render({ connected: true });
        const files = next.b.attachmentsRef.current;
        const delivery = await prepareDelivery(files);
        expect(await deliver(delivery)).toEqual(expected);
        expect(files.map(f => f.name)).toEqual(expected);
        expect(files[0].url).toContain('cindy-media://');
        if (count === 19) expect(bytes.get(files[1].path)).toBe('x-b');
        else expect(files[1].path).toContain(kind === 'txt' ? '/host/drafts/' : 'cindy-media://');
      }
      expect(snapshot.attachments.slice(0, count)).toEqual(old);
      expect(writes).toEqual(['addAttachment', 'addAttachment']);
    },
  );

  it.each(['pdf', 'txt'])('previews and shares a reopened local %s without fetching or consuming the send copy', async ext => {
    const { pick, old, snapshot } = await startReplacement(19);
    await pick('a.png');
    await pick('b.' + ext);
    leave();
    const { b, render } = await open();
    const getLocalDraftAttachment = draftLookup(b);
    const resolveRemoteMedia = vi.fn((media: Parameters<typeof resolveMobileRemoteMedia>[0]) =>
      resolveMobileRemoteMedia(media, { fetchRemoteMedia: vi.fn(), presignGet: vi.fn() }));
    const preview = (file: RemoteSerializedAttachment) => ComposerAttachmentPreview({
      attachments: [file], images: [], selectedId: file.id, annotation: { submitLabel: 'Save', onSubmit() {} },
      getLocalDraftAttachment, resolveRemoteMedia, onClose() {},
    })!.props.children.props;
    const signal = new AbortController().signal;
    const local = b.attachmentsRef.current[1];
    const expected = { url: local.path, mimeType: local.mimeType, size: local.size };
    expect(bytes.get(local.path)).toBe('x-b');
    await expect(preview(local).resolve(signal)).resolves.toEqual(expected);
    await render({ connected: true });
    const current = preview(b.attachmentsRef.current[1]);
    await expect(current.resolve(signal, true)).resolves.toEqual(expected);
    await expect(current.resolveForShare(signal)).resolves.toEqual(expected);
    expect(await deliver(await prepareDelivery(b.attachmentsRef.current))).toEqual(['a.png', local.name]);
    expect(snapshot.attachments.slice(0, 19)).toEqual(old);
    for (const change of [{ path: 'file:///outside' }, { url: 'file:///outside' }, { name: 'other.txt' }, { id: 'other' }]) {
      await expect(preview({ ...local, ...change }).resolve(signal)).rejects.toThrow('MEDIA_SOURCE_MISSING');
    }
    b.deviceIdRef.current = 'other';
    await expect(current.resolveForShare(signal)).rejects.toThrow('MEDIA_SOURCE_MISSING');
    b.deviceIdRef.current = 'host';
    b.outboxSessionAliveRef.current = 'other';
    await expect(current.resolve(signal, true)).rejects.toThrow('MEDIA_SOURCE_MISSING');
    b.outboxSessionAliveRef.current = 's1';
    await expect(current.resolve(signal)).resolves.toEqual(expected);
    await act(async () => {
      if (ext === 'pdf') retireDraftUploads('host', 's1', [local.id]);
      else await vi.advanceTimersByTimeAsync(86_400_000);
    });
    expect(bytes.has(local.path)).toBe(false);
    await expect(current.resolve(signal)).rejects.toThrow('MEDIA_SOURCE_MISSING');
    await expect(current.resolveForShare(signal)).rejects.toThrow('MEDIA_SOURCE_MISSING');
    expect(resolveRemoteMedia).not.toHaveBeenCalled();
  });

  it.each(['local', 'push', 'multiple'] as const)('keeps the remaining selection order after removal (%s)', async mode => {
    const { next, a, b, old, snapshot, pick } = await fillDraft(19, 'png');
    const remove = async (id: string) => {
      next.b.attachmentsRef.current = next.b.attachmentsRef.current.filter(file => file.id !== id);
      next.b.syncedComposerDraftRef.current!.syncRemovedAttachment(id);
      await vi.advanceTimersByTimeAsync(500);
    };
    const kept = mode === 'multiple' ? await pick('d.txt') : b;
    const local = localDraftAttachment('host', 's1', kept.id)!;
    if (mode === 'multiple') await remove(b.id);
    if (mode === 'push') {
      snapshot.attachments = snapshot.attachments.filter(file => file.id !== a.id);
      snapshot.revision++;
      const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
      act(() => push('host', { sessionKey: 's1', op: 'removeAttachment', revision: snapshot.revision, updatedAt: 3, draft: snapshot }));
    } else {
      await remove(a.id);
    }
    const c = await pick('c.png');
    const expected = [kept.name, c.name];
    expect(next.b.attachmentsRef.current.map(f => f.name)).toEqual(expected);
    const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
    act(() => push('host', { sessionKey: 's1', op: 'addAttachment', revision: snapshot.revision, updatedAt: 4, draft: snapshot }));
    expect(next.b.attachmentsRef.current.map(f => f.name)).toEqual(expected);
    leave();
    const back = await open();
    expect(back.b.attachmentsRef.current.map(f => f.name)).toEqual(expected);
    await back.render({ connected: true });
    expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual(expected);
    expect(bytes.get(local.path)).toBe('x-' + kept.name[0]);
    expect(snapshot.attachments.slice(0, 19)).toEqual(old);
    expect(snapshot.attachments.at(-1)?.id).toBe(c.id);
  });

  it.each([18, 19, 20])('keeps batch order after reverse completion with %i hidden uploads', async hidden => {
    const { next, old, snapshot, pick } = await startReplacement(hidden);
    const expected = ['a.png', 'b.txt', 'c.png'];
    for (const name of [...expected].reverse()) await pick(name, 0);
    const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
    for (let i = 0; i < 2; i++) {
      act(() => push('host', { ...snapshot, op: 'addAttachment', draft: snapshot }));
      expect(next.b.attachmentsRef.current.map(f => f.name)).toEqual(expected);
    }
    leave();
    const back = await open();
    expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual(expected);
    await back.render({ connected: true });
    expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual(expected);
    expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
  });

  async function prepareDelivery(files: RemoteSerializedAttachment[], text?: string) {
    const item = buildOutboxItem({
      sessionId: 's1', clientId: 'delivery', text: text ?? 'review', permissionModeAtSend: 'ask',
      readyAttachments: files, claimedUploads: [],
    });
    const record: DurableOutboxRecord = {
      accountId: getMobileAuthOwner().accountKey, deviceId: 'host', createdAt: Date.now(), version: 1,
      state: 'queued', item, uploads: [],
      draftHandoff: {
        before: text ? textComposerDocument(text) : emptyComposerDocument(), after: emptyComposerDocument(),
        ...captureReplacementDraft('host', 's1', files),
      },
    };
    if (files.length) await retainComposerUploads(record, () => undefined, () => new Error('unreadable'));
    expect(JSON.stringify(record)).not.toContain('file:///docs/rewind-draft-uploads');
    return record;
  }

  async function deliver(record: DurableOutboxRecord) {
    for (const upload of record.uploads) {
      const uri = durableOutboxUploadUri(record, upload);
      expect(bytes.get(uri)).toBe('x-' + upload.name[0]);
      const attachment = buildMobileUploadedAttachment({ ...upload, ossKey: 'sent/' + upload.name, sha256: 'f'.repeat(64) })!;
      await persistDurableUploadResult(record, upload.slot, attachment, async patch => Object.assign(record, patch));
    }
    const sent = await buildQueuedMessageForEngine({ listAgentSkills: vi.fn() }, session, record.item.text,
      new Date(createdAt), record.item.clientId, { attachments: outboxItemAttachments(record.item) });
    const persisted = JSON.parse(sent.persistedContent);
    const imageCount = outboxItemAttachments(record.item).filter(file => file.category === 'image').length;
    expect(persisted.images).toHaveLength(imageCount);
    expect(sent.chatMessage.images).toEqual(imageCount ? persisted.images : undefined);
    expect(sent.chatMessage.files ?? []).toEqual(persisted.files);
    expect(JSON.stringify(sent)).not.toContain('file://');
    return sent.files!.map(item => item.name);
  }

  it.each(['online', 'offline', 'unmount', 'failed write', 'offscreen', 'text only', 'offscreen text only', 'new text', 'retyped',
    'offline removal', 'failed removal', 'offscreen removal'] as const)(
    'settles only the sent replacement text across a restart (%s)', async mode => {
      const { next, snapshot, old, pick, writes } = await startReplacement(19);
      const text = 'already sent';
      next.applyComposerDocument(textComposerDocument(text));
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      expect(snapshot.text).toBe(text);
      if (!mode.endsWith('text only')) {
        const upload = await pick('a.png');
        const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
        act(() => push('host', { ...snapshot, op: 'addAttachment', draft: snapshot }));
        if (mode.endsWith('removal')) {
          await next.render({ connected: false });
          next.b.attachmentsRef.current = [];
          next.b.syncedComposerDraftRef.current!.syncRemovedAttachment(upload.id);
        }
      }
      if (mode === 'offline') await next.render({ connected: false });
      const record = await prepareDelivery(next.b.attachmentsRef.current, text);
      if (mode.endsWith('removal')) expect(outboxItemAttachments(record.item)).toEqual([]);
      await mobileDurableOutbox.activate(record.accountId);
      next.b.sendInFlightRef.current = true;
      await mobileDurableOutbox.add(record);
      if (!mode.startsWith('offscreen')) {
        if (mode === 'failed write') invoke.mockRejectedValueOnce(new Error('disconnected'));
        retireDraftUploads('host', 's1', record.draftHandoff!.replacementIds!);
        next.applyComposerDocument(emptyComposerDocument());
        next.b.sendInFlightRef.current = false;
        if (mode === 'new text') next.applyComposerDocument(textComposerDocument('next'));
        if (mode === 'unmount') unmount();
        await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        if (mode === 'retyped') {
          next.applyComposerDocument(textComposerDocument(text));
          await act(async () => { await vi.advanceTimersByTimeAsync(800); });
        }
        if (mode === 'failed write') {
          expect(readSyncedComposerDraftSync('host', 's1')).toMatchObject({ text: '', dirtyText: true });
          await next.render({ connected: false });
        }
      }
      const expected = mode === 'new text' ? 'next' : mode === 'retyped' ? text : '';
      leave();
      await mobileDurableOutbox.activate('');
      await mobileDurableOutbox.activate(record.accountId);
      await mobileDurableOutbox.reconcileDrafts('s1');
      const back = await open();
      expect(back.b.draftRef.current).toBe(expected);
      if (mode === 'failed removal') invoke.mockRejectedValueOnce(new Error('disconnected'));
      await back.render({ connected: true });
      expect(back.b.draftRef.current).toBe(expected);
      expect(back.b.attachmentsRef.current).toEqual([]);
      expect(snapshot.text).toBe(expected);
      expect(snapshot.attachments.slice(0, 19)).toEqual(old);
      const textWrites = Array(mode === 'retyped' ? 3 : 2).fill('setText');
      expect(writes.filter(op => op === 'setText')).toEqual(textWrites);
      expect(mobileDurableOutbox.getSnapshot().map(row => row.item.text)).toEqual([text]);
      leave();
      const online = await open('host', 's1', true);
      expect(online.b.draftRef.current).toBe(expected);
      expect(online.b.attachmentsRef.current).toEqual([]);
      expect(readSyncedComposerDraftSync('host', 's1')?.dirtyText).toBeFalsy();
      if (mode.endsWith('removal')) textWrites.splice(mode === 'failed removal' ? 2 : 1, 0, 'removeAttachment');
      expect(writes.filter(op => op !== 'addAttachment')).toEqual(textWrites);
      if (mode.endsWith('removal')) expect(snapshot.attachments).toEqual(old);
    },
  );

  it.each(['before', 'after', 'offline'])('clears sent replacement text after input flush and offscreen handoff (%s)', async order => {
    const { next, snapshot, old, writes } = await startReplacement(19);
    const clickedAt = Date.now();
    const write = invoke.getMockImplementation()!;
    let finish!: () => void;
    const blocked = new Promise<void>(resolve => { finish = resolve; });
    if (order === 'offline') await next.render({ connected: false });
    else invoke.mockImplementationOnce(async (...args) => {
      const response = await write(...args);
      await blocked;
      return response;
    });
    await vi.advanceTimersByTimeAsync(35);
    next.applyComposerDocument(textComposerDocument('sent'));
    await act(async () => { await vi.advanceTimersByTimeAsync(500); });
    expect(snapshot.text).toBe(order === 'offline' ? '' : 'sent');
    const record = await prepareDelivery([], 'sent');
    record.createdAt = clickedAt;
    await mobileDurableOutbox.activate(record.accountId);
    await mobileDurableOutbox.add(record);
    unmount();
    const settle = () => act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
    if (order === 'before') await settle();
    await mobileDurableOutbox.reconcileDrafts('s1');
    if (order !== 'before') await settle();
    const back = await open('host', 's1', true);
    expect(back.b.draftRef.current).toBe('');
    expect(snapshot.text).toBe('');
    expect(snapshot.attachments).toEqual(old);
    expect(writes).toEqual(order === 'offline' ? ['setText'] : ['setText', 'setText']);
  });

  it.each([18, 19, 20])('keeps sent uploads out of concurrent edits with %i hidden uploads', async hidden => {
    const { next, a, b, snapshot, old, pick } = await fillDraft(hidden, 'png');
    const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
    act(() => push('host', { ...snapshot, op: 'addAttachment', draft: snapshot }));
    const record = await prepareDelivery(next.b.attachmentsRef.current);
    await mobileDurableOutbox.activate(record.accountId);
    next.b.sendInFlightRef.current = true;
    await mobileDurableOutbox.add(record, () => next.applyComposerDocument(textComposerDocument('new')));
    const ids = record.draftHandoff!.replacementIds!;
    expect(ids).toEqual([a.id, b.id]);
    retireDraftUploads('host', 's1', ids);
    next.b.attachmentsRef.current = next.b.attachmentsRef.current.filter(file => !ids.includes(file.id));
    next.b.sendInFlightRef.current = false;
    next.applyComposerDocument(textComposerDocument('new text'));
    expect(readSyncedComposerDraftSync('host', 's1')?.attachments).toEqual([]);
    const c = await pick('c.png');
    expect(localDraftAttachment('host', 's1', c.id)?.name).toEqual(c.name);
    act(() => push('host', { ...snapshot, op: 'addAttachment', draft: snapshot }));
    expect(next.b.attachmentsRef.current.map(file => file.id)).toEqual([c.id]);
    expect(next.b.draftRef.current).toBe('new text');
    await mobileDurableOutbox.reconcileDrafts();
    await vi.advanceTimersByTimeAsync(300);
    leave();
    const back = await open();
    expect(back.b.attachmentsRef.current.map(file => file.id)).toEqual([c.id]);
    expect(back.b.draftRef.current).toBe('new text');
    await back.render({ connected: true });
    expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual([c.name]);
    expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
  });

  it('counts a retired upload confirmed after handoff without reviving it', async () => {
    const { next, snapshot, finish, old, pick } = await startReplacement(19, 'a');
    const a = await pick('a.png');
    const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
    snapshot.revision++;
    act(() => push('host', { ...snapshot, op: 'addAttachment', draft: snapshot }));
    retireDraftUploads('host', 's1', [a.id]);
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
    expect(next.b.attachmentsRef.current).toEqual([]);
    const b = await pick('b.txt');
    expect(snapshot.attachments.slice(0, 19)).toEqual(old);
    expect(snapshot.attachments.at(-1)?.id).toBe(a.id);
    expect(localDraftAttachment('host', 's1', b.id)?.name).toBe(b.name);
    leave();
    const back = await open('host', 's1', true);
    expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual([b.name]);
  });

  it.each([
    { kind: 'png', reopen: false, copying: 'a' }, { kind: 'txt', reopen: false, copying: 'b' },
    { kind: 'txt', reopen: true, copying: 'a' }, { kind: 'png', reopen: true, copying: 'b' },
  ])('uses confirmed b.$kind once during copy of $copying (reopened=$reopen)', async ({ kind, reopen, copying }) => {
    const { next, snapshot, old, finish, writes, pick } = await startReplacement(19, 'both');
    const b = await pick('b.' + kind);
    const a = await pick('a.png', 0);
    const local = localDraftAttachment('host', 's1', b.id)!;
    let files = next.b.attachmentsRef.current;
    if (reopen) {
      leave();
      files = (await open('host', 's1', true)).b.attachmentsRef.current;
      expect(files[1].path).toBe(local.path);
    } else {
      expect(files[1].path).toBe(b.path);
    }
    const releaseAt = copying === 'a' ? localDraftAttachment('host', 's1', a.id)!.path : local.path;
    const copy = FileSystem.copyAsync;
    const spy = vi.spyOn(FileSystem, 'copyAsync').mockImplementation(async options => {
      if (options.from === releaseAt) {
        await act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
      }
      await copy(options);
    });
    try {
      const record = await prepareDelivery(files);
      expect(bytes.has(local.path)).toBe(false);
      expect(record.uploads.map(upload => upload.slot)).toEqual([0]);
      const accepted: ComposerDraftAttachment = snapshot.attachments[19];
      expect(record.item.attachmentSlots[1]).toMatchObject({
        id: b.id, path: accepted.mediaUrl ?? accepted.stagedPath, url: accepted.mediaUrl,
      });
      expect(await deliver(record)).toEqual([a.name, b.name]);
      expect(snapshot.attachments.slice(0, 19)).toEqual(old);
      expect(writes).toEqual(['addAttachment', 'addAttachment']);
    } finally {
      spy.mockRestore();
    }
  });

  it('keeps GIFs read-only and PNGs editable after reopening extensionless draft copies', async () => {
    const { pick } = await startReplacement(20);
    await pick('a.gif');
    await pick('b.png');
    leave();
    const { b } = await open();
    const images = gallery(b.attachmentsRef.current);
    expect(images.map(image => image.url)).toEqual(b.attachmentsRef.current.map(file => file.path));
    expect(images[0].url).not.toMatch(/\.gif$/i);
    expect(images.map(image => canAnnotateImageMime(image.payload.media.mimeType))).toEqual([false, true]);
    expect(images.map(image => image.payload.media.mimeType)).toEqual(['image/gif', 'image/png']);
    expect(await deliver(await prepareDelivery(b.attachmentsRef.current))).toEqual(['a.gif', 'b.png']);
  });

  it.each(['png', 'txt'] as const)('transfers only the retained %s to the durable outbox', async kind => {
    const { a, b, old, snapshot, writes } = await fillDraft(19, kind);
    leave();
    const current = await open();
    const inputs = current.b.attachmentsRef.current;
    const uri = inputs[1].path;
    bytes.delete(uri);
    await expect(prepareDelivery(inputs)).rejects.toThrow('unreadable');
    bytes.set(uri, 'x-b');
    const record = await prepareDelivery(inputs);
    expect(record.item.attachmentSlots[1]).toBeNull();
    expect(record.uploads).toHaveLength(1);
    expect(bytes.get(uri)).toBe('x-b');
    await mobileDurableOutbox.activate(record.accountId);
    failAdd.current = true;
    await expect(mobileDurableOutbox.add(record)).rejects.toThrow('save failed');
    expect(bytes.get(uri)).toBe('x-b');
    expect(mobileDurableOutbox.getSnapshot()).toHaveLength(0);
    failAdd.current = false;
    await mobileDurableOutbox.add(record);
    leave();
    await mobileDurableOutbox.activate('');
    await mobileDurableOutbox.activate(record.accountId);
    await mobileDurableOutbox.reconcileDrafts();
    const [committed] = mobileDurableOutbox.getSnapshot();
    expect(committed.draftHandoff).toBeUndefined();
    expect(bytes.has(uri)).toBe(false);
    const orphan = durableOutboxUploadUri(record, { ...record.uploads[0], fileName: 'slot-9-abc.png' });
    bytes.set(orphan, 'orphan');
    delete (globalThis as { __cindyOutboxFilesInitialized?: Promise<void> }).__cindyOutboxFilesInitialized;
    await initializeOutboxFiles();
    expect(bytes.has(orphan)).toBe(false);
    vi.setSystemTime(Date.now() + 86_400_001);
    await initializeDraftUploads();
    expect(await deliver(committed)).toEqual([a.name, b.name]);
    const after = await open('host', 's1', true);
    expect(after.b.attachmentsRef.current).toEqual([]);
    expect(snapshot.attachments.slice(0, 19)).toEqual(old);
    expect(writes).toEqual(['addAttachment', 'addAttachment']);
  });

  async function openColdReplacement(hidden: number, text = '', connected = true) {
    const replacement = await startReplacement(hidden);
    leave();
    if (text) {
      replacement.snapshot.text = text;
      const key = [...disk.keys()].find(k => k.endsWith(':host:s1'))!;
      const entry = JSON.parse(disk.get(key)!);
      expect(entry.skippedHostAttachmentIds).toBeUndefined();
      disk.set(key, JSON.stringify({ ...entry, text }));
    }
    const reads: Array<() => void> = [];
    const delay = (key: string) => {
      const value = disk.get(key) ?? null;
      return new Promise<string | null>(resolve => reads.push(() => resolve(value)));
    };
    readItem.mockImplementationOnce(delay);
    if (connected) readItem.mockImplementationOnce(delay);
    const current = await open('host', 's1', connected);
    const finishRead = async (reverse = false) => {
      if (reverse) reads.reverse();
      for (const resolve of reads) await act(async () => resolve());
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
    };
    return { ...replacement, current, finishRead };
  }

  function runPageSend(
    current: Awaited<ReturnType<typeof open>>,
    overrides: Record<string, unknown> = {},
  ) {
    const { b } = current;
    const noop = vi.fn();
    const currentSession = { ...session, id: 's1', workingDir: '/repo' };
    const bindings: Record<string, unknown> = {
      readRouteParam: page('readRouteParam', {}),
      setError: b.setError, setGoalError: noop, t: (key: string) => key,
      isRemoteSessionMissing: () => false, readSessionRowNow: () => currentSession, goalBusy: false, setGoalBusy: noop,
      executeMobileGoalCommand: noop, unarchiveSessionAfterSend: noop, sessionId: 's1', deviceId: 'host', deviceIdRef: b.deviceIdRef,
      taskAutoArchive: { cancelPending: noop }, params: {}, outboxSessionAliveRef: b.outboxSessionAliveRef,
      getMobileAuthOwner, isMobileAuthOwnerCurrent, maker: b.maker,
      remoteSessionStore: {
        setGoalStatus: noop, acquireSessionMessageWork: () => ({ release: noop }), getSessionDeviceId: () => 'host',
        getInputProjection: () => ({ pendingQueue: [], steeringQueueClientIds: [], queueAbortPending: false }),
        isSessionRunning: () => false, getPendingInteractions: () => [], isCurrentReplyStreaming: () => false,
      },
      setContextSheetView: noop, setContextSheetOpen: noop,
      getCurrentMobileOutboxRecords: () => mobileDurableOutbox.getSnapshot(), isDurableOutboxHandedOff: () => false,
      sideChatBoundary: null, messageHandoffActive: false, captureOutboxTimelineAnchor: () => undefined,
      latestMessagesRef: { current: [] }, historyView: { view: { getSnapshot: () => null } },
      setGoalRestore: noop, router: { setParams: noop }, composerDocumentRef: b.composerDocumentRef,
      composerInputRef: { current: { blur: noop } }, setComposerVoiceHoldArmed: noop, Keyboard: { dismiss: noop },
      composerDocumentsEqual, applyComposerDocument: current.applyComposerDocument, normalizeComposerDocument,
      humanizeRemoteError: String, voiceDictationMarks: { has: () => false, mark: noop, noteDraft: noop }, voiceDictationScope: () => 's1',
      boundByokNeedsReselection: false, composerDraftHydrated: true, voiceState: 'idle', slashCommandsRef: { current: [] },
      queueEditingRef: { current: null }, messageEditingRef: b.messageEditingRef, messageEditSubmittingRef: { current: false },
      composerDocumentProjectedText, composerDocumentHasContent, serializeComposerDocument, emptyComposerDocument,
      reconcileComposerProjectedText: (_doc: unknown, text: string) => textComposerDocument(text),
      canUseComposer: true, canConfigureSessionModel: false, attachments: b.attachmentsRef.current, attachmentsRef: b.attachmentsRef,
      pendingUploads: [], sendInFlightRef: b.sendInFlightRef, sending: false, setSending: noop, currentSession,
      beginSendHandoff: () => () => false, invalidateHistoryRecoveryNavigation: noop, outboxConnectionBlockedNow: () => false,
      getPendingUploadCount: () => 0, outboxRef: { current: [] }, remoteSessionRunning: false, currentTurnStreaming: false,
      offerMobileSessionRebalance: async () => {}, askMobileSessionRebalance: noop, invoke,
      parseMobileLocalSystemCommand: () => null, parseMobileDesktopCommand: () => null, pendingSkillSelectionRef: { current: null },
      blockedSessionModelAtSend: () => null, remoteRetainedCatalog: undefined, remotePendingCatalog: undefined,
      composerDeviceProviders: { retainedCatalog: undefined, pendingCatalog: undefined },
      setModelSheetAgentKind: noop, setModelSheetOpen: noop, commandNeedsRemoteSession: () => false,
      extractMobileSessionReferences: () => [], selectMobileSessionRefsForHydration: () => [], outboxDispatchBlockedNow: () => false,
      runtimeOptions: { planModeSupported: true }, permissionModeOrAsk: (mode: string) => mode, dismissPromptRecommendation: noop,
      hydrateComposerMessageReferenceBodies: async (doc: unknown) => doc, resolvePastedSessionLinkLabel: noop,
      requestMessageListFollowLatest: noop, noteLocalSend: noop, hasPastePlaceholders: () => false,
      beginOutboxAttachmentHandoff: async () => ({ prepare: async () => [], release: noop }),
      captureReplacementDraft, retireDraftUploads, removeCachedRewindAttachments, retirePendingComposerDraft,
      syncedComposerDraftRef: b.syncedComposerDraftRef,
      getUploadedOrder: () => undefined,
      getUploadedSource: (id: string) => {
        const uri = staged.get(id);
        const file = b.attachmentsRef.current.find(item => item.id === id);
        return uri && file ? { uri, name: file.name, mimeType: file.mimeType, size: file.size, kind: file.category === 'image' ? 'image' : 'file' } : undefined;
      },
      retainComposerUploads, durableOutboxUploadUri,
      removeOutboxFiles: async () => {},
      readComposerDocumentDraftSync: () => b.composerDocumentRef.current,
      saveComposerDraft: b.saveComposerDraft, saveComposerDocumentDraft: b.saveComposerDocumentDraft, clearQuotes: b.clearQuotes,
      attachmentPreviews: {}, incomingShareSlotOrder: () => undefined, buildOutboxItem, createOutboxClientId: () => 'cold-send',
      status: 'online', holdBackgroundConnection: () => noop, beginBackgroundWork: noop,
      isPendingPlainText: () => false, hasOutboxBackgroundSend: () => false, beginOutboxBackgroundSend: () => noop, mobileDebugLog: noop,
      mobileDurableOutbox, rememberSentAttachmentPreviews: noop,
      releaseUploadedSources: (ids: string[]) => {
        for (const id of ids) {
          const uri = staged.get(id);
          if (uri) { bytes.delete(uri); staged.delete(id); }
        }
      },
      setMediaAssetAttachments: noop, setAttachmentPreviews: noop, composerAnnotationsRef: { current: null },
      setAttachments: (next: RemoteSerializedAttachment[]) => { b.attachmentsRef.current = next; },
      setAttachmentError: b.setAttachmentError, voiceDictionaryLearningTrackerRef: { current: null }, formatRemoteError: String,
      pendingReplyScope: 'scope', getPendingCompanionReplyQuote: () => null, clearSentCompanionReplyQuote: noop,
      waitForPendingUploads: async () => ({ failedCount: 0 }),
      buildQueuedMessageForEngine: async (_maker: unknown, _session: unknown, text: string, _date: Date, _clientId: string | undefined, opts: Record<string, unknown>) => ({
        clientId: 'direct-send', text, ...opts,
      }),
      prepareMobileQueuedSessionReferences: async (draft: unknown) => draft,
      markQueueItemSending: noop, clearQueueItemSending: noop,
      readAuthoritativeEnqueueAcceptance: async () => false,
      prePlanPermissionModeRef: { current: 'ask' },
      connectionEpoch: 1,
      ...overrides,
    };
    return (page('send', bindings) as (opts?: Record<string, unknown>) => Promise<boolean | undefined>);
  }

  it.each([
    'edit then leave',
    'edit then leave last slot',
    'edit with new upload then leave',
    'edit then stay',
    'leave during save',
    'edit then leave during save',
    'leave and reopen typing during save',
    'read completes during save while editing',
    'read completes during save after leaving',
    'read completes during save then crash reconcile',
    'direct send attachment only then leave',
    'save fails keeps queued upload',
    'message edit resend keeps cold upload',
  ] as const)(
    'retires sent uploads from pending cold-read hydration without losing newer input (%s)', async mode => {
      const hidden = mode === 'edit then leave last slot' ? 19 : 18;
      const { current, snapshot, old, writes, finishRead } = await openColdReplacement(hidden);
      const { b } = current;
      const initialText = mode === 'leave during save' || mode === 'read completes during save after leaving' ? 'first' : '';
      if (initialText) current.applyComposerDocument(textComposerDocument(initialText));
      const sentFile = await pickFor(current, 'a.png');
      let newerFile: RemoteSerializedAttachment | undefined;
      let reopenedDuringSave: Awaited<ReturnType<typeof open>> | undefined;
      await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
      let releaseAdd!: () => void;
      const addPaused = new Promise<void>(resolve => { releaseAdd = resolve; });
      const addSpy = vi.spyOn(mobileDurableOutbox, 'add').mockImplementationOnce(async record => {
        if (mode === 'save fails keeps queued upload') throw new Error('save failed');
        if (mode === 'edit then leave' || mode === 'edit then leave last slot' || mode === 'edit then stay'
          || mode === 'edit with new upload then leave' || mode === 'read completes during save while editing') {
          current.applyComposerDocument(textComposerDocument('next'));
        }
        if (mode === 'edit with new upload then leave') {
          newerFile = await pickFor(current, 'c.png');
        }
        if (mode === 'edit then leave during save') {
          current.applyComposerDocument(textComposerDocument('next'));
        }
        if (mode === 'leave during save' || mode === 'edit then leave during save'
          || mode === 'leave and reopen typing during save' || mode === 'read completes during save after leaving') {
          b.outboxSessionAliveRef.current = 'other';
          unmount();
        }
        if (mode === 'leave and reopen typing during save') {
          reopenedDuringSave = await open('host', 's1', true);
          reopenedDuringSave.applyComposerDocument(textComposerDocument('fresh'));
        }
        if (mode === 'read completes during save while editing' || mode === 'read completes during save after leaving') {
          await finishRead();
        }
        if (mode === 'read completes during save then crash reconcile') {
          current.applyComposerDocument(textComposerDocument('next'));
          await finishRead();
        }
        await addPaused;
        addSpy.mockRestore();
        await mobileDurableOutbox.add(record);
        if (mode === 'read completes during save then crash reconcile') {
          setMobileAuthOwner('crashed');
        }
      });
      const storedBeforeLeave = () => {
        if (mode === 'leave during save' || mode === 'read completes during save after leaving') return textComposerDocument('first');
        return b.composerDocumentRef.current;
      };
      const directSendOverrides = mode === 'direct send attachment only then leave' ? {
        currentSession: { ...session, id: 's1', workingDir: '/repo', permissionMode: 'plan' },
        readSessionRowNow: () => ({ ...session, id: 's1', workingDir: '/repo', permissionMode: 'plan' }),
        runtimeOptions: { planModeSupported: false, permissionOptions: [{ id: 'ask' }] },
        maker: {
          ...b.maker,
          input: { enqueue: vi.fn(async () => ({ sessionId: 's1', pendingQueue: [] })) },
          setPermissionMode: vi.fn(async () => {}),
        },
        remoteSessionStore: {
          setGoalStatus: vi.fn(), acquireSessionMessageWork: () => ({ release: vi.fn() }), getSessionDeviceId: () => 'host',
          getSessions: () => [{ ...session, id: 's1', workingDir: '/repo', permissionMode: 'plan' }],
          getInputProjection: () => ({ sessionId: 's1', pendingQueue: [], steeringQueueClientIds: [], queueAbortPending: false }),
          captureInputProjectionRemoteEpoch: () => 1, captureInputProjectionAuthorityEpoch: () => 1,
          setInputProjectionOptimistically: vi.fn(), setInputProjectionIfCurrent: vi.fn(),
          isSessionRunning: () => false, getPendingInteractions: () => [], isCurrentReplyStreaming: () => false,
        },
      } : {};
      const sendFn = runPageSend(current, {
        readComposerDocumentDraftSync: storedBeforeLeave,
        ...directSendOverrides,
      });
      let accepted: boolean | undefined;
      try {
        const sendPromise = mode === 'message edit resend keeps cold upload'
          ? sendFn({ documentOverride: textComposerDocument('edited'), messageEditResend: true })
          : sendFn();
        releaseAdd();
        accepted = await sendPromise;
      } finally {
        addSpy.mockRestore();
      }
      if (mode === 'save fails keeps queued upload') {
        expect(accepted).toBe(false);
        unmount();
        await finishRead();
        leave();
        const back = await open('host', 's1', true);
        expect(back.b.attachmentsRef.current.map(f => f.name)).toEqual(['a.png']);
        expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
        return;
      }
      expect(accepted).toBe(true);
      if (mode === 'read completes during save then crash reconcile') {
        setMobileAuthOwner('account');
        leave();
        await mobileDurableOutbox.activate('');
        await mobileDurableOutbox.activate(getMobileAuthOwner().accountKey);
        await mobileDurableOutbox.reconcileDrafts();
        const back = await open('host', 's1', true);
        expect(back.b.draftRef.current).toBe('next');
        expect(back.b.attachmentsRef.current).toEqual([]);
        expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
        return;
      }
      if (mode !== 'edit then stay' && mode !== 'leave during save' && mode !== 'edit then leave during save'
        && mode !== 'leave and reopen typing during save'
        && mode !== 'read completes during save after leaving' && mode !== 'read completes during save while editing') {
        unmount();
      }
      if (mode !== 'read completes during save while editing' && mode !== 'read completes during save after leaving') {
        await finishRead();
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
      if (mode === 'message edit resend keeps cold upload') {
        leave();
        const back = await open('host', 's1', true);
        expect(back.b.attachmentsRef.current.map(f => f.name)).toEqual([sentFile.name]);
        return;
      }
      const expectedNames = newerFile ? [newerFile.name] : [];
      const expectedText = mode === 'leave and reopen typing during save' ? 'fresh' : mode.includes('edit') ? 'next' : '';
      if (mode !== 'read completes during save while editing' && mode !== 'read completes during save after leaving') {
        expect(writes.filter(op => op === 'addAttachment')).toHaveLength(expectedNames.length);
      }
      leave();
      const back = await open('host', 's1', true);
      expect(back.b.draftRef.current).toBe(expectedText);
      expect(back.b.attachmentsRef.current.map(f => f.name)).toEqual(expectedNames);
      expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
    },
  );

  it.each(['upload only', 'with text', 'last slot', 'removed', 'sent', 'paused', 'account changed', 'reversed reads',
    'reopened', 'reopened full', 'next upload'])(
    'finishes a cold draft in its original scope after leaving (%s)', async mode => {
      const hidden = mode === 'last slot' || mode === 'reopened full' ? 19 : 18;
      const { current, snapshot, old, writes, finishRead } = await openColdReplacement(hidden);
      const { b } = current;
      const text = mode === 'with text' ? 'new' : '';
      if (text) current.applyComposerDocument(textComposerDocument(text));
      const a = await pickFor(current, 'a.png');
      const bFile = await pickFor(current, 'b.txt');
      if (mode === 'removed') {
        b.attachmentsRef.current = [bFile];
        b.syncedComposerDraftRef.current!.syncRemovedAttachment(a.id);
      }
      if (mode === 'sent') {
        b.attachmentsRef.current = [];
        b.syncedComposerDraftRef.current!.clearSyncedDraft('sent');
      }
      const leftAt = Date.now();
      if (mode === 'paused') await current.render({ connected: true, paused: true });
      else unmount();
      const returned = mode.startsWith('reopened') || mode === 'next upload' ? await open('host', 's1', mode === 'next upload') : undefined;
      if (mode === 'next upload') await pickFor(returned!, 'c.png');
      if (mode === 'account changed') setMobileAuthOwner('other');
      await vi.advanceTimersByTimeAsync(1000);
      await finishRead(mode === 'reversed reads');
      expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
      if (mode === 'account changed') {
        expect(writes).toEqual([]);
        expect(readSyncedComposerDraftSync('host', 's1')).toBeUndefined();
        return;
      }
      if (mode === 'next upload') {
        expect(returned!.b.attachmentsRef.current.map(file => file.name)).toEqual(['c.png']);
        expect(await deliver(await prepareDelivery(returned!.b.attachmentsRef.current))).toEqual(['c.png']);
        return;
      }
      const names = mode === 'sent' ? [] : mode === 'removed' ? [bFile.name] : [a.name, bFile.name];
      if (returned) expect(returned.b.attachmentsRef.current.map(file => file.name)).toEqual(names);
      if (hidden === 19) expect(readSyncedComposerDraftSync('host', 's1')?.localUploads).toMatchObject([
        { id: bFile.id, expiresAt: leftAt + 86_400_000 },
      ]);
      expect(writes).toEqual(names.map(() => 'addAttachment'));
      expect(snapshot.attachments.slice(hidden).map(file => file.name)).toEqual(names.slice(0, 20 - hidden));
      leave();
      const back = await open();
      expect(back.b.draftRef.current).toBe(text);
      expect(back.b.attachmentsRef.current.map(file => file.name)).toEqual(names);
      await back.render({ connected: true });
      expect(back.b.attachmentsRef.current.map(file => file.name)).toEqual(names);
      if (names.length) expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual(names);
      expect(writes.filter(op => op === 'addAttachment')).toHaveLength(names.length);
      expect(snapshot.attachments.slice(0, hidden)).toEqual(old);
    },
  );

  it.each(['online', 'offline', 'slow', 'empty', 'push', 'second read first', 'left', 'upload', 'sent', 'sent then left', 'sent previous', 'sent previous left'])(
    'excludes the previous upload when typing during a cold draft read (%s)', async mode => {
      const previous = mode.includes('previous') ? 'discarded' : '';
      const { snapshot, old, writes, finishRead, current } = await openColdReplacement(1, previous, mode !== 'offline');
      current.applyComposerDocument(textComposerDocument('first'));
      const sent = mode.startsWith('sent');
      const text = mode === 'empty' || sent ? '' : 'replacement';
      if (sent) current.b.sendInFlightRef.current = true;
      current.applyComposerDocument(textComposerDocument(text));
      if (mode.endsWith('left')) unmount();
      if (mode === 'upload') {
        const upload = buildMobileUploadedAttachment({ ossKey: 'new/b.png', name: 'b.png', size: 3, sha256: 'b'.repeat(64) })!;
        current.b.attachmentsRef.current = [upload];
        current.b.syncedComposerDraftRef.current!.syncUploadedAttachment(upload);
      }
      if (mode === 'push') {
        const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
        act(() => push('host', { ...snapshot, op: 'addAttachment', draft: snapshot }));
      }
      if (mode === 'slow') await vi.advanceTimersByTimeAsync(500);
      await finishRead(mode === 'second read first');
      if (mode === 'offline') await current.render({ connected: true });
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      const expected = mode === 'upload' ? ['b.png'] : [];
      expect(current.b.attachmentsRef.current.map(file => file.name)).toEqual(expected);
      expect(current.b.draftRef.current).toBe(text);
      expect(snapshot.attachments.slice(0, old.length)).toEqual(old);
      leave();
      const back = await open('host', 's1', true);
      expect(((await back.resend()).files ?? []).map(file => file.name)).toEqual(expected);
      expect(back.b.draftRef.current).toBe(text);
      expect(snapshot.text).toBe(text);
      expect(writes).toEqual(sent && !previous ? [] : mode === 'upload' ? ['addAttachment', 'setText'] : ['setText']);
    },
  );

  it.each(['receipt', 'reconnect', 'failed removal', 'sent', 'reopened', 'reopened offline'])(
    'removes only the discarded new upload when the last slot is confirmed (%s)', async mode => {
      const { next, snapshot, old, writes, finish, pick } = await startReplacement(19, 'both');
      const a = await pick('a.png');
      const b = await pick('b.txt');
      const local = localDraftAttachment('host', 's1', a.id)!;
      let current = next;
      if (mode.startsWith('reopened')) {
        leave();
        current = await open('host', 's1', mode === 'reopened');
      }
      current.b.attachmentsRef.current = current.b.attachmentsRef.current.filter(file => file.id !== a.id);
      current.b.syncedComposerDraftRef.current!.syncRemovedAttachment(a.id);
      expect(bytes.has(local.path)).toBe(false);
      if (mode === 'sent') next.b.syncedComposerDraftRef.current!.clearSyncedDraft('sent');
      if (mode === 'reconnect') {
        await next.render({ connected: false });
        await next.render({ connected: true });
      }
      if (mode === 'failed removal') invoke.mockRejectedValueOnce(new Error('offline'));
      await act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
      leave();
      const back = await open('host', 's1', true);
      expect(snapshot.attachments).toEqual(old);
      expect(writes).toEqual(['addAttachment', 'addAttachment', 'removeAttachment']);
      expect(readSyncedComposerDraftSync('host', 's1')?.pendingRemovedAttachmentIds ?? []).toEqual([]);
      if (mode === 'sent') expect(back.b.attachmentsRef.current).toEqual([]);
      else expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual([b.name]);
    },
  );

  it.each(['removed', 'cleared', 'accepted', 'rejected', 'expired'] as const)(
    'settles a late upload when %s without touching a different task', async mode => {
      const { a, b, finish, snapshot, writes, next } = await fillDraft(19, 'txt', 'b');
      const local = localDraftAttachment('host', 's1', b.id)!;
      expect(bytes.get(local.path)).toBe('x-b');
      if (mode === 'removed') next.b.syncedComposerDraftRef.current!.syncRemovedAttachment(b.id);
      if (mode === 'cleared') next.b.syncedComposerDraftRef.current!.clearSyncedDraft();
      if (mode === 'expired') await vi.advanceTimersByTimeAsync(86_400_000);
      if (mode !== 'rejected') snapshot.attachments.shift();
      expect(bytes.has(local.path)).toBe(mode === 'accepted' || mode === 'rejected');
      leave();
      const away = await open('host', 's2');
      await act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
      expect(away.b.attachmentsRef.current).toEqual([]);
      expect(bytes.has(local.path)).toBe(mode === 'rejected');
      leave();
      const back = await open();
      const names = mode === 'cleared' ? [] : mode === 'accepted' || mode === 'rejected' ? [a.name, b.name] : [a.name];
      expect(back.b.attachmentsRef.current.map(f => f.name)).toEqual(names);
      if (mode === 'accepted') expect(back.b.attachmentsRef.current[1].path).toBe('/host/drafts/b.txt');
      await back.render({ connected: true });
      expect(back.b.attachmentsRef.current.map(f => f.name)).toEqual(names);
      expect(writes).toEqual(['addAttachment', 'addAttachment', ...(mode === 'removed' ? ['removeAttachment'] : [])]);
      if (mode === 'removed') expect(snapshot.attachments.some(file => file.id === b.id)).toBe(false);
    },
  );

  it('preserves the picked order when the second upload takes the last slot first', async () => {
    const { a, b, finish, old, snapshot } = await fillDraft(19, 'png', 'a');
    const first = localDraftAttachment('host', 's1', a.id)!;
    expect(bytes.get(first.path)).toBe('x-a');
    expect(localDraftAttachment('host', 's1', b.id)).toBeUndefined();
    leave();
    const next = await open('host', 's1', true);
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
    expect(next.b.attachmentsRef.current.map(f => f.id)).toEqual([a.id, b.id]);
    expect(await deliver(await prepareDelivery(next.b.attachmentsRef.current))).toEqual([a.name, b.name]);
    expect(snapshot.attachments.slice(0, 19)).toEqual(old);
  });

  it.each(['typing', 'uploading', 'picked', 'reconnect', 'warm', 'confirmed', 'clean',
    'first read failed', 'first read late', 'second read failed'])(
    'keeps skipped uploads and their offline text out of a newer draft (%s)', async mode => {
      const { b, next, snapshot, writes } = await fillDraft(mode === 'confirmed' ? 18 : 19, mode === 'clean' ? 'png' : 'txt');
      const local = localDraftAttachment('host', 's1', b.id);
      expect(!!local).toBe(mode !== 'confirmed');
      await next.render({ connected: false });
      const previous = mode === 'clean' ? '' : 'offline';
      if (previous) next.applyComposerDocument(textComposerDocument(previous));
      await vi.advanceTimersByTimeAsync(500);
      if (mode === 'warm') unmount();
      else leave();
      let finishRead: (() => void) | undefined;
      if (mode === 'first read failed') readItem.mockRejectedValueOnce(new Error('read failed'));
      if (mode === 'first read late' || mode === 'second read failed') {
        readItem.mockImplementationOnce(key => {
          const value = disk.get(key) ?? null;
          return new Promise(resolve => { finishRead = () => resolve(value); });
        });
        if (mode === 'second read failed') readItem.mockRejectedValueOnce(new Error('read failed'));
      }
      const text = mode === 'picked' || mode === 'uploading' ? '' : 'fresh';
      const current = await open('host', 's1', mode !== 'reconnect', text ? undefined : mode, text);
      if (finishRead) await act(async () => finishRead?.());
      if (mode === 'reconnect') await current.render({ connected: true });
      expect(current.b.draftRef.current).toBe(text);
      expect(snapshot.text).toBe('');
      expect(writes).toEqual(['addAttachment', 'addAttachment']);
      const expected = mode === 'picked' ? [picked] : [];
      expect(current.b.attachmentsRef.current).toEqual(expected);
      expect(readSyncedComposerDraftSync('host', 's1')?.text).toBe(previous);
      current.applyComposerDocument(textComposerDocument('newer'));
      await vi.advanceTimersByTimeAsync(500);
      expect(snapshot.text).toBe('newer');
      expect(current.b.attachmentsRef.current).toEqual(expected);
      if (local) expect(bytes.has(local.path)).toBe(false);
      leave();
      const back = await open();
      expect(back.b.attachmentsRef.current).toEqual([]);
      expect((await back.resend()).text).toBe('newer');
    },
  );

  it.each(['remove', 'success', 'failure'])('ignores a skipped draft settling after reopen (%s)', async mode => {
    const { a, next, snapshot, writes } = await fillDraft(19, 'png');
    next.applyComposerDocument(textComposerDocument('previous'));
    let settle!: () => void;
    if (mode === 'remove') {
      await vi.advanceTimersByTimeAsync(500);
      await next.render({ connected: false });
      next.b.attachmentsRef.current = next.b.attachmentsRef.current.filter(item => item.id !== a.id);
      next.b.syncedComposerDraftRef.current!.syncRemovedAttachment(a.id);
    } else {
      invoke.mockReturnValueOnce(new Promise((resolve, reject) => {
        settle = () => {
          if (mode === 'failure') return reject(new Error('offline'));
          snapshot.text = 'previous';
          snapshot.revision++;
          resolve({ applied: true, draft: snapshot, revision: snapshot.revision });
        };
      }));
    }
    unmount();
    const current = await open('host', 's1', true, undefined, 'fresh');
    if (mode !== 'remove') await act(async () => settle());
    await current.render({ connected: false });
    await current.render({ connected: true });
    expect((await current.resend()).text).toBe('fresh');
    expect(current.b.attachmentsRef.current).toEqual([]);
    expect(writes.slice(2)).toEqual(mode === 'remove' ? ['setText', 'removeAttachment'] : []);
  });

  it('keeps the first deadline through retries and an unusable host reference', async () => {
    const { b, next, snapshot } = await fillDraft(19, 'png');
    const local = localDraftAttachment('host', 's1', b.id)!;
    const deadline = readSyncedComposerDraftSync('host', 's1')!.localUploads![0].expiresAt;
    await vi.advanceTimersByTimeAsync(60_000);
    const attachment = { ...snapshot.attachments[0], id: b.id, name: b.name, size: b.size, mediaUrl: 'https://example.invalid/raw.png' };
    const draft = { ...snapshot, revision: snapshot.revision + 1, attachments: [...snapshot.attachments.slice(1), attachment] };
    invoke.mockImplementationOnce(async () => ({ applied: true, draft, revision: draft.revision, attachment }));
    next.b.syncedComposerDraftRef.current!.syncUploadedAttachment(b);
    await vi.advanceTimersByTimeAsync(500);
    expect(readSyncedComposerDraftSync('host', 's1')!.localUploads![0].expiresAt).toBe(deadline);
    leave();
    const back = await open();
    expect(back.b.attachmentsRef.current[1].path).toBe(local.path);
    expect(bytes.get(local.path)).toBe('x-b');
    vi.setSystemTime(deadline);
    expect(localDraftAttachment('host', 's1', b.id)).toBeUndefined();
    expect(bytes.has(local.path)).toBe(false);
  });

  it('does not adopt a picked file, another stage or a partial copy', async () => {
    const { a } = await fillDraft(18, 'png');
    const original = 'file:///photos/original.png';
    const other = 'file:///docs/outbox-attachment-stage/test/other';
    const partial = staged.get(a.id)!;
    for (const uri of [original, other, partial]) {
      const value = uri === partial ? 'x' : 'x-a';
      bytes.set(uri, value);
      expect(claimDraftUpload('host', a, 0, uri)).toBeUndefined();
      expect(bytes.get(uri)).toBe(value);
    }
  });

  it.each(['active', 'startup'])('never extends the first 24-hour deadline (%s)', async mode => {
    const { b, next } = await fillDraft(19, 'png');
    const local = localDraftAttachment('host', 's1', b.id)!;
    const deadline = readSyncedComposerDraftSync('host', 's1')!.localUploads![0].expiresAt;
    expect(deadline - Date.now()).toBe(86_400_000 - 500);
    await next.render({ connected: false });
    await vi.advanceTimersByTimeAsync(30_000);
    next.applyComposerDocument(textComposerDocument('edit'));
    await vi.advanceTimersByTimeAsync(500);
    leave();
    setMobileAuthOwner('another');
    expect(await readSyncedComposerDraft('host', 's1')).toBeUndefined();
    setMobileAuthOwner('account');
    expect(await readSyncedComposerDraft('other', 's1')).toBeUndefined();
    const live = await open();
    await vi.advanceTimersByTimeAsync(deadline - Date.now() - 1);
    expect(bytes.get(local.path)).toBe('x-b');
    expect(readSyncedComposerDraftSync('host', 's1')!.localUploads![0].expiresAt).toBe(deadline);
    expect(live.b.attachmentsRef.current).toHaveLength(2);
    if (mode === 'startup') {
      leave();
      vi.clearAllTimers();
      vi.setSystemTime(deadline);
      await initializeDraftUploads();
    } else {
      await vi.advanceTimersByTimeAsync(1);
      expect(live.b.attachmentsRef.current.map(file => file.name)).toEqual(['a.png']);
    }
    expect(bytes.has(local.path)).toBe(false);
    expect((await reopenAndResend()).files?.map(file => file.name)).toEqual(['a.png']);
  });

  async function rewindThenUpload() {
    const h = await open('host', 's1', true);
    await h.preview({ text: '', images: [image, inline], files: [file] });
    await h.confirm();
    return uploadImage(h);
  }

  async function uploadImage(h: Awaited<ReturnType<typeof open>>, previous: ComposerDraftAttachment[] = [], leaveBeforeReceipt = false) {
    const name = previous.length ? 'replacement.png' : 'new.png';
    const upload = buildMobileUploadedAttachment({
      ossKey: 'uploads/' + name, name, size: 123, sha256: (previous.length ? 'b' : 'a').repeat(64),
    })!;
    const { id, mimeType, size, ext } = upload;
    const mediaUrl = 'cindy-media://blobs/' + upload.sha256 + '.png';
    const attachment = { id, name, mimeType, size, ext, category: 'image' as const, mediaUrl, addedAt: 2 };
    const draft = { sessionKey: 's1', text: '', attachments: [...previous, attachment], revision: 5 + previous.length, updatedAt: 2 };
    invoke.mockImplementationOnce(async () => {
      if (leaveBeforeReceipt) unmount();
      return { applied: true, revision: draft.revision, draft, attachment };
    });
    h.b.attachmentsRef.current = [...h.b.attachmentsRef.current, upload];
    await act(async () => {
      h.b.syncedComposerDraftRef.current!.syncUploadedAttachment(upload);
      await vi.advanceTimersByTimeAsync(300);
    });
    expect(invoke).toHaveBeenLastCalledWith('host', 'maker:composer-draft:mutate', [
      expect.objectContaining({ op: 'addAttachment', attachment: expect.objectContaining({ id }) }),
    ]);
    return { h, draft, attachment };
  }

  it.each(['upload', 'late upload', 'text', 'late text'] as const)('excludes skipped host files from replacement receipts and pushes (%s)', async mode => {
    const { draft: previous } = await rewindThenUpload();
    leave();
    invoke.mockResolvedValueOnce({ ...previous, draft: previous });
    const uploading = mode === 'upload' || mode === 'late upload';
    const next = await open('host', 's1', true, uploading ? 'uploading' : 'typing');
    next.b.hasAttachmentInput.mockReturnValue(false);
    const draft = uploading ? (await uploadImage(next, previous.attachments, mode === 'late upload')).draft
      : { ...previous, revision: 6, updatedAt: 3, text: 'replacement' };
    const expected = draft.attachments.slice(1).map(({ id }) => ({ id }));
    if (!uploading) {
      invoke.mockResolvedValueOnce({ applied: true, revision: 6, draft });
      next.applyComposerDocument(textComposerDocument(draft.text));
      if (mode === 'late text') unmount();
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      expect(invoke).toHaveBeenLastCalledWith('host', 'maker:composer-draft:mutate', [
        expect.objectContaining({ op: 'setText', text: draft.text }),
      ]);
    }
    if (mode === 'upload' || mode === 'text') {
      const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
      act(() => push('host', { ...draft, op: mode === 'upload' ? 'addAttachment' : 'setText', draft }));
      expect((await next.resend()).files ?? []).toMatchObject(expected);
      await vi.advanceTimersByTimeAsync(500);
    }
    const saved = await reopenAndResend();
    expect(saved.files ?? []).toMatchObject(mode === 'late upload' ? [] : expected);
    expect(saved.text).toBe(draft.text);
    leave();
    invoke.mockResolvedValueOnce({ ...draft, draft });
    const reconnected = await open('host', 's1', true);
    expect((await reconnected.resend()).files ?? []).toMatchObject(expected);
    expect(invoke).toHaveBeenCalledTimes(5);
    if (mode === 'text') {
      const empty = { ...draft, revision: 7, text: '' };
      invoke.mockResolvedValueOnce({ applied: true, revision: 7, draft: empty });
      reconnected.applyComposerDocument(emptyComposerDocument());
      await act(async () => { await vi.advanceTimersByTimeAsync(800); });
      leave();
      expect(await hasSyncedComposerDraft('s1', 'host')).toBe(false);
      invoke.mockResolvedValueOnce({ ...empty, draft: empty });
      const reopened = await open('host', 's1', true);
      expect((await reopened.resend()).files ?? []).toEqual([]);
      const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
      act(() => push('host', { sessionKey: 's1', op: 'clear', draft: null, revision: 8, updatedAt: 8, clearedAt: 8 }));
      act(() => push('host', { ...empty, op: 'addAttachment', revision: 9, draft: { ...empty, revision: 9 } }));
      expect((await reopened.resend()).files).toMatchObject([{ id: previous.attachments[0].id }]);
    }
  });

  it.each(['pending', 'sent'] as const)('keeps the matching rewind stash when editing finishes offscreen (%s)', async mode => {
    const { h, attachment } = await rewindThenUpload();
    const stash = textComposerDocument('stashed');
    h.applyComposerDocument(stash);
    await h.render({ connected: false, paused: true });
    unmount();
    const replacement = mode === 'sent' ? null : textComposerDocument('edited');
    const saved = vi.fn();
    page('persistMessageEditDraft', {
      ...h.b, ...syncedDraft, mergeMessageEditDraft, readComposerDocumentDraftSync: () => stash,
      saveComposerDraft: saved, stashedAttachments: h.b.attachmentsRef.current,
    })('s1', { stash, replacement });
    const text = replacement ? 'edited\n\nstashed' : 'stashed';
    expect(saved).toHaveBeenCalledWith('s1', text);
    await vi.advanceTimersByTimeAsync(500);
    leave();
    const next = await open('host', 's1', false, undefined, text);
    next.applyComposerDocument(textComposerDocument(text + '!'));
    await vi.advanceTimersByTimeAsync(500);
    const sent = await reopenAndResend();
    expect(sent.text).toBe(text + '!');
    expect(sent.files).toMatchObject([{ url: image.url }, inline, file, { id: attachment.id }]);
  });

  it('preserves a skipped draft across host echoes without copying hidden uploads into new text', async () => {
    const { draft } = await rewindThenUpload();
    leave();
    invoke.mockResolvedValueOnce({ sessionKey: 's1', revision: draft.revision, draft });
    const picking = await open('host', 's1', true, 'uploading');
    const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
    act(() => push('host', { sessionKey: 's1', revision: 5, updatedAt: 2, op: 'addAttachment', draft }));
    expect(picking.b.attachmentsRef.current).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    expect((await reopenAndResend()).files).toHaveLength(4);
    leave();
    let finish!: (reply: unknown) => void;
    invoke.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const next = await open('host', 's1', true, 'typing');
    next.applyComposerDocument(textComposerDocument('new'));
    next.applyComposerDocument(textComposerDocument('new draft'));
    await act(async () => finish({ sessionKey: 's1', revision: draft.revision, draft }));
    expect(next.b.attachmentsRef.current).toEqual([]);
    await next.render({ connected: false });
    await vi.advanceTimersByTimeAsync(500);
    const sent = await reopenAndResend();
    expect(sent.text).toBe('new draft');
    expect(sent.files ?? []).toEqual([]);
  });

  it.each(['file-only', 'warm text'])('saves only the upload replacing a skipped draft (%s)', async scenario => {
    const warm = scenario === 'warm text';
    const h = await open('host', 's1', !warm);
    await h.preview({ text: warm ? 'old draft' : '', files: [file] });
    await h.confirm();
    if (warm) unmount();
    else leave();
    const next = await open('host', 's1', true, 'uploading');
    next.b.hasAttachmentInput.mockReturnValue(false);
    const { attachment } = await uploadImage(next);
    const sent = await reopenAndResend();
    expect(sent.files).toMatchObject([{ id: attachment.id, url: attachment.mediaUrl }]);
    expect(sent.text).not.toContain('old draft');
  });

  function submissionPaused(h: Awaited<ReturnType<typeof open>>, editing: { stashedAttachments: RemoteSerializedAttachment[] }) {
    return page('syncedComposerDraft', {
      ...h.b, ...rewindSource, hasStashedRewindAttachments, preserveLocalDraftOnRebind: false, auth: {}, invoke, remoteHistoryAvailable: false,
      queueEditing: null, messageEditing: null, submittingMessageEdit: editing, messageEditSubmitting: true,
      isCompanionSubpage: false, composerDraftHydrated: true,
    }).paused;
  }

  it('leaves draft sync unchanged during an edit with an ordinary upload', async () => {
    const h = await open('host', 's1', true);
    await uploadImage(h);
    expect(h.b.attachmentsRef.current).toHaveLength(1);
    expect(submissionPaused(h, { stashedAttachments: h.b.attachmentsRef.current })).toBe(false);
  });

  async function resumeOffline(h: Awaited<ReturnType<typeof open>>, mode: 'cancel' | 'failed' | 'sent' | 'queue' | 'saved' = 'cancel') {
    const { b, applyComposerDocument } = h;
    const editing = { stashedDocument: b.composerDocumentRef.current, stashedAttachments: b.attachmentsRef.current };
    const bindings = {
      ...b, applyComposerDocument, composerDocumentHasContent, normalizeComposerDocument, composerInputRef: { current: null },
    };
    b.attachmentsRef.current = [picked];
    applyComposerDocument(textComposerDocument('resend'), { persist: false });
    await h.render({ connected: false, paused: true });
    const submitting = mode === 'failed' || mode === 'sent';
    if (submitting) {
      await h.render({ connected: false, paused: submissionPaused(h, editing) });
      expect((await h.resend()).files).toMatchObject([{ id: picked.id }]);
      if (mode === 'sent') {
        b.sendInFlightRef.current = true;
        applyComposerDocument(emptyComposerDocument());
        b.attachmentsRef.current = [];
        b.sendInFlightRef.current = false;
      }
    }
    if (mode === 'queue' || mode === 'saved') {
      page('exitQueueEdit', {
        ...bindings, queueEditingRef: { current: { ...editing, clientId: 'q' } }, setQueueEditing: vi.fn(),
        queueEditLockOwnerRef: { current: null }, queueEditSaveOwnerRef: { current: null },
        discardQueueEditTransientAttachments: vi.fn(),
      })(mode === 'saved');
    } else {
      page('restoreMessageEditStash', bindings)(editing, submitting ? 'merge' : 'replace');
    }
    await h.render({ connected: false });
    expect(b.attachmentsRef.current).toEqual(mode === 'failed' ? [picked, ...editing.stashedAttachments] : editing.stashedAttachments);
  }

  it.each([
    ['failed', 'resend\n\nstashed'], ['sent', 'stashed'], ['cancel', 'stashed'],
    ['queue', 'stashed'], ['saved', 'stashed\n\nresend'],
  ] as const)('restores the stashed attachments before saving the document (%s)', async (mode, text) => {
    const { h, attachment } = await rewindThenUpload();
    h.applyComposerDocument(textComposerDocument('stashed'));
    await resumeOffline(h, mode);
    await vi.advanceTimersByTimeAsync(500);
    const sent = await reopenAndResend();
    expect(sent.text).toBe(text);
    expect(sent.files).toMatchObject([{ url: image.url }, inline, file, { id: attachment.id }]);
  });

  it.each(['failed', 'sent', 'cancel', 'queue', 'saved'] as const)(
    'protects a retained upload through edit and reopen (%s)', async mode => {
      const { a, b } = await fillDraft(19, 'txt');
      leave();
      const h = await open();
      const local = localDraftAttachment('host', 's1', b.id)!;
      h.applyComposerDocument(textComposerDocument('stashed'));
      await resumeOffline(h, mode);
      expect(bytes.get(local.path)).toBe('x-b');
      leave();
      const back = await open();
      const text = mode === 'failed' ? 'resend\n\nstashed' : mode === 'saved' ? 'stashed\n\nresend' : 'stashed';
      expect(back.b.draftRef.current).toBe(text);
      expect(back.b.attachmentsRef.current.map(file => file.id)).toEqual([a.id, b.id]);
      await back.render({ connected: true });
      expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual([a.name, b.name]);
    },
  );

  it.each(['expired', 'accepted'] as const)('reconciles a retained upload %s while editing', async mode => {
    const { a, b, finish, snapshot } = await fillDraft(19, 'txt', 'b');
    leave();
    const h = await open();
    const { b: state } = h;
    const editing = { stashedDocument: state.composerDocumentRef.current, stashedAttachments: state.attachmentsRef.current };
    const uri = editing.stashedAttachments[1].path;
    state.attachmentsRef.current = [picked];
    await h.render({ connected: false, paused: true });
    if (mode === 'expired') await vi.advanceTimersByTimeAsync(86_400_000);
    snapshot.attachments.shift();
    await act(async () => { finish(); await vi.advanceTimersByTimeAsync(500); });
    expect(state.attachmentsRef.current).toEqual([picked]);
    expect(bytes.has(uri)).toBe(false);
    page('restoreMessageEditStash', {
      ...state, applyComposerDocument: h.applyComposerDocument, composerDocumentHasContent, normalizeComposerDocument,
      composerInputRef: { current: null },
    })(editing, 'replace');
    await h.render({ connected: false });
    expect(state.attachmentsRef.current.map(f => f.id)).toEqual(mode === 'expired' ? [a.id] : [a.id, b.id]);
    if (mode === 'accepted') expect(state.attachmentsRef.current[1].path).toBe('/host/drafts/b.txt');
    expect(await deliver(await prepareDelivery(state.attachmentsRef.current))).toEqual(
      mode === 'expired' ? [a.name] : [a.name, b.name],
    );
  });

  it('retains the original upload after a failed edit finishes offscreen', async () => {
    const { a, b, next } = await fillDraft(19, 'png');
    const stash = textComposerDocument('stashed');
    await next.render({ connected: false });
    next.applyComposerDocument(stash);
    await next.render({ connected: false, paused: true });
    unmount();
    const saved = vi.fn();
    page('persistMessageEditDraft', {
      ...next.b, ...syncedDraft, mergeMessageEditDraft, readComposerDocumentDraftSync: () => stash,
      saveComposerDraft: saved, stashedAttachments: next.b.attachmentsRef.current,
    })('s1', { stash, replacement: textComposerDocument('resend') });
    expect(saved).toHaveBeenCalledWith('s1', 'resend\n\nstashed');
    leave();
    const back = await open('host', 's1', false, undefined, 'resend\n\nstashed');
    expect(back.b.attachmentsRef.current.map(f => f.id)).toEqual([a.id, b.id]);
    expect(await deliver(await prepareDelivery(back.b.attachmentsRef.current))).toEqual([a.name, b.name]);
  });

  it.each(['offline', 'online', 'addAttachment', 'setText', 'resumeEdit'] as const)(
    'keeps rewound attachments ahead of a later upload on reload or push (%s)', async delivery => {
      const { h, draft, attachment } = await rewindThenUpload();
      const { id, mediaUrl, name, mimeType } = attachment;
      let current = h;
      if (delivery === 'addAttachment' || delivery === 'setText') {
        const push = vi.mocked(subscribeRemoteComposerDraftChanged).mock.lastCall![0];
        act(() => push('host', { sessionKey: 's1', revision: 5, updatedAt: 2, op: delivery, draft }));
      } else {
        if (delivery === 'resumeEdit') {
          await resumeOffline(h);
          h.applyComposerDocument(textComposerDocument('compare'));
          await vi.advanceTimersByTimeAsync(500);
        }
        leave();
        if (delivery === 'online') invoke.mockResolvedValueOnce({ sessionKey: 's1', revision: 5, draft });
        current = await open('host', 's1', delivery === 'online');
      }
      const sent = await current.resend();
      if (delivery === 'resumeEdit') expect(sent.text).toBe('compare');
      expect(sent.files).toMatchObject([{ url: image.url }, inline, file, { id, url: mediaUrl }]);
      const images = [image, inline, { url: mediaUrl, originalName: name, mimeType }];
      expect(JSON.parse(sent.persistedContent).images).toEqual(images);
      expect(sent.chatMessage.images).toEqual(images);
    },
  );

  it('keeps only the remaining attachments after resuming a partial stash', async () => {
    const { h } = await rewindThenUpload();
    h.b.attachmentsRef.current = h.b.attachmentsRef.current.slice(1, 3);
    await resumeOffline(h);
    h.applyComposerDocument(textComposerDocument('edited again'));
    await vi.advanceTimersByTimeAsync(500);
    expect((await reopenAndResend()).files).toMatchObject([inline, file]);
  });

  it('removes only the upload after resuming offline, even without a matching push', async () => {
    const { h, attachment } = await rewindThenUpload();
    await resumeOffline(h);
    h.b.attachmentsRef.current = h.b.attachmentsRef.current.filter(item => item.id !== attachment.id);
    h.b.syncedComposerDraftRef.current!.syncRemovedAttachment(attachment.id);
    leave();
    const offline = await open();
    expect(invoke).toHaveBeenCalledTimes(2);
    const empty = { sessionKey: 's1', revision: 6, draft: null, clearedAt: 3 };
    invoke.mockResolvedValueOnce({ ...empty, applied: true }).mockResolvedValueOnce(empty);
    await offline.render({ connected: true });
    expect(invoke).toHaveBeenNthCalledWith(3, 'host', 'maker:composer-draft:mutate', [
      expect.objectContaining({ op: 'removeAttachment', attachmentId: attachment.id, baseRevision: 5 }),
    ]);
    expect(invoke).toHaveBeenCalledTimes(4);
    expect((await offline.resend()).files).toMatchObject([{ url: image.url }, inline, file]);
    leave();
    invoke.mockResolvedValueOnce({ ...empty, revision: 7 });
    const next = await open('host', 's1', true);
    expect((await next.resend()).files).toMatchObject([{ url: image.url }, inline, file]);
    expect(invoke).toHaveBeenLastCalledWith('host', 'maker:composer-draft:get', ['s1']);
    expect(invoke).toHaveBeenCalledTimes(5);
  });

  it('retains local references when the host confirms just the text', async () => {
    const { draft } = await rewindWithSyncedText();
    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenLastCalledWith('host', 'maker:composer-draft:mutate', [
      expect.objectContaining({ op: 'setText', text: 'describe' }),
    ]);
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(image.url);
    expect(JSON.stringify(invoke.mock.calls)).not.toContain(file.path);
    leave();
    invoke.mockResolvedValueOnce({ sessionKey: 's1', revision: 5, draft });
    const picking = await open('host', 's1', true, 'uploading');
    expect(picking.b.attachmentsRef.current).toEqual([]);
    await vi.advanceTimersByTimeAsync(500);
    leave();
    const next = await open();
    expect((await next.resend()).files).toMatchObject([{ url: image.url }, file]);
  });

  it('keeps only the remaining references across edits and never restores them in another scope', async () => {
    const h = await open();
    await h.preview({ text: 'before', images: [image, { base64: 'QUJD', mimeType: 'image/png' }], files: [file] });
    await h.confirm();
    h.applyComposerDocument(textComposerDocument('after'));
    await vi.advanceTimersByTimeAsync(500);
    leave();
    expect((await open('other')).b.attachmentsRef.current).toEqual([]);
    leave();
    expect((await open('host', 'other')).b.attachmentsRef.current).toEqual([]);
    leave();
    setMobileAuthOwner('other');
    expect((await open()).b.attachmentsRef.current).toEqual([]);
    leave();
    setMobileAuthOwner('account');
    const next = await open();
    const sent = await next.resend();
    expect(sent.text).toBe('after');
    expect(sent.files).toMatchObject([{ url: image.url }, { base64: 'QUJD' }, file]);
    const [removed] = next.b.attachmentsRef.current.splice(1, 1);
    next.b.syncedComposerDraftRef.current!.syncRemovedAttachment(removed.id);
    leave();
    const reopened = await open();
    expect((await reopened.resend()).files).toMatchObject([{ url: image.url }, file]);
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('rewind to a user message', () => {
  it.each([
    { text: 'describe', images: [image], files: [], paths: [image.url] },
    { text: 'read', images: [], files: [file], paths: [file.path] },
    { text: '', images: [image], files: [file], paths: [image.url, file.path] },
    { text: 'text only', images: [], files: [], paths: [] },
  ])('restores $paths to the composer and the next send', async ({ paths, ...content }) => {
    const h = fixture();
    await h.preview(content);
    expect(h.b.rewindState.kind).toBe('empty');
    expect(h.b.setAttachments).not.toHaveBeenCalled();
    await h.confirm();
    expect(h.b.maker.rewindCommit).toHaveBeenCalledExactlyOnceWith('s1', 'm2', { allowFileRestore: false });
    expect(h.b.draftRef.current).toBe(content.text);
    const sent = await h.resend();
    expect(sent.files?.map(f => f.path) ?? []).toEqual(paths);
    expect(sent.chatMessage.images ?? []).toEqual(content.images);
    expect(sent.chatMessage.files ?? []).toEqual(content.files);
    if (paths.length) expect(h.b.setAttachments).toHaveBeenCalledExactlyOnceWith(sent.files);
  });

  it('keeps the chosen order through a file checkpoint, text edits and a single resend', async () => {
    const h = fixture();
    h.b.maker.rewindPreview.mockResolvedValue({ canRewind: true, filesChanged: ['app.ts'] });
    const second = { ...image, url: 'cindy-media://blobs/' + 'a'.repeat(64) + '.png' };
    const pdf = { path: 'C:\\repo\\report.pdf', name: 'report.pdf' };
    await h.preview({ text: 'before', images: [image, second], files: [file, pdf] });
    expect(h.b.rewindState.kind).toBe('default');
    await h.confirm();
    h.applyComposerDocument(textComposerDocument('after'));
    const sent = await h.resend();
    expect(sent.text).toBe('after');
    expect(sent.files?.map(f => f.path)).toEqual([image.url, second.url, file.path, pdf.path]);
    expect(new Set(sent.files?.map(f => f.id)).size).toBe(4);
    expect(JSON.parse(sent.persistedContent)).toMatchObject({ text: 'after', images: [image, second], files: [file, pdf] });
  });

  it('keeps inline images portable across resend and a second rewind', async () => {
    const h = fixture();
    await h.preview({
      text: '', images: [image, { originalName: inline.originalName, url: 'data:image/png;base64,' + inline.base64 }],
    });
    await h.confirm();
    const sent = await h.resend();
    const persisted = JSON.parse(sent.persistedContent);
    expect(persisted.images).toEqual([image, inline]);
    expect(sent.chatMessage.images).toEqual(persisted.images);
    const next = fixture();
    await next.preview(persisted);
    await next.confirm();
    const resent = await next.resend();
    expect(resent.files).toMatchObject([{ url: image.url }, inline]);
    expect(JSON.parse(resent.persistedContent).images).toEqual([image, inline]);
  });

  it('keeps a quote in place without synthesizing an attachment', async () => {
    const h = fixture();
    const draft = serializeComposerDocument({ version: 1, nodes: [
      { type: 'quote', quote: { text: 'context' } }, { type: 'text', text: 'question' },
    ] });
    await h.preview(draft);
    await h.confirm();
    const sent = await h.resend();
    expect(sent.text).toBe(draft.text);
    expect(sent.chatMessage.quotesEncoded).toBe(true);
    expect(sent.files).toBeUndefined();
  });

  it.each(['failure', 'superseded'])('leaves the existing draft intact on %s', async outcome => {
    const h = fixture();
    h.applyComposerDocument(textComposerDocument('mine'));
    await h.preview({ text: 'describe', images: [image] });
    if (outcome === 'failure') h.b.maker.rewindCommit.mockRejectedValue(new Error('failed'));
    const commit = h.confirm();
    if (outcome === 'superseded') h.b.rewindRequestSeqRef.current++;
    await commit;
    expect(h.b.draftRef.current).toBe('mine');
    expect(h.b.setAttachments).not.toHaveBeenCalled();
  });

  it('ignores a cancelled preview and stale confirmations, including after selecting another file', async () => {
    const h = fixture();
    h.applyComposerDocument(textComposerDocument('mine'));
    await h.preview({ text: 'first', files: [file] });
    const stale = h.confirmation();
    h.cancel();
    await stale();
    expect(h.b.draftRef.current).toBe('mine');
    expect(h.b.maker.rewindCommit).not.toHaveBeenCalled();
    await h.preview({ text: 'second', images: [image] });
    const confirm = h.confirmation();
    await Promise.all([confirm(), confirm()]);
    h.b.attachmentsRef.current = [picked];
    await confirm();
    expect(h.b.maker.rewindCommit).toHaveBeenCalledOnce();
    expect(h.b.setAttachments).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({ url: image.url })]);
    expect(h.b.attachmentsRef.current).toEqual([picked]);
  });

  it.each(['picked', 'uploading', 'editing'])('protects a draft already in use (%s) before committing', async reason => {
    const h = fixture();
    h.applyComposerDocument(textComposerDocument('mine'));
    if (reason === 'picked') h.b.attachmentsRef.current = [picked];
    if (reason === 'uploading') h.b.hasAttachmentInput.mockReturnValue(true);
    if (reason === 'editing') h.b.messageEditingRef.current = {};
    await h.preview({ text: 'before', images: [image] });
    await h.confirm();
    expect(h.b.maker.rewindCommit).not.toHaveBeenCalled();
    expect(h.b.setError).toHaveBeenLastCalledWith('interaction.rewind.draftInUse');
    expect(h.b.draftRef.current).toBe('mine');
    expect(h.b.attachmentsRef.current).toEqual(reason === 'picked' ? [picked] : []);
  });

  it.each(['session', 'device', 'account', 'picked', 'typing', 'uploading'])('does not replace a newer draft on late success (%s)', async change => {
    const h = fixture();
    await h.preview({ text: 'before', images: [image] });
    const pending = h.confirm();
    expect(h.b.maker.rewindCommit).toHaveBeenCalledOnce();
    if (change === 'session') h.b.outboxSessionAliveRef.current = 's2';
    if (change === 'device') h.b.deviceIdRef.current = 'other';
    if (change === 'account') h.b.isMobileAuthOwnerCurrent.mockReturnValue(false);
    if (change === 'picked') h.b.attachmentsRef.current = [picked];
    if (change === 'typing') h.applyComposerDocument(textComposerDocument('new'));
    if (change === 'uploading') h.b.hasAttachmentInput.mockReturnValue(true);
    await pending;
    expect(h.b.draftRef.current).toBe(change === 'typing' ? 'new' : '');
    expect(h.b.setAttachments).not.toHaveBeenCalled();
    expect(h.b.attachmentsRef.current).toEqual(change === 'picked' ? [picked] : []);
    expect(h.b.clearQuotes).not.toHaveBeenCalled();
  });

  it('uses only host references and inline image data from the selected message', async () => {
    const h = fixture();
    await h.preview({
      text: 'describe',
      images: [
        { url: 'xdt-image://s2/other.png' }, { url: 'https://example.invalid/image.png' },
        { url: 'file:///camera/shot.png' }, { url: 'xdt-image://s1/../other.png' },
        { url: 'data:image/svg+xml;base64,QUJD' }, { url: 'data:image/webp;base64,not-valid' },
        { base64: 'QUJD', mimeType: 'image/png' }, image,
      ],
      files: [{ name: 'empty' }, { path: 'https://example.invalid/file' }, { path: '../file' }, file],
    });
    await h.confirm();
    const sent = await h.resend();
    expect(sent.files).toMatchObject([{ base64: 'QUJD' }, { url: image.url }, file]);
    expect(h.b.setAttachmentError).toHaveBeenCalledWith('session.screen.attachmentsNotCarriedBack');
  });
});
