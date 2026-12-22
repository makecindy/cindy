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
const BYOK_GPT_IDS = ['gpt-6-astra', 'gpt-6.1-sol', 'gpt-6-sol', 'gpt-6-luna'];

const ANTIGRAVITY_ID = 'acp-plugin:visual-antigravity:agy';
const GEMINI_ENGINE_MODELS = ['gemini-4-neon', 'gemini-4-carbon'];
const CLAUDE_ENGINE_MODELS = ['claude-opus-5-5', 'claude-sonnet-5-5'];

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

export function visualPickerRouteResolve(request?: unknown, now = Date.now()): unknown {
  const value = record(request);
  const deferred = value.existingSession === true ? { supportsDeferredSessionSelection: true as const } : {};
  const trace = [{ providerId: ANTIGRAVITY_ID, quota: { usedPercent: 74, resetAtMs: now + 4 * 24 * 3_600_000 } }];
  const id = text(record(value.selection).id);
  if (value.dryRun === true || !id) return { trace, ...deferred };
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
function demoRoute(id: string): DemoRoute | null {
  const config = visualPickerModelGroups() as { routes: DemoRoute[]; expandedRoutes: DemoRoute[] };
  return [...config.expandedRoutes, ...config.routes].find((route) => route.id === id) ?? null;
}

const routeBindings = new Map<string, Record<string, unknown> | null>();

const bindingView = (route: DemoRoute, id: string): Record<string, unknown> => ({
  selection: { type: 'route', id },
  routeName: route.parent?.name ?? route.name,
  ...(route.parent ? { parentId: route.parent.id, parentName: route.parent.name, isSourceRoute: true } : {}),
  autoSwitch: true,
});

export function visualPickerRouteBinding(sessionId: string): Record<string, unknown> | null {
  if (routeBindings.has(sessionId)) return routeBindings.get(sessionId) ?? null;
  return (bundledSessionOverlay(sessionId).modelGroupBinding as Record<string, unknown> | undefined) ?? null;
}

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

export function visualPickerUnbindRoute(sessionId: string): boolean {
  const bound = visualPickerRouteBinding(sessionId) !== null;
  routeBindings.set(sessionId, null);
  return bound;
}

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

export function visualPickerClaudeUsage(now = Date.now()): unknown {
  return { providerId: 'anthropic', ...claudeUsage(96, 74, 110, now).claude };
}

export function visualPickerSessionOverlay(sessionId: string): Record<string, unknown> {
  const bundled = bundledSessionOverlay(sessionId);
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
