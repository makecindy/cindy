import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DbClient } from '../client/DbClient';
import { tx as runTx } from '../worker/opHandlers/tx';
import { encryptWechatContextToken } from '../../im/wechat/contextCrypto';
import { WechatIM, type WechatIMDeps } from '../../im/wechat/WechatIM';
import type { Logger } from '../../logger';
import { WechatTaskStore } from '../../im/wechat/taskStore';
import { blockingLiveTransport, deps, fakeDb, host } from '../../im/wechat/__tests__/wechatFixtures';

const key = Buffer.alloc(32, 3);
const MINUTE = 60_000;
const PRIVATE_DETAIL = 'private-detail';
const MAX_INJECTED_FAILURES = 100;
type Operation = 'wechatLeaseNextTask' | 'wechatMarkAccepted' | 'wechatCommitInterrupted' | 'wechatReleaseDispatch' | 'count';

beforeEach(() => {
  vi.useFakeTimers();
  vi.spyOn(Math, 'random').mockReturnValue(0.5);
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.useRealTimers();
});

async function setup(options: { guarded?: boolean; beforeInit?: (seed: (id: string, session?: string, contextKey?: Buffer) => void) => void } = {}) {
  const sql = new Database(':memory:');
  sql.exec(`CREATE TABLE sessions(id TEXT PRIMARY KEY NOT NULL, status TEXT DEFAULT 'active', cleared_at INTEGER,
      list_preview TEXT, list_preview_role TEXT, list_message_count INTEGER);
    CREATE TABLE messages(id TEXT PRIMARY KEY, client_id TEXT, session_id TEXT, role TEXT, content TEXT, created_at INTEGER);
    CREATE TABLE media_blobs(hash TEXT PRIMARY KEY, ext TEXT, mime_type TEXT, bytes INTEGER, is_cache INTEGER, created_at INTEGER, last_access_at INTEGER);
    CREATE TABLE media_refs(id TEXT PRIMARY KEY, hash TEXT, ref_kind TEXT, ref_id TEXT, origin_session_id TEXT, origin_kind TEXT, origin_id TEXT, label TEXT, created_at INTEGER);
    INSERT INTO sessions(id) VALUES('main'),('other');`);
  sql.exec(fs.readFileSync(path.resolve(process.cwd(), 'drizzle/0082_daffy_calypso.sql'), 'utf8').replaceAll('--> statement-breakpoint', ''));
  const faults: Array<{ operation: Operation; when: 'before' | 'after'; times: number; skip?: number; error?: unknown }> = [];
  const leases: number[] = [];
  const calls: string[] = [];
  const starts: number[] = [];
  let hold: Promise<void> | undefined;
  let countHold: Promise<void> | undefined;
  let sequence = 0;
  let injected = 0;
  let openGate!: () => void;
  const gate = new Promise<void>(resolve => { openGate = resolve; });
  const fail = async (operation: string, when: 'before' | 'after') => {
    const fault = faults.find(item => item.operation === operation && item.when === when && item.times > 0);
    if (!fault) return;
    if (fault.skip) {
      fault.skip -= 1;
      return;
    }
    if (injected >= MAX_INJECTED_FAILURES) {
      await gate;
      return;
    }
    injected += 1;
    fault.times -= 1;
    if ('error' in fault) throw fault.error;
    throw Object.assign(new Error(PRIVATE_DETAIL), {
      code: when === 'before' ? 'DB_TRANSPORT_NOT_SENT' : 'DB_TRANSPORT_OUTCOME_UNKNOWN',
    });
  };
  const db = fakeDb({
    query: (async (query: string, params: unknown[] = []) => sql.prepare(query).all(...params)) as DbClient['query'],
    queryOne: (async (query: string, params: unknown[] = []) => {
      if (query.includes('COUNT(*)')) {
        if (countHold) await countHold;
        await fail('count', 'before');
      }
      return sql.prepare(query).get(...params);
    }) as DbClient['queryOne'],
    exec: (async (query: string, params: unknown[] = []) => sql.prepare(query).run(...params)) as DbClient['exec'],
    tx: (async (name: string, args: unknown) => {
      calls.push(name);
      if (name === 'wechatMarkAccepted') starts.push(Date.now());
      if (name === 'wechatLeaseNextTask') {
        leases.push(Date.now());
        if (hold) await hold;
      }
      await fail(name, 'before');
      const result = runTx(sql, { name, args } as never);
      await fail(name, 'after');
      return result;
    }) as DbClient['tx'],
  });
  const store = new WechatTaskStore(db, key);
  await store.activateBindingEpoch({ bindingEpoch: 'epoch', expectedActiveEpoch: null, now: Date.now() });
  const scope = { current: true, account: true };
  let guardedFailures = 0;
  if (options.guarded) {
    db.withMemberDatabase = operation => {
      leases.push(Date.now());
      if (guardedFailures > 0) {
        guardedFailures -= 1;
        throw Object.assign(new Error(PRIVATE_DETAIL), { code: 'SQLITE_BUSY' });
      }
      return operation(sql);
    };
  }
  const credentials = JSON.stringify({ bindingEpoch: 'epoch', botToken: 'synthetic', ilinkBotId: 'bot', userId: 'owner',
    baseUrl: 'https://example.invalid', boundAt: 1 });
  const provider: string[] = [];
  const transport = blockingLiveTransport();
  transport.sendMessage = vi.fn(async ({ clientId }) => ({ clientId }));
  transport.getTypingTicket = vi.fn(async () => { throw new Error('unavailable'); });
  const warn = vi.fn<Logger['warn']>();
  const logger: Logger = { trace: vi.fn(), debug: vi.fn(), info: vi.fn(), warn, error: vi.fn(), fatal: vi.fn() };
  const im = new WechatIM({ ...deps({
    host: { ...host({ secretRead: name => name === 'wechat_data_key_v1' ? key.toString('base64')
      : name === 'wechat_credentials_epoch' ? credentials : null }), createLogger: () => logger },
    getDbClient: () => db, createTransport: () => transport, now: () => Date.now(),
    isAccountGenerationCurrent: () => scope.account,
  }),
    ...(options.guarded ? { instanceScope: {
      owner: 'account', platform: 'wechat', bot: 'personal', profileHoldGeneration: 0, signal: new AbortController().signal,
      assertCurrent() { if (!scope.current) throw new Error('OWNERSHIP_CHANGED'); },
      assertDelivery() { if (!scope.current) throw new Error('OWNERSHIP_CHANGED'); },
      forBot() { throw new Error('unused'); },
    } as WechatIMDeps['instanceScope'] } : {}),
  });
  im.attachTurnRuntime({ publishExpiry: vi.fn(), runner: {
    companionBotIdFor: () => 'buddy', stopActiveTurn: vi.fn(), disposeAllSessions: vi.fn(async () => undefined),
    dispatchAgentTurn: async (input: { userMessageId: string; beforeProviderStart(): Promise<void> }) => {
      await input.beforeProviderStart();
      provider.push(input.userMessageId);
      return { kind: 'accepted', terminal: Promise.resolve({ kind: 'done' }) };
    },
  } } as never);
  const seed = (id: string, session = 'main', contextKey: Buffer = key) => {
    const now = Date.now() + sequence++;
    const context = encryptWechatContextToken('context', contextKey, 'epoch', id);
    sql.prepare(`INSERT INTO wechat_inbox(id,binding_epoch,platform_message_id,platform_seq,peer_id,received_at,platform_created_at,expires_at,
      status,session_id,conversation_epoch,payload_json,context_nonce,context_ciphertext,context_tag)
      VALUES(?,'epoch',?,1,?,?,?,?,'pending',?,0,?,?,?,?)`).run(id, id, session, now, now, now + 30 * MINUTE, session,
      JSON.stringify({ text: id, attachments: [], unsupportedMedia: [] }), context.nonce, context.ciphertext, context.tag);
  };
  options.beforeInit?.(seed);
  await im.init();
  await vi.advanceTimersByTimeAsync(1_500);
  return {
    sql, im, faults, leases, calls, starts, provider, scope, warn,
    holdLeases(until: Promise<void>) { hold = until; },
    holdCounts(until: Promise<void>) { countHold = until; },
    failGuarded(times: number) { guardedFailures = times; },
    seed,
    status: (id: string) => sql.prepare('SELECT status FROM wechat_inbox WHERE id = ?').pluck().get(id),
    async close() {
      faults.length = 0;
      openGate();
      await im.dispose();
      sql.close();
      expect(injected).toBeLessThan(MAX_INJECTED_FAILURES);
    },
  };
}

