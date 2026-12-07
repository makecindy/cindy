/**
 * 测试价值
 * - 生产入口与可观察结果：withSourceRouteProviders(选模型面板列哪些供应商、点一行交出去的是谁)与
 *   implicitSourceRouteSelection(发送时这次任务经不经路由)。
 * - 规则依据：2026-11-30 用户裁决(取代 2026-11-24「成员不再单列」)——合并后的路由收在「智能路由」那一格里，成员照常
 *   各占一格；在成员自己那一格里选是只用这一家，升级前只记了成员的选择照旧算作交给路由。
 * - 现有覆盖缺口：界面夹具 model-selector-source-routes 走的是点选的路径；草稿里原本就直接选着某个成员
 *   (升级前的草稿、最近、收藏)时既不经过点选，也没有别的测试覆盖。
 * - 最小失败输入：草稿直接选着成员的模型、没记路由——面板把它显示在合并条目下，发送却固定用那个成员；
 *   草稿选着成员自己才有的写法时，那个成员从面板里消失。
 * - tier：unit，纯函数。
 * - 实测耗时：单独运行不到 1 秒（pnpm exec vitest run src/renderer/features/model-groups/__tests__/sourceRouteProviders.test.ts）。
 */
import { describe, expect, it, vi } from 'vitest';
import type { AgentKind, ProviderView } from '@cindy/model-providers';

import { visiblePluginEngineChoices, type PluginEngineChoice } from '@/lib/pluginEngineSelection';
import { resolvePluginEngineFavorite } from '@/lib/pluginEngineFavorites';
import type { ModelGroupsConfig } from '../../../../shared/modelGroups';
import { accountsRouteOf, refreshModelGroups, saveModelGroups } from '../modelGroupsClient';
import {
  attachedSourceRouteForPluginEngine,
  filterRemoteDeviceModelGroupsConfig,
  implicitSourceRouteSelection,
  resolveDraftPluginSourceRoute,
  sourceRouteMembersShow,
  sourceRouteRowMember,
  userDefinedModelGroupRoutes,
  withSourceRoutePluginEngines,
  withSourceRouteProviders,
} from '../sourceRouteProviders';
import {
  buildPanelModelGroups,
  resolveModelSelectorDeviceGroups,
  resolveModelSelectorRoutingMode,
  resolveModelSelectorTriggerRouting,
  resolveStoredPluginEngineAlias,
  resolveStoredPluginEngineIdentity,
  resolveStoredSourceRouteIdentity,
} from '../../../components/new-chat/modelSelectorSmartRouting';

const provider = (id: string, modelIds: string[]) => ({
  id, name: id, source: 'builtin', agents: ['codex'], auth: { method: 'api-key' }, connected: true, routing: { codex: {} },
  models: { codex: modelIds.map((modelId) => ({ id: modelId, name: modelId, efforts: [] })) },
}) as unknown as ProviderView;

const PROVIDERS = [provider('xd', ['gpt-5.5']), provider('openai', ['gpt-6-luna']), provider('byok-1', ['byok/gpt-6-luna', 'byok/only-here'])];
const config = (hidden = false): ModelGroupsConfig => ({
  sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, ...(hidden ? { hidden: true as const } : {}),
    sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }] }],
  routes: [{ id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' },
    ...(hidden ? { hidden: true as const } : {}),
    candidates: [
      { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
      { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6-luna' },
    ] }],
});

