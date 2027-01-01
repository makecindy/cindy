import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPOSER_DRAFT_GET_CHANNEL, COMPOSER_DRAFT_NEW_SESSION_KEY, type ComposerDraftMutation } from '@cindy/device-link';
import type { BrowserCommentDraftItem } from '@/lib/browserComments';
import type { AttachedFile } from '@/lib/fileTypes';
import { NEW_MAKER_DRAFT_KEY, remoteNewMakerDraftKey } from '@/features/cc-agent/newMakerDraftKeys';
import { createComposerDraftStore } from '../../../main/maker-host/composerDraftsCore.js';

if (process.env.CINDY_TEST_SLOW_FS === '1') vi.setConfig({ testTimeout: 30_000 });

const IMAGE_URL = `cindy-media://blobs/${'a'.repeat(64)}.png`;
const TASK = 'task-1';

function memoryStorage(): Storage {
  const values = new Map<string, string>();
  return {
    get length() { return values.size; },
    clear: () => values.clear(),
    getItem: (key) => values.get(key) ?? null,
    key: (index) => [...values.keys()][index] ?? null,
    removeItem: (key) => { values.delete(key); },
    setItem: (key, value) => { values.set(key, value); },
  };
}

function image(id: string, patch: Partial<AttachedFile> = {}): AttachedFile {
  return {
    id, name: `${id}.png`, path: `clipboard://${id}`, ext: '.png', size: 12, category: 'image',
    mimeType: 'image/png', url: IMAGE_URL, originalName: `${id}.png`, ...patch,
  };
}

const browserComment: BrowserCommentDraftItem = {
  id: 'comment',
  markerNumber: 1,
  pageUrl: 'https://example.com/page',
  target: {
    kind: 'element', point: { x: 1, y: 1 }, viewport: { width: 100, height: 100 }, region: null, selectedText: null,
    immediate: false, targetTag: 'button', targetLabel: 'Go', targetRole: 'button', targetSelector: '#go',
    targetPath: 'html > body > #go', nearbyText: 'Go', themeVariant: 'light', designBaseline: null, markerNumber: 1,
  },
  comment: 'make this larger',
  screenshot: image('comment-shot'),
};

