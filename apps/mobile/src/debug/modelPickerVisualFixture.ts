/**
 * 模型选择器与任务用量的示例数据(`--mock`，见 docs/dev-rules/ui-mock-data.md)。照一个重度用户真实的配置排(2026-12-01
 * 用户要求：示例要接近实际在用的样子，不要只有三个模型)：两个 Claude 订阅账号和一个插件引擎合成的「Anthropic」路由，
 * 三个 ChatGPT 订阅账号(一个暂停)加一个自带 Key 的来源合成的「OpenAI」路由，一个挂着几十个模型、好几家厂商的聚合来源，
 * 一个 xAI 订阅，和一个自己报额度的插件引擎。选择器的混合余额、小饼图、按厂商分类、行尾的强度按钮，以及任务菜单里的
 * 用量，在示例模式下都有接近实际的内容可看。只是给界面看的假数据：账号、邮箱、数字都不对应任何真实账号。
 * 做不到的一样：路由里「另一台电脑上的供应商」——示例里只有一台能连的电脑。
 */
import type { ProviderView } from '@cindy/model-providers/registry';

const EFFORTS = ['low', 'medium', 'high', 'xhigh'];
const model = (id: string, name: string, extra: Record<string, unknown> = {}) => ({
  id, name, contextWindow: 200_000, efforts: EFFORTS, defaultEffort: 'medium', supportsFastMode: true, ...extra,
});
const plain = { efforts: [], defaultEffort: null, supportsFastMode: false };
const subscription = { kind: 'subscription' } as const;

const CLAUDE_MODELS = [
  model('claude-opus-5-5', 'Opus 5.5', { contextWindow: 1_000_000 }),
  model('claude-fable-5-2', 'Fable 5.2', { defaultEffort: 'high', contextWindow: 1_000_000 }),
  model('claude-sonnet-5-5', 'Sonnet 5.5'),
  model('claude-haiku-5-5', 'Haiku 5.5', { efforts: ['low', 'medium', 'high'] }),
  model('claude-fable-5-1', 'Fable 5.1', { defaultEffort: 'high' }),
  model('claude-opus-4-8', 'Opus 4.8'),
  model('claude-sonnet-4-6', 'Sonnet 4.6'),
];
const GPT_MODELS = [
  model('gpt-6-astra', 'GPT-6 Astra', { supportsUltrafastMode: true }),
  model('gpt-6.1-sol', 'GPT-6.1 Sol', { supportsUltrafastMode: true }),
  model('gpt-6-sol', 'GPT-6 Sol'),
  model('gpt-6-luna', 'GPT-6 Luna'),
  model('gpt-5.6-sol', 'GPT-5.6 Sol'),
  model('gpt-5.6-luna', 'GPT-5.6 Luna'),
  model('gpt-5.6-terra', 'GPT-5.6 Terra'),
  model('gpt-5.5', 'GPT-5.5'),
];
/** 自带 Key 的那个来源只开了其中几个模型(与订阅是同一批模型，所以合进同一条路由)。 */
const BYOK_GPT_IDS = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'];

const ANTIGRAVITY_ID = 'acp-plugin:visual-antigravity:agy';
const GEMINI_ENGINE_MODELS = ['gemini-4-neon', 'gemini-4-carbon'];
const CLAUDE_ENGINE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5'];

