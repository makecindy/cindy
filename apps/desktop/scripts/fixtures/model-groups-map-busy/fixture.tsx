import { mountPage } from '../../ui-page/harness';
import { ModelGroupsOverview } from '../../../src/renderer/components/settings/ModelGroupsOverview';
import { ProviderOpenerContext } from '../../../src/renderer/components/settings/ProviderLink';
import type { ProviderView } from '@cindy/model-providers';
import type { ModelGroupCandidate, ModelGroupsConfig, ModelGroupSelection } from '../../../src/shared/modelGroups';

// A busy setup reported from the field (2026-11-28): two other computers of the user's own, shares from two people,
// a plugin engine that exists in three places, and two routes with the same name. Most sources are not on this computer.
const provider = (id: string, name: string, agent: 'codex' | 'claude-code', models: [string, string][], extra: Record<string, unknown> = {}) => ({
  id, name, source: 'builtin', agents: [agent], auth: { method: 'api-key' }, connected: true, routing: { [agent]: {} }, remoteInvocationEnabled: true,
  models: { [agent]: models.map(([modelId, modelName], sortOrder) => ({ id: modelId, name: modelName, group: 'g', sortOrder, contextWindow: 400000 })) },
  ...extra,
}) as unknown as ProviderView;
const GPT: [string, string][] = [['gpt-6-astra', 'GPT-6-Astra'], ['gpt-6-sol', 'GPT-6-Sol']];
const CLAUDE: [string, string][] = [['claude-opus', 'Opus 5.5']];
const AGY: [string, string][] = [['gemini-4', 'Gemini 4']];
const DASH = 'share:11111111-1111-4111-8111-111111111111';
const LIYI = 'share:22222222-2222-4222-8222-222222222222';

const catalog = (providers: ProviderView[]) => ({ providers, providerOrder: providers.map((item) => item.id), loading: false, error: null,
  unsupported: false, refetch: async () => {}, ownerGeneration: 1 });
const account = (id: string, identity: string, used: number) => ({ id, identity, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0,
  usage: { codex: { buckets: { codex: { limitId: 'codex', limitName: null, updatedAt: Date.now(), primary: { usedPercent: used, windowMinutes: 300, resetsAt: Math.floor(Date.now() / 1000) + 3600 }, secondary: null } }, credits: null } } });

const gpt = (providerId: string, agentDeviceId?: string): ModelGroupCandidate => ({ agentKind: 'codex', providerId, model: 'gpt-6-astra', ...(agentDeviceId ? { agentDeviceId } : {}) });
const claude = (providerId: string, agentDeviceId: string): ModelGroupCandidate => ({ agentKind: 'cc', providerId, model: 'claude-opus', agentDeviceId });
const agy = (agentDeviceId: string): ModelGroupCandidate => ({ agentKind: 'codex', providerId: 'agy', model: 'gemini-4', agentDeviceId });
const children = (id: string, name: string, count: number, candidates: ModelGroupCandidate[]) => Array.from({ length: count }, (_, index) => ({
  id: `src:${id}:${index}`, name: `${name} ${index + 1}`, strategy: 'expiring' as const, parent: { id, name }, candidates,
}));
const OPENAI = [gpt('openai'), gpt('openai-c', 'mbp'), gpt('openai-z', 'mini'), gpt('byok-1')];
const config: ModelGroupsConfig = {
  sourceRoutes: [
    { id: 'auto:antigravity', name: 'Antigravity', strategy: 'expiring', auto: true, sources: [{ providerId: 'agy', agentDeviceId: DASH }, { providerId: 'agy', agentDeviceId: 'mbp' }] },
    { id: 'auto:openai', name: 'OpenAI', strategy: 'expiring', auto: true, sources: OPENAI.map(({ providerId, agentDeviceId }) => ({ providerId, ...(agentDeviceId ? { agentDeviceId } : {}) })) },
    { id: 'auto:anthropic', name: 'mgplay', strategy: 'expiring', auto: true, sources: [{ providerId: 'mgplay', agentDeviceId: LIYI }, { providerId: 'anthropic', agentDeviceId: DASH }] },
    { id: 'mine-agy', name: 'Antigravity', strategy: 'order', sources: [{ providerId: 'agy', agentDeviceId: DASH }, { providerId: 'agy', agentDeviceId: 'mbp' }] },
  ],
  routes: [
    { id: 'mine', name: '大神', strategy: 'expiring', candidates: [claude('mgplay', LIYI), claude('anthropic', DASH)] },
    ...children('auto:antigravity', 'Gemini', 11, [agy(DASH), agy('mbp')]),
    ...children('auto:openai', 'GPT', 18, OPENAI),
    ...children('auto:anthropic', 'Claude', 7, [claude('mgplay', LIYI), claude('anthropic', DASH)]),
    ...children('mine-agy', 'Gemini', 11, [agy(DASH), agy('mbp')]),
  ],
};
const USED: Record<string, number | undefined> = { 'mbp:agy': 69, ':openai': 90, 'mini:openai-z': 66, [`${DASH}:anthropic`]: 96 };

