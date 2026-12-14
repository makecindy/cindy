import { describe, expect, it, vi } from 'vitest';

import { XdtHelperToolRegistry } from '../lizi_xdtHelperToolRegistry.js';
import type { XdtHelperToolResult } from '../lizi_xdtHelperToolRegistry.js';
import { registerListWorkersTool } from '../xdt-helper/list_workers.js';
import {
  DEFAULT_BATCH_CONCURRENCY,
  registerCreateWorkersTool,
  runWorkerCreationBatch,
  createWorkerBatchStore,
} from '../xdt-helper/create_workers.js';
import type { CreateWorkerDeps, CreateWorkerSpec } from '../xdt-helper/create_worker.js';

function parse(result: XdtHelperToolResult) {
  const [block] = result.content;
  if (block?.type !== 'text') throw new Error('Expected first MCP content block to be text');
  return JSON.parse(block.text);
}

function worker(index: number): CreateWorkerSpec {
  return {
    role: 'developer',
    agent: 'codex',
    label: `worker_${index}`,
    initial_task: `task ${index}`,
  };
}

function setup(createWorker: CreateWorkerDeps['createWorker'], getWorkerBatchStore?: ReturnType<typeof createWorkerBatchStore>) {
  const registry = new XdtHelperToolRegistry();
  registerCreateWorkersTool(registry, { sessionId: 'lead-1', createWorker, getWorkerBatchStore });
  return registry;
}

function created(index: number, hardLimit: number) {
  return {
    ok: true as const,
    workerId: `worker-id-${index}`,
    workerSessionId: `worker-session-${index}`,
    dispatched: false,
    limit: {
      workerHardLimit: hardLimit,
      occupiedSlots: index,
      remainingSlots: hardLimit - index,
    },
  };
}

function hardLimitFailure(hardLimit: number) {
  return {
    ok: false as const,
    errorCode: 'WORKER_LIMIT_HARD_EXCEEDED' as const,
    message: `hard limit ${hardLimit} reached`,
    limit: {
      workerHardLimit: hardLimit,
      occupiedSlots: hardLimit,
      remainingSlots: 0,
    },
  };
}