it.each(['before', 'after'] as const)('resumes intake after a lease fails %s the write and starts each message once', async when => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatLeaseNextTask', when, times: 1 });
    f.seed('first'); f.seed('second'); f.seed('elsewhere', 'other');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.provider).toEqual(when === 'before' ? ['first', 'second', 'elsewhere'] : ['elsewhere']);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual(when === 'before' ? ['first', 'second', 'elsewhere'] : ['elsewhere', 'first', 'second']);
    expect(f.im.getState()).toMatchObject({ phase: 'connected', queuedTasks: 0 });
  } finally { await f.close(); }
});

it('backs off during a long outage, keeps private details out of the log, and recovers', async () => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatLeaseNextTask', when: 'before', times: Infinity });
    f.seed('waiting');
    f.leases.length = 0;
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    const gaps = f.leases.slice(1).map((at, index) => at - f.leases[index]!);
    expect(gaps.slice(0, 5)).toEqual([1_000, 2_000, 5_000, 10_000, 30_000]);
    expect(gaps.slice(5).every(gap => gap === 30_000)).toBe(true);
    expect(f.leases.length).toBeLessThan(26);
    const logged = f.warn.mock.calls.filter(([message]) => message === 'WeChat task storage unavailable');
    expect(logged).toHaveLength(5);
    expect(logged[0]![1]).toEqual({ stage: 'lease', code: 'DB_TRANSPORT_NOT_SENT' });
    expect(JSON.stringify(f.warn.mock.calls).toLowerCase()).not.toMatch(/private.detail|waiting/);
    f.faults.length = 0;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.provider).toEqual(['waiting']);
    f.faults.push({ operation: 'wechatLeaseNextTask', when: 'before', times: 1 });
    f.seed('later');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.provider).toEqual(['waiting', 'later']);
  } finally { await f.close(); }
});

