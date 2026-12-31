import { execFile } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { createDbClientForHandle } from '../../../localDb/client/createDbClientForHandle.js';
import * as schema from '../../../localDb/schema.js';
import { ownerScopedPath } from '../../../dataOwnerPath.js';
import { configureUserDataDir, getUserDataDir } from '../../../userDataPath.js';
import { withBotProfileLocks } from '../../../maker-ipc/botProfileLock.js';
import { captureDomesticImOwnership } from '../../domesticImOwnershipCore.js';
import {
  captureWechatSettings, readWechatChannelSettings, resetWechatWorkingDir,
  writeWechatCompanionBinding, writeWechatWorkingDir,
} from '../channelSettings.js';
import { createDomesticWechatOperations, WechatIM } from '../WechatIMCore.js';
import { createWechatMediaStaging } from '../mediaStagingCore.js';
import { WechatTaskStore } from '../taskStore.js';
import { normalizeWorkingDirForStorage } from '../../../../shared/workingDir.js';
import { blockingLiveTransport, deps, host } from './wechatFixtures.js';

let root: string;
let file: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-regional-'));
  file = path.join(root, 'wechat-channel.json');
  writeWechatWorkingDir(root, root);
  writeWechatCompanionBinding('old', root);
});
afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

it('serializes two process writers, rejects a busy set and preserves both changes on retry', async () => {
  const script = `
    import fs from 'node:fs';
    import path from 'node:path';
    import assert from 'node:assert/strict';
    import { resetWechatWorkingDir, writeWechatCompanionBinding } from './src/main/im/wechat/channelSettings.ts';
    const [root, op] = process.argv.slice(1);
    const mark = name => fs.writeFileSync(path.join(root, name), op);
    const wait = name => {
      const deadline = Date.now() + 10000;
      const cell = new Int32Array(new SharedArrayBuffer(4));
      while (!fs.existsSync(path.join(root, name))) {
        if (Date.now() > deadline) throw Error('timeout ' + name);
        Atomics.wait(cell, 0, 0, 5);
      }
    };
    if (op === 'reset') {
      resetWechatWorkingDir(root, () => {
        if (fs.readdirSync(root).some(name => name.endsWith('.tmp'))) {
          mark('staged');
          wait('busy');
        }
      });
      mark('done');
    } else {
      wait('staged');
      try { assert.throws(() => writeWechatCompanionBinding('new', root), /WECHAT_SETTINGS_BUSY/); }
      finally { mark('busy'); }
      wait('done');
      writeWechatCompanionBinding('new', root);
    }
    if (process.env.CINDY_TEST_SLOW_FS === '1') {
      const sample = globalThis[Symbol.for('cindy.testSlowFs')].first.find(ms => ms > 0);
      assert.ok(sample);
      console.log('positive-delay-ms', op, sample);
    }
  `;
  const children = await Promise.allSettled(['reset', 'set'].map(op => promisify(execFile)(process.execPath,
    ['--import', 'tsx', '--import', '../host/src/loaders/test-slow-fs.ts', '--input-type=module', '-e', script, root, op],
    { cwd: path.resolve(__dirname, '../../../../..'), timeout: 18000 })));
  for (const child of children) {
    if (child.status === 'rejected') throw child.reason;
    if (child.value.stdout) process.stdout.write(child.value.stdout);
  }
  expect(readWechatChannelSettings(root)).toMatchObject({ workingDir: null, companionBotId: 'new' });
  expect(fs.readdirSync(root).sort()).toEqual(['busy', 'done', 'staged', 'wechat-channel.json']);
}, 25000);