describe('create_workers tool', () => {
  it('only acknowledges the members returned by a slow creation receipt', async () => {
    vi.useFakeTimers();
    try {
      const second = Promise.withResolvers<ReturnType<typeof created>>();
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
        .mockResolvedValueOnce(created(1, 16)).mockReturnValueOnce(second.promise);
      const confirmMembers = vi.fn();
      const registry = new XdtHelperToolRegistry();
      registerCreateWorkersTool(registry, {
        sessionId: 'lead-1', createWorker, getWorkerBatchStore: createWorkerBatchStore(() => createWorker),
        captureRosterReceipt: async () => ({ confirmMembers, confirmRoster: vi.fn(), confirmRemoval: vi.fn() }),
      });
      const call = registry.call('create_workers', { workers: [{ ...worker(1), label: 'Worker_1' }, worker(2)] });
      await vi.advanceTimersByTimeAsync(15_000);
      expect(parse(await call)).toMatchObject({
        status: 'in_progress', results: [{ status: 'created', label: 'Worker_1' }, { status: 'creating' }],
      });
      expect(confirmMembers).toHaveBeenCalledExactlyOnceWith([{ workerId: 'worker-id-1', label: 'worker_1', role: 'developer' }]);
      second.resolve(created(2, 16));
      await vi.advanceTimersByTimeAsync(0);
      expect(confirmMembers).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['HOST_NOT_READY', 'INTERNAL'] as const)('only confirms the created Worker in a %s error receipt', async errorCode => {
    const confirmMembers = vi.fn();
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
      .mockResolvedValueOnce(created(1, 16))
      .mockResolvedValueOnce({ ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'unconfirmed' });
    if (errorCode === 'HOST_NOT_READY') {
      createWorker.mockResolvedValueOnce({ ok: false, errorCode, message: 'host not ready' });
    } else {
      createWorker.mockRejectedValueOnce(new Error('host disconnected'));
    }
    const registry = new XdtHelperToolRegistry();
    registerCreateWorkersTool(registry, {
      sessionId: 'lead-1', createWorker,
      captureRosterReceipt: async () => ({ confirmMembers, confirmRoster: vi.fn(), confirmRemoval: vi.fn() }),
    });
    const response = await registry.call('create_workers', { workers: [worker(1), worker(2), worker(3), worker(4)] });
    expect(response.isError).toBe(true);
    expect(parse(response)).toMatchObject({
      ok: false, errorCode,
      data: { results: [
        { status: 'created', worker_id: 'worker-id-1' }, { status: 'unknown' },
        { status: errorCode === 'HOST_NOT_READY' ? 'failed' : 'unknown' }, { status: 'skipped' },
      ] },
    });
    expect(confirmMembers).toHaveBeenCalledExactlyOnceWith([{ workerId: 'worker-id-1', label: 'worker_1', role: 'developer' }]);
  });

  it('recovers a slow batch through list_workers after the caller times out', async () => {
    vi.useFakeTimers();
    try {
      const specs = Array.from({ length: 12 }, (_, i) => worker(i + 1));
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        await new Promise(resolve => setTimeout(resolve, 20_000));
        return { ...created(Number(label.slice(7)), 16), dispatched: true };
      });
      const getWorkerBatchStore = createWorkerBatchStore(() => createWorker);
      const registry = setup(createWorker, getWorkerBatchStore);
      registerListWorkersTool(registry, { getWorkerBatchStore, sessionId: 'lead-1', listWorkers: async () => ({ ok: true, workers: [] }) });
      const call = registry.call('create_workers', { workers: specs });
      const caller = Promise.race([call, new Promise(resolve => setTimeout(() => resolve('timeout'), 100))]);
      await vi.advanceTimersByTimeAsync(100);
      expect(await caller).toBe('timeout');
      await vi.advanceTimersByTimeAsync(14_900);
      const receipt = parse(await call);
      expect(receipt).toMatchObject({ status: 'in_progress', batch_id: expect.any(String),
        results: [...Array(DEFAULT_BATCH_CONCURRENCY).fill({ status: 'creating' }), ...Array(12 - DEFAULT_BATCH_CONCURRENCY).fill({ status: 'pending' })] });
      await vi.advanceTimersByTimeAsync(20_000);
      const list = async () => parse(await registry.call('list_workers', {})).creation_batches;
      expect((await list())?.[0]?.results.map((item: {status: string}) => item.status))
        .toEqual([...Array(4).fill('created'), ...Array(4).fill('creating'), ...Array(4).fill('pending')]);
      await vi.advanceTimersByTimeAsync(30_000);
      expect((await list())[0]).toMatchObject({ batch_id: receipt.batch_id, status: 'completed', success_count: 12,
        results: specs.map(({ label }) => ({ label, status: 'created', initial_task_state: 'delivered' })) });
      expect(createWorker.mock.calls.map(([params]) => params.label)).toEqual(specs.map(spec => spec.label));
      await vi.advanceTimersByTimeAsync(60 * 60_000);
      expect(await list()).toBeUndefined();
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['all failed', 'partial success', 'interrupted'])('returns the slow %s batch to its waiting Lead', async outcome => {
    vi.useFakeTimers();
    try {
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        await new Promise(resolve => setTimeout(resolve, label === 'worker_1' ? 21_000 : 42_000));
        if (label === 'worker_2' && outcome === 'interrupted') throw new Error('host disconnected');
        if (label === 'worker_1' && outcome === 'partial success') return { ...created(1, 8), dispatched: true };
        return { ok: false, errorCode: 'INVALID_PARAMS', message: 'model unavailable for ' + label };
      });
      const store = createWorkerBatchStore(() => createWorker);
      const registry = setup(createWorker, store);
      const listWorkers = vi.fn(async () => ({ ok: true as const, workers: [] }));
      registerListWorkersTool(registry, { sessionId: 'lead-1', getWorkerBatchStore: store, listWorkers });
      const start = registry.call('create_workers', { workers: [worker(1), worker(2)] });
      await vi.advanceTimersByTimeAsync(15_000);
      const receipt = parse(await start);
      expect(receipt.status).toBe('in_progress');
      const wait = () => registry.call('list_workers', { wait_for_batch: receipt.batch_id });
      const first = wait();
      await vi.advanceTimersByTimeAsync(24_999);
      expect(listWorkers).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect(parse(await first).creation_batches[0].status).toBe('in_progress');
      const second = wait();
      await vi.advanceTimersByTimeAsync(2_000);
      const final = parse(await second).creation_batches[0];
      expect(final.batch_id).toBe(receipt.batch_id);
      expect(final.status).toBe(outcome === 'interrupted' ? 'interrupted' : 'completed');
      expect(final.results.map((r: {status: string}) => r.status)).toEqual([
        outcome === 'partial success' ? 'created' : 'failed', outcome === 'interrupted' ? 'unknown' : 'failed',
      ]);
      if (outcome === 'all failed') {
        expect(final.user_report).toContain('创建失败 2 个');
        expect(final.results.map((r: {hint: string}) => r.hint)).toEqual(['model unavailable for worker_1', 'model unavailable for worker_2']);
      }
      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(listWorkers).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });

  it('keeps an unacknowledged create separate from failures and admits the next request', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
      .mockResolvedValueOnce({ ...created(1, 10), dispatched: undefined })
      .mockResolvedValueOnce({ ok: false, errorCode: 'DELIVERY_UNKNOWN', message: 'remote open timed out' })
      .mockResolvedValueOnce({ ...created(3, 10), dispatched: true });
    const result = parse(await setup(createWorker).call('create_workers', { workers: [worker(1), worker(2), worker(3)] }));
    expect(result).toMatchObject({ success_count: 2, unknown_count: 1, not_created_count: 0, results: [
      { status: 'created', initial_task_state: 'unknown' },
      { status: 'unknown', initial_task_state: 'unknown' },
      { status: 'created', initial_task_state: 'delivered' },
    ] });
    expect(createWorker.mock.calls.map(([params]) => params.label)).toEqual(['worker_1', 'worker_2', 'worker_3']);
  });

  it('keeps mixed worktree and existing-directory requests and spawn results distinct', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
      .mockResolvedValueOnce({...created(1, 5), workingDir: '/tree/apps/web', worktree: {path: '/tree', branch: 'cindy/new'}})
      .mockResolvedValueOnce({...created(2, 5), workingDir: '/existing'});
    const result = parse(await setup(createWorker).call('create_workers', {workers: [
      {...worker(1), working_dir: '/repo/apps/web', new_worktree: {source_branch: 'release'}},
      {...worker(2), working_dir: '/existing'},
    ]}));
    expect(createWorker).toHaveBeenNthCalledWith(1, expect.objectContaining({workingDir: '/repo/apps/web', worktree: {sourceBranch: 'release'}}));
    expect(createWorker.mock.calls[1]?.[0]).not.toHaveProperty('worktree');
    expect(result.results).toMatchObject([
      {working_dir: '/tree/apps/web', worktree: {path: '/tree', branch: 'cindy/new'}},
      {working_dir: '/existing'},
    ]);
    expect(result.results[1]).not.toHaveProperty('worktree');
  });

  it('preserves each worker directory independently in a batch', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
      .mockResolvedValueOnce(created(1, 5)).mockResolvedValueOnce(created(2, 5));
    const registry = setup(createWorker);
    await registry.call('create_workers', { workers: [
      { ...worker(1), working_dir: '/tmp/first' },
      { ...worker(2), working_dir: '/tmp/second with spaces ' },
    ] });
    expect(createWorker).toHaveBeenNthCalledWith(1, expect.objectContaining({ workingDir: '/tmp/first' }));
    expect(createWorker).toHaveBeenNthCalledWith(2, expect.objectContaining({ workingDir: '/tmp/second with spaces ' }));
  });

  it('routes multi-worker requests to one deterministic batch tool', () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>();
    const registry = setup(createWorker);

    expect(registry.get('create_workers')?.description).toContain(
      '用户一次要求创建多个 Worker 时必须使用本工具，不要并行或连续多次调用 create_worker。',
    );
  });

  it('rejects duplicate labels before creating any worker', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>();
    const registry = setup(createWorker);

    const result = await registry.call('create_workers', {
      workers: [worker(1), { ...worker(2), label: 'WORKER_1' }],
    });

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(createWorker).not.toHaveBeenCalled();
  });

  it('rejects unknown fields inside worker specs instead of silently dropping them', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>();
    const registry = setup(createWorker);

    const result = await registry.call('create_workers', {
      workers: [
        { ...worker(1), initialTask: 'camelCase should fail' },
        worker(2),
      ],
    });

    expect(result.isError).toBe(true);
    expect(parse(result)).toMatchObject({ ok: false, errorCode: 'INVALID_ARGS' });
    expect(createWorker).not.toHaveBeenCalled();
  });

  it('forwards each worker provider_id through the shared batch schema', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async (_params) => created(1, 8));
    const registry = setup(createWorker);

    const result = await registry.call('create_workers', {
      workers: [
        { ...worker(1), model: 'deepseek/deepseek-v4-pro', provider_id: 'xd' },
        { ...worker(2), model: 'gpt-5.5', provider_id: 'openai' },
      ],
    });

    expect(result.isError).toBeUndefined();
    expect(createWorker).toHaveBeenNthCalledWith(1, expect.objectContaining({
      model: 'deepseek/deepseek-v4-pro',
      providerId: 'xd',
    }));
    expect(createWorker).toHaveBeenNthCalledWith(2, expect.objectContaining({
      model: 'gpt-5.5',
      providerId: 'openai',
    }));
  });

  it.each([false, true])('stops a hard=3 batch and summarizes all nine requests (omit agent: %s)', async (omitAgent) => {
    let call = 0;
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async () => {
      call += 1;
      return call <= 3 ? created(call, 3) : hardLimitFailure(3);
    });
    const registry = setup(createWorker);

    const result = parse(await registry.call('create_workers', {
      workers: Array.from({ length: 9 }, (_, index) => {
        const spec = worker(index + 1);
        if (omitAgent) delete spec.agent;
        return spec;
      }),
    }));

    expect(result).toMatchObject({
      ok: true,
      request_count: 9,
      attempted_count: 4,
      success_count: 3,
      failure_count: 1,
      skipped_count: 5,
      not_created_count: 6,
      stopped_early: true,
      stop_reason: 'WORKER_LIMIT_HARD_EXCEEDED',
      limit: { hard_limit: 3, occupied_slots: 3, remaining_slots: 0 },
      user_report: '本批请求创建 9 个 Worker，实际创建成功 3 个，创建失败 1 个，未尝试 5 个，共 6 个未创建；当前 hard limit 为 3，已占用 3 个槽位。可在协同设置中提高 hard limit、复用已有 Worker，或归档不再需要的 Worker 后分批执行剩余任务。已创建的 Worker 首条任务：3 个未送达。',
    });
    expect(createWorker).toHaveBeenCalledTimes(4);
    expect(result.success_count + result.failure_count + result.skipped_count).toBe(result.request_count);
    expect(result.results.map((entry: { status: string }) => entry.status)).toEqual([
      'created', 'created', 'created', 'failed', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped',
    ]);
    expect(result.suggestions).toHaveLength(3);
  });

  it('reports the default hard=8 boundary for the ninth request', async () => {
    let call = 0;
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async () => {
      call += 1;
      return call <= 8 ? created(call, 8) : hardLimitFailure(8);
    });
    const registry = setup(createWorker);

    const result = parse(await registry.call('create_workers', {
      workers: Array.from({ length: 9 }, (_, index) => worker(index + 1)),
    }));

    expect(result).toMatchObject({
      request_count: 9,
      attempted_count: 9,
      success_count: 8,
      failure_count: 1,
      skipped_count: 0,
      not_created_count: 1,
      limit: { hard_limit: 8, occupied_slots: 8, remaining_slots: 0 },
    });
  });

  it('reports where each first task stands and which files each worker can see', async () => {
    const dispatched = { kind: 'session-dispatch' as const, source: 'test', dispatched: true as const };
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
      .mockResolvedValueOnce({ ...created(1, 8), dispatched: true, dispatchOutcome: dispatched,
        workingDir: '/tree', worktree: { path: '/tree', branch: 'cindy/new' } })
      .mockResolvedValueOnce({ ...created(2, 8), queuedMessageId: 'q1',
        dispatchOutcome: { ...dispatched, wakeKind: 'queued' }, executionDeviceId: 'device-2' })
      .mockResolvedValueOnce({ ...created(3, 8), dispatched: false, dispatchOutcome: {
        kind: 'session-dispatch', source: 'test', dispatched: false, reason: 'AGENT_NOT_READY', message: 'not ready', context: 'c' } })
      .mockResolvedValueOnce(created(4, 8));
    const { initial_task: _omitted, ...withoutTask } = worker(4);

    const result = parse(await setup(createWorker).call('create_workers', {
      workers: [{ ...worker(1), new_worktree: {} }, worker(2), worker(3), withoutTask],
    }));

    expect(result.results).toMatchObject([
      { initial_task_state: 'delivered', file_access: 'own_worktree', handoff_hint: expect.stringContaining('not committed') },
      { initial_task_state: 'queued', file_access: 'other_computer', handoff_hint: expect.stringContaining('cannot read any file') },
      { initial_task_state: 'not_delivered', file_access: 'lead_working_directory' },
      { initial_task_state: 'none', file_access: 'lead_working_directory' },
    ]);
    expect(result.results[2]).not.toHaveProperty('handoff_hint');
    expect(result.user_report).toBe(
      '本批请求创建 4 个 Worker，实际创建成功 4 个，创建失败 0 个，未尝试 0 个，共 0 个未创建。'
      + '已创建的 Worker 首条任务：1 个已送达，1 个已排队、尚未开始，1 个未送达，1 个未附任务。'
      + '任务送达不代表已完成，各 Worker 完成后会回报。',
    );
  });

  it('keeps real per-item outcomes when a non-limit failure occurs between successes', async () => {
    const outcomes = [
      created(1, 8),
      { ok: false as const, errorCode: 'DUPLICATE_LABEL' as const, message: 'duplicate label' },
      created(2, 8),
    ];
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async () => outcomes.shift()!);
    const registry = setup(createWorker);

    const result = parse(await registry.call('create_workers', {
      workers: [worker(1), worker(2), worker(3)],
    }));

    expect(result).toMatchObject({
      attempted_count: 3,
      success_count: 2,
      failure_count: 1,
      skipped_count: 0,
      not_created_count: 1,
      stopped_early: false,
      user_report: '本批请求创建 3 个 Worker，实际创建成功 2 个，创建失败 1 个，未尝试 0 个，共 1 个未创建。已创建的 Worker 首条任务：2 个未送达。',
    });
    expect(result.results).toEqual([
      expect.objectContaining({ label: 'worker_1', status: 'created', worker_id: 'worker-id-1' }),
      expect.objectContaining({ label: 'worker_2', status: 'failed', error_code: 'DUPLICATE_LABEL' }),
      expect.objectContaining({ label: 'worker_3', status: 'created', worker_id: 'worker-id-2' }),
    ]);
  });

  it('reports consecutive non-limit failures without inventing created workers', async () => {
    const outcomes = [
      { ok: false as const, errorCode: 'INVALID_PARAMS' as const, message: 'bad model' },
      { ok: false as const, errorCode: 'NO_PROVIDER_FOR_AGENT' as const, message: 'provider missing' },
      { ok: false as const, errorCode: 'INTERNAL' as const, message: 'bootstrap failed' },
    ];
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async () => outcomes.shift()!);
    const registry = setup(createWorker);

    const result = parse(await registry.call('create_workers', {
      workers: [worker(1), worker(2), worker(3)],
    }));

    expect(result).toMatchObject({
      attempted_count: 3,
      success_count: 0,
      failure_count: 3,
      skipped_count: 0,
      not_created_count: 3,
      stopped_early: false,
    });
    expect(result.results.every((entry: { status: string }) => entry.status === 'failed')).toBe(true);
    expect(result.results.some((entry: { worker_id?: string }) => entry.worker_id)).toBe(false);
  });

  it('stops immediately and returns an explicit tool error when the host is not ready', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async () => ({
      ok: false as const,
      errorCode: 'HOST_NOT_READY' as const,
      message: 'host booting',
    }));
    const registry = setup(createWorker);

    const response = await registry.call('create_workers', {
      workers: [worker(1), worker(2), worker(3)],
    });
    const result = parse(response);

    expect(response.isError).toBe(true);
    expect(result).toMatchObject({
      ok: false,
      errorCode: 'HOST_NOT_READY',
      data: {
        request_count: 3,
        attempted_count: 1,
        success_count: 0,
        failure_count: 1,
        skipped_count: 2,
        not_created_count: 3,
        stopped_early: true,
        stop_reason: 'HOST_NOT_READY',
        hint: expect.stringContaining('主进程协同服务尚未就绪'),
      },
    });
    expect(result.data.results.map((entry: { status: string }) => entry.status)).toEqual([
      'failed', 'skipped', 'skipped',
    ]);
    expect(createWorker).toHaveBeenCalledTimes(1);
  });

  it('still reports the first-task state of already created workers when the batch stops early on HOST_NOT_READY', async () => {
    const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
      .mockResolvedValueOnce({ ...created(1, 8), queuedMessageId: 'q1' })
      .mockResolvedValueOnce({ ok: false, errorCode: 'HOST_NOT_READY', message: 'host booting' });

    const result = parse(await setup(createWorker).call('create_workers', { workers: [worker(1), worker(2), worker(3)] }));

    expect(result.data.user_report).toContain('实际创建成功 1 个，创建失败 1 个，未尝试 1 个，共 2 个未创建；');
    expect(result.data.user_report).toContain('协同服务尚未就绪，请等待服务就绪后只重试未创建项。');
    expect(result.data.user_report).toMatch(/已创建的 Worker 首条任务：1 个已排队、尚未开始。任务送达不代表已完成，各 Worker 完成后会回报。$/);
  });
});