/** 被控电脑的供应商目录(`maker:provider:list`)。 */
export function visualPickerProviders(): ProviderView[] {
  return [
    {
      id: 'anthropic', name: 'Anthropic', source: 'builtin', connected: true, logoKind: 'anthropic',
      auth: { method: 'oauth', native: 'claude' }, access: subscription, agents: ['claude-code'],
      subscriptionAccountPool: 'anthropic', routing: { 'claude-code': {} }, models: { 'claude-code': CLAUDE_MODELS },
    },
    {
      id: 'openai', name: 'OpenAI', source: 'builtin', connected: true, logoKind: 'openai',
      auth: { method: 'oauth', native: 'codex' }, access: subscription, agents: ['codex'],
      subscriptionAccountPool: 'openai', routing: { codex: {} }, models: { codex: GPT_MODELS },
    },
    {
      id: 'byok-openai-codex', name: 'OpenAI-Codex', source: 'user', connected: true, logoKind: 'openai',
      auth: { method: 'apiKey' }, agents: ['codex'], routing: { codex: {} },
      models: { codex: GPT_MODELS.filter((item) => BYOK_GPT_IDS.includes(item.id)) },
    },
    {
      // 聚合来源：一个连接挂着好几家厂商的模型，三种引擎都能用(Claude 的走 Claude Code，GPT 的走 Codex，其余走 Pi)。
      // 图标照真实的 Cindy AI(`xd`)：来源是 Cindy 标；Claude、GPT 模型由网关下发 `icon`，行首画各自的品牌标，
      // 其余模型没有 `icon`，回落到来源的 Cindy 标(与 Desktop 同一条规则)。
      id: 'aggregator', name: 'Cindy AI', source: 'user', connected: true, logoKind: 'cindy',
      auth: { method: 'apiKey' }, agents: ['claude-code', 'codex', 'pi'],
      routing: { 'claude-code': {}, codex: {}, pi: {} },
      models: {
        'claude-code': [
          model('claude-opus-5', 'Claude Opus 5', { icon: 'claude' }),
          model('claude-opus-4-8', 'Claude Opus 4.8', { icon: 'claude' }),
          model('claude-sonnet-5', 'Claude Sonnet 5', { icon: 'claude' }),
          model('claude-sonnet-4-6', 'Claude Sonnet 4.6', { icon: 'claude' }),
          model('claude-haiku-4-5', 'Claude Haiku 4.5', { ...plain, icon: 'claude' }),
        ],
        codex: [
          model('gpt-5.6-luna', 'GPT-5.6 Luna', { icon: 'codex' }),
          model('gpt-5.6-sol', 'GPT-5.6 Sol', { icon: 'codex' }),
          model('gpt-5.6-terra', 'GPT-5.6 Terra', { icon: 'codex' }),
          model('gpt-5.5', 'GPT-5.5', { icon: 'codex' }),
          model('gpt-5.4', 'GPT-5.4', { icon: 'codex' }),
          model('gpt-5.4-mini', 'GPT-5.4 mini', { icon: 'codex' }),
        ],
        pi: [
          model('auto', 'Auto', plain),
          model('google/gemini-3.7-pro', 'Gemini 3.7 Pro'),
          model('google/gemini-3.7-flash', 'Gemini 3.7 Flash'),
          model('google/gemini-3.6-flash', 'Gemini 3.6 Flash'),
          model('deepseek/deepseek-v4', 'DeepSeek V4'),
          model('deepseek/deepseek-r3', 'DeepSeek R3'),
          model('moonshotai/kimi-k3', 'Kimi K3'),
          model('x-ai/grok-4.7', 'Grok 4.7'),
          model('qwen/qwen-4-max', 'Qwen 4 Max'),
          model('z-ai/glm-5', 'GLM-5'),
          model('minimax/minimax-m3', 'MiniMax M3', plain),
        ],
      },
    },
    {
      id: 'xai', name: 'xAI', source: 'user', connected: true, logoKind: 'xai',
      auth: { method: 'oauth' }, access: subscription, agents: ['pi'], routing: { pi: {} },
      models: { pi: [
        model('grok-4.7', 'Grok 4.7'),
        model('grok-4.6', 'Grok 4.6'),
        model('grok-4.5', 'Grok 4.5'),
        model('grok-build-0.1', 'Grok Build 0.1', plain),
      ] },
    },
    {
      id: 'visual-studio', name: 'Studio', source: 'user', connected: true, logoKind: 'openai', hidden: true,
      auth: { method: 'apiKey' }, agents: ['codex'], routing: { codex: {} },
      models: { codex: [
        model('studio-reasoning', 'Studio Reasoning', { efforts: ['low', 'medium', 'high', 'max'] }),
        model('studio-code', 'Studio Code', { supportsFastMode: false }),
      ] },
    },
  ] as unknown as ProviderView[];
}

/** 被控电脑上的插件引擎(`maker:list-plugin-engines`)：自己报额度，Gemini 和 Claude 各管一组模型。 */
export function visualPickerPluginEngines(): unknown {
  const engineModel = (id: string, displayName: string) => ({ id, displayName, efforts: ['low', 'medium', 'high'], defaultEffort: 'high' });
  return [{
    providerId: ANTIGRAVITY_ID, name: 'Antigravity', reportsUsage: true, availability: { state: 'available' },
    models: [
      engineModel('gemini-4-neon', 'Gemini 4 Neon'),
      engineModel('gemini-4-carbon', 'Gemini 4 Carbon'),
      engineModel('claude-opus-5-5', 'Claude Opus 5.5'),
      engineModel('claude-sonnet-5-5', 'Claude Sonnet 5.5'),
    ],
    permissionModes: [{ id: 'ask', displayName: 'Default permissions' }, { id: 'bypassPermissions', displayName: 'Full access' }],
    defaultPermissionMode: 'ask',
  }];
}

