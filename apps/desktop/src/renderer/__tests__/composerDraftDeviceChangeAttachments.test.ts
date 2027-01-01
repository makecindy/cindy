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
  flushComposerDraftPersistence,
  getDraft,
  moveDraftToSession,
  resetComposerDraftSyncForTest,
  saveDraft,
  setComposerDraftOwner,
  setComposerDraftRemoteSessionResolver,
  waitForComposerDraftHydration,
  watchRemoteComposerDraft,
} from '@/lib/composerDraftStore';
import { plainTextToComposerDocument } from '@/lib/composerListDocument';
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
      const stored = { ...mutation.attachment, addedAt: 1 };
      const index = localHost.attachments.findIndex(({ id }) => id === stored.id);
      if (index < 0) localHost.attachments.push(stored);
      else localHost.attachments[index] = stored;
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

  it.each([
    ['PDF', 'type', { ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }],
    ['PDF', 'pick another file', { ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }],
    ['image with stagedPath and mediaUrl', 'type', { ...image, stagedPath: '/stored-on-b/shot.png', mediaUrl: blobUrl('b'), addedAt: 1 }],
    ['image with stagedPath and mediaUrl', 'pick another file', { ...image, stagedPath: '/stored-on-b/shot.png', mediaUrl: blobUrl('b'), addedAt: 1 }],
  ] as const)('keeps %s stored only on computer B after viewing B, then C, then returning here (%s)', async (_name, action, stored) => {
    hostAttachments = { 'computer-b': [stored] };
    await openOn('computer-b');
    await openOn('computer-c');
    await openOn(null);
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual([stored.id]);
    added = [];
    if (action === 'pick another file') await editDraft({ ...pdf, id: 'new', path: '/picked/new.pdf' });
    saveDraft(sessionId, {
      text: plainTextToComposerDocument('a'), attachments: getDraft(sessionId)?.attachments ?? [],
    });
    flushComposerDraftPersistence();
    await settled();
    await settled();
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toContain(stored.id);
    expect(added.filter(({ attachment }) => attachment.id === stored.id)).toEqual([]);
  });

  it('clears a stored-only attachment when another window clears the local draft', async () => {
    hostAttachments = { 'computer-b': [{ ...pdf, stagedPath: '/stored-on-b/report.pdf', addedAt: 1 }] };
    await openOn('computer-b');
    await openOn('computer-c');
    await openOn(null);
    saveDraft(sessionId, {
      text: plainTextToComposerDocument('a'), attachments: getDraft(sessionId)?.attachments ?? [],
    });
    flushComposerDraftPersistence();
    await settled();
    await settled();
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual(['pdf']);
    pushLocal({ sessionKey: sessionId, op: 'clear', draft: null, revision: 99, updatedAt: 99, clearedAt: 99 });
    await settled();
    expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
    expect(getDraft(sessionId)?.text ?? null).toBeNull();
  });

  it('drops only the file path of an image whose media address was not rewritten', async () => {
    hostAttachments = {
      'computer-b': [{ ...image, stagedPath: '/stored-on-b/shot.png', mediaUrl: blobUrl('b').replace('cindy-media', 'CINDY-MEDIA'), addedAt: 1 }],
    };
    await openOn('computer-b');
    await openOn('computer-c');
    await editDraft();
    expect(added.filter(({ attachment }) => 'stagedPath' in attachment)).toEqual([]);
    expect(getDraft(sessionId)?.attachments.map(({ id }) => id)).toEqual(['image']);
  });

  const imageWithForeignPath: AttachedFile = {
    ...image, path: '/stored-on-b/shot.png', url: blobUrl('a'),
    remoteTargetDeviceId: 'computer-b', remoteStagedPath: '/stored-on-b/shot.png',
  };

  it('uploads the readable local media of an image without the path from the previous computer', async () => {
    await openOn('computer-c');
    await editDraft(imageWithForeignPath);
    expect(added).toEqual([
      { target: 'computer-c', attachment: expect.objectContaining({ id: 'image', mediaUrl: blobUrl('a') }) },
    ]);
    expect(added[0]!.attachment).not.toHaveProperty('stagedPath');
  });

  it('still moves an image with readable local media to another task draft', async () => {
    const destination = 'moved-destination';
    await editDraft(imageWithForeignPath);
    try {
      expect(moveDraftToSession(sessionId, destination, null)).toBe(true);
      expect(getDraft(destination)?.attachments).toEqual([expect.objectContaining({ id: 'image', url: blobUrl('a') })]);
      expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
    } finally {
      clearDraft(destination);
    }
  });

  describe('when this computer already stored the same attachment', () => {
    beforeEach(async () => {
      const stored = { ...pdf, stagedPath: '/stored-here/report.pdf', addedAt: 1 };
      await answerLocally({ op: 'addAttachment', sessionKey: sessionId, attachment: stored, updatedAt: 1 });
      expect(getDraft(sessionId)?.attachments[0]?.path).toBe('/stored-here/report.pdf');
      hostAttachments = { 'computer-b': [{ ...stored, stagedPath: '/stored-on-b/report.pdf' }] };
      await openOn('computer-b');
      await openOn('computer-c');
      await openOn(null);
      expect(getDraft(sessionId)?.attachments[0]?.path).toBe('/stored-on-b/report.pdf');
    });

    it('drops it once another window removes it', async () => {
      await answerLocally({ op: 'removeAttachment', sessionKey: sessionId, attachmentId: 'pdf', updatedAt: 99 });
      expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
    });

    it('does not bring it back after removing it here and then typing', async () => {
      await editDraft();
      added = [];
      saveDraft(sessionId, { text: plainTextToComposerDocument('a'), attachments: [] });
      flushComposerDraftPersistence();
      await settled();
      await settled();
      expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
      saveDraft(sessionId, { text: plainTextToComposerDocument('later'), attachments: [] });
      flushComposerDraftPersistence();
      await settled();
      await settled();
      expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
      expect(added.filter(({ attachment }) => attachment.id === 'pdf')).toEqual([]);
    });

    it('does not bring it back with the next text update once it is removed here', async () => {
      await editDraft();
      saveDraft(sessionId, { text: getDraft(sessionId)!.text, attachments: [] });
      await settled();
      saveDraft(sessionId, { text: plainTextToComposerDocument('next words'), attachments: [] });
      flushComposerDraftPersistence();
      await settled();
      expect(localHost.text).toBe('next words');
      expect(localHost.attachments).toEqual([]);
      expect(getDraft(sessionId)?.attachments ?? []).toEqual([]);
    });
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
