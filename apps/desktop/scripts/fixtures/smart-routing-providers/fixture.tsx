import { useState, useTransition } from 'react';
import { BUNDLED_CATALOG } from '@cindy/model-providers';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { ProvidersSection } from '../../../src/renderer/components/settings/ProvidersSection';
import { mountPage, subscription, forbid } from '../../ui-page/harness';
import type { ModelGroupCandidate, ModelGroupSelection, ModelGroupsConfig } from '../../../src/shared/modelGroups';
import type { SubscriptionAccountCommand } from '../../../src/shared/subscriptionAccounts';

// The isolated HTTP fixture lacks secure-context randomUUID; these are only correlation ids for mock commands.
if (!crypto.randomUUID) {
  let sequence = 0;
  crypto.randomUUID = () => `00000000-0000-4000-8000-${String(++sequence).padStart(12, '0')}`;
}

// One computer set up the way a heavy user has it: an OpenAI provider holding two accounts plus a second OpenAI-family
// connection (so the two combine into one automatic route), Anthropic holding two accounts on its own, a single xAI
// connection, and a plugin engine with two accounts. The engine is another brand's, but it also offers two of the GPT
// models: the OpenAI route counts it as one more source for those two only, and it stays listed on its own.
const model = (id: string, name: string, sortOrder: number) => ({ id, name, group: 'g', sortOrder, contextWindow: 272_000, efforts: ['low', 'medium', 'high'], defaultEffort: 'medium' });
const GPT = [model('gpt-6-astra', 'GPT-6-Astra', 0), model('gpt-6-sol', 'GPT-6-Sol', 1), model('gpt-6-luna', 'GPT-6-Luna', 2)];
// A model both OpenAI-family members offer but keep out of their own pickers (display switch off by catalog default).
const MINI = { ...model('gpt-5-mini', 'GPT-5-Mini', 3), defaultEnabled: false };
const ROUTE_MODELS = [...GPT, MINI];
const CLAUDE = [model('claude-opus', 'Opus 5.5', 0), model('claude-sonnet', 'Sonnet 5.5', 1)];
const builtin = (id: string, extra: Record<string, unknown>) => ({
  ...BUNDLED_CATALOG.providers.find((item) => item.id === id)!, connected: true, remoteInvocationEnabled: false, ...extra,
});
const providers = [
  builtin('openai', { name: 'OpenAI · work@example.com', agents: ['codex'], models: { codex: ROUTE_MODELS }, subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['oa-1', 'oa-2'] }),
  builtin('anthropic', { models: { 'claude-code': CLAUDE }, subscriptionAccountPool: 'anthropic', subscriptionAccountKeys: ['an-1', 'an-2'] }),
  builtin('xai', { name: 'xAI · work@example.com', agents: ['codex'], models: { codex: [model('grok-5', 'Grok 5', 0)] } }),
  { id: 'byok-1', name: 'OpenAI-Codex', source: 'organization', logoKind: 'openai-spectrum', agents: ['codex'], auth: { method: 'api-key' }, connected: true,
    routing: { codex: {} }, models: { codex: [...GPT.slice(0, 2), MINI] } },
];
const snapshot = { providers, providerOrder: providers.map((item) => item.id), ownerGeneration: 1, loading: false, error: null, refetch: async () => {} };

const ENGINE_KEY = 'demo-engine:agy';
const ENGINE_ID = `acp-plugin:${ENGINE_KEY}`;
const engines = [{ key: ENGINE_KEY, providerId: ENGINE_ID, ghostId: 'demo-engine', harnessId: 'agy', name: 'Antigravity',
  availability: { state: 'available' }, models: [{ id: 'gemini-4', name: 'Gemini 4' }], permissionModes: [], defaultPermissionMode: 'ask',
  accounts: { methods: [{ id: 'browser', label: 'Browser', kind: 'browser' }] }, reportsUsage: true }];

// Example quota snapshots in the host's own formats.
const nowSeconds = Math.floor(Date.now() / 1000);
const claudeUsage = (session: number, week: number) => ({ claude: { source: 'oauth-endpoint' as const, updatedAt: Date.now(),
  fiveHour: { utilization: session, resetsAt: nowSeconds + 4 * 3600 }, sevenDay: { utilization: week, resetsAt: nowSeconds + 121 * 3600 }, scoped: [] } });