/** 那个插件引擎报的额度(`maker:get-plugin-engine-usage`)：两组周限，各管各的模型。 */
export function visualPickerPluginEngineUsage(now = Date.now()): unknown {
  const resetsAt = now + 4 * 24 * 3_600_000;
  return {
    updatedAt: now,
    windows: [
      { label: 'Gemini', remainingPercent: 26, resetsAt, windowMinutes: 10_080, models: GEMINI_ENGINE_MODELS },
      { label: 'Claude & GPT', remainingPercent: 40, resetsAt, windowMinutes: 10_080, models: CLAUDE_ENGINE_MODELS },
    ],
  };
}

/**
 * 两条合并的供应商和一条自己排的路由(`model-groups:get`)：「Anthropic」= 两个订阅账号 + 那个插件引擎；
 * 「OpenAI」= 两个在用的订阅账号 + 自带 Key 的来源(它读不到余额)。
 */
export function visualPickerModelGroups(): unknown {
  const claude = [
    { providerId: 'anthropic', accountId: 'personal' },
    { providerId: 'anthropic', accountId: 'second' },
  ];
  const gpt = [
    { providerId: 'openai', accountId: 'default' },
    { providerId: 'openai', accountId: 'second' },
  ];
  const byok = { providerId: 'byok-openai-codex' };
  return {
    routes: [{
      // 与新电脑送来的一样带路由默认档；Fable 那一个来源单独设了「高」，菜单里就有「跟随路由」。
      id: 'visual-daily', name: '日常主力', strategy: 'order', effort: 'medium',
      candidates: [
        {
          agentKind: 'cc', providerId: 'anthropic', model: 'claude-fable-5-2', effort: 'high',
          merged: { id: 'auto:anthropic', model: 'claude-fable-5-2' },
        },
        { agentKind: 'codex', providerId: 'openai', model: 'gpt-6-sol', merged: { id: 'auto:openai', model: 'gpt-6-sol' } },
      ],
    }],
    sourceRoutes: [
      { id: 'auto:anthropic', name: 'Anthropic', auto: true, strategy: 'expiring', sources: [...claude, { providerId: ANTIGRAVITY_ID }] },
      { id: 'auto:openai', name: 'OpenAI', auto: true, strategy: 'expiring', sources: [...gpt, byok] },
    ],
    expandedRoutes: [
      ...CLAUDE_MODELS.map((item) => ({
        id: `auto:anthropic::${item.id}`, name: item.name, strategy: 'expiring',
        parent: { id: 'auto:anthropic', name: 'Anthropic', model: item.id },
        candidates: claude.map((member) => ({ agentKind: 'cc', model: item.id, ...member })),
      })),
      ...GPT_MODELS.map((item) => ({
        id: `auto:openai::${item.id}`, name: item.name, strategy: 'expiring',
        parent: { id: 'auto:openai', name: 'OpenAI', model: item.id },
        candidates: [...gpt, ...(BYOK_GPT_IDS.includes(item.id) ? [byok] : [])]
          .map((member) => ({ agentKind: 'codex', model: item.id, ...member })),
      })),
    ],
  };
}

/**
 * 被控电脑选路时各来源的读数(`model-groups:resolve` 的试算)：手机读不到账号的成员(那个插件引擎)靠它写余额；
 * 自带 Key 的来源没有额度可读，不在里面。
 */
export function visualPickerRouteResolve(request?: unknown, now = Date.now()): unknown {
  const value = record(request);
  const deferred = value.existingSession === true ? { supportsDeferredSessionSelection: true as const } : {};
  const trace = [{ providerId: ANTIGRAVITY_ID, quota: { usedPercent: 74, resetAtMs: now + 4 * 24 * 3_600_000 } }];
  const id = text(record(value.selection).id);
  // 试算(只读额度)和没指明路由的请求只带读数，不选来源。
  if (value.dryRun === true || !id) return { trace, ...deferred };
  // 真选路：示例里每条路由都落在排第一的成员上，这次指定的强度和速度原样带回(与被控电脑相同)。
  const route = demoRoute(id);
  const picked = route?.candidates[0];
  if (!route || !picked) return { outcome: 'missing', groupName: '', trace: [], ...deferred };
  const agent = picked.agentKind === 'cc' ? 'claude-code' : picked.agentKind;
  const provider = visualPickerProviders().find((item) => item.id === picked.providerId);
  const models = (provider?.models as Record<string, Array<{ id: string; name: string }>> | undefined)?.[agent] ?? [];
  const context = record(value.context);
  const effort = text(context.effort);
  const fastMode = context.fastMode === 'ultrafast' || context.fastMode === true ? context.fastMode : undefined;
  return {
    outcome: 'routed',
    groupName: route.parent?.name ?? route.name,
    route: {
      agentKind: picked.agentKind, providerId: picked.providerId, model: picked.model,
      ...(picked.accountId ? { accountId: picked.accountId } : {}),
      ...(effort ? { effort } : {}),
      ...(fastMode ? { fastMode } : {}),
    },
    modelName: models.find((item) => item.id === picked.model)?.name ?? picked.model,
    sourceName: provider?.name ?? picked.providerId,
    trace,
    ...deferred,
  };
}

