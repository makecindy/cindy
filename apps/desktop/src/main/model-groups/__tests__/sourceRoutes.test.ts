/**
 * 测试价值
 * - 生产入口与可观察结果：effectiveModelGroupsConfig(设置页、选择器、伙伴、接替读到的那份配置)——哪些供应商自动合成一条
 *   供应商路由、每个模型由哪些成员提供；再把展开出来的路由交给 pickModelGroupCandidate 与 computeModelGroupSwitchOffer，
 *   看开任务选谁、出问题时换到谁并带着什么思考深度。
 * - 规则依据：2026-11-24 用户裁决「按供应商聚合」(shared/modelGroups.ts 的 ModelGroupSourceRoute)；
 *   docs/product-rules/model-groups.md §4.5「出问题时自动换来源」对每条路由生效。
 * - 现有覆盖缺口：pick.test.ts、switchOffer.test.ts 只用手写的按模型路由；供应商路由的合成与展开没有测试，
 *   展开出来的路由能不能被接替认出来也没有。
 * - 最小失败输入：同一家只连了一个供应商却合成了路由；转接多家的付费入口被自动合进去；组织下发的连接把模型写成
 *   「byok-连接名/模型」、转接入口写成「厂商/模型」时与订阅里的同一个模型对不上；隐藏、改选法、关掉自动换来源没有落到展开出来的路由上；
 *   接替时把思考深度退回默认档；一家只剩一个连接后，已绑定这条路由的任务找不到路由、接不上剩下的那个。
 * - tier：unit，纯函数与注入依赖，不读文件、不启动 Electron。
 * - 实测耗时：单独运行约 1 秒（pnpm exec vitest run src/main/model-groups/__tests__/sourceRoutes.test.ts）。
 */
import { describe, expect, it } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';

import {
  modelGroupAutoSwitchFor,
  modelGroupCandidateKey,
  modelGroupsConfigForRemote,
  normalizeModelGroupsConfig,
  type ModelGroupCandidate,
  type ModelGroupsConfig,
} from '../../../shared/modelGroups.js';
import { pickModelGroupCandidate } from '../pick.js';
import { createModelGroupResolver } from '../resolver.js';
import { effectiveModelGroupsConfig } from '../sourceRoutes.js';
import { computeModelGroupSwitchOffer } from '../switchOffer.js';
import { evaluateModelGroupBeforeSend } from '../turnRouting.js';

const view = (id: string, name: string, agent: string, modelIds: string[], extra: Record<string, unknown> = {}) => ({
  id, name, source: 'builtin', agents: [agent], auth: { method: 'api-key' }, connected: true, routing: { [agent]: {} },
  models: { [agent]: modelIds.map((modelId, sortOrder) => ({
    id: modelId, name: modelId.split('/').pop()!.toUpperCase(), group: 'gpt', sortOrder, contextWindow: 200_000,
    efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', supportsFastMode: true,
  })) },
  ...extra,
}) as unknown as ProviderView;

// 订阅(内置 OpenAI)、组织下发的同一家连接、转接多家的付费入口、另一家。
const SUBSCRIPTION = view('openai', 'OpenAI', 'codex', ['gpt-6-luna', 'gpt-5.5']);
const ORGANIZATION = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6-luna'], { source: 'organization', logoKind: 'openai-spectrum' });
// 转接入口把模型写成「厂商/模型」。
const GATEWAY = view('xd', 'Cindy AI', 'codex', ['openai/gpt-6-luna'], { logoKind: 'xd' });
const OTHER = view('anthropic', 'Anthropic', 'claude-code', ['claude-opus-5']);
const AGENTS = ['claude-code', 'codex', 'pi'];

const effective = (stored: ModelGroupsConfig, views: ProviderView[]) =>
  effectiveModelGroupsConfig(stored, { views, agents: AGENTS, available: () => true });
const childrenOf = (config: ModelGroupsConfig, parentId: string) => config.routes.filter((route) => route.parent?.id === parentId);
const sources = (candidates: readonly ModelGroupCandidate[]) => candidates.map((item) => `${item.providerId}:${item.model}`);

