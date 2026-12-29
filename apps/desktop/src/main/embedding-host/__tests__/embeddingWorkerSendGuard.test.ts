import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { EmbeddingClient } from '@cindy/embedding-client';

import { EmbeddingWorker } from '../EmbeddingWorker';
import {
  clearProviders,
  isProviderSuspended,
  registerProvider,
  setProviderSuspended,
} from '../providers';

const MODEL = 'voyage/voyage-4';

interface Job {
  rowid: number;
  source: string;
  source_id: string;
  chunk_index: number;
  model_id: string;
  vec_table: string;
  attempts: number;
}

function job(rowid: number, source = 'chat', model = MODEL): Job {
  return {
    rowid,
    source,
    source_id: `m${rowid}`,
    chunk_index: 0,
    model_id: model,
    vec_table: 'chat_messages_vec_v1',
    attempts: 0,
  };
}

function deferred() {
  let release!: () => void;
  const promise = new Promise<void>((resolve) => {
    release = resolve;
  });
  return { promise, release };
}

const network = {
  sent: [] as Array<{ account: string; input: string[] }>,
  statuses: [] as number[],
  gates: [] as Array<Promise<void>>,
};
const workers: EmbeddingWorker[] = [];
let chatPaused = false;

function startAccount(account: string) {
  const state = {
    jobs: [] as Job[],
    committed: [] as number[],
    failures: [] as Array<{ terminal: boolean; rowids: number[] }>,
    commitGate: null as Promise<void> | null,
  };
  const db = {
    query: async (_sql: string, params: unknown[]) =>
      state.jobs.filter((entry) => !params.includes(entry.source)),
    tx: async (
      name: string,
      args: { items?: Array<{ rowid: number }>; jobs?: Array<{ rowid: number }>; terminal?: boolean },
    ) => {
      if (name === 'embedding.commit') {
        const rowids = args.items!.map((item) => item.rowid);
        state.committed.push(...rowids);
        state.jobs = state.jobs.filter((entry) => !rowids.includes(entry.rowid));
        await state.commitGate;
      }
      if (name === 'embedding.recordFailures') {
        const rowids = args.jobs!.map((entry) => entry.rowid);
        state.failures.push({ terminal: args.terminal === true, rowids });
        state.jobs = state.jobs.filter((entry) => !rowids.includes(entry.rowid));
      }
      return { failCount: 0 };
    },
  };
  const client = new EmbeddingClient({
    baseUrl: `https://${account}.invalid`,
    getApiKey: () => 'test-key',
    fetchImpl: (async (_url: string | URL | Request, init?: RequestInit) => {
      const { input } = JSON.parse(String(init?.body)) as { input: string[] };
      network.sent.push({ account, input });
      const status = network.statuses.shift() ?? 200;
      await network.gates.shift();
      return new Response(
        JSON.stringify(
          status === 200
            ? { model: MODEL, data: input.map((_text, index) => ({ index, embedding: [0, 1] })) }
            : { error: { message: 'synthetic failure' } },
        ),
        { status },
      );
    }) as typeof fetch,
  });
  const worker = new EmbeddingWorker({
    getDbClient: () => db as never,
    getClient: () => client,
    isVecAvailable: () => true,
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
  });
  workers.push(worker);
  worker.start();
  return { state, client, worker };
}

const settle = () => vi.advanceTimersByTimeAsync(0);
const tick = () => vi.advanceTimersByTimeAsync(5_000);

async function dispatch(jobs: Job[]) {
  const env = startAccount('a');
  await settle();
  env.state.jobs = jobs;
  await tick();
  return env;
}