it('binds through the configured profile alias and rejects a changed target or revision', () => {
  const previous = getUserDataDir();
  const profile = fs.realpathSync.native(root);
  const alias = path.join(profile, 'alias');
  const physical = path.join(profile, 'physical');
  const replacement = path.join(profile, 'replacement');
  const owner = ownerScopedPath(alias, 'first');
  const direct = ownerScopedPath(physical, 'first');
  const other = ownerScopedPath(physical, 'second');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.mkdirSync(direct, { recursive: true });
  fs.mkdirSync(other);
  fs.mkdirSync(ownerScopedPath(replacement, 'first'), { recursive: true });
  fs.symlinkSync(physical, alias, linkType);
  expect(() => captureWechatSettings(owner)).toThrow('WECHAT_SETTINGS_CHANGED');
  try {
    configureUserDataDir(alias);
    const linkedOwner = ownerScopedPath(alias, 'linked');
    fs.symlinkSync(other, linkedOwner, linkType);
    expect(() => captureWechatSettings(linkedOwner)).toThrow('WECHAT_SETTINGS_CHANGED');
    writeWechatCompanionBinding('buddy', owner);
    expect(readWechatChannelSettings(direct).companionBotId).toBe('buddy');
    const stale = captureWechatSettings(owner);
    writeWechatCompanionBinding('new', direct);
    expect(() => writeWechatCompanionBinding('lost', owner, undefined, stale)).toThrow('WECHAT_SETTINGS_CHANGED');
    const snapshot = captureWechatSettings(owner);
    fs.renameSync(alias, alias + '-old');
    fs.symlinkSync(replacement, alias, linkType);
    expect(() => writeWechatCompanionBinding('lost', owner, undefined, snapshot)).toThrow('WECHAT_SETTINGS_CHANGED');
    expect(() => captureWechatSettings(owner)).toThrow('WECHAT_SETTINGS_CHANGED');
    expect(readWechatChannelSettings(direct).companionBotId).toBe('new');
    expect(fs.readdirSync(owner)).toEqual([]);
    expect(fs.readdirSync(other)).toEqual([]);
  } finally {
    configureUserDataDir(previous);
  }
});

it('rejects locked read EIO, damaged settings, and a stale directory selection', () => {
  const before = fs.readFileSync(file);
  const read = fs.readFileSync.bind(fs);
  const spy = vi.spyOn(fs, 'readFileSync').mockImplementation((...args) => {
    if (args[0] === file && fs.existsSync(file + '.lock')) throw Object.assign(Error('EIO'), { code: 'EIO' });
    return read(...args);
  });
  expect(() => resetWechatWorkingDir(root)).toThrow('EIO');
  spy.mockRestore();
  expect(read(file)).toEqual(before);
  const first = captureWechatSettings(root);
  writeWechatCompanionBinding('new', root);
  expect(() => writeWechatWorkingDir(root, root, undefined, first)).toThrow('WECHAT_SETTINGS_CHANGED');
  expect(readWechatChannelSettings(root).companionBotId).toBe('new');
  fs.writeFileSync(file, '{"version":1,"workingDir":false}');
  expect(() => writeWechatCompanionBinding(null, root)).toThrow('WECHAT_SETTINGS_INVALID');
  expect(read(file, 'utf8')).toContain('false');
});

it('does not publish or clean a successor when the physical owner directory changes before rename', () => {
  const old = path.join(root, 'original');
  const owner = path.join(root, 'owner');
  fs.mkdirSync(owner);
  expect(() => writeWechatCompanionBinding('new', owner, () => {
    if (!fs.readdirSync(owner).some(name => name.endsWith('.tmp'))) return;
    fs.renameSync(owner, old);
    fs.mkdirSync(owner);
    fs.writeFileSync(path.join(owner, 'wechat-channel.json.lock'), 'successor');
  })).toThrow();
  if (!fs.existsSync(old)) {
    expect(process.platform).toBe('win32');
    expect(fs.readdirSync(owner)).toEqual([]);
    return;
  }
  expect(fs.readdirSync(owner)).toEqual(['wechat-channel.json.lock']);
  expect(fs.readFileSync(path.join(owner, 'wechat-channel.json.lock'), 'utf8')).toBe('successor');
});

