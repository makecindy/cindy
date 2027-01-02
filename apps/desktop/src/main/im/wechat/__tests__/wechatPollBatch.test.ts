import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { WechatInboundMessage, WechatPollResult } from '@cindy/wechat-ilink';
import { isStagedBlobHashRetained } from '../../../cindy-media/blobIngestGate';
import { createBlobStore } from '../../../cindy-media/blobStore';
import { createMediaIngest } from '../../../cindy-media/ingestCore';
import * as ledger from '../../../cindy-media/ledger';
import type { DbClient } from '../../../localDb/client/DbClient';
import { createDbTransportError, DB_TRANSPORT_OUTCOME_UNKNOWN } from '../../../localDb/client/DbTransport';
import * as schema from '../../../localDb/schema';
import { tx as runTx } from '../../../localDb/worker/opHandlers/tx';
import { WechatIM } from '../WechatIM';
import { WechatIM as WechatIMCore } from '../WechatIMCore';
import { createWechatMediaStaging } from '../mediaStagingCore';
import { WechatTaskStore } from '../taskStore';
import { blockingLiveTransport, deps, fakeDb, host } from './wechatFixtures';

const key = Buffer.alloc(32, 3);
beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); });

function openDatabase() {
  const sql = new Database(':memory:');
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions(id) VALUES('main');`);
  sql.exec(fs.readFileSync(path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'), 'utf8')
    .replaceAll('--> statement-breakpoint', ''));
  const failures: Error[] = [];
  const postCommitFailures: Error[] = [];
  const onBeforeCommit: Array<() => void> = [];
  const db = fakeDb({
    query: (async (q: string, p: unknown[] = []) => sql.prepare(q).all(...p)) as DbClient['query'],
    queryOne: (async (q: string, p: unknown[] = []) => sql.prepare(q).get(...p)) as DbClient['queryOne'],
    exec: (async (q: string, p: unknown[] = []) => sql.prepare(q).run(...p)) as DbClient['exec'],
    tx: (async (name: string, args: unknown) => {
      if (name !== 'wechatCommitPollBatch') return runTx(sql, { name, args } as never);
      for (const hook of onBeforeCommit) hook();
      if (failures.length) throw failures.shift();
      const result = runTx(sql, { name, args } as never);
      if (postCommitFailures.length) throw postCommitFailures.shift();
      return result;
    }) as DbClient['tx'],
  });
  return { sql, db, failures, postCommitFailures, onBeforeCommit };
}

async function setup() {
  const { sql, db, failures } = openDatabase();
  await new WechatTaskStore(db, key).activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: Date.now() });
  const credentials = JSON.stringify({ bindingEpoch: 'epoch', botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: 1 });
  const feed: WechatPollResult[] = [];
  const polledFrom: string[] = [];
  let wake: (() => void) | undefined;
  const transport = blockingLiveTransport();
  transport.poll = vi.fn(async (cursor: string, signal: AbortSignal) => {
    polledFrom.push(cursor);
    while (!feed.length) {
      await new Promise<void>((resolve, reject) => {
        wake = resolve;
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    return feed.shift()!;
  });
  const sent: string[] = [];
  transport.sendMessage = vi.fn(async ({ clientId, text }) => { sent.push(text); return { clientId }; });
  transport.getTypingTicket = vi.fn(async () => { throw new Error('unavailable'); });
  const im = new WechatIM(deps({
    host: host({ secretRead: n => n === 'wechat_data_key_v1' ? key.toString('base64') : n === 'wechat_credentials_epoch' ? credentials : null }),
    getDbClient: () => db, createTransport: () => transport, now: () => Date.now(),
  }));
  const executed: string[] = [];
  im.attachTurnRuntime({ publishExpiry: vi.fn(),
    repo: { findActiveSession: async () => ({ id: 'main' }) },
    runner: {
      stopActiveTurn: vi.fn(), disposeAllSessions: vi.fn(async () => undefined),
      dispatchAgentTurn: async (input: { beforeProviderStart(): Promise<void> }) => {
        const row = sql.prepare("SELECT payload_json FROM wechat_inbox WHERE status='dispatching'").pluck().get() as string;
        executed.push(JSON.parse(row).text);
        await input.beforeProviderStart();
        return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
      },
    } } as never);
  vi.spyOn(im, 'sendText').mockResolvedValue({ messageId: 'prompt' });
  await im.init();
  await vi.advanceTimersByTimeAsync(100);
  let sequence = 100;
  let cursor = 0;
  const message = (text: string, senderId = 'owner'): WechatInboundMessage => {
    sequence += 1;
    return { messageId: `message:${sequence}`, senderId, contextToken: 'ctx', text, media: [], createdAt: Date.now() + sequence };
  };
  return {
    sql, sent, executed, failures, polledFrom, message,
    async ask(request: unknown, senderId = 'owner') {
      const decision = im.handleTextInteraction(senderId, request as never, { timeoutMs: 600_000 });
      const settled = vi.fn();
      void decision.then(settled);
      await vi.advanceTimersByTimeAsync(10);
      return { decision, settled };
    },
    async deliver(messages: WechatInboundMessage[]) {
      cursor += 1;
      feed.push({ cursor: `c${cursor}`, messages });
      wake?.();
      await vi.advanceTimersByTimeAsync(5_000);
    },
    rows: () => (sql.prepare('SELECT payload_json AS payload, status FROM wechat_inbox ORDER BY rowid').all() as
      Array<{ payload: string; status: string }>).map(row => [JSON.parse(row.payload).text, row.status]),
    cursor: () => sql.prepare('SELECT sync_cursor FROM wechat_sync_state WHERE is_active=1').pluck().get(),
    async close() { await im.dispose(); sql.close(); },
  };
}

const permission = { kind: 'permission', requestId: 'r1', toolName: 'Bash', input: { command: 'ls' } };
const plan = { kind: 'plan_review', requestId: 'r2', plan: 'Update the docs' };
const question = { kind: 'ask_user_question', requestId: 'r3', questions: [{ question: '环境', options: [{ label: '测试' }, { label: '生产' }] }] };

it.each([
  { request: permission, reply: '允许', expected: { behavior: 'allow' } },
  { request: permission, reply: '拒绝', expected: { behavior: 'deny' } },
  { request: plan, reply: '批准', expected: { behavior: 'allow' } },
  { request: question, reply: '2', expected: { answers: { 环境: '生产' } } },
])('runs messages that follow a $request.kind reply of $reply in the same batch', async ({ request, reply, expected }) => {
  const f = await setup();
  try {
    const { decision } = await f.ask(request);
    await f.deliver([f.message(reply), f.message('看一下日志')]);
    await expect(decision).resolves.toMatchObject(expected);
    expect(f.executed).toEqual(['看一下日志']);
    expect(f.rows().map(([text]) => text)).toEqual(['看一下日志']);
    expect(f.cursor()).toBe('c1');
  } finally { await f.close(); }
});

it('accepts a valid reply right after an invalid one', async () => {
  const f = await setup();
  try {
    const { decision } = await f.ask(permission);
    await f.deliver([f.message('等一下'), f.message('允许'), f.message('看一下日志')]);
    await expect(decision).resolves.toMatchObject({ behavior: 'allow' });
    expect(f.executed).toEqual(['看一下日志']);
    expect(f.sent).toHaveLength(2);
  } finally { await f.close(); }
});

it('keeps every message as a reply while no valid answer has arrived', async () => {
  const f = await setup();
  try {
    const { settled } = await f.ask(permission);
    await f.deliver([f.message('等一下'), f.message('我想想')]);
    expect(settled).not.toHaveBeenCalled();
    expect(f.rows()).toEqual([]);
    expect(f.sent).toHaveLength(2);
  } finally { await f.close(); }
});

it('does not let another sender answer or end the pending interaction', async () => {
  const f = await setup();
  try {
    const { decision, settled } = await f.ask(permission);
    await f.deliver([f.message('允许', 'guest')]);
    expect(settled).not.toHaveBeenCalled();
    await f.deliver([f.message('允许', 'guest'), f.message('等一下'), f.message('允许')]);
    await expect(decision).resolves.toMatchObject({ behavior: 'allow' });
    expect(f.rows().map(([text]) => text)).toEqual(['允许', '允许']);
  } finally { await f.close(); }
});

it('tracks each sender separately when both have a pending interaction', async () => {
  const f = await setup();
  try {
    const owner = await f.ask(permission);
    const guest = await f.ask({ ...permission, requestId: 'r4' }, 'guest');
    await f.deliver([f.message('允许'), f.message('拒绝', 'guest'), f.message('看一下日志')]);
    await expect(owner.decision).resolves.toMatchObject({ behavior: 'allow' });
    await expect(guest.decision).resolves.toMatchObject({ behavior: 'deny' });
    expect(f.rows().map(([text]) => text)).toEqual(['看一下日志']);
  } finally { await f.close(); }
});

it('leaves the interaction and cursor untouched until the batch is stored', async () => {
  const f = await setup();
  try {
    const { decision, settled } = await f.ask(permission);
    const batch = [f.message('允许'), f.message('看一下日志')];
    f.failures.push(new Error('disk busy'));
    await f.deliver(batch);
    expect({ cursor: f.cursor(), rows: f.rows(), executed: f.executed }).toEqual({ cursor: '', rows: [], executed: [] });
    expect(settled).not.toHaveBeenCalled();
    await f.deliver(batch);
    await expect(decision).resolves.toMatchObject({ behavior: 'allow' });
    expect(f.executed).toEqual(['看一下日志']);
    expect(f.polledFrom.slice(0, 2)).toEqual(['', '']);
    await f.deliver([batch[1]!]);
    expect(f.executed).toEqual(['看一下日志']);
  } finally { await f.close(); }
});

it.each([
  { order: ['允许', '看一下日志', '/stop'] },
  { order: ['/stop', '允许', '看一下日志'] },
])('lets /stop win over replies in the same batch: $order', async ({ order }) => {
  const f = await setup();
  try {
    const { decision } = await f.ask(permission);
    await f.deliver(order.map(text => f.message(text)));
    await expect(decision).resolves.toMatchObject({ behavior: 'deny', reason: 'wechat_user_stopped' });
    expect(f.executed).toEqual([]);
  } finally { await f.close(); }
});

async function setupWithRealMedia(downloads: Record<string, Uint8Array>) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'wechat-poll-media-'));
  const { sql, db, failures, postCommitFailures, onBeforeCommit } = openDatabase();
  const ledgerDb = drizzle(sql, { schema });
  const blobStore = createBlobStore({ getUserDataDir: () => root });
  const mediaIngest = createMediaIngest({
    blobStore,
    withMediaRefCompensation: (({ perform }: { perform: () => Promise<void> }) => perform()) as never,
  });
  await new WechatTaskStore(db, key).activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: Date.now() });
  const credentials = JSON.stringify({ bindingEpoch: 'epoch', botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: 1 });
  const feed: WechatPollResult[] = [];
  let wake: (() => void) | undefined;
  const transport = blockingLiveTransport();
  transport.poll = vi.fn(async (_cursor: string, signal: AbortSignal) => {
    while (!feed.length) {
      await new Promise<void>((resolve, reject) => {
        wake = resolve;
        signal.addEventListener('abort', () => reject(Object.assign(new Error('aborted'), { name: 'AbortError' })), { once: true });
      });
    }
    return feed.shift()!;
  });
  transport.downloadMedia = vi.fn(async (ref) => {
    const data = downloads[ref.fileName ?? ref.kind];
    if (!data) throw new Error(`missing download fixture for ${ref.fileName ?? ref.kind}`);
    return data;
  });
  transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
  transport.getTypingTicket = vi.fn(async () => { throw new Error('unavailable'); });
  const media = createWechatMediaStaging({
    ownerPath: (...parts) => path.join(root, ...parts),
    blobStore,
    ingestMedia: (params) => mediaIngest.ingestMedia(params, ledgerDb),
  });
  const im = new WechatIMCore(deps({
    host: host({ secretRead: n => n === 'wechat_data_key_v1' ? key.toString('base64') : n === 'wechat_credentials_epoch' ? credentials : null }),
    getDbClient: () => db, createTransport: () => transport, now: () => Date.now(),
  }), media);
  const dispatched: Array<{ text: string; attachments: Array<{ absPath: string; mimeType: string; url?: string }> }> = [];
  im.attachTurnRuntime({ publishExpiry: vi.fn(),
    repo: { findActiveSession: async () => ({ id: 'main' }) },
    runner: {
      stopActiveTurn: vi.fn(), disposeAllSessions: vi.fn(async () => undefined),
      dispatchAgentTurn: async (input: {
        text: string;
        attachments: Array<{ absPath: string; mimeType: string; url?: string }>;
        beforeProviderStart(): Promise<void>;
      }) => {
        dispatched.push({ text: input.text, attachments: input.attachments });
        await input.beforeProviderStart();
        return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
      },
    } } as never);
  await im.init();
  await vi.advanceTimersByTimeAsync(100);
  let sequence = 500;
  let cursor = 0;
  const nextPollRoundReported = () => new Promise<void>((resolve) => {
    const unsubscribe = im.onStatusChange(() => { unsubscribe(); resolve(); });
  });
  return {
    root, sql, ledgerDb, blobStore, failures, postCommitFailures, onBeforeCommit, dispatched,
    message(text: string, mediaRefs: WechatInboundMessage['media'] = []): WechatInboundMessage {
      sequence += 1;
      return { messageId: `message:${sequence}`, senderId: 'owner', contextToken: 'ctx', text, media: mediaRefs, createdAt: Date.now() + sequence };
    },
    async deliver(messages: WechatInboundMessage[]) {
      cursor += 1;
      const roundReported = nextPollRoundReported();
      feed.push({ cursor: `c${cursor}`, messages });
      wake?.();
      await roundReported;
      await vi.advanceTimersByTimeAsync(5_000);
    },
    cursor: () => sql.prepare('SELECT sync_cursor FROM wechat_sync_state WHERE is_active=1').pluck().get(),
    stagedFiles() {
      const dir = path.join(root, 'im-attachments', 'wechat', 'sessions', 'main');
      return fs.existsSync(dir) ? fs.readdirSync(dir) : [];
    },
    async close() {
      await im.dispose();
      sql.close();
      fs.rmSync(root, { recursive: true, force: true });
    },
  };
}

it('commits and opens existing blobs when WeChat detects a different image or video format', async () => {
  const jpegBytes = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46]);
  const movBytes = Buffer.from([0x00, 0x00, 0x00, 0x14, 0x66, 0x74, 0x79, 0x70, 0x71, 0x74, 0x20, 0x20, 0x00, 0x00, 0x00, 0x00]);
  const f = await setupWithRealMedia({ image: jpegBytes, 'clip.mp4': movBytes });
  try {
    const seededImage = await f.blobStore.writeBlob({ buffer: jpegBytes, mimeType: 'image/png', scope: 'blobs' });
    await ledger.recordBlob({
      hash: seededImage.hash, ext: seededImage.ext, mimeType: seededImage.mimeType, bytes: seededImage.bytes, isCache: false,
    }, f.ledgerDb);
    const seededVideo = await f.blobStore.writeBlob({ buffer: movBytes, mimeType: 'video/quicktime', scope: 'blobs' });
    await ledger.recordBlob({
      hash: seededVideo.hash, ext: seededVideo.ext, mimeType: seededVideo.mimeType, bytes: seededVideo.bytes, isCache: false,
    }, f.ledgerDb);

    await f.deliver([f.message('photo', [{ kind: 'image' }])]);
    expect(f.cursor()).toBe('c1');
    await f.deliver([f.message('video', [{ kind: 'video', fileName: 'clip.mp4' }])]);
    expect(f.cursor()).toBe('c2');
    await f.deliver([f.message('after')]);

    expect(f.cursor()).toBe('c3');
    expect(f.dispatched.map(item => item.text)).toEqual(['photo', 'video', 'after']);
    const imageAtt = f.dispatched[0]!.attachments[0]!;
    expect(imageAtt).toMatchObject({
      url: seededImage.url,
      mimeType: 'image/png',
      absPath: f.blobStore.resolveSafe(seededImage.url).absPath,
    });
    expect(fs.readFileSync(imageAtt.absPath)).toEqual(jpegBytes);
    const videoAtt = f.dispatched[1]!.attachments[0]!;
    expect(videoAtt).toMatchObject({
      url: seededVideo.url,
      mimeType: 'video/quicktime',
      absPath: f.blobStore.resolveSafe(seededVideo.url).absPath,
    });
    expect(fs.readFileSync(videoAtt.absPath)).toEqual(movBytes);
  } finally { await f.close(); }
});

it('removes staged file attachments when poll batch commit throws so retries do not accumulate copies', async () => {
  const docBytes = Buffer.from('quarterly report');
  const f = await setupWithRealMedia({ 'report.txt': docBytes });
  try {
    const batch = [f.message('read file', [{ kind: 'file', fileName: 'report.txt' }])];
    f.failures.push(new Error('disk busy'));
    await f.deliver(batch);
    expect(f.cursor()).toBe('');
    expect(f.stagedFiles()).toEqual([]);

    await f.deliver(batch);
    expect(f.cursor()).toBe('c2');
    expect(f.stagedFiles()).toHaveLength(1);
    expect(f.dispatched).toHaveLength(1);
    expect(fs.readFileSync(f.dispatched[0]!.attachments[0]!.absPath)).toEqual(docBytes);
  } finally { await f.close(); }
});

it('preserves staged file attachments when poll batch commit outcome is unknown after committing', async () => {
  const docBytes = Buffer.from('committed before reply lost');
  const f = await setupWithRealMedia({ 'report.txt': docBytes });
  try {
    f.postCommitFailures.push(
      createDbTransportError(DB_TRANSPORT_OUTCOME_UNKNOWN, 'db worker RPC timeout'),
    );
    await f.deliver([f.message('read file', [{ kind: 'file', fileName: 'report.txt' }])]);
    expect(f.cursor()).toBe('c1');
    expect(f.stagedFiles()).toHaveLength(1);
    expect(f.dispatched).toHaveLength(1);
    expect(fs.readFileSync(f.dispatched[0]!.attachments[0]!.absPath)).toEqual(docBytes);
  } finally { await f.close(); }
});

it('retains staged WeChat media blobs through commitPollBatch and releases them on commit or failure', async () => {
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01]);
  const expectedHash = createHash('sha256').update(pngBytes).digest('hex');
  const f = await setupWithRealMedia({ image: pngBytes });
  try {
    const retainedAtCommit: boolean[] = [];
    f.onBeforeCommit.push(() => {
      retainedAtCommit.push(isStagedBlobHashRetained(expectedHash));
    });
    f.failures.push(new Error('transient busy'));
    const batch = [f.message('photo', [{ kind: 'image' }])];
    await f.deliver(batch);
    expect(retainedAtCommit).toEqual([true]);
    expect(isStagedBlobHashRetained(expectedHash)).toBe(false);

    await f.deliver(batch);
    expect(retainedAtCommit).toEqual([true, true]);
    expect(isStagedBlobHashRetained(expectedHash)).toBe(false);
    expect(f.cursor()).toBe('c2');
    expect(f.dispatched).toHaveLength(1);
  } finally { await f.close(); }
});
