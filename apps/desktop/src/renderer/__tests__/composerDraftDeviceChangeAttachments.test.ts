// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  COMPOSER_DRAFT_CHANGED_CHANNEL,
  COMPOSER_DRAFT_GET_CHANNEL,
  type ComposerDraftAttachment,
  type ComposerDraftMutation,
} from '@cindy/device-link';
import {
  clearDraft,
  getDraft,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  setComposerDraftRemoteSessionResolver,
  waitForComposerDraftHydration,
  watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import type { AttachedFile } from '@/lib/fileTypes';

const sessionId = 'moved-task';
const pdf = {
  id: 'pdf', name: 'report.pdf', ext: '.pdf', size: 512, category: 'pdf' as const, mimeType: 'application/pdf',
};
const image = {
  id: 'image', name: 'shot.png', ext: '.png', size: 512, category: 'image' as const, mimeType: 'image/png',
};
const blobUrl = (digit: string) => `cindy-media://blobs/${digit.repeat(64)}.png`;

describe('draft attachments after a task moves to another computer', () => {
  let deviceId: string | null;
  let hostAttachments: Record<string, ComposerDraftAttachment[]>;
  let added: Array<{ target: string; attachment: Record<string, unknown> }>;
  let localHost: { revision: number; text: string; attachments: ComposerDraftAttachment[] };
  let pushLocal: (event: unknown) => void;
  let pushRemote: (push: { deviceId: string; channel: string; payload: unknown }) => void;
  const unwatchers: Array<() => void> = [];

  const settled = () => new Promise<void>((resolve) => setImmediate(resolve));

  function answer(target: string, mutation: ComposerDraftMutation) {
    if (mutation.op !== 'addAttachment') return { applied: true, draft: null, revision: 5 };
    added.push({ target, attachment: { ...mutation.attachment } });
    const { id, name, ext, size, category, mimeType } = mutation.attachment;
    return {
      applied: true, draft: null, revision: 5,
      attachment: {
        id, name, ext, size, category, mimeType, addedAt: 1,
        ...(category === 'image' ? { mediaUrl: blobUrl('e') } : { stagedPath: `/${target}/staged/${name}` }),
      },
    };
  }

  async function answerLocally(mutation: ComposerDraftMutation) {
    if (mutation.op === 'addAttachment') {
      added.push({ target: 'local', attachment: { ...mutation.attachment } });
      localHost.attachments.push({ ...mutation.attachment, addedAt: 1 });
    } else if (mutation.op === 'removeAttachment') {
      localHost.attachments = localHost.attachments.filter(({ id }) => id !== mutation.attachmentId);
    } else if (mutation.op === 'setText') {
      localHost.text = mutation.text;
    }
    const revision = ++localHost.revision;
    const empty = !localHost.text && localHost.attachments.length === 0;
    const draft = empty ? null : {
      sessionKey: sessionId, text: localHost.text, attachments: [...localHost.attachments], revision, updatedAt: revision,
    };
    const cleared = empty ? { clearedAt: revision } : {};
    pushLocal({ sessionKey: sessionId, op: mutation.op, draft, revision, updatedAt: revision, ...cleared });
    return { applied: true, draft, revision, ...cleared };
  }

  async function openOn(device: string | null) {
    deviceId = device;
    if (device) unwatchers.push(watchRemoteComposerDraft(device, sessionId));
    await settled();
  }

  async function editDraft(...picked: AttachedFile[]) {
    const draft = getDraft(sessionId);
    saveDraft(sessionId, { text: draft?.text ?? null, attachments: [...(draft?.attachments ?? []), ...picked] });
    await settled();
  }

  beforeEach(async () => {
    localStorage.clear();
    deviceId = null;
    hostAttachments = {};
    added = [];
    localHost = { revision: 10, text: '', attachments: [] };
    pushLocal = () => {};
    pushRemote = () => {};
    Object.assign(window, {
      electronAPI: {
        composerDraft: {
          get: vi.fn(),
          list: async () => ({ drafts: [], revision: 1, clearedBySessionKey: {} }),
          mutate: answerLocally,
          onChanged: (listener: (event: unknown) => void) => {
            pushLocal = listener;
            return () => {};
          },
        },
        deviceLink: {
          invoke: async (device: string, channel: string, args: unknown[]) => {
            if (channel !== COMPOSER_DRAFT_GET_CHANNEL) return answer(device, args[0] as ComposerDraftMutation);
            return {
              sessionKey: sessionId, revision: 2,
              draft: {
                sessionKey: sessionId, text: `text on ${device}`, revision: 2, updatedAt: 1000,
                attachments: hostAttachments[device] ?? [],
              },
            };
          },
          onRemotePush: (listener: typeof pushRemote) => {
            pushRemote = listener;
            return () => {};
          },
        },
      },
    });
    setComposerDraftRemoteSessionResolver(() => deviceId);
    setComposerDraftOwner('device-change-owner');
    await waitForComposerDraftHydration();
  });

  afterEach(() => {
    for (const unwatch of unwatchers.splice(0)) unwatch();
    clearDraft(sessionId);
    setComposerDraftOwner(null);
    setComposerDraftRemoteSessionResolver(undefined);
    resetComposerDraftSyncForTest();
    delete (window as { electronAPI?: unknown }).electronAPI;
    localStorage.clear();
  });

  it.each([
    ['PDF', { ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }],
    ['image with a file path', { ...image, stagedPath: '/stored-on-b/shot.png', mediaUrl: blobUrl('b'), addedAt: 1 }],
  ])('keeps the %s stored on the previous computer in the draft without uploading it to the next one', async (_name, stored) => {
    hostAttachments = { 'computer-b': [stored] };
    await openOn('computer-b');
    await openOn('computer-c');
    await editDraft();
    expect(added).toEqual([]);
    expect(getDraft(sessionId)?.attachments).toEqual([
      expect.objectContaining({ id: stored.id, remoteTargetDeviceId: 'computer-b', remoteStagedPath: stored.stagedPath }),
    ]);
  });

  it.each([['another computer', 'computer-c'], ['this computer', null]])(
    'ignores the file path of an image whose media address was not rewritten when the task moves to %s',
    async (_name, next) => {
      hostAttachments = {
        'computer-b': [{ ...image, stagedPath: '/stored-on-b/shot.png', mediaUrl: blobUrl('b').replace('cindy-media', 'CINDY-MEDIA'), addedAt: 1 }],
      };
      await openOn('computer-b');
      await openOn('computer-c');
      await openOn(next);
      await editDraft();
      expect(added).toEqual([]);
      expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual(['image']);
    },
  );

  it('registers only the newly picked file when the task comes back to this computer, and keeps the other one through its removal', async () => {
    hostAttachments = { 'computer-b': [{ ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }] };
    await openOn('computer-b');
    await openOn('computer-c');
    await openOn(null);
    saveDraft(sessionId, { text: null, attachments: getDraft(sessionId)!.attachments });
    await editDraft({ ...pdf, id: 'new', path: '/picked/new.pdf' });
    expect(added).toEqual([
      { target: 'local', attachment: expect.objectContaining({ id: 'new', stagedPath: '/picked/new.pdf' }) },
    ]);
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual(['pdf', 'new']);

    saveDraft(sessionId, { text: null, attachments: getDraft(sessionId)!.attachments.filter(({ id }) => id !== 'new') });
    await settled();
    expect(localHost.attachments).toEqual([]);
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual(['pdf']);
  });

  it('does not bring back a removed attachment when another window removes the last local file', async () => {
    hostAttachments = { 'computer-b': [{ ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }] };
    await openOn('computer-b');
    await openOn('computer-c');
    await openOn(null);
    saveDraft(sessionId, { text: null, attachments: getDraft(sessionId)!.attachments });
    await editDraft({ ...pdf, id: 'new', path: '/picked/new.pdf' });
    saveDraft(sessionId, { text: null, attachments: getDraft(sessionId)!.attachments.filter(({ id }) => id !== 'pdf') });
    await settled();
    await answerLocally({ op: 'removeAttachment', sessionKey: sessionId, attachmentId: 'new', updatedAt: 99 });
    expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
  });

  it('still uploads a file picked here and already synced elsewhere when the task moves to another computer', async () => {
    await openOn('computer-b');
    await editDraft({ ...pdf, path: '/picked/report.pdf' });
    expect(getDraft(sessionId)?.attachments[0]).toMatchObject({
      path: '/picked/report.pdf', remoteStagedPath: '/computer-b/staged/report.pdf',
    });
    await openOn('computer-c');
    added = [];
    await editDraft();
    expect(added).toEqual([
      { target: 'computer-c', attachment: expect.objectContaining({ id: 'pdf', stagedPath: '/picked/report.pdf' }) },
    ]);
  });

  it('does not reuse the previous computer path after its full record replaces the picked one', async () => {
    await openOn('computer-b');
    await editDraft({ ...pdf, path: '/picked/report.pdf' });
    pushRemote({
      deviceId: 'computer-b', channel: COMPOSER_DRAFT_CHANGED_CHANNEL,
      payload: {
        sessionKey: sessionId, op: 'addAttachment', revision: 6, updatedAt: 6,
        draft: {
          sessionKey: sessionId, text: 'text on computer-b', revision: 6, updatedAt: 6,
          attachments: [{ ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }],
        },
      },
    });
    expect(getDraft(sessionId)?.attachments[0]?.path).toBe('/stored-on-b/report.pdf');
    await openOn('computer-c');
    added = [];
    await editDraft();
    expect(added).toEqual([]);
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual(['pdf']);
  });

  it.each([
    ['a readable local image', { ...image, path: 'clipboard://shot.png', url: blobUrl('a') }, { mediaUrl: blobUrl('a') }],
    ['an image addressed by its content', undefined, { stagedPath: blobUrl('b') }],
  ])('still uploads %s after the task moves', async (_name, picked, source) => {
    if (!picked) hostAttachments = { 'computer-b': [{ ...image, mediaUrl: blobUrl('b'), addedAt: 1 }] };
    await openOn('computer-b');
    if (picked) await editDraft(picked);
    await openOn('computer-c');
    added = [];
    await editDraft();
    expect(added).toEqual([
      { target: 'computer-c', attachment: expect.objectContaining({ id: 'image', ...source }) },
    ]);
  });

  it('uploads only the newly picked file while the task stays on the same remote computer', async () => {
    hostAttachments = { 'computer-b': [{ ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }] };
    await openOn('computer-b');
    await editDraft({ ...pdf, id: 'new', path: '/picked/new.pdf' });
    await editDraft();
    expect(added).toEqual([
      { target: 'computer-b', attachment: expect.objectContaining({ id: 'new', stagedPath: '/picked/new.pdf' }) },
    ]);
  });
});