it('keeps processing after an omitted-agent default fails and returns the next actual route', async () => {
  const createWorker = vi.fn<CreateWorkerDeps['createWorker']>()
    .mockResolvedValueOnce({ ok: false, errorCode: 'INVALID_PARAMS', message: 'Saved route unavailable; specify agent and retry' })
    .mockResolvedValueOnce({ ...created(2, 5), resolved: { agent: 'pi', model: 'test-model', providerId: 'provider',
      agentDeviceId: null, effort: 'high', fastMode: false }, defaults: { source: 'original-policy', fallbackReason: 'saved provider disconnected' } });
  const result = parse(await setup(createWorker).call('create_workers', { workers: [
    { role: 'developer', label: 'one' }, { role: 'developer', label: 'two', agent: 'pi' },
  ] }));
  expect(result).toMatchObject({ success_count: 1, failure_count: 1, skipped_count: 0, results: [
    { status: 'failed', error_code: 'INVALID_PARAMS' }, { status: 'created', agent: 'pi', model: 'test-model',
      provider_id: 'provider', agent_device_id: 'local', defaults: { source: 'original-policy', fallback_reason: 'saved provider disconnected' } },
  ] });
});

it('forwards model_group per worker in create_workers and marks conflicting items INVALID_PARAMS', async () => {
  const createWorker = vi.fn<CreateWorkerDeps['createWorker']>().mockResolvedValueOnce({
    ok: true,
    workerId: 'w-mg',
    workerSessionId: 's-mg',
    resolved: {
      agent: 'codex',
      model: 'gpt-6',
      providerId: 'openai',
      modelGroup: 'frontline',
      agentDeviceId: null,
      effort: 'high',
      fastMode: false,
    },
  });
  const registry = setup(createWorker);
  const result = parse(await registry.call('create_workers', {
    workers: [
      { role: 'developer', label: 'mg_ok', model_group: 'frontline' },
      { role: 'reviewer', label: 'mg_bad', model_group: 'frontline', agent: 'codex' },
    ],
  }));
  expect(createWorker).toHaveBeenCalledTimes(1);
  expect(createWorker).toHaveBeenCalledWith(expect.objectContaining({ label: 'mg_ok', modelGroup: 'frontline' }));
  expect(result).toMatchObject({
    success_count: 1,
    failure_count: 1,
    results: [
      { label: 'mg_ok', status: 'created', model_group: 'frontline', model: 'gpt-6' },
      { label: 'mg_bad', status: 'failed', error_code: 'INVALID_PARAMS' },
    ],
  });
});

