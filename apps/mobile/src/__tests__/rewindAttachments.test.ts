import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { describe, expect, it, vi } from 'vitest';
import {
  composerDocumentFromSerializedMessage, composerDocumentProjectedText, composerDocumentsEqual, emptyComposerDocument,
  resolveComposerDraftSyncAction, serializeComposerDocument, textComposerDocument,
} from '@/session/composerDocument';
import { normalizeRemoteMessages } from '@/session/messageNormalize';
import { buildQueuedMessageForEngine } from '@/session/inputProjection';
import { buildOutboxItem, outboxItemAttachments } from '@/session/sessionOutbox';
import * as rewind from '@/session/rewindPreview';
import type { RemoteSerializedAttachment, RemoteSession } from '@/session/types';

function callbacks(path: string, names: string[]) {
  const source = ts.createSourceFile(path, readFileSync(path, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  const compiled = new Map<string, string>();
  function visit(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && names.includes(node.name.text)
      && node.initializer && ts.isCallExpression(node.initializer)) {
      const body = node.initializer.arguments[0].getText(source);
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
const page = callbacks('app/sessions/[sessionId].tsx', ['previewRewindAtMessage', 'confirmRewind', 'cancelRewind', 'applyComposerDocument']);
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

function fixture() {
  const b = {
    getMobileAuthOwner: () => ({}), isMobileAuthOwnerCurrent: vi.fn(() => true),
    deviceIdRef: { current: 'host' }, outboxSessionAliveRef: { current: session.id },
    hasAttachmentInput: vi.fn(() => false), composerDocumentsEqual, t: (key: string) => key,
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
    clearQuotes: vi.fn(), sendInFlightRef: { current: false }, syncedComposerDraftRef: { current: null },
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
    const inline = {
      originalName: 'pixel.png', mimeType: 'image/png',
      base64: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
    };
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
