import fs from 'node:fs/promises';
import os from 'node:os';
import * as pinnedDirectory from '../../utils/pinnedDirectory.js';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { COMPOSER_DRAFT_MAX_TEXT_BYTES } from '@cindy/device-link';
import {
  DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH,
  DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH,
} from '../../../shared/desktopRemoteOutboxContract.js';
import {
  DESKTOP_REMOTE_OUTBOX_TTL_MS,
  createDesktopRemoteOutboxStore,
  type DesktopRemoteOutboxCreationRecord,
  type DesktopRemoteOutboxMessageRecord,
} from '../remoteOutboxStoreCore.js';

const BLOB_A = `cindy-media://blobs/${'c'.repeat(64)}.png`;
const BLOB_B = `cindy-media://blobs/${'d'.repeat(64)}.png`;

describe('remoteOutboxStoreCore', () => {
  let tmpDir: string;
  let owner: string;
  let clock: number;

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-remote-outbox-'));
    owner = 'owner-a';
    clock = 1_700_000_000_000;
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  function makeStore() {
    return createDesktopRemoteOutboxStore({
      resolveOwnerScope: () => owner,
      resolveFilePath: () => path.join(tmpDir, owner, 'desktop-remote-outbox.json'),
      now: () => clock,
    });
  }

  describe('the saved original input', () => {
    const original = {
      text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'typed' }] }] },
      builtInSkillIntent: { name: 'demo', commandName: 'demo' },
      voiceDictation: true,
      browserComments: [{ id: 'comment', comment: 'here', screenshotId: 'shot' }],
    };
    const payload = (clientId: string, composerSource: unknown) => ({
      clientId, content: 'sent text', createdAt: new Date(clock).toISOString(),
      attachments: [{ id: 'shot', name: 'shot.png', path: '', ext: '.png', size: 1, category: 'image', url: BLOB_A }],
      composerSource,
    });
    const base = (clientId: string) => ({
      id: clientId, deviceId: 'mac-mini', sessionId: clientId, clientId, createdAt: clock, updatedAt: clock, localSeq: 1, state: 'queued',
    });
    const records = (composerSource: unknown) => [
      { ...base('m1'), kind: 'message', deliveryMode: 'queue', queued: payload('m1', composerSource) },
      { ...base('c1'), kind: 'creation', title: 'Task', createArgs: { agentKind: 'codex' }, firstMessage: payload('c1', composerSource) },
      { ...base('m2'), kind: 'message', deliveryMode: 'queue', queued: payload('m2', original) },
    ];
    const reload = async (composerSource: unknown) => {
      const file = path.join(tmpDir, owner, 'desktop-remote-outbox.json');
      await fs.mkdir(path.dirname(file), { recursive: true });
      await fs.writeFile(file, JSON.stringify({
        version: 1, nextSeq: 4, records: records(composerSource).map((row, index) => ({ ...row, localSeq: index + 1 })),
      }));
      const loaded = await makeStore().list();
      return new Map(loaded.map((row) => [row.clientId, row.kind === 'message' ? row.queued : row.firstMessage]));
    };

    it('survives a restart for both messages and new tasks', async () => {
      const loaded = await reload(original);
      expect(loaded.get('m1')?.composerSource).toEqual(original);
      expect(loaded.get('c1')?.composerSource).toEqual(original);
    });

    it.each([
      ['not an object', 'typed'],
      ['no document', { builtInSkillIntent: original.builtInSkillIntent }],
      ['a broken document', { ...original, text: { type: 'doc', content: [{ type: 'paragraph', content: 'typed' }] } }],
      ['a broken skill', { ...original, builtInSkillIntent: { name: 'demo' } }],
      ['a comment without its screenshot', { ...original, browserComments: [{ id: 'comment' }] }],
      ['too much text', { text: { type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: 'x'.repeat(COMPOSER_DRAFT_MAX_TEXT_BYTES) }] }] } }],
    ])('is dropped alone when it is %s, keeping every record readable', async (_name, damaged) => {
      const loaded = await reload(damaged);
      expect([...loaded.keys()].sort()).toEqual(['c1', 'm1', 'm2']);
      for (const id of ['m1', 'c1']) {
        expect(loaded.get(id)).toMatchObject({ content: 'sent text', attachments: [{ id: 'shot' }] });
        expect(loaded.get(id)).not.toHaveProperty('composerSource');
      }
      expect(loaded.get('m2')?.composerSource).toEqual(original);
    });
  });

  it('persists creation and follow-up message records in strict localSeq order across restarts', async () => {
    const store = makeStore();
    const creation: DesktopRemoteOutboxCreationRecord = {
      kind: 'creation',
      id: 'creation:s1:c1',
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 's1',
      clientId: 'c1',
      createdAt: clock,
      updatedAt: clock,
      localSeq: 0,
      state: 'queued',
      title: 'Offline task',
      createArgs: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c1',
        content: 'first offline message',
        createdAt: new Date(clock).toISOString(),
        attachments: [
          {
            id: 'att-1',
            name: 'shot.png',
            path: '',
            ext: '.png',
            size: 1200,
            category: 'image',
            mimeType: 'image/png',
            url: BLOB_A,
            annotated: true,
            annotationStrokes: [{ kind: 'rect', points: [{ x: 0, y: 0 }, { x: 0.5, y: 0.5 }] }],
            annotationCrop: { x0: 0, y0: 0, x1: 0.6, y1: 0.6 },
          },
        ],
      },
      worktree: {
        enabled: true,
        workingDir: '/repo',
        recoveryKey: 'rk-1',
      },
    };
    const savedCreation = await store.upsert(creation);
    expect(savedCreation.localSeq).toBe(1);

    clock += 100;
    const followUp: DesktopRemoteOutboxMessageRecord = {
      kind: 'message',
      companionId: 'writer',
      id: 'message:s1:c2',
      deviceId: 'mac-mini',
      sessionId: 's1',
      clientId: 'c2',
      createdAt: clock,
      updatedAt: clock,
      localSeq: 0,
      deliveryMode: 'queue',
      state: 'queued',
      queued: {
        clientId: 'c2',
        content: 'second offline message',
        createdAt: new Date(clock).toISOString(),
        attachments: [
          {
            id: 'att-2',
            name: 'annotated.png',
            path: '',
            ext: '.png',
            size: 1500,
            category: 'image',
            mimeType: 'image/png',
            annotationSourceUrl: BLOB_B,
          },
        ],
      },
    };
    const savedFollowUp = await store.upsert(followUp);
    expect(savedFollowUp.localSeq).toBe(2);

    const restarted = makeStore();
    const list = await restarted.list();
    expect(list).toHaveLength(2);
    expect(list[0]).toMatchObject({
      kind: 'creation',
      firstMessage: { attachments: creation.firstMessage.attachments },
    });
    expect(list[1]?.kind).toBe('message');
    expect(list[1]).toMatchObject({ companionId: 'writer' });
    expect(list[0]?.localSeq).toBe(1);
    expect(list[1]?.localSeq).toBe(2);
    expect(restarted.getAllProtectedMediaUrlsSync().sort()).toEqual([BLOB_A, BLOB_B].sort());

    expect(await restarted.remove({ sessionId: 's1', clientId: 'c1', kind: 'creation' })).toBe(true);
    expect((await restarted.list()).map((r) => r.clientId)).toEqual(['c2']);
    expect(await restarted.removeSession('s1')).toBe(1);
    expect(await restarted.list()).toEqual([]);
  });

  it('keeps committed records and sequences on read or rename failure, including TTL normalization', async () => {
    const store = makeStore();
    const file = path.join(tmpDir, owner, 'desktop-remote-outbox.json');
    const message = (id: string, url: string) => ({
      kind: 'message', sessionId: 's', deviceId: 'd', clientId: id, createdAt: clock,
      queued: { clientId: id, content: '', createdAt: 'now', attachments: [{ id: 'a', name: 'a', category: 'image', url }] },
    });
    await store.upsert(message('expired', BLOB_B));
    clock += DESKTOP_REMOTE_OUTBOX_TTL_MS;
    await store.upsert(message('current', BLOB_A));
    clock++;
    const bytes = await fs.readFile(file);
    for (const operation of [
      () => store.removeSession('s'), () => store.remove({ sessionId: 's', clientId: 'current' }),
      () => store.upsert(message('current', BLOB_B)), () => store.upsert(message('new', BLOB_B)),
      () => store.list(),
    ]) {
      const rename = vi.spyOn(pinnedDirectory, 'replacePinnedSibling').mockImplementation(() => { throw new Error('rename failed'); });
      try { await expect(operation()).rejects.toThrow('rename failed'); }
      finally { rename.mockRestore(); }
      expect(await fs.readFile(file)).toEqual(bytes);
      for (const reader of [store, makeStore()]) expect(reader.getAllProtectedMediaUrlsSync().sort()).toEqual([BLOB_A, BLOB_B]);
    }
    const read = vi.spyOn(fs, 'readFile').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    try { await expect(store.upsert(message('new', BLOB_A))).rejects.toThrow('denied'); }
    finally { read.mockRestore(); }
    expect(await fs.readFile(file)).toEqual(bytes);
    expect((await store.list()).map(row => row.clientId)).toEqual(['current']);
  });

  it('isolates records per owner and expires records past TTL', async () => {
    const store = makeStore();
    await store.upsert({
      kind: 'message',
      id: 'm1',
      deviceId: 'd1',
      sessionId: 's1',
      clientId: 'c1',
      createdAt: clock,
      updatedAt: clock,
      localSeq: 0,
      deliveryMode: 'queue',
      state: 'queued',
      queued: { clientId: 'c1', content: 'hi', createdAt: new Date(clock).toISOString() },
    });
    owner = 'owner-b';
    expect(await store.list()).toEqual([]);
    owner = 'owner-a';
    expect(await store.list()).toHaveLength(1);

    clock += DESKTOP_REMOTE_OUTBOX_TTL_MS + 1;
    expect(await store.list()).toEqual([]);
  });

  it('retains all undelivered records beyond 200 entries without evicting the earliest creation', async () => {
    const store = makeStore();
    await store.upsert({
      kind: 'creation',
      id: 'creation:s-bulk:c0',
      deviceId: 'mac-mini',
      deviceName: 'Mac mini',
      sessionId: 's-bulk',
      clientId: 'c0',
      createdAt: clock,
      updatedAt: clock,
      localSeq: 0,
      state: 'queued',
      title: 'Bulk task',
      createArgs: { agentKind: 'claude-code', model: 'claude-sonnet-4-6', workingDir: '/repo' },
      firstMessage: {
        clientId: 'c0',
        content: 'first message must survive',
        createdAt: new Date(clock).toISOString(),
      },
    });
    for (let idx = 1; idx <= 205; idx += 1) {
      await store.upsert({
        kind: 'message',
        id: `message:s-bulk:c${idx}`,
        deviceId: 'mac-mini',
        sessionId: 's-bulk',
        clientId: `c${idx}`,
        createdAt: clock + idx,
        updatedAt: clock + idx,
        localSeq: 0,
        deliveryMode: 'queue',
        state: 'queued',
        queued: {
          clientId: `c${idx}`,
          content: `msg ${idx}`,
          createdAt: new Date(clock + idx).toISOString(),
        },
      });
    }

    const restarted = makeStore();
    const list = await restarted.list();
    expect(list).toHaveLength(206);
    expect(list[0]?.kind).toBe('creation');
    expect(list[0]?.clientId).toBe('c0');
    expect(list[205]?.clientId).toBe('c205');
  });

  it('rejects empty and over-limit sessionId/clientId in remove and removeSession using shared bounds', async () => {
    const store = makeStore();
    const maxClientId = 'c'.repeat(DESKTOP_REMOTE_OUTBOX_MAX_CLIENT_ID_LENGTH);
    const maxSessionId = 's'.repeat(DESKTOP_REMOTE_OUTBOX_MAX_SESSION_ID_LENGTH);

    expect(await store.remove({ sessionId: maxSessionId, clientId: maxClientId })).toBe(false);
    expect(await store.removeSession(maxSessionId)).toBe(0);

    await expect(store.remove({ sessionId: 's1', clientId: '' })).rejects.toThrow('[INVALID_PARAMS]');
    await expect(
      store.remove({ sessionId: 's1', clientId: `${maxClientId}x` }),
    ).rejects.toThrow('[INVALID_PARAMS]');
    await expect(
      store.remove({ sessionId: `${maxSessionId}x`, clientId: 'c1' }),
    ).rejects.toThrow('[INVALID_PARAMS]');
    await expect(store.removeSession('')).rejects.toThrow('[INVALID_PARAMS]');
    await expect(store.removeSession(`${maxSessionId}x`)).rejects.toThrow('[INVALID_PARAMS]');
  });
});