void mountPage({
  host: (ctx) => {
    // `accounts`: the same setup when this computer's own OpenAI also holds two accounts and its Anthropic holds two.
    const accounts = ctx.data.accounts === true;
    const local = [
      provider('openai', 'OpenAI', 'codex', GPT, accounts ? { subscriptionAccountPool: 'openai', subscriptionAccountKeys: ['a', 'b'] } : {}),
      provider('byok-1', 'OpenAI-Codex', 'codex', GPT, { source: 'organization', logoKind: 'openai-spectrum' }),
      ...(accounts ? [provider('anthropic', 'Anthropic', 'claude-code', CLAUDE, { subscriptionAccountPool: 'anthropic', subscriptionAccountKeys: ['a', 'b'] })] : []),
    ];
    Object.assign(window, { overviewFixture: {
      selectable: { devices: [{ deviceId: 'mbp', name: 'MBP-M5' }, { deviceId: 'mini', name: 'Chris的Mac mini' }] },
      shareName: { nameFor: (id: string) => ({ [DASH]: '来自 dash 的分享', [LIYI]: '来自 李毅 的分享' }[id] ?? null) },
      engines: [], groups: {},
      local: catalog(local), empty: catalog([]),
      remote: {
        mbp: catalog([provider('agy', 'Antigravity', 'codex', AGY, { logoKind: 'antigravity' }), provider('openai-c', 'OpenAI · chrisz@example.com', 'codex', GPT)]),
        mini: catalog([provider('openai-z', 'OpenAI · zky@example.com', 'codex', GPT)]),
        [DASH]: catalog([provider('agy', 'Antigravity', 'codex', AGY, { logoKind: 'antigravity' }), provider('anthropic', 'Anthropic', 'claude-code', CLAUDE)]),
        [LIYI]: catalog([provider('mgplay', 'mgplay', 'claude-code', CLAUDE, { logoKind: 'anthropic' })]),
      },
    } });
    return {
      subscriptionAccounts: {
        command: async ({ providerId }: { providerId: string }) => (accounts && (providerId === 'openai' || providerId === 'anthropic')
          ? { providerId, configured: true, strategy: 'expiring', accounts: [account('a', 'chris@example.com', 90), account('b', 'studio@example.com', 35)] }
          : Promise.reject(new Error('no pool'))),
        onChanged: () => () => {},
      },
      modelGroups: {
        decisions: async () => [{ at: Date.now() - 60_000, groupType: 'route', groupId: 'src:auto:anthropic:0', groupName: 'mgplay', outcome: 'routed', ...claude('anthropic', DASH),
          modelName: 'Opus 5.5', sourceName: 'Anthropic', effort: 'high', why: 'expiring', quota: { usedPercent: 96, resetAtMs: Date.now() + 86_400_000, windowMs: 7 * 86_400_000 } }],
        resolve: async ({ selection }: { selection: ModelGroupSelection }) => {
          const route = config.routes.find((item) => item.id === selection.id)!;
          return { outcome: 'routed', trace: route.candidates.map((candidate) => {
            const used = USED[`${candidate.agentDeviceId ?? ''}:${candidate.providerId}`];
            return { ...candidate, modelName: candidate.model, sourceName: candidate.providerId, state: 'standby', why: 'expiring',
              quota: used === undefined ? null : { usedPercent: used, resetAtMs: Date.now() + 3 * 86_400_000, windowMs: 7 * 86_400_000 } };
          }) };
        },
      },
    };
  },
  render: () => (
    <main className="mx-auto w-full max-w-[920px] p-6">
      <ProviderOpenerContext.Provider value={() => () => {}}>
        <ModelGroupsOverview config={config} onOpenRoute={() => {}} onOpenSourceRoute={() => {}} />
      </ProviderOpenerContext.Provider>
    </main>
  ),
});