describe('provider routes in the model picker', () => {
  it('lists one merged entry in the first member\'s place and maps a chosen row to a real member and its route', () => {
    const listed = withSourceRouteProviders(PROVIDERS, config());
    // 合并后的条目排在前面(面板把它收进「智能路由」那一格)，成员照常各占一格。
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.hit('sroute:auto:openai', 'gpt-6-luna')).toMatchObject({ route: { id: 'src:luna' }, candidate: { providerId: 'openai', model: 'gpt-6-luna' } });
    expect(listed.hit('xd', 'gpt-5.5')).toBeNull();
    // 成员自己那一格里的行不是路由的行：点它交出去的就是这个成员。
    expect(listed.hit('openai', 'gpt-6-luna')).toBeNull();
    // 只记着一个成员的选择留在成员自己那一格；选着那条路由才显示成合并后的条目。
    expect(listed.shownAs('openai')).toBeNull();
    expect(listed.shownAs(null, 'src:luna')).toBe('sroute:auto:openai');
  });

  // 升级前存下的收藏、最近只记了成员：它们照旧算作交给路由，靠 mergedOf 找回合并后的那一行(成员写法不同的也对上)。
  // 失效后果：老用户的收藏升级后悄悄变成只用一个成员、出问题不再换来源。最小输入：两个成员、其中一个带自己的前缀。
  it('finds the merged row for a stored member selection, including a member with its own model prefix', () => {
    const listed = withSourceRouteProviders(PROVIDERS, config());
    expect(listed.mergedOf('openai', 'gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
    expect(listed.mergedOf('byok-1', 'byok/gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
    expect(listed.mergedOf('xd', 'gpt-5.5')).toBeNull();
  });

  // 2026-11-29 用户裁决：合并路由下显不显示某个模型默认跟着成员的显示开关(有一个参与的成员显示就显示)，用户在路由里
  // 点名显示的(展开出来的那一条带 shown)不再按成员的开关收起；定为不显示的那一条带 hidden，根本不列出来。
  // 失效后果：成员都没显示、用户在路由里打开的模型在面板里仍然看不到；或这条路由下不显示的模型仍被列出来。
  // 最小输入：合并条目下三个模型——跟着成员的、路由里点名显示的、路由里定为不显示的；成员一律不显示。
  it('follows the members\' display switches for a merged model unless the user set it on the route', () => {
    const openai = provider('openai', ['gpt-6-luna', 'gpt-pinned', 'gpt-off']);
    const base = config();
    const child = (id: string, model: string, extra: object) => ({ id, name: model, strategy: 'expiring' as const,
      parent: { id: 'auto:openai', name: 'OpenAI', model }, candidates: [{ agentKind: 'codex' as const, providerId: 'openai', model }], ...extra });
    const listed = withSourceRouteProviders([openai, PROVIDERS[2]], {
      ...base, routes: [...base.routes, child('src:pinned', 'gpt-pinned', { shown: true }), child('src:off', 'gpt-off', { hidden: true })],
    });
    expect(listed.providers[0].models?.codex?.map((model) => model.id)).toEqual(['gpt-6-luna', 'gpt-pinned']);
    const memberShows = vi.fn(() => false);
    expect(listed.isModelVisible('sroute:auto:openai', 'gpt-6-luna', 'codex', memberShows)).toBe(false);
    expect(listed.isModelVisible('sroute:auto:openai', 'gpt-pinned', 'codex', memberShows)).toBe(true);
    expect(listed.isModelVisible('sroute:auto:openai', 'gpt-6-luna', 'codex', (member) => member.providerId === 'byok-1')).toBe(true);
  });

  // 用户把最后一个模型也设为不显示后，合并后的条目仍在(空的)，成员照常各占一格。
  // 真实入口：桌面模型选择器；此前没有覆盖零可见模型。最小输入：两成员一模型，child.hidden。Tier: unit。
  it('keeps the merged entry, now empty, when every child model is hidden', () => {
    const hidden = { ...config(), routes: config().routes.map((child) => ({ ...child, hidden: true as const })) };
    const listed = withSourceRouteProviders(PROVIDERS, hidden);
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.providers[0]?.models?.codex).toBeUndefined();
    expect(listed.hit('sroute:auto:openai', 'gpt-6-luna')).toBeNull();
  });

  // 2026-11-29 用户裁决：本机供应商的账号按账号进了一条没隐藏的合并路由时，经路由开的任务用哪个账号由路由定，
  // 供应商页不再放选法与账号排序(调了没用)。失效后果：路由隐藏了、账号被取消参与、或只是整个供应商参与时，
  // 供应商页的选法与排序也跟着消失，用户没有地方调。最小输入：一个供应商在路由里各种参与方式。
  it('says a provider\'s accounts are managed by a route only while they join a visible route account by account', () => {
    const route = (sources: object[], hidden = false) => ({ routes: [],
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, ...(hidden ? { hidden: true } : {}), sources }] }) as ModelGroupsConfig;
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a' }, { providerId: 'openai', accountId: 'b', off: true }]), 'openai')?.name).toBe('OpenAI');
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a' }], true), 'openai')).toBeNull();
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a', off: true }]), 'openai')).toBeNull();
    expect(accountsRouteOf(route([{ providerId: 'openai' }, { providerId: 'openai', accountId: 'a', agentDeviceId: 'mac-mini' }]), 'openai')).toBeNull();
    expect(accountsRouteOf(route([{ providerId: 'openai', accountId: 'a' }]), 'anthropic')).toBeNull();
  });

  it('leaves the list alone when the user hid the route', () => {
    expect(withSourceRouteProviders(PROVIDERS, config(true)).providers).toBe(PROVIDERS);
  });

  it('routes a task whose draft points straight at a member, unless the route is hidden or the provider is not a member', () => {
    expect(implicitSourceRouteSelection(config(), { providerId: 'byok-1', model: 'byok/gpt-6-luna' })).toEqual({ type: 'route', id: 'src:luna' });
    expect(implicitSourceRouteSelection(config(), { providerId: 'xd', model: 'gpt-5.5' })).toBeNull();
    expect(implicitSourceRouteSelection(config(true), { providerId: 'openai', model: 'gpt-6-luna' })).toBeNull();
  });

  it('merges local and shared ACP plugin engines into one picker entry and maps picks back to real member + route', () => {
    const localAgy: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' }, reportsUsage: true,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const sharedAgy: PluginEngineChoice = {
      ...localAgy, deviceId: 'share:dash-agy', deviceName: '来自 dash 的分享',
    };
    const otherPlugin: PluginEngineChoice = {
      ...localAgy, key: 'dsh:dsh', providerId: 'acp-plugin:dsh:dsh', name: 'DeepSeek',
    };
    const acpConfig: ModelGroupsConfig = {
      sourceRoutes: [
        {
          id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true,
          sources: [
            { providerId: 'acp-plugin:antigravity:agy' },
            { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' },
          ],
        },
        {
          // 混有内置供应商与插件引擎的手动路由由 withSourceRouteProviders 承载，不重复拼插件格。
          id: 'manual:mixed', name: 'Mixed', strategy: 'order',
          sources: [
            { providerId: 'openai' },
            { providerId: 'acp-plugin:dsh:dsh' },
          ],
        },
      ],
      routes: [
        {
          id: 'src:neon', name: 'Gemini 4 Neon', strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
          ],
        },
        {
          id: 'src:mixed', name: 'Mixed Model', strategy: 'order',
          parent: { id: 'manual:mixed', name: 'Mixed' },
          candidates: [
            { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
            { agentKind: 'acp', providerId: 'acp-plugin:dsh:dsh', model: 'gemini-4-neon' },
          ],
        },
      ],
    };
    const label = (name: string, n: number) => `${name} (${n})`;
    const listed = withSourceRoutePluginEngines([localAgy, sharedAgy, otherPlugin], acpConfig, null, label);
    // 2026-12-02：合并后的插件引擎收进「智能路由」二级菜单，真实成员照常保留在左栏，不再隐藏成员。
    expect(listed.engines.map((e) => e.providerId)).toEqual([
      'sroute:auto:antigravity',
      'acp-plugin:antigravity:agy',
      'acp-plugin:antigravity:agy',
      'acp-plugin:dsh:dsh',
    ]);
    expect(listed.engines[0]?.name).toBe('Antigravity (2)');
    expect(listed.shortName('sroute:auto:antigravity')).toBe('Antigravity');
    expect(listed.engines[0]?.reportsUsage).toBeUndefined();
    expect(listed.hit('sroute:auto:antigravity', 'gemini-4-neon')).toMatchObject({
      route: { id: 'src:neon' },
      candidate: { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
    });
    expect(listed.shownAs('acp-plugin:antigravity:agy', null, 'share:dash-agy')).toBeNull();
    expect(listed.shownAs(null, 'src:neon')).toBe('sroute:auto:antigravity');
    // 多账号本机插件引擎拆平后的 3 个来源：合并条目展示 3 个来源，不重复列出底层引擎。
    const flattenedAgy = withSourceRoutePluginEngines([localAgy], {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'acp-plugin:antigravity:agy', accountId: 'default' },
          { providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-2' },
          { providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-3' },
        ],
      }],
      routes: [{
        id: 'src:neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity', model: 'gemini-4-neon' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'default', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-2', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', accountId: 'acc-3', model: 'gemini-4-neon' },
        ],
      }],
    }, null, label);
    expect(flattenedAgy.engines.map((e) => e.providerId)).toEqual(['sroute:auto:antigravity', 'acp-plugin:antigravity:agy']);
    expect(flattenedAgy.engines[0]?.name).toBe('Antigravity (3)');
    expect(flattenedAgy.shortName('sroute:auto:antigravity')).toBe('Antigravity');
    // 最后一个模型被隐藏时仍保留合并条目(空)，成员照旧保留。Tier: unit。
    const hidden = withSourceRoutePluginEngines([localAgy, sharedAgy, otherPlugin], {
      ...acpConfig, routes: acpConfig.routes.map((child) => child.id === 'src:neon' ? { ...child, hidden: true } : child),
    });
    expect(hidden.engines.map((engine) => engine.providerId)).toEqual([
      'sroute:auto:antigravity',
      'acp-plugin:antigravity:agy',
      'acp-plugin:antigravity:agy',
      'acp-plugin:dsh:dsh',
    ]);
    expect(hidden.hit('sroute:auto:antigravity', 'gemini-4-neon')).toBeNull();
  });

  it('keeps a merged ACP route visible and selectable when the first member is unavailable or suspended while another member is available', () => {
    const unavailableFirst: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'unavailable', reason: 'not-signed-in' }, suspended: true,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const availableSecond: PluginEngineChoice = {
      ...unavailableFirst,
      availability: { state: 'available' },
      suspended: undefined,
      deviceId: 'share:dash-agy',
      deviceName: '来自 dash 的分享',
    };
    const acpConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'manual:agy', name: 'Antigravity Pool', strategy: 'order',
        sources: [
          { providerId: 'acp-plugin:antigravity:agy' },
          { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' },
        ],
      }],
      routes: [{
        id: 'src:neon', name: 'Gemini 4 Neon', strategy: 'order',
        parent: { id: 'manual:agy', name: 'Antigravity Pool' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
        ],
      }],
    };
    const partial = withSourceRoutePluginEngines([unavailableFirst, availableSecond], acpConfig);
    expect(partial.engines[0]?.availability.state).toBe('available');
    expect(visiblePluginEngineChoices(partial.engines).map((e) => e.providerId)).toEqual([
      'sroute:manual:agy',
      'acp-plugin:antigravity:agy',
    ]);
    expect(partial.hit('sroute:manual:agy', 'gemini-4-neon')?.candidate).toMatchObject({
      agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy',
    });

    const bothDown = withSourceRoutePluginEngines(
      [unavailableFirst, { ...availableSecond, availability: { state: 'unavailable' } }],
      acpConfig,
    );
    expect(bothDown.engines[0]?.availability.state).toBe('unavailable');
    expect(visiblePluginEngineChoices(bothDown.engines)).toEqual([]);
  });

  // 2026-11-29 用户裁决：别家的插件引擎(Antigravity)里同名的模型自动算作这一家合并路由的来源，但它只并那几个模型，
  // 自己别的模型(Gemini)还要在它那一格里选。依据 docs/product-rules/model-groups.md §3.5「别家引擎里同名的模型」。
  // 覆盖缺口：此前路由里的来源要么整个并进去、要么被取消参与，没有「只并同名模型」这一种。
  // 失效后果：Antigravity 从选择器里消失(Gemini 选不到)；在 Antigravity 那一格里点 GPT，任务却被悄悄改走 OpenAI 路由。
  // 最小输入：OpenAI 路由 = 一个 OpenAI 连接 + 一个只并同名模型的插件引擎，OpenAI 连接参与或被取消参与两种。
  it('keeps a plugin engine that only lends its same-named models listed on its own', () => {
    const AGY = 'acp-plugin:antigravity:agy';
    const engine: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: AGY, ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' }, reportsUsage: true,
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon' }, { id: 'gpt-6-luna', displayName: 'GPT-6 Luna' }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const lent = (openAiOff = false): ModelGroupsConfig => ({
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [{ providerId: 'openai', ...(openAiOff ? { off: true } : {}) }, { providerId: AGY, sameModelsOnly: true }] }],
      routes: [{ id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring', parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', ...(openAiOff ? { off: true } : {}) },
          { agentKind: 'acp', providerId: AGY, model: 'gpt-6-luna' },
        ] }],
    });
    const listed = withSourceRouteProviders(PROVIDERS, lent(), undefined, (name, members) => `${name} · ${members}`);
    // OpenAI 并进合并条目，来源数把引擎也算上；引擎那一格照旧在。
    expect(listed.providers.map((item) => [item.id, item.name])).toEqual([['sroute:auto:openai', 'OpenAI · 2'], ['xd', 'xd'], ['openai', 'openai'], ['byok-1', 'byok-1']]);
    expect(withSourceRoutePluginEngines([engine], lent()).engines.map((item) => item.providerId)).toEqual([AGY]);
    // 这一家自己的成员被取消参与后，路由里只剩引擎：也不把引擎拼成合并条目。
    expect(withSourceRoutePluginEngines([engine], lent(true)).engines.map((item) => item.providerId)).toEqual([AGY]);
    // 在引擎那一格里选的就是它自己；这一家自己的成员照旧经路由。
    expect(implicitSourceRouteSelection(lent(), { providerId: AGY, model: 'gpt-6-luna' })).toBeNull();
    expect(implicitSourceRouteSelection(lent(), { providerId: 'openai', model: 'gpt-6-luna' })).toEqual({ type: 'route', id: 'src:luna' });
  });

  // 2026-11-30 自审：选择器里一个模型只占一行、算在一个引擎下，只问用这个引擎的成员显不显示(#13641)；设置页「显示的模型」
  // 的默认状态原来不分引擎地问全部成员。依据 model-groups.md §3.5「显示哪些模型」：默认跟着成员，与选择器同一条规则。
  // 覆盖缺口：只测过成员都用同一个引擎。失效后果：设置里开关显示为开，选择器里这一行却没有，而且因为「与默认一致就不记」，
  // 用户在路由里怎么拨都点不出来。最小输入：同一个模型，成员 A 用 codex 且自己不显示它，成员 B 用 pi 且显示它。
  it('asks the members of the row\'s own engine whether a merged model is shown, as the picker does', () => {
    const viaCodex = provider('openai', ['gpt-6-luna']);
    const viaPi = { ...provider('byok-1', []), agents: ['pi'], routing: { pi: {} }, models: { pi: [{ id: 'gpt-6-luna', name: 'gpt-6-luna', efforts: [] }] } } as unknown as ProviderView;
    const child = { candidates: [
      { agentKind: 'codex' as const, providerId: 'openai', model: 'gpt-6-luna' },
      { agentKind: 'pi' as const, providerId: 'byok-1', model: 'gpt-6-luna' },
    ] };
    const memberOf = (candidate: { providerId: string }) => {
      const found = [viaCodex, viaPi].find((item) => item.id === candidate.providerId);
      return found ? { provider: found } : undefined;
    };
    const row = sourceRouteRowMember(child, memberOf);
    expect(row).toMatchObject({ agent: 'codex', candidate: { providerId: 'openai' } });
    const shownBy = (agent?: AgentKind) => sourceRouteMembersShow(
      child,
      (candidate, candidateAgent) => memberOf(candidate)?.provider.models?.[candidateAgent]?.find((item) => item.id === candidate.model),
      (member) => member.providerId === 'byok-1',
      agent,
    );
    // 这一行算在 codex 下：用 codex 的成员没显示它，这一行就不显示——即使用 pi 的成员显示着。
    expect(shownBy(row!.agent)).toBe(false);
    expect(shownBy()).toBe(true);
    // 排在前面的成员隐藏或停用时，代表换成后面能用的那个，引擎跟着换。
    const hiddenFirst = sourceRouteRowMember(child, (candidate) => {
      const found = memberOf(candidate);
      return found && candidate.providerId === 'openai' ? { provider: { ...found.provider, hidden: true } as ProviderView } : found;
    });
    expect(hiddenFirst).toMatchObject({ agent: 'pi', candidate: { providerId: 'byok-1' } });
  });

  // 2026-11-27 回归：用户在供应商路由里把某个来源取消勾选(source.off=true)后，
  // 该来源必须恢复在选择器里独立显示且不再经 shownAs / hidesRemote / implicitSourceRouteSelection 跳回智能路由。
  it('restores a turned-off source as an independent provider and does not route it back into the source route', () => {
    const shareDeviceId = 'share:yan-1';
    const remoteMap = new Map([[shareDeviceId, [provider('openai', ['gpt-6-luna'])]]]);
    const pausedConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId: 'openai' },
          { providerId: 'byok-1', off: true },
          { providerId: 'openai', agentDeviceId: shareDeviceId, off: true },
        ],
      }],
      routes: [{
        id: 'src:luna',
        name: 'GPT-6-LUNA',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6-luna', off: true },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: shareDeviceId, off: true },
        ],
      }],
    };
    const listed = withSourceRouteProviders(PROVIDERS, pausedConfig, remoteMap, (name, count) => `${name} (${count})`);
    // 合并条目只计入仍启用的 1 个来源；取消参与的本机 byok-1 与分享 openai 不算作它的成员。
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.providers[0]?.name).toBe('OpenAI (1)');
    expect(listed.mergedOf('byok-1', 'byok/gpt-6-luna')).toBeNull();
    expect(listed.mergedOf('openai', 'gpt-6-luna', shareDeviceId)).toBeNull();
    // 仍启用的 openai 照常对上合并后的那一行并走隐式路由；已取消参与的成员不再跳回智能路由。
    expect(listed.mergedOf('openai', 'gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
    expect(implicitSourceRouteSelection(pausedConfig, { providerId: 'openai', model: 'gpt-6-luna' })).toEqual({ type: 'route', id: 'src:luna' });
    expect(implicitSourceRouteSelection(pausedConfig, { providerId: 'byok-1', model: 'byok/gpt-6-luna' })).toBeNull();
    expect(implicitSourceRouteSelection(pausedConfig, { providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: shareDeviceId })).toBeNull();
  });

  // 托管中的任务落在带不同 wire 前缀的成员(byok-1 的 byok/gpt-6-luna)上时，合并条目应映射回代表模型 id(gpt-6-luna)；
  // 没有托管、只是运行在某个成员上的任务留在成员自己那一格(2026-11-30 起成员一律照常列出，包括分享来的)。
  it('keeps detached concrete members visible and maps cross-prefix managed member wire ids', () => {
    const shareDeviceId = 'share:yan-1';
    const remoteMap = new Map<string, readonly ProviderView[]>([[shareDeviceId, [provider('openai', ['gpt-6-luna'])]]]);
    const sharedConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }, { providerId: 'openai', agentDeviceId: shareDeviceId }],
      }],
      routes: [{
        id: 'src:luna',
        name: 'GPT-6-LUNA',
        strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna' },
          { agentKind: 'codex', providerId: 'byok-1', model: 'byok/gpt-6-luna' },
          { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: shareDeviceId },
        ],
      }],
    };
    const listed = withSourceRouteProviders(PROVIDERS, sharedConfig, remoteMap);
    // 没有托管、运行在远端分享上：不映射成 sroute:auto:openai。
    expect(listed.shownAs('openai', null, shareDeviceId)).toBeNull();
    // 仍在托管中且运行在带前缀的 byok-1 上：代表模型映射回 gpt-6-luna。
    expect(listed.providers.map((item) => item.id)).toEqual(['sroute:auto:openai', 'xd', 'openai', 'byok-1']);
    expect(listed.shownAs('byok-1', 'src:luna')).toBe('sroute:auto:openai');
    expect(listed.shownModelId('byok-1', 'byok/gpt-6-luna', 'src:luna')).toBe('gpt-6-luna');
    expect(listed.shownModelId('byok-1', 'byok/gpt-6-luna', null)).toBeNull();
    expect(listed.mergedOf('byok-1', 'byok/gpt-6-luna')).toEqual({ providerId: 'sroute:auto:openai', modelId: 'gpt-6-luna' });
  });

  // 2026-11-28 Auto 展示层按本机用量优先级上浮高频模型；非 Auto（如按顺序）保持原有目录顺序。
  it('floats higher-priority models to the top under Auto (expiring) merged routes only', () => {
    const multiProviders = [
      provider('openai', ['gpt-5-mini', 'gpt-6-astra', 'gpt-6-sol']),
      provider('byok-1', ['byok/gpt-5-mini', 'byok/gpt-6-astra', 'byok/gpt-6-sol']),
    ];
    const makeCfg = (strategy: 'expiring' | 'order'): ModelGroupsConfig => ({
      autoModelPriorities: { 'gpt-6-sol': 1, 'gpt-6-astra': 0.5 },
      sourceRoutes: [{
        id: 'auto:openai',
        name: 'OpenAI',
        strategy,
        auto: true,
        sources: [{ providerId: 'openai' }, { providerId: 'byok-1' }],
      }],
      routes: [
        {
          id: 'src:mini', name: 'GPT-5-mini', strategy, parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-5-mini' }],
        },
        {
          id: 'src:astra', name: 'GPT-6-Astra', strategy, parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-astra' }],
        },
        {
          id: 'src:sol', name: 'GPT-6-Sol', strategy, parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-sol' }],
        },
      ],
    });
    const autoListed = withSourceRouteProviders(multiProviders, makeCfg('expiring'));
    expect(autoListed.providers[0]?.models.codex?.map((m) => m.id)).toEqual(['gpt-6-sol', 'gpt-6-astra', 'gpt-5-mini']);
    const orderListed = withSourceRouteProviders(multiProviders, makeCfg('order'));
    expect(orderListed.providers[0]?.models.codex?.map((m) => m.id)).toEqual(['gpt-5-mini', 'gpt-6-astra', 'gpt-6-sol']);
  });

  // 测试价值
  // - 生产入口与可观察结果：withSourceRouteProviders / isModelVisible / withSourceRoutePluginEngines(keepMember)。
  // - Bug／规则依据：2026-11-28 排查合并路由在首成员隐藏/停用时整体消失、sroute: 模型忽略真实成员可见性覆盖、
  //   以及已解除托管的 ACP 插件引擎被强行收进 sroute: 的问题。
  // - 现有覆盖缺口：此前用例中所有成员均为 connected 且未隐藏，未测首成员 hidden/suspended、成员级可见性与 ACP keepMember。
  // - 最小失败输入：首成员 hidden=true/suspended=true 而次成员正常；成员模型 defaultEnabled=false 但在该成员上被显式启用；
  //   ACP 会话 keepMember=true 运行在某成员上。
  // - tier：unit（纯函数，Node 环境）。
  it('does not inherit hidden/suspended from first member, evaluates member visibility, and respects ACP keepMember', () => {
    const hiddenFirst = {
      ...provider('openai', ['gpt-6-luna']),
      hidden: true,
      suspended: true,
      subscriptionAccountPool: 'openai' as const,
      models: { codex: [{ id: 'gpt-6-luna', name: 'gpt-6-luna', defaultEnabled: false, efforts: [] }] },
    } as unknown as ProviderView;
    const healthySecond = {
      ...provider('byok-1', ['byok/gpt-6-luna']),
      models: { codex: [{ id: 'byok/gpt-6-luna', name: 'byok/gpt-6-luna', defaultEnabled: false, efforts: [] }] },
    } as unknown as ProviderView;
    const listed = withSourceRouteProviders([hiddenFirst, healthySecond], config());
    const merged = listed.providers.find((item) => item.id === 'sroute:auto:openai')!;
    expect(merged.hidden).toBeUndefined();
    expect(merged.suspended).toBeUndefined();
    expect(merged.subscriptionAccountPool).toBeUndefined();
    expect(merged.connected).toBe(true);
    expect(listed.hit('sroute:auto:openai', 'byok/gpt-6-luna')?.candidate.providerId).toBe('byok-1');
    expect(listed.usageMember('sroute:auto:openai')?.provider.id).toBe('byok-1');
    // 任一真实成员显式启用该模型时，合并行可见；全部成员关闭时隐藏。
    expect(
      listed.isModelVisible('sroute:auto:openai', 'byok/gpt-6-luna', 'codex', (member) => member.providerId === 'byok-1'),
    ).toBe(true);
    expect(
      listed.isModelVisible('sroute:auto:openai', 'byok/gpt-6-luna', 'codex', () => false),
    ).toBe(false);

    const localAgy: PluginEngineChoice = {
      key: 'antigravity:agy', providerId: 'acp-plugin:antigravity:agy', ghostId: 'antigravity', harnessId: 'agy',
      name: 'Antigravity', availability: { state: 'available' },
      models: [{ id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['high'] }],
      permissionModes: [], defaultPermissionMode: 'ask',
    };
    const sharedAgy: PluginEngineChoice = { ...localAgy, deviceId: 'share:dash-agy', deviceName: 'dash' };
    const acpConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true,
        sources: [
          { providerId: 'acp-plugin:antigravity:agy' },
          { providerId: 'acp-plugin:antigravity:agy', agentDeviceId: 'share:dash-agy' },
        ],
      }],
      routes: [{
        id: 'src:neon', name: 'Gemini 4 Neon', strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon' },
          { agentKind: 'acp', providerId: 'acp-plugin:antigravity:agy', model: 'gemini-4-neon', agentDeviceId: 'share:dash-agy' },
        ],
      }],
    };
    const detachedAcp = withSourceRoutePluginEngines(
      [localAgy, sharedAgy],
      acpConfig,
      { providerId: 'acp-plugin:antigravity:agy', modelId: 'gemini-4-neon', deviceId: 'share:dash-agy', keepMember: true },
    );
    expect(detachedAcp.engines.some((item) => item.providerId === 'acp-plugin:antigravity:agy' && item.deviceId === 'share:dash-agy')).toBe(true);
    expect(detachedAcp.shownAs('acp-plugin:antigravity:agy', null, 'share:dash-agy')).toBeNull();
  });
});