it.each([1, Infinity])('keeps taking messages when %s recounts fail after a task', async times => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'count', when: 'before', times });
    f.seed('first'); f.seed('second');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.provider).toEqual(['first', 'second']);
    f.faults.length = 0;
    f.seed('third');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.provider).toEqual(['first', 'second', 'third']);
    expect(f.im.getState()).toMatchObject({ phase: 'connected', queuedTasks: 0 });
  } finally { await f.close(); }
});

it.each([
  { name: 'a transport code', error: Object.assign(new Error(PRIVATE_DETAIL), { code: 'DB_TRANSPORT_NOT_SENT' }), code: 'DB_TRANSPORT_NOT_SENT' },
  { name: 'an uncertain transport code', error: Object.assign(new Error(PRIVATE_DETAIL), { code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' }), code: 'DB_TRANSPORT_OUTCOME_UNKNOWN' },
  { name: 'a cancelled request', error: Object.assign(new Error(PRIVATE_DETAIL), { code: 'DB_RPC_CANCELLED' }), code: 'DB_RPC_CANCELLED' },
  { name: 'a database code', error: Object.assign(new Error(PRIVATE_DETAIL), { code: 'SQLITE_BUSY' }), code: 'SQLITE_BUSY' },
  { name: 'an unknown code', error: Object.assign(new Error('synthetic failure'), { code: 'PRIVATE_DETAIL' }), code: 'UNKNOWN' },
  { name: 'an unknown database code', error: Object.assign(new Error('synthetic failure'), { code: 'SQLITE_PRIVATE_DETAIL' }), code: 'UNKNOWN' },
  { name: 'a malformed code', error: Object.assign(new Error('synthetic failure'), { code: 'SQLITE_BUSY: private-detail' }), code: 'UNKNOWN' },
  { name: 'a numeric code', error: Object.assign(new Error(PRIVATE_DETAIL), { code: 5 }), code: 'UNKNOWN' },
  { name: 'no code', error: new Error(PRIVATE_DETAIL), code: 'UNKNOWN' },
  { name: 'a known code only in its message', error: new Error('SQLITE_BUSY'), code: 'UNKNOWN' },
  { name: 'a thrown string', error: PRIVATE_DETAIL, code: 'UNKNOWN' },
])('logs only a controlled code when recounts fail with $name', async ({ error, code }) => {
  const f = await setup();
  try {
    f.warn.mockClear();
    f.faults.push({ operation: 'count', when: 'before', times: Infinity, error });
    f.seed('first');
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.provider).toEqual(['first']);
    expect(f.warn.mock.calls.filter(([message]) => message === 'WeChat queued task recount failed'))
      .toEqual(Array.from({ length: 4 }, () => ['WeChat queued task recount failed', { code }]));
    expect(JSON.stringify(f.warn.mock.calls)).not.toMatch(/private.detail/i);
    f.faults.length = 0;
    f.seed('second');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.provider).toEqual(['first', 'second']);
    expect(f.im.getState()).toMatchObject({ phase: 'connected', queuedTasks: 0 });
  } finally { await f.close(); }
});

it.each([
  { name: 'a known code', error: Object.assign(new Error('synthetic failure'), { code: 'SQLITE_BUSY' }), code: 'SQLITE_BUSY' },
  { name: 'an unknown code', error: Object.assign(new Error('synthetic failure'), { code: 'PRIVATE_DETAIL' }), code: 'UNKNOWN' },
  { name: 'an unknown database code', error: Object.assign(new Error('synthetic failure'), { code: 'SQLITE_PRIVATE_DETAIL' }), code: 'UNKNOWN' },
  { name: 'a known code only in its message', error: new Error('SQLITE_BUSY'), code: 'UNKNOWN' },
])('logs only a controlled code when leasing or settling fails with $name', async ({ error, code }) => {
  const f = await setup();
  const logged = () => f.warn.mock.calls.filter(([message]) =>
    message === 'WeChat task storage unavailable' || message === 'WeChat task settlement abandoned');
  try {
    f.warn.mockClear();
    f.faults.push({ operation: 'wechatLeaseNextTask', when: 'before', times: 5, error });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(logged()).toEqual(Array.from({ length: 5 }, () => ['WeChat task storage unavailable', { stage: 'lease', code }]));
    f.warn.mockClear();
    f.faults.push({ operation: 'wechatCommitInterrupted', when: 'before', times: Infinity, error });
    f.seed('first');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual(['first']);
    expect(logged()).toEqual([
      ...Array.from({ length: 5 }, () => ['WeChat task storage unavailable', { stage: 'settle', code }]),
      ['WeChat task settlement abandoned', { task: expect.stringMatching(/^[0-9a-f]{8}$/), code }],
    ]);
  } finally { await f.close(); }
});

it('bounds recount warnings while messages keep arriving and reports again after a success or a reconnect', async () => {
  const f = await setup();
  const recountWarnings = () => f.warn.mock.calls.filter(([message]) => message === 'WeChat queued task recount failed').length;
  const receive = async (prefix: string) => {
    for (let index = 0; index < 12; index += 1) {
      f.seed(`${prefix}-${index}`);
      await vi.advanceTimersByTimeAsync(1_000);
    }
  };
  try {
    f.warn.mockClear();
    f.faults.push({ operation: 'count', when: 'before', times: Infinity });
    await receive('outage');
    expect(f.provider).toHaveLength(12);
    expect(recountWarnings()).toBe(5);

    f.faults.length = 0;
    f.seed('recovered');
    await vi.advanceTimersByTimeAsync(2_000);
    f.warn.mockClear();
    f.faults.push({ operation: 'count', when: 'before', times: Infinity });
    await receive('second outage');
    expect(recountWarnings()).toBe(5);

    await f.im.setCompatibilityDisabled(true);
    f.faults.length = 0;
    f.warn.mockClear();
    f.faults.push({ operation: 'count', when: 'before', times: Infinity, skip: 1 });
    await f.im.setCompatibilityDisabled(false);
    await f.im.init();
    await receive('reconnected');
    expect(f.im.getState().phase).toBe('connected');
    expect(f.provider).toHaveLength(37);
    expect(recountWarnings()).toBe(5);
  } finally { await f.close(); }
});

it('does not report a recount that fails after the account changed', async () => {
  const f = await setup();
  try {
    let settle!: () => void;
    f.holdCounts(new Promise<void>(resolve => { settle = resolve; }));
    f.faults.push({ operation: 'count', when: 'before', times: Infinity });
    f.seed('first');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.provider).toEqual(['first']);
    f.warn.mockClear();
    f.scope.account = false;
    settle();
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.warn).not.toHaveBeenCalled();
  } finally { await f.close(); }
});