const record = (value: unknown): Record<string, unknown> =>
  (value && typeof value === 'object' ? value as Record<string, unknown> : {});
const text = (value: unknown): string => (typeof value === 'string' ? value : '');

type DemoRoute = {
  id: string;
  name: string;
  parent?: { id: string; name: string };
  candidates: Array<{ agentKind: string; providerId: string; model: string; accountId?: string }>;
};
/** 示例里的一条路由：自己排的，或合并的供应商下某个模型的那一条。不认识的返回 null。 */
function demoRoute(id: string): DemoRoute | null {
  const config = visualPickerModelGroups() as { routes: DemoRoute[]; expandedRoutes: DemoRoute[] };
  return [...config.expandedRoutes, ...config.routes].find((route) => route.id === id) ?? null;
}

/**
 * 示例任务此刻绑着哪条路由，只记在 App 进程内存里。与被控电脑相同：给已有任务换路由先记成「下一条消息起生效」
 * (`pendingSwitch`)；示例不运行 Agent，所以它一直停在待生效，输入框和选择器照常按这条路由显示。
 * 值为 null 表示这条任务解除了绑定(包括示例自带的那条绑定)。
 */
const routeBindings = new Map<string, Record<string, unknown> | null>();

const bindingView = (route: DemoRoute, id: string): Record<string, unknown> => ({
  selection: { type: 'route', id },
  routeName: route.parent?.name ?? route.name,
  ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true } : {}),
  autoSwitch: true,
});

/** 任务绑着的路由(`model-groups:get-session-binding`)；没绑返回 null。 */
export function visualPickerRouteBinding(sessionId: string): Record<string, unknown> | null {
  if (routeBindings.has(sessionId)) return routeBindings.get(sessionId) ?? null;
  return (bundledSessionOverlay(sessionId).modelGroupBinding as Record<string, unknown> | undefined) ?? null;
}

/**
 * 给任务绑路由(`model-groups:bind-session`)。带 `deferSelection` 的记成待生效并回 `{ deferred: true }`；
 * 带 `route` 的是已经换好的，直接记下。`changed` 告诉调用方绑定变了，要把新的绑定推给界面。
 */
export function visualPickerBindRoute(request?: unknown): { changed: boolean; response: unknown } {
  const value = record(request);
  const sessionId = text(value.sessionId);
  if (!sessionId) return { changed: false, response: undefined };
  if (value.selection === null) {
    routeBindings.set(sessionId, null);
    return { changed: true, response: undefined };
  }
  const id = text(record(value.selection).id);
  const route = demoRoute(id);
  if (!route) return { changed: false, response: undefined };
  if (value.deferSelection && typeof value.deferSelection === 'object') {
    const effort = text(record(value.deferSelection).effort);
    routeBindings.set(sessionId, { ...bindingView(route, id), pendingSwitch: true, ...(effort ? { deferredEffort: effort } : {}) });
    return { changed: true, response: { deferred: true } };
  }
  const taskEffortLevel = text(value.taskEffortLevel);
  routeBindings.set(sessionId, {
    ...bindingView(route, id),
    ...(value.taskEffort === true ? { taskEffort: true, ...(taskEffortLevel ? { taskEffortLevel } : {}) } : {}),
  });
  return { changed: true, response: undefined };
}

/** 解除任务的路由绑定(`model-groups:unbind-session`，以及手动选了具体模型)。返回原来是否绑着。 */
export function visualPickerUnbindRoute(sessionId: string): boolean {
  const bound = visualPickerRouteBinding(sessionId) !== null;
  routeBindings.set(sessionId, null);
  return bound;
}

