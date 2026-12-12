import { createDingTalkIM } from '@cindy/im';
import type { WechatTransport } from '@cindy/wechat-ilink';
import Database from 'better-sqlite3';
import { WecomGroupNotificationService } from '../../wecomGroupNotification.js';
import { WechatIM, createDomesticWechatOperations } from '../wechat/WechatIM.js';
import { deps, host, fakeDb, blockingLiveTransport } from '../wechat/__tests__/wechatFixtures.js';
import { captureDomesticImOwnership, type DomesticPlatform } from '../domesticImOwnershipCore.js';
import { wechatCommitPollBatch } from '../../localDb/worker/opHandlers/wechatTx.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { resetWechatWorkingDir, writeWechatCompanionBinding } from '../wechat/channelSettings.js';

let root: string;
beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'domestic-im-'));
  for (const owner of ['A', 'B']) {
    const directory = path.join(root, owner, 'im-working-dir', 'wechat-bot');
    fs.mkdirSync(directory, { recursive: true });
    fs.writeFileSync(path.join(directory, 'existing'), owner);
    fs.writeFileSync(path.join(root, owner, 'wechat-channel.json'),
      JSON.stringify({ version: 1, workingDir: directory, companionBotId: 'old-bot' }));
  }
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

it.each(['reset', 'companion'])('keeps both owner files and directories when %s loses admission before rename', operation => {
  const dir = path.join(root, 'A');
  const snapshot = () => ['A', 'B'].map(owner => {
    const ownerRoot = path.join(root, owner);
    return [fs.readdirSync(ownerRoot).sort(), fs.readFileSync(path.join(ownerRoot, 'wechat-channel.json')),
      fs.readFileSync(path.join(ownerRoot, 'im-working-dir', 'wechat-bot', 'existing'))];
  });
  const before = snapshot();
  const assertCurrent = () => {
    if (fs.readdirSync(dir).some(file => file.endsWith('.tmp'))) throw new Error('hold changed');
  };
  expect(() => operation === 'reset' ? resetWechatWorkingDir(dir, assertCurrent)
    : writeWechatCompanionBinding('new-bot', dir, assertCurrent)).toThrow('hold changed');
  expect(snapshot()).toEqual(before);
});

function grant(platform: DomesticPlatform) {
  const state = { hold: 1, owner: 'A:1' };
  const controller = new AbortController();
  const scope = captureDomesticImOwnership({ owner: () => state.owner, profileHoldGeneration: () => state.hold,
    captureLease: instance => ({ ...instance, holder: 'host', signal: controller.signal, assertCurrent() {} }),
  }, 'host', platform, 'fixture-bot');
  return { scope, state, controller };
}

it.each([false, true])('sends the group test message once and commits only under its original hold (%s)', async revoked => {
  const { state, scope } = grant('wecom');
  const post = vi.fn(async () => {
    if (revoked) state.hold++;
    return Response.json({ errcode: 0 });
  });
  const secrets = { read: () => null, write: vi.fn(() => true), remove: vi.fn() };
  const service = new WecomGroupNotificationService(post, secrets);
  const operation = service.saveAndTest('https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=fixture', 'test', undefined, scope);
  if (revoked) await expect(operation).rejects.toThrow();
  else expect(await operation).toMatchObject({ enabled: true });
  expect(post).toHaveBeenCalledTimes(1);
  expect(secrets.write).toHaveBeenCalledTimes(revoked ? 0 : 2);
  expect(secrets.remove).not.toHaveBeenCalled();
});

it('closes the DingTalk stream without overwriting or restoring credentials after hold revocation', async () => {
  const imHost = host();
  const directory = path.join(root, 'A');
  const keys = ['dingtalk-bot-app-key', 'dingtalk-bot-app-secret', 'dingtalk-bot-owner-user-id'];
  for (const key of keys) fs.writeFileSync(path.join(directory, key), 'original');
  imHost.secrets = {
    isAvailable: () => true,
    read: key => fs.readFileSync(path.join(directory, key), 'utf8'),
    write: vi.fn((key, value) => { fs.writeFileSync(path.join(directory, key), value); return true; }),
    remove: vi.fn(key => fs.rmSync(path.join(directory, key), { force: true })),
  };
  const { scope, state } = grant('dingtalk');
  const commands = new Map<string, (payload?: unknown) => unknown>();
  imHost.ipc.handle = (name, run) => { commands.set(name, run); };
  const stream = { config: {}, registered: true, connected: true, registerCallbackListener: vi.fn(), socketCallBackResponse: vi.fn(),
    connect: vi.fn(async () => { state.hold++; }), disconnect: vi.fn() };
  const im = createDingTalkIM(imHost, { clientFactory: () => stream, captureOwnership: () => scope,
    fetcher: async () => Response.json({ accessToken: 'test-access', expireIn: 7200 }) });
  im.registerIpc();
  try {
    await expect(commands.get('dingtalkBot:save')!({ appKey: 'new-key', appSecret: 'test-secret' })).rejects.toThrow();
    expect(stream.connect).toHaveBeenCalledTimes(1);
    expect(stream.disconnect).toHaveBeenCalledTimes(1);
    expect(im.getStatus()).toEqual({ kind: 'idle' });
    expect(imHost.secrets.write).not.toHaveBeenCalled();
    expect(imHost.secrets.remove).not.toHaveBeenCalled();
    expect(keys.map(key => fs.readFileSync(path.join(directory, key), 'utf8'))).toEqual(keys.map(() => 'original'));
  } finally { await im.dispose(); }
});

