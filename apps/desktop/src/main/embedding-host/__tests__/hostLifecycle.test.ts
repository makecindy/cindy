import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, it, expect, vi, beforeEach } from 'vitest';

const readMainSource = (...parts: string[]) =>
  readFileSync(resolve(__dirname, '..', '..', ...parts), 'utf8').replace(/\r\n?/g, '\n');
const bootstrapSource = readMainSource('bootstrap-electron.ts');
const makerHostSource = readMainSource('maker-host', 'index.ts');

const hoisted = vi.hoisted(() => ({
  instances: 0,
  stops: 0,
  stopGate: null as Promise<void> | null,
}));

vi.mock('../EmbeddingService', () => ({
  EmbeddingService: class {
    readonly seq: number;
    constructor(readonly _deps: unknown) {
      this.seq = ++hoisted.instances;
    }
    start(): void {}
    async stop(): Promise<void> {
      hoisted.stops += 1;
      await hoisted.stopGate;
    }
  },
}));

type HostModule = typeof import('../index');

function fakeDeps(): Parameters<HostModule['startEmbeddingHost']>[0] {
  return {
    getDbClient: () => ({}) as never,
    isVecAvailable: () => false,
    getApiKey: () => 'sk-test',
    gatewayBaseUrl: () => 'https://gateway.invalid',
    log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } as never,
  };
}

function bootstrapStarter(host: HostModule, chatEnabled: () => boolean) {
  return vi.fn(() => {
    if (!chatEnabled() && !host.isPluginVectorConsumerActive()) return;
    if (host.isEmbeddingHostStarted()) return;
    host.startEmbeddingHost(fakeDeps());
  });
}

async function loadHost(): Promise<HostModule> {
  vi.resetModules();
  return await import('../index');
}