/** 待生效期间只为这个任务改强度(`maker:set-effort` 的 `taskChoice`)：记到待生效的那条路由上。返回是否记下了。 */
export function visualPickerSetPendingRouteEffort(sessionId: string, effort: string): boolean {
  const binding = visualPickerRouteBinding(sessionId);
  if (!binding || binding.pendingSwitch !== true) return false;
  const { deferredEffort: _effort, ...routeBinding } = binding;
  routeBindings.set(sessionId, { ...routeBinding, ...(effort ? { deferredEffort: effort } : {}) });
  return true;
}

const HOUR = 3_600_000;
const claudeUsage = (fiveHourUsed: number, weekUsed: number, weekResetInHours: number, now: number) => ({
  claude: {
    subscriptionType: 'max', updatedAt: now,
    fiveHour: { utilization: fiveHourUsed, resetsAt: Math.round((now + 3 * HOUR) / 1000) },
    sevenDay: { utilization: weekUsed, resetsAt: Math.round((now + weekResetInHours * HOUR) / 1000) },
  },
});
const codexUsage = (fiveHourUsed: number, weekUsed: number, weekResetInHours: number, now: number) => ({
  codex: {
    planType: 'pro', credits: null,
    buckets: { codex: {
      limitId: 'codex',
      primary: { usedPercent: fiveHourUsed, windowMinutes: 300, resetsAt: Math.round((now + 2 * HOUR) / 1000) },
      secondary: { usedPercent: weekUsed, windowMinutes: 10_080, resetsAt: Math.round((now + weekResetInHours * HOUR) / 1000) },
    } },
  },
});
const account = (id: string, identity: string, usage: unknown, extra: Record<string, unknown> = {}) => ({
  id, identity, directory: `/demo/${id}`, status: 'ready', paused: false, running: 0, limit: 3, weight: 1, usage, ...extra,
});

/**
 * 一个供应商的账号池(`maker:subscription-accounts` 的 `read`)；不认识的供应商返回「没有账号池」。
 * 两个 Claude 账号的 5 小时窗口都快用完(这条路由靠插件引擎那一份撑着)；ChatGPT 一个账号 5 小时用完了，另一个的周限
 * 23 小时后重置、还剩 64%(可以尽情用)，第三个暂停着。
 */
export function visualPickerAccountPool(providerId: string, now = Date.now()): unknown {
  const pool = (kind: 'anthropic' | 'openai', accounts: unknown[]) =>
    ({ providerId, kind, configured: true, strategy: 'expiring', accounts });
  if (providerId === 'anthropic') return pool('anthropic', [
    account('personal', 'mia@example.test', claudeUsage(98, 61, 70, now)),
    account('second', 'studio@example.test', claudeUsage(96, 74, 110, now)),
  ]);
  if (providerId === 'openai') return pool('openai', [
    account('default', 'mia@example.test', codexUsage(100, 58, 80, now)),
    account('second', 'lab@example.test', codexUsage(12, 36, 23, now)),
    account('third', 'old@example.test', codexUsage(0, 0, 100, now), { paused: true }),
  ]);
  return { providerId, configured: false, strategy: 'order', accounts: [] };
}

/** 任务此刻落在的那个账号的用量(`maker:usage:claude-subscription`)：任务详情里「正在用」那几行。 */
export function visualPickerClaudeUsage(now = Date.now()): unknown {
  return { providerId: 'anthropic', ...claudeUsage(96, 74, 110, now).claude };
}

/**
 * 哪几条示例任务带着模型来源：一条绑着合并的供应商(用量写这条路由一共剩多少)，一条用着有几个账号的供应商。
 * 其余任务照旧没有来源。
 */
export function visualPickerSessionOverlay(sessionId: string): Record<string, unknown> {
  const bundled = bundledSessionOverlay(sessionId);
  // 在示例里换过路由(或解除过)的任务，按换过之后的绑定显示。
  return routeBindings.has(sessionId) ? { ...bundled, modelGroupBinding: routeBindings.get(sessionId) ?? null } : bundled;
}

function bundledSessionOverlay(sessionId: string): Record<string, unknown> {
  if (sessionId === 'visual-pending') return {
    providerId: 'anthropic', model: 'claude-sonnet-5-5',
    modelGroupBinding: {
      selection: { type: 'route', id: 'auto:anthropic::claude-sonnet-5-5' }, routeName: 'Sonnet 5.5',
      parentId: 'auto:anthropic', parentName: 'Anthropic', isSourceRoute: true, autoSwitch: true,
    },
  };
  if (sessionId === 'visual-running') return { providerId: 'openai', model: 'gpt-6-sol' };
  return {};
}
