import { expect, it, onTestFinished, vi } from 'vitest';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { isProviderDisabled, remoteProviderDisableKey, type Provider } from '@cindy/model-providers';
import { isPluginEngineKind } from '../../../shared/agentKindConversion.js';
import { validateGhostManifest, type InstalledGhost } from '../../../shared/ghost.js';
import { deliveryNamespaceFields, installedGhostStoragePart, parsePluginInstanceId } from '../../../shared/pluginIdentity.js';
import { matchingHostRoutedPluginHarnesses, pluginEngineHostRoutedProviderId } from '../../../shared/pluginEngines.js';
import { createGhostProductionCallbacks } from '../../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { loadGhostFirstPartyFactsLoader } from '../../cindy-brain/ghostFirstPartyFacts.js';
import { byokModelRelayOrganization } from '../../cindy-brain/ghostFirstPartyPrivilege.js';
import { GhostInstallReceiptStore, createGhostInstallReceipt } from '../../cindy-brain/ghostInstallReceipt.js';
import { configurePluginHarnessRegistry, getPluginHarnessRegistry, reconcilePluginHarnesses, type PluginHarnessRegistryDeps } from '../../cindy-brain/pluginHarnesses.js';
import { findGhostForInstanceId } from '../../cindy-brain/index.js';
import type { SessionOpenBody } from '../../localDb/sessionOpening.js';
import { PluginMarketLedger } from '../../plugin-market/ledger.js';
import { boundByokModelsForRecord, readByokPluginDirectory, setByokPluginInstallState } from '../../model-access/byokCredentials.js';
import { createByokRuntime } from '../../model-access/byokRuntime.js';
import { admitPluginEngineSession } from '../../maker-ipc/pluginEngineSessionAdmission.js';
import { listPluginEngineViews, pluginEngineModelsOf, pluginEngineSettingsOf, refreshPluginEngineModelsForAdmission } from '../../maker-ipc/pluginEnginesIpc.js';
import { readModelDisableOverrides } from '../model-disable-store.js';
import { openDesktopByokModelRelay } from '../byokModelRelay.desktop.js';

const state = vi.hoisted(() => ({
  install: undefined as InstalledGhost | undefined,
  authority: undefined as Pick<typeof import('../../cindy-brain/index.js'), 'readBoundByokModels' | 'readByokModelRelayOrganization'> | undefined,
  fetch: vi.fn(),
  providers: [] as Provider[],
}));

vi.mock('../../cindy-brain/index.js', () => ({
  findGhostForInstanceId: (id: string) => state.install && id === installedGhostStoragePart(state.install) ? state.install : null,
  readByokModelRelayOrganization: (id: string) => state.authority!.readByokModelRelayOrganization(id),
  readBoundByokModels: (id: string) => state.authority!.readBoundByokModels(id),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'fixture-owner',
  isAppSessionBoundaryPending: () => false,
  onAppSessionInvalidated: () => () => {},
}));
vi.mock('../../authManager.js', () => ({ onAuthStateChange: () => () => {} }));
vi.mock('../../device-link/broadcast-tap.js', () => ({ captureDataOwnerBroadcastScope: vi.fn() }));
vi.mock('../../usageBroadcaster.js', () => ({ recordModelTurnUsage: vi.fn(), rebroadcastTodaySpend: vi.fn() }));
vi.mock('../../usage/turnUsageAdmission.js', () => ({ turnUsageAdmission: { run: vi.fn() } }));
vi.mock('../active-catalog.js', () => ({
  getActiveCatalog: () => ({ providers: state.providers }),
  setManagedProviders: (providers: Provider[]) => { state.providers = providers; },
  onActiveCatalogChanged: () => () => {},
}));
vi.mock('../provider-route.js', () => ({ beginProviderRouteMutation: () => Object.assign(() => {}, { commit: () => {} }) }));
vi.mock('../model-disable-store.js', () => ({
  readModelDisableOverrides: () => ({}),
  getHostModelAccessStore: () => ({ onChanged: () => () => {} }),
}));
vi.mock('../pluginEngineModelCache.js', () => ({ getCachedPluginHarnessModels: () => [] }));
vi.mock('../plugin-engine-prefs-store.js', () => ({
  readPluginEnginePrefs: () => ({}), onPluginEnginePrefsChanged: () => () => {},
}));
vi.mock('../outbound-fetch.desktop.js', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../serverApiClient.desktop.js', () => ({ serverApiFetch: state.fetch }));
vi.mock('../../clientEndpointsService.js', () => ({ getClientEndpoint: () => 'https://fixture.invalid' }));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), warn: vi.fn() }) }));

