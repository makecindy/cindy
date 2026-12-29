import assert from 'node:assert/strict';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { createCloudLoginChatOperations, type ChatLoginAssemblyPorts } from './cloud-login-chat-operations-stage5.js';
import type { ScopedAvatarPorts } from '../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';

function gate() {
  let release!: () => void, entered!: () => void;
  const wait = new Promise<void>(r => { release = r; });
  const arrived = new Promise<void>(r => { entered = r; });
  return { arrived, release, stop() { entered(); return wait; } };
}

const keys = [
  ...['open', 'ready', 'close', 'start', 'poll', 'dispatch', 'end'].map(k => 'cloud-login-window:' + k),
  ...['mask', 'mentions', 'status', 'thread', 'react', 'listThreads', 'readers', 'reactors', 'reactors-page', 'createInvite',
    'previewInvite', 'revokeInvite', 'acceptInvite', 'manage', 'ownedBots'].map(k => 'maker:chat-server:' + k),
  'maker:bot-group:get', 'maker:companion-avatar:resolve',
].sort();

test('the private assembly binds exactly the supported operations to the trusted document', async () => {
  let current = true;
  const doc = { id: 1, revision: 3, assertCurrent() { if (!current) throw Error('DOCUMENT_CHANGED'); } };
  const assembly = createCloudLoginChatOperations({
    login: { login: { http: {} } }, capture() { return {
      authority: { principal: 'A:3', requestId: 'one', receiptLifetime: new AbortController().signal, assertWritable() {}, assertReadable() {} },
      rooms: null, avatars: {},
    }; },
  } as unknown as ChatLoginAssemblyPorts);
  const handlers = assembly.forDocument(doc);
  assert.deepEqual(Object.keys(handlers).sort(), keys);
  assert.deepEqual(handlers['maker:chat-server:status'](), { enabled: false, connected: false });
  assert.deepEqual(await handlers['maker:chat-server:ownedBots'](), { ok: false, errorCode: 'HOST_NOT_READY' });
  assert.deepEqual(await handlers['maker:chat-server:reactors-page']({ groupId: 'room', messageId: 'message', emoji: '👍' }),
    { ok: false, errorCode: 'HOST_NOT_READY' });
  current = false;
  assert.throws(() => handlers['maker:chat-server:status'](), /DOCUMENT_CHANGED/);
  assert.throws(() => assembly.forDocument(doc), /DOCUMENT_CHANGED/);
});

test('reopens both account stores after avatar publication, stale cache delivery and a late download', async t => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-chat-avatar-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  for (const owner of ['A', 'B']) {
    await fs.mkdir(path.join(root, owner));
    const db = new DatabaseSync(path.join(root, owner, 'cache.sqlite'));
    try { db.exec('CREATE TABLE images (key TEXT PRIMARY KEY, url TEXT NOT NULL)'); }
    finally { db.close(); }
  }
  let owner = 'A', revision = 1, downloads = 0;
  let downloadGate: ReturnType<typeof gate> | undefined;
  let lookupGate: ReturnType<typeof gate> | undefined;
  const png = new Uint8Array([137, 80, 78, 71]);
  function read(ownerId: string, key: string) {
    const db = new DatabaseSync(path.join(root, ownerId, 'cache.sqlite'), { readOnly: true });
    try { return db.prepare('SELECT url FROM images WHERE key = ?').get(key)?.url as string | undefined; }
    finally { db.close(); }
  }
  const assemble = createCloudLoginChatOperations({
    login: { login: { http: {} } } as ChatLoginAssemblyPorts['login'],
    capture() {
      const captured = owner, epoch = revision;
      const check = () => { if (captured !== owner || epoch !== revision) throw Error('OWNER_CHANGED'); };
      const files: ScopedAvatarPorts = {
        scopeKey: captured,
        localBlob: async () => null,
        get: async key => {
          const url = read(captured, key) ?? null;
          await lookupGate?.stop();
          return url;
        },
        put: async (key, bytes, _mime, beforeCommit) => {
          const destination = path.join(root, captured, 'avatar.png');
          beforeCommit();
          await fs.writeFile(destination, bytes);
          const db = new DatabaseSync(path.join(root, captured, 'cache.sqlite'));
          try {
            beforeCommit();
            db.prepare('INSERT OR REPLACE INTO images VALUES (?, ?)').run(key, destination);
          } finally { db.close(); }
          return destination;
        },
        sniff: bytes => bytes[0] === 137 ? 'image/png' : null,
        fetchFromDevice: async () => { throw Error('unexpected device fetch'); },
        fetchPublic: async (_url, check) => { check(); downloads++; await downloadGate?.stop(); return { buffer: png }; },
      };
      return { authority: { principal: captured + ':' + epoch, requestId: 'read', receiptLifetime: new AbortController().signal, assertReadable: check, assertWritable: check },
        rooms: {} as ReturnType<ChatLoginAssemblyPorts['capture']>['rooms'], avatars: files };
    },
  });
  const document = { id: 4, revision: 1, assertCurrent() {} };
  const resolve = (avatar: string, fetch: boolean) =>
    assemble.forDocument(document)['maker:companion-avatar:resolve']({ avatar, fetch });
  const url = 'https://example.test/avatar';
  const cacheKey = 'companion-avatar:' + url;
  assert.equal(await resolve(url, false), null);
  assert.equal(downloads, 0);
  downloadGate = gate();
  const a = resolve(url, true), concurrent = resolve(url, true);
  await downloadGate.arrived;
  downloadGate.release();
  const mark = Reflect.get(globalThis, Symbol.for('cindy.testSlowFs')) as { first: number[]; seed: number } | undefined;
  const before = mark?.first.length ?? 0;
  const urls = await Promise.all([a, concurrent]);
  assert.deepEqual(urls, [path.join(root, 'A', 'avatar.png'), path.join(root, 'A', 'avatar.png')]);
  if (process.env.CINDY_TEST_SLOW_FS === '1') {
    assert.ok(mark);
    const delays = mark.first.slice(before);
    assert.ok(delays.length && delays.every(delay => delay >= 8 && delay <= 25));
    t.diagnostic('avatar publication seed=' + mark.seed + ' delays_ms=' + delays.join(','));
  }
  assert.deepEqual(new Uint8Array(await fs.readFile(urls[0]!)), png);
  assert.equal(read('A', cacheKey), urls[0]);
  assert.equal(downloads, 1);

  lookupGate = gate();
  const staleHit = resolve(url, false);
  await lookupGate.arrived;
  owner = 'B'; revision++;
  lookupGate.release();
  await assert.rejects(staleHit, /OWNER_CHANGED/);
  lookupGate = undefined;
  assert.equal(await resolve(url, false), null);
  owner = 'A'; revision++;
  downloadGate = gate();
  const staleDownload = resolve(url + '2', true);
  await downloadGate.arrived;
  owner = 'B'; revision++;
  owner = 'A'; revision++;
  downloadGate.release();
  await assert.rejects(staleDownload, /OWNER_CHANGED/);
  assert.equal(read('A', cacheKey + '2'), undefined);
  assert.equal(read('B', cacheKey), undefined);
  assert.deepEqual(await fs.readdir(path.join(root, 'B')), ['cache.sqlite']);
  assert.equal(downloads, 2);
});