describe('EmbeddingWorker · 发送前核对运行与暂停状态', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    network.sent = [];
    network.statuses = [];
    network.gates = [];
    chatPaused = false;
    registerProvider({
      source: 'chat',
      isPaused: () => chatPaused,
      getTextsForJobs: async (jobs) =>
        jobs.map((entry) => ({ rowid: entry.rowid, text: `chat ${entry.sourceId}` })),
    });
    registerProvider({
      source: 'other',
      getTextsForJobs: async (jobs) =>
        jobs.map((entry) => ({ rowid: entry.rowid, text: `other ${entry.sourceId}` })),
    });
  });

  afterEach(async () => {
    for (const worker of workers.splice(0)) await worker.stop();
    clearProviders();
    vi.useRealTimers();
  });

  it('退避期间暂停:不重试、不记失败、保留 pending,其他来源继续,重新启用后提交', async () => {
    network.statuses = [500];
    const { state } = await dispatch([job(1), job(2, 'other')]);
    expect(network.sent).toHaveLength(1);

    chatPaused = true;
    await vi.advanceTimersByTimeAsync(30_000);

    expect(network.sent.map((entry) => entry.input)).toEqual([['chat m1'], ['other m2']]);
    expect(state.failures).toEqual([]);
    expect(state.committed).toEqual([2]);
    expect(state.jobs.map((entry) => entry.rowid)).toEqual([1]);

    chatPaused = false;
    await tick();
    expect(state.committed).toEqual([2, 1]);
  });

  it('退避期间来源被 suspended:不重试也不记失败', async () => {
    network.statuses = [500];
    const { state } = await dispatch([job(1)]);

    setProviderSuspended('chat', true);
    await vi.advanceTimersByTimeAsync(30_000);

    expect(network.sent).toHaveLength(1);
    expect(state.failures).toEqual([]);
  });

  it('退避期间停止并切号:旧账号不再重试,新账号照常处理', async () => {
    network.statuses = [500];
    const old = await dispatch([job(1)]);

    await old.worker.stop();
    const next = startAccount('b');
    next.state.jobs = [job(7)];
    await vi.advanceTimersByTimeAsync(30_000);

    expect(network.sent).toEqual([
      { account: 'a', input: ['chat m1'] },
      { account: 'b', input: ['chat m7'] },
    ]);
    expect(old.state.failures).toEqual([]);
    expect(old.state.jobs).toHaveLength(1);
    expect(next.state.committed).toEqual([7]);
  });

  it('在途请求返回 400 前暂停:不发仲裁、不记失败', async () => {
    const gate = deferred();
    network.statuses = [400];
    network.gates = [gate.promise];
    const { state } = await dispatch([job(1)]);

    chatPaused = true;
    gate.release();
    await settle();

    expect(network.sent).toHaveLength(1);
    expect(state.failures).toEqual([]);
    expect(state.jobs).toHaveLength(1);
  });

  it('仲裁请求退避期间暂停:仲裁不重试,原任务不记失败', async () => {
    network.statuses = [400, 500];
    const { state } = await dispatch([job(1)]);
    expect(network.sent).toHaveLength(2);

    chatPaused = true;
    await vi.advanceTimersByTimeAsync(30_000);

    expect(network.sent).toHaveLength(2);
    expect(state.failures).toEqual([]);
    expect(state.jobs).toHaveLength(1);
  });

  it('仲裁在途时暂停:即使确认模型无效也不终态化、不熔断', async () => {
    const gate = deferred();
    network.statuses = [400, 400];
    network.gates = [Promise.resolve(), gate.promise];
    const { state } = await dispatch([job(1)]);
    expect(network.sent).toHaveLength(2);

    chatPaused = true;
    gate.release();
    await settle();

    expect(state.failures).toEqual([]);
    expect(isProviderSuspended('chat')).toBe(false);
    expect(state.jobs).toHaveLength(1);
  });

  it('在途请求鉴权失败前暂停:不消耗失败次数', async () => {
    const gate = deferred();
    network.statuses = [401];
    network.gates = [gate.promise];
    const { state } = await dispatch([job(1)]);

    chatPaused = true;
    gate.release();
    await settle();

    expect(state.failures).toEqual([]);
    expect(state.jobs).toHaveLength(1);
  });

  it('首个模型落库期间停止:不再发送下一个模型', async () => {
    const env = startAccount('a');
    await settle();
    const gate = deferred();
    env.state.commitGate = gate.promise;
    env.state.jobs = [job(1), job(2, 'chat', 'text-embedding-3-small')];
    await tick();
    expect(env.state.committed).toEqual([1]);

    await env.worker.stop();
    gate.release();
    await settle();

    expect(network.sent.map((entry) => entry.input)).toEqual([['chat m1']]);
  });

  it('暂停时已发出的请求成功后照常落库', async () => {
    const gate = deferred();
    network.gates = [gate.promise];
    const { state } = await dispatch([job(1)]);

    chatPaused = true;
    gate.release();
    await settle();

    expect(state.committed).toEqual([1]);
  });

  it('未暂停时保持 1/5/15 秒重试,耗尽后只记一次失败', async () => {
    network.statuses = [500, 500, 500, 500];
    const { state } = await dispatch([job(1)]);
    const counts = [network.sent.length];
    for (const delay of [1_000, 5_000, 15_000]) {
      await vi.advanceTimersByTimeAsync(delay);
      counts.push(network.sent.length);
    }

    expect(counts).toEqual([1, 2, 3, 4]);
    expect(state.failures).toEqual([{ terminal: false, rowids: [1] }]);
  });

  it('未暂停时仲裁确认模型无效仍终态化并熔断', async () => {
    network.statuses = [400, 400];
    const { state } = await dispatch([job(1)]);

    expect(network.sent).toHaveLength(2);
    expect(state.failures).toEqual([{ terminal: true, rowids: [1] }]);
    expect(isProviderSuspended('chat')).toBe(true);
  });

  it('来源暂停不影响插件直接查询及其重试', async () => {
    const { client } = startAccount('a');
    await settle();
    chatPaused = true;
    network.statuses = [500];

    const result = client.embed({ texts: ['plugin query'], model: MODEL, inputType: 'query' });
    await vi.advanceTimersByTimeAsync(1_000);

    await expect(result).resolves.toMatchObject({ embeddings: [[0, 1]] });
    expect(network.sent).toHaveLength(2);
  });
});