describe('embedding-host 多 consumer 启停', () => {
  beforeEach(() => {
    hoisted.instances = 0;
    hoisted.stops = 0;
    hoisted.stopGate = null;
  });

  it('chat 关 + 插件从未请求 → 不启动(零 Worker 轮询的承诺)', async () => {
    const host = await loadHost();
    const starter = bootstrapStarter(host, () => false);
    host.registerEmbeddingHostLazyStart(starter);

    starter();

    expect(host.isEmbeddingHostStarted()).toBe(false);
    expect(host.isPluginVectorConsumerActive()).toBe(false);
    expect(hoisted.instances).toBe(0);
  });

  it('chat 关 + 插件请求 → 懒启动成功(打标先于启动,starter 能看见)', async () => {
    const host = await loadHost();
    const starter = bootstrapStarter(host, () => false);
    host.registerEmbeddingHostLazyStart(starter);

    const service = host.ensureEmbeddingServiceForPluginVector();

    expect(starter).toHaveBeenCalledTimes(1);
    expect(host.isEmbeddingHostStarted()).toBe(true);
    expect(host.isPluginVectorConsumerActive()).toBe(true);
    expect(service).toBe(host.getEmbeddingService());
    expect(hoisted.instances).toBe(1);
  });

  it('host 已起 → 插件请求只打标,不再调 starter(不重复起 Worker)', async () => {
    const host = await loadHost();
    host.startEmbeddingHost(fakeDeps());
    const starter = bootstrapStarter(host, () => true);
    host.registerEmbeddingHostLazyStart(starter);

    host.ensureEmbeddingServiceForPluginVector();

    expect(starter).not.toHaveBeenCalled();
    expect(host.isPluginVectorConsumerActive()).toBe(true);
    expect(hoisted.instances).toBe(1);
  });

  it('starter 起不动(依赖未 ready)→ 抛 not-started,并把标记回滚', async () => {
    const host = await loadHost();
    host.registerEmbeddingHostLazyStart(() => {});

    expect(() => host.ensureEmbeddingServiceForPluginVector()).toThrow(/not started/);
    expect(host.isEmbeddingHostStarted()).toBe(false);
    expect(host.isPluginVectorConsumerActive()).toBe(false);
  });

  it('starter 抛错也回滚标记(不靠 starter 自己 catch 干净)', async () => {
    const host = await loadHost();
    host.registerEmbeddingHostLazyStart(() => {
      throw new Error('boom');
    });

    expect(() => host.ensureEmbeddingServiceForPluginVector()).toThrow(/boom/);
    expect(host.isPluginVectorConsumerActive()).toBe(false);
  });

  it('启动失败后切账号 → 新账号(chat 关)不会被幽灵 consumer 拽起一个 host', async () => {
    const host = await loadHost();
    const chatEnabled = { value: false };
    const starter = bootstrapStarter(host, () => chatEnabled.value);
    host.registerEmbeddingHostLazyStart(() => {});
    expect(() => host.ensureEmbeddingServiceForPluginVector()).toThrow(/not started/);

    await host.stopEmbeddingHost();
    expect(host.isPluginVectorConsumerActive()).toBe(false);

    host.registerEmbeddingHostLazyStart(starter);
    starter();
    expect(host.isEmbeddingHostStarted()).toBe(false);
    expect(hoisted.instances).toBe(0);
  });

  it('没注册 starter → 懒启动是 no-op,不炸在 undefined 上', async () => {
    const host = await loadHost();

    expect(() => host.ensureEmbeddingServiceForPluginVector()).toThrow(/not started/);
    expect(host.isPluginVectorConsumerActive()).toBe(false);
  });

  it('stopEmbeddingHost 清插件标记 → 切账号后不会为没在请求的 consumer 白起 host', async () => {
    const host = await loadHost();
    const chatEnabled = { value: false };
    const starter = bootstrapStarter(host, () => chatEnabled.value);
    host.registerEmbeddingHostLazyStart(starter);
    host.ensureEmbeddingServiceForPluginVector();
    expect(host.isEmbeddingHostStarted()).toBe(true);

    await host.stopEmbeddingHost();
    expect(hoisted.stops).toBe(1);
    expect(host.isPluginVectorConsumerActive()).toBe(false);

    starter();
    expect(host.isEmbeddingHostStarted()).toBe(false);

    host.ensureEmbeddingServiceForPluginVector();
    expect(host.isEmbeddingHostStarted()).toBe(true);
    expect(hoisted.instances).toBe(2);
  });

  it('chat 关但插件在用 → 停机判据为假,host 必须留着', async () => {
    const host = await loadHost();
    const starter = bootstrapStarter(host, () => true);
    host.registerEmbeddingHostLazyStart(starter);
    starter();
    host.ensureEmbeddingServiceForPluginVector();

    const stopped = await host.stopEmbeddingHostIfNoPluginVectorConsumer();

    expect(stopped).toBe(false);
    expect(host.isEmbeddingHostStarted()).toBe(true);
    expect(hoisted.stops).toBe(0);
  });

  it('条件停机摘除旧 service 后,并发插件请求启动并保留新实例', async () => {
    const host = await loadHost();
    const starter = bootstrapStarter(host, () => false);
    host.registerEmbeddingHostLazyStart(starter);
    host.startEmbeddingHost(fakeDeps());
    const oldService = host.getEmbeddingService();
    let releaseStop!: () => void;
    hoisted.stopGate = new Promise<void>((resolve) => {
      releaseStop = resolve;
    });

    const stopping = host.stopEmbeddingHostIfNoPluginVectorConsumer();
    expect(host.isEmbeddingHostStarted()).toBe(false);
    const newService = host.ensureEmbeddingServiceForPluginVector();
    expect(newService).not.toBe(oldService);
    expect(host.isPluginVectorConsumerActive()).toBe(true);

    releaseStop();
    await expect(stopping).resolves.toBe(true);
    expect(host.getEmbeddingService()).toBe(newService);
    expect(host.isPluginVectorConsumerActive()).toBe(true);
  });

  it('暂停的 chat source 在 SQL 层排除,不阻塞插件队列', async () => {
    const host = await loadHost();
    host.setEmbeddingSourceSuspended('chat', true);
    const { EmbeddingWorker } = await import('../EmbeddingWorker');
    const query = vi.fn().mockResolvedValue([]);
    const worker = new EmbeddingWorker({
      getDbClient: () => ({ query }) as never,
      getClient: () => ({ embed: vi.fn() }) as never,
      isVecAvailable: () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });

    await (worker as unknown as { tick(): Promise<void> }).tick();

    const [sql, params] = query.mock.calls[0] as [string, unknown[]];
    expect(sql).toContain('source NOT IN (?)');
    expect(params.slice(1)).toEqual(['chat', 32]);
  });

  it('query 或 markDone 后丢失 availability 时不处理已选中的 chat job', async () => {
    const host = await loadHost();
    const { EmbeddingWorker } = await import('../EmbeddingWorker');
    const { registerProvider } = await import('../providers');
    const getTextsForJobs = vi.fn().mockResolvedValue([{ rowid: 1, text: 'queued chat' }]);
    registerProvider({ source: 'chat', getTextsForJobs });
    const embed = vi.fn();
    const chatJob = {
      rowid: 1,
      source: 'chat',
      source_id: 'm1',
      chunk_index: 0,
      model_id: 'voyage/voyage-4',
      vec_table: 'chat_messages_vec_v1',
      attempts: 0,
    };
    const query = vi.fn().mockResolvedValue([chatJob]);
    const tx = vi.fn(async () => host.setEmbeddingSourceSuspended('chat', true));
    const worker = new EmbeddingWorker({
      getDbClient: () => ({ query, tx }) as never,
      getClient: () => ({ embed }) as never,
      isVecAvailable: () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });

    const runTick = () => (worker as unknown as { tick(): Promise<void> }).tick();
    const tick = runTick();
    host.setEmbeddingSourceSuspended('chat', true);
    await tick;
    expect(getTextsForJobs).not.toHaveBeenCalled();

    host.setEmbeddingSourceSuspended('chat', false);
    getTextsForJobs.mockResolvedValue([
      { rowid: 1, text: null },
      { rowid: 2, text: 'queued chat' },
    ]);
    query.mockResolvedValue([chatJob, { ...chatJob, rowid: 2, source_id: 'm2' }]);
    await runTick();

    expect(tx).toHaveBeenCalledWith('embedding.markDone', { rowids: [1] });
    expect(embed).not.toHaveBeenCalled();
  });

  it('INVALID_MODEL 终态化:整批 terminal 记失败并熔断该 source;AUTH_FAILED 保持退避语义 (#3416)', async () => {
    const host = await loadHost();
    const { EmbeddingWorker } = await import('../EmbeddingWorker');
    const { registerProvider } = await import('../providers');
    const { EmbeddingError } = await import('@cindy/embedding-client');
    registerProvider({
      source: 'chat',
      getTextsForJobs: vi.fn().mockResolvedValue([{ rowid: 1, text: 'hello' }]),
    });
    const chatJob = {
      rowid: 1,
      source: 'chat',
      source_id: 'm1',
      chunk_index: 0,
      model_id: 'voyage/voyage-4',
      vec_table: 'chat_messages_vec_v1',
      attempts: 0,
    };
    const query = vi.fn().mockResolvedValue([chatJob]);
    const tx = vi.fn(async () => ({ failCount: 1 }));
    const embed = vi.fn().mockRejectedValue(
      new EmbeddingError('Invalid model name passed in model=voyage/voyage-4', 'INVALID_MODEL', 400),
    );
    const worker = new EmbeddingWorker({
      getDbClient: () => ({ query, tx }) as never,
      getClient: () => ({ embed }) as never,
      isVecAvailable: () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });
    const runTick = () => (worker as unknown as { tick(): Promise<void> }).tick();

    await runTick();
    expect(tx).toHaveBeenCalledWith(
      'embedding.recordFailures',
      expect.objectContaining({ terminal: true }),
    );
    expect(host.isEmbeddingSourceSuspended('chat')).toBe(true);

    host.setEmbeddingSourceSuspended('chat', false);
    tx.mockClear();
    embed.mockRejectedValue(new EmbeddingError('unauthorized', 'AUTH_FAILED', 401));
    await runTick();
    expect(tx).toHaveBeenCalledWith(
      'embedding.recordFailures',
      expect.objectContaining({ terminal: false }),
    );
    expect(host.isEmbeddingSourceSuspended('chat')).toBe(false);
  });

  it('INVALID_MODEL 仲裁探针:输入级 400 保持退避不熔断;探针其它错误 fail-open (#3674 review P1)', async () => {
    const host = await loadHost();
    const { EmbeddingWorker } = await import('../EmbeddingWorker');
    const { registerProvider } = await import('../providers');
    const { EmbeddingError } = await import('@cindy/embedding-client');
    registerProvider({
      source: 'chat',
      getTextsForJobs: vi.fn().mockResolvedValue([{ rowid: 1, text: 'hello' }]),
    });
    const chatJob = {
      rowid: 1,
      source: 'chat',
      source_id: 'm1',
      chunk_index: 0,
      model_id: 'voyage/voyage-4',
      vec_table: 'chat_messages_vec_v1',
      attempts: 0,
    };
    const query = vi.fn().mockResolvedValue([chatJob]);
    const tx = vi.fn(async () => ({ failCount: 1 }));
    const embed = vi
      .fn()
      .mockRejectedValueOnce(new EmbeddingError('input exceeds max length', 'INVALID_MODEL', 400))
      .mockResolvedValueOnce({
        embeddings: [[0.1]],
        modelUsed: 'voyage/voyage-4',
        tokensUsed: 1,
        cacheHits: 0,
      });
    const worker = new EmbeddingWorker({
      getDbClient: () => ({ query, tx }) as never,
      getClient: () => ({ embed }) as never,
      isVecAvailable: () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });
    const runTick = () => (worker as unknown as { tick(): Promise<void> }).tick();

    await runTick();
    expect(embed).toHaveBeenCalledTimes(2);
    expect(tx).toHaveBeenCalledWith(
      'embedding.recordFailures',
      expect.objectContaining({ terminal: false }),
    );
    expect(host.isEmbeddingSourceSuspended('chat')).toBe(false);

    tx.mockClear();
    embed.mockReset();
    embed
      .mockRejectedValueOnce(new EmbeddingError('bad request', 'INVALID_MODEL', 400))
      .mockRejectedValueOnce(new EmbeddingError('upstream boom', 'SERVER_ERROR', 500));
    await runTick();
    expect(tx).toHaveBeenCalledWith(
      'embedding.recordFailures',
      expect.objectContaining({ terminal: false }),
    );
    expect(host.isEmbeddingSourceSuspended('chat')).toBe(false);
  });
});