describe('create_workers bounded concurrency (#15104)', () => {
  it('overlaps worker cold starts up to 4 concurrent calls while preserving input order and roster order', async () => {
    vi.useFakeTimers();
    try {
      const delaysMs = [16_000, 1_500, 8_200, 3_000, 4_000, 2_000];
      const startOrder: string[] = [];
      const completionOrder: string[] = [];
      let inFlight = 0;
      let maxInFlight = 0;
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        const index = Number(label.slice(7)) - 1;
        startOrder.push(label);
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        await new Promise(resolve => setTimeout(resolve, delaysMs[index]));
        inFlight -= 1;
        completionOrder.push(label);
        return { ...created(index + 1, 16), dispatched: true };
      });
      const confirmMembers = vi.fn();
      const registry = new XdtHelperToolRegistry();
      registerCreateWorkersTool(registry, {
        sessionId: 'lead-1',
        createWorker,
        captureRosterReceipt: async () => ({ confirmMembers, confirmRoster: vi.fn(), confirmRemoval: vi.fn() }),
      });

      const startedAt = Date.now();
      const call = registry.call('create_workers', {
        workers: Array.from({ length: 6 }, (_, index) => worker(index + 1)),
      });
      await vi.advanceTimersByTimeAsync(16_000);
      const result = parse(await call);
      const elapsedMs = Date.now() - startedAt;

      expect(maxInFlight).toBe(4);
      expect(elapsedMs).toBe(16_000);
      expect(startOrder).toEqual(['worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5', 'worker_6']);
      expect(completionOrder[0]).toBe('worker_2');
      expect(completionOrder.at(-1)).toBe('worker_1');
      expect(result).toMatchObject({
        ok: true,
        request_count: 6,
        attempted_count: 6,
        success_count: 6,
        failure_count: 0,
        skipped_count: 0,
      });
      expect(result.results.map((entry: { label: string }) => entry.label)).toEqual([
        'worker_1', 'worker_2', 'worker_3', 'worker_4', 'worker_5', 'worker_6',
      ]);
      expect(confirmMembers).toHaveBeenCalledExactlyOnceWith(
        Array.from({ length: 6 }, (_, index) => ({
          workerId: `worker-id-${index + 1}`,
          label: `worker_${index + 1}`,
          role: 'developer',
        })),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports all in-flight creating slots and settled out-of-order members in slow batch progress snapshots', async () => {
    vi.useFakeTimers();
    try {
      const delaysMs = [20_000, 5_000, 20_000, 20_000, 20_000];
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        const index = Number(label.slice(7)) - 1;
        await new Promise(resolve => setTimeout(resolve, delaysMs[index]));
        return { ...created(index + 1, 16), dispatched: true };
      });
      const confirmMembers = vi.fn();
      const store = createWorkerBatchStore(() => createWorker);
      const registry = new XdtHelperToolRegistry();
      registerCreateWorkersTool(registry, {
        sessionId: 'lead-1',
        createWorker,
        getWorkerBatchStore: store,
        captureRosterReceipt: async () => ({ confirmMembers, confirmRoster: vi.fn(), confirmRemoval: vi.fn() }),
      });

      const call = registry.call('create_workers', {
        workers: Array.from({ length: 5 }, (_, index) => worker(index + 1)),
      });
      await vi.advanceTimersByTimeAsync(15_000);
      const snapshot = parse(await call);

      expect(snapshot.status).toBe('in_progress');
      expect(snapshot.results.map((entry: { status: string }) => entry.status)).toEqual([
        'creating', 'created', 'creating', 'creating', 'creating',
      ]);
      expect(confirmMembers).toHaveBeenCalledExactlyOnceWith([
        { workerId: 'worker-id-2', label: 'worker_2', role: 'developer' },
      ]);
      await vi.advanceTimersByTimeAsync(10_000);
    } finally {
      vi.useRealTimers();
    }
  });

  it.each(['WORKER_LIMIT_HARD_EXCEEDED', 'HOST_NOT_READY'] as const)(
    'stops launching unstarted workers on %s while settling already in-flight peers with their real outcomes',
    async (errorCode) => {
      vi.useFakeTimers();
      try {
        const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
          if (label === 'worker_1') {
            await new Promise(resolve => setTimeout(resolve, 50));
            return { ...created(1, 3), dispatched: true };
          }
          if (label === 'worker_2') {
            await new Promise(resolve => setTimeout(resolve, 10));
            return errorCode === 'WORKER_LIMIT_HARD_EXCEEDED'
              ? hardLimitFailure(3)
              : { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: 'host booting' };
          }
          if (label === 'worker_3') {
            await new Promise(resolve => setTimeout(resolve, 30));
            return { ...created(3, 3), dispatched: false };
          }
          throw new Error(`unexpected host call for ${label}`);
        });
        const registry = new XdtHelperToolRegistry();
        registerCreateWorkersTool(registry, {
          sessionId: 'lead-1',
          createWorker,
          batchConcurrency: 3,
        });

        const call = registry.call('create_workers', {
          workers: Array.from({ length: 6 }, (_, index) => worker(index + 1)),
        });
        await vi.advanceTimersByTimeAsync(60);
        const response = await call;
        const parsed = parse(response);
        const payload = errorCode === 'HOST_NOT_READY' ? parsed.data : parsed;

        expect(createWorker).toHaveBeenCalledTimes(3);
        expect(createWorker.mock.calls.map(([params]) => params.label)).toEqual(['worker_1', 'worker_2', 'worker_3']);
        expect(payload).toMatchObject({
          request_count: 6,
          attempted_count: 3,
          success_count: 2,
          failure_count: 1,
          skipped_count: 3,
          not_created_count: 4,
          stopped_early: true,
          stop_reason: errorCode,
        });
        expect(payload.results.map((entry: { status: string }) => entry.status)).toEqual([
          'created', 'failed', 'created', 'skipped', 'skipped', 'skipped',
        ]);
        expect(payload.results.slice(3).every((entry: { error_code: string }) => entry.error_code === errorCode)).toBe(true);
      } finally {
        vi.useRealTimers();
      }
    },
  );

  it('picks stop_reason deterministically by earliest input index when HOST_NOT_READY and WORKER_LIMIT_HARD_EXCEEDED race', async () => {
    vi.useFakeTimers();
    try {
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        if (label === 'worker_1') {
          await new Promise(resolve => setTimeout(resolve, 30));
          return { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: 'host booting' };
        }
        if (label === 'worker_2') {
          await new Promise(resolve => setTimeout(resolve, 5));
          return hardLimitFailure(3);
        }
        if (label === 'worker_3') {
          await new Promise(resolve => setTimeout(resolve, 15));
          return created(3, 3);
        }
        throw new Error(`unexpected host call for ${label}`);
      });
      const registry = new XdtHelperToolRegistry();
      registerCreateWorkersTool(registry, {
        sessionId: 'lead-1',
        createWorker,
        batchConcurrency: 3,
      });

      const call = registry.call('create_workers', {
        workers: Array.from({ length: 5 }, (_, index) => worker(index + 1)),
      });
      await vi.advanceTimersByTimeAsync(40);
      const response = await call;
      const parsed = parse(response);

      expect(response.isError).toBe(true);
      expect(parsed).toMatchObject({
        ok: false,
        errorCode: 'HOST_NOT_READY',
        data: {
          attempted_count: 3,
          success_count: 1,
          failure_count: 2,
          skipped_count: 2,
          stopped_early: true,
          stop_reason: 'HOST_NOT_READY',
        },
      });
      expect(parsed.data.results.map((entry: { status: string; error_code?: string }) => [entry.status, entry.error_code])).toEqual([
        ['failed', 'HOST_NOT_READY'],
        ['failed', 'WORKER_LIMIT_HARD_EXCEEDED'],
        ['created', undefined],
        ['skipped', 'HOST_NOT_READY'],
        ['skipped', 'HOST_NOT_READY'],
      ]);
      expect(createWorker).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('isolates non-limit failures and preserves in-flight successes when a sibling rejects', async () => {
    vi.useFakeTimers();
    try {
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        if (label === 'worker_1') {
          await new Promise(resolve => setTimeout(resolve, 40));
          return created(1, 8);
        }
        if (label === 'worker_2') {
          await new Promise(resolve => setTimeout(resolve, 10));
          throw new Error('host disconnected');
        }
        if (label === 'worker_3') {
          await new Promise(resolve => setTimeout(resolve, 20));
          return { ok: false as const, errorCode: 'DUPLICATE_LABEL' as const, message: 'duplicate' };
        }
        throw new Error(`unexpected host call for ${label}`);
      });
      const confirmMembers = vi.fn();
      const registry = new XdtHelperToolRegistry();
      registerCreateWorkersTool(registry, {
        sessionId: 'lead-1',
        createWorker,
        batchConcurrency: 3,
        captureRosterReceipt: async () => ({ confirmMembers, confirmRoster: vi.fn(), confirmRemoval: vi.fn() }),
      });

      const call = registry.call('create_workers', {
        workers: Array.from({ length: 5 }, (_, index) => worker(index + 1)),
      });
      await vi.advanceTimersByTimeAsync(50);
      const response = await call;
      const parsed = parse(response);

      expect(response.isError).toBe(true);
      expect(parsed).toMatchObject({
        ok: false,
        errorCode: 'INTERNAL',
        data: { status: 'interrupted' },
      });
      expect(parsed.data.results.map((entry: { status: string }) => entry.status)).toEqual([
        'created', 'unknown', 'failed', 'skipped', 'skipped',
      ]);
      expect(confirmMembers).toHaveBeenCalledExactlyOnceWith([
        { workerId: 'worker-id-1', label: 'worker_1', role: 'developer' },
      ]);
      expect(createWorker).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  it('stops unstarted saved_team members on mid-flight TEAM_ENDED_SKIPPED and CONFLICT while settling in-flight peers', async () => {
    vi.useFakeTimers();
    try {
      let teamCurrent = true;
      const createWorker = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        if (label === 'worker_1') {
          await new Promise(resolve => setTimeout(resolve, 40));
          return created(1, 8);
        }
        if (label === 'worker_2') {
          await new Promise(resolve => setTimeout(resolve, 10));
          teamCurrent = false;
          return { ok: false as const, errorCode: 'TEAM_ENDED_SKIPPED' as const, message: 'team ended' };
        }
        throw new Error(`unexpected host call for ${label}`);
      });
      const store = createWorkerBatchStore(() => createWorker);
      const batchPromise = runWorkerCreationBatch(
        { sessionId: 'lead-1', createWorker, getWorkerBatchStore: store, batchConcurrency: 2 },
        'lead-1',
        Array.from({ length: 4 }, (_, index) => worker(index + 1)),
        { batchId: 'saved-batch-1', isTeamCurrent: async () => teamCurrent, teamReceipt: { team_id: 'team-1' } },
      );
      await vi.advanceTimersByTimeAsync(50);
      const ended = parse(await batchPromise);
      expect(createWorker).toHaveBeenCalledTimes(2);
      expect(ended).toMatchObject({
        ok: true,
        team_id: 'team-1',
        batch_id: 'saved-batch-1',
        status: 'completed',
        attempted_count: 1,
        success_count: 1,
        failure_count: 0,
        skipped_count: 3,
        stopped_early: true,
        stop_reason: 'TEAM_ENDED_SKIPPED',
      });
      expect(ended.results.map((entry: { status: string; error_code?: string }) => [entry.status, entry.error_code])).toEqual([
        ['created', undefined],
        ['skipped', 'TEAM_ENDED_SKIPPED'],
        ['skipped', 'TEAM_ENDED_SKIPPED'],
        ['skipped', 'TEAM_ENDED_SKIPPED'],
      ]);

      const conflictCreate = vi.fn<CreateWorkerDeps['createWorker']>(async ({ label }) => {
        if (label === 'worker_1') {
          await new Promise(resolve => setTimeout(resolve, 30));
          return created(1, 8);
        }
        if (label === 'worker_2') {
          await new Promise(resolve => setTimeout(resolve, 10));
          return { ok: false as const, errorCode: 'CONFLICT' as const, message: 'template changed' };
        }
        throw new Error(`unexpected host call for ${label}`);
      });
      const conflictCall = runWorkerCreationBatch(
        { sessionId: 'lead-1', createWorker: conflictCreate, getWorkerBatchStore: store, batchConcurrency: 2 },
        'lead-1',
        Array.from({ length: 4 }, (_, index) => worker(index + 1)),
        { batchId: 'saved-batch-2', isTeamCurrent: async () => true },
      );
      await vi.advanceTimersByTimeAsync(40);
      const conflictResp = await conflictCall;
      expect(conflictResp.isError).toBe(true);
      expect(parse(conflictResp)).toMatchObject({
        ok: false,
        errorCode: 'CONFLICT',
        data: {
          attempted_count: 2,
          success_count: 1,
          failure_count: 1,
          skipped_count: 2,
          stopped_early: true,
          stop_reason: 'CONFLICT',
        },
      });
      expect(conflictCreate).toHaveBeenCalledTimes(2);
    } finally {
      vi.useRealTimers();
    }
  });
});