it.each(['disposed', 'disabled', 'account changed'] as const)('stops retrying once the connection is %s', async ended => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatLeaseNextTask', when: 'before', times: Infinity });
    f.seed('waiting');
    await vi.advanceTimersByTimeAsync(20_000);
    expect(f.leases.length).toBeGreaterThan(0);
    if (ended === 'disposed') await f.im.dispose();
    if (ended === 'disabled') await f.im.setCompatibilityDisabled(true);
    if (ended === 'account changed') f.scope.account = false;
    f.faults.length = 0;
    f.leases.length = 0;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(f.leases).toEqual([]);
    expect(f.provider).toEqual([]);
    expect(f.status('waiting')).toBe('pending');
  } finally { await f.close(); }
});

it.each(['disposed', 'account changed'] as const)('does not retry a lease that fails after the connection is %s', async ended => {
  const f = await setup();
  try {
    let settle!: () => void;
    f.holdLeases(new Promise<void>(resolve => { settle = resolve; }));
    await vi.advanceTimersByTimeAsync(200);
    f.faults.push({ operation: 'wechatLeaseNextTask', when: 'before', times: 1 });
    f.seed('waiting');
    f.leases.length = 0;
    f.warn.mockClear();
    const disposing = ended === 'disposed' ? f.im.dispose() : undefined;
    if (ended === 'account changed') f.scope.account = false;
    settle();
    await disposing;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(f.leases).toEqual([]);
    expect(f.provider).toEqual([]);
    expect(f.warn.mock.calls.filter(([message]) => message === 'WeChat task storage unavailable')).toEqual([]);
  } finally { await f.close(); }
});