describe('drafts before an automatic restart', () => {
  let root: string;
  let disk: ReturnType<typeof createComposerDraftStore>;
  let mutate: (mutation: ComposerDraftMutation) => Promise<unknown>;
  let emitLocalChanged: ((event: unknown) => void) | undefined;
  let remoteInvoke: ((deviceId: string, channel: string, args: unknown[]) => Promise<unknown>) | undefined;
  let stagedFile: string;

  beforeEach(async () => {
    root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-draft-exit-'));
    await fs.mkdir(path.join(root, 'owner-a'));
    stagedFile = path.join(root, 'notes.txt');
    await fs.writeFile(stagedFile, 'sample');
    emitLocalChanged = undefined;
    remoteInvoke = undefined;
    vi.stubGlobal('localStorage', memoryStorage());
    openDisk();
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    await fs.rm(root, { recursive: true, force: true });
  });

  function openDisk() {
    disk = createComposerDraftStore({
      resolveOwnerScope: () => 'owner-a',
      resolveProfileRoot: () => root,
      resolveFilePath: () => path.join(root, 'owner-a', 'composer-drafts.json'),
      isLocalStagedPathAllowed: () => true,
    });
    mutate = (mutation) => disk.mutate(mutation, { caller: 'local' });
  }

  async function openWindow() {
    // reset-modules: 窗口关掉再打开后，内存里的草稿都没了
    vi.resetModules();
    vi.stubGlobal('window', {
      electronAPI: {
        composerDraft: {
          mutate: (mutation: ComposerDraftMutation) => mutate(mutation),
          list: () => disk.listSnapshot(),
          onChanged: (listener: (event: unknown) => void) => {
            emitLocalChanged = listener;
            return () => { if (emitLocalChanged === listener) emitLocalChanged = undefined; };
          },
        },
        ...(remoteInvoke ? {
          deviceLink: {
            invoke: (deviceId: string, channel: string, args: unknown[]) => remoteInvoke!(deviceId, channel, args),
            onRemotePush: () => () => {},
          },
        } : {}),
      },
    });
    const store = await import('@/lib/composerDraftStore');
    const { collectUnsentWork } = await import('@/lib/unsentWork');
    store.setComposerDraftOwner('owner-a');
    return { store, collectUnsentWork };
  }

  async function reopen(key: string) {
    openDisk();
    const { store, collectUnsentWork } = await openWindow();
    await vi.waitFor(() => expect(store.getDraft(key)).toBeDefined());
    expect(await collectUnsentWork()).toEqual([]);
    return store.getDraft(key);
  }

  it('keeps the words typed a moment ago', async () => {
    const { store, collectUnsentWork } = await openWindow();
    const text = store.plainTextToTiptapDoc('last words');
    store.saveDraft(TASK, { text, attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);
    expect((await reopen(TASK))?.text).toEqual(text);
  });

  it('clears replay staging when a saved draft is edited and reverted back to the saved text', async () => {
    const { store, collectUnsentWork } = await openWindow();
    const saved = store.plainTextToTiptapDoc('hello');
    store.saveDraft(TASK, { text: saved, attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    store.saveDraft(TASK, { text: store.plainTextToTiptapDoc('helloa'), attachments: [] });
    store.saveDraft(TASK, { text: saved, attachments: [] });
    expect(localStorage.length).toBeGreaterThan(0);

    expect(await collectUnsentWork()).toEqual([]);
    expect(localStorage.length).toBe(0);
    expect((await reopen(TASK))?.text).toEqual(saved);
  });

  it('clears matching replay staging left from a previous run on reopen', async () => {
    const { store, collectUnsentWork } = await openWindow();
    const saved = store.plainTextToTiptapDoc('hello');
    store.saveDraft(TASK, { text: saved, attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    store.saveDraft(TASK, { text: store.plainTextToTiptapDoc('helloa'), attachments: [] });
    store.saveDraft(TASK, { text: saved, attachments: [] });
    expect(localStorage.length).toBeGreaterThan(0);

    expect((await reopen(TASK))?.text).toEqual(saved);
    expect(localStorage.length).toBe(0);
  });

  it.each([
    ['with text', 'see these'],
    ['without text', ''],
  ])('keeps attachments %s', async (_name, words) => {
    const { store, collectUnsentWork } = await openWindow();
    const file: AttachedFile = {
      id: 'file', name: 'notes.txt', path: stagedFile, ext: '.txt', size: 6, category: 'text', mimeType: 'text/plain',
    };
    const text = words ? store.plainTextToTiptapDoc(words) : { type: 'doc', content: [{ type: 'paragraph' }] };
    store.saveDraft(TASK, { text, attachments: [image('shot'), file] });
    expect(await collectUnsentWork()).toEqual([]);
    const restored = (await reopen(TASK))?.attachments;
    expect(restored).toHaveLength(2);
    expect(restored).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: 'shot', url: IMAGE_URL }),
      expect.objectContaining({ id: 'file', path: stagedFile }),
    ]));
  });

  it('keeps a new task draft', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(NEW_MAKER_DRAFT_KEY, { text: store.plainTextToTiptapDoc('new'), attachments: [image('shot')] });
    expect(await collectUnsentWork()).toEqual([]);
    expect((await reopen(NEW_MAKER_DRAFT_KEY))?.attachments).toHaveLength(1);
  });

  it('reports an image that only exists in the window', async () => {
    const { store } = await openWindow();
    store.saveDraft(TASK, { text: null, attachments: [image('shot', { url: undefined, base64: 'c2FtcGxl' })] });
    expect(await store.saveComposerDrafts(200)).toBe(false);
  });

  it('keeps quotes and browser comments', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.appendQuoteToDraft(TASK, { text: 'quoted words' });
    store.appendBrowserCommentToDraft(TASK, browserComment);
    expect(await collectUnsentWork()).toEqual([]);
    const draft = await reopen(TASK);
    expect(JSON.stringify(draft?.text)).toContain('quoted words');
    expect(draft?.browserComments).toEqual([expect.objectContaining({ id: 'comment', comment: 'make this larger' })]);
  });

  it.each(['bot-group:g1', 'bot-group:g1:thread:r1', 'queue-edit:task-1:m1'])('reports %s, which is never saved', async (key) => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('hello'), attachments: [] });
    expect(await collectUnsentWork()).toEqual(['draft']);
    store.clearDraft(key);
    expect(await collectUnsentWork()).toEqual([]);
  });

  it('reports a file that is still being added', async () => {
    const { store, collectUnsentWork } = await openWindow();
    const pending = store.trackPendingDraftAttachment(TASK);
    expect(await collectUnsentWork()).toEqual(['attachment']);
    pending.release();
    expect(await collectUnsentWork()).toEqual([]);
  });

  it.each([
    ['fails', () => Promise.reject(new Error('disk full'))],
    ['never finishes', () => new Promise(() => {})],
  ])('reports a draft whose save %s', async (_name, write) => {
    const { store } = await openWindow();
    mutate = write;
    store.saveDraft(TASK, { text: store.plainTextToTiptapDoc('unsaved'), attachments: [] });
    expect(await store.saveComposerDrafts(200)).toBe(false);
  });

  it('retries an attachment the last save missed', async () => {
    const { store, collectUnsentWork } = await openWindow();
    const write = mutate;
    mutate = () => Promise.reject(new Error('busy'));
    store.saveDraft(TASK, { text: null, attachments: [image('shot')] });
    expect(await store.saveComposerDrafts(100)).toBe(false);
    mutate = write;
    expect(await collectUnsentWork()).toEqual([]);
    expect((await reopen(TASK))?.attachments).toHaveLength(1);
  });

  it('keeps text for another computer on this one, but not its files', async () => {
    const { store } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('for the other one'), attachments: [] });
    expect(await store.saveComposerDrafts(200)).toBe(true);
    store.saveDraft(key, { text: null, attachments: [image('shot')] });
    expect(await store.saveComposerDrafts(200)).toBe(false);
  });

  it('waits for cleared text on a draft with attachments before allowing handover', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(TASK, { text: store.plainTextToTiptapDoc('old words'), attachments: [image('shot')] });
    expect(await collectUnsentWork()).toEqual([]);

    const write = mutate;
    let releaseClear!: () => void;
    mutate = (mutation) => new Promise((resolve, reject) => {
      releaseClear = () => { void write(mutation).then(resolve, reject); };
    });
    store.saveDraft(TASK, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [image('shot')] });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    mutate = write;
    releaseClear();
    expect(await collectUnsentWork()).toEqual([]);
    const restored = await reopen(TASK);
    expect(restored?.attachments).toHaveLength(1);
    expect(store.tiptapDocHasContent(restored?.text)).toBe(false);
  });

  it('does not skip save confirmation for rich nodes whose plain text is empty', async () => {
    const { store } = await openWindow();
    const emptyPlainRichDoc = {
      type: 'doc',
      content: [{ type: 'paragraph', content: [{ type: 'mentionChip', attrs: {} }] }],
    };
    mutate = () => new Promise(() => {});
    store.saveDraft(TASK, { text: emptyPlainRichDoc, attachments: [] });
    expect(await store.saveComposerDrafts(100)).toBe(false);
  });

  it('allows a never-typed empty draft to proceed without blocking handover', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(TASK, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);
  });

  it('waits for a fully cleared text-only draft before allowing handover', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(TASK, { text: store.plainTextToTiptapDoc('typed words'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    const write = mutate;
    let releaseClear!: () => void;
    mutate = (mutation) => new Promise((resolve, reject) => {
      releaseClear = () => { void write(mutation).then(resolve, reject); };
    });
    store.saveDraft(TASK, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    mutate = write;
    releaseClear();
    expect(await collectUnsentWork()).toEqual([]);
    expect((await disk.listSnapshot()).drafts).toEqual([]);
  });

  it('waits for removing the last attachment from an attachment-only draft before allowing handover', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(TASK, { text: null, attachments: [image('shot')] });
    expect(await collectUnsentWork()).toEqual([]);

    const write = mutate;
    let releaseRemoval!: () => void;
    mutate = (mutation) => {
      if (mutation.op !== 'removeAttachment') return write(mutation);
      return new Promise((resolve, reject) => {
        releaseRemoval = () => { void write(mutation).then(resolve, reject); };
      });
    };
    store.saveDraft(TASK, { text: null, attachments: [] });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    mutate = write;
    releaseRemoval();
    expect(await collectUnsentWork()).toEqual([]);
    expect((await disk.listSnapshot()).drafts).toEqual([]);
  });

  it('waits for a fully cleared remote task draft before allowing handover', async () => {
    const remoteDisk = createComposerDraftStore({
      resolveOwnerScope: () => 'owner-a',
      resolveProfileRoot: () => root,
      resolveFilePath: () => path.join(root, 'owner-a', 'remote-composer-drafts.json'),
      isLocalStagedPathAllowed: () => true,
    });
    let holdClear = false;
    let releaseClear!: () => void;
    remoteInvoke = (_deviceId, _channel, [mutation]) => {
      const run = () => remoteDisk.mutate(mutation as ComposerDraftMutation, { caller: 'remote', sourceDeviceId: 'desktop' });
      if (!holdClear) return run();
      return new Promise((resolve, reject) => {
        releaseClear = () => { void run().then(resolve, reject); };
      });
    };
    const { store, collectUnsentWork } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('remote words'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    holdClear = true;
    store.saveDraft(key, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    holdClear = false;
    releaseClear();
    expect(await collectUnsentWork()).toEqual([]);
    expect((await remoteDisk.listSnapshot()).drafts).toEqual([]);
  });

  it('waits for clearDraft pushClear before allowing handover', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(TASK, { text: store.plainTextToTiptapDoc('sent words'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    const write = mutate;
    let releaseClear!: () => void;
    mutate = (mutation) => {
      if (mutation.op !== 'clear') return write(mutation);
      return new Promise((resolve, reject) => {
        releaseClear = () => { void write(mutation).then(resolve, reject); };
      });
    };
    store.clearDraft(TASK, { reason: 'sent' });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    mutate = write;
    releaseClear();
    expect(await collectUnsentWork()).toEqual([]);
    expect((await disk.listSnapshot()).drafts).toEqual([]);
  });

  function openRemotePeer() {
    const remoteDisk = createComposerDraftStore({
      resolveOwnerScope: () => 'owner-a',
      resolveProfileRoot: () => root,
      resolveFilePath: () => path.join(root, 'owner-a', 'remote-composer-drafts.json'),
      isLocalStagedPathAllowed: () => true,
    });
    let offline = false;
    remoteInvoke = (_deviceId, channel, args) => {
      if (offline) return Promise.reject(new Error('[NOT_CONNECTED] offline'));
      if (channel === COMPOSER_DRAFT_GET_CHANNEL) return remoteDisk.get(args[0]);
      return remoteDisk.mutate(args[0] as ComposerDraftMutation, { caller: 'remote', sourceDeviceId: 'desktop' });
    };
    return {
      remoteDisk,
      setOffline: (next: boolean) => { offline = next; },
    };
  }

  it('allows clearing remote draft text while offline once persisted locally, and replays clear when peer reconnects', async () => {
    const { remoteDisk, setOffline } = openRemotePeer();
    const { store, collectUnsentWork } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('remote words'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);
    expect((await remoteDisk.listSnapshot()).drafts).toHaveLength(1);

    setOffline(true);
    store.saveDraft(key, { text: { type: 'doc', content: [{ type: 'paragraph' }] }, attachments: [] });
    expect(await store.saveComposerDrafts(200)).toBe(true);
    expect(await collectUnsentWork()).toEqual([]);

    const reopened = await openWindow();
    await reopened.store.waitForComposerDraftHydration();
    setOffline(false);
    await reopened.store.markRemoteDraftDeviceReconnected('other-computer');
    expect((await remoteDisk.listSnapshot()).drafts).toEqual([]);
    expect(reopened.store.tiptapDocHasContent(reopened.store.getDraft(key)?.text)).toBe(false);
  });

  it('allows clearDraft on a remote task while offline once persisted locally, and replays clear on reconnect', async () => {
    const { remoteDisk, setOffline } = openRemotePeer();
    const { store, collectUnsentWork } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('remote sent'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);
    expect((await remoteDisk.listSnapshot()).drafts).toHaveLength(1);

    setOffline(true);
    store.clearDraft(key, { reason: 'sent' });
    expect(await store.saveComposerDrafts(200)).toBe(true);
    expect(await collectUnsentWork()).toEqual([]);

    const reopened = await openWindow();
    await reopened.store.waitForComposerDraftHydration();
    setOffline(false);
    await reopened.store.markRemoteDraftDeviceReconnected('other-computer');
    expect((await remoteDisk.listSnapshot()).drafts).toEqual([]);
    expect(reopened.store.getDraft(key)).toBeUndefined();
  });

  it('allows removing a remote draft attachment while offline once persisted locally, and replays removal on reconnect', async () => {
    const { remoteDisk, setOffline } = openRemotePeer();
    const { store, collectUnsentWork } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: null, attachments: [image('shot')] });
    expect(await collectUnsentWork()).toEqual([]);
    expect((await remoteDisk.listSnapshot()).drafts[0]?.attachments).toHaveLength(1);

    setOffline(true);
    store.saveDraft(key, { text: null, attachments: [] });
    expect(await store.saveComposerDrafts(200)).toBe(true);
    expect(await collectUnsentWork()).toEqual([]);

    const reopened = await openWindow();
    await reopened.store.waitForComposerDraftHydration();
    setOffline(false);
    await reopened.store.markRemoteDraftDeviceReconnected('other-computer');
    expect((await remoteDisk.listSnapshot()).drafts).toEqual([]);
    expect(reopened.store.getDraft(key)?.attachments ?? []).toEqual([]);
  });

  it('blocks handover when persisting an offline remote clear to local storage fails', async () => {
    const { setOffline } = openRemotePeer();
    const { store, collectUnsentWork } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('remote words'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    const originalSetItem = localStorage.setItem;
    localStorage.setItem = () => { throw new Error('quota exceeded'); };
    try {
      setOffline(true);
      store.clearDraft(key, { reason: 'sent' });
      expect(await store.saveComposerDrafts(100)).toBe(false);
    } finally {
      localStorage.setItem = originalSetItem;
    }
  });

  it('retries a failed local attachment removal on the next saveComposerDrafts and allows handover', async () => {
    const { store, collectUnsentWork } = await openWindow();
    store.saveDraft(TASK, { text: null, attachments: [image('shot')] });
    expect(await collectUnsentWork()).toEqual([]);

    const write = mutate;
    mutate = (mutation) => mutation.op === 'removeAttachment' ? Promise.reject(new Error('busy')) : write(mutation);
    store.saveDraft(TASK, { text: null, attachments: [] });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    mutate = write;
    expect(await collectUnsentWork()).toEqual([]);
    expect((await disk.listSnapshot()).drafts).toEqual([]);
  });

  it('keeps a clean hydrated remote draft clean across offline handover so reconnect does not overwrite newer peer text', async () => {
    const { remoteDisk, setOffline } = openRemotePeer();
    const { store, collectUnsentWork } = await openWindow();
    const key = remoteNewMakerDraftKey('other-computer');
    store.saveDraft(key, { text: store.plainTextToTiptapDoc('old remote text'), attachments: [] });
    expect(await collectUnsentWork()).toEqual([]);

    const storageKey = `cindy.remoteComposerDraft.v1:owner:owner-a:${key}`;
    const beforeRaw = localStorage.getItem(storageKey);
    expect(beforeRaw).toBeTruthy();
    const beforeSnapshot = JSON.parse(beforeRaw!) as { updatedAt: number; dirtyText?: boolean };
    expect(beforeSnapshot.dirtyText).toBeUndefined();

    await remoteDisk.mutate({
      op: 'setText',
      sessionKey: COMPOSER_DRAFT_NEW_SESSION_KEY,
      text: 'newer draft on peer',
      richDoc: store.plainTextToTiptapDoc('newer draft on peer') as Record<string, unknown>,
      updatedAt: beforeSnapshot.updatedAt + 10_000,
    }, { caller: 'local' });

    setOffline(true);
    let setTextCalls = 0;
    const baseRemoteInvoke = remoteInvoke!;
    remoteInvoke = (deviceId, channel, args) => {
      const mutation = args[0] as { op?: string } | undefined;
      if (mutation?.op === 'setText') setTextCalls += 1;
      return baseRemoteInvoke(deviceId, channel, args);
    };

    const reopened = await openWindow();
    await reopened.store.waitForComposerDraftHydration();
    expect(reopened.store.getDraft(key)?.text).toEqual(store.plainTextToTiptapDoc('old remote text'));

    expect(await reopened.collectUnsentWork()).toEqual([]);
    expect(setTextCalls).toBe(0);
    const afterSnapshot = JSON.parse(localStorage.getItem(storageKey)!) as { updatedAt: number; dirtyText?: boolean };
    expect(afterSnapshot.dirtyText).toBeUndefined();
    expect(afterSnapshot.updatedAt).toBe(beforeSnapshot.updatedAt);

    setOffline(false);
    await reopened.store.markRemoteDraftDeviceReconnected('other-computer');
    expect((await remoteDisk.listSnapshot()).drafts[0]?.text).toBe('newer draft on peer');
  });

  it('retries a failed local attachment removal even after host sync removes the emptied draft from memory', async () => {
    const { store, collectUnsentWork } = await openWindow();
    const note = store.plainTextToTiptapDoc('note');
    store.saveDraft(TASK, { text: note, attachments: [image('shot')] });
    expect(await collectUnsentWork()).toEqual([]);

    const write = mutate;
    mutate = (mutation) => mutation.op === 'removeAttachment' ? Promise.reject(new Error('busy')) : write(mutation);
    store.saveDraft(TASK, { text: note, attachments: [] });
    expect(await store.saveComposerDrafts(100)).toBe(false);

    emitLocalChanged?.({
      sessionKey: TASK,
      op: 'setText',
      revision: 99,
      updatedAt: Date.now(),
      draft: { sessionKey: TASK, text: '', attachments: [], revision: 99, updatedAt: Date.now() },
    });
    expect(store.getDraft(TASK)).toBeUndefined();

    mutate = write;
    expect(await collectUnsentWork()).toEqual([]);
    expect((await disk.listSnapshot()).drafts[0]?.attachments ?? []).toEqual([]);
  });
});