it('drops late WeChat credentials after hold revocation and only opens the original requesting screen', async () => {
  const { state, scope } = grant('wechat');
  const testHost = host();
  const ambient = vi.fn(async () => {});
  const opener = vi.fn(async () => {});
  const db = fakeDb();
  const transport = { beginAuthorization: async () => ({ id: 'challenge', qrCodeUrl: 'https://qr.example.test' }),
    waitAuthorization: vi.fn(async () => {
      state.hold++;
      return { token: 'test-token', botId: 'fixture-bot', userId: 'fixture-user', baseUrl: 'https://example.test' };
    }) };
  const createTransport = vi.fn(() => transport as unknown as WechatTransport);
  const im = new WechatIM(deps({ host: testHost, getDbClient: () => db, createTransport, openAuthorizationUrl: ambient }));
  try {
    await im.authorize(undefined, { scope, openUrl: opener });
    await new Promise<void>(resolve => setImmediate(resolve));
    expect(transport.waitAuthorization).toHaveBeenCalledTimes(1);
    expect(testHost.secrets.write).not.toHaveBeenCalled();
    expect(db.tx).not.toHaveBeenCalled();
    expect(createTransport).toHaveBeenCalledTimes(1);
    expect(opener).toHaveBeenCalledExactlyOnceWith('https://qr.example.test');
    expect(ambient).not.toHaveBeenCalled();
  } finally { await im.dispose(); }
});