function fixture(ownerRoot = root) {
  const sql = new Database(path.join(root, 'wechat.sqlite'));
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY, status TEXT, cleared_at INTEGER,
    list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT,
    origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER,
    is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);`);
  sql.exec(fs.readFileSync(path.resolve(__dirname, '../../../../../drizzle/0082_daffy_calypso.sql'), 'utf8'));
  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql, { schema }) });
  const state = { hold: 0, owner: 'A', client: db, check() {} };
  const document = new AbortController();
  function capture(signal: AbortSignal) {
    return captureDomesticImOwnership({
      owner: () => state.owner, profileHoldGeneration: () => state.hold,
      captureLease: (instance, holder) => ({ ...instance, holder, signal, assertCurrent() {}, assertDelivery() {} }),
    }, 'host', 'wechat', 'bot');
  }
  const original = capture(new AbortController().signal);
  const instanceScope = { ...original,
    assertCurrent() { state.check(); original.assertCurrent(); },
    assertDeliveryCurrent: vi.fn(() => original.assertDelivery!()),
  };
  const request = capture(document.signal);
  const live = blockingLiveTransport();
  const credentials = { bindingEpoch: 'epoch', botToken: 'fixture', ilinkBotId: 'bot', userId: 'user',
    baseUrl: 'https://fixture.invalid', boundAt: 1 };
  const im = new WechatIM({ ...deps({ getDbClient: () => state.client, createTransport: () => live,
    host: host({ secretRead: name => name === 'wechat_data_key_v1'
      ? Buffer.alloc(32, 1).toString('base64') : JSON.stringify(credentials) }) }), instanceScope },
  createWechatMediaStaging({ ownerPath: (...parts) => path.join(root, ...parts),
    blobStore: { resolveSafe() { throw Error('unexpected media'); } }, ingestMedia() { throw Error('unexpected ingest'); } }));
  const changed = vi.fn();
  const locks: string[][] = [];
  const ops = createDomesticWechatOperations(im, { ownerRoot: () => ownerRoot,
    withLocks(ids, run) { locks.push(ids); return withBotProfileLocks(ids, run); }, botActive: async () => true, changed });
  const store = new WechatTaskStore(db, Buffer.alloc(32, 1), instanceScope.assertCurrent);
  const activate = () => store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: 1 });
  return { sql, state, activate, live, store, im, ops, changed, request, document, locks, instanceScope };
}

it.each(['root', 'ancestor'])('binds and reassigns a buddy under an approved userData %s link', async mode => {
  const previous = getUserDataDir();
  const target = path.join(root, 'target');
  const link = path.join(root, 'link');
  const suffix = mode === 'root' ? '' : 'CindyGlobal';
  const profile = path.join(link, suffix);
  const physicalOwner = path.join(target, suffix, 'owners', 'A');
  fs.mkdirSync(path.join(target, suffix), { recursive: true });
  fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
  const f = fixture(path.join(profile, 'owners', 'A'));
  try {
    configureUserDataDir(profile);
    await f.ops.setCompanion('first', false, f.request);
    expect(readWechatChannelSettings(physicalOwner).companionBotId).toBe('first');
    await f.ops.setCompanion('second', true, f.request);
    expect(readWechatChannelSettings(physicalOwner).companionBotId).toBe('second');
    expect(f.locks).toEqual([['first'], ['first', 'second']]);
    expect(fs.readdirSync(physicalOwner)).toEqual(['wechat-channel.json']);
  } finally {
    configureUserDataDir(previous);
    f.sql.close();
  }
});

it.each(['hold', 'account', 'database', 'document'])('settles a published change under %s without a second write', async mode => {
  const f = fixture();
  try {
    if (mode === 'hold') { await f.activate(); await f.im.init(); }
    const rename = fs.renameSync;
    const publish = vi.spyOn(fs, 'renameSync').mockImplementation((src, dst) => {
      rename(src, dst);
      if (mode === 'hold') f.state.hold++;
      if (mode === 'account') f.state.owner = 'B';
      if (mode === 'database') f.state.client = { ...f.state.client };
      if (mode === 'document') f.document.abort();
    });
    const pending = f.ops.setCompanion('buddy', true, f.request);
    if (mode === 'hold') {
      await expect(pending).resolves.toMatchObject({ companionBotId: 'buddy' });
      expect(f.instanceScope.assertDeliveryCurrent).toHaveBeenCalled();
      expect(f.changed).toHaveBeenCalledTimes(1);
      expect(f.live.notifyStart).toHaveBeenCalledOnce();
      expect(f.live.notifyStop).toHaveBeenCalledOnce();
      expect(f.im.getState().phase).toBe('disconnected');
    } else {
      await expect(pending).rejects.toThrow();
      expect(f.changed).not.toHaveBeenCalled();
    }
    expect(f.locks).toEqual([['buddy', 'old']]);
    expect(publish).toHaveBeenCalledTimes(1);
    expect(readWechatChannelSettings(root).companionBotId).toBe('buddy');
  } finally { f.sql.close(); }
});

it('writes a chosen working directory under the prior teammate lock', async () => {
  const f = fixture();
  const chosen = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-chosen-')));
  const stored = normalizeWorkingDirForStorage(chosen);
  try {
    await expect(f.ops.setWorkingDirectory(chosen, f.request))
      .resolves.toMatchObject({ workingDir: stored, workingDirAvailable: true, companionBotId: 'old' });
    expect(f.locks).toEqual([['old']]);
    expect(f.changed).toHaveBeenCalledTimes(1);
    expect(readWechatChannelSettings(root).workingDir).toBe(stored);
  } finally {
    f.sql.close();
    fs.rmSync(chosen, { recursive: true, force: true });
  }
});

it('writes desktop reply sync under the prior teammate lock and notifies once', async () => {
  const f = fixture();
  try {
    await expect(f.ops.setSyncDesktopReplies(true, f.request)).resolves.toMatchObject({
      syncDesktopReplies: true, companionBotId: 'old',
    });
    expect(f.locks).toEqual([['old']]);
    expect(f.changed).toHaveBeenCalledTimes(1);
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(true);
    await expect(f.ops.setSyncDesktopReplies(false, f.request)).resolves.toMatchObject({ syncDesktopReplies: false });
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(false);
  } finally { f.sql.close(); }
});

it('writes long-task processing notice under the prior teammate lock and notifies once', async () => {
  const f = fixture();
  try {
    await expect(f.ops.setLongTaskProcessingNotice(false, f.request)).resolves.toMatchObject({
      longTaskProcessingNotice: false, companionBotId: 'old',
    });
    expect(f.locks).toEqual([['old']]);
    expect(f.changed).toHaveBeenCalledTimes(1);
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(false);
    await expect(f.ops.setLongTaskProcessingNotice(true, f.request)).resolves.toMatchObject({ longTaskProcessingNotice: true });
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(true);
  } finally { f.sql.close(); }
});

it.each(['reset', 'set', 'detach', 'sync', 'notice'])('locks the prior teammate and stops %s immediately before publication', async op => {
  const f = fixture();
  const before = fs.readFileSync(file);
  f.state.check = () => { if (fs.readdirSync(root).some(name => name.endsWith('.tmp'))) f.state.hold++; };
  try {
    await expect(op === 'reset' ? f.ops.resetWorkingDirectory(f.request)
      : op === 'set' ? f.ops.setWorkingDirectory(os.tmpdir(), f.request)
        : op === 'sync' ? f.ops.setSyncDesktopReplies(true, f.request)
          : op === 'notice' ? f.ops.setLongTaskProcessingNotice(false, f.request)
          : f.ops.setCompanion(null, false, f.request)).rejects.toThrow();
    expect(f.locks).toEqual([['old']]);
    expect(fs.readFileSync(file)).toEqual(before);
    expect(fs.readdirSync(root).filter(v => /\.(tmp|lock)$/.test(v))).toEqual([]);
    expect(f.changed).not.toHaveBeenCalled();
  } finally { f.sql.close(); }
});

it('rolls back PROCESS_RESTARTED at commit and can retry with an admitted instance', async () => {
  const f = fixture();
  try {
    await f.activate();
    f.sql.exec(`INSERT INTO wechat_inbox(id,binding_epoch,platform_message_id,platform_seq,peer_id,received_at,
      platform_created_at,expires_at,status,payload_json,context_nonce,context_ciphertext,context_tag)
      VALUES('m','epoch','msg',1,'peer',1,1,200,'accepted_running','{}','n','c','t')`);
    const epoch = () => f.sql.prepare('SELECT conversation_epoch FROM wechat_inbox').pluck().get();
    f.state.check = () => { if (f.sql.inTransaction && epoch() === 1) throw Error('exec revoked'); };
    await expect(f.store.advanceConversationEpoch('epoch', 'm', 'peer')).rejects.toThrow('exec revoked');
    expect(epoch()).toBe(0);
    const status = () => f.sql.prepare('SELECT status FROM wechat_inbox').pluck().get();
    f.state.check = () => { if (f.sql.inTransaction && status() === 'interrupted') throw Error('restart revoked'); };
    await expect(f.im.init()).rejects.toThrow('restart revoked');
    expect(status()).toBe('accepted_running');
    expect(f.live.notifyStart).not.toHaveBeenCalled();
    f.state.check = () => {};
    await f.im.init();
    expect(status()).toBe('interrupted');
    expect(f.live.notifyStart).toHaveBeenCalledOnce();
  } finally { try { await f.im.dispose(); } finally { f.sql.close(); } }
});

it('rejects an old poll transaction at its commit boundary', async () => {
  const f = fixture();
  const cursor = () => f.sql.prepare('SELECT sync_cursor FROM wechat_sync_state').pluck().get();
  try {
    await f.activate();
    const poll = Promise.withResolvers<void>();
    vi.mocked(f.live.poll).mockImplementationOnce(async () => { await poll.promise; return { cursor: 'late', messages: [] }; });
    f.state.check = () => { if (f.sql.inTransaction && cursor() === 'late') f.state.hold++; };
    await f.im.init();
    poll.resolve();
    await vi.waitFor(() => expect(f.state.hold).toBeGreaterThan(0));
    expect(cursor()).toBe('');
  } finally {
    try {
      if (f.state.hold) await expect(f.im.dispose()).rejects.toThrow('PRECONDITION_FAILED');
      else await f.im.dispose();
    } finally { f.sql.close(); }
  }
});

it.each(['unbind', 'companion', 'revoked'])('rechecks ownership after a failed stop notification for %s', async mode => {
  const f = fixture();
  try {
    await f.activate();
    await f.im.init();
    vi.mocked(f.live.notifyStop).mockImplementationOnce(async () => {
      if (mode === 'revoked') f.state.hold++;
      throw Error('offline');
    });
    if (mode === 'companion') {
      await f.ops.setCompanion('buddy', true, f.request);
      expect(readWechatChannelSettings(root).companionBotId).toBe('buddy');
      expect(f.live.notifyStart).toHaveBeenCalledTimes(2);
      expect(f.im.getState().phase).toBe('connected');
    } else if (mode === 'revoked') {
      await expect(f.im.unbind(f.request, root)).rejects.toThrow('PRECONDITION_FAILED');
      expect(await f.store.getActiveBinding()).toMatchObject({ bindingEpoch: 'epoch' });
    } else {
      await f.im.unbind(f.request, root);
      expect(await f.store.getActiveBinding()).toBeNull();
    }
    expect(f.live.notifyStop).toHaveBeenCalledOnce();
  } finally { try { await f.im.dispose(); } finally { f.sql.close(); } }
});

it('settles running tasks and claimed sends on policy stop while rejecting new work and revoked commits', async () => {
  const f = fixture();
  const counts = vi.spyOn(WechatTaskStore.prototype, 'countQueuedTasks');
  try {
    await f.activate();
    await f.im.init();
    const store = counts.mock.contexts[0] as WechatTaskStore;
    f.sql.exec(`INSERT INTO wechat_inbox(id,binding_epoch,platform_message_id,platform_seq,peer_id,received_at,
      platform_created_at,expires_at,status,payload_json,context_nonce,context_ciphertext,context_tag)
      VALUES('m','epoch','msg',1,'peer',1,1,200,'accepted_running','{}','n','c','t');
      INSERT INTO wechat_outbox(id,binding_epoch,task_id,client_id,kind,chunk_index,text,status,next_retry_at,created_at)
      VALUES('o','epoch','m','client','text',0,'message','sending',300,1)`);
    const stopped = f.im.setCompatibilityDisabled(true);
    const interrupt = () => store.commitInterrupted({ bindingEpoch: 'epoch', taskId: 'm', now: 100, errorCode: 'ABORTED' });
    const status = () => f.sql.prepare('SELECT status FROM wechat_inbox').pluck().get();
    f.state.check = () => { if (f.sql.inTransaction && status() === 'interrupted') throw Error('revoked'); };
    const revoked = interrupt();
    f.state.check = () => {};
    const interrupted = interrupt();
    const retry = store.recordOutboxFailure({ bindingEpoch: 'epoch', outboxId: 'o', nextRetryAt: 300,
      terminal: false, errorCode: 'ABORTED' });
    const lease = store.leaseNextTask({ bindingEpoch: 'epoch', now: 100 });
    await Promise.all([
      stopped,
      expect(revoked).rejects.toThrow('revoked'),
      expect(interrupted).resolves.toBe(true),
      expect(retry).resolves.toMatchObject({ changed: true }),
      expect(lease).rejects.toThrow(),
    ]);
    await f.im.setCompatibilityDisabled(false);
    expect(status()).toBe('interrupted');
    expect(f.sql.prepare('SELECT status FROM wechat_outbox').pluck().get()).toBe('pending');
  } finally { try { await f.im.dispose(); } finally { f.sql.close(); } }
});