const codexUsage = (session: number, week: number) => ({ codex: { buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(),
  primary: { usedPercent: session, windowMinutes: 300, resetsAt: nowSeconds + 4 * 3600 },
  secondary: { usedPercent: week, windowMinutes: 10_080, resetsAt: nowSeconds + 121 * 3600 } } }, credits: null } });
const pluginUsage = (remainingPercent: number) => ({ plugin: { updatedAt: Date.now(), windows: [{ label: 'Weekly', remainingPercent, resetsAt: Date.now() + 2 * 86_400_000 }] } });
const account = (id: string, identity: string, plan: string, usage: unknown) => ({
  id, identity, plan, usage, paused: false, limit: 4, weight: 1, directory: `/Users/alex/.${id}`, status: 'ready', running: 0,
});
type Pool = { providerId: string; configured: boolean; strategy: string; accounts: ReturnType<typeof account>[]; pluginEngine?: unknown };
const pools: Record<string, Pool> = {
  openai: { providerId: 'openai', configured: true, strategy: 'expiring', accounts: [
    account('default', 'work@example.com', 'pro', codexUsage(15, 24)), account('oa-second', 'home@example.com', 'plus', codexUsage(40, 15)),
  ] },
  anthropic: { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [
    account('default', 'work@example.com', 'max', claudeUsage(100, 100)), account('an-second', 'side@example.com', 'max', claudeUsage(21, 38)),
  ] },
  [ENGINE_ID]: { providerId: ENGINE_ID, configured: true, strategy: 'expiring', pluginEngine: { key: ENGINE_KEY, methods: engines[0]!.accounts.methods, separate: false }, accounts: [
    account('default', 'work@example.com', 'Pro', pluginUsage(71)), account('agy-second', 'home@example.com', 'Pro', pluginUsage(11)),
  ] },
};

// What the main process hands to the settings page: the two OpenAI-family providers combined automatically, and that
// route expanded on every model both of them offer.
const gpt = (providerId: string, id: string): ModelGroupCandidate => ({ agentKind: 'codex', providerId, model: id });
// As the main process does on every read: what the user set on the route is carried into each expanded model (hidden
// for "not shown", `shown` for "shown whatever the members say"); a model the members disabled is not expanded and
// comes along as `stoppedModels`. Whether an unset model is listed follows the members' own display switches, which
// the page reads itself: GPT-5-Mini is one the members keep out of their pickers (off by catalog default).
const STOPPED = [{ model: 'gpt-4-legacy', name: 'GPT-4-Legacy' }];
const OPENAI_ACCOUNTS = ['default', 'oa-second'];
// The two GPT models the plugin engine offers under the same names.
const LENT = ['gpt-6-sol', 'gpt-6-luna'];
const effective = (stored: ModelGroupsConfig): ModelGroupsConfig => {
  const set = stored.autoModelShown?.['auto:openai'] ?? {};
  return {
    ...stored,
    sourceRoutes: [{ id: 'auto:openai', name: 'OpenAI · work@example.com', strategy: stored.autoStrategy?.['auto:openai'] ?? 'expiring', auto: true,
      ...(stored.hiddenAuto?.includes('auto:openai') ? { hidden: true as const } : {}),
      // The OpenAI provider holds two accounts: each one is a source of the route in its own right.
      sources: [...OPENAI_ACCOUNTS.map((accountId) => ({ providerId: 'openai', accountId })), { providerId: 'byok-1' },
        { providerId: ENGINE_ID, sameModelsOnly: true as const }],
      ...(Object.keys(set).length > 0 ? { modelShown: set } : {}),
      stoppedModels: STOPPED }],
    routes: ROUTE_MODELS.map((item) => ({
      id: `src:${item.id}`, name: item.name, strategy: 'expiring' as const,
      parent: { id: 'auto:openai', name: 'OpenAI · work@example.com', model: item.id },
      candidates: [...OPENAI_ACCOUNTS.map((accountId) => ({ ...gpt('openai', item.id), accountId })), ...(item.id === 'gpt-6-luna' ? [] : [gpt('byok-1', item.id)]),
        ...(LENT.includes(item.id) ? [{ agentKind: 'acp' as const, providerId: ENGINE_ID, model: item.id }] : [])],
      ...(set[item.id] === false ? { hidden: true as const } : {}),
      ...(set[item.id] === true ? { shown: true as const } : {}),
    })),
  };
};
let config: ModelGroupsConfig = effective({ routes: [] });
const USED: Record<string, number> = { openai: 24, 'byok-1': 40, [ENGINE_ID]: 30 };