const modelId = 'byok-fixture/sonnet';
const providerId = 'byok-fixture';
const selectedModel = {
  id: modelId, name: 'Sonnet', mode: 'chat', contextWindow: 128000, agents: ['claude-code'],
  perAgent: { 'claude-code': { wireProtocol: 'anthropic-messages' } },
};

it.each([false, true])('projects approved enterprise-market engines through the shared registry (manual=%s)', async manual => {
  const runtime = createByokRuntime();
  runtime.setOwner({ scope: 'fixture-owner', organizationId: 'org-fixture' });
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'byok-market-receipt-'));
  onTestFinished(() => fs.rm(root, { recursive: true, force: true }));
  const parsed = validateGhostManifest({
    schemaVersion: 3, minCindyVersion: '0.1.61', id: 'fixture-plugin', name: 'Fixture', version: '1.0.0', entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['engine.js'] },
    harnesses: [{ id: 'droid', name: 'Droid', protocol: 'acp', entry: 'engine.js',
      byokModelRelay: { protocol: 'anthropic-messages' },
      hostModelRouting: { protocols: ['anthropic-messages'], providers: ['byok'] } }],
  });
  if (!parsed.ok) throw new Error(parsed.reason);

  const namespace = 'acme';
  const digest = 'a'.repeat(64);
  const pluginId = 'c' + 'a'.repeat(24);
  const receipts = new GhostInstallReceiptStore(() => path.join(root, 'receipts'));
  await receipts.write(createGhostInstallReceipt({
    manifest: parsed.manifest, namespace, enabled: true, localeResources: {}, skillContentSha256: {},
    trust: { level: 'unverified', publisherSigned: false, publisherVerified: false, reviewed: false },
    packageSha256: digest, approvedHarnesses: ['droid'],
    ...(manual ? { approvedByokModelRelay: ['droid'] } : {}),
  }));
  const ledger = new PluginMarketLedger(path.join(root, 'ledger.json'));
  const record = { pluginId, ghostId: parsed.manifest.id, namespace, scope: 'organization' as const, organizationId: 'org-fixture',
    source: 'market' as const, installed: true,
    ...(manual ? {} : { byokManaged: true as const, byokBindingId: pluginId, byokBindingProviderIds: [providerId] }),
    releaseId: 'release', version: '1.0.0', sha256: digest, updatedAt: new Date().toISOString() };
  ledger.upsertInstallation(record);
  const receipt = receipts.read('_ns/acme/fixture-plugin');
  if (receipt.state !== 'approved') throw new Error('Expected approved market installation receipt');
  const installed: InstalledGhost = {
    manifest: receipt.receipt.manifest, dir: path.join(root, 'package'), enabled: true, namespace, namespaceState: 'confirmed',
    approval: { state: 'approved', revision: receipt.receipt.revision }, approvedHarnesses: receipt.receipt.approvedHarnesses,
    approvedByokModelRelay: receipt.receipt.approvedByokModelRelay,
  };
  state.install = installed;
  const { readBoundByokModels, readByokModelRelayOrganization, loadGhostFirstPartyFactsForGhost, registryDeps } = createGhostProductionCallbacks<
    Pick<typeof import('../../cindy-brain/index.js'), 'readBoundByokModels' | 'readByokModelRelayOrganization' | 'loadGhostFirstPartyFactsForGhost'> & { registryDeps: PluginHarnessRegistryDeps }
  >({
    functions: ['getGhostFirstPartyFactsLoader', 'loadGhostFirstPartyFactsForGhost', 'readBoundByokModels',
      'readByokModelRelayOrganization', 'pluginMarketAuthorizationTargetFor'],
    callbacks: { registryDeps: ['configurePluginHarnessRegistry'] },
    initialize: 'let ghostFirstPartyFactsLoaderSingleton = null;',
  })({
    loadGhostFirstPartyFactsLoader, byokModelRelayOrganization, readByokPluginDirectory, boundByokModelsForRecord,
    findGhostForInstanceId, parsePluginInstanceId, deliveryNamespaceFields, isGhostAvailableForActiveSession: () => true,
    getPluginMarketLedger: () => ledger,
    availableGhosts: () => [installed],
    publishedHarnessesStore: () => ({ read: () => ({ harnesses: [{ id: 'droid', available: true }] }) }),
    currentGhostAppContext: () => ({ context: { uiLocale: 'en' } }),
    captureDataOwnerBroadcastScope: () => ({}), isAppSessionBoundaryPending: () => false,
    pluginEngineAccountRoot: () => null, createPluginHarnessUsagePersistence: () => undefined, log: { warn: vi.fn() },
    getAuthState: () => ({ isAuthenticated: true, user: { membershipKind: 'org', orgId: record.organizationId, orgSlug: namespace } }),
    getGhostManager: () => ({
      findInstalledInstance: findGhostForInstanceId,
      approvedInstallEvidence: (id: string) => {
        const approved = receipts.read(id);
        return approved.state === 'approved' ? { packageSha256: approved.receipt.packageSha256 } : null;
      },
      readDeliveryNamespace: () => namespace, readNamespaceState: () => 'confirmed', readEffectiveInstallOrigin: () => 'manual',
      readLegacyFirstPartyEligible: () => false,
    }),
  });
  state.authority = { readBoundByokModels, readByokModelRelayOrganization };
  const instanceId = installedGhostStoragePart(installed);
  const load = loadGhostFirstPartyFactsForGhost(instanceId, 'runtime');
  if (load.kind !== 'ready') throw new Error(`Expected market installation facts, got ${load.reason}`);
  expect(load.facts.marketRecord?.approvedPackageSha256).toBe(digest);
  expect(load.facts).not.toHaveProperty('approvedPackageSha256');

  configurePluginHarnessRegistry(registryDeps);
  const otherModel = { ...selectedModel, id: 'byok-fixture/unbound' };
  const directory = { schemaVersion: 3, capabilities: ['byok_plugin_engines'], organizationId: record.organizationId,
    revision: '1', providers: [{
      id: providerId, name: 'Enterprise', connectionRevision: 1,
      pluginEngine: { market: 'organization', pluginId, ghostId: record.ghostId, name: 'Droid' },
      models: [{ ...selectedModel, agents: [], perAgent: {}, pluginEngine: { wireProtocol: 'anthropic-messages' } }, otherModel],
    }],
  };
  state.fetch.mockResolvedValueOnce(directory).mockResolvedValueOnce({
    schemaVersion: 1, organizationId: record.organizationId, credentials: [{
      providerId, connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.fixture.example/v1', apiKey: 'invalid-fixture-key',
    }],
  });
  await expect(runtime.sync()).resolves.toBe(true);
  if (manual) {
    const original = { id: providerId, name: 'Enterprise', connectionRevision: 1, models: [selectedModel] };
    const unverified = {
      ...original, id: 'byok-mistyped', pluginEngine: { market: 'organization' as const,
        pluginId: 'c' + 'b'.repeat(24), ghostId: record.ghostId, name: 'Other engine' },
    };
    const refresh = async (incoming: unknown) => {
      state.fetch.mockResolvedValueOnce(incoming).mockResolvedValueOnce({
        schemaVersion: 1, organizationId: record.organizationId, credentials: [{
          providerId, connectionRevision: 1, status: 'ready', endpoint: 'https://gateway.fixture.example/v1', apiKey: 'invalid-fixture-key',
        }],
      });
      await runtime.sync();
    };
    const pick = () => matchingHostRoutedPluginHarnesses(listPluginEngineViews(), {
      providerId, modelId, capabilities: { 'claude-code': { outboundApi: 'anthropic-messages' } },
    }, null, state.providers[0]);
    await refresh({ ...directory, revision: '2', providers: [original] });
    expect(pick().map(engine => engine.key)).toEqual([`${instanceId}:droid`]);
    await refresh({ ...directory, revision: '3', providers: [original, unverified] });
    expect(listPluginEngineViews()[0]?.boundByokModels).toEqual({});
    for (const status of ['installing', 'failed'] as const) {
      setByokPluginInstallState([unverified], status);
      expect(pick()).toEqual([]);
    }
    setByokPluginInstallState([unverified], 'identity-mismatch');
    expect(readBoundByokModels(instanceId)).toBeUndefined();
    expect(pick().map(engine => engine.key)).toEqual([`${instanceId}:droid`]);

    await refresh({ ...directory, revision: '4', providers: [original] });
    ledger.upsertInstallation({ ...record, byokBindingProviderIds: [unverified.id] });
    await refresh({ ...directory, revision: '5', capabilities: undefined, providers: [original] });
    expect(listPluginEngineViews()[0]?.boundByokModels).toEqual({});
    expect(pick()).toEqual([]);
    await refresh({ ...directory, revision: '6', providers: [original] });
    expect(pick().map(engine => engine.key)).toEqual([`${instanceId}:droid`]);
    return;
  }
  const key = `${instanceId}:droid`;
  const pick = (id: string) => matchingHostRoutedPluginHarnesses(listPluginEngineViews(), { providerId, modelId: id, capabilities: {} }, null, state.providers[0]);
  expect(pick(modelId).map(engine => engine.key)).toEqual([key]);
  expect(pick(otherModel.id)).toEqual([]);
  const routed = pluginEngineHostRoutedProviderId(key, providerId);
  const { admit } = createGhostProductionCallbacks<{
    admit(body: SessionOpenBody): Promise<SessionOpenBody>;
  }>({
    source: new URL('../../maker-ipc/register.ts', import.meta.url),
    callbacks: { admit: ['setSessionOpeningModelAdmission'] },
  })({
    isPluginEngineKind, readModelDisableOverrides, isProviderDisabled, remoteProviderDisableKey,
    getPluginHarnessRegistry, admitPluginEngineSession, pluginEngineModelsOf, pluginEngineSettingsOf, refreshPluginEngineModelsForAdmission,
  });
  const body: SessionOpenBody = {
    agentKind: 'acp', providerId: routed,
    model: modelId, effort: '', permissionMode: 'ask', fastMode: false, workspaceKind: 'dialogue',
  };
  await expect(admit(body)).resolves.toMatchObject({ providerId: routed, model: modelId });
  await expect(admit({ ...body, model: otherModel.id })).rejects.toThrow();
  const relay = await openDesktopByokModelRelay(key, { providerId, model: modelId }, 'fixture-task');
  try {
    expect(relay.byokRelay?.current()).toBe(true);
    await expect(openDesktopByokModelRelay(key, { providerId, model: otherModel.id }, 'fixture-task')).rejects.toThrow();
    ledger.upsertInstallation({ ...record, sha256: 'b'.repeat(64) });
    reconcilePluginHarnesses();
    expect(pick(modelId)).toEqual([]);
    expect(relay.byokRelay?.current()).toBe(false);
    expect(getPluginHarnessRegistry().list().find(engine => engine.key === key)).toBeUndefined();
    await expect(admit(body)).rejects.toThrow();
    await expect(openDesktopByokModelRelay(key, { providerId, model: modelId }, 'fixture-task')).rejects.toThrow();

    ledger.upsertInstallation(record);
    state.fetch.mockResolvedValueOnce({ ...directory, revision: '2', providers: [] });
    await expect(runtime.sync()).resolves.toBe(true);
    expect(getPluginHarnessRegistry().list().find(engine => engine.key === key)).toBeUndefined();

  } finally {
    await relay.close();
  }
});