describe('chat embedding availability wiring', () => {
  it('reconciles the runtime whenever provider access or another process changes settings', () => {
    expect(makerHostSource).toContain('providerAccessRuntimeRefreshListener?.();');
    expect(bootstrapSource).toContain(
      'setProviderAccessRuntimeRefreshListener(scheduleChatEmbeddingRuntimeReconcile);',
    );
    expect(bootstrapSource).toContain('createChatEmbeddingSettingsWatcher(() => {');
    expect(bootstrapSource).toContain('rebindChatEmbeddingSettingsWatcher();');
    expect(bootstrapSource).toContain('MAKER_PUSH.CHAT_EMBEDDING_CHANGED');
  });
  it('keeps provider broadcasts alive when runtime reconciliation throws', () => {
    const refreshStart = makerHostSource.indexOf(
      'function refreshSelectableModelsAndBroadcast(payload: Record<string, unknown>): void {',
    );
    const refreshEnd = makerHostSource.indexOf(
      '\n}\n\nsetActiveCatalogChangedListener(',
      refreshStart,
    );
    expect(refreshStart).toBeGreaterThanOrEqual(0);
    expect(refreshEnd).toBeGreaterThan(refreshStart);
    const refreshSource = makerHostSource.slice(refreshStart, refreshEnd);
    expect(refreshSource).toMatch(/try\s*{\s*providerAccessRuntimeRefreshListener\?\.\(\);/);
    expect(refreshSource).toContain(
      "desktopMakerLogger.warn('provider access runtime refresh listener failed'",
    );
    expect(refreshSource.indexOf('providerAccessRuntimeRefreshListener?.();')).toBeLessThan(
      refreshSource.indexOf('BrowserWindow.getAllWindows()'),
    );
  });
  it('stops unavailable consumers and restores an enabled preference when access returns', () => {
    expect(bootstrapSource).toContain(
      "setEmbeddingSourceSuspended('chat', !chatAvailable);",
    );
    expect(bootstrapSource).toContain(
      'if (!chatEnabled) setChatEmbeddingEnabled(false);',
    );
    expect(bootstrapSource).toContain(
      'readChatEmbeddingSettings(chatEmbeddingDefaultContext()).enabled',
    );
    expect(bootstrapSource).toContain('await shutdownChatEmbeddingConsumer();');
  });

  it('routes unavailable enable requests through the stable capability error', () => {
    const start = bootstrapSource.indexOf('MAKER_IPC_INVOKE.CHAT_EMBEDDING_SET');
    const end = bootstrapSource.indexOf('MAKER_IPC_INVOKE.CHAT_EMBEDDING_RESET', start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const handler = bootstrapSource.slice(start, end);
    expect(handler).toMatch(/throwIpcError\(\s*'UNSUPPORTED_CAPABILITY'/);
    expect(handler).not.toContain("requireAppCapability('canUseCindyGateway'");
  });

  it('rejects stale renderer owner stamps before mutating an account setting', () => {
    const setStart = bootstrapSource.indexOf('MAKER_IPC_INVOKE.CHAT_EMBEDDING_SET');
    const resetStart = bootstrapSource.indexOf('MAKER_IPC_INVOKE.CHAT_EMBEDDING_RESET', setStart);
    const resetEnd = bootstrapSource.indexOf('MAKER_IPC_INVOKE.GIT_SAFETY_GET', resetStart);
    const setHandler = bootstrapSource.slice(setStart, resetStart);
    const resetHandler = bootstrapSource.slice(resetStart, resetEnd);

    const setGuard = setHandler.indexOf('assertChatEmbeddingMutationOwner(owner);');
    const setWrite = setHandler.indexOf('await writeChatEmbeddingEnabled');
    const resetGuard = resetHandler.indexOf('assertChatEmbeddingMutationOwner(owner);');
    const resetWrite = resetHandler.indexOf('await resetChatEmbeddingSettings');
    expect(setGuard).toBeGreaterThanOrEqual(0);
    expect(setWrite).toBeGreaterThan(setGuard);
    expect(resetGuard).toBeGreaterThanOrEqual(0);
    expect(resetWrite).toBeGreaterThan(resetGuard);
    expect(bootstrapSource).toMatch(/throwIpcError\(\s*'PRECONDITION_FAILED'/);
  });

  it('converts persist failures to a stable IPC error after runtime reconcile', () => {
    expect(bootstrapSource).toContain(
      "import { rethrowChatEmbeddingPersistError } from './maker-host/chat-embedding-persist-error.js';",
    );

    const setStart = bootstrapSource.indexOf('MAKER_IPC_INVOKE.CHAT_EMBEDDING_SET');
    const resetStart = bootstrapSource.indexOf('MAKER_IPC_INVOKE.CHAT_EMBEDDING_RESET', setStart);
    const resetEnd = bootstrapSource.indexOf('MAKER_IPC_INVOKE.GIT_SAFETY_GET', resetStart);
    const setHandler = bootstrapSource.slice(setStart, resetStart);
    const resetHandler = bootstrapSource.slice(resetStart, resetEnd);

    const setReconcile = setHandler.indexOf('await scheduleChatEmbeddingRuntimeReconcile();');
    const setRethrow = setHandler.indexOf(
      "rethrowChatEmbeddingPersistError(error, 'Failed to save chat embedding settings')",
    );
    expect(setReconcile).toBeGreaterThanOrEqual(0);
    expect(setRethrow).toBeGreaterThan(setReconcile);
    expect(setHandler).not.toMatch(/throw error;?/);

    const resetReconcile = resetHandler.indexOf('await scheduleChatEmbeddingRuntimeReconcile();');
    const resetRethrow = resetHandler.indexOf(
      "rethrowChatEmbeddingPersistError(error, 'Failed to reset chat embedding settings')",
    );
    expect(resetReconcile).toBeGreaterThanOrEqual(0);
    expect(resetRethrow).toBeGreaterThan(resetReconcile);
    expect(resetHandler).not.toMatch(/throw error;?/);
  });
});
