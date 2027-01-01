import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { WechatIlinkError, type WechatTransport } from '@cindy/wechat-ilink';
import type { DbClient } from '../client/DbClient';
import { setMainLocale } from '../../i18n.desktop';
import { encryptWechatContextToken } from '../../im/wechat/contextCrypto';
import { WechatIM } from '../../im/wechat/WechatIM';
import { WECHAT_OUTBOX_AGE_LIMIT_MS, WECHAT_OUTBOX_ATTEMPT_LIMIT } from '../client/tx/types';
import { deps, host, fakeDb, blockingLiveTransport } from '../../im/wechat/__tests__/wechatFixtures';

vi.mock('../../im/wechat/mediaStaging', async (importOriginal) => ({
  ...await importOriginal<typeof import('../../im/wechat/mediaStaging')>(),
  removeReleasedWechatFiles: vi.fn(async () => undefined),
}));
beforeEach(() => setMainLocale('zh-CN'));
afterEach(() => setMainLocale('en'));

async function openWechatTestDb() {
  const Database = (await import('better-sqlite3')).default;
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const { tx } = await import('../worker/opHandlers/tx');
  const sql = new Database(':memory:');
  sql.pragma('foreign_keys = ON');
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions(id) VALUES('old-session'),('fresh-session'),('session-old'),('session-next'),('session-aged'),('session-split'),('session-mix');`);
  sql.exec(readFileSync(path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'), 'utf8').replaceAll('--> statement-breakpoint', ''));
  const db = fakeDb({
    query: vi.fn(async (q, params = []) => sql.prepare(q).all(...params)) as DbClient['query'],
    queryOne: vi.fn(async (q, params = []) => sql.prepare(q).get(...params)) as DbClient['queryOne'],
    exec: vi.fn(async (q, params = []) => sql.prepare(q).run(...params)) as DbClient['exec'],
    tx: vi.fn(async (name, args) => tx(sql, { name, args })) as DbClient['tx'],
  });
  return { sql, db };
}

it.each(['text', 'platform-time', 'platform-time-fallback', 'notice-unknown', 'media', 'media-missing', 'media-empty', 'media-above-5-mib', 'media-mixed-missing', 'media-later-missing', 'media-removed-after-notice', 'body-failed', 'body-failed-same-context', 'chunks', 'same-context-refresh', 'localized-time', 'classical-time'] as const)('labels recovered old output and preserves fresh long-task results: %s', async mode => {
  vi.useFakeTimers();
  const localizedTime = mode === 'localized-time' || mode === 'classical-time';
  const timeZone = localizedTime ? 'America/Los_Angeles' : 'Asia/Shanghai';
  const DateTimeFormat = Intl.DateTimeFormat;
  const dateTimeFormatSpy = vi.spyOn(Intl, 'DateTimeFormat').mockImplementation(function (locales, options) {
    return new DateTimeFormat(locales, { ...options, timeZone: options?.timeZone ?? timeZone });
  });
  if (mode === 'classical-time') setMainLocale('zh-Hans-x-lzh');
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const path = await import('node:path');
  const files = await import('node:fs/promises');
  const { tmpdir } = await import('node:os');
  const isMedia = mode.startsWith('media');
  const invalidMedia = mode === 'media-missing' || mode === 'media-empty' || mode === 'media-mixed-missing' || mode === 'media-later-missing';
  const tempDir = isMedia ? await files.mkdtemp(path.join(tmpdir(), 'wechat-delayed-')) : null;
  const mediaPath = tempDir ? path.join(tempDir, 'example.txt') : null;
  if (mediaPath) await files.writeFile(mediaPath, 'synthetic file');
  const key = Buffer.alloc(32, 3);
  const oldAt = Date.parse(localizedTime ? '2026-11-07T01:14:00Z' : '2026-11-07T15:14:00Z');
  let now = oldAt + 35 * 60_000;
  const store = new WechatTaskStore(db, key);
  await store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: oldAt });
  const seed = (id: string, created: number, attempts: number) => {
    const encrypted = encryptWechatContextToken(id + '-context', key, 'epoch', id);
    sql.prepare(`INSERT INTO wechat_inbox(id,binding_epoch,platform_message_id,platform_seq,peer_id,received_at,platform_created_at,expires_at,status,session_id,conversation_epoch,payload_json,context_nonce,context_ciphertext,context_tag)
      VALUES(?, 'epoch', ?,1,'owner',?,?,?,'delivery_pending',?,0,?,?,?,?)`).run(id,id,oldAt,oldAt,oldAt+1800000,id+'-session',JSON.stringify({ text: id+'-question' }),encrypted.nonce,encrypted.ciphertext,encrypted.tag);
    sql.prepare(`INSERT INTO wechat_outbox(id,binding_epoch,task_id,client_id,kind,chunk_index,text,media_json,status,attempts,next_retry_at,created_at)
      VALUES(?, 'epoch', ?, ?, 'final',0,?,'[]','pending',?,?,?)`).run(id+'-out',id,id+'-client',id+'-reply',attempts,now,created);
  };
  seed('old', oldAt, 0);
  seed('fresh', now, 0);
  if (mode === 'platform-time') sql.prepare("UPDATE wechat_inbox SET received_at=?, platform_created_at=? WHERE id='old'").run(now, oldAt - 24 * 60 * 60 * 1000);
  if (mode === 'platform-time-fallback') sql.prepare("UPDATE wechat_inbox SET platform_created_at=0 WHERE id='old'").run();
  if (mode === 'chunks') {
    for (let index = 1; index < 3; index += 1) {
      sql.prepare(`INSERT INTO wechat_outbox(id,binding_epoch,task_id,client_id,kind,chunk_index,text,media_json,status,attempts,next_retry_at,created_at)
        SELECT ?,binding_epoch,task_id,?,kind,?,?,'[]','pending',attempts,next_retry_at,created_at
        FROM wechat_outbox WHERE id='old-out'`).run(`old-out-${index}`, `old-client-${index}`, index, `old-reply-${index}`);
    }
  }
  if (mediaPath) sql.prepare("UPDATE wechat_outbox SET text=?, media_json=? WHERE task_id='old'").run(mode === 'media-mixed-missing' ? 'old-reply' : '', JSON.stringify([{ absPath: mediaPath, clientId: 'old-media-client' }]));
  const credentials = { bindingEpoch: 'epoch', botToken: 'synthetic-token', ilinkBotId: 'wechat-bot', userId: 'owner', baseUrl: 'https://example.invalid', boundAt: oldAt };
  const transport = blockingLiveTransport();
  const sends: Array<Parameters<WechatTransport['sendMessage']>[0]> = [];
  let noticeAckLost = mode === 'notice-unknown';
  const sameContextRefresh = mode === 'same-context-refresh';
  const bodyFailureCase = mode.startsWith('body-failed') || sameContextRefresh;
  let oldBodyBlocked = true;
  const receivedIds = new Set<string>();
  const visible: Array<Parameters<WechatTransport['sendMessage']>[0]> = [];
  const order: string[] = [];
  transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async () => {
    order.push('upload');
    return { ref: { kind: 'file' }, fileName: 'example.txt' };
  });
  transport.sendMedia = vi.fn(async input => { order.push('media'); return { clientId: input.clientId }; });
  transport.sendMessage = vi.fn(async input => {
    sends.push({ ...input });
    order.push('text');
    if (input.contextToken === 'new-question-context' && input.clientId !== 'old-client' && noticeAckLost) {
      noticeAckLost = false;
      receivedIds.add(input.clientId);
      visible.push({ ...input });
      throw new WechatIlinkError('NETWORK_ERROR', 'synthetic unknown notice result', true);
    }
    if (input.contextToken === 'old-context' && (!bodyFailureCase || (input.clientId === 'old-client' && oldBodyBlocked))) {
      throw new WechatIlinkError('PROTOCOL_ERROR', 'synthetic refusal', true);
    }
    if (!receivedIds.has(input.clientId)) {
      receivedIds.add(input.clientId);
      visible.push({ ...input });
    }
    if (mode === 'media-removed-after-notice' && input.contextToken === 'new-question-context') {
      await files.rm(mediaPath!);
    }
    return { clientId: input.clientId };
  });
  const createIM = () => new WechatIM(deps({ host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64') : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }),
    getDbClient: () => db, createTransport: () => transport, now: () => now }));
  let im = createIM();
  try {
    await im.init();
    await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_outbox WHERE task_id='fresh'").pluck().get()).toBe('delivered'), { timeout: 4000 });
    expect(sql.prepare("SELECT status,attempts FROM wechat_outbox WHERE task_id='old'").get()).toMatchObject({ status: 'pending', attempts: 3 });
    expect(sends.filter(s => s.contextToken === 'fresh-context')).toEqual([expect.objectContaining({ text: 'fresh-reply', clientId: 'fresh-client' })]);
    const originalNotice = sends.find(s => s.contextToken === 'old-context');
    await im.dispose();
    im = createIM();
    await im.init();
    sends.length = 0;
    order.length = 0;
    if (sameContextRefresh) {
      visible.splice(0, visible.length, ...visible.filter(item => item.contextToken === 'old-context'));
    } else visible.length = 0;
    now += mode === 'body-failed-same-context' ? 11 * 60_000 : bodyFailureCase && !sameContextRefresh ? 31_000 : 2000;
    oldBodyBlocked = false;
    if (mode === 'media-missing' || mode === 'media-mixed-missing') await files.rm(mediaPath!);
    if (mode === 'media-later-missing') {
      sql.prepare("UPDATE wechat_outbox SET media_json=? WHERE id='old-out'").run(JSON.stringify([
        { absPath: mediaPath, clientId: 'old-media-client' },
        { absPath: path.join(tempDir!, 'missing.txt'), clientId: 'missing-media-client' },
      ]));
    }
    if (mode === 'media-empty') await files.writeFile(mediaPath!, '');
    if (mode === 'media-above-5-mib') await files.truncate(mediaPath!, 5 * 1024 * 1024 + 1);
    if (mode !== 'body-failed-same-context') {
      await store.refreshPendingOutboxContext({ bindingEpoch: 'epoch', peerId: 'owner', contextToken: sameContextRefresh ? 'old-context' : 'new-question-context', now });
    }
    await vi.waitFor(() => expect(['delivered', 'failed_terminal']).toContain(sql.prepare("SELECT status FROM wechat_outbox WHERE task_id='old'").pluck().get()), { timeout: 4000 });
    expect(sql.prepare("SELECT status FROM wechat_outbox WHERE task_id='old'").pluck().get()).toBe(invalidMedia ? 'failed_terminal' : 'delivered');
    if (invalidMedia) {
      if (mode === 'media-mixed-missing') {
        expect(sends.map(item => item.text)).toEqual([expect.stringContaining('old-question'), 'old-reply']);
        expect(sends[1]?.clientId).toBe('old-client');
      } else if (mode === 'media-later-missing') {
        expect(sends.map(item => item.text)).toEqual([expect.stringContaining('old-question')]);
        expect(order).toEqual(['text', 'upload', 'media']);
        expect(transport.sendMedia).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'old-media-client' }), expect.any(AbortSignal));
      } else {
        expect(sends).toEqual([]);
        expect(visible).toEqual([]);
      }
      if (mode !== 'media-later-missing') {
        expect(transport.uploadMedia).not.toHaveBeenCalled();
        expect(transport.sendMedia).not.toHaveBeenCalled();
      }
      expect(sql.prepare("SELECT attempts,text FROM wechat_outbox WHERE id='old-out'").get()).toEqual({ attempts: 4, text: mode === 'media-mixed-missing' ? 'old-reply' : '' });
      return;
    }
    if (mode === 'chunks') {
      await vi.waitFor(() => expect(sql.prepare("SELECT count(*) FROM wechat_outbox WHERE task_id='old' AND status='delivered'").pluck().get()).toBe(3));
      expect(visible.map(item => item.text)).toEqual([expect.stringContaining('old-question'), 'old-reply', 'old-reply-1', 'old-reply-2']);
      expect(sends).toHaveLength(4);
      expect(sends.slice(1).map(item => item.clientId)).toEqual(['old-client', 'old-client-1', 'old-client-2']);
    }
    expect(sends).toHaveLength(mode === 'notice-unknown' ? 3 : isMedia ? 1 : mode === 'chunks' ? 4 : 2);
    if (sameContextRefresh) expect(visible).toHaveLength(2);
    expect(sends[0]?.text).toContain(localizedTime ? '2026/11/06' : '2026/11/07');
    expect(sends[0]?.text).toContain(localizedTime ? '17:14:00' : '23:14:00');
    expect(sends[0]?.text).toContain(localizedTime ? 'GMT-8' : 'GMT+8');
    if (mode === 'platform-time') {
      expect(sends[0]?.text).toContain('2026/11/06');
      expect(sends[0]?.text).not.toContain('2026/11/11');
    }
    expect(sends[0]?.text).toContain('old-question');
    expect(sends[0]?.text).toContain(mode === 'classical-time' ? '迟至' : '延迟');
    expect(sends[0]?.clientId).not.toBe('old-client');
    expect(sends[0]?.text).toBe(originalNotice?.text);
    if (bodyFailureCase) {
      expect(visible).toHaveLength(2);
      expect(visible[0]?.text).toContain('old-question');
      expect(visible[0]?.text).toContain('2026/11/07');
      expect(visible[0]?.text).toContain('23:14:00');
      expect(visible[1]?.text).toBe('old-reply');
    }
    if (isMedia) {
      expect(order).toEqual(['text', 'upload', 'media']);
      if (mode === 'media-above-5-mib') {
        expect(transport.uploadMedia).toHaveBeenCalledWith(expect.objectContaining({
          bytes: { byteLength: 5 * 1024 * 1024 + 1, chunks: expect.any(Function) },
        }), expect.any(AbortSignal));
      }
      expect(transport.sendMedia).toHaveBeenCalledWith(expect.objectContaining({ clientId: 'old-media-client', contextToken: 'new-question-context' }), expect.any(AbortSignal));
    } else {
      expect(sends.find(item => item.clientId === 'old-client')).toMatchObject({ text: 'old-reply', contextToken: mode === 'body-failed-same-context' || sameContextRefresh ? 'old-context' : 'new-question-context', clientId: 'old-client' });
      if (mode === 'notice-unknown') expect(sends[0]).toEqual(sends[1]);
    }
    expect(sql.prepare("SELECT attempts,text FROM wechat_outbox WHERE id='old-out'").get()).toEqual({ attempts: mode === 'notice-unknown' ? 5 : 4, text: isMedia ? '' : 'old-reply' });
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    if (tempDir) await files.rm(tempDir, { recursive: true, force: true });
    dateTimeFormatSpy.mockRestore();
    vi.useRealTimers();
  }
});

it.each(['poll before sweep', 'refresh during send'] as const)('delivers a queued image expiry before the accepted turn ends: %s', async order => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  let now = 100;
  const bindingEpoch = 'epoch';
  await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
  const payload = (id: string, platformSeq: number) => ({
    id, platformMessageId: id, platformSeq, peerId: 'owner', receivedAt: now, platformCreatedAt: now,
    sessionId: 'old-session', conversationEpoch: 0, contextToken: id + '-context',
    payloadJson: JSON.stringify(id === 'first' ? { text: 'question', attachments: [], unsupportedMedia: [] } : {
      text: '', unsupportedMedia: [], attachments: [{ kind: 'image', storage: 'cindy-media',
        absPath: '/synthetic/image.png', originalName: 'image.png', mimeType: 'image/png' }],
    }),
  });
  await store.commitPollBatch({ bindingEpoch, now, expectedCursor: '', nextCursor: '1',
    messages: [payload('first', 1), payload('image', 2)] });
  const transport = blockingLiveTransport();
  let receiveFreshPoll!: () => void;
  if (order === 'poll before sweep') {
    vi.mocked(transport.poll).mockImplementationOnce(() => new Promise(resolve => {
      receiveFreshPoll = () => resolve({ cursor: '2', messages: [{
        senderId: 'owner', messageId: 'image', text: 'replayed inbound', contextToken: 'new-context', media: [],
      }] });
    }));
  }
  const send = vi.fn<WechatTransport['sendMessage']>(async input => {
    if (order === 'refresh during send' && input.contextToken === 'image-context') {
      await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'new-context', now });
      expect(sql.prepare("SELECT status FROM wechat_outbox WHERE task_id='image'").pluck().get()).toBe('sending');
      throw new WechatIlinkError('NETWORK_ERROR', 'synthetic stale context', true);
    }
    return { clientId: input.clientId };
  });
  const publishExpiry = vi.fn();
  transport.sendMessage = send;
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  let finish!: () => void;
  const terminal = new Promise<void>(resolve => { finish = resolve; }).then(() => ({ kind: 'done' }));
  const dispatchAgentTurn = vi.fn(async (args: { beforeProviderStart(): Promise<void> }) => {
    await args.beforeProviderStart();
    return { kind: 'accepted', terminal };
  });
  im.attachTurnRuntime({ publishExpiry, repo: { prepareNewSession: vi.fn(), findActiveSession: () => ({ id: 'old-session' }) }, runner: { dispatchAgentTurn, stopActiveTurn: vi.fn() } } as never);
  try {
    await im.init();
    await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='first'").pluck().get()).toBe('accepted_running'));
    await vi.advanceTimersByTimeAsync(1_000);
    expect(send).not.toHaveBeenCalled();
    now += 30 * 60_000;
    if (order === 'poll before sweep') {
      receiveFreshPoll();
      await vi.waitFor(() => expect(transport.poll).toHaveBeenCalledTimes(2));
    }
    await vi.advanceTimersByTimeAsync(1_000);
    const receipt = send.mock.calls[0]![0];
    expect(publishExpiry).toHaveBeenCalledExactlyOnceWith([expect.objectContaining({
      id: receipt.clientId, sessionId: 'old-session', text: receipt.text, createdAt: now,
    })]);
    await vi.advanceTimersByTimeAsync(1_000);
    const contexts = order === 'poll before sweep' ? ['new-context'] : ['image-context', 'new-context'];
    expect(send.mock.calls.map(([input]) => [input.contextToken, input.clientId])).toEqual(
      contexts.map(context => [context, receipt.clientId]),
    );
    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='image'").pluck().get()).toBe('expired');
    expect(sql.prepare('SELECT task_id, status FROM wechat_outbox').all()).toEqual([{ task_id: 'image', status: 'delivered' }]);
    expect(send.mock.calls[0]![0].text).toContain(
      new Intl.DateTimeFormat(undefined, { dateStyle: 'short', timeStyle: 'short' }).format(100),
    );
    await im.commitFinal({ userId: 'owner', terminal: 'error', text: 'First turn failed' });
    finish();
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(contexts.length + 1));
    expect(send.mock.calls.at(-1)![0]).toMatchObject({ contextToken: 'first-context', text: 'First turn failed' });
    expect(dispatchAgentTurn).toHaveBeenCalledOnce();
  } finally {
    finish();
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
});

it.each(['backoff', 'restart', 'recovered', 'refresh', 'continuous-refresh'] as const)('unblocks the next WeChat turn after upload retries: %s', async mode => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const files = await import('node:fs/promises');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = await files.mkdtemp(path.join(tmpdir(), 'wechat-retry-'));
  const absPath = path.join(dir, 'reply.txt');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  let now = 100;
  const message = (id: string, peerId: string, sessionId: string) => ({
    id, platformMessageId: id, platformSeq: now, peerId, sessionId, receivedAt: now, platformCreatedAt: now,
    conversationEpoch: 0, contextToken: id + '-context', payloadJson: JSON.stringify({ text: id, attachments: [], unsupportedMedia: [] }),
  });
  const transport = blockingLiveTransport();
  const refreshDuringSend = mode === 'refresh' || mode === 'continuous-refresh';
  const recovered = mode === 'recovered' || mode === 'refresh';
  const expectedAttempts = refreshDuringSend ? 7 : 6;
  const uploads = vi.fn<WechatTransport['uploadMedia']>(async () => {
    const attempt = uploads.mock.calls.length;
    if (refreshDuringSend && (attempt === 6 || (mode === 'continuous-refresh' && attempt > 6))) {
      await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'updated-' + attempt, now });
    }
    if (recovered && attempt === expectedAttempts) {
      return { ref: { kind: 'file' }, fileName: 'reply.txt' };
    }
    throw new WechatIlinkError('NETWORK_ERROR', 'synthetic upload failure', true);
  });
  transport.uploadMedia = uploads;
  transport.sendMedia = vi.fn(async input => ({ clientId: input.clientId }));
  transport.sendMessage = vi.fn(async input => ({ clientId: input.clientId }));
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  const dispatched: string[] = [];
  const dispatchAgentTurn = async (args: { userId: string; userMessageId: string; beforeProviderStart(): Promise<void> }) => {
    await args.beforeProviderStart();
    dispatched.push(args.userMessageId);
    await im.commitFinal({ userId: args.userId, terminal: 'done', text: args.userMessageId });
    return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
  };
  im.attachTurnRuntime({ runner: { dispatchAgentTurn, stopActiveTurn: vi.fn() } } as never);
  const status = (id: string) => sql.prepare('SELECT status FROM wechat_inbox WHERE id = ?').pluck().get(id);
  try {
    await files.writeFile(absPath, 'synthetic attachment');
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, now, expectedCursor: '', nextCursor: '1',
      messages: [message('first', 'owner', 'old-session')] });
    expect(await store.leaseNextTask({ bindingEpoch, now })).toMatchObject({ id: 'first' });
    await store.markAccepted(bindingEpoch, 'first');
    await store.commitTerminal({ bindingEpoch, taskId: 'first', now, outbox: [
      { id: 'body', clientId: 'body-client', kind: 'final', chunkIndex: 0, text: 'body' },
      { id: 'file', clientId: 'file-client', kind: 'final', chunkIndex: 1, text: '',
        mediaJson: JSON.stringify([{ absPath, clientId: 'media-client' }]) },
    ] });
    now += 1;
    await store.commitPollBatch({ bindingEpoch, now, expectedCursor: '1', nextCursor: '2',
      messages: [message('next', 'owner', 'old-session'), message('other', 'peer', 'fresh-session')] });
    await im.init();
    await vi.waitFor(() => expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='file'").get())
      .toEqual({ status: 'pending', attempts: 3 }));
    expect(dispatched).toEqual(['other']);
    expect(status('next')).toBe('pending');
    expect(await store.claimOutbox(bindingEpoch, 'file', 0)).toBe(false);
    if (mode === 'backoff') {
      now += 30_000;
      await vi.advanceTimersByTimeAsync(1_000);
    } else {
      await im.dispose();
      now += 1_000;
      await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'new-context', now });
      await im.init();
    }
    await vi.waitFor(() => expect(status('next')).toBe('completed'));
    expect(dispatched).toEqual(['other', 'next']);
    expect(status('first')).toBe(recovered ? 'completed' : 'failed_terminal');
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE task_id='first' ORDER BY chunk_index").all()).toEqual([
      { status: 'delivered', attempts: 1 },
      { status: recovered ? 'delivered' : 'failed_terminal', attempts: expectedAttempts },
    ]);
    if (!recovered) {
      expect(sql.prepare("SELECT last_error_code FROM wechat_inbox WHERE id='first'").pluck().get()).toBe('NETWORK_ERROR');
      expect(transport.sendMedia).not.toHaveBeenCalled();
    } else {
      expect(transport.sendMedia).toHaveBeenCalledWith(expect.objectContaining({
        contextToken: refreshDuringSend ? 'updated-6' : 'new-context', clientId: 'media-client',
      }), expect.any(AbortSignal));
    }
    now += 120_000;
    await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'later', now });
    await vi.advanceTimersByTimeAsync(1_000);
    expect(uploads).toHaveBeenCalledTimes(expectedAttempts);
    expect(vi.mocked(transport.sendMessage).mock.calls.filter(([input]) => input.clientId === 'body-client')).toHaveLength(1);
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    await files.rm(dir, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it('refreshes all 101 queued expiry receipts when the peer sends a new token', async () => {
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const store = new WechatTaskStore(db, Buffer.alloc(32, 3));
  const bindingEpoch = 'epoch';
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now: 1 });
    let cursor = '';
    for (let offset = 0; offset < 101; offset += 20) {
      const messages = Array.from({ length: Math.min(20, 101 - offset) }, (_, index) => {
        const id = String(offset + index);
        return { id, platformMessageId: id, platformSeq: offset + index, peerId: 'owner',
          receivedAt: 100, platformCreatedAt: 100, sessionId: 'old-session', conversationEpoch: 0,
          payloadJson: '{}', contextToken: 'old-token' };
      });
      const nextCursor = String(offset);
      await store.commitPollBatch({ bindingEpoch, expectedCursor: cursor, nextCursor, now: 100, messages });
      await db.tx('wechatExpirePendingTasks', { bindingEpoch, now: 1_800_100, expiryNotice: 'Expired' });
      cursor = nextCursor;
    }
    await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'fresh-token', now: 1_800_101 });
    const first = await store.listDueOutbox(bindingEpoch, 1_800_101, 100);
    expect(first).toHaveLength(100);
    for (const item of first) await store.markOutboxDelivered(bindingEpoch, item.id, 1_800_101);
    const remaining = await store.listDueOutbox(bindingEpoch, 1_800_101);
    expect(remaining).toHaveLength(1);
    for (const item of [...first, ...remaining]) {
      expect((await store.getOutboxTarget(bindingEpoch, item.taskId)).contextToken).toBe('fresh-token');
    }
  } finally {
    store.destroy();
    sql.close();
  }
});



it('caps outbox attempts across restarts and never revives terminal failures', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  let now = 1_000_000;
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const transport = blockingLiveTransport();
  let failFirst = true;
  const sends: string[] = [];
  transport.sendMessage = vi.fn(async input => {
    if (input.clientId === 'old-client' && failFirst) {
      throw new WechatIlinkError('SEND_REJECTED', 'synthetic refusal', true, { ret: 1205 });
    }
    sends.push(input.clientId);
    return { clientId: input.clientId };
  });
  const createIM = () => new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  let im = createIM();
  const advances = async (ms: number) => {
    now += ms;
    await vi.advanceTimersByTimeAsync(ms);
  };
  const taskMessage = (id: string, sessionId: string, at: number) => ({
    id, platformMessageId: id, platformSeq: at, peerId: 'owner', sessionId, receivedAt: at, platformCreatedAt: at,
    conversationEpoch: 0, contextToken: id + '-context',
    payloadJson: JSON.stringify({ text: id, attachments: [], unsupportedMedia: [] }),
  });
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now,
      messages: [taskMessage('old', 'session-old', now)] });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '1', nextCursor: '2', now,
      messages: [taskMessage('next', 'session-next', now + 1)] });
    expect(await store.leaseNextTask({ bindingEpoch, now })).toMatchObject({ id: 'old' });
    await store.markAccepted(bindingEpoch, 'old');
    await store.commitTerminal({ bindingEpoch, taskId: 'old', now, outbox: [
      { id: 'old-out', clientId: 'old-client', kind: 'final', chunkIndex: 0, text: 'old-reply' },
    ] });
    expect(await store.leaseNextTask({ bindingEpoch, now: now + 2 })).toMatchObject({ id: 'next' });
    await store.markAccepted(bindingEpoch, 'next');
    await store.commitTerminal({ bindingEpoch, taskId: 'next', now, outbox: [
      { id: 'next-out', clientId: 'next-client', kind: 'final', chunkIndex: 0, text: 'next-reply' },
    ] });
    await im.init();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='next-out'").get())
      .toEqual({ status: 'delivered', attempts: 1 }));
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='old-out'").get())
      .toEqual({ status: 'pending', attempts: 3 });
    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='old'").pluck().get()).toBe('delivery_pending');

    await im.dispose();
    await advances(1_000);
    im = createIM();
    await im.init();
    await advances(30_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT attempts FROM wechat_outbox WHERE id='old-out'").pluck().get()).toBe(6));
    expect(sql.prepare("SELECT status FROM wechat_outbox WHERE id='old-out'").pluck().get()).toBe('pending');

    await im.dispose();
    await advances(1_000);
    im = createIM();
    await im.init();
    await advances(120_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_outbox WHERE id='old-out'").pluck().get()).toBe('failed_terminal'));
    expect(sql.prepare("SELECT attempts FROM wechat_outbox WHERE id='old-out'").pluck().get()).toBe(WECHAT_OUTBOX_ATTEMPT_LIMIT);
    expect(sql.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id='old'").get())
      .toEqual({ status: 'failed_terminal', last_error_code: 'SEND_REJECTED' });
    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='next'").pluck().get()).toBe('completed');
    expect(sends).toEqual(['next-client']);
    const sendCount = vi.mocked(transport.sendMessage).mock.calls.length;

    failFirst = false;
    await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'fresh-context', now });
    await advances(10 * 60_000);
    await im.dispose();
    im = createIM();
    await im.init();
    await advances(10 * 60_000);
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='old-out'").get())
      .toEqual({ status: 'failed_terminal', attempts: WECHAT_OUTBOX_ATTEMPT_LIMIT });
    expect(vi.mocked(transport.sendMessage).mock.calls.length).toBe(sendCount);
    expect(sends).toEqual(['next-client']);
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
});

it('tries an aged outbox row once and stops retrying rejected notices', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  let now = 2_000_000;
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const transport = blockingLiveTransport();
  transport.sendMessage = vi.fn(async () => {
    throw new WechatIlinkError('SEND_REJECTED', 'synthetic refusal', true, { ret: 1205 });
  });
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now,
      messages: [{
        id: 'aged', platformMessageId: 'aged', platformSeq: 1, peerId: 'owner', sessionId: 'session-aged',
        receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'aged-context',
        payloadJson: JSON.stringify({ text: 'aged', attachments: [], unsupportedMedia: [] }),
      }],
      mediaBlobs: [{ hash: 'a'.repeat(64), ext: '.png', mimeType: 'image/png', bytes: 4,
        isCache: true, createdAt: now, lastAccessAt: now }],
      mediaRefs: [{ id: 'aged-ref', hash: 'a'.repeat(64), taskId: 'aged', label: 'image', createdAt: now }],
    });
    await store.leaseNextTask({ bindingEpoch, now });
    await store.markAccepted(bindingEpoch, 'aged');
    await store.commitTerminal({ bindingEpoch, taskId: 'aged', now, outbox: [
      { id: 'aged-out', clientId: 'aged-client', kind: 'final', chunkIndex: 0, text: 'aged-reply' },
    ] });
    sql.prepare("UPDATE wechat_outbox SET created_at = ? WHERE id = 'aged-out'")
      .run(now - WECHAT_OUTBOX_AGE_LIMIT_MS);

    const expiredAt = now - 1_000;
    now = expiredAt;
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '1', nextCursor: '2', now,
      messages: [{
        id: 'queued', platformMessageId: 'queued', platformSeq: 2, peerId: 'owner', sessionId: 'fresh-session',
        receivedAt: expiredAt - 31 * 60_000, platformCreatedAt: expiredAt - 31 * 60_000, conversationEpoch: 0,
        contextToken: 'queued-context',
        payloadJson: JSON.stringify({ text: 'queued', attachments: [], unsupportedMedia: [] }),
      }],
    });
    now = 2_000_000;
    await im.init();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id='aged'").get())
      .toEqual({ status: 'failed_terminal', last_error_code: 'SEND_REJECTED' }));
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='aged-out'").get())
      .toEqual({ status: 'failed_terminal', attempts: 1 });
    expect(sql.prepare("SELECT COUNT(*) FROM media_refs WHERE ref_id = 'aged'").pluck().get()).toBe(0);

    await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='queued'").pluck().get()).toBe('expired'));
    const notice = sql.prepare("SELECT id, kind FROM wechat_outbox WHERE task_id='queued'").get() as { id: string; kind: string };
    expect(notice.kind).toBe('error');
    await vi.waitFor(() => expect(sql.prepare('SELECT attempts FROM wechat_outbox WHERE id = ?').pluck().get(notice.id)).toBe(3));
    now += 31_000;
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect(sql.prepare('SELECT attempts FROM wechat_outbox WHERE id = ?').pluck().get(notice.id)).toBe(6));
    now += 121_000;
    await vi.advanceTimersByTimeAsync(121_000);
    await vi.waitFor(() => expect(sql.prepare('SELECT status FROM wechat_outbox WHERE id = ?').pluck().get(notice.id)).toBe('failed_terminal'));
    expect(sql.prepare('SELECT attempts FROM wechat_outbox WHERE id = ?').pluck().get(notice.id)).toBe(WECHAT_OUTBOX_ATTEMPT_LIMIT);
    expect(sql.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id='queued'").get())
      .toEqual({ status: 'expired', last_error_code: 'SEND_REJECTED' });
    expect(sql.prepare('SELECT COUNT(*) FROM messages WHERE id = ?').pluck().get(notice.id)).toBe(1);
    const count = vi.mocked(transport.sendMessage).mock.calls.length;
    await store.refreshPendingOutboxContext({ bindingEpoch, peerId: 'owner', contextToken: 'after-terminal', now });
    now += 120_000;
    await vi.advanceTimersByTimeAsync(120_000);
    expect(sql.prepare('SELECT status, attempts FROM wechat_outbox WHERE id = ?').get(notice.id))
      .toEqual({ status: 'failed_terminal', attempts: WECHAT_OUTBOX_ATTEMPT_LIMIT });
    expect(sql.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id='queued'").get())
      .toEqual({ status: 'expired', last_error_code: 'SEND_REJECTED' });
    expect(vi.mocked(transport.sendMessage).mock.calls.length).toBe(count);
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
});

it('delivers committed text first and retries an attachment row without resending text', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const files = await import('node:fs/promises');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = await files.mkdtemp(path.join(tmpdir(), 'wechat-split-'));
  const valid = path.join(dir, 'valid.bin');
  await files.writeFile(valid, 'synthetic attachment');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  let now = 3_000_000;
  let failUpload = true;
  const transport = blockingLiveTransport();
  transport.sendMessage = vi.fn(async input => ({ clientId: input.clientId }));
  transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async ({ fileName }) => {
    if (failUpload) throw new WechatIlinkError('SEND_REJECTED', 'synthetic refusal', true, { ret: 1205 });
    return { ref: { kind: 'file' }, fileName };
  });
  transport.sendMedia = vi.fn(async input => ({ clientId: input.clientId }));
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  im.attachTurnRuntime({
    runner: {
      stopActiveTurn: vi.fn(),
      dispatchAgentTurn: async (args: { userId: string; userMessageId: string; beforeProviderStart(): Promise<void> }) => {
        await args.beforeProviderStart();
        await im.commitFinal({ userId: args.userId, terminal: 'done', text: 'split reply body', mediaAbsPaths: [valid] });
        return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
      },
    },
  } as never);
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now,
      messages: [{
        id: 'task-text', platformMessageId: 'task-text', platformSeq: 1, peerId: 'owner', sessionId: 'session-split',
        receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'text-context',
        payloadJson: JSON.stringify({ text: 'task-text', attachments: [], unsupportedMedia: [] }),
      }],
    });
    await im.init();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE task_id='task-text' AND chunk_index=1").get())
      .toEqual({ status: 'pending', attempts: 3 }));
    expect(sql.prepare("SELECT chunk_index, text, media_json, status, attempts FROM wechat_outbox WHERE task_id='task-text' ORDER BY chunk_index").all())
      .toEqual([
        { chunk_index: 0, text: 'split reply body', media_json: '[]', status: 'delivered', attempts: 1 },
        { chunk_index: 1, text: '', media_json: expect.stringContaining('valid.bin'), status: 'pending', attempts: 3 },
      ]);
    expect(vi.mocked(transport.sendMessage).mock.calls.filter(([input]) => input.text === 'split reply body')).toHaveLength(1);

    failUpload = false;
    now += 31_000;
    await vi.advanceTimersByTimeAsync(31_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='task-text'").pluck().get()).toBe('completed'));
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE task_id='task-text' ORDER BY chunk_index").all()).toEqual([
      { status: 'delivered', attempts: 1 },
      { status: 'delivered', attempts: 4 },
    ]);
    expect(vi.mocked(transport.sendMessage).mock.calls.filter(([input]) => input.text === 'split reply body')).toHaveLength(1);
    expect(transport.sendMedia).toHaveBeenCalledWith(expect.objectContaining({ clientId: expect.any(String) }), expect.any(AbortSignal));
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    await files.rm(dir, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it('keeps delivered text and attachments when another attachment fails permanently and continues the queue', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const files = await import('node:fs/promises');
  const path = await import('node:path');
  const { tmpdir } = await import('node:os');
  const dir = await files.mkdtemp(path.join(tmpdir(), 'wechat-mix-'));
  const valid = path.join(dir, 'valid.bin');
  const missing = path.join(dir, 'missing.bin');
  await files.writeFile(valid, 'synthetic attachment');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  let now = 4_000_000;
  const transport = blockingLiveTransport();
  transport.sendMessage = vi.fn(async input => ({ clientId: input.clientId }));
  transport.uploadMedia = vi.fn<WechatTransport['uploadMedia']>(async ({ fileName }) => ({ ref: { kind: 'file' }, fileName }));
  transport.sendMedia = vi.fn(async input => ({ clientId: input.clientId }));
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  const dispatched: string[] = [];
  im.attachTurnRuntime({
    runner: {
      stopActiveTurn: vi.fn(),
      dispatchAgentTurn: async (args: { userId: string; userMessageId: string; beforeProviderStart(): Promise<void> }) => {
        await args.beforeProviderStart();
        dispatched.push(args.userMessageId);
        await im.commitFinal({
          userId: args.userId, terminal: 'done',
          text: args.userMessageId === 'task-mix' ? 'mixed reply body' : 'follow-up reply',
          ...(args.userMessageId === 'task-mix' ? { mediaAbsPaths: [valid, missing] } : {}),
        });
        return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
      },
    },
  } as never);
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now,
      messages: [
        { id: 'task-mix', platformMessageId: 'task-mix', platformSeq: 1, peerId: 'owner', sessionId: 'session-mix',
          receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'mix-context',
          payloadJson: JSON.stringify({ text: 'task-mix', attachments: [], unsupportedMedia: [] }) },
        { id: 'task-next', platformMessageId: 'task-next', platformSeq: 2, peerId: 'owner', sessionId: 'session-mix',
          receivedAt: now + 1, platformCreatedAt: now + 1, conversationEpoch: 0, contextToken: 'next-context',
          payloadJson: JSON.stringify({ text: 'task-next', attachments: [], unsupportedMedia: [] }) },
      ],
    });
    await im.init();
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='task-next'").pluck().get()).toBe('completed'));
    expect(sql.prepare("SELECT status, last_error_code FROM wechat_inbox WHERE id='task-mix'").get())
      .toEqual({ status: 'failed_terminal', last_error_code: 'ENOENT' });
    expect(sql.prepare("SELECT chunk_index, text, status, attempts, media_json FROM wechat_outbox WHERE task_id='task-mix' ORDER BY chunk_index").all())
      .toEqual([
        { chunk_index: 0, text: 'mixed reply body', status: 'delivered', attempts: 1, media_json: '[]' },
        expect.objectContaining({ chunk_index: 1, text: '', status: 'delivered', attempts: 1, media_json: expect.stringContaining('valid.bin') }),
        expect.objectContaining({ chunk_index: 2, text: '', status: 'failed_terminal', attempts: 1, media_json: expect.stringContaining('missing.bin') }),
      ]);
    expect(sql.prepare("SELECT text, status, attempts FROM wechat_outbox WHERE task_id='task-next'").get())
      .toEqual({ text: 'follow-up reply', status: 'delivered', attempts: 1 });
    expect(vi.mocked(transport.sendMessage).mock.calls.filter(([input]) => input.text === 'mixed reply body')).toHaveLength(1);
    expect(dispatched).toEqual(['task-mix', 'task-next']);
    expect((await files.stat(valid)).isFile()).toBe(true);
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    await files.rm(dir, { recursive: true, force: true });
    vi.useRealTimers();
  }
});

it.each([
  ['three minutes', 3 * 60_000],
  ['two hours', 2 * 60 * 60_000],
] as const)('delivers a finished reply once after the link was down for %s', async (_label, outageMs) => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  const startedAt = 1_000_000;
  let now = startedAt;
  const offline = () => now - startedAt < outageMs;
  const linkError = () => new WechatIlinkError('NETWORK_ERROR', 'synthetic offline', true);
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const transport = blockingLiveTransport();
  const waitForMessages = vi.mocked(transport.poll).getMockImplementation()!;
  let reconnected = false;
  vi.mocked(transport.poll).mockImplementation(async (cursor, signal) => {
    if (offline()) throw linkError();
    if (reconnected) return waitForMessages(cursor, signal);
    reconnected = true;
    return { cursor, messages: [] };
  });
  const delivered: string[] = [];
  transport.sendMessage = vi.fn(async input => {
    if (offline()) throw linkError();
    delivered.push(input.clientId);
    return { clientId: input.clientId };
  });
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  const reply = () => sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='reply'").get() as { status: string; attempts: number };
  const advance = async (ms: number, step: number) => {
    for (let elapsed = 0; elapsed < ms; elapsed += step) {
      now += step;
      await vi.advanceTimersByTimeAsync(step);
    }
  };
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now, messages: [{
      id: 'question', platformMessageId: 'question', platformSeq: 1, peerId: 'owner', sessionId: 'old-session',
      receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'question-context',
      payloadJson: JSON.stringify({ text: 'question', attachments: [], unsupportedMedia: [] }),
    }] });
    await store.leaseNextTask({ bindingEpoch, now });
    await store.markAccepted(bindingEpoch, 'question');
    await store.commitTerminal({ bindingEpoch, taskId: 'question', now, outbox: [
      { id: 'reply', clientId: 'reply-client', kind: 'final', chunkIndex: 0, text: 'answer' },
    ] });
    await im.init();
    await advance(outageMs - 1_000, 1_000);
    expect(reply().status).toBe('pending');
    expect(reply().attempts).toBeLessThanOrEqual(3);
    await advance(3 * 60_000, 1_000);
    expect(reply().status).toBe('delivered');
    expect(delivered.filter(id => id === 'reply-client')).toEqual(['reply-client']);
    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='question'").pluck().get()).toBe('completed');
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
}, 60_000);

it.each(['SEND_REJECTED', 'NETWORK_ERROR'] as const)('stops after eight %s failures while messages still arrive', async code => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const store = new WechatTaskStore(db, key);
  const bindingEpoch = 'epoch';
  let now = 1_000_000;
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const transport = blockingLiveTransport();
  transport.sendMessage = vi.fn(async () => { throw new WechatIlinkError(code, 'synthetic failure', true); });
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now, messages: [{
      id: 'question', platformMessageId: 'question', platformSeq: 1, peerId: 'owner', sessionId: 'old-session',
      receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'question-context',
      payloadJson: JSON.stringify({ text: 'question', attachments: [], unsupportedMedia: [] }),
    }] });
    await store.leaseNextTask({ bindingEpoch, now });
    await store.markAccepted(bindingEpoch, 'question');
    await store.commitTerminal({ bindingEpoch, taskId: 'question', now, outbox: [
      { id: 'reply', clientId: 'reply-client', kind: 'final', chunkIndex: 0, text: 'answer' },
    ] });
    await im.init();
    for (let elapsed = 0; elapsed < 10 * 60; elapsed += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='reply'").get())
      .toEqual({ status: 'failed_terminal', attempts: WECHAT_OUTBOX_ATTEMPT_LIMIT });
    expect(transport.sendMessage).toHaveBeenCalledTimes(WECHAT_OUTBOX_ATTEMPT_LIMIT);
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
}, 60_000);

it('serializes immediate and periodic outbox flushes so chunk 1 waits for chunk 0 confirmation and each chunk is claimed once', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const bindingEpoch = 'epoch';
  let now = 1_000_000;
  const claims = new Map<string, number>();
  const baseExec = vi.mocked(db.exec).getMockImplementation()!;
  vi.mocked(db.exec).mockImplementation((async (query: string, params: unknown[] = []) => {
    const res = await baseExec(query, params);
    if (query.includes("SET status = 'sending'") && res.changes === 1) {
      const id = String(params[1]);
      claims.set(id, (claims.get(id) ?? 0) + 1);
    }
    return res;
  }) as DbClient['exec']);
  const store = new WechatTaskStore(db, key);
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const transport = blockingLiveTransport();
  transport.getTypingTicket = vi.fn(async () => { throw new Error('unavailable'); });
  const events: string[] = [];
  let releaseChunk0!: () => void;
  const chunk0Gate = new Promise<void>(resolve => { releaseChunk0 = resolve; });
  let markChunk0Started!: () => void;
  const chunk0Started = new Promise<void>(resolve => { markChunk0Started = resolve; });
  let sendCount = 0;
  transport.sendMessage = vi.fn(async input => {
    const idx = sendCount;
    sendCount += 1;
    events.push(`start:${idx}`);
    if (idx === 0) {
      markChunk0Started();
      await chunk0Gate;
    }
    events.push(`end:${idx}`);
    return { clientId: input.clientId };
  });
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  const longReply = `${'甲'.repeat(1_900)}\n\n${'乙'.repeat(1_900)}`;
  im.attachTurnRuntime({
    runner: {
      dispatchAgentTurn: vi.fn(async (input: { beforeProviderStart?: () => Promise<void> }) => {
        await input.beforeProviderStart?.();
        await im.commitFinal({ userId: 'owner', text: longReply, terminal: 'done' });
        return { kind: 'accepted', terminal: Promise.resolve({ outcome: 'done' }) };
      }),
      disposeAllSessions: vi.fn(async () => undefined),
      stopActiveTurn: vi.fn(async () => undefined),
    },
    repo: {},
    config: {},
    resetSessionToDefaults: vi.fn(),
  } as never);
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now, messages: [{
      id: 'task-race', platformMessageId: 'pm-race', platformSeq: 1, peerId: 'owner', sessionId: 'old-session',
      receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'ctx-race',
      payloadJson: JSON.stringify({ text: 'generate long text', attachments: [], unsupportedMedia: [] }),
    }] });
    await im.init();
    await vi.advanceTimersByTimeAsync(500);
    await chunk0Started;

    const chunks = sql.prepare(
      "SELECT id, chunk_index AS chunkIndex, status FROM wechat_outbox WHERE task_id='task-race' ORDER BY chunk_index ASC",
    ).all() as Array<{ id: string; chunkIndex: number; status: string }>;
    expect(chunks.map(c => c.chunkIndex)).toEqual([0, 1]);
    expect(chunks[0]?.status).toBe('sending');
    expect(chunks[1]?.status).toBe('pending');

    for (let step = 0; step < 5; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(events).toEqual(['start:0']);
    await expect(store.listDueOutbox(bindingEpoch, now)).resolves.toEqual([]);
    await expect(store.claimOutbox(bindingEpoch, chunks[1]!.id, 0)).resolves.toBe(false);

    releaseChunk0();
    for (let step = 0; step < 3; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(events).toEqual(['start:0', 'end:0', 'start:1', 'end:1']);
    expect(claims.get(chunks[0]!.id)).toBe(1);
    expect(claims.get(chunks[1]!.id)).toBe(1);
    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='task-race'").pluck().get()).toBe('completed');
  } finally {
    releaseChunk0();
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
}, 60_000);

it('blocks later chunks while chunk 0 is in backoff, delivers another recipient, and reuses the original clientId on retry', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const bindingEpoch = 'epoch';
  let now = 1_000_000;
  const store = new WechatTaskStore(db, key);
  const credentials = { bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now };
  const transport = blockingLiveTransport();
  let peerAFailuresRemaining = 3;
  const deliveredSends: Array<{ peerId: string; clientId: string; text: string }> = [];
  const allSends: Array<{ peerId: string; clientId: string; text: string }> = [];
  transport.sendMessage = vi.fn(async input => {
    allSends.push({ peerId: input.peerId, clientId: input.clientId, text: input.text });
    if (input.peerId === 'peer-a' && peerAFailuresRemaining > 0) {
      peerAFailuresRemaining -= 1;
      throw new WechatIlinkError('PROTOCOL_ERROR', 'transient failure', true);
    }
    deliveredSends.push({ peerId: input.peerId, clientId: input.clientId, text: input.text });
    return { clientId: input.clientId };
  });
  const im = new WechatIM(deps({ getDbClient: () => db, createTransport: () => transport, now: () => now,
    host: host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? JSON.stringify(credentials) : null }) }));
  try {
    await store.activateBindingEpoch({ bindingEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch, expectedCursor: '', nextCursor: '1', now, messages: [
      {
        id: 'task-a', platformMessageId: 'pm-a', platformSeq: 1, peerId: 'peer-a', sessionId: 'old-session',
        receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'ctx-a',
        payloadJson: JSON.stringify({ text: 'q-a', attachments: [], unsupportedMedia: [] }),
      },
      {
        id: 'task-b', platformMessageId: 'pm-b', platformSeq: 2, peerId: 'peer-b', sessionId: 'fresh-session',
        receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'ctx-b',
        payloadJson: JSON.stringify({ text: 'q-b', attachments: [], unsupportedMedia: [] }),
      },
    ] });
    await store.leaseNextTask({ bindingEpoch, now });
    await store.markAccepted(bindingEpoch, 'task-a');
    await store.commitTerminal({ bindingEpoch, taskId: 'task-a', now, outbox: [
      { id: 'a-0', clientId: 'a-client-0', kind: 'final', chunkIndex: 0, text: 'A-part-0' },
      { id: 'a-1', clientId: 'a-client-1', kind: 'final', chunkIndex: 1, text: 'A-part-1' },
    ] });
    await store.leaseNextTask({ bindingEpoch, now });
    await store.markAccepted(bindingEpoch, 'task-b');
    await store.commitTerminal({ bindingEpoch, taskId: 'task-b', now, outbox: [
      { id: 'b-0', clientId: 'b-client-0', kind: 'final', chunkIndex: 0, text: 'B-part-0' },
    ] });

    await im.init();
    for (let step = 0; step < 3; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }

    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='task-b'").pluck().get()).toBe('completed');
    expect(deliveredSends).toEqual([{ peerId: 'peer-b', clientId: 'b-client-0', text: 'B-part-0' }]);
    const chunkA0 = sql.prepare("SELECT status, attempts, next_retry_at AS nextRetryAt FROM wechat_outbox WHERE id='a-0'")
      .get() as { status: string; attempts: number; nextRetryAt: number };
    const chunkA1 = sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='a-1'")
      .get() as { status: string; attempts: number };
    expect(chunkA0.status).toBe('pending');
    expect(chunkA0.attempts).toBe(3);
    expect(chunkA0.nextRetryAt).toBeGreaterThan(now);
    expect(chunkA1).toEqual({ status: 'pending', attempts: 0 });
    expect(allSends.some(s => s.clientId === 'a-client-1')).toBe(false);
    await expect(store.listDueOutbox(bindingEpoch, now)).resolves.toEqual([]);

    now = chunkA0.nextRetryAt + 1_000;
    await vi.advanceTimersByTimeAsync(2_000);

    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='task-a'").pluck().get()).toBe('completed');
    expect(deliveredSends).toEqual([
      { peerId: 'peer-b', clientId: 'b-client-0', text: 'B-part-0' },
      { peerId: 'peer-a', clientId: 'a-client-0', text: 'A-part-0' },
      { peerId: 'peer-a', clientId: 'a-client-1', text: 'A-part-1' },
    ]);
    expect(allSends.filter(s => s.clientId === 'a-client-0')).toHaveLength(4);
    expect(allSends.filter(s => s.clientId === 'a-client-1')).toHaveLength(1);
  } finally {
    await im.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
}, 60_000);

it('holds later chunks across restart while chunk 0 waits for fresh context, settles terminal on exhaustion to unblock new tasks, and stops old bindings', async () => {
  vi.useFakeTimers();
  const { sql, db } = await openWechatTestDb();
  const { WechatTaskStore } = await import('../../im/wechat/taskStore');
  const key = Buffer.alloc(32, 3);
  const oldEpoch = 'epoch-old';
  const newEpoch = 'epoch-new';
  let now = 1_000_000;
  const store = new WechatTaskStore(db, key);
  const credsFor = (bindingEpoch: string) => ({
    bindingEpoch, botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: now,
  });
  const oldSent: string[] = [];
  const oldTransport = blockingLiveTransport();
  oldTransport.sendMessage = vi.fn(async input => {
    oldSent.push(input.clientId);
    throw new WechatIlinkError('SEND_REJECTED', 'context still failing', true);
  });
  const newSent: string[] = [];
  const newTransport = blockingLiveTransport();
  newTransport.sendMessage = vi.fn(async input => {
    newSent.push(input.clientId);
    return { clientId: input.clientId };
  });
  const createIM = (bindingEpoch: string, transport: WechatTransport) => new WechatIM(deps({
    getDbClient: () => db,
    createTransport: () => transport,
    now: () => now,
    host: host({
      secretRead: name => name === 'wechat_data_key_v1'
        ? key.toString('base64')
        : name === `wechat_credentials_${bindingEpoch}`
          ? JSON.stringify(credsFor(bindingEpoch))
          : null,
    }),
  }));
  let im = createIM(oldEpoch, oldTransport);
  let imNew: WechatIM | null = null;
  try {
    await store.activateBindingEpoch({ bindingEpoch: oldEpoch, expectedActiveEpoch: null, now });
    await store.commitPollBatch({ bindingEpoch: oldEpoch, expectedCursor: '', nextCursor: '1', now, messages: [
      {
        id: 't1', platformMessageId: 'pm-1', platformSeq: 1, peerId: 'peer-a', sessionId: 'old-session',
        receivedAt: now, platformCreatedAt: now, conversationEpoch: 0, contextToken: 'ctx-old',
        payloadJson: JSON.stringify({ text: 'q1', attachments: [], unsupportedMedia: [] }),
      },
      {
        id: 't2', platformMessageId: 'pm-2', platformSeq: 2, peerId: 'peer-a', sessionId: 'old-session',
        receivedAt: now + 1, platformCreatedAt: now + 1, conversationEpoch: 0, contextToken: 'ctx-old',
        payloadJson: JSON.stringify({ text: 'q2', attachments: [], unsupportedMedia: [] }),
      },
    ] });
    await store.leaseNextTask({ bindingEpoch: oldEpoch, now });
    await store.markAccepted(oldEpoch, 't1');
    await store.commitTerminal({ bindingEpoch: oldEpoch, taskId: 't1', now, outbox: [
      { id: 't1-0', clientId: 't1-client-0', kind: 'final', chunkIndex: 0, text: 'T1-part-0' },
      { id: 't1-1', clientId: 't1-client-1', kind: 'final', chunkIndex: 1, text: 'T1-part-1' },
    ] });
    sql.prepare("UPDATE wechat_outbox SET attempts=6, next_retry_at=? WHERE id='t1-0'").run(now + 60_000);

    await im.init();
    for (let step = 0; step < 5; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(oldSent).toEqual([]);
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='t1-1'").get())
      .toEqual({ status: 'pending', attempts: 0 });
    await expect(store.leaseNextTask({ bindingEpoch: oldEpoch, now })).resolves.toBeNull();

    await store.refreshPendingOutboxContext({
      bindingEpoch: oldEpoch, peerId: 'peer-a', contextToken: 'ctx-refreshed', now,
    });
    for (let step = 0; step < 5; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='t1-0'").get())
      .toEqual({ status: 'failed_terminal', attempts: WECHAT_OUTBOX_ATTEMPT_LIMIT });
    expect(sql.prepare("SELECT status, attempts FROM wechat_outbox WHERE id='t1-1'").get())
      .toEqual({ status: 'failed_terminal', attempts: 0 });
    expect(sql.prepare("SELECT status FROM wechat_inbox WHERE id='t1'").pluck().get()).toBe('failed_terminal');
    expect(oldSent).toEqual(['t1-client-0', 't1-client-0']);

    const nextTask = await store.leaseNextTask({ bindingEpoch: oldEpoch, now });
    expect(nextTask?.id).toBe('t2');
    await store.markAccepted(oldEpoch, 't2');
    await store.commitTerminal({ bindingEpoch: oldEpoch, taskId: 't2', now, outbox: [
      { id: 't2-0', clientId: 't2-client-0', kind: 'final', chunkIndex: 0, text: 'T2-part-0' },
      { id: 't2-1', clientId: 't2-client-1', kind: 'final', chunkIndex: 1, text: 'T2-part-1' },
    ] });
    sql.prepare("UPDATE wechat_outbox SET next_retry_at=? WHERE task_id='t2'").run(now + 10_000);

    await im.dispose();
    await store.closeBindingEpoch(oldEpoch, now);
    await store.activateBindingEpoch({ bindingEpoch: newEpoch, expectedActiveEpoch: null, now });
    oldSent.length = 0;
    imNew = createIM(newEpoch, newTransport);
    await imNew.init();
    now += 20_000;
    for (let step = 0; step < 5; step += 1) {
      now += 1_000;
      await vi.advanceTimersByTimeAsync(1_000);
    }
    expect(oldSent).toEqual([]);
    expect(newSent).toEqual([]);
    expect(sql.prepare("SELECT status FROM wechat_outbox WHERE id='t2-0'").pluck().get()).toBe('pending');
    expect(sql.prepare("SELECT status FROM wechat_outbox WHERE id='t2-1'").pluck().get()).toBe('pending');
  } finally {
    await im.dispose();
    if (imNew) await imNew.dispose();
    store.destroy();
    sql.close();
    vi.useRealTimers();
  }
}, 60_000);
