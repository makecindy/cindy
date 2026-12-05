// Desktop relay admission + real BYOK synchronizer, with fake catalog publication,
// proxy and ledger sinks. Review D/E: a live grant survives unrelated changes,
// not key rotation; accounting distinguishes the executor from the billed source.
// The loopback tests exercise transport, not these Desktop ports. Tier: unit.
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ByokProvider, Provider } from '@cindy/model-providers';
import type { openEnterpriseModelRelay } from '../enterpriseModelRelay.js';

type Relay = Parameters<typeof openEnterpriseModelRelay>[0];
const modelId = 'byok-fixture/sonnet';
const providerId = 'byok-fixture';
const harnessKey = 'fixture-plugin:droid';
const state = vi.hoisted(() => ({
  providers: [] as Provider[],
  generations: new Map<string, number>(),
  fetch: vi.fn(),
  opened: vi.fn<(...args: [Relay]) => Promise<Awaited<ReturnType<typeof openEnterpriseModelRelay>>>>(),
  record: vi.fn(async (_data: unknown) => {}),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'fixture-owner',
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: vi.fn(),
}));
vi.mock('../../authManager.js', () => ({ onAuthStateChange: vi.fn() }));
vi.mock('../../cindy-brain/index.js', () => ({
  findGhostForInstanceId: () => ({
    enabled: true, dir: '/fixtures/enterprise-plugin', approval: { state: 'approved', revision: '1' },
    approvedEnterpriseModelRelay: ['droid'],
  }),
  readEnterpriseModelRelayOrganization: () => 'org-fixture',
}));
vi.mock('../../cindy-brain/pluginHarnesses.js', () => ({
  getPluginHarnessRegistry: () => ({
    list: () => [{ key: harnessKey, ghostId: 'fixture-plugin', harnessId: 'droid', name: 'Factory Droid', enterpriseModelRelay: true }],
    onChange: vi.fn(),
  }),
}));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: vi.fn() }));
vi.mock('../../usageBroadcaster.js', () => ({ recordModelTurnUsage: state.record, rebroadcastTodaySpend: vi.fn() }));
vi.mock('../../usage/turnUsageAdmission.js', () => ({
  turnUsageAdmission: { run: async (allowed: () => boolean, write: () => Promise<void>) => { if (allowed()) await write(); } },
}));
vi.mock('../active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: state.providers }),
  setManagedProviders: (providers: Provider[]) => { state.providers = providers; },
  onActiveCatalogChanged: vi.fn(),
}));
vi.mock('../provider-route.js', () => ({
  beginProviderRouteMutation: (id: string) => Object.assign(() => {}, {
    commit: () => state.generations.set(id, (state.generations.get(id) ?? 0) + 1),
  }),
  getProviderRouteCredentialRevision: (id: string) => state.generations.get(id) ?? 0,
}));
vi.mock('../enterpriseModelRelay.js', () => ({ openEnterpriseModelRelay: state.opened }));
vi.mock('../model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({}),
  getHostModelAccessStore: () => ({ onChanged: vi.fn() }),
}));
vi.mock('../plugin-engine-prefs-store.js', () => ({ readPluginEnginePrefs: () => ({}), onPluginEnginePrefsChanged: vi.fn() }));
vi.mock('../outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.fetch }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://fixture.invalid' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }) }));
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';
import { MAKER_INVOKE } from '../../maker-ipc/channels.js';
import { createByokRuntime } from '../../model-access/byokRuntime.js';
import { openDesktopEnterpriseModelRelay } from '../enterpriseModelRelay.desktop.js';