it('runs a single intake loop and starts each message once when the connection restarts during a retry', async () => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatLeaseNextTask', when: 'after', times: 1 });
    f.seed('first'); f.seed('second');
    await vi.advanceTimersByTimeAsync(500);
    expect(f.status('first')).toBe('dispatching');
    await Promise.all([f.im.setCompatibilityDisabled(true), f.im.setCompatibilityDisabled(false), f.im.init()]);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual(['first', 'second']);
    f.leases.length = 0;
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.leases.length).toBeGreaterThan(40);
    expect(f.leases.length).toBeLessThan(52);
  } finally { await f.close(); }
});

it.each(['recovers', 'ownership changed'] as const)('guards retries with the instance ownership: %s', async outcome => {
  const f = await setup({ guarded: true });
  try {
    f.seed('waiting');
    f.failGuarded(1);
    await vi.advanceTimersByTimeAsync(500);
    expect(f.provider).toEqual([]);
    if (outcome === 'ownership changed') f.scope.current = false;
    f.leases.length = 0;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual(outcome === 'recovers' ? ['waiting'] : []);
    if (outcome === 'ownership changed') expect(f.leases).toEqual([]);
  } finally {
    f.scope.current = true;
    await f.close();
  }
});

it('keeps serving other conversations when one stored context cannot be read', async () => {
  const f = await setup({ beforeInit: seed => seed('unreadable', 'main', Buffer.alloc(32, 9)) });
  try {
    f.seed('elsewhere', 'other');
    await vi.advanceTimersByTimeAsync(5_000);
    expect(f.provider).toEqual(['elsewhere']);
    await vi.advanceTimersByTimeAsync(32 * MINUTE);
    expect(f.status('unreadable')).toBe('expired');
    f.seed('after expiry');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(f.provider).toEqual(['elsewhere', 'after expiry']);
  } finally { await f.close(); }
}, 30_000);

it.each([
  { failing: 'interrupt', when: 'before', times: 3 },
  { failing: 'interrupt', when: 'after', times: 2 },
  { failing: 'release', when: 'before', times: 2 },
  { failing: 'release', when: 'after', times: 1 },
] as const)('settles a failed task without starting it again: %j', async ({ failing, when, times }) => {
  const f = await setup();
  try {
    if (failing === 'release') f.faults.push({ operation: 'wechatMarkAccepted', when: 'before', times: 1 });
    f.faults.push({ operation: failing === 'release' ? 'wechatReleaseDispatch' : 'wechatCommitInterrupted', when, times });
    f.seed('first'); f.seed('second'); f.seed('elsewhere', 'other');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual(['first', 'second', 'elsewhere']);
    expect(['first', 'second', 'elsewhere'].map(f.status)).toEqual(['interrupted', 'interrupted', 'interrupted']);
  } finally { await f.close(); }
});

