import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import * as chat from '../../embedders/chat-history-embedder';
import * as host from '../index';
import { clearProviders } from '../providers';

const hoisted = vi.hoisted(() => ({
  submitted: [] as string[],
  gate: null as Promise<void> | null,
}));

vi.mock('@cindy/embedding-client', () => ({
  EmbeddingError: class extends Error {},
  EmbeddingClient: class {
    async embed({ texts }: { texts: string[] }) {
      hoisted.submitted.push(...texts);
      await hoisted.gate;
      return { embeddings: texts.map(() => [0, 1]), tokensUsed: 0, cacheHits: 0 };
    }
  },
}));
vi.mock('../embeddingUsageRecorder', () => ({ createEmbeddingUsageRecorder: vi.fn() }));
vi.mock('../../maker-host/model-route-availability.js', () => ({
  isProviderModelRouteDisabled: () => false,
  isProviderRouteSuspended: () => false,
}));

interface Job {
  rowid: number;
  source: string;
  source_id: string;
  chunk_index: number;
  model_id: string;
  vec_table: string;
  attempts: number;
}

function job(rowid: number, source: string): Job {
  return {
    rowid,
    source,
    source_id: `m${rowid}`,
    chunk_index: 0,
    model_id: 'voyage/voyage-4',
    vec_table: 'chat_messages_vec_v1',
    attempts: 0,
  };
}

function fakeDb(owner: string) {
  const state = {
    jobs: [job(1, 'chat')] as Job[],
    emptyMessageIds: new Set<string>(),
    bodyReads: 0,
    committed: [] as number[],
    markedDone: [] as number[],
    failures: 0,
    readGate: null as Promise<void> | null,
    markDoneGate: null as Promise<void> | null,
  };
  const remove = (rowids: number[]) => {
    state.jobs = state.jobs.filter((entry) => !rowids.includes(entry.rowid));
  };
  const db = {
    query: async (sql: string, params: unknown[] = []) => {
      if (sql.includes('FROM messages')) {
        state.bodyReads += 1;
        await state.readGate;
        return (params as string[]).map((id) => ({
          id,
          role: 'user',
          content: state.emptyMessageIds.has(id) ? '' : `synthetic ${owner}`,
          rewind_at: null,
        }));
      }
      if (sql.includes('FROM embedding_jobs')) {
        return state.jobs.filter((entry) => !params.includes(entry.source));
      }
      return [];
    },
    queryOne: async () => ({ value: '1' }),
    exec: async () => {},
    tx: async (name: string, args: { rowids?: number[]; items?: Array<{ rowid: number }> }) => {
      if (name === 'embedding.commit') {
        const rowids = args.items!.map((item) => item.rowid);
        state.committed.push(...rowids);
        remove(rowids);
      }
      if (name === 'embedding.markDone') {
        await state.markDoneGate;
        state.markedDone.push(...args.rowids!);
        remove(args.rowids!);
      }
      if (name === 'embedding.recordFailures') state.failures += 1;
      return { failCount: 0, inserted: 0, skipped: 0 };
    },
  };
  return { db, state };
}

const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never;

function boot() {
  const world = { current: fakeDb('A'), chatOn: true };
  const start = () => {
    if (!world.chatOn && !host.isPluginVectorConsumerActive()) return;
    const service = host.isEmbeddingHostStarted()
      ? host.getEmbeddingService()
      : host.startEmbeddingHost({
          getDbClient: () => world.current.db as never,
          isVecAvailable: () => true,
          getApiKey: () => 'sk-test',
          gatewayBaseUrl: () => 'https://gateway.invalid',
          log,
        });
    if (world.chatOn) {
      chat.setupChatHistoryEmbedder({ service, getDbClient: () => world.current.db as never, log });
      chat.setChatEmbeddingEnabled(true);
    }
  };
  host.registerEmbeddingHostLazyStart(start);
  const turnOff = async () => {
    world.chatOn = false;
    chat.setChatEmbeddingEnabled(false);
    if (await host.stopEmbeddingHostIfNoPluginVectorConsumer()) chat.resetCacheForNewDb();
  };
  const turnOn = () => {
    world.chatOn = true;
    start();
  };
  return { world, turnOff, turnOn };
}

const tick = () => vi.advanceTimersByTimeAsync(5_000);
const settle = () => vi.advanceTimersByTimeAsync(0);

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

async function runningWithBacklog(options: { plugin: boolean }) {
  const env = boot();
  const backlog = env.world.current.state.jobs;
  env.world.current.state.jobs = [];
  env.turnOn();
  if (options.plugin) host.ensureEmbeddingServiceForPluginVector();
  await settle();
  env.world.current.state.jobs = backlog;
  return env;
}