const calls: { commands: SubscriptionAccountCommand[] } = { commands: [] };
Object.assign(window, { providerSourcesFixture: {
  snapshot, engines, calls,
  get config() { return config; },
  devices: [] as unknown[], catalogs: new Map<string, unknown>(), received: { received: [], loaded: true },
} });
const emit = (name: string, payload: unknown) => (window as unknown as { __uiPage: { emit(name: string, payload: unknown): void } }).__uiPage.emit(name, payload);

/** The settings page switches between the provider page and Smart routing in a transition, as SettingsView does. */
function Page() {
  const [routing, setRouting] = useState(true);
  const [, startTransition] = useTransition();
  return <ProvidersSection routing={routing} onRoutingChange={(next) => startTransition(() => setRouting(next))} />;
}

void mountPage({
  route: '/settings?tab=model-groups',
  host: () => ({
    subscriptionAccounts: {
      command: async (command: SubscriptionAccountCommand) => {
        const pool = pools[command.providerId];
        if (!pool) return { providerId: command.providerId, configured: false, strategy: 'expiring', accounts: [] };
        if (command.action !== 'read') calls.commands.push(command);
        if (command.action === 'reorder') pool.accounts = command.accountIds.map((id) => pool.accounts.find((item) => item.id === id)!);
        else if (command.action === 'configure') {
          if (command.strategy) pool.strategy = command.strategy;
          pool.accounts = pool.accounts.map((item) => (item.id === command.accountId
            ? { ...item, ...(command.paused !== undefined ? { paused: command.paused } : {}), ...(command.weight !== undefined ? { weight: command.weight } : {}) } : item));
        } else if (command.action !== 'read') throw new Error('Fixture does not sign in or remove real accounts');
        // Other views of the same pool (the routing map, the allocation row) re-read on this push, as with the real host.
        if (command.action !== 'read') queueMicrotask(() => emit('subscriptionAccountsChanged', { providerId: command.providerId }));
        return { ...pool, accounts: [...pool.accounts] };
      },
      onChanged: subscription('subscriptionAccountsChanged'),
      existingLogins: async () => ({ computer: 'This Mac', candidates: [] }),
    },
    modelGroups: {
      get: async () => config,
      set: async (next: ModelGroupsConfig) => { config = effective(next); return config; },
      decisions: async () => [],
      resolve: async ({ selection }: { selection: ModelGroupSelection }) => {
        const route = config.routes.find((item) => item.id === selection.id);
        return { outcome: 'routed', trace: (route?.candidates ?? []).map((candidate) => ({ ...candidate, modelName: candidate.model, sourceName: candidate.providerId,
          state: 'standby', why: 'expiring', quota: { usedPercent: USED[candidate.providerId] ?? 0, resetsAt: null, resetAtMs: Date.now() + 3 * 86_400_000, windowMs: 7 * 86_400_000 } })) };
      },
    },
    maker: {
      listProviders: async () => snapshot,
      scanLocalCli: async () => ({ detections: [] }),
      requestProviderModelsAutoRefresh: async () => ({ ok: true }),
      onProvidersChanged: subscription('providersChanged'),
      setProviderOrder: forbid('setProviderOrder'),
      setProviderRunLocation: async () => ({ ok: true }),
      listProviderPresets: async () => ({ presets: BUNDLED_CATALOG.presets ?? [] }),
      getModelContextLimit: async () => ({ limit: 272_000, isCustomized: false }),
      getCapabilities: async () => ({ availableModels: [], effortLevels: [], permissionModes: [] }),
      onProviderOAuthProgress: subscription('providerOAuthProgress'),
    },
    // The organization connection reads whether its key is ready.
    modelAccess: { getByokStatus: async () => ({ state: 'ready', providers: [{ providerId: 'byok-1', state: 'ready' }] }) },
    deviceLink: { getState: async () => ({ remoteControlEnabled: false }) },
    providerShare: { command: async () => ({ ready: true, providerIds: [] }), onOwnedChanged: subscription('ownedChanged') },
    providerGroup: { command: async (command: { action: string }) => (command.action === 'list' ? {} : { ready: true, providerIds: [] }), onChanged: subscription('groupChanged') },
  }),
  render: () => <div className="h-screen p-5"><Page /><ToastContainer /></div>,
});