it.each(['unbind', 'poll'])('preserves the active SQLite epoch when %s loses its lease', async operation => {
  const { scope, state, controller } = grant('wechat');
  const file = path.join(root, 'A', 'wechat.sqlite');
  const sql = new Database(file);
  const attachment = path.join(root, 'A', 'im-attachments', 'wechat', 'sessions', 'existing');
  fs.mkdirSync(path.dirname(attachment), { recursive: true });
  fs.writeFileSync(attachment, 'retained');
  const live = blockingLiveTransport();
  const readCursor = () => sql.prepare('SELECT sync_cursor FROM wechat_sync_state WHERE is_active=1').pluck().get();
  const guardedScope = {
    ...scope,
    forBot: () => guardedScope,
    assertCurrent() {
      if (operation === 'poll' && sql.inTransaction && readCursor() === 'late') controller.abort();
      scope.assertCurrent();
    },
  };
  const pollCursors: string[] = [];
  let releasePoll!: () => void;
  if (operation === 'poll') {
    vi.mocked(live.poll).mockImplementation(async cursor => {
      pollCursors.push(cursor);
      if (cursor === '') await new Promise<void>(resolve => { releasePoll = resolve; });
      return { cursor: 'late', messages: [] };
    });
  }
  vi.mocked(live.notifyStop).mockImplementation(async () => { state.hold++; });
  const secrets = new Map<string, string>();
  const testHost = host({ secretRead: key => secrets.get(key) ?? null });
  testHost.secrets.write = (key, value) => { secrets.set(key, value); return true; };
  const db = fakeDb();
  db.withMemberDatabase = operation => operation(sql);
  db.queryOne = async <T>(query: string, params: unknown[] = []) => sql.prepare(query).get(...params) as T;
  db.query = async <T>(query: string, params: unknown[] = []) => sql.prepare(query).all(...params) as T[];
  const auth = { beginAuthorization: async () => ({ id: 'test', qrCodeUrl: 'https://qr.example.test' }),
    waitAuthorization: async () => ({ token: 'test-token', botId: 'fixture-bot', userId: 'fixture-user', baseUrl: 'https://example.test' }) };
  const im = new WechatIM(deps({ host: testHost, getDbClient: () => db,
    createTransport: options => options.credentials ? live : auth as unknown as WechatTransport }));
  try {
    sql.exec(`
    CREATE TABLE sessions (id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs (
      hash TEXT PRIMARY KEY NOT NULL,
      ext TEXT NOT NULL,
      mime_type TEXT NOT NULL,
      bytes INTEGER NOT NULL,
      is_cache INTEGER DEFAULT 0 NOT NULL,
      created_at INTEGER NOT NULL,
      last_access_at INTEGER NOT NULL
    );
    CREATE TABLE media_refs (
      id TEXT PRIMARY KEY NOT NULL,
      hash TEXT NOT NULL REFERENCES media_blobs(hash) ON DELETE CASCADE,
      ref_kind TEXT NOT NULL,
      ref_id TEXT NOT NULL,
      origin_session_id TEXT,
      origin_kind TEXT,
      origin_id TEXT,
      label TEXT,
      created_at INTEGER NOT NULL
    );
  `);
    sql.exec(fs.readFileSync(path.resolve(__dirname, '../../../../drizzle/0082_daffy_calypso.sql'), 'utf8'));
    await im.authorize(undefined, { scope: guardedScope, openUrl: async () => {} });
    await vi.waitFor(() => expect(im.getState().phase).toBe('connected'));
    const row = sql.prepare('SELECT binding_epoch AS epoch FROM wechat_sync_state WHERE is_active=1').get() as { epoch: string };
    const batch = { bindingEpoch: row.epoch, expectedCursor: '', nextCursor: 'next', now: 100, messages: [],
      mediaBlobs: [], mediaRefs: [], fileAttachments: [] };
    const other = new Database(file);
    try {
      expect(wechatCommitPollBatch(sql, batch).committed).toBe(true);
      expect(wechatCommitPollBatch(other, batch)).toMatchObject({ committed: false, reason: 'stale-cursor' });
    } finally { other.close(); }
    if (operation === 'poll') {
      releasePoll();
      await vi.waitFor(() => expect(im.getState()).toMatchObject({ bound: true, phase: 'disconnected' }));
      expect(pollCursors).toEqual(['', 'next']);
      expect(readCursor()).toBe('next');
      expect(db.tx).not.toHaveBeenCalledWith('wechatCommitPollBatch', expect.anything());
      expect(live.notifyStop).not.toHaveBeenCalled();
      return;
    }
    sql.prepare(`INSERT INTO wechat_inbox
      (id,binding_epoch,platform_message_id,platform_seq,peer_id,received_at,platform_created_at,expires_at,
       status,payload_json,context_nonce,context_ciphertext,context_tag)
      VALUES ('task',?,'msg',1,'peer',1,1,20,'done','{}','x','x','x')`).run(row.epoch);
    sql.prepare(`INSERT INTO wechat_file_attachments
      (id,binding_epoch,task_id,abs_path,original_name,mime_type,bytes,status,created_at)
      VALUES ('attachment',?,'task',?,'existing','text/plain',8,'released',1)`).run(row.epoch, attachment);
    expect(live.notifyStart).toHaveBeenCalledTimes(1);
    expect(live.poll).toHaveBeenCalledTimes(1);
    const before = [...secrets];
    await expect(im.unbind(scope)).rejects.toThrow('PRECONDITION_FAILED');
    expect(live.notifyStop).toHaveBeenCalledTimes(1);
    expect(sql.prepare('SELECT is_active FROM wechat_sync_state WHERE binding_epoch=?').pluck().get(row.epoch)).toBe(1);
    expect(sql.prepare('SELECT abs_path FROM wechat_file_attachments WHERE binding_epoch=?').pluck().get(row.epoch)).toBe(attachment);
    expect([...secrets]).toEqual(before);
    expect(fs.readFileSync(attachment, 'utf8')).toBe('retained');
  } finally {
    try { await im.dispose(); } finally { sql.close(); }
  }
});

it('retains WECHAT_CONNECTION_BUSY and the captured settings when a companion switch encounters queued work', async () => {
  const { scope } = grant('wechat');
  const db = fakeDb();
  db.queryOne = vi.fn().mockResolvedValueOnce({ bindingEpoch: 'existing', cursor: '' }).mockResolvedValueOnce({ count: 1, c: 1 });
  const im = new WechatIM(deps({ getDbClient: () => db }));
  const changed = vi.fn();
  const operations = createDomesticWechatOperations(im, { ownerRoot: () => path.join(root, 'A'),
    withLocks: (_ids, run) => run(), botActive: async () => true, changed });
  try {
    await expect(operations.setCompanion('new-bot', true, scope)).rejects.toThrow('WECHAT_CONNECTION_BUSY');
    expect(changed).not.toHaveBeenCalled();
    expect(fs.readFileSync(path.join(root, 'A', 'wechat-channel.json'), 'utf8')).toContain('old-bot');
  } finally { await im.dispose(); }
});