describe('聊天索引关闭后不再派发积压任务', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    hoisted.submitted = [];
    hoisted.gate = null;
  });

  afterEach(async () => {
    await host.stopEmbeddingHost();
    chat.resetCacheForNewDb();
    clearProviders();
    vi.useRealTimers();
  });

  it('插件仍在用时,关闭后不读正文、不派发、保留 pending,重新启用后提交', async () => {
    const env = await runningWithBacklog({ plugin: true });
    const { state } = env.world.current;

    await env.turnOff();
    await tick();
    await tick();

    expect(state.bodyReads).toBe(0);
    expect(hoisted.submitted).toEqual([]);
    expect(state.markedDone).toEqual([]);
    expect(state.jobs).toHaveLength(1);

    env.turnOn();
    await tick();

    expect(hoisted.submitted).toEqual(['synthetic A']);
    expect(state.committed).toEqual([1]);
  });

  it('读正文期间关闭:不派发、不标完成、不记失败', async () => {
    const env = await runningWithBacklog({ plugin: true });
    const { state } = env.world.current;
    state.jobs = [job(1, 'chat'), job(2, 'chat')];
    state.emptyMessageIds.add('m2');
    const gate = deferred();
    state.readGate = gate.promise;

    await tick();
    expect(state.bodyReads).toBe(1);
    await env.turnOff();
    gate.release();
    await settle();

    expect(hoisted.submitted).toEqual([]);
    expect(state.markedDone).toEqual([]);
    expect(state.failures).toBe(0);
    expect(state.jobs).toHaveLength(2);
  });

  it('清理空正文任务期间关闭:随后的正文不派发', async () => {
    const env = await runningWithBacklog({ plugin: true });
    const { state } = env.world.current;
    state.jobs = [job(1, 'chat'), job(2, 'chat')];
    state.emptyMessageIds.add('m2');
    const gate = deferred();
    state.markDoneGate = gate.promise;

    await tick();
    await env.turnOff();
    gate.release();
    await settle();

    expect(state.markedDone).toEqual([2]);
    expect(hoisted.submitted).toEqual([]);
    expect(state.jobs.map((entry) => entry.rowid)).toEqual([1]);
  });

  it('切到关闭索引的账号后,插件拉起 host 也不处理该账号积压', async () => {
    const env = await runningWithBacklog({ plugin: false });
    await host.stopEmbeddingHost();
    chat.resetCacheForNewDb();
    env.world.current = fakeDb('B');
    env.world.chatOn = false;

    host.ensureEmbeddingServiceForPluginVector();
    await tick();

    expect(env.world.current.state.bodyReads).toBe(0);
    expect(hoisted.submitted).toEqual([]);
    expect(env.world.current.state.jobs).toHaveLength(1);

    env.turnOn();
    await tick();

    expect(hoisted.submitted).toEqual(['synthetic B']);
  });

  it('聊天暂停不影响其他来源的队列任务', async () => {
    const env = await runningWithBacklog({ plugin: true });
    const { state } = env.world.current;
    host.getEmbeddingService().registerProvider({
      source: 'other',
      getTextsForJobs: async (jobs) => jobs.map((entry) => ({ rowid: entry.rowid, text: 'other text' })),
    });
    state.jobs = [job(1, 'chat'), job(2, 'other')];

    await env.turnOff();
    await tick();

    expect(hoisted.submitted).toEqual(['other text']);
    expect(state.committed).toEqual([2]);
    expect(state.jobs.map((entry) => entry.rowid)).toEqual([1]);
  });

  it('重新启用本身不立即重启积压任务,下一轮才提交一次', async () => {
    const env = await runningWithBacklog({ plugin: true });

    await env.turnOff();
    env.turnOn();
    await settle();
    expect(hoisted.submitted).toEqual([]);

    await tick();
    await tick();
    expect(hoisted.submitted).toEqual(['synthetic A']);
  });

  it('读正文期间关闭又立即启用:原一轮继续,只提交一次', async () => {
    const env = await runningWithBacklog({ plugin: true });
    const { state } = env.world.current;
    const gate = deferred();
    state.readGate = gate.promise;

    await tick();
    await env.turnOff();
    env.turnOn();
    gate.release();
    await settle();
    await tick();

    expect(state.bodyReads).toBe(1);
    expect(hoisted.submitted).toEqual(['synthetic A']);
  });

  it('无插件时重建 host 后立即启用:首轮排除残留的暂停来源,下一轮提交', async () => {
    const env = await runningWithBacklog({ plugin: false });

    await env.turnOff();
    env.turnOn();
    await settle();
    expect(hoisted.submitted).toEqual([]);

    await tick();
    expect(hoisted.submitted).toEqual(['synthetic A']);
  });

  it('关闭时已在途的请求照常落库', async () => {
    const env = await runningWithBacklog({ plugin: true });
    const { state } = env.world.current;
    const gate = deferred();
    hoisted.gate = gate.promise;

    await tick();
    expect(hoisted.submitted).toEqual(['synthetic A']);
    await env.turnOff();
    gate.release();
    await settle();

    expect(state.committed).toEqual([1]);
  });
});