describe('provider routes', () => {
  // 2026-11-25 用户反馈：自动合好的路由选了「按顺序」「按权重」，却没有地方调先后和权重。成员是谁仍自动定，
  // 用户排的先后、填的权重、暂停的成员单独存，合成时按它来，并带进每个模型展开出的路由。
  // 失效后果：调了不生效，或调过之后新连上的成员不见了。最小输入：同一家两个连接，存的顺序与连接顺序相反。
  it('keeps the order, weight and pause the user set on an automatic route, and still adds new members', () => {
    const config = effective({ routes: [], autoStrategy: { 'auto:openai': 'weighted' },
      autoSources: { 'auto:openai': [{ providerId: 'byok-1', weight: 5 }, { providerId: 'gone' }] } },
    [GATEWAY, SUBSCRIPTION, ORGANIZATION, OTHER]);
    // 存的顺序在前(已经不在的那个不出现)，没排过的成员跟在后面。
    expect(config.sourceRoutes?.[0].sources).toEqual([{ providerId: 'byok-1', weight: 5 }, { providerId: 'openai' }]);
    const shared = childrenOf(config, 'auto:openai').find((route) => route.candidates.length === 2)!;
    expect(shared.candidates.map((candidate) => [candidate.providerId, candidate.weight ?? 1])).toEqual([['byok-1', 5], ['openai', 1]]);
    const paused = effective({ routes: [], autoSources: { 'auto:openai': [{ providerId: 'openai', off: true }] } }, [GATEWAY, SUBSCRIPTION, ORGANIZATION, OTHER]);
    expect(paused.sourceRoutes?.[0].sources).toEqual([{ providerId: 'openai', off: true }, { providerId: 'byok-1' }]);
    expect(childrenOf(paused, 'auto:openai').every((route) => route.candidates.filter((candidate) => candidate.providerId === 'openai').every((candidate) => candidate.off === true))).toBe(true);
  });

  // 2026-11-26 用户要求补齐：合并整个供应商的路由也能加例外(时段改走、带图只用能看图的来源)，对它展开出的每个模型都生效。
  // 失效后果：例外存了但选路时不看，或目标路由删掉后还指着它。最小输入：一条自己建的、一条自动合成的，各带一条时段例外。
  it('carries the exceptions of a provider route into every model it expands into, and drops them with their target', () => {
    const night = { when: { type: 'hours' as const, from: 22, to: 6 }, use: { type: 'route' as const, routeId: 'cheap' } };
    const cheap = { id: 'cheap', name: 'Cheap', strategy: 'order' as const, candidates: [{ agentKind: 'codex' as const, providerId: 'xd', model: 'openai/gpt-6-luna' }] };
    const stored = normalizeModelGroupsConfig({
      routes: [cheap],
      sourceRoutes: [{ id: 'mine', name: 'Mine', strategy: 'order', sources: [{ providerId: 'openai' }], exceptions: [night] }],
      autoExceptions: { 'auto:openai': [night, { when: { type: 'image' }, use: 'vision' }] },
    });
    const config = effective(stored, [GATEWAY, SUBSCRIPTION, ORGANIZATION]);
    expect(childrenOf(config, 'mine').every((route) => JSON.stringify(route.exceptions) === JSON.stringify([night]))).toBe(true);
    expect(childrenOf(config, 'auto:openai').every((route) => route.exceptions?.length === 2)).toBe(true);
    // 目标路由删掉：两处的时段例外都去掉，图片例外留着。
    const pruned = normalizeModelGroupsConfig({ ...stored, routes: [] });
    expect(pruned.sourceRoutes?.[0].exceptions).toBeUndefined();
    expect(pruned.autoExceptions).toEqual({ 'auto:openai': [{ when: { type: 'image' }, use: 'vision' }] });
  });

  it('combines providers of one brand automatically and expands the route per model', () => {
    const own = { id: 'mine', name: 'Mine', strategy: 'order' as const, candidates: [] };
    const config = effective({ routes: [own] }, [GATEWAY, SUBSCRIPTION, ORGANIZATION, OTHER]);
    // 付费入口与只连了一个的那一家都不自动合。
    expect(config.sourceRoutes).toEqual([{
      id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
      sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }],
    }]);
    // 用户排的路由在前；展开出来的每条都指回那条供应商路由。
    expect(config.routes[0]).toEqual(own);
    const children = childrenOf(config, 'auto:openai');
    expect(children.every((route) => route.parent?.name === 'OpenAI' && route.strategy === 'expiring')).toBe(true);
    // 两家都有的模型有两个来源(组织连接的「byok-连接名/」前缀不算模型的一部分)；只有订阅有的只有一个来源。
    expect(children.map((route) => sources(route.candidates))).toEqual([
      ['openai:gpt-6-luna', 'byok-1:byok-codex/gpt-6-luna'],
      ['openai:gpt-5.5'],
    ]);
  });

  // 2026-11-25 用户反馈：两个朋友各分享了一个 Claude，合不到一起。分享各是各的账号，即使供应商同名也都是成员。
  it('combines the same provider shared by two people, with each share as its own member', () => {
    const shared = view('anthropic', 'Anthropic', 'claude-code', ['claude-opus-5']);
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [{ ...OTHER, connected: false } as ProviderView], agents: AGENTS, available: () => true,
      remote: new Map([['share:a', [shared]], ['share:b', [shared]]]),
    });
    expect(config.sourceRoutes).toEqual([{
      id: 'auto:anthropic', name: 'Anthropic', strategy: 'expiring', auto: true,
      sources: [{ providerId: 'anthropic', agentDeviceId: 'share:a' }, { providerId: 'anthropic', agentDeviceId: 'share:b' }],
    }]);
    expect(childrenOf(config, 'auto:anthropic').map((route) => route.candidates.map((item) => item.agentDeviceId))).toEqual([['share:a', 'share:b']]);
  });

  // 2026-11-27 用户反馈：本机 OpenAI 有 A、B 两个账号，自己的另两台电脑各登着 A、B，自动路由却列成本机加两台电脑三个成员，
  // 同一份配额被当成两个来源(按额度挑时重复计算，A 满了还会换到另一台电脑上的 A)。只差账号集合是否完全相等的旧规则合不掉它们。
  // 失效后果：另一台电脑上的同一个账号仍是成员。最小输入：本机两个账号，两台电脑各一个其中的账号；另有一台登着别的账号、
  // 一台登着同一个账号但多一个本机没有的模型——这两台都要留下。
  it('leaves out another computer whose accounts are all already in a member on this computer', () => {
    const accounts = (keys: string[], models = ['gpt-6-luna', 'gpt-5.5']) =>
      view('openai', 'OpenAI', 'codex', models, { subscriptionAccountKeys: keys });
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [accounts(['acct-a', 'acct-b']), ORGANIZATION], agents: AGENTS, available: () => true,
      remote: new Map([
        ['laptop', [accounts(['acct-a'])]],
        ['mini', [accounts(['acct-b'])]],
        ['other', [accounts(['acct-c'])]],
        ['newer', [accounts(['acct-a'], ['gpt-6-luna', 'gpt-5.5', 'gpt-6-sol'])]],
      ]),
    });
    expect(config.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'byok-1' },
      { providerId: 'openai', agentDeviceId: 'other' },
      { providerId: 'openai', agentDeviceId: 'newer' },
    ]);
    const where = childrenOf(config, 'auto:openai').flatMap((route) => route.candidates.map((item) => item.agentDeviceId ?? 'local'));
    expect(where).not.toContain('laptop');
    expect(where).not.toContain('mini');
    // newer 因多了 gpt-6-sol 保留为成员，但在本机已覆盖的 gpt-6-luna / gpt-5.5 上不再重复展开同一账号。
    const byModel = new Map(childrenOf(config, 'auto:openai').map((route) => [route.name, route.candidates.map((item) => item.agentDeviceId ?? 'local')]));
    expect(byModel.get('GPT-6-SOL')).toEqual(['newer']);
    expect(byModel.get('GPT-6-LUNA')).not.toContain('newer');
    expect(byModel.get('GPT-5.5')).not.toContain('newer');
  });

  // 2026-11-28 用户验收反馈：真实多机下 另一台电脑 关闭了 Fast（allowFast: false / supportsFastMode: false）而本机开启了 Fast，
  // 且远端历史自定义连接带有不同目录元数据（effortsUnknown、imageModels 差异）或多了 1 个旧型号（gpt-5.3-codex-spark）。
  // 失效后果：此前复用浏览列表的 subscriptionModelsCoveredBy 对 allowFast 做严格相等 ===，导致 另一台电脑 无法被去重；
  // 仅靠成员级去重也让多 1 个旧型号的远端在共同模型上重复成为候选。
  // 最小输入：本机池 [A, B]（allowFast: true、含 imageModels）+ laptop [A]（allowFast: false、无 imageModels）+ mini [B]（多 1 个旧模型）。
  it('deduplicates across Fast policy and metadata differences and avoids duplicate candidates on shared models', () => {
    const local = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      subscriptionAccountKeys: ['acct-a', 'acct-b'],
      subscriptionFastPolicy: { allowFast: true, groupAllowsFast: true },
      imageModels: [{ id: 'openai/gpt-image-2', name: 'GPT Image Gen' }],
    });
    local.models.codex = local.models.codex!.map((model) => ({
      ...model, supportsFastMode: true, supportsUltrafastMode: true, effortsUnknown: false,
    }));
    const laptop = view('openai-remote-a', 'OpenAI · a', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      source: 'user',
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-a'],
      subscriptionFastPolicy: { allowFast: false, groupAllowsFast: true },
    });
    laptop.models.codex = laptop.models.codex!.map((model) => ({
      ...model, supportsFastMode: false, supportsUltrafastMode: false,
    }));
    const mini = view('openai-remote-b', 'OpenAI · b', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra', 'gpt-5.3-codex-spark'], {
      source: 'user',
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-b'],
      subscriptionFastPolicy: { allowFast: true, groupAllowsFast: true },
    });

    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local, ORGANIZATION], agents: AGENTS, available: () => true,
      remote: new Map([['laptop', [laptop]], ['mini', [mini]]]),
    });
    expect(config.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'byok-1' },
      { providerId: 'openai-remote-b', agentDeviceId: 'mini' },
    ]);
    const expanded = new Map(childrenOf(config, 'auto:openai').map((route) => [route.name, route.candidates.map((item) => item.agentDeviceId ?? 'local')]));
    expect(expanded.get('GPT-6.2-SOL')).toEqual(['local']);
    expect(expanded.get('GPT-6.2-ASTRA')).toEqual(['local']);
    expect(expanded.get('GPT-5.3-CODEX-SPARK')).toEqual(['mini']);
  });

  // 2026-11-27 review(Greptile P1)：去重不能让已停用(off: true)或本机无法运行对应引擎的成员充当保留方，
  // 否则会把远端唯一可用的来源删掉，导致已选路由无可用候选。
  // 失效后果：远端 laptop 被错误滤除，展开后无可用候选。最小输入：本机 [A, B] + 远端 laptop [A]，分别测试本机被停用、本机缺 codex 引擎、
  // 以及本机 codex 经 available 判定不可用三种情况——laptop 都必须保留并展开为可用候选。
  it('keeps a covered remote computer when the local member is turned off or cannot run the engine', () => {
    const accounts = (keys: string[]) => view('openai', 'OpenAI', 'codex', ['gpt-6-luna'], { subscriptionAccountKeys: keys });
    const local = accounts(['acct-a', 'acct-b']);
    const laptop = accounts(['acct-a']);

    const withLocalOff = effectiveModelGroupsConfig({
      routes: [],
      autoSources: { 'auto:openai': [{ providerId: 'openai', off: true }] },
    }, { views: [local], agents: AGENTS, available: () => true, remote: new Map([['laptop', [laptop]]]) });
    expect(withLocalOff.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai', off: true },
      { providerId: 'openai', agentDeviceId: 'laptop' },
    ]);
    expect(childrenOf(withLocalOff, 'auto:openai')[0].candidates).toContainEqual(
      expect.objectContaining({ providerId: 'openai', agentDeviceId: 'laptop' }),
    );

    const withoutLocalCodex = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local], agents: ['claude-code'], available: () => true, remote: new Map([['laptop', [laptop]]]),
    });
    expect(withoutLocalCodex.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'openai', agentDeviceId: 'laptop' },
    ]);
    expect(childrenOf(withoutLocalCodex, 'auto:openai')[0].candidates.map((item) => item.agentDeviceId)).toEqual(['laptop']);

    const withLocalUnavailable = effectiveModelGroupsConfig({ routes: [] }, {
      views: [local], agents: AGENTS, available: (candidate) => Boolean(candidate.agentDeviceId), remote: new Map([['laptop', [laptop]]]),
    });
    expect(withLocalUnavailable.sourceRoutes?.[0].sources).toEqual([
      { providerId: 'openai' },
      { providerId: 'openai', agentDeviceId: 'laptop' },
    ]);
    expect(childrenOf(withLocalUnavailable, 'auto:openai')[0].candidates.map((item) => item.agentDeviceId)).toEqual(['laptop']);
  });

  it('drops the automatic route once fewer than two providers of the brand are connected', () => {
    const config = effective({ routes: [] }, [SUBSCRIPTION, { ...ORGANIZATION, connected: false } as ProviderView, GATEWAY]);
    expect(config.sourceRoutes).toBeUndefined();
    expect(config.routes).toEqual([]);
  });

  // 2026-11-27 dash 发现：「Claude · sub3」的账号已并回 Anthropic 的账号池，这个空壳仍被算成第二个成员，
  // 同一个登录在路由里占两格。失效后果：一家只有一个真正的供应商时也合出路由，或同一个账号重复参与选路。
  // 最小输入：一个有账号的供应商 + 一个账号已并进它的空壳(subscriptionPoolAlias)。
  it('does not count a provider whose account was merged into another provider as a separate member', () => {
    const shell = view('openai-sub-1', 'OpenAI · second', 'codex', ['gpt-6-luna'], { logoKind: 'openai', subscriptionPoolAlias: true });
    expect(effective({ routes: [] }, [SUBSCRIPTION, shell]).sourceRoutes).toBeUndefined();
    const config = effective({ routes: [] }, [SUBSCRIPTION, shell, ORGANIZATION]);
    expect(config.sourceRoutes?.find((route) => route.id === 'auto:openai')?.sources.map((source) => source.providerId))
      .toEqual(['openai', 'byok-1']);
  });

  it('applies what the user changed on an automatic route to every route it expands into', () => {
    const config = effective({
      routes: [], hiddenAuto: ['auto:openai'], autoStrategy: { 'auto:openai': 'order' }, autoSwitchOff: ['auto:openai'],
    }, [SUBSCRIPTION, ORGANIZATION]);
    expect(config.sourceRoutes?.[0]).toMatchObject({ hidden: true, strategy: 'order', autoSwitch: false });
    const children = childrenOf(config, 'auto:openai');
    expect(children.map((route) => [route.hidden, route.strategy, route.autoSwitch])).toEqual([[true, 'order', false], [true, 'order', false]]);
    expect(modelGroupAutoSwitchFor(config, { type: 'route', id: children[0].id })).toBe(false);
  });

  // 2026-11-29 用户裁决：一条供应商路由下显示哪些模型可以在路由上设置；「不显示」与「停用」是两件事。
  // 显示只管模型选择器里列不列：默认跟着成员的显示开关，那一步由选择器判断(界面那一侧才有这些开关)；展开这里只带上
  // 用户在路由里单独定的——定为不显示的照样展开、来源一个不少(已经选了它的任务还要按 id 解析)，只标为隐藏；定为显示的
  // 标上 shown，选择器不再按成员的开关收起它。成员里停用的模型才是真的用不了：那个成员不成为来源，参与的成员都停用了
  // 就不展开，另记在 stoppedModels 里。这两项只在本机用，不随配置发给手机和别的电脑。
  // 失效后果：路由下定的显示／不显示不生效；不显示后已选它的任务找不到路由；停用的模型被当成只是不显示。
  // 最小输入：同一家两个连接共两个模型，路由上一个定为不显示、一个定为显示；另有一个成员停用了模型。
  it('carries what the user set to show or hide on a provider route into its models, and keeps disabled apart from hidden', () => {
    const views = [SUBSCRIPTION, ORGANIZATION];
    const before = childrenOf(effective({ routes: [] }, views), 'auto:openai');
    expect(before.map((route) => [route.name, route.parent?.model, route.hidden, route.shown])).toEqual([
      ['GPT-6-LUNA', 'gpt-6-luna', undefined, undefined], ['GPT-5.5', 'gpt-5.5', undefined, undefined],
    ]);
    // 已经不提供的模型记录留着；定为不显示的那一条还在、id 与来源不变。
    const config = effective({ routes: [], autoModelShown: { 'auto:openai': { 'gpt-5.5': true, 'gpt-6-luna': false, 'no-longer-offered': false } } }, views);
    expect(config.sourceRoutes?.[0]).toMatchObject({ id: 'auto:openai', modelShown: { 'gpt-5.5': true, 'gpt-6-luna': false, 'no-longer-offered': false } });
    expect(config.sourceRoutes?.[0].hidden).toBeUndefined();
    const children = childrenOf(config, 'auto:openai');
    expect(children.map((route) => [route.id, route.hidden, route.shown])).toEqual([[before[0].id, true, undefined], [before[1].id, undefined, true]]);
    expect(sources(children[0].candidates)).toEqual(sources(before[0].candidates));
    // 发给手机和别的电脑的：不显示的那一条不带，点名显示的带着标记；路由上的设置与停用名单留在本机。
    const remote = modelGroupsConfigForRemote(config, { includeSourceRoutes: true });
    expect(remote.expandedRoutes?.map((route) => [route.id, route.shown])).toEqual([[before[1].id, true]]);
    expect(remote.sourceRoutes?.[0]).not.toHaveProperty('modelShown');
    // 停用是另一回事：停用它的成员不成为来源；参与的成员都停用了就不展开，记在 stoppedModels 里，路由上的开关也打不开它。
    const memberStops = view('openai', 'OpenAI', 'codex', ['gpt-6-luna', 'gpt-5.5']);
    for (const model of (memberStops.models as Record<string, { disabled?: boolean }[]>).codex) model.disabled = true;
    const stoppedConfig = effective({ routes: [], autoModelShown: { 'auto:openai': { 'gpt-5.5': true } } }, [memberStops, ORGANIZATION]);
    expect(childrenOf(stoppedConfig, 'auto:openai').map((route) => [route.parent?.model, sources(route.candidates)])).toEqual([['gpt-6-luna', ['byok-1:byok-codex/gpt-6-luna']]]);
    expect(stoppedConfig.sourceRoutes?.[0].stoppedModels).toEqual([{ model: 'gpt-5.5', name: 'GPT-5.5' }]);
    expect(modelGroupsConfigForRemote(stoppedConfig, { includeSourceRoutes: true }).sourceRoutes?.[0]).not.toHaveProperty('stoppedModels');
    // 被取消参与的成员停用了什么不算：到它那里启用也不会让这条路由多一个能用的来源。
    expect(effective({ routes: [], autoSources: { 'auto:openai': [{ providerId: 'openai', off: true }] } }, [memberStops, ORGANIZATION])
      .sourceRoutes?.[0].stoppedModels).toBeUndefined();
    // 自己建的路由存在路由上；读取与保存都留着，只在本机读取时带的 stoppedModels 不存。
    const own = normalizeModelGroupsConfig({ routes: [],
      sourceRoutes: [{ id: 'combo', name: 'GPT anywhere', strategy: 'order', sources: [{ providerId: 'xd' }, { providerId: 'openai' }],
        modelShown: { 'gpt-6-luna': false, 'gpt-5.5': 'yes', '': true }, stoppedModels: [{ model: 'x', name: 'X' }] }] });
    expect(own.sourceRoutes?.[0].modelShown).toEqual({ 'gpt-6-luna': false });
    expect(own.sourceRoutes?.[0].stoppedModels).toBeUndefined();
    expect(childrenOf(effective(own, [GATEWAY, SUBSCRIPTION]), 'combo').map((route) => [route.parent?.model, route.hidden]))
      .toEqual([['gpt-6-luna', true], ['gpt-5.5', undefined]]);
  });

  it('expands a route the user combined by hand, across brands, keeping a member the user turned off', () => {
    const config = effective({
      routes: [],
      sourceRoutes: [{ id: 'combo', name: 'GPT anywhere', strategy: 'order', effort: 'high', sources: [{ providerId: 'xd', off: true }, { providerId: 'openai' }] }],
    }, [GATEWAY, SUBSCRIPTION]);
    const [shared, subscriptionOnly] = childrenOf(config, 'combo');
    expect(shared).toMatchObject({ name: 'GPT-6-LUNA', strategy: 'order', effort: 'high', parent: { id: 'combo', name: 'GPT anywhere' } });
    // 「openai/gpt-6-luna」与订阅里的「gpt-6-luna」是同一个模型：两个成员都在这一条里。
    expect(shared.candidates.map((item) => [item.providerId, item.off === true])).toEqual([['xd', true], ['openai', false]]);
    expect(sources(subscriptionOnly.candidates)).toEqual(['openai:gpt-5.5']);
  });

  it('starts a task on the member the strategy picks and, when it fails, moves to the other member with the same effort and Fast', async () => {
    const config = effective({ routes: [] }, [SUBSCRIPTION, ORGANIZATION]);
    const child = childrenOf(config, 'auto:openai')[0];
    const facts = child.candidates.map(() => ({ available: true, modelName: 'GPT-6-LUNA', sourceName: 'x', windows: null }));
    // 新任务：两个成员都能用、都读不到额度时取列表里的第一个(订阅)。
    const picked = pickModelGroupCandidate(child, facts, { now: 0 });
    expect(picked.index).toBe(0);

    const first = child.candidates[0];
    const offerFor = (stored: ModelGroupsConfig) => computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: child.id }, pickedKey: modelGroupCandidateKey(first) }) as never,
      readSession: async () => ({ source: 'desktop', agentKind: first.agentKind, providerId: first.providerId, model: first.model }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => stored,
      // 与真实解析同一约定：思考深度与 Fast 只在那个成员支持时带回来。
      candidateFacts: async (route, context) => route.candidates.map((_, index) => ({
        ...facts[index], ...(context?.effort ? { effort: context.effort } : {}), ...(context?.fastMode ? { fastMode: context.fastMode } : {}),
      })),
      now: () => 0,
    }, 'session-1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => undefined,
      current: { agentKind: first.agentKind, providerId: first.providerId, model: first.model, effort: 'high', fastMode: true },
    });
    await expect(offerFor(config)).resolves.toMatchObject({
      groupName: 'OpenAI', providerId: 'byok-1', model: 'byok-codex/gpt-6-luna', effort: 'high', fastMode: true,
    });
    // 用户关掉了这条供应商路由的「出问题时自动换来源」：不接替。
    await expect(offerFor(effective({ routes: [], autoSwitchOff: ['auto:openai'] }, [SUBSCRIPTION, ORGANIZATION]))).resolves.toBeNull();
  });

  // 2026-11-26 review(MagicLizi P1)：任务经自动合成的路由落到订阅 A，A 断开后这一家只剩 B，路由不再列出；
  // 已经绑定了这条路由的任务要照样解析到 B、由 B 接替，关掉「出问题时自动换来源」时仍不接替。
  // 失效后果：B 明明能用却接不上(按已存的 id 找不到路由)。最小输入：两个连接，绑定后其中一个断开。
  it('keeps a selected automatic route resolvable to the remaining member after the other connection drops', async () => {
    const both = effective({ routes: [] }, [SUBSCRIPTION, ORGANIZATION]);
    const bound = childrenOf(both, 'auto:openai').find((route) => route.candidates.length === 2)!;
    const first = bound.candidates[0];
    const dropped = [{ ...SUBSCRIPTION, connected: false } as ProviderView, ORGANIZATION];
    const catalog = { views: dropped, agents: AGENTS, available: () => true };
    // 列表与设置页读的那份不再列出这条路由。
    const listed = effectiveModelGroupsConfig({ routes: [] }, catalog);
    expect(listed.sourceRoutes).toBeUndefined();
    expect(listed.routes.some((route) => route.id === bound.id)).toBe(false);
    // 按已选的路由解析的那份：同一个 id 找得到，只剩 B，隐藏、不进 sourceRoutes。
    const forSelected = (stored: ModelGroupsConfig) => effectiveModelGroupsConfig(stored, catalog, { forSelected: true });
    const kept = forSelected({ routes: [] });
    expect(kept.sourceRoutes).toBeUndefined();
    expect(kept.routes.find((route) => route.id === bound.id)).toMatchObject({ hidden: true, parent: { id: 'auto:openai' } });
    const offerFor = (stored: ModelGroupsConfig) => computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: bound.id }, pickedKey: modelGroupCandidateKey(first) }) as never,
      readSession: async () => ({ source: 'desktop', agentKind: first.agentKind, providerId: first.providerId, model: first.model }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => forSelected(stored),
      candidateFacts: async (route) => route.candidates.map(() => ({ available: true, modelName: 'GPT-6-LUNA', sourceName: 'x', windows: null })),
      now: () => 0,
    }, 'session-1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => undefined,
      current: { agentKind: first.agentKind, providerId: first.providerId, model: first.model },
    });
    await expect(offerFor({ routes: [] })).resolves.toMatchObject({ providerId: 'byok-1', model: 'byok-codex/gpt-6-luna' });
    await expect(offerFor({ routes: [], autoSwitchOff: ['auto:openai'] })).resolves.toBeNull();
  });

  // 2026-11-27 用户反馈(ACP 插件执行引擎如 Antigravity 无法加入智能路由，含本机插件与分享给自己的)：
  // 本机 Antigravity 与分享来的 Antigravity 归同一家自动合成供应商路由，按模型展开出 agentKind='acp' 候选；
  // 停用的本机引擎、未开启远程调用的远端引擎、被关掉的模型均不进入候选。
  it('merges local and shared ACP plugin engines into an automatic route and expands their models', () => {
    const localAgy = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['medium' as const, 'high' as const] },
        { id: 'local-only', displayName: 'Local Only' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const sharedAgy = {
      ...localAgy,
      key: '_ns__local__antigravity:agy',
      providerId: 'acp-plugin:_ns__local__antigravity:agy',
      ghostId: '_ns__local__antigravity',
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high' as const] },
      ],
    };
    const unsharedAgy = {
      ...sharedAgy,
      remoteUse: { supported: true, enabled: false, shareSupported: true },
    };
    const out = effectiveModelGroupsConfig({ routes: [] }, {
      views: [],
      agents: AGENTS,
      pluginEngines: [localAgy],
      remotePluginEngines: new Map([
        ['share:dash-agy', [sharedAgy]],
        ['dev-other', [unsharedAgy]],
      ]),
      available: () => true,
    });
    expect(out.sourceRoutes).toEqual([expect.objectContaining({
      id: 'auto:antigravity',
      name: 'Antigravity',
      auto: true,
      sources: [
        { providerId: 'acp-plugin:antigravity:agy' },
        { providerId: 'acp-plugin:_ns__local__antigravity:agy', agentDeviceId: 'share:dash-agy' },
      ],
    })]);
    const expanded = childrenOf(out, 'auto:antigravity');
    expect(expanded.map((item) => item.name)).toEqual(['Gemini 4 Neon', 'Local Only']);
    expect(expanded[0]?.candidates).toEqual([
      { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
      { agentKind: 'acp', providerId: 'acp-plugin:_ns__local__antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
    ]);
    // 手动创建的供应商路由可混放内置供应商与 ACP 插件引擎。
    const manual = effectiveModelGroupsConfig({
      routes: [],
      sourceRoutes: [{
        id: 'sr-mix', name: 'Mix', strategy: 'order',
        sources: [{ providerId: 'openai' }, { providerId: 'acp-plugin:antigravity:agy' }],
      }],
    }, {
      views: [SUBSCRIPTION],
      agents: AGENTS,
      pluginEngines: [{ ...localAgy, disabledModels: [{ id: 'local-only', displayName: 'Local Only' }] }],
      available: () => true,
    });
    const mixChildren = childrenOf(manual, 'sr-mix');
    expect(mixChildren.some((item) => item.candidates.some((c) => c.agentKind === 'acp' && c.model === 'gemini-4-neon'))).toBe(true);
    expect(mixChildren.some((item) => item.candidates.some((c) => c.model === 'local-only'))).toBe(false);
  });

  // 2026-11-29 用户裁决：Antigravity 里的 Claude、GPT 自动算进 Anthropic、OpenAI 的合并路由，只在同名的模型上参与，
  // 每个来源可以单独开关(与一个模型有几个引擎可跑是同一件事)。依据 docs/product-rules/model-groups.md §3.5「别家引擎里同名的模型」。
  // 覆盖缺口：此前只有同一家的连接才自动合，跨品牌的同名模型没有测试。
  // 失效后果：Antigravity 的 Gemini 混进 Anthropic 路由、或它的 Claude 没被用上；用户关掉它后又被自动打开；
  // 用户把它拖到最前面后路由改名叫 Antigravity；引擎里停用了 Claude 却仍被路由选中。
  // 最小输入：一个 Anthropic 连接 + 一个带 Gemini、Claude、GPT 的插件引擎 + OpenAI 的两个连接。
  it('counts the same-named models of another brand\'s plugin engine as a source of the brand\'s route, and nothing else of it', async () => {
    const agy = {
      key: 'antigravity:agy',
      providerId: 'acp-plugin:antigravity:agy',
      ghostId: 'antigravity',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
        { id: 'claude-opus-5', displayName: 'Claude Opus 5 (Thinking)' },
        { id: 'gpt-6-luna', displayName: 'GPT-6 Luna' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const AGY = 'acp-plugin:antigravity:agy';
    const catalog = (views: ProviderView[], engine: Record<string, unknown> = agy) =>
      ({ views, agents: AGENTS, pluginEngines: [engine as never], available: () => true });
    const out = effectiveModelGroupsConfig({ routes: [] }, catalog([OTHER, SUBSCRIPTION, ORGANIZATION]));
    // 一个 Anthropic 连接 + 引擎里的 Claude 就合成一条；只有一个引擎，它自己那一家不成路由。
    expect(out.sourceRoutes?.map((route) => [route.id, route.name, route.sources])).toEqual([
      ['auto:anthropic', 'Anthropic', [{ providerId: 'anthropic' }, { providerId: AGY, sameModelsOnly: true }]],
      ['auto:openai', 'OpenAI', [{ providerId: 'openai' }, { providerId: 'byok-1' }, { providerId: AGY, sameModelsOnly: true }]],
    ]);
    // 只在同名的模型上参与：引擎的 Gemini 不进任何一条，名字用这一家自己的叫法。
    expect(childrenOf(out, 'auto:anthropic').map((item) => [item.name, sources(item.candidates)])).toEqual([
      ['CLAUDE-OPUS-5', ['anthropic:claude-opus-5', `${AGY}:claude-opus-5`]],
    ]);
    expect(childrenOf(out, 'auto:openai').map((item) => [item.name, sources(item.candidates)])).toEqual([
      ['GPT-6-LUNA', ['openai:gpt-6-luna', 'byok-1:byok-codex/gpt-6-luna', `${AGY}:gpt-6-luna`]],
      ['GPT-5.5', ['openai:gpt-5.5']],
    ]);
    expect(out.routes.some((route) => route.candidates.some((candidate) => candidate.model === 'gemini-4-neon'))).toBe(false);

    // 用户把它拖到最前面并关掉：先后与开关照他存的来，路由仍叫这一家的名字，模型名也仍是这一家的。
    const moved = effectiveModelGroupsConfig(normalizeModelGroupsConfig({
      routes: [], autoSources: { 'auto:anthropic': [{ providerId: AGY, off: true, sameModelsOnly: true }, { providerId: 'anthropic' }] },
    }), catalog([OTHER]));
    expect(moved.sourceRoutes?.map((route) => [route.name, route.sources])).toEqual([
      ['Anthropic', [{ providerId: AGY, off: true, sameModelsOnly: true }, { providerId: 'anthropic' }]],
    ]);
    expect(childrenOf(moved, 'auto:anthropic').map((item) => [item.name, item.candidates])).toEqual([
      ['CLAUDE-OPUS-5', [
        { agentKind: 'acp', providerId: AGY, model: 'claude-opus-5', off: true },
        { agentKind: 'cc', providerId: 'anthropic', model: 'claude-opus-5' },
      ]],
    ]);

    // 引擎里把 Claude 停用了：它不再是 Anthropic 的来源，一个连接也就不成路由；也不算这条路由里「已停用的模型」。
    const stopped = effectiveModelGroupsConfig({ routes: [] },
      catalog([OTHER, SUBSCRIPTION, ORGANIZATION], { ...agy, disabledModels: [{ id: 'claude-opus-5', displayName: 'Claude Opus 5 (Thinking)' }] }));
    expect(stopped.sourceRoutes?.map((route) => [route.id, route.sources.length, route.stoppedModels])).toEqual([['auto:openai', 3, undefined]]);

    // 只有一个 Anthropic 连接和借出 Claude 的引擎：连接断开后列表不再出现，已选任务仍按原展开 id 找到引擎接替。
    // 真实入口 effectiveModelGroupsConfig(forSelected)；此前「只并同名模型」来源缺少品牌成员时不展开。Tier: unit。
    const original = effectiveModelGroupsConfig({ routes: [] }, catalog([OTHER]));
    const selectedId = childrenOf(original, 'auto:anthropic')[0]!.id;
    const disconnected = catalog([{ ...OTHER, connected: false } as ProviderView]);
    expect(effectiveModelGroupsConfig({ routes: [] }, disconnected).sourceRoutes).toBeUndefined();
    const recover = effectiveModelGroupsConfig({ routes: [] }, disconnected, { forSelected: true });
    expect(recover.routes.find((route) => route.id === selectedId)).toMatchObject({
      hidden: true, parent: { id: 'auto:anthropic' },
      candidates: [{ agentKind: 'acp', providerId: AGY, model: 'claude-opus-5' }],
    });
    const first = childrenOf(original, 'auto:anthropic')[0]!.candidates.find((candidate) => candidate.providerId === 'anthropic')!;
    const replacement = await computeModelGroupSwitchOffer({
      readBinding: () => ({ selection: { type: 'route', id: selectedId }, pickedKey: modelGroupCandidateKey(first) }) as never,
      readSession: async () => ({ source: 'desktop', agentKind: first.agentKind, providerId: first.providerId, model: first.model }),
      isShared: () => false,
      hasGoal: async () => false,
      config: () => recover,
      candidateFacts: async (route) => route.candidates.map(() => ({ available: true, modelName: 'Opus', sourceName: 'Antigravity', windows: null })),
      now: () => 0,
    }, 'session-1', {
      visited: new Set(), accountUnavailable: true, recordUnavailable: () => undefined,
      current: { agentKind: first.agentKind, providerId: first.providerId, model: first.model },
    });
    expect(replacement).toMatchObject({ providerId: AGY, model: 'claude-opus-5' });

    // 这一家自己一个连接都没有：引擎里的同名模型不会凭空合出一条路由。
    expect(effectiveModelGroupsConfig({ routes: [] }, catalog([])).sourceRoutes).toBeUndefined();
    // 转接多家的按量入口不是一家，不收同名模型。
    expect(effectiveModelGroupsConfig({ routes: [] }, catalog([GATEWAY])).sourceRoutes).toBeUndefined();
  });

  // 2026-11-28 用户裁决：路由选项里不出现再次合并的嵌套自动来源（无两层自动）。
  // 本机多账号订阅池直接拆平为单账号来源，可逐个开关/排序/权重，并按单账号与本机并集对同账号远端去重。
  // 失效后果：多账号池被包成单个 opaque 成员或无法单独关掉其中一个账号。
  // 最小输入：本机 OpenAI 2 个账号 + OpenAI-Codex + 同账号远端 另一台电脑 + 带旧型号的远端 Mac mini + 分享来源。
  it('flattens local multi-account pools into individual toggleable route sources and deduplicates covered remotes', () => {
    const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      subscriptionAccountKeys: ['acct-a', 'acct-b'],
      subscriptionFastPolicy: { allowFast: true },
    });
    const laptop = view('openai-remote-a', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-6.2-astra'], {
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-a'],
      subscriptionFastPolicy: { allowFast: false },
    });
    const mini = view('openai-remote-b', 'OpenAI', 'codex', ['gpt-6.2-sol', 'gpt-5.3-codex-spark'], {
      logoKind: 'openai',
      subscriptionAccountKeys: ['acct-b'],
    });
    const shareAlex = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol'], { logoKind: 'openai' });
    const byok = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6.2-sol'], {
      source: 'organization',
      logoKind: 'openai-spectrum',
    });
    const localAccounts = new Map([
      ['openai', [
        { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
        { id: 'second', label: 'second@example.com', accountKey: 'acct-b', usable: true },
      ]],
    ]);

    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [localOpenAi, byok],
      localAccounts,
      agents: AGENTS,
      remote: new Map([
        ['laptop', [laptop]],
        ['mini', [mini]],
        ['share:alex', [shareAlex]],
      ]),
      available: () => true,
    });
    // 本机 2 个账号拆平为 2 个独立来源；另一台电脑 被本机 default 覆盖而剔除；mini 因多了旧型号保留；分享与 BYOK 各自独立。
    // 各来源默认同档，未手动排过的成员保留发现顺序。
    expect(config.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second' },
      { providerId: 'byok-1' },
      { providerId: 'openai-remote-b', agentDeviceId: 'mini' },
      { providerId: 'openai', agentDeviceId: 'share:alex' },
    ]);
    // 共同模型 gpt-6.2-sol 上 mini 的重复配额被剔除，只剩 4 个不重不漏的扁平来源。
    const expanded = new Map(childrenOf(config, 'auto:openai').map((route) => [route.name, route.candidates]));
    expect(expanded.get('GPT-6.2-SOL')?.map((c) => [c.providerId, c.accountId ?? null, c.agentDeviceId ?? null])).toEqual([
      ['openai', 'default', null],
      ['openai', 'second', null],
      ['byok-1', null, null],
      ['openai', null, 'share:alex'],
    ]);
    expect(expanded.get('GPT-5.3-CODEX-SPARK')?.map((c) => c.agentDeviceId)).toEqual(['mini']);

    // 手动排过的成员优先，之后按目录顺序补上新成员；
    // 用户在 autoSources 里显式调整的 tier 覆盖应随合成与展开透传到具体候选。
    const apiKey = view('openai-api', 'OpenAI API', 'codex', ['gpt-6.2-sol'], {
      source: 'user',
      logoKind: 'openai',
      access: { kind: 'api' },
    });
    const reordered = effectiveModelGroupsConfig({
      routes: [],
      autoSources: {
        'auto:openai': [
          { providerId: 'byok-1', tier: 'primary' },
          { providerId: 'openai', accountId: 'default', tier: 'secondary' },
        ],
      },
    }, {
      views: [apiKey, byok, localOpenAi],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(reordered.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'byok-1', tier: 'primary' },
      { providerId: 'openai', accountId: 'default', tier: 'secondary' },
      { providerId: 'openai-api' },
      { providerId: 'openai', accountId: 'second' },
    ]);
    const reorderedCandidates = childrenOf(reordered, 'auto:openai').find((r) => r.name === 'GPT-6.2-SOL')?.candidates;
    expect(reorderedCandidates?.map((c) => [c.providerId, c.accountId ?? null, c.tier ?? null])).toEqual([
      ['byok-1', null, 'primary'],
      ['openai', 'default', 'secondary'],
      ['openai-api', null, null],
      ['openai', 'second', null],
    ]);
    const defaultSorted = effectiveModelGroupsConfig({ routes: [] }, {
      views: [apiKey, byok, localOpenAi],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    // 目录里 API Key 排在首位也不能把整个 OpenAI 路由改名为 OpenAI API。
    expect(defaultSorted.sourceRoutes?.[0]?.name).toBe('OpenAI');
    expect(defaultSorted.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai-api' },
      { providerId: 'byok-1' },
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second' },
    ]);

    // 单独关掉第 2 个本机账号：只停用该账号，第 1 个账号与其余来源照常启用。
    const withSecondOff = effectiveModelGroupsConfig({
      routes: [],
      autoSources: {
        'auto:openai': [
          { providerId: 'openai', accountId: 'default' },
          { providerId: 'openai', accountId: 'second', off: true },
          { providerId: 'byok-1' },
        ],
      },
    }, {
      views: [localOpenAi, byok],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(withSecondOff.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second', off: true },
      { providerId: 'byok-1' },
    ]);
    const solWithOff = childrenOf(withSecondOff, 'auto:openai').find((r) => r.name === 'GPT-6.2-SOL');
    expect(solWithOff?.candidates.map((c) => [c.providerId, c.accountId ?? null, c.off === true])).toEqual([
      ['openai', 'default', false],
      ['openai', 'second', true],
      ['byok-1', null, false],
    ]);

    // 仅本机一个供应商但有 2 个账号时，也直接拆平合成单层 auto:openai，不再留两层自动。
    const twoAccountsOnly = effectiveModelGroupsConfig({ routes: [] }, {
      views: [localOpenAi],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(twoAccountsOnly.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'openai', accountId: 'default' },
      { providerId: 'openai', accountId: 'second' },
    ]);

    // 手动建的供应商路由若仍引用未拆平的本机多账号供应商，读取时同样拆平并继承开关与权重。
    const manualFlattened = effectiveModelGroupsConfig({
      routes: [],
      sourceRoutes: [{
        id: 'custom-gpt', name: 'My GPT', strategy: 'weighted',
        sources: [{ providerId: 'openai', weight: 3 }, { providerId: 'byok-1' }],
      }],
    }, {
      views: [localOpenAi, byok],
      localAccounts,
      agents: AGENTS,
      available: () => true,
    });
    expect(manualFlattened.sourceRoutes?.find((r) => r.id === 'custom-gpt')?.sources).toEqual([
      { providerId: 'openai', accountId: 'default', weight: 3 },
      { providerId: 'openai', accountId: 'second', weight: 3 },
      { providerId: 'byok-1' },
    ]);
  });

  // PR #13634 review, unit: a provider was split into account sources only while two accounts were
  // unpaused. Pausing one in the account pool turned the other back into a whole-provider source, so the
  // off switch, weight and position the user saved on that account no longer matched and it ran again.
  // Minimal input: two accounts, the route turns the first off, then the second is paused in the pool.
  it('keeps an account source and its saved off switch when the other account of the pool is paused', () => {
    const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6.2-sol'], { subscriptionAccountKeys: ['acct-a', 'acct-b'] });
    const byok = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6.2-sol'], { source: 'organization', logoKind: 'openai-spectrum' });
    const config = effectiveModelGroupsConfig({
      routes: [],
      autoSources: {
        'auto:openai': [
          { providerId: 'byok-1', weight: 2 },
          { providerId: 'openai', accountId: 'default', off: true },
          { providerId: 'openai', accountId: 'second' },
        ],
      },
    }, {
      views: [localOpenAi, byok],
      localAccounts: new Map([['openai', [
        { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
        { id: 'second', label: 'second@example.com', accountKey: 'acct-b', usable: false, paused: true },
      ]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(config.sourceRoutes?.[0]?.sources).toEqual([
      { providerId: 'byok-1', weight: 2 },
      { providerId: 'openai', accountId: 'default', off: true },
    ]);
    const sol = childrenOf(config, 'auto:openai').find((route) => route.name === 'GPT-6.2-SOL');
    expect(sol?.candidates.map((c) => [c.providerId, c.accountId ?? null, c.off === true])).toEqual([
      ['byok-1', null, false],
      ['openai', 'default', true],
    ]);
  });

  // 2026-12-02 用户反馈（PR #14390）：自动合成路由不应带上单个成员的账号邮箱或副本序号（如「xAI · dashhuang@gmail.com」），
  // 否则选择器的二级页签和分组标题被单个账号拉得过长且语义不准。最小失败输入：首个成员名含「· 邮箱」或插件多账号后缀。Tier: unit。
  it('strips single-account details and copy suffixes from auto-merged source route names', () => {
    const xaiLocal = view('xai-1', 'xAI · dashhuang@gmail.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
    });
    const xaiRemote = view('xai', 'xAI', 'pi', ['grok-4.7'], { logoKind: 'xai', remoteInvocationEnabled: true });
    const openaiCopy = view('openai-2', 'OpenAI · alice@corp.com (2)', 'codex', ['gpt-6-luna'], {
      logoKind: 'openai',
      openAiAccount: { source: 'oauth', identity: 'alice@corp.com' },
    });
    const openaiByok = view('byok-1', 'OpenAI-Codex', 'codex', ['byok-codex/gpt-6-luna'], {
      source: 'organization',
      logoKind: 'openai-spectrum',
    });
    const agyAccount = {
      key: '_root__cindy-antigravity-acp:agy~ab12cd34',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy~ab12cd34',
      ghostId: 'cindy-antigravity-acp',
      harnessId: 'agy',
      name: 'Antigravity · alice',
      availability: { state: 'available' as const },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const agyRemote = {
      ...agyAccount,
      key: '_root__cindy-antigravity-acp:agy',
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      name: 'Antigravity',
    };
    const config = effectiveModelGroupsConfig({ routes: [] }, {
      views: [xaiLocal, openaiCopy, openaiByok],
      pluginEngines: [agyAccount],
      remote: new Map([['mac-2', [xaiRemote]]]),
      remotePluginEngines: new Map([['share:s1', [agyRemote]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:xai')?.name).toBe('xAI');
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:openai')?.name).toBe('OpenAI');
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:antigravity')?.name).toBe('Antigravity');
  });

  // 2026-12-02 用户反馈（PR #14390）：本机与另一台自己的电脑登着同一个 xAI 账号（即使连接 id 不同、远端是旧版本未发 subscriptionAccountKeys、
  // 或媒体模型元数据略有差异），不合并成「2 个来源」路由，只优先用本机；本机禁用后也不合并；不同邮箱或好友分享仍正常合并。Tier: unit。
  it('does not auto-merge same-account local and remote xAI connections across different ids', () => {
    const xaiLocal = view('xai-local', 'xAI · dashhuang@gmail.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      auth: { method: 'oauth', native: 'xai' },
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
      subscriptionAccountKeys: ['xai:dashhuang@gmail.com'],
      imageModels: [{ id: 'xai/grok-imagine', name: 'Grok Imagine' }],
    });
    const xaiMiniSame = view('xai-mini', 'xAI · dashhuang@gmail.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      auth: { method: 'oauth', native: 'xai' },
      subscriptionAccount: { source: 'oauth', identity: 'dashhuang@gmail.com' },
      remoteInvocationEnabled: true,
    });
    const sameAccountConfig = effectiveModelGroupsConfig({ routes: [] }, {
      views: [xaiLocal],
      remote: new Map([['mac-mini', [xaiMiniSame]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(sameAccountConfig.sourceRoutes?.find((r) => r.id === 'auto:xai')).toBeUndefined();

    // 本机禁用后仅剩远端 1 个来源，同样不建合并路由。
    const localSuspended = effectiveModelGroupsConfig({ routes: [] }, {
      views: [{ ...xaiLocal, suspended: true }],
      remote: new Map([['mac-mini', [xaiMiniSame]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(localSuspended.sourceRoutes?.find((r) => r.id === 'auto:xai')).toBeUndefined();

    // 另一台电脑是不同邮箱，或好友分享（无 subscriptionAccount），仍自动合并为 2 个来源。
    const xaiMiniOther = view('xai-work', 'xAI · work@xd.com', 'pi', ['grok-4.7'], {
      logoKind: 'xai',
      auth: { method: 'oauth', native: 'xai' },
      subscriptionAccount: { source: 'oauth', identity: 'work@xd.com' },
      remoteInvocationEnabled: true,
    });
    const diffAccountConfig = effectiveModelGroupsConfig({ routes: [] }, {
      views: [xaiLocal],
      remote: new Map([['mac-mini', [xaiMiniOther]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(diffAccountConfig.sourceRoutes?.find((r) => r.id === 'auto:xai')).toMatchObject({
      name: 'xAI',
      sources: [{ providerId: 'xai-local' }, { providerId: 'xai-work', agentDeviceId: 'mac-mini' }],
    });
  });

  // 2026-12-02 用户裁决（PR #14390）：Antigravity 等插件执行引擎在本机登录多个账号时，与 Anthropic / OpenAI 一样
  // 自动拆平合成一条 `auto:antigravity` 合并路由，逐个账号支持开关/排序/权重/暂停与按账号模型子集；仅 1 个账号时不合成。
  // Tier: unit。
  it('flattens a multi-account local plugin engine into an automatic source route with per-account controls', () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agy = {
      key: '_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      providerId: agyProviderId,
      name: 'Antigravity',
      availability: { state: 'available' as const },
      models: [
        { id: 'claude-opus-5', displayName: 'Claude Opus 5' },
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };
    const accounts = [
      { id: 'a1', label: 'a1@example.test', usable: true },
      { id: 'a2', label: 'a2@example.test', usable: true, supportedModelIds: new Set(['gemini-4-neon']) },
      { id: 'a3', label: 'a3@example.test', usable: true },
      { id: 'paused', label: 'paused@example.test', paused: true, usable: true },
    ];
    const stored: ModelGroupsConfig = {
      routes: [],
      autoStrategy: { 'auto:antigravity': 'weighted' },
      autoSources: {
        'auto:antigravity': [
          { providerId: agyProviderId, accountId: 'a3', weight: 4 },
          { providerId: agyProviderId, accountId: 'a1', off: true },
        ],
      },
    };
    const config = effectiveModelGroupsConfig(stored, {
      views: [OTHER],
      pluginEngines: [agy],
      localAccounts: new Map([[agyProviderId, accounts]]),
      agents: AGENTS,
      available: () => true,
    });
    const agyRoute = config.sourceRoutes?.find((r) => r.id === 'auto:antigravity');
    expect(agyRoute).toEqual({
      id: 'auto:antigravity',
      name: 'Antigravity',
      strategy: 'weighted',
      auto: true,
      sources: [
        { providerId: agyProviderId, accountId: 'a3', weight: 4 },
        { providerId: agyProviderId, accountId: 'a1', off: true },
        { providerId: agyProviderId, accountId: 'a2' },
      ],
    });
    const agyChildren = childrenOf(config, 'auto:antigravity');
    const opus = agyChildren.find((r) => r.candidates[0]?.model === 'claude-opus-5')!;
    const gemini = agyChildren.find((r) => r.candidates[0]?.model === 'gemini-4-neon')!;
    // a2 仅支持 gemini-4-neon，不出现在 claude-opus-5；a1 带 off: true；a3 带 weight: 4。
    expect(opus.candidates).toEqual([
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a3', model: 'claude-opus-5', weight: 4 },
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a1', model: 'claude-opus-5', off: true },
    ]);
    expect(gemini.candidates).toEqual([
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a3', model: 'gemini-4-neon', weight: 4 },
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a1', model: 'gemini-4-neon', off: true },
      { agentKind: 'acp', providerId: agyProviderId, accountId: 'a2', model: 'gemini-4-neon' },
    ]);
    // 借调到 Anthropic 的同名模型仍然保留。
    expect(config.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
      { providerId: 'anthropic' },
      { providerId: agyProviderId, sameModelsOnly: true },
    ]);
    // 只有 1 个账号且无远端时，不自动合成 auto:antigravity。
    const singleAccount = effectiveModelGroupsConfig({ routes: [] }, {
      views: [OTHER],
      pluginEngines: [agy],
      localAccounts: new Map([[agyProviderId, [accounts[0]!]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(singleAccount.sourceRoutes?.find((r) => r.id === 'auto:antigravity')).toBeUndefined();
  });

  /*
   * 测试价值
   * - 生产入口与可观察结果：effectiveModelGroupsConfig 对本机插件引擎账号池全暂停、空池(账号已全部拿出为独立连接)、
   *   手动路由点名已暂停/已移除槽位或整池，以及跨品牌同名模型借调(engineOffers)的合成与展开结果。
   * - Bug／规则依据：2026-12-02 用户反馈(单账号 Antigravity-HH 已暂停仍被智能路由选中导致 AGENT_NOT_READY)；
   *   model-groups.md §3.5 与 subscription-account-pools.md「插件引擎的账号」(暂停账号或空池不作为可用来源，已选路由
   *   在 forSelected 下按原展开 ID 接替到健康的远端成员；暂停账号独占的模型不得借调给别家品牌路由)。
   * - 现有覆盖缺口：此前仅测多账号部分暂停，未测单号暂停+远端接替、多号全暂停、移出后空根池([])、手动路由暂停槽位与借调过滤。
   * - 最小失败输入：本机 Antigravity 唯一 default 槽位 paused: true + 远端 Antigravity 健康；暂停槽位独占 claude-opus-5。
   * - tier：unit(纯函数目录合成与展开)。
   */
  it('skips paused or emptied local plugin engine account pools while keeping selected-route failover to remote', async () => {
    const agyProviderId = 'acp-plugin:_root__cindy-antigravity-acp:agy';
    const agyLocal = {
      key: '_root__cindy-antigravity-acp:agy',
      ghostId: '_root__cindy-antigravity-acp',
      harnessId: 'agy',
      providerId: agyProviderId,
      name: 'Antigravity-HH',
      availability: { state: 'available' as const },
      models: [
        { id: 'claude-opus-5', displayName: 'Claude Opus 5' },
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'ask' as const,
      defaultModelAllowed: true,
    };
    const agyRemote = {
      ...agyLocal,
      name: 'Antigravity_新加坡云',
      remoteUse: { supported: true, enabled: true, shareSupported: true },
    };

    // 1. 本机双成员正常时，记录合并展开后的子路由 ID。
    const bothHealthy = effectiveModelGroupsConfig({ routes: [] }, {
      views: [OTHER],
      pluginEngines: [agyLocal],
      localAccounts: new Map([[agyProviderId, [{ id: 'default', label: 'hh@example.test', paused: false, usable: true }]]]),
      remotePluginEngines: new Map([['cloud-sg', [agyRemote]]]),
      agents: AGENTS,
      available: () => true,
    });
    const geminiId = childrenOf(bothHealthy, 'auto:antigravity').find((r) => r.name === 'Gemini 4 Neon')!.id;
    expect(geminiId).toBeTruthy();

    // 2. 本机唯一账号暂停：新任务不再列出 auto:antigravity；auto:anthropic 里也只剩远端借调成员、不再包含已暂停的本机引擎；
    //    且已绑定该路由的任务(forSelected: true)沿原展开 ID 直接接替到远端 Antigravity_新加坡云。
    const singlePausedCatalog = {
      views: [OTHER],
      pluginEngines: [agyLocal],
      localAccounts: new Map([[agyProviderId, [{ id: 'default', label: 'hh@example.test', paused: true, usable: false }]]]),
      remotePluginEngines: new Map([['cloud-sg', [agyRemote]]]),
      agents: AGENTS,
      available: () => true,
    };
    const singlePausedPublic = effectiveModelGroupsConfig({ routes: [] }, singlePausedCatalog);
    expect(singlePausedPublic.sourceRoutes?.find((r) => r.id === 'auto:antigravity')).toBeUndefined();
    expect(singlePausedPublic.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
      { providerId: 'anthropic' },
      { providerId: agyProviderId, agentDeviceId: 'cloud-sg', sameModelsOnly: true },
    ]);

    const singlePausedForSelected = effectiveModelGroupsConfig({ routes: [] }, singlePausedCatalog, { forSelected: true });
    const keptGemini = singlePausedForSelected.routes.find((r) => r.id === geminiId);
    expect(keptGemini).toMatchObject({
      id: geminiId,
      hidden: true,
      candidates: [{ agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' }],
    });

    // 3. 本机多账号全部暂停，或账号已全部移出成空根池([])：本机均不参选，已绑定路由照样切去远端。
    for (const pool of [
      [
        { id: 'a1', label: 'a1@example.test', paused: true, usable: false },
        { id: 'a2', label: 'a2@example.test', paused: true, usable: false },
      ],
      [],
    ]) {
      const cfg = effectiveModelGroupsConfig({ routes: [] }, {
        ...singlePausedCatalog,
        localAccounts: new Map([[agyProviderId, pool]]),
      }, { forSelected: true });
      expect(cfg.sourceRoutes?.find((r) => r.id === 'auto:antigravity')).toBeUndefined();
      expect(cfg.routes.find((r) => r.id === geminiId)?.candidates).toEqual([
        { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
      ]);
    }

    // 4. 活号只提供 gemini-4-neon、暂停号才提供 claude-opus-5 时，不得凭暂停号把 Antigravity 错借调进 auto:anthropic。
    const splitModelsConfig = effectiveModelGroupsConfig({ routes: [] }, {
      views: [OTHER],
      pluginEngines: [agyLocal],
      localAccounts: new Map([[agyProviderId, [
        { id: 'active-gemini', label: 'g@example.test', paused: false, usable: true, supportedModelIds: new Set(['gemini-4-neon']) },
        { id: 'paused-claude', label: 'c@example.test', paused: true, usable: false, supportedModelIds: new Set(['claude-opus-5']) },
      ]]]),
      agents: AGENTS,
      available: () => true,
    });
    expect(splitModelsConfig.sourceRoutes?.find((r) => r.id === 'auto:anthropic')).toBeUndefined();

    // 5. 手动供应商路由里点名的已暂停/已移除账号槽位或全暂停整池候选被跳过(设置里的 sources 原样保留，不退回整引擎)。
    const manualStored: ModelGroupsConfig = {
      routes: [],
      sourceRoutes: [{
        id: 'manual-agy',
        name: 'My Agy',
        strategy: 'order',
        sources: [
          { providerId: agyProviderId, accountId: 'paused-slot', weight: 3 },
          { providerId: agyProviderId, accountId: 'removed-slot' },
          { providerId: agyProviderId },
          { providerId: agyProviderId, agentDeviceId: 'cloud-sg' },
        ],
      }],
    };
    const manualConfig = effectiveModelGroupsConfig(manualStored, singlePausedCatalog);
    expect(manualConfig.sourceRoutes?.find((r) => r.id === 'manual-agy')?.sources).toEqual(manualStored.sourceRoutes![0]!.sources);
    const manualGemini = childrenOf(manualConfig, 'manual-agy').find((r) => r.name === 'Gemini 4 Neon');
    expect(manualGemini?.candidates).toEqual([
      { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
    ]);

    // 6. 发前评估闭环(evaluateModelGroupBeforeSend)：已绑定合并路由的本机单账号插件会话，在本机账号暂停后
    //    经 forSelected 保留的隐藏子路由触发 preflight-unavailable 切去远端一次，且 autoSwitch=false 或远端无该模型时不切。
    const turnResolverFor = (cfg: ModelGroupsConfig, remoteEngines = [agyRemote]) => createModelGroupResolver({
      config: () => cfg,
      recordDecision: () => undefined,
      views: async () => [OTHER],
      pluginEngines: () => [agyLocal],
      localPluginEngineAvailable: () => false,
      remoteInvocable: () => true,
      agents: () => AGENTS,
      harnessInstalled: async () => true,
      quotaWindows: async () => new Map(),
      runningSourceCounts: () => new Map(),
      locations: async () => ({ status: 'complete', locations: [{ kind: 'remote-device', agentDeviceId: 'cloud-sg', name: '新加坡云' }] }),
      remoteViews: async () => ({ stale: false, views: [] }),
      remotePluginEngines: async () => remoteEngines,
      scope: () => 'owner-a',
      now: () => 1_000_000,
    });
    const boundLocalKey = modelGroupCandidateKey({ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' });
    const turnResolver = turnResolverFor(singlePausedForSelected);
    const switched = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => singlePausedForSelected,
        candidateFacts: (r, ctx, opts) => turnResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy',
      {
        source: 'user',
        agentKind: 'acp',
        providerId: agyProviderId,
        model: 'gemini-4-neon',
        sdkSessionId: 'native-1',
        lastTurnEndedAt: 950_000,
      },
    );
    expect(switched).toMatchObject({
      action: 'switch',
      cause: 'preflight-unavailable',
      selection: { type: 'route', id: geminiId },
      target: { agentKind: 'acp', providerId: agyProviderId, agentDeviceId: 'cloud-sg', model: 'gemini-4-neon' },
      crossLocation: true,
    });

    // 切到远端后下一轮保持在远端，不反复横跳。
    const boundRemoteKey = modelGroupCandidateKey({
      agentKind: 'acp',
      providerId: agyProviderId,
      agentDeviceId: 'cloud-sg',
      model: 'gemini-4-neon',
    });
    const settledAfterSwitch = await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundRemoteKey, at: 1_000_000 }),
        config: () => singlePausedForSelected,
        candidateFacts: (r, ctx, opts) => turnResolver.candidateFacts(r, ctx, opts),
        now: () => 1_001_000,
      },
      'sess-agy',
      {
        source: 'user',
        agentKind: 'acp',
        providerId: agyProviderId,
        agentDeviceId: 'cloud-sg',
        model: 'gemini-4-neon',
        sdkSessionId: 'native-sg-1',
        lastTurnEndedAt: 1_000_500,
      },
    );
    expect(settledAfterSwitch).toEqual({ action: 'keep', reason: 'cache-warm' });

    // autoSwitch 关掉时发前保持原来源；远端也不提供该模型时 route-missing 保持原来源。
    const autoOffForSelected = effectiveModelGroupsConfig(
      { routes: [], autoSwitchOff: ['auto:antigravity'] },
      singlePausedCatalog,
      { forSelected: true },
    );
    const autoOffResolver = turnResolverFor(autoOffForSelected);
    expect(await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => autoOffForSelected,
        candidateFacts: (r, ctx, opts) => autoOffResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy',
      { source: 'user', agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
    )).toEqual({ action: 'keep', reason: 'auto-switch-off' });

    const remoteMissingModel = { ...agyRemote, models: [{ id: 'claude-opus-5', displayName: 'Claude Opus 5' }] };
    const noAlternativeCfg = effectiveModelGroupsConfig({ routes: [] }, {
      ...singlePausedCatalog,
      remotePluginEngines: new Map([['cloud-sg', [remoteMissingModel]]]),
    }, { forSelected: true });
    const noAltResolver = turnResolverFor(noAlternativeCfg, [remoteMissingModel]);
    expect(await evaluateModelGroupBeforeSend(
      {
        readBinding: () => ({ selection: { type: 'route', id: geminiId }, pickedKey: boundLocalKey, at: 900_000 }),
        config: () => noAlternativeCfg,
        candidateFacts: (r, ctx, opts) => noAltResolver.candidateFacts(r, ctx, opts),
        now: () => 1_000_000,
      },
      'sess-agy',
      { source: 'user', agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
    )).toEqual({ action: 'keep', reason: 'route-missing' });
  });
});

// Unit: current placement must not add old connection names alongside the
// real slots. Preserve the per-account controls introduced by #13658.
it.each(['subscription', 'mixed'] as const)('lists each real %s account once and restores a detached connection', kind => {
  const aliases = [view('old-openai', 'Old subscription', 'codex', ['gpt-6-luna'], { logoKind: 'openai', subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai' }),
    ...(kind === 'mixed' ? [view('old-key', 'Old Key', 'codex', ['gpt-6-luna'], { logoKind: 'openai', subscriptionPoolAlias: true, subscriptionPoolTarget: 'openai' })] : [])];
  const accounts = [{ id: 'default', label: 'Native A', usable: true }, { id: 'second', label: 'Native B', usable: true },
    ...(kind === 'mixed' ? [{ id: 'key-member', label: 'Key', usable: true }] : [])];
  const selected = accounts.map((account, index) => ({ providerId: 'openai', accountId: account.id, ...(index ? { weight: 7 } : { off: true as const }) }));
  const stored: ModelGroupsConfig = { routes: [], autoSources: { 'auto:openai': [...selected, ...aliases.map(alias => ({ providerId: alias.id }))] } };
  const read = (old: ProviderView[], local = accounts) => effectiveModelGroupsConfig(stored, {
    views: [SUBSCRIPTION, ...old], agents: AGENTS, available: () => true, localAccounts: new Map([['openai', local]]),
  });
  const merged = read(aliases);
  expect(merged.sourceRoutes?.find(route => route.auto)?.sources).toEqual(selected);
  const shared = childrenOf(merged, 'auto:openai').find(route => route.name === 'GPT-6-LUNA')!;
  expect(shared.candidates.map(({ providerId, accountId, off, weight }) => ({ providerId, accountId, ...(off ? { off } : {}), ...(weight ? { weight } : {}) }))).toEqual(selected);
  const split = read(aliases.map(alias => ({ ...alias, subscriptionPoolAlias: undefined, subscriptionPoolTarget: undefined })), accounts.slice(0, 1));
  expect(split.sourceRoutes?.find(route => route.auto)?.sources.some(source => source.providerId === aliases[0].id)).toBe(true);
});

// 回归(独立审查 P1 #3)：整供应商旧记录里的 tier 覆盖在账号池拆平时只继承给订阅账号，并入的独立 API Key 保留自己的默认档。
it('does not inherit whole-provider tier overrides onto merged pay-as-you-go API key pool accounts', () => {
  const localOpenAi = view('openai', 'OpenAI', 'codex', ['gpt-6-luna'], { subscriptionAccountKeys: ['acct-a'] });
  const localAccounts = new Map([['openai', [
    { id: 'default', label: 'first@example.com', accountKey: 'acct-a', usable: true },
    { id: 'key-member', label: 'API Key', apiConnectionId: 'openai-api', usable: true },
  ]]]);
  const autoConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: { 'auto:openai': [{ providerId: 'openai', tier: 'primary' }] },
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: AGENTS,
    available: () => true,
  });
  expect(autoConfig.sourceRoutes?.find((r) => r.id === 'auto:openai')?.sources).toEqual([
    { providerId: 'openai', accountId: 'default', tier: 'primary' },
    { providerId: 'openai', accountId: 'key-member' },
  ]);

  const manualConfig = effectiveModelGroupsConfig({
    routes: [],
    sourceRoutes: [{
      id: 'manual-openai', name: 'Manual OpenAI', strategy: 'expiring',
      sources: [{ providerId: 'openai', tier: 'primary' }],
    }],
  }, {
    views: [localOpenAi],
    localAccounts,
    agents: AGENTS,
    available: () => true,
  });
  expect(manualConfig.sourceRoutes?.find((r) => r.id === 'manual-openai')?.sources).toEqual([
    { providerId: 'openai', accountId: 'default', tier: 'primary' },
    { providerId: 'openai', accountId: 'key-member' },
  ]);
});

// 回归（#15255）：Anthropic 账号池不产出工作区级 subscriptionAccountKeys（subscription-account-pools.md）；
// 两台同账号在线设备均提供相同 Claude 模型且任一侧为缺完整账号键的 Anthropic 订阅池时，
// buildAutoSourceRoutes 不得经 listedSourceFolds 退化为按供应商 ID（"anthropic" === "anthropic"）提前剔除远端设备。
// 生产入口：effectiveModelGroupsConfig + pickModelGroupCandidate。
// 覆盖缺口：此前多机账号池去重用例均使用带 subscriptionAccountKeys 的 OpenAI，未覆盖生产端无 accountKey 的 Anthropic 池。
// 最小失败输入：本机 Anthropic 池 {1,2}（无 accountKey）+ 远端 B 同模型 Anthropic 池 {1,2,3}（无 subscriptionAccountKeys）。Tier: unit。
it('keeps remote Anthropic pool devices in auto:anthropic when subscriptionAccountKeys are absent and routes to/away from B per toggle', () => {
  const models = ['claude-sonnet-4-6', 'claude-opus-4-6'];
  const claudeView = (extra: Record<string, unknown> = {}) => view('anthropic', 'Anthropic', 'claude-code', models, {
    auth: { method: 'oauth', native: 'claude' },
    logoKind: 'anthropic',
    ...extra,
  });
  const localPoolA = claudeView({ subscriptionAccountPool: 'anthropic' });
  const remotePoolB = claudeView({
    subscriptionAccountPool: 'anthropic',
    remoteInvocationEnabled: true,
    subscriptionAccount: { source: 'local', identity: 'acc1@example.test' },
  });
  const localAccountsA = new Map([['anthropic', [
    { id: 'default', label: 'acc1@example.test', usable: true },
    { id: 'acc-2', label: 'acc2@example.test', usable: true },
  ]]]);
  const catalogA = {
    views: [localPoolA],
    localAccounts: localAccountsA,
    agents: AGENTS,
    remote: new Map([['device-b', [remotePoolB]]]),
    available: () => true,
  };

  // 1. A 的「可用的来源」保留两个本机账号和一行 B 的 Anthropic。
  const configA = effectiveModelGroupsConfig({ routes: [] }, catalogA);
  expect(configA.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', accountId: 'default' },
    { providerId: 'anthropic', accountId: 'acc-2' },
    { providerId: 'anthropic', agentDeviceId: 'device-b' },
  ]);
  const sonnetDefault = childrenOf(configA, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  expect(sonnetDefault.candidates.map((c) => [c.providerId, c.accountId ?? null, c.agentDeviceId ?? null])).toEqual([
    ['anthropic', 'default', null],
    ['anthropic', 'acc-2', null],
    ['anthropic', null, 'device-b'],
  ]);

  // 2. 同一模型展开后，仅启用 B 时能选中 B；关闭 B 后不再选中它。
  const factsOf = (candidates: readonly ModelGroupCandidate[]) => candidates.map((candidate) => ({
    candidate,
    available: true,
    modelName: candidate.model,
    sourceName: candidate.agentDeviceId ? 'Anthropic · device-b' : 'Anthropic',
    windows: [],
  }));
  const onlyBConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:anthropic': [
        { providerId: 'anthropic', accountId: 'default', off: true },
        { providerId: 'anthropic', accountId: 'acc-2', off: true },
        { providerId: 'anthropic', agentDeviceId: 'device-b' },
      ],
    },
  }, catalogA);
  const sonnetOnlyB = childrenOf(onlyBConfig, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  const pickedB = pickModelGroupCandidate(sonnetOnlyB, factsOf(sonnetOnlyB.candidates), { now: 1_000_000 });
  expect(pickedB.index).not.toBeNull();
  expect(sonnetOnlyB.candidates[pickedB.index!]).toMatchObject({ providerId: 'anthropic', agentDeviceId: 'device-b' });

  const bOffConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:anthropic': [
        { providerId: 'anthropic', accountId: 'default' },
        { providerId: 'anthropic', accountId: 'acc-2', off: true },
        { providerId: 'anthropic', agentDeviceId: 'device-b', off: true },
      ],
    },
  }, catalogA);
  const sonnetBOff = childrenOf(bOffConfig, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  const pickedWithoutB = pickModelGroupCandidate(sonnetBOff, factsOf(sonnetBOff.candidates), { now: 1_000_000 });
  expect(pickedWithoutB.index).not.toBeNull();
  expect(sonnetBOff.candidates[pickedWithoutB.index!]).toMatchObject({ providerId: 'anthropic', accountId: 'default' });
  expect(sonnetBOff.candidates[pickedWithoutB.index!]?.agentDeviceId).toBeUndefined();

  const allOffConfig = effectiveModelGroupsConfig({
    routes: [],
    autoSources: {
      'auto:anthropic': [
        { providerId: 'anthropic', accountId: 'default', off: true },
        { providerId: 'anthropic', accountId: 'acc-2', off: true },
        { providerId: 'anthropic', agentDeviceId: 'device-b', off: true },
      ],
    },
  }, catalogA);
  const sonnetAllOff = childrenOf(allOffConfig, 'auto:anthropic').find((r) => r.parent?.model === 'claude-sonnet-4-6')!;
  const pickedNone = pickModelGroupCandidate(sonnetAllOff, factsOf(sonnetAllOff.candidates), { now: 1_000_000 });
  expect(pickedNone.index).toBeNull();

  // 3. 任一侧为缺账号键的 Anthropic 订阅池时（单账号本机 + 多账号远端 / 多账号本机 + 单账号内置远端 / 无本机 + 多台远端池），都不因 ID 相同误折。
  const singleLocalVsRemotePool = effectiveModelGroupsConfig({ routes: [] }, {
    views: [claudeView()],
    agents: AGENTS,
    remote: new Map([['device-b', [remotePoolB]]]),
    available: () => true,
  });
  expect(singleLocalVsRemotePool.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic' },
    { providerId: 'anthropic', agentDeviceId: 'device-b' },
  ]);

  const remoteSingleOtherEmail = claudeView({
    remoteInvocationEnabled: true,
    subscriptionAccount: { source: 'local', identity: 'acc4@example.test' },
  });
  const localPoolVsSingleRemote = effectiveModelGroupsConfig({ routes: [] }, {
    views: [localPoolA],
    localAccounts: localAccountsA,
    agents: AGENTS,
    remote: new Map([['device-c', [remoteSingleOtherEmail]]]),
    available: () => true,
  });
  expect(localPoolVsSingleRemote.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', accountId: 'default' },
    { providerId: 'anthropic', accountId: 'acc-2' },
    { providerId: 'anthropic', agentDeviceId: 'device-c' },
  ]);

  const twoRemotePools = effectiveModelGroupsConfig({ routes: [] }, {
    views: [],
    agents: AGENTS,
    remote: new Map([['device-b', [remotePoolB]], ['device-c', [remotePoolB]]]),
    available: () => true,
  });
  expect(twoRemotePools.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', agentDeviceId: 'device-b' },
    { providerId: 'anthropic', agentDeviceId: 'device-c' },
  ]);

  // 4. 对照（#13495）：若未来能核实完整 subscriptionAccountKeys 且 B 上未停用的本机账号完全覆盖 A，反向仍照常收起 A。
  const verifiedLocalB = claudeView({
    subscriptionAccountPool: 'anthropic',
    subscriptionAccountKeys: ['c1', 'c2', 'c3'],
  });
  const verifiedRemoteA = claudeView({
    subscriptionAccountPool: 'anthropic',
    subscriptionAccountKeys: ['c1', 'c2'],
    remoteInvocationEnabled: true,
  });
  const verifiedCoveredOnB = effectiveModelGroupsConfig({ routes: [] }, {
    views: [verifiedLocalB],
    localAccounts: new Map([['anthropic', [
      { id: 'default', label: 'acc1@example.test', accountKey: 'c1', usable: true },
      { id: 'acc-2', label: 'acc2@example.test', accountKey: 'c2', usable: true },
      { id: 'acc-3', label: 'acc3@example.test', accountKey: 'c3', usable: true },
    ]]]),
    agents: AGENTS,
    remote: new Map([['device-a', [verifiedRemoteA]]]),
    available: () => true,
  });
  expect(verifiedCoveredOnB.sourceRoutes?.find((r) => r.id === 'auto:anthropic')?.sources).toEqual([
    { providerId: 'anthropic', accountId: 'default' },
    { providerId: 'anthropic', accountId: 'acc-2' },
    { providerId: 'anthropic', accountId: 'acc-3' },
  ]);
});