const selectedModel: ByokProvider['models'][number] = {
  id: modelId, name: 'Sonnet', mode: 'chat', contextWindow: 128000, agents: ['claude-code'],
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
};
const initial = {
  id: providerId, name: 'Enterprise fixture', connectionRevision: 1,
  models: [selectedModel],
};
async function setup() {
  const runtime = createByokRuntime();
  runtime.setOwner({ scope: 'fixture-owner', organizationId: 'org-fixture' });
  let revision = 0;
  async function sync(provider: typeof initial & { imageBinding?: ByokProvider['imageBinding'] } = initial, apiKey = 'invalid-fixture-key') {
    state.fetch.mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'org-fixture', revision: String(++revision), providers: [provider] })
      .mockResolvedValueOnce({ schemaVersion: 1, organizationId: 'org-fixture', credentials: [{
        providerId, connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.fixture.invalid/v1', apiKey,
      }] });
    await runtime.sync();
    expect(runtime.getStatus().state).toBe('ready');
  }
  await sync();
  await openDesktopEnterpriseModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task');
  const relay = state.opened.mock.lastCall![0];
  expect(relay.current()).toBe(true);
  return { sync, relay };
}

describe('Desktop enterprise relay authority and accounting', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    state.generations.clear();
    state.providers = [];
  });

  it.each([
    { cause: 'an unrelated Codex model', next: { ...initial, models: [...initial.models, {
      id: 'byok-fixture/codex', name: 'Codex', mode: 'chat', contextWindow: 128000, agents: ['codex'],
      perAgent: { codex: { wireProtocol: 'openai-responses' } },
    }] } },
    { cause: 'an image binding change', next: { ...initial, imageBinding: {
      enabled: true, modelId: 'image', wireModel: 'image', litellmModel: 'byok-fixture/image', supportsEdit: true,
    } } },
  ])('keeps a running relay for $cause but revokes it on real key rotation', async ({ next }) => {
    const { relay, sync } = await setup();
    const before = state.generations.get(providerId);
    await sync(next);
    expect(state.generations.get(providerId)).not.toBe(before); // the existing Codex stamp still changes
    expect(relay.current()).toBe(true);
    await sync(next, 'invalid-rotated-fixture-key');
    expect(relay.current()).toBe(false);
  });

  // Review G: the existing host authorization remains authoritative when the action
  // arrives from a phone or a shared-task guest. These real async contexts previously
  // prevented the relay from opening, despite the same task and local credentials.
  it.each([
    { caller: 'same-account phone', channel: MAKER_INVOKE.INPUT_ENQUEUE, guest: false },
    { caller: 'shared-task guest', channel: MAKER_INVOKE.INPUT_ENQUEUE, guest: true },
    { caller: 'same-account steer', channel: MAKER_INVOKE.INPUT_STEER, guest: false },
    { caller: 'same-account compact', channel: MAKER_INVOKE.INPUT_COMPACT, guest: false },
  ])('allows a local relay to open for $caller input', async ({ channel, guest }) => {
    await setup();
    state.opened.mockClear();
    const sharedTask = guest ? {
      author: { accountId: 'guest', displayName: 'Guest', memberId: 'm', sharedTaskId: 'share', sessionId: 'fixture-task' },
      isCurrent: () => true, authorize: () => true,
    } : undefined;
    await runDeviceLinkInvokeContext({
      channel, controllerDeviceId: 'phone', controllerPlatform: 'ios', ...(sharedTask ? { sharedTask } : {}),
    }, () => openDesktopEnterpriseModelRelay(harnessKey, { providerId, model: modelId }, 'fixture-task'));
    expect(state.opened).toHaveBeenCalledOnce();
    const relay = state.opened.mock.lastCall![0];
    expect(relay.metadata.modelId).toBe(modelId);
    expect(relay.current()).toBe(true);
  });

  it('labels the accounting row with the executing engine and bills the BYOK supplier', async () => {
    const { relay } = await setup();
    relay.recordUsage({ input_tokens: 4, output_tokens: 3 }, 20);
    expect(state.record).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      providerId: `acp-plugin:${harnessKey}@${providerId}`, engineName: 'Factory Droid',
      sessionId: 'fixture-task', model: modelId, attribution: { provider: providerId, billingSource: 'provider' },
    }));
  });
});