it('stops retrying a settlement after a bounded wait and keeps serving other conversations', async () => {
  const f = await setup();
  try {
    f.seed('first');
    f.faults.push({ operation: 'wechatCommitInterrupted', when: 'before', times: 7 });
    f.seed('second'); f.seed('elsewhere', 'other');
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual(['first', 'elsewhere']);
    expect(f.status('first')).toBe('accepted_running');
    expect(f.status('second')).toBe('pending');
  } finally { await f.close(); }
});

it('backs off when a task keeps failing before the provider starts, then starts it once', async () => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatMarkAccepted', when: 'before', times: Infinity });
    f.seed('first');
    f.calls.length = 0;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    const attempts = f.calls.filter(name => name === 'wechatMarkAccepted').length;
    expect(attempts).toBeGreaterThan(5);
    expect(attempts).toBeLessThan(16);
    expect(f.provider).toEqual([]);
    f.faults.length = 0;
    await vi.advanceTimersByTimeAsync(31_000);
    expect(f.provider).toEqual(['first']);
  } finally { await f.close(); }
});

it('does not carry the longest wait of an expired task over to a later message', async () => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatMarkAccepted', when: 'before', times: Infinity });
    f.seed('stuck');
    await vi.advanceTimersByTimeAsync(31 * MINUTE);
    f.faults.length = 0;
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.provider).toEqual([]);
    f.faults.push({ operation: 'wechatMarkAccepted', when: 'before', times: 1 });
    f.seed('later'); f.seed('elsewhere', 'other');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.provider).toEqual(['later', 'elsewhere']);
  } finally { await f.close(); }
});

it('ends the wait for a failing task once that task expires', async () => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatMarkAccepted', when: 'before', times: Infinity });
    f.seed('stuck');
    await vi.advanceTimersByTimeAsync(30 * MINUTE - 1_000);
    expect(Date.now() - f.starts.at(-1)!).toBeLessThan(15_000);
    f.faults.length = 0;
    f.seed('elsewhere', 'other');
    await vi.advanceTimersByTimeAsync(900);
    expect(f.provider).toEqual([]);
    await vi.advanceTimersByTimeAsync(400);
    expect(f.provider).toEqual(['elsewhere']);
  } finally { await f.close(); }
});

it('starts the wait over for the next failing task and still grows it', async () => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatMarkAccepted', when: 'before', times: Infinity });
    f.seed('stuck');
    const expiresAt = Date.now() + 30 * MINUTE;
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    f.seed('next', 'other');
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    const waits = (starts: number[]) => starts.slice(1).map((at, index) => at - starts[index]!);
    expect(waits(f.starts.filter(at => at < expiresAt)).slice(0, 7)).toEqual([1_000, 2_000, 5_000, 10_000, 30_000, 30_000, 30_000]);
    expect(waits(f.starts.filter(at => at >= expiresAt)).slice(0, 6)).toEqual([1_000, 2_000, 5_000, 10_000, 30_000, 30_000]);
    expect(f.provider).toEqual([]);
  } finally { await f.close(); }
});

it.each(['disabled', 'account changed'] as const)('stops settling a started task once the connection is %s', async ended => {
  const f = await setup();
  try {
    f.faults.push({ operation: 'wechatCommitInterrupted', when: 'before', times: Infinity });
    f.seed('first');
    await vi.advanceTimersByTimeAsync(1_500);
    expect(f.provider).toEqual(['first']);
    expect(f.status('first')).toBe('accepted_running');
    if (ended === 'disabled') await f.im.setCompatibilityDisabled(true);
    if (ended === 'account changed') f.scope.account = false;
    f.calls.length = 0;
    await vi.advanceTimersByTimeAsync(5 * MINUTE);
    expect(f.calls).not.toContain('wechatCommitInterrupted');
    expect(f.calls).not.toContain('wechatLeaseNextTask');
    expect(f.provider).toEqual(['first']);
  } finally { await f.close(); }
});
