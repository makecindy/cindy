import { mountPage } from '../../ui-page/harness';
import { SettingsCard } from '../../../src/renderer/components/ui/settings-rows';
import { ProviderAllocationRows } from '../../../src/renderer/components/settings/ModelGroupsAutoRoutes';
import { ProviderOpenerContext } from '../../../src/renderer/components/settings/ProviderLink';
import type { ProviderView } from '@cindy/model-providers';

// One built-in provider whose account pool holds two accounts, one of them not verified right now (so the provider
// reports fewer verified logins than accounts), one grouped across three computers, and a plugin engine with two
// accounts of its own.
const local = [{
  id: 'anthropic', name: 'Anthropic', source: 'builtin', agents: ['claude-code'], auth: { method: 'oauth' }, connected: true,
  routing: { 'claude-code': {} }, models: { 'claude-code': [] }, subscriptionAccountPool: 'anthropic', subscriptionAccountKeys: undefined,
}, {
  id: 'openai', name: 'OpenAI', source: 'builtin', agents: ['codex'], auth: { method: 'oauth' }, connected: true,
  routing: { codex: {} }, models: { codex: [] },
}] as unknown as ProviderView[];
const computer = (key: string, label?: string) => ({
  key, kind: label ? 'device' as const : 'local' as const, agentDeviceId: label ? key : null, providerId: 'openai',
  ...(label ? { label } : {}), limit: 4, weight: 1, paused: false,
});
const groups = { openai: { strategy: 'expiring', autoSwitch: true, members: [computer('local'), computer('mini', 'Mac mini'), computer('studio', 'Mac Studio')] } };
const ENGINE_ID = 'acp-plugin:demo-engine:agy';
const engines = [{ key: 'demo-engine:agy', providerId: ENGINE_ID, ghostId: 'demo-engine', harnessId: 'agy', name: 'Antigravity',
  availability: { state: 'available' }, models: [], permissionModes: [], defaultPermissionMode: 'ask', accounts: { methods: [] } }];

const account = (id: string, identity: string) => ({ id, identity, paused: false, limit: 4, weight: 1, directory: id, status: 'ready', running: 0 });
const pools: Record<string, { providerId: string; configured: boolean; strategy: string; accounts: ReturnType<typeof account>[] }> = {
  anthropic: { providerId: 'anthropic', configured: true, strategy: 'expiring', accounts: [account('default', 'sub1@example.com'), account('third', 'sub3@example.com')] },
  [ENGINE_ID]: { providerId: ENGINE_ID, configured: true, strategy: 'expiring', accounts: [account('default', 'kai@example.com'), account('second', 'mo@example.com')] },
};
const calls: { commands: unknown[]; opened: string[] } = { commands: [], opened: [] };
Object.assign(window, { allocationFixture: {
  calls, engines, groups,
  local: { providers: local, providerOrder: local.map((item) => item.id), loading: false, error: null, unsupported: false, refetch: async () => {}, ownerGeneration: 1 },
} });

void mountPage({
  host: (ctx) => {
    if (typeof ctx.data.strategy === 'string') for (const pool of [...Object.values(pools), groups.openai]) pool.strategy = ctx.data.strategy;
    return { subscriptionAccounts: {
      command: async (command: { action: string; providerId: string }) => {
        const pool = pools[command.providerId]!;
        if (command.action !== 'read') calls.commands.push(command);
        return { ...pool, accounts: [...pool.accounts] };
      },
      onChanged: () => () => {},
    } };
  },
  render: () => (
    <main className="mx-auto w-full max-w-[760px] p-6">
      {/* The provider page hands down how to open a provider; here it only records the call. */}
      <ProviderOpenerContext.Provider value={(source) => () => { calls.opened.push(source.providerId); }}>
        <SettingsCard><ProviderAllocationRows config={{ routes: [] }} /></SettingsCard>
      </ProviderOpenerContext.Provider>
    </main>
  ),
});