// 测试价值
// - 生产入口与可观察结果：resolveModelSelectorRoutingMode / resolveModelSelectorDeviceGroups /
//   buildPanelModelGroups / resolveModelSelectorTriggerRouting / resolveStoredSourceRouteIdentity /
//   filterRemoteDeviceModelGroupsConfig。
// - Bug／规则依据：model-groups.md §3.1、§3.5、§6.3；2026-11-28 整理模型选择器智能路由逻辑时发现：
//   1) 远程设备「其他电脑」格混入远端供应商路由展开项与不可远程调用的路由；
//   2) 远控无 remoteAgent 时 sourceRouteCatalogHostId 落成 undefined 导致跨机成员查错宿主；
//   3) 面板未启用合并路由时仍错把 route.parent 从「智能路由」格剥掉；
//   4) 远程设备路由 ID 与本机展开路由冲突时触发器误判为本机供应商路由；
//   5) 种子收藏可能把虚拟 sroute: 写入本机收藏。
// - 现有覆盖缺口：此前无针对模型选择器智能路由编排层的纯函数单测。
// - 最小失败输入：远程电脑只有展开路由 + 非远程调用路由；deviceIdProp 非空但 remoteAgent 缺省；
//   onAttach 无 onUnifiedSelect；active 带 deviceId；sroute: 仅含远端候选。
// - tier：unit（纯函数，Node 环境）。
describe('modelSelectorSmartRouting', () => {
  // #14535, unit: runtimePending is absent for a deferred route. The trigger must use
  // the accepted binding, including another computer's config, not the old runtime model.
  // Existing tests cover draft routes only; one pending binding is the minimal failure input.
  it.each([false, true])('projects a pending route from its owning catalog (remote=%s)', (remote) => {
    const selection = { type: 'route' as const, id: 'src:luna', ...(remote ? { deviceId: 'mac-b' } : {}) };
    const input = {
      modelGroups: {
        config: config(), active: selection, onSelect: vi.fn(), onPickMerged: vi.fn(),
        managedMeta: { selection, routeName: 'OpenAI', isSourceRoute: true, autoSwitch: true, pendingSwitch: true },
        devices: [{ deviceId: 'mac-b', name: 'Mac B', config: { routes: [
          { id: 'src:luna', name: 'Remote Mode', strategy: 'order' as const, candidates: [] },
        ] } }],
      },
      hasUnifiedSelect: true, providersOverride: false, sshCatalog: false, checkSavedSource: false,
      currentProviderId: 'xd', modelId: 'gpt-5.5', agentDeviceId: null,
      t: ((key: string) => key) as unknown as import('i18next').TFunction,
    };
    const pending = resolveModelSelectorTriggerRouting(input);
    expect(pending.shownModelGroupRow?.name).toBe(remote ? 'Remote Mode · Mac B' : 'GPT-6-LUNA');
    expect(pending.activeManagedRouteName).toBeNull();
    expect(pending.activeRouteBadgeName).toBe('OpenAI');
    const newerManual = resolveModelSelectorTriggerRouting({ ...input, pendingSelection: true });
    expect(newerManual.shownModelGroupRow).toBeNull();
    expect(newerManual.activeRouteBadgeName).toBeNull();
    const missingCatalog = resolveModelSelectorTriggerRouting({ ...input, modelGroups: {
      ...input.modelGroups, config: remote ? config() : { routes: [] }, devices: [],
    } });
    expect(missingCatalog.shownModelGroupRow?.name).toBe('OpenAI');
    const settled = resolveModelSelectorTriggerRouting({ ...input, modelGroups: {
      ...input.modelGroups, managedMeta: { ...input.modelGroups.managedMeta, pendingSwitch: false },
    } });
    expect(settled.shownModelGroupRow).toBeNull();
    expect(settled.activeManagedRouteName).toBe('OpenAI');
  });

  it('filters remote device routes to user-defined remote-invocable modes while keeping hours targets and active selection', () => {
    const remoteConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true,
        sources: [{ providerId: 'openai' }],
      }],
      routes: [
        // 展开供应商路由：绝不进「其他电脑」模式格。
        {
          id: 'src:gpt', name: 'GPT-6', strategy: 'expiring',
          parent: { id: 'auto:openai', name: 'OpenAI' },
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
        },
        // 本机允许远程调用的路由：保留。
        {
          id: 'r-ok', name: 'Remote OK', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6' }],
        },
        // 仅含未开远程调用供应商的路由：过滤掉。
        {
          id: 'r-private', name: 'Private Only', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'local-only', model: 'gpt-6' }],
        },
        // 仅含它机成员的路由：过滤掉。
        {
          id: 'r-hop', name: 'Second Hop', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6', agentDeviceId: 'third-pc' }],
        },
        // 自身候选不可达，但时段例外指向可达路由 r-ok：保留。
        {
          id: 'r-hours', name: 'Night Redirect', strategy: 'order',
          candidates: [{ agentKind: 'codex', providerId: 'local-only', model: 'gpt-6' }],
          exceptions: [{ when: { type: 'hours', from: 22, to: 8 }, use: { type: 'route', routeId: 'r-ok' } }],
        },
      ],
    };
    expect(userDefinedModelGroupRoutes(remoteConfig).map((r) => r.id)).toEqual(['r-ok', 'r-private', 'r-hop', 'r-hours']);
    const filtered = filterRemoteDeviceModelGroupsConfig(remoteConfig, {
      remoteInvocableProviderIds: new Set(['openai']),
    });
    expect(filtered.routes.map((r) => r.id)).toEqual(['r-ok', 'r-hours']);

    const choices = resolveModelSelectorDeviceGroups({
      devices: [
        { deviceId: 'mac-b', name: 'Mac B', config: remoteConfig },
        { deviceId: 'mac-c', name: 'Mac C', config: { routes: [remoteConfig.routes[0]!] } },
      ],
      remoteAgentGroups: [
        { deviceId: 'mac-b', providers: [provider('openai', ['gpt-6'])] },
        { deviceId: 'mac-c', providers: [provider('openai', ['gpt-6'])] },
      ],
      active: { type: 'route', id: 'r-private', deviceId: 'mac-b' },
    });
    // mac-c 只有展开路由，整台被剔除；mac-b 保留可达路由及当前已选中的 r-private。
    expect(choices.map((d) => d.deviceId)).toEqual(['mac-b']);
    expect(choices[0]?.config.routes.map((r) => r.id)).toEqual(['r-ok', 'r-private', 'r-hours']);
  });

  // 2026-11-30 用户裁决：在某个供应商自己那一格里选的模型是「只用这一家」，面板不再把它算进合并后的供应商；
  // 升级前存下、没有这个标记的草稿照旧算作交给路由(老用户的行为不变)。
  // 失效后果：用户明确只选了一家，面板和发送却仍然走路由；或老草稿升级后悄悄失去自动换来源。
  // 最小输入：草稿只记着合并成员的模型、没记路由，带与不带标记各一次。
  it('treats a draft the user picked on a member\'s own cell as that member only, and an unmarked draft as routed', () => {
    const input = {
      hasUnifiedSelect: true, providersOverride: false, sshCatalog: false,
      currentProviderId: 'openai', modelId: 'gpt-6-luna', remoteAgentDeviceId: null,
    };
    const routes = { config: config(), active: null, onSelect: vi.fn(), onAttach: vi.fn() };
    expect(resolveModelSelectorRoutingMode({ ...input, modelGroups: routes }).effectiveActive).toEqual({ type: 'route', id: 'src:luna' });
    const pinned = resolveModelSelectorRoutingMode({ ...input, modelGroups: { ...routes, memberPinned: true } });
    expect(pinned.effectiveActive).toBeNull();
    expect(pinned.activeSourceRouteAtOpen).toBe(false);
  });

  // 依据：model-groups.md 与 2026-12-02 实测回归（从智能路由拉出具体插件引擎单用时不得被拉回合并路由）。
  // 覆盖缺口：既有用例仅验证内置供应商成员的 memberPinned，未覆盖选中远程插件引擎成员且底层内置模型也在合并路由里的组合。
  // 最小失败输入：内置草稿落在合并成员 openai/gpt-6-luna，当前选中远程插件引擎 acp-plugin:antigravity/gemini-4-neon@seoul；tier: unit。
  it('evaluates implicit source routes against activePluginEngine and respects memberPinned when pulled out of a merged plugin route', () => {
    const pluginRouteConfig: ModelGroupsConfig = {
      sourceRoutes: [
        ...config().sourceRoutes!,
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          sources: [
            { providerId: 'acp-plugin:antigravity' },
            { providerId: 'acp-plugin:antigravity', agentDeviceId: 'seoul-desktop' },
          ],
        },
      ],
      routes: [
        ...config().routes,
        {
          id: 'src:agy-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: 'acp-plugin:antigravity', model: 'gemini-4-neon', agentDeviceId: 'seoul-desktop' },
          ],
        },
      ],
    };
    const baseInput = {
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      remoteAgentDeviceId: null,
      activePluginEngine: {
        providerId: 'acp-plugin:antigravity',
        modelId: 'gemini-4-neon',
        deviceId: 'seoul-desktop',
      },
    };
    const routes = { config: pluginRouteConfig, active: null, onSelect: vi.fn(), onAttach: vi.fn() };
    // Unmarked legacy plugin draft resolves against the plugin engine itself, never the hidden built-in model.
    expect(resolveModelSelectorRoutingMode({ ...baseInput, modelGroups: routes }).effectiveActive)
      .toEqual({ type: 'route', id: 'src:agy-neon' });
    // Pulled out to use that concrete plugin engine alone (memberPinned: true) must stay unrouted.
    const pinnedMode = resolveModelSelectorRoutingMode({
      ...baseInput,
      modelGroups: { ...routes, memberPinned: true },
    });
    expect(pinnedMode.effectiveActive).toBeNull();
    expect(pinnedMode.activeSourceRouteAtOpen).toBe(false);
    const pinnedTrigger = resolveModelSelectorTriggerRouting({
      modelGroups: { ...routes, memberPinned: true },
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      checkSavedSource: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      agentDeviceId: null,
      activePluginEngine: baseInput.activePluginEngine,
      t: ((key: string) => key) as unknown as Parameters<typeof resolveModelSelectorTriggerRouting>[0]['t'],
    });
    expect(pinnedTrigger.effectiveTriggerModelGroup).toBeNull();
    expect(pinnedTrigger.activeSourceRouteName).toBeNull();
  });

  it('keeps routing mode, catalog host fallback, panel sanitization, trigger projection, and stored identity consistent', () => {
    const cfg = config();
    // 远控会话无 remoteAgent 时，跨机目录宿主必须回退到 deviceIdProp。
    const controlledSession = resolveModelSelectorRoutingMode({
      modelGroups: { config: cfg, active: null, onSelect: vi.fn(), onPickMerged: vi.fn() },
      hasUnifiedSelect: false,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      remoteAgentDeviceId: null,
      deviceIdProp: 'host-mac',
    });
    expect(controlledSession.mergedSourceRoutesEnabled).toBe(true);
    expect(controlledSession.sourceRouteCatalogHostId).toBe('host-mac');
    expect(controlledSession.keepCurrentMember).toBe(true);

    // onAttach 但缺少 onUnifiedSelect（旧端退化）时，不启用合并供应商路由，也不剥离 route.parent。
    const degradedDraft = resolveModelSelectorRoutingMode({
      modelGroups: { config: cfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
      hasUnifiedSelect: false,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      remoteAgentDeviceId: null,
    });
    expect(degradedDraft.mergedSourceRoutesEnabled).toBe(false);
    const panelGroups = buildPanelModelGroups({
      modelGroups: { config: cfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
      mergedSourceRoutesEnabled: degradedDraft.mergedSourceRoutesEnabled,
      devices: [],
    });
    expect(panelGroups?.config.routes.map((r) => r.id)).toEqual(['src:luna']);

    // 选中远程设备的路由时（active.deviceId 非空），即使 ID 与本机展开路由相同也不误认作本机供应商路由。
    const remoteChoiceTrigger = resolveModelSelectorTriggerRouting({
      modelGroups: {
        config: cfg,
        active: { type: 'route', id: 'src:luna', deviceId: 'mac-b' },
        onSelect: vi.fn(),
        onAttach: vi.fn(),
        devices: [{
          deviceId: 'mac-b',
          name: 'Mac B',
          config: { routes: [{ id: 'src:luna', name: 'Remote Mode', strategy: 'order', candidates: [] }] },
        }],
      },
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      checkSavedSource: false,
      currentProviderId: 'openai',
      modelId: 'gpt-6-luna',
      agentDeviceId: null,
      t: ((key: string) => key) as unknown as import('i18next').TFunction,
    });
    expect(remoteChoiceTrigger.activeSourceRouteName).toBeNull();
    expect(remoteChoiceTrigger.shownModelGroupRow?.name).toBe('Remote Mode · Mac B');

    // resolveStoredSourceRouteIdentity 还原真实本机成员；仅含远端候选时返回 null，避免虚拟 sroute: 落盘。
    const shareOnlyConfig: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'manual:share-only', name: 'Share Pool', strategy: 'order',
        sources: [{ providerId: 'openai', agentDeviceId: 'share:s1' }],
      }],
      routes: [{
        id: 'src:share-luna', name: 'GPT-6-LUNA', strategy: 'order',
        parent: { id: 'manual:share-only', name: 'Share Pool' },
        candidates: [{ agentKind: 'codex', providerId: 'openai', model: 'gpt-6-luna', agentDeviceId: 'share:s1' }],
      }],
    };
    const localMerged = withSourceRouteProviders(PROVIDERS, cfg);
    expect(resolveStoredSourceRouteIdentity(localMerged, 'sroute:auto:openai', 'gpt-6-luna')).toEqual({
      providerId: 'openai',
      modelId: 'gpt-6-luna',
    });
    const shareOnlyMerged = withSourceRouteProviders(
      [],
      shareOnlyConfig,
      new Map([['share:s1', [provider('openai', ['gpt-6-luna'])]]]),
    );
    expect(resolveStoredSourceRouteIdentity(shareOnlyMerged, 'sroute:manual:share-only', 'gpt-6-luna')).toBeNull();
  });

  // 2026-12-02 用户反馈（PR #14390）：顶部二级页签只展示简短路由名，不带「· 路由（N 个来源）」；
  // 远端旧主机下发的 auto 路由若带单账号邮箱，渲染层也兜底剥离。Tier: unit。
  it('exposes shortName without merged-label suffix and strips account details on auto routes', () => {
    const xai = { ...provider('xai', ['grok-4.7']), name: 'xAI · dashhuang@gmail.com', logoKind: 'xai' } as ProviderView;
    const xai2 = { ...provider('xai-2', ['grok-4.7']), name: 'xAI', logoKind: 'xai' } as ProviderView;
    const cfg: ModelGroupsConfig = {
      sourceRoutes: [
        { id: 'auto:xai', name: 'xAI · dashhuang@gmail.com', strategy: 'expiring', auto: true, sources: [{ providerId: 'xai' }, { providerId: 'xai-2' }] },
        { id: 'manual:team', name: '团队主力', strategy: 'order', sources: [{ providerId: 'xai' }, { providerId: 'xai-2' }] },
      ],
      routes: [
        { id: 'src:auto-grok', name: 'Grok 4.7', strategy: 'expiring', parent: { id: 'auto:xai', name: 'xAI · dashhuang@gmail.com' }, candidates: [
          { agentKind: 'codex', providerId: 'xai', model: 'grok-4.7' },
          { agentKind: 'codex', providerId: 'xai-2', model: 'grok-4.7' },
        ] },
        { id: 'src:manual-grok', name: 'Grok 4.7', strategy: 'order', parent: { id: 'manual:team', name: '团队主力' }, candidates: [
          { agentKind: 'codex', providerId: 'xai', model: 'grok-4.7' },
          { agentKind: 'codex', providerId: 'xai-2', model: 'grok-4.7' },
        ] },
      ],
    };
    const listed = withSourceRouteProviders([xai, xai2], cfg, undefined, (name, count) => `${name} · 路由（${count} 个来源）`);
    expect(listed.shortName('sroute:auto:xai')).toBe('xAI');
    expect(listed.providers.find((item) => item.id === 'sroute:auto:xai')?.name).toBe('xAI · 路由（2 个来源）');
    expect(listed.shortName('sroute:manual:team')).toBe('团队主力');
    expect(listed.providers.find((item) => item.id === 'sroute:manual:team')?.name).toBe('团队主力 · 路由（2 个来源）');
    expect(listed.shortName('xai')).toBeNull();
  });

  // 测试价值
  // - 生产入口与可观察结果：withSourceRoutePluginEngines(shownModelId / mergedOf)、resolveStoredPluginEngineIdentity /
  //   resolveStoredPluginEngineAlias 与 resolvePluginEngineFavorite(resolveAlias)。
  // - 规则/Bug 依据：2026-12-02 用户反馈「智能路由 Antigravity 路由下改思考强度无反应且没有收藏功能」——合并插件引擎
  //   缺少代表模型反查(shownModelId)与成员别名(mergedOf)，导致待用路由投影落空、收藏无法去虚拟化落盘或回映到路由行。
  // - 现有覆盖缺口：此前 withSourceRoutePluginEngines 仅覆盖 engines/hit/shownAs/shortName。
  // - 最小失败输入：1 个本地 + 1 个远端 Antigravity 合并为 sroute:auto:antigravity；本地成员暂不可用时收藏仍应落在路由行上。
  // - tier：unit（纯函数，Node 环境）。
  it('resolves merged plugin engine model identity, de-virtualizes favorites, and aliases stored member favorites onto the merged route', () => {
    const providerId = 'acp-plugin:agy:agy';
    const localEngine: PluginEngineChoice = {
      key: 'agy:agy',
      providerId,
      ghostId: 'agy',
      harnessId: 'agy',
      name: 'Antigravity',
      availability: { state: 'available' },
      models: [
        { id: 'gemini-4-neon', displayName: 'Gemini 4 Neon', efforts: ['low', 'medium', 'high', 'xhigh'], defaultEffort: 'high' },
        { id: 'only-direct', displayName: 'Only Direct', efforts: ['low', 'high'], defaultEffort: 'high' },
      ],
      permissionModes: [],
      defaultPermissionMode: 'default',
      defaultModelAllowed: false,
    };
    const remoteEngine: PluginEngineChoice = {
      ...localEngine,
      deviceId: 'mac-studio',
      deviceName: 'Mac Studio',
    };
    const offEngine: PluginEngineChoice = {
      ...localEngine,
      deviceId: 'mac-off',
      deviceName: 'Mac Off',
    };
    const cfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [
          { providerId },
          { providerId, agentDeviceId: 'mac-studio' },
          { providerId, agentDeviceId: 'mac-off', off: true },
        ],
      }],
      routes: [{
        id: 'src:agy-neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [
          { agentKind: 'acp', providerId, model: 'gemini-4-neon', agentDeviceId: 'mac-studio' },
          { agentKind: 'acp', providerId, model: 'gemini-4-neon' },
        ],
      }],
    };
    const merged = withSourceRoutePluginEngines([remoteEngine, localEngine, offEngine], cfg, null, (name, count) => `${name} · 路由 (${count})`);
    expect(merged.shownAs(null, 'src:agy-neon')).toBe('sroute:auto:antigravity');
    expect(merged.shownModelId('src:agy-neon')).toBe('gemini-4-neon');
    expect(merged.shownModelId('missing')).toBeNull();

    // 成员别名：并入路由的本地与远端成员都映射到合并行；取消参与(off)的成员与未进路由的模型返回 null。
    expect(merged.mergedOf(providerId, 'gemini-4-neon', null)).toEqual({ providerId: 'sroute:auto:antigravity', modelId: 'gemini-4-neon' });
    expect(merged.mergedOf(providerId, 'gemini-4-neon', 'mac-studio')).toEqual({ providerId: 'sroute:auto:antigravity', modelId: 'gemini-4-neon' });
    expect(merged.mergedOf(providerId, 'gemini-4-neon', 'mac-off')).toBeNull();
    expect(merged.mergedOf(providerId, 'only-direct', null)).toBeNull();
    const overlap = withSourceRoutePluginEngines([remoteEngine, localEngine, offEngine], {
      ...cfg,
      sourceRoutes: [...cfg.sourceRoutes!, { ...cfg.sourceRoutes![0], id: 'manual:agy', auto: undefined }],
      routes: [...cfg.routes, { ...cfg.routes[0], id: 'src:manual-agy', parent: { id: 'manual:agy', name: 'Antigravity' } }],
    });
    expect(overlap.mergedOf(providerId, 'gemini-4-neon')).toEqual({ providerId: 'sroute:auto:antigravity', modelId: 'gemini-4-neon' });

    // 去虚拟化落盘：尽管首位候选是远端成员，仍优先保存真实本地成员身份，绝不把 sroute: 写进收藏。
    expect(resolveStoredPluginEngineIdentity(merged, 'sroute:auto:antigravity', 'gemini-4-neon')).toEqual({
      providerId,
      modelId: 'gemini-4-neon',
    });
    expect(resolveStoredPluginEngineIdentity(merged, providerId, 'gemini-4-neon')).toBeNull();

    // 仅含远端成员时回退为该远端成员身份，依然不泄漏 sroute:。
    const remoteOnlyCfg: ModelGroupsConfig = {
      sourceRoutes: [{
        id: 'auto:antigravity',
        name: 'Antigravity',
        strategy: 'expiring',
        auto: true,
        sources: [{ providerId, agentDeviceId: 'mac-studio' }],
      }],
      routes: [{
        id: 'src:agy-neon',
        name: 'Gemini 4 Neon',
        strategy: 'expiring',
        parent: { id: 'auto:antigravity', name: 'Antigravity' },
        candidates: [{ agentKind: 'acp', providerId, model: 'gemini-4-neon', agentDeviceId: 'mac-studio' }],
      }],
    };
    const remoteOnly = withSourceRoutePluginEngines([remoteEngine], remoteOnlyCfg);
    expect(resolveStoredPluginEngineIdentity(remoteOnly, 'sroute:auto:antigravity', 'gemini-4-neon')).toEqual({
      providerId,
      modelId: 'gemini-4-neon',
      deviceId: 'mac-studio',
    });

    // 即使落盘记录指向的本地成员暂时不可用，只要合并路由还有可用成员，收藏依然落在合并路由行上。
    const localDown = withSourceRoutePluginEngines(
      [{ ...localEngine, availability: { state: 'unavailable', message: 'offline' } }, remoteEngine],
      cfg,
    );
    const resolved = resolvePluginEngineFavorite(
      { uid: 'fav-1', providerId, modelId: 'gemini-4-neon', agent: 'cc', effort: 'xhigh' },
      localDown.engines,
      { resolveAlias: (pid, mid, dev) => resolveStoredPluginEngineAlias(localDown, true, pid, mid, dev) },
    );
    expect(resolved?.engine.providerId).toBe('sroute:auto:antigravity');
    expect(resolved?.row.id).toBe('gemini-4-neon');
    expect(resolved?.effort).toBe('xhigh');
    // 未列出源路由时（浏览它机目录）不做别名映射。
    expect(resolveStoredPluginEngineAlias(localDown, false, providerId, 'gemini-4-neon', null)).toBeNull();
  });

  // 测试价值
  // - 生产入口与可观察结果：attachedSourceRouteForPluginEngine、resolveDraftPluginSourceRoute、
  //   resolveModelSelectorRoutingMode 与 resolveModelSelectorTriggerRouting（传入 activePluginEngine）。
  // - 规则/Bug 依据：2026-12-03 线上任务创建异常——草稿选着 Antigravity 插件引擎（modelGroup:null, sourcePinned:false）
  //   时，底层休眠内置模型（Anthropic Fable 5.2）的合并路由被隐式查出并传给触发器，快捷调档后把 Anthropic 路由写回草稿，
  //   发送时劫持跳去 Anthropic。
  // - 现有覆盖缺口：此前单测仅覆盖内置模型隐式命中与正确匹配的插件引擎路由，未覆盖休眠内置模型与错配/残留路由的拦截。
  // - 最小失败输入：草稿底层是已合并的 anthropic/claude-fable-5-2，当前插件引擎为 acp-plugin:agy:agy/gemini-4-neon
  //   （含已合并与未合并模型各一），分别在 modelGroup 为 null 与残留 src:anthropic-fable 时解析。
  // - tier：unit（纯函数，Node 环境）。
  it('validates attached plugin engine source routes and never lets dormant built-in routes hijack plugin engine drafts', () => {
    const agyProviderId = 'acp-plugin:agy:agy';
    const mixedCfg: ModelGroupsConfig = {
      sourceRoutes: [
        {
          id: 'auto:anthropic',
          name: 'Anthropic',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: 'anthropic' }, { providerId: 'anthropic', agentDeviceId: 'share:a' }],
        },
        {
          id: 'auto:antigravity',
          name: 'Antigravity',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: agyProviderId }, { providerId: agyProviderId, agentDeviceId: 'share:agy' }],
        },
        {
          id: 'auto:lent',
          name: 'Lent Pool',
          strategy: 'expiring',
          auto: true,
          sources: [{ providerId: agyProviderId, sameModelsOnly: true }],
        },
      ],
      routes: [
        {
          id: 'src:anthropic-fable',
          name: 'Claude Fable 5.2',
          strategy: 'expiring',
          parent: { id: 'auto:anthropic', name: 'Anthropic' },
          candidates: [
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2' },
            { agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2', agentDeviceId: 'share:a' },
          ],
        },
        {
          id: 'src:agy-neon',
          name: 'Gemini 4 Neon',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [
            { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' },
            { agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon', agentDeviceId: 'share:agy' },
          ],
        },
        {
          id: 'src:lent-neon',
          name: 'Gemini 4 Lent',
          strategy: 'expiring',
          parent: { id: 'auto:lent', name: 'Lent Pool' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-lent' }],
        },
        {
          id: 'src:hidden-agy',
          name: 'Gemini 4 Hidden',
          strategy: 'expiring',
          hidden: true,
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' }],
        },
        {
          id: 'src:off-agy',
          name: 'Gemini 4 Off',
          strategy: 'expiring',
          parent: { id: 'auto:antigravity', name: 'Antigravity' },
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon', off: true }],
        },
        {
          id: 'custom:expert',
          name: '专家',
          strategy: 'order',
          candidates: [{ agentKind: 'acp', providerId: agyProviderId, model: 'gemini-4-neon' }],
        },
      ],
    };
    const agyNeon = { providerId: agyProviderId, modelId: 'gemini-4-neon' };
    const agySharedNeon = { providerId: agyProviderId, modelId: 'gemini-4-neon', deviceId: 'share:agy' };
    const agyDirect = { providerId: agyProviderId, modelId: 'gemini-4-direct' };
    const poisoned = { type: 'route' as const, id: 'src:anthropic-fable' };
    const agyRoute = { type: 'route' as const, id: 'src:agy-neon' };

    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, agyNeon)).toEqual(agyRoute);
    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, agySharedNeon)).toEqual(agyRoute);
    expect(attachedSourceRouteForPluginEngine(mixedCfg, poisoned, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'custom:expert' }, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'src:lent-neon' }, { providerId: agyProviderId, modelId: 'gemini-4-lent' })).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'src:hidden-agy' }, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { type: 'route', id: 'src:off-agy' }, agyNeon)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, agyDirect)).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, agyRoute, { ...agyNeon, deviceId: 'other-mac' })).toBeNull();
    expect(attachedSourceRouteForPluginEngine(mixedCfg, { ...agyRoute, deviceId: 'other-mac' }, agyNeon)).toBeNull();

    // 发送层解析：残留的内置路由会被丢弃，回落到当前插件引擎自身的合并路由（未合并则返回 null）；sourcePinned 关闭隐式路由。
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: poisoned, sourceRoutesImplicit: true, pluginEngine: agyNeon })).toEqual(agyRoute);
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: poisoned, sourceRoutesImplicit: true, pluginEngine: agySharedNeon })).toEqual(agyRoute);
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: poisoned, sourceRoutesImplicit: true, pluginEngine: agyDirect })).toBeNull();
    expect(resolveDraftPluginSourceRoute(mixedCfg, { activeModelGroup: agyRoute, sourceRoutesImplicit: false, pluginEngine: agyNeon })).toBeNull();

    // 选择器与触发器：休眠内置模型是已合并的 anthropic/claude-fable-5-2，但草稿正选着 Antigravity。
    const t = ((key: string) => key) as unknown as import('i18next').TFunction;
    const baseInput = {
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      checkSavedSource: false,
      currentProviderId: 'anthropic',
      activeSourceId: 'anthropic',
      modelId: 'claude-fable-5-2',
      agentDeviceId: null,
      t,
    };

    const implicitMerged = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agyNeon,
      modelGroups: { config: mixedCfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(implicitMerged.effectiveTriggerModelGroup).toEqual(agyRoute);
    expect(implicitMerged.activeSourceRouteName).toBe('Antigravity');

    const implicitSharedMerged = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agySharedNeon,
      modelGroups: { config: mixedCfg, active: null, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(implicitSharedMerged.effectiveTriggerModelGroup).toEqual(agyRoute);
    expect(implicitSharedMerged.activeSourceRouteName).toBe('Antigravity');

    // 左栏直选单成员（memberPinned:true）时，不隐式吸附进合并路由（也不回落到休眠内置模型）。
    const pinnedPluginMode = resolveModelSelectorRoutingMode({
      hasUnifiedSelect: true,
      providersOverride: false,
      sshCatalog: false,
      currentProviderId: 'anthropic',
      modelId: 'claude-fable-5-2',
      remoteAgentDeviceId: null,
      activePluginEngine: agyNeon,
      modelGroups: { config: mixedCfg, active: null, memberPinned: true, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(pinnedPluginMode.effectiveActive).toBeNull();
    expect(pinnedPluginMode.activeSourceRouteAtOpen).toBe(false);

    const poisonedDirect = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agyDirect,
      modelGroups: { config: mixedCfg, active: poisoned, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(poisonedDirect.effectiveTriggerModelGroup).toBeNull();
    expect(poisonedDirect.activeSourceRouteName).toBeNull();

    // 自定义路由（!route.parent）仍保留展示优先级，不被误判为错配的合并路由。
    const customSelected = resolveModelSelectorTriggerRouting({
      ...baseInput,
      activePluginEngine: agyNeon,
      modelGroups: { config: mixedCfg, active: { type: 'route', id: 'custom:expert' }, onSelect: vi.fn(), onAttach: vi.fn() },
    });
    expect(customSelected.shownModelGroupRow?.name).toBe('专家');
    expect(customSelected.activeSourceRouteName).toBeNull();
  });
});

// 测试价值
// - 生产入口与可观察结果：refreshModelGroups / saveModelGroups——在途 get 晚于一次保存返回时，不把缓存盖成旧快照。
// - Bug 依据：2026-11-27 排查智能路由选「按权重」丢来源/路由时发现 refreshModelGroups 无代次保护，晚到的旧 get 会导致紧接着的 saveModelGroups 按旧快照覆盖磁盘。
// - 现有覆盖缺口：modelGroupsClient.ts 此前无并发 refresh/save 竞态单测。
// - 最小失败输入：保存期间挂起的旧读取返回后，主进程才有一条新发现的远程路由。下一次编辑必须同时保留已保存来源和新目录（PR #13547）。
// - tier：unit（纯 Node + 假 electronAPI，无 jsdom 开销）。
describe('modelGroupsClient refresh/save race', () => {
  it('reloads newly discovered routes without overwriting saved edits after an overlapping refresh', async () => {
    const initial: ModelGroupsConfig = {
      routes: [{ id: 'r1', name: 'Route 1', strategy: 'expiring', candidates: [] }],
    };
    const agyCandidate = {
      agentKind: 'acp' as const,
      providerId: 'acp-plugin:_root__cindy-antigravity-acp:agy',
      model: 'gemini-4-neon',
      agentDeviceId: 'share:dash-agy',
    };
    let resolveStaleGet!: (value: ModelGroupsConfig) => void;
    let persisted = initial;
    const discoveredRoute = {
      id: 'auto:antigravity',
      name: 'Antigravity',
      strategy: 'expiring' as const,
      auto: true as const,
      sources: [
        { providerId: agyCandidate.providerId },
        { providerId: agyCandidate.providerId, agentDeviceId: agyCandidate.agentDeviceId },
      ],
    };
    const get = vi.fn(async (): Promise<ModelGroupsConfig> => ({ ...persisted, sourceRoutes: [discoveredRoute] }))
      .mockResolvedValueOnce(initial)
      .mockImplementationOnce(() => new Promise<ModelGroupsConfig>((resolve) => { resolveStaleGet = resolve; }));
    const set = vi.fn(async (next: ModelGroupsConfig) => { persisted = next; return next; });
    const prevWindow = (globalThis as { window?: unknown }).window;
    Object.assign(globalThis, { window: { electronAPI: { modelGroups: { get, set } } } });
    try {
      await refreshModelGroups();
      const staleRefresh = refreshModelGroups();
      await saveModelGroups((latest) => ({
        ...latest,
        routes: latest.routes.map((route) => (route.id === 'r1' ? { ...route, candidates: [agyCandidate] } : route)),
      }));
      resolveStaleGet(initial);
      await staleRefresh;
      const afterStrategy = await saveModelGroups((latest) => ({
        ...latest,
        routes: latest.routes.map((route) => (route.id === 'r1' ? { ...route, strategy: 'weighted' } : route)),
      }));
      expect(afterStrategy.routes[0]?.strategy).toBe('weighted');
      expect(afterStrategy.routes[0]?.candidates).toEqual([agyCandidate]);
      expect(afterStrategy.sourceRoutes).toEqual([discoveredRoute]);
      expect(get).toHaveBeenCalledTimes(3);
    } finally {
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else Object.assign(globalThis, { window: prevWindow });
    }
  });

  // Regression (unit): synthetic sroute: entries spread from a created subscription provider
  // must strip subscriptionPool alongside subscriptionAccountPool so downstream readers do not
  // treat the virtual route as an independent account pool.
  it('strips member subscriptionPool from synthetic source-route provider views', () => {
    const createdSub = {
      ...provider('openai-sub-a1b2c3d4', ['gpt-6-luna']),
      auth: { method: 'oauth' },
      subscriptionPool: 'openai',
      subscriptionAccountPool: 'openai',
    } as unknown as ProviderView;
    const listed = withSourceRouteProviders([createdSub], {
      sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: [{ providerId: createdSub.id }] }],
      routes: [{
        id: 'src:luna', name: 'GPT-6-LUNA', strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI' },
        candidates: [{ agentKind: 'codex', providerId: createdSub.id, model: 'gpt-6-luna' }],
      }],
    });
    const virtual = listed.providers.find((entry) => entry.id === 'sroute:auto:openai');
    expect(virtual).toBeDefined();
    expect(virtual?.subscriptionPool).toBeUndefined();
    expect(virtual?.subscriptionAccountPool).toBeUndefined();
  });
});
