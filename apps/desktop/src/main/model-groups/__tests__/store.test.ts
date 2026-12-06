/**
 * 测试价值
 * - 生产入口与可观察结果：writeModelGroupsConfig / readModelGroupsConfig——模式详情里的开关存下后，主进程读回的配置。
 * - 规则依据：docs/product-rules/model-groups.md §4.5 每个模式的「出问题时自动换来源」默认开，只存关掉的状态。
 * - 现有覆盖缺口：配置文件的写入没有测试。
 * - 最小失败输入：关掉开关后读回仍是开着；或关掉再打开后仍存着 false。
 * - tier：unit，真实文件读写，不启动 Electron。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

const paths = vi.hoisted(() => ({ file: '' }));

vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
}));
vi.mock('../../ownerContext.js', () => ({ ownerScopedPath: () => paths.file }));

import {
  MODEL_GROUP_EXPANDED_PREFIX,
  MODEL_GROUP_LIMITS,
  modelGroupAutoSwitchOn,
  modelGroupsConfigForRemote,
  normalizeModelGroupsConfig,
  sanitizeModelGroupNote,
  type ModelGroupRoute,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import type { PluginEngineView } from '../../../shared/pluginEngines.js';
import { createModelGroupRuntime } from '../runtimeCore.js';
import { readModelGroupsConfig, readModelGroupsConfigForSelected, writeModelGroupsConfig } from '../store.js';

const ROUTE = { id: 'r1', name: 'R', strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'a', model: 'gpt' }] };

const providerView = (id: string, modelId: string, extra: Record<string, unknown> = {}) => ({
  id,
  name: id,
  source: 'builtin',
  agents: ['codex'],
  auth: { method: 'api-key' },
  connected: true,
  routing: { codex: {} },
  models: { codex: [{ id: modelId, name: modelId, contextWindow: 200_000, efforts: ['low', 'medium', 'high'] }] },
  ...extra,
}) as unknown as ProviderView;

const REMOTE_AGY = (providerId: string): PluginEngineView => ({
  key: providerId.slice('acp-plugin:'.length),
  providerId,
  ghostId: 'cindy-antigravity-acp',
  harnessId: 'agy',
  name: 'Antigravity',
  availability: { state: 'available' },
  models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
  permissionModes: [],
  defaultPermissionMode: 'ask',
  remoteUse: { supported: true, enabled: true, shareSupported: true },
});

afterEach(() => {
  if (paths.file) fs.rmSync(path.dirname(paths.file), { recursive: true, force: true });
});

describe('model groups store', () => {
  // 测试价值
  // - 生产入口与可观察结果：createModelGroupRuntime().refreshAutoModelGroupRoutes / readModelGroupsConfig；模型发现完成后自动合成路由能看到新型号。
  // - Bug／规则依据：模型发现广播只刷新 renderer，运行时本地目录仍命中旧 TTL，导致智能路由继续使用旧型号，手动刷新后才恢复。
  // - 现有覆盖缺口：已有 runtime 测试覆盖远程目录和账号变化，没有覆盖供应商模型变更对本地目录 TTL 的失效。
  // - 最小失败输入：两条 OpenAI 来源先暴露旧型号，缓存后改成新型号，再触发模型目录失效。
  // - tier：unit（内存依赖注入与临时配置文件）。
  it('reloads newly discovered local models after model catalog invalidation', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let modelId = 'gpt-old';
    const localViews = vi.fn(async () => [
      providerView('openai', modelId),
      providerView('byok-openai', modelId, { source: 'organization', logoKind: 'openai-spectrum' }),
    ]);
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews,
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => 100_000,
    });

    await runtime.refreshAutoModelGroupRoutes();
    expect(readModelGroupsConfig().sourceRoutes?.some((route) => route.id === 'auto:openai')).toBe(true);
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.id === 'auto:openai' && route.parent.model === 'gpt-old')).toBe(true);

    modelId = 'gpt-new';
    runtime.invalidateLocalCatalog();
    await runtime.refreshAutoModelGroupRoutes();
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.id === 'auto:openai' && route.parent.model === 'gpt-new')).toBe(true);
    expect(localViews).toHaveBeenCalledTimes(2);

    localViews.mockRejectedValueOnce(new Error('catalog unavailable'));
    runtime.invalidateLocalCatalog();
    await expect(runtime.refreshAutoModelGroupRoutes()).resolves.toBeUndefined();
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.model === 'gpt-new')).toBe(true);
    await expect(runtime.refreshAutoModelGroupRoutes({ requireLocalCatalog: true })).rejects.toThrow('MODEL_GROUP_LOCAL_CATALOG_UNAVAILABLE');
    expect(localViews).toHaveBeenCalledTimes(3);

    runtime.invalidateLocalCatalog();
    await expect(runtime.refreshAutoModelGroupRoutes({ requireLocalCatalog: true })).resolves.toBeUndefined();
  });

  // 测试价值
  // - 生产入口与可观察结果：createModelGroupRuntime().refreshAutoModelGroupRoutes；账号预热期间收到模型发现通知后，返回配置必须已经读取新型号。
  // - Bug 依据：旧刷新正在等待 warmLocalAccounts 时，失效只清零 refreshedAt，旧刷新结束会重新写入 TTL，后续读取仍看到旧目录。
  // - 现有覆盖缺口：已有测试只覆盖空闲期间的失效，没有覆盖本地目录刷新进行中的失效。
  // - 最小失败输入：本地目录先返回 gpt-old，账号预热挂起期间切换到 gpt-new 并触发失效。
  // - tier：unit（可控 Promise 与临时配置文件）。
  it('refreshes again when invalidated while local accounts are warming', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let modelId = 'gpt-old';
    let warmCall = 0;
    let releaseWarm: (() => void) | undefined;
    let markWarmStarted: (() => void) | undefined;
    const warmStarted = new Promise<void>((resolve) => { markWarmStarted = resolve; });
    const localViews = vi.fn(async () => [
      providerView('openai', modelId),
      providerView('byok-openai', modelId, { source: 'organization', logoKind: 'openai-spectrum' }),
    ]);
    const warmLocalAccounts = vi.fn(async () => {
      if (warmCall++ > 0) return;
      markWarmStarted?.();
      await new Promise<void>((resolve) => { releaseWarm = resolve; });
    });
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews,
      warmLocalAccounts,
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => 100_000,
    });

    const firstRefresh = runtime.refreshAutoModelGroupRoutes();
    await warmStarted;
    expect(localViews).toHaveBeenCalledTimes(1);

    modelId = 'gpt-new';
    runtime.invalidateLocalCatalog();
    releaseWarm?.();
    await firstRefresh;

    expect(localViews).toHaveBeenCalledTimes(2);
    expect(readModelGroupsConfig().routes.some((route) => route.parent?.id === 'auto:openai' && route.parent.model === 'gpt-new')).toBe(true);
  });

  it('keeps one mode\'s auto switch off once the user turns it off, and clears it when turned back on', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const save = (change: (latest: ModelGroupsConfig) => ModelGroupsConfig) => writeModelGroupsConfig(change(readModelGroupsConfig()));
    const editRoute = (patch: (r: ModelGroupRoute) => ModelGroupRoute) => save((latest) => ({ ...latest, routes: latest.routes.map(patch) }));
    save(() => ({ routes: [ROUTE, { ...ROUTE, id: 'r2' }] }));
    expect(readModelGroupsConfig().routes.map(modelGroupAutoSwitchOn)).toEqual([true, true]);
    // The mode page turns it off the way ModelGroupsSection does, for r1 only.
    editRoute((r) => (r.id === 'r1' ? { ...r, autoSwitch: false } : r));
    expect(readModelGroupsConfig().routes.map(modelGroupAutoSwitchOn)).toEqual([false, true]);
    // Editing the mode keeps the user's choice.
    editRoute((r) => (r.id === 'r1' ? { ...r, name: 'R2' } : r));
    expect(readModelGroupsConfig().routes[0]).toMatchObject({ name: 'R2', autoSwitch: false });
    // Turned back on: nothing is stored for it.
    editRoute(({ autoSwitch: _was, ...rest }) => rest);
    expect(readModelGroupsConfig().routes.map(modelGroupAutoSwitchOn)).toEqual([true, true]);
    expect(JSON.stringify(JSON.parse(fs.readFileSync(paths.file, 'utf8')))).not.toContain('autoSwitch');
  });

  // 2026-11-26 审查发现：给自动合成的路由加的例外只存在内存里，写盘时被漏掉；只加了例外时整个文件还会被删掉。
  // 失效后果：例外一保存就消失。最小输入：只有一条自动路由的图片例外。
  it('keeps the exceptions of an automatic provider route on disk', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const vision = { when: { type: 'image' as const }, use: 'vision' as const };
    writeModelGroupsConfig({ routes: [], autoExceptions: { 'auto:openai': [vision] } });
    expect(readModelGroupsConfig().autoExceptions).toEqual({ 'auto:openai': [vision] });
    expect(JSON.parse(fs.readFileSync(paths.file, 'utf8')).autoExceptions).toEqual({ 'auto:openai': [vision] });
  });

  // 2026-11-29 用户裁决：用户在自动合成的路由下单独定的模型显示／不显示(autoModelShown)。与上面的例外同一类风险：
  // 新加的字段写盘时被漏掉，或只改路由的旧写入把它清空。失效后果：在路由下关掉的模型一保存、或别处改一次路由就又出现在
  // 选择器里(打开的又消失)。最小输入：只有一条自动路由定了一个关、一个开，随后一次不带这个字段的写入。
  it('keeps what the user set to show or hide on an automatic provider route on disk, also across a write that does not carry it', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const shown = { 'auto:openai': { 'gpt-5.5': false, 'gpt-6-luna': true } };
    writeModelGroupsConfig({ routes: [], autoModelShown: shown });
    expect(JSON.parse(fs.readFileSync(paths.file, 'utf8')).autoModelShown).toEqual(shown);
    writeModelGroupsConfig({ routes: [] }, ['autoModelShown']);
    expect(readModelGroupsConfig().autoModelShown).toEqual(shown);
    writeModelGroupsConfig({ routes: [], autoModelShown: {} });
    expect(readModelGroupsConfig().autoModelShown).toBeUndefined();
  });

  // 测试价值
  // - 生产入口与可观察结果：createModelGroupRuntime().refreshAutoModelGroupRoutes + writeModelGroupsConfig / readModelGroupsConfig。
  // - Bug 依据：2026-11-27 用户反馈自动合并的共享 Antigravity 路由选「按权重」后消失——TTL 后台刷新时远端插件引擎读取失败或
  //   设备名单降级会覆盖清空已读到的 remotePluginEngines，导致紧接着 set({ autoStrategy }) 返回的 sourceRoutes 不再包含 auto:antigravity；
  //   同时 readWorkerAgentLocations 返回 favoriteSource.providerId 而非 providerIds，导致对插件分享仍发 remoteViews、对供应商分享仍发 remotePluginEngines。
  // - 现有覆盖缺口：sourceRoutes.test.ts 只测纯函数，未覆盖 runtimeCore 远程刷新缓存保留与降级语义。
  // - 最小失败输入：1 个分享 Antigravity + 1 台其他电脑 Antigravity + 1 个内置供应商分享，首次刷新成功后模拟一次失败/降级刷新，再写入 autoStrategy['auto:antigravity']='weighted'。
  // - tier：unit（内存 fake 端口 + 临时文件，无真实等待）。
  it('retains auto:antigravity across transient remotePluginEngines failures and degraded locations, and filters share probes via favoriteSource', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 100_000;
    let mode: 'ok' | 'plugin-fail' | 'degraded' = 'ok';
    const remoteViews = vi.fn(async () => ({ views: [], stale: false }));
    const remotePluginEngines = vi.fn(async (deviceId: string) => {
      if (mode === 'plugin-fail' && deviceId === 'share:agy-1') throw new Error('timeout');
      if (deviceId === 'share:agy-1') return [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')];
      if (deviceId === 'peer-mac') return [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')];
      return [];
    });
    const locations = vi.fn(async () => ({
      status: (mode === 'degraded' ? 'degraded' : 'complete') as 'complete' | 'degraded',
      locations: [
        ...(mode === 'degraded' ? [] : [{ agentDeviceId: 'peer-mac' }]),
        { agentDeviceId: 'share:agy-1', favoriteSource: { providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' } },
        { agentDeviceId: 'share:anthropic-1', favoriteSource: { providerId: 'anthropic' } },
      ],
    }));
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remoteViews,
      remotePluginEngines,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    const flushRemote = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(readModelGroupsConfig().sourceRoutes?.map((route) => route.id)).toContain('auto:antigravity');
    // favoriteSource.providerId 命中过滤：插件分享不发 remoteViews，内置供应商分享不发 remotePluginEngines。
    expect(remoteViews).not.toHaveBeenCalledWith('share:agy-1');
    expect(remotePluginEngines).not.toHaveBeenCalledWith('share:anthropic-1');

    // 60s 后 TTL 过期触发一次远端插件引擎读取失败，不应清空已读到的共享 Antigravity；紧接着切「按权重」仍保留 auto:antigravity。
    clock += 65_000;
    mode = 'plugin-fail';
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await flushRemote();
    expect(locations).toHaveBeenCalledTimes(2);
    expect(remotePluginEngines).toHaveBeenCalledTimes(4);
    const afterFail = writeModelGroupsConfig({
      ...readModelGroupsConfig(),
      autoStrategy: { 'auto:antigravity': 'weighted' },
    });
    expect(afterFail.sourceRoutes?.find((route) => route.id === 'auto:antigravity')?.strategy).toBe('weighted');

    // 同账号设备名单降级(status: 'degraded')时，保留上次已读到的 peer-mac 条目。
    clock += 65_000;
    mode = 'degraded';
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await flushRemote();
    expect(locations).toHaveBeenCalledTimes(3);
    expect(readModelGroupsConfig().sourceRoutes?.find((route) => route.id === 'auto:antigravity')?.strategy).toBe('weighted');
  });

  // PR #13547 回归：启动期连续两次位置名单为空，随后设备上线。只覆盖一次空名单的用例看不出第二次误启 60 秒 TTL。
  it('discovers remote catalogs after consecutive empty location reads at startup', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 100_000;
    let ready = false;
    const locations = vi.fn(async () => ({
      status: 'complete' as const,
      locations: ready ? [
        { agentDeviceId: 'peer-mac' },
        { agentDeviceId: 'share:agy-1', favoriteSource: { providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' } },
      ] : [],
    }));
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remotePluginEngines: async (deviceId) => (
        deviceId === 'share:agy-1'
          ? [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')]
          : [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')]
      ),
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    clock += 10_000;
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(readModelGroupsConfig().sourceRoutes ?? []).toEqual([]);
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(locations).toHaveBeenCalledTimes(2);

    ready = true;
    clock += 10_000;
    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(readModelGroupsConfig().sourceRoutes?.map((route) => route.id) ?? []).toContain('auto:antigravity');
  });

  // 2026-12-01 回归：收到新分享插件引擎或分享目录更新时，主进程主动调用 invalidateRemoteCatalogs()，
  // 应立即绕过 60 秒远端目录 TTL 重新拉取并合成路由，无需用户等待一分钟。
  it('replaces an in-flight shared catalog read after a burst of invalidations', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    const clock = 200_000;
    let hasShare = false;
    let releaseInitialRead: () => void = () => undefined;
    const initialRead = new Promise<void>((resolve) => { releaseInitialRead = resolve; });
    const locationSnapshot = () => ({
      status: 'complete' as const,
      locations: hasShare
        ? [{ agentDeviceId: 'share:agy-1', favoriteSource: { providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy' } }]
        : [],
    });
    const firstSnapshot = locationSnapshot();
    const locations = vi.fn(async () => locationSnapshot())
      .mockImplementationOnce(async () => { await initialRead; return firstSnapshot; });
    const remotePluginEngines = vi.fn(async (deviceId: string) =>
      deviceId === 'share:agy-1' ? [REMOTE_AGY('acp-plugin:_root__cindy-antigravity-acp:agy')] : [],
    );
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => [],
      pluginEngines: () => [REMOTE_AGY('acp-plugin:_ns__local__agy-acp:agy')],
      localAgents: () => ['codex', 'claude-code', 'pi'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remotePluginEngines,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    const firstRefresh = runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    await vi.waitFor(() => expect(locations).toHaveBeenCalledOnce());
    expect(readModelGroupsConfig().sourceRoutes ?? []).toEqual([]);

    // 同一时间戳（远未到 60s TTL），新分享到达后触发远端目录失效，立刻合出 auto:antigravity。
    hasShare = true;
    runtime.invalidateRemoteCatalogs();
    runtime.invalidateRemoteCatalogs();
    const secondRefresh = runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    releaseInitialRead();
    await Promise.all([firstRefresh, secondRefresh]);
    expect(locations).toHaveBeenCalledTimes(2);
    expect(readModelGroupsConfig().sourceRoutes?.map((route) => route.id) ?? []).toContain('auto:antigravity');
    expect(remotePluginEngines).toHaveBeenCalledWith('share:agy-1');
  });

  // 2026-12-02 回归：自定义路由 note 支持最长 300 字与控制字符清洗，仅保留在用户自建路由（!parent）上，
  // 并在磁盘落盘与跨端 modelGroupsConfigForRemote 中原样透传。
  it('persists and sanitizes custom route note, strips it on merged parent routes, and forwards it remotely', () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    expect(sanitizeModelGroupNote('  复杂架构\x00设计\r\n排障  ')).toBe('复杂架构设计\n排障');
    expect(sanitizeModelGroupNote('   ')).toBeUndefined();
    expect(sanitizeModelGroupNote('a'.repeat(400))?.length).toBe(MODEL_GROUP_LIMITS.note);

    const expandedId = `${MODEL_GROUP_EXPANDED_PREFIX}auto:openai:gpt`;
    const normalized = normalizeModelGroupsConfig({
      routes: [
        { ...ROUTE, id: 'expert', name: '专家', note: '  架构与评审\x07  ' },
        {
          ...ROUTE,
          id: expandedId,
          name: 'GPT',
          parent: { id: 'auto:openai', name: 'OpenAI', model: 'gpt' },
          note: '不应该保留在合并路由上',
        },
      ],
    });
    expect(normalized.routes.find((r) => r.id === 'expert')?.note).toBe('架构与评审');
    expect(normalized.routes.find((r) => r.id === expandedId)?.note).toBeUndefined();

    writeModelGroupsConfig({ routes: [{ ...ROUTE, id: 'expert', name: '专家', note: '复杂架构设计' }] });
    const reread = readModelGroupsConfig();
    expect(reread.routes[0]?.note).toBe('复杂架构设计');
    const remote = modelGroupsConfigForRemote(reread);
    expect(remote.routes[0]?.note).toBe('复杂架构设计');
  });

  // PR #15216: a warm but expired catalog must finish its shared refresh before lookup can
  // declare a route missing. Startup tests only covered an empty/provisional catalog. Tier: unit.
  it('waits for an in-flight refresh of a previously populated remote catalog', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 200_000;
    const locations = vi.fn(async () => ({
      status: 'complete' as const,
      locations: [{ agentDeviceId: 'peer-mac' }],
    }));
    let release!: () => void;
    let started!: () => void;
    const reading = new Promise<void>((resolve) => { started = resolve; });
    const remoteViews = vi.fn(async () => ({ views: [providerView('openai', 'gpt-old')], stale: false }))
      .mockImplementationOnce(async () => ({ views: [providerView('openai', 'gpt-old')], stale: false }))
      .mockImplementationOnce(async () => {
        await new Promise<void>((resolve) => { release = resolve; started(); });
        return { views: [providerView('openai', 'gpt-new')], stale: false };
      });
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => [providerView('openai', 'gpt-local')],
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations,
      remoteViews,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    const models = () => readModelGroupsConfigForSelected().routes.flatMap((route) => route.candidates.map((candidate) => candidate.model));
    expect(models()).toContain('gpt-old');
    clock += 65_000;
    await runtime.refreshAutoModelGroupRoutes();
    await reading;
    // A nearby request reuses this read rather than opening a second peer request.
    const nextModels = runtime.refreshAutoModelGroupRoutes({ waitRemote: true }).then(models);
    await Promise.resolve();
    release();
    expect(await nextModels).toContain('gpt-new');
    expect(remoteViews).toHaveBeenCalledTimes(2);
  });

  // 2026-12-06 auto triage (fingerprint 84885d813b13dea5): with the quota panel closed, every background
  // overview rebuild refreshed the panel's merged routes and re-read each computer's catalog once a minute.
  // A display-only caller now passes how old a catalog it can draw from; routing decisions keep the
  // shared one-minute TTL. Tier: unit, production entry refreshAutoModelGroupRoutes.
  it('lets a display-only refresh draw from an older remote catalog while routing keeps the shared TTL', async () => {
    paths.file = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mg-store-')), 'model-groups.json');
    let clock = 300_000;
    const remoteViews = vi.fn(async () => ({ views: [providerView('openai', 'gpt')], stale: false }));
    const remotePluginEngines = vi.fn(async () => [] as PluginEngineView[]);
    let localFails = false;
    const runtime = createModelGroupRuntime({
      scope: () => paths.file,
      localViews: async () => { if (localFails) throw new Error('local catalog unavailable'); return []; },
      localAgents: () => ['codex'],
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSessions: () => [],
      locations: async () => ({ status: 'complete' as const, locations: [{ agentDeviceId: 'peer-mac' }] }),
      remoteViews,
      remotePluginEngines,
      readSession: async () => null,
      isShared: () => false,
      hasGoal: async () => false,
      now: () => clock,
    });
    const settle = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };

    await runtime.refreshAutoModelGroupRoutes({ waitRemote: true });
    expect(remoteViews).toHaveBeenCalledTimes(1);
    // Display-only refreshes every 20s for nine minutes: the ten-minute bound keeps the catalog.
    for (let i = 0; i < 27; i++) {
      clock += 20_000;
      await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 10 * 60_000 });
      await settle();
    }
    expect(remoteViews).toHaveBeenCalledTimes(1);
    expect(remotePluginEngines).toHaveBeenCalledTimes(1);
    // A routing refresh without a bound still reads once the shared one-minute TTL has passed.
    await runtime.refreshAutoModelGroupRoutes();
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(2);
    // A bound below the shared TTL does not shorten it.
    clock += 30_000;
    await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 1_000 });
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(2);
    // Past the display bound, the display-only refresh reads again.
    clock += 10 * 60_000;
    await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 10 * 60_000 });
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(3);
    // A failed local read starts no remote read, fresh or reused; a caller that needs the local catalog gets the error.
    localFails = true;
    clock += 10 * 60_000;
    await runtime.refreshAutoModelGroupRoutes({ remoteMaxAgeMs: 10 * 60_000 });
    await settle();
    await runtime.refreshAutoModelGroupRoutes();
    await settle();
    await expect(runtime.refreshAutoModelGroupRoutes({ requireLocalCatalog: true })).rejects.toThrow('MODEL_GROUP_LOCAL_CATALOG_UNAVAILABLE');
    await settle();
    expect(remoteViews).toHaveBeenCalledTimes(3);
  });
});
