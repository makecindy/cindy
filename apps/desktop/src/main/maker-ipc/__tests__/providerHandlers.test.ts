import { streamSimple as streamPiMessages } from '@earendil-works/pi-ai/api/anthropic-messages';
import { streamSimple as streamPiChat } from '@earendil-works/pi-ai/api/openai-completions';
import codexPackage from '../../../../../../tools/codex-package/latest.json';
import { remoteProviderDisableKey } from '@cindy/model-providers';
import { readProviderOrder, setProviderOrder, stageProviderOrderClear, __testing as orderTesting } from '../../maker-host/provider-order-store.js';
import * as customProviderStore from '../../maker-host/custom-provider-store.js';
import * as remoteAccess from '../../maker-host/remote-provider-access-store.js';
import { configureModelSettingsActions, manageAppModels } from '../../app-settings/models';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { createXdtHelperMcpServer } from '@cindy/mcps';
import { resolveCustomMediaConnection } from '../../cindy-brain/customMediaConnection.js';
import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { mkdtemp, mkdir, writeFile, rm, truncate } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, it, expect, onTestFinished, vi } from 'vitest';

import type { AgentKind, CustomProviderConfig, DiscoveredModel, ModelRegistry, ProviderPreset, ProviderView } from '@cindy/model-providers';
import { BUNDLED_CATALOG, appendProviderRequestPath, buildUserProvider, mergeDiscoveredRuntimeModels, storedCustomProviderId } from '@cindy/model-providers';
import { providerViewToCustomProviderConfig } from '../../../renderer/lib/customProviders.js';
import { customProviderEndpoints } from '../../../shared/customProviderUpdate.js';

import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../../shared/piGoogleAiUltra.js';
import { beginAppSessionBoundary } from '../../appSessionState.js';
import type { ProviderImportPreview } from '../../../shared/providerImport.js';
import { BUILTIN_REFRESHABLE_PROVIDER_IDS } from '../../../shared/providerModelRefresh.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import { createCustomProvider, getCustomProvider, listCustomProviders, mergeDiscoveredModelsIntoConfig, updateCustomProviderIfUnchanged, revokeCodexAccountUltrafast } from '../../maker-host/custom-provider-store.js';
import { issueModelSourceSnapshot } from '../../maker-host/model-source-snapshots.js';
import { buildPiNativeProvidersFromConfigs } from '../../maker-host/pi-native-catalog.js';
import { fetchProviderModels } from '../../maker-host/provider-model-fetch.js';
import { deriveModelsDiscoveryUrl } from '../../maker-host/generic-oauth.desktop.js';
import { codexCustomProviderConfigSignature } from '../../maker-host/codex-custom-provider-route.js';
import {
  beginProviderRouteMutation,
  getProviderRouteCredentialRevision,
  isProviderRouteMutationInProgress,
} from '../../maker-host/provider-route.js';
import {
  UNRECOVERABLE_PROVIDER_CREDENTIAL,
  type UnrecoverableProviderCredential,
} from '../../secrets/providerSecretStore.js';
import {
  clearProviderImportDraftsForTest,
  createProviderImportDraftFromRest,
} from '../../provider-import/providerImport.js';
import { checkOwnedShareGuestAccess } from '../../device-link/providerShareOwnedSnapshotCore.js';
import { providerShareGuestPeer } from '@cindy/device-link';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { MAKER_INVOKE, MAKER_PUSH } from '../channels.js';
import { createSubscriptionModelRediscovery } from '../providerModelRefreshCore.js';
import { registerProviderHandlers, type ProviderHandlerDeps } from '../providerHandlers.js';
import { withoutProviderHeaderCredentials } from '../../maker-host/provider-public-view.js';
import { clearModelVisibilityMirror, waitForModelVisibilityMirror, getModelVisibilityMirrorSnapshot, setModelVisibilityMirror } from '../../maker-host/model-visibility-mirror.js';
import { runDeviceLinkInvokeContext, readDeviceLinkModelSelectionOrigin } from '../../device-link/invoke-context.js';
import { extractIpcError } from '../../../renderer/utils/ipcError';
import * as providerPresentation from '../../maker-host/provider-presentation-store.js';
import * as llamaCppService from '../../local-model-runtime/llamaCppService.js';
import { IpcHarness } from './helpers/ipcHarness.js';

function fakeView(id: string, connected: boolean): ProviderView {
  return { id, connected } as unknown as ProviderView;
}

function catalogView(
  id: string,
  models: Partial<Record<AgentKind, string[]>>,
  media: { image?: string[]; video?: string[] } = {},
): ProviderView {
  return {
    id,
    connected: true,
    models: Object.fromEntries(
      Object.entries(models).map(([agent, ids]) => [agent, (ids ?? []).map((m) => ({ id: m }))]),
    ),
    imageModels: (media.image ?? []).map((m) => ({ id: m, name: m })),
    videoModels: (media.video ?? []).map((m) => ({ id: m, name: m })),
  } as unknown as ProviderView;
}

const CREATE_SQL = `
  CREATE TABLE custom_providers (
    id TEXT PRIMARY KEY NOT NULL, name TEXT NOT NULL, runtimes TEXT NOT NULL DEFAULT '{}',
    auth TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_custom_providers_sort_order ON custom_providers (sort_order);
`;

const validConfig: CustomProviderConfig = {
  id: 'openrouter',
  name: 'OpenRouter',
  runtimes: {
    codex: { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: 'meta/llama-4', name: 'Llama 4' }] },
  },
};

function imageProviderConfig(
  id: string,
  overrides: Partial<NonNullable<CustomProviderConfig['runtimes']['codex']>> = {},
): CustomProviderConfig {
  return {
    id,
    name: id,
    runtimes: {
      codex: {
        baseUrl: 'https://images.example.test/v1',
        wireProtocol: 'openai-responses',
        supportsImageGeneration: true,
        models: [{ id: 'chat-model', name: 'Chat model' }],
        ...overrides,
      },
    },
  };
}

let raw: Database.Database | null = null;
let client: DbClient | null = null;

function mountDb(): void {
  const dbHandle = new Database(':memory:');
  dbHandle.exec(CREATE_SQL);
  raw = dbHandle;
  client = {
    query: async () => [],
    queryOne: async () => undefined,
    exec: async (sql, params = []) => dbHandle.prepare(sql).run(...params),
    tx: async () => {
      throw new Error('tx not used');
    },
    drizzle: drizzle(dbHandle, { schema }),
    vecAvailable: false,
    dispose: async () => {},
  };
  setCurrentDbClient(client, 'test-user');
}

function makeDeps(over: Partial<ProviderHandlerDeps> = {}): ProviderHandlerDeps {
  return {
    listProviders: async () => [],
    isOrganizationManagedProviderId: () => false,
    getModelVisibilityOverrides: () => ({}),
    refreshCatalog: vi.fn(async () => {}),
    codexCustomProviderConfigSignature,
    prepareCodexCustomProviderHostChange: vi.fn(async () => {}),
    finalizeCodexCustomProviderHostChange: vi.fn(async () => {}),
    cancelCodexCustomProviderHostChange: vi.fn(() => {}),
    beginRouteMutation: vi.fn(() => () => {}),
    broadcastChanged: vi.fn(() => {}),
    listProviderIds: () => [],
    setProviderOrder: vi.fn(() => true),
    getProviderOrder: () => [],
    stageClearProviderOrder: vi.fn(() => () => true),
    stageClearRemoteProviderAccess: vi.fn(() => () => true),
    listPresets: () => [],
    getModelCatalog: () => BUNDLED_CATALOG,
    testConnection: vi.fn(async () => ({ ok: true, latencyMs: 1 })),
    accountUsage: vi.fn(async (): Promise<import('../../../shared/providerAccountUsage.js').ProviderAccountUsageResult> => ({ status: 'unsupported' })),
    fetchModels: vi.fn(async () => ({ ok: true, models: [{ id: 'm1', name: 'M1' }] })),
    rediscoverModels: vi.fn(async () => null),
    refreshBuiltinModels: vi.fn(async () => {}),
    requestModelsAutoRefresh: vi.fn(async () => {}),
    assertTrustedSender: vi.fn(() => {}),
    oauthLogin: vi.fn(async () => ({ ok: true })),
    oauthLogout: vi.fn(async () => {}),
    oauthCancel: vi.fn(() => {}),
    removeOAuthCredentials: vi.fn(() => () => true),
    readCustomProviderKeyForMutation: vi.fn(() => null),
    storeCustomProviderKey: vi.fn(() => true),
    removeCustomProviderKey: vi.fn(() => ({ success: true })),
    readCustomProviderHeadersForMutation: vi.fn(() => null),
    storeCustomProviderHeaders: vi.fn(() => true),
    removeCustomProviderHeaders: vi.fn(() => ({ success: true })),
    readSavedProviderRoute: vi.fn(() => null),
    scanLocalCli: vi.fn(async () => []),
    setModelsDisabled: vi.fn(() => {}),
    setProviderDisabled: vi.fn(() => {}),
    getLedgerCurrency: () => 'USD',
    readModelPriceOverride: vi.fn((target) => ({
      target,
      editable: target.providerId !== 'xd',
      reference: null,
      effective: null,
      override: null,
      conflict: false,
      registryUpdatedAt: null,
      allowedCurrencies: ['USD' as const],
    })),
    writeModelPriceOverride: vi.fn(() => {}),
    clearModelPriceOverride: vi.fn(() => {}),
    stageClearProviderModelPriceOverrides: vi.fn(() => () => true),
    stageClearProviderModelCompaction: vi.fn(() => () => true),
    broadcastPricingChanged: vi.fn(() => {}),
    ...over,
  };
}

function createProviderImportId(payload: unknown): string {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const importId = createProviderImportDraftFromRest(`provider/import?v=1&data=${data}`);
  if (!importId) throw new Error('test provider import payload was rejected');
  return importId;
}

let importDirectory: string | undefined;
async function importFile(contents: string): Promise<string> {
  importDirectory ??= await mkdtemp(join(tmpdir(), 'cindy-provider-import-'));
  const path = join(importDirectory, 'provider.json');
  await writeFile(path, contents, 'utf8');
  return path;
}

afterEach(async () => {
  vi.restoreAllMocks();
  clearProviderImportDraftsForTest();
  if (client) clearCurrentDbClient(client);
  raw?.close();
  client = null;
  raw = null;
  if (importDirectory) await rm(importDirectory, { recursive: true, force: true });
  importDirectory = undefined;
});

describe('provider file import IPC', () => {
  const payload = (models: unknown[]) => ({ kind: 'custom', name: 'File provider',
    auth: { method: 'apiKey', apiKey: 'FAKE-FILE-KEY' }, endpoints: [{
      protocol: 'openai-chat', baseUrl: 'https://import.example.test/v1', targets: ['pi'], models,
      headers: { 'X-Secret': 'FAKE-FILE-HEADER' },
    }],
  });

    it('previews a batch without writes and confirms only the selected provider through the existing handler', async () => {
      mountDb();
      const first = { ...payload(['model-a']), name: 'Batch A' };
      const second = { ...payload(['model-b']), name: 'Batch B' };
      const path = await importFile(JSON.stringify({ providers: [first, second] }));
      const deps = makeDeps({ selectProviderImportFile: async () => path });
      const harness = new IpcHarness();
      registerProviderHandlers(harness, deps);
      const ids = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE) as string[];
      expect(ids).toHaveLength(2);
      const previews = await Promise.all(ids.map(id => harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, id))) as ProviderImportPreview[];
      expect(previews.map(p => p.name)).toEqual(['Batch A', 'Batch B']);
      expect(JSON.stringify(previews)).not.toContain('FAKE-FILE');
      expect(await listCustomProviders()).toEqual([]);
      expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
      await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, ids[1]);
      expect((await listCustomProviders()).map(p => p.name)).toEqual(['Batch B']);
      expect(await getCustomProvider(previews[0].providerId)).toBeNull();
      await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CANCEL, ids[0]);
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, ids[0])).rejects.toThrow(/INVALID_PARAMS/);
    });

    it('previews a large file without writes, then saves every model and credential only on confirmation', async () => {
    mountDb();
    const models = Array.from({ length: 257 }, (_, i) => ({ id: `model-${i}`, name: `模型 ${i}`,
      group: 'custom:file', maxOutputTokens: 32000, contextWindow: 200000 }));
    const path = await importFile(JSON.stringify(payload(models)));
    const deps = makeDeps({ selectProviderImportFile: async () => path });
    const harness = new IpcHarness();
    registerProviderHandlers(harness, deps);
    const id = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE) as string;
    expect(typeof id).toBe('string');
    const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, id) as ProviderImportPreview;
    expect(preview.runtimes).toMatchObject([{ modelCount: 257, hasApiKey: true }]);
    expect(JSON.stringify(preview)).not.toContain('FAKE-FILE');
    expect(await listCustomProviders()).toEqual([]);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.fetchModels).not.toHaveBeenCalled();
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, id)).toMatchObject({ ok: true });
    const saved = await getCustomProvider(preview.providerId);
    expect(saved?.runtimes.pi?.models).toEqual(models);
    expect(JSON.stringify(saved)).not.toContain('FAKE-FILE');
    expect(deps.storeCustomProviderKey).toHaveBeenCalledWith(preview.providerId, 'pi', 'FAKE-FILE-KEY');
    expect(deps.storeCustomProviderHeaders).toHaveBeenCalledWith(preview.providerId, 'pi', { 'X-Secret': 'FAKE-FILE-HEADER' });
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, id)).rejects.toThrow(/INVALID_PARAMS/);
  });

  it.each(['syntax', 'schema', 'too-large', 'missing'] as const)(
    'returns a safe actionable error for a %s file', async (scenario) => {
      const path = await importFile(scenario === 'syntax' ? '{"FAKE-PRIVATE-SECRET":' :
        JSON.stringify({ ...payload(['model']), 'FAKE-PRIVATE-SECRET': true }));
      if (scenario === 'too-large') await truncate(path, 4 * 1024 * 1024 + 1);
      if (scenario === 'missing') await rm(path);
      const deps = makeDeps({ selectProviderImportFile: async () => path });
      const harness = new IpcHarness();
      registerProviderHandlers(harness, deps);
      const error = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE).catch(value => value);
      expect(extractIpcError(error)?.code).toBe(scenario === 'too-large' ? 'PROVIDER_IMPORT_FILE_TOO_LARGE'
        : scenario === 'missing' ? 'PROVIDER_IMPORT_FILE_READ_FAILED' : 'PROVIDER_IMPORT_FILE_INVALID');
      expect(String(error)).not.toContain('FAKE-PRIVATE-SECRET');
      expect(String(error)).not.toContain(path);
      expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    },
  );

  it('cancels cleanly and rejects caller-supplied paths or untrusted senders before opening the picker', async () => {
    const select = vi.fn(async () => null);
    let trusted = true;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ selectProviderImportFile: select,
      assertTrustedSender: () => { if (!trusted) throwIpcError('PERMISSION_DENIED', 'untrusted sender'); },
    }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE)).resolves.toBeNull();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE, 'arbitrary-path')).rejects.toThrow(/INVALID_PARAMS/);
    trusted = false;
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE)).rejects.toThrow(/PERMISSION_DENIED/);
    expect(select).toHaveBeenCalledTimes(1);
  });

  it('rejects a file selected after the account generation changed', async () => {
    let finish!: (path: string) => void;
    let generation = 1;
    const harness = new IpcHarness();
    const deps = makeDeps({
      selectProviderImportFile: () => new Promise(resolve => { finish = resolve; }),
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation }),
    });
    registerProviderHandlers(harness, deps);
    const pending = harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_FILE);
    generation = 3;
    finish(join(tmpdir(), 'must-not-be-read.json'));
    await expect(pending).rejects.toThrow(/active account changed/);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });
});

describe('local API configuration import IPC', () => {
  async function setup(source: { env: Record<string, string> } = { env: { ANTHROPIC_BASE_URL: 'https://relay.test/prefix', ANTHROPIC_API_KEY: 'FAKE-LOCAL-KEY' } }) {
    mountDb();
    importDirectory = await mkdtemp(join(tmpdir(), 'cindy-local-provider-ipc-'));
    await mkdir(join(importDirectory, '.claude'));
    const path = join(importDirectory, '.claude', 'settings.json');
    await writeFile(path, JSON.stringify(source));
    const keys = new Map<string, string>();
    const deps = makeDeps({
      localProviderSourceContext: () => ({ home: importDirectory!, platform: 'linux', env: {} }),
      readCustomProviderKeyForMutation: vi.fn((id, agent) => keys.get(`${id}:${agent}`) ?? null),
      storeCustomProviderKey: vi.fn((id, agent, key) => { keys.set(`${id}:${agent}`, key); return true; }),
      removeCustomProviderKey: vi.fn((id, agent) => { keys.delete(`${id}:${agent}`); return { success: true }; }),
    });
    const harness = new IpcHarness(); registerProviderHandlers(harness, deps);
    return { harness, deps, path, keys };
  }
  async function scan(harness: IpcHarness) {
    return harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_SCAN) as Promise<import('../../../shared/localProviderImport.js').LocalProviderImportScan>;
  }
  it('scans fake source configs and saves through the ordinary provider CRUD and model discovery', async () => {
    const { harness, deps } = await setup();
    const result = await scan(harness);
    expect(result.items).toHaveLength(1);
    expect(JSON.stringify(result)).not.toContain('FAKE-LOCAL-KEY');
    expect(deps.fetchModels).not.toHaveBeenCalled();
    const item = result.items[0];
    const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, item.importId) as ProviderImportPreview;
    expect(preview.updateTargets).toEqual([]);
    const saved = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId);
    expect(saved).toMatchObject({ ok: true, providerId: preview.providerId });
    expect(deps.fetchModels).toHaveBeenCalledWith(expect.objectContaining({ agent: 'claude-code', apiKey: 'FAKE-LOCAL-KEY', redirect: 'error' }));
    const stored = await getCustomProvider(preview.providerId);
    expect(stored?.runtimes['claude-code']?.baseUrl).toBe('https://relay.test/prefix');
    expect(stored?.runtimes.codex).toBeUndefined();
    expect(deps.broadcastChanged).toHaveBeenCalled();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).resolves.toEqual(saved);
    expect(await listCustomProviders()).toHaveLength(1);
  });
  it.each([undefined, 'FAKE-REPLACEMENT'])('imports saved Claude headers after destination consent (replacement: %s)', async (replacement) => {
    const now = vi.spyOn(performance, 'now').mockReturnValue(10_000);
    onTestFinished(() => { now.mockRestore(); });
    const { harness, deps } = await setup({
      env: {
        ANTHROPIC_CUSTOM_HEADERS: 'Authorization: Bearer FAKE-STATIC-TOKEN\nX-Tenant: FAKE-TENANT',
      },
    });
    const approveDestination = vi.fn(async () => false);
    deps.confirmLocalProviderDestination = approveDestination;
    const item = (await scan(harness)).items[0];
    expect(item).toMatchObject({
      issue: 'needsInput',
      endpoints: [{ baseUrl: '', hasCredential: true }],
    });
    const baseUrl = 'https://relay.test/prefix';
    const edit = {
      name: item.name,
      endpoints: [{ baseUrl, protocol: 'anthropic-messages' }],
    };
    const edited = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_EDIT, item.importId, edit);
    expect(edited).toMatchObject({ endpoints: [{ baseUrl, hasCredential: true }] });
    expect(edited).not.toHaveProperty('issue');
    let preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, item.importId) as ProviderImportPreview;
    expect(JSON.stringify([item, edited, preview])).not.toContain('FAKE-STATIC-TOKEN');
    expect(JSON.stringify([item, edited, preview])).not.toContain('FAKE-TENANT');
    const opened = Promise.withResolvers<void>();
    const decision = Promise.withResolvers<boolean>();
    approveDestination.mockImplementationOnce(() => {
      opened.resolve();
      return decision.promise;
    });
    const first = expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).rejects.toThrow(/MUTATION_CANCELLED/);
    await opened.promise;
    const overlapping = expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).rejects.toThrow(/MUTATION_CANCELLED/);
    decision.resolve(false);
    await Promise.all([first, overlapping]);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).rejects.toThrow(/MUTATION_CANCELLED/);
    expect(approveDestination).toHaveBeenCalledTimes(1);
    expect(approveDestination).toHaveBeenCalledWith(expect.anything(), baseUrl);
    expect(deps.fetchModels).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderHeaders).not.toHaveBeenCalled();
    expect(await listCustomProviders()).toHaveLength(0);
    now.mockReturnValue(15_000);
    if (replacement) {
      await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_EDIT, item.importId, {
        ...edit,
        endpoints: [{ ...edit.endpoints[0], apiKey: replacement }],
      });
      preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, item.importId) as ProviderImportPreview;
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).rejects.toThrow(/MUTATION_CANCELLED/);
      expect(deps.fetchModels).not.toHaveBeenCalled();
      expect(deps.storeCustomProviderHeaders).not.toHaveBeenCalled();
      now.mockReturnValue(20_000);
    }
    approveDestination.mockResolvedValueOnce(true);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).resolves.toMatchObject({
      ok: true,
      providerId: preview.providerId,
    });
    const headers = {
      Authorization: `Bearer ${replacement ?? 'FAKE-STATIC-TOKEN'}`,
      'X-Tenant': 'FAKE-TENANT',
    };
    expect(deps.fetchModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl, headers }));
    expect(deps.storeCustomProviderHeaders).toHaveBeenCalledWith(preview.providerId, 'claude-code', headers);
    expect((await getCustomProvider(preview.providerId))?.runtimes['claude-code']?.baseUrl).toBe(baseUrl);
  });
  it.each([
    { sourceUrl: 'https://original.test', protocol: 'anthropic-messages' },
    { sourceUrl: 'invalid-url', protocol: 'anthropic-messages' },
    { sourceUrl: '', protocol: 'openai-chat' },
  ])('does not carry saved headers to a changed destination or protocol ($sourceUrl, $protocol)', async ({ sourceUrl, protocol }) => {
    const { harness, deps } = await setup({
      env: {
        ANTHROPIC_BASE_URL: sourceUrl,
        ANTHROPIC_CUSTOM_HEADERS: 'x-api-key: FAKE-STATIC-KEY',
      },
    });
    const item = (await scan(harness)).items[0];
    const edited = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_EDIT, item.importId, {
      name: item.name,
      endpoints: [{ baseUrl: 'https://relay.test/prefix', protocol }],
    });
    expect(edited).toMatchObject({ issue: 'needsInput', endpoints: [{ hasCredential: false }] });
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, item.importId)).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.fetchModels).not.toHaveBeenCalled();
  });
  it('repeated scans/parallel confirmations do not create equivalent accounts twice', async () => {
    const { harness } = await setup();
    const a = (await scan(harness)).items[0], b = (await scan(harness)).items[0];
    await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, a.importId);
    await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, b.importId);
    const [one, two] = await Promise.all([harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, a.importId), harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, b.importId)]);
    expect(one).toMatchObject({ ok: true }); expect(two).toEqual(one);
    expect(await listCustomProviders()).toHaveLength(1);
    expect((await scan(harness)).items[0].issue).toBe('duplicate');
  });
  it('source key rotation requires a fresh scan instead of saving an unseen credential', async () => {
    const { harness, path, deps } = await setup();
    const item = (await scan(harness)).items[0];
    await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, item.importId);
    await writeFile(path, JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'https://relay.test/prefix', ANTHROPIC_API_KEY: 'FAKE-ROTATED' } }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).rejects.toThrow(/PRECONDITION_FAILED/);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(await listCustomProviders()).toHaveLength(0);
  });
  it('trusted local sender is required and paths cannot be supplied by renderer', async () => {
    const { harness, deps } = await setup();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_LOCAL_SCAN, '/fake/path')).rejects.toThrow(/INVALID_PARAMS/);
    vi.mocked(deps.assertTrustedSender!).mockImplementation(() => { throwIpcError('PERMISSION_DENIED', 'untrusted'); });
    await expect(scan(harness)).rejects.toThrow(/PERMISSION_DENIED/);
  });
  it('keeps a saved connection if post-commit refresh fails, and retries remain idempotent', async () => {
    const { harness, deps } = await setup();
    vi.mocked(deps.broadcastChanged).mockImplementationOnce(() => { throw new Error('broadcast failed'); });
    const item = (await scan(harness)).items[0];
    await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, item.importId);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).rejects.toThrow();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, item.importId)).resolves.toMatchObject({ ok: true });
    expect(await listCustomProviders()).toHaveLength(1);
  });
});

describe('provider:list IPC handler', () => {
  it('projects explicit effort capability markers without mutating the catalog or exposing credentials', async () => {
    const harness = new IpcHarness();
    const models: ProviderView['models'] = {
      codex: [
        { id: 'known-empty', name: 'Known empty', contextWindow: 200_000, efforts: [], defaultEffort: null },
        { id: 'known-efforts', name: 'Known efforts', contextWindow: 200_000, efforts: ['low', 'high'], defaultEffort: 'high' },
        { id: 'unknown', name: 'Unknown', contextWindow: 200_000, efforts: [], defaultEffort: null, effortsUnknown: true },
      ],
    };
    const provider = {
      ...fakeView('custom', true),
      models,
      routing: {
        codex: {
          upstream: 'https://custom.example/v1',
          authStrategy: 'api-key-header',
          headerOverride: { Authorization: 'Bearer secret' },
          headerOverrideState: 'configured',
        },
      },
    } as ProviderView;
    const original = structuredClone(provider);
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => [provider],
      getRemoteProviderInvocationEnabled: () => false,
    }));

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_LIST) as { providers: ProviderView[] };
    expect(result.providers[0].models.codex).toEqual(models.codex!.map((model) => ({
      ...model,
      effortsUnknown: model.effortsUnknown === true,
    })));
    expect(result.providers[0].remoteInvocationEnabled).toBe(false);
    expect(result.providers[0].routing.codex?.headerOverride).toBeUndefined();
    expect(result.providers[0].routing.codex?.headerOverrideState).toBe('configured');
    expect(provider).toEqual(original);
  });

  it('keeps providers in catalog order and returns display order as owner-scoped metadata', async () => {
    const harness = new IpcHarness();
    const views = [fakeView('xd', true), fakeView('anthropic', false)];
    const getVisibility = vi.fn(() => overrides);
    const listProviders = vi.fn(async () => views);
    const overrides = { 'claude-code:xd:claude-opus-4-8': false };
    const providerOrder = ['anthropic', 'xd'];
    registerProviderHandlers(
      harness,
      makeDeps({
        listProviders,
        getModelVisibilityOverrides: getVisibility,
        getProviderOrder: () => providerOrder,
        currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      }),
    );

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_LIST);
    expect(result).toEqual({
      dataOwnerId: 'owner-a',
      ownerGeneration: 1,
      providers: views,
      providerOrder,
      modelVisibilityOverrides: overrides,
    });
    expect(getVisibility).toHaveBeenCalledWith(views, false);
    expect(listProviders).toHaveBeenCalledOnce();
    expect(listProviders).toHaveBeenCalledWith({
      allowSideEffects: false,
    });
  });

  it('requests offline display models only for the local renderer', async () => {
    const harness = new IpcHarness();
    const current = { ...fakeView('openai', false), models: { codex: [] } };
    const retained = { id: 'gpt-retained', name: 'Retained', contextWindow: 128_000, efforts: [], defaultEffort: null };
    registerProviderHandlers(harness, makeDeps({
      isTrustedSender: () => true,
      listProviders: async opts => [opts?.includeSubscriptionDisplayModels
        ? { ...current, subscriptionDisplayModels: { codex: [retained] } }
        : current],
    }));
    const invoke = () => harness.invoke(MAKER_INVOKE.PROVIDER_LIST);
    expect(await invoke()).toMatchObject({ providers: [{
      connected: false, models: { codex: [] }, subscriptionDisplayModels: { codex: [retained] },
    }] });
    for (const providerPicker of [undefined, 'available'] as const) {
      const result = await runDeviceLinkInvokeContext({
        controllerDeviceId: 'paired-device', channel: MAKER_INVOKE.PROVIDER_LIST, providerPicker,
      }, invoke) as { providers: ProviderView[] };
      expect(result.providers).toEqual([current]);
    }
  });

  it('returns the hidden preference for a removed model without publishing sibling preferences', async () => {
    const harness = new IpcHarness();
    const route = { agent: 'codex' as const, providerId: 'off', modelId: 'gone' };
    setModelVisibilityMirror({ 'codex:off:gone': false, 'codex:off:sibling': false, 'codex:on:gone': true });
    try {
      registerProviderHandlers(harness, makeDeps({
        listProviders: async opts => {
          opts?.picker?.describe?.([], ['off']);
          return [];
        },
        getModelVisibilityOverrides: getModelVisibilityMirrorSnapshot,
      }));
      const result = await runDeviceLinkInvokeContext({ controllerDeviceId: 'mobile', channel: MAKER_INVOKE.PROVIDER_LIST, providerPicker: route },
        () => harness.invoke(MAKER_INVOKE.PROVIDER_LIST));
      expect(result).toMatchObject({ providers: [] });
      expect(result).toHaveProperty('modelVisibilityOverrides', { 'codex:off:gone': false });
    } finally {
      clearModelVisibilityMirror();
    }
  });

  it('encodes a real visibility timeout at the IPC boundary for message-only remote transport', async () => {
    vi.useFakeTimers();
    clearModelVisibilityMirror();
    try {
      const harness = new IpcHarness();
      registerProviderHandlers(harness, makeDeps({
        listProviders: async () => [],
        getModelVisibilityOverrides: async () => {
          await waitForModelVisibilityMirror(100);
          return getModelVisibilityMirrorSnapshot();
        },
      }));
      const request = harness.invoke(MAKER_INVOKE.PROVIDER_LIST).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(100);
      const error = await request;
      expect(error).toMatchObject({ code: 'MODEL_VISIBILITY_NOT_READY' });
      const received = new Error((error as Error).message);
      expect(extractIpcError(received)).toEqual({
        code: 'MODEL_VISIBILITY_NOT_READY',
        message: 'Model preferences are still synchronizing. Retry shortly.',
      });
    } finally {
      vi.useRealTimers();
      clearModelVisibilityMirror();
    }
  });

  it('waits for effective visibility and rejects an account change during that wait', async () => {
    const harness = new IpcHarness();
    let owner = { dataOwnerId: 'owner-a', generation: 1 };
    let release!: (map: Record<string, boolean>) => void;
    const getVisibility = vi.fn(() => new Promise<Record<string, boolean>>((resolve) => { release = resolve; }));
    registerProviderHandlers(harness, makeDeps({ listProviders: async () => [fakeView('xd', true)],
      currentOwnerSession: () => owner, getModelVisibilityOverrides: getVisibility }));
    const pending = harness.invoke(MAKER_INVOKE.PROVIDER_LIST);
    await vi.waitFor(() => expect(getVisibility).toHaveBeenCalledOnce());
    owner = { dataOwnerId: 'owner-b', generation: 2 };
    release({ 'pi:xd:old-account': true });
    await expect(pending).rejects.toThrow('active account changed');
  });

  it('rejects a catalog snapshot after an A→B→A owner round trip during the async read', async () => {
    const harness = new IpcHarness();
    let ownerSession = { dataOwnerId: 'owner-a' as string | null, generation: 1 };
    let releaseList!: (providers: ProviderView[]) => void;
    const listProviders = vi.fn(
      () =>
        new Promise<ProviderView[]>((resolve) => {
          releaseList = resolve;
        }),
    );
    const getProviderOrder = vi.fn(() => ['xd']);
    registerProviderHandlers(
      harness,
      makeDeps({
        listProviders,
        getProviderOrder,
        currentOwnerSession: () => ownerSession,
      }),
    );

    const request = harness.invoke(MAKER_INVOKE.PROVIDER_LIST);
    ownerSession = { dataOwnerId: 'owner-b', generation: 2 };
    ownerSession = { dataOwnerId: 'owner-a', generation: 3 };
    releaseList([fakeView('xd', true)]);

    await expect(request).rejects.toThrow(/INTERNAL/);
    expect(getProviderOrder).not.toHaveBeenCalled();
  });

  it('propagates service errors to the caller', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        listProviders: async () => {
          throw new Error('boom');
        },
      }),
    );
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_LIST)).rejects.toThrow('boom');
  });

  it('redacts runtime header credentials for untrusted or synthetic callers', async () => {
    const harness = new IpcHarness();
    const provider = {
      ...fakeView('custom', true),
      routing: {
        pi: {
          upstream: 'https://custom.example/v1',
          authStrategy: 'api-key-header',
          headerOverride: { Authorization: 'Bearer secret' },
          headerOverrideState: 'configured',
        },
      },
    } as unknown as ProviderView;
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => [provider],
      isTrustedSender: () => false,
    }));

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_LIST) as {
      providers: ProviderView[];
    };
    expect(result.providers[0].routing.pi?.headerOverride).toBeUndefined();
    expect(result.providers[0].routing.pi?.headerOverrideState).toBe('configured');
    expect(result.providers[0].routing.pi?.upstream).toBe('https://custom.example/v1');
  });

  it('projects the Gemini image binding only to local settings', async () => {
    const binding = await import('../../maker-host/gemini-image-connection.js');
    const readBinding = vi.spyOn(binding, 'geminiImageConnectionId').mockReturnValue(null);
    let trusted = true;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => [fakeView('gemini', false), fakeView('new-google', true)],
      isTrustedSender: () => trusted,
    }));
    try {
      const list = async () => (await harness.invoke(MAKER_INVOKE.PROVIDER_LIST) as {
        providers: ProviderView[];
      }).providers;
      expect((await list())[0].geminiImageSettingsConnectionId).toBeUndefined();
      readBinding.mockReturnValue('new-google');
      expect(await list()).toMatchObject([
        { id: 'gemini', connected: false, geminiImageSettingsConnectionId: 'new-google' },
        { id: 'new-google', connected: true },
      ]);
      trusted = false;
      expect((await list())[0].geminiImageSettingsConnectionId).toBeUndefined();
    } finally {
      readBinding.mockRestore();
    }
  });

  it('strips runtime header credentials even for the trusted local settings editor', async () => {
    const harness = new IpcHarness();
    const provider = {
      ...fakeView('custom', true),
      routing: {
        pi: {
          upstream: 'https://custom.example/v1',
          authStrategy: 'api-key-header',
          headerOverride: { Authorization: 'Bearer secret' },
          headerOverrideState: 'configured',
        },
      },
    } as unknown as ProviderView;
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => [provider],
      isTrustedSender: () => true,
    }));

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_LIST) as {
      providers: ProviderView[];
    };
    expect(result.providers[0].routing.pi?.headerOverride).toBeUndefined();
    expect(result.providers[0].routing.pi?.headerOverrideState).toBe('configured');
    expect(result.providers[0].routing.pi?.upstream).toBe('https://custom.example/v1');
  });
});

describe('provider:order:set handler', () => {
  it('persists the visible provider order and broadcasts a display change', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviderIds: () => ['xd', 'anthropic', 'openai'],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, {
        dataOwnerId: 'owner-a',
        ownerGeneration: 1,
        providerIds: ['openai', 'xd', 'anthropic'],
      }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setProviderOrder).toHaveBeenCalledWith(['openai', 'xd', 'anthropic']);
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });

  it.each([
    { dataOwnerId: 'owner-a', ownerGeneration: 1, providerIds: [] },
    { dataOwnerId: 'owner-a', ownerGeneration: 1, providerIds: ['xd', 'xd'] },
    { dataOwnerId: 'owner-a', ownerGeneration: 1, providerIds: ['xd', 'unknown'] },
    { dataOwnerId: 'owner-a', ownerGeneration: 1, providerIds: ['xd', 'openai'], extra: true },
    { dataOwnerId: 42, ownerGeneration: 1, providerIds: ['xd'] },
    { dataOwnerId: 'owner-a', ownerGeneration: -1, providerIds: ['xd'] },
    { dataOwnerId: 'owner-a', ownerGeneration: 1.5, providerIds: ['xd'] },
    { dataOwnerId: 'owner-a', providerIds: ['xd'] },
    { ownerGeneration: 1, providerIds: ['xd'] },
    { reset: true },
  ])('rejects invalid visible order input: %j', async (input) => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listProviderIds: () => ['xd', 'openai'] });
    registerProviderHandlers(harness, deps);

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, input)).rejects.toThrow();
    expect(deps.setProviderOrder).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('accepts a partial visible list and skips broadcasting an unchanged order', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviderIds: () => ['xd', 'anthropic', 'openai'],
      setProviderOrder: vi.fn(() => false),
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, {
        dataOwnerId: 'owner-a',
        ownerGeneration: 1,
        providerIds: ['xd', 'openai'],
      }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setProviderOrder).toHaveBeenCalledWith(['xd', 'openai']);
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('rejects a delayed order write after the active owner changes', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviderIds: () => ['xd', 'openai'],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-b', generation: 2 }),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, {
        dataOwnerId: 'owner-a',
        ownerGeneration: 1,
        providerIds: ['openai', 'xd'],
      }),
    ).rejects.toThrow(/INTERNAL/);
    expect(deps.setProviderOrder).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('rejects a delayed order write after an A→B→A owner round trip', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviderIds: () => ['xd', 'openai'],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 3 }),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, {
        dataOwnerId: 'owner-a',
        ownerGeneration: 1,
        providerIds: ['openai', 'xd'],
      }),
    ).rejects.toThrow(/INTERNAL/);
    expect(deps.setProviderOrder).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });
});

describe('model-disable:set handler', () => {
  const xdCatalog = () => [
    catalogView(
      'xd',
      { 'claude-code': ['claude-opus-5'], codex: ['chatgpt/gpt-5.5'] },
      { image: ['seedream-5'], video: ['seedance-2'] },
    ),
  ];

  it('model 形态:写停用 override 并广播 PROVIDER_CHANGED', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listProviders: async () => xdCatalog() });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model',
        providerId: 'xd',
        modelIds: ['claude-opus-5', 'chatgpt/gpt-5.5'],
        disabled: true,
      }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setModelsDisabled).toHaveBeenCalledWith('xd', ['claude-opus-5', 'chatgpt/gpt-5.5'], true);
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });

  it('专属媒体清单(imageModels/videoModels)的 id 同样是合法停用目标', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listProviders: async () => xdCatalog() });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: ['seedream-5', 'seedance-2'], disabled: true,
      }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setModelsDisabled).toHaveBeenCalledWith('xd', ['seedream-5', 'seedance-2'], true);
  });

  it.each(['audioModels', 'embeddingModels', 'evaluationModels', 'byokMediaModels'] as const)(
    'accepts media-only members in %s and rejects unknown IDs',
    async (field) => {
      const harness = new IpcHarness();
      const provider = { ...catalogView('xd', {}), [field]: [{ id: 'media-only', name: 'Media' }] };
      const deps = makeDeps({ listProviders: async () => [provider] });
      registerProviderHandlers(harness, deps);

      await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: ['media-only'], disabled: true,
      })).resolves.toEqual({ ok: true });
      expect(deps.setModelsDisabled).toHaveBeenCalledWith('xd', ['media-only'], true);
      expect(deps.broadcastChanged).toHaveBeenCalledOnce();

      await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: ['unknown'], disabled: true,
      })).rejects.toThrow(/INVALID_PARAMS/);
      expect(deps.setModelsDisabled).toHaveBeenCalledTimes(1);
    },
  );

  it('writes a disable override for a BYOK model that has no built-in engine', async () => {
    const harness = new IpcHarness();
    const provider = {
      ...catalogView('byok-fixture', {}),
      byokPluginModels: [{ id: 'droid-only', name: 'Droid model', contextWindow: 0, efforts: [], defaultEffort: null }],
    };
    const deps = makeDeps({ listProviders: async () => [provider] });
    registerProviderHandlers(harness, deps);

    await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'model', providerId: provider.id, modelIds: ['droid-only'], disabled: true,
    })).resolves.toEqual({ ok: true });
    expect(deps.setModelsDisabled).toHaveBeenCalledExactlyOnceWith(provider.id, ['droid-only'], true);
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });

  it('停用按目录成员校验:未知 providerId / 未知 modelId → INVALID_PARAMS,不写', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listProviders: async () => xdCatalog() });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'ghost', modelIds: ['claude-opus-5'], disabled: true,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: ['claude-opus-5', 'not-in-catalog'], disabled: true,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'provider', providerId: 'ghost', disabled: true,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();
    expect(deps.setProviderDisabled).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('恢复启用(disabled=false)不校验成员:目录漂移后仍能清掉陈旧 override', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listProviders: async () => [] });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'retired', modelIds: ['gone-model'], disabled: false,
      }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setModelsDisabled).toHaveBeenCalledWith('retired', ['gone-model'], false);
  });

  it('写入串行:先到的停用(等目录校验)不被后到的启用超车,最后一次操作赢', async () => {
    const harness = new IpcHarness();
    const order: string[] = [];
    let catalogEntered!: () => void;
    const enteredCatalog = new Promise<void>((resolve) => {
      catalogEntered = resolve;
    });
    let releaseCatalog!: () => void;
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const deps = makeDeps({
      listProviders: async () => {
        catalogEntered();
        await catalogGate;
        return xdCatalog();
      },
      setModelsDisabled: vi.fn((_p: string, _ids: readonly string[], disabled: boolean) => {
        order.push(disabled ? 'disable' : 'enable');
      }),
    });
    registerProviderHandlers(harness, deps);

    const disableReq = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'model', providerId: 'xd', modelIds: ['claude-opus-5'], disabled: true,
    });
    await enteredCatalog;
    const enableReq = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'model', providerId: 'xd', modelIds: ['claude-opus-5'], disabled: false,
    });
    await Promise.resolve();
    expect(order).toEqual([]);
    releaseCatalog();
    await Promise.all([disableReq, enableReq]);
    expect(order).toEqual(['disable', 'enable']);
  });

  it('异步窗口内 A→B→A → INTERNAL 拒写:旧会话点击不落进新会话', async () => {
    const harness = new IpcHarness();
    let ownerSession = { dataOwnerId: 'owner-a' as string | null, generation: 1 };
    let shouldRoundTrip = true;
    const deps = makeDeps({
      currentOwnerSession: () => ownerSession,
      listProviders: async () => {
        if (shouldRoundTrip) {
          shouldRoundTrip = false;
          ownerSession = { dataOwnerId: 'owner-b', generation: 2 };
          ownerSession = { dataOwnerId: 'owner-a', generation: 3 };
        }
        return xdCatalog();
      },
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: ['claude-opus-5'], disabled: true,
      }),
    ).rejects.toThrow(/INTERNAL/);
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: ['claude-opus-5'], disabled: true,
      }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setModelsDisabled).toHaveBeenCalledOnce();
  });

  it('落盘异常 → 结构化 INTERNAL,不把文件系统细节透过 IPC 边界', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviders: async () => xdCatalog(),
      setModelsDisabled: vi.fn(() => {
        throw new Error('EACCES: permission denied, rename /Users/x/userData/model-disable-prefs.json');
      }),
    });
    registerProviderHandlers(harness, deps);

    const req = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'model', providerId: 'xd', modelIds: ['claude-opus-5'], disabled: true,
    });
    await expect(req).rejects.toThrow(/INTERNAL/);
    await req.catch((err: unknown) => {
      expect(String(err)).not.toContain('EACCES');
      expect(String(err)).not.toContain('userData');
    });
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('reset 形态:恢复默认删除整组 override(不做目录成员校验)并广播', async () => {
    const harness = new IpcHarness();
    const listProviders = vi.fn(async () => [] as ProviderView[]);
    const deps = makeDeps({
      listProviders,
      clearProviderDisableOverrides: vi.fn(() => {}),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'reset', providerId: 'gone-provider' }),
    ).resolves.toEqual({ ok: true });
    expect(deps.clearProviderDisableOverrides).toHaveBeenCalledWith('gone-provider');
    expect(listProviders).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();

    const harness2 = new IpcHarness();
    const deps2 = makeDeps({ clearProviderDisableOverrides: undefined });
    registerProviderHandlers(harness2, deps2);
    await expect(
      harness2.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'reset', providerId: 'xd' }),
    ).rejects.toThrow(/INTERNAL/);
  });

  it('provider 形态:写供应商级停用并广播', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'xd', disabled: false }),
    ).resolves.toEqual({ ok: true });
    expect(deps.setProviderDisabled).toHaveBeenCalledWith('xd', false);
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });

  it('入参非法(缺 modelIds / 未知 kind)→ INVALID_PARAMS,不写不广播', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'model', providerId: 'xd', modelIds: [], disabled: true }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'nope', providerId: 'xd', disabled: true }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();
    expect(deps.setProviderDisabled).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('入参超限(超长 id / 超大数组)→ INVALID_PARAMS,不落盘(本通道同步序列化写文件)', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    const hugeId = 'x'.repeat(300);
    const hugeList = Array.from({ length: 600 }, (_v, i) => `m-${i}`);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: hugeId, modelIds: ['m1'], disabled: true,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: [hugeId], disabled: true,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'model', providerId: 'xd', modelIds: hugeList, disabled: true,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  it('设置类写操作:不可信 sender / 守卫未接线一律拒绝', async () => {
    const harness = new IpcHarness();
    const rejecting = makeDeps({
      assertTrustedSender: vi.fn(() => {
        throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
      }),
    });
    registerProviderHandlers(harness, rejecting);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'xd', disabled: true }),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(rejecting.setProviderDisabled).not.toHaveBeenCalled();

    const harness2 = new IpcHarness();
    const unwired = makeDeps({ assertTrustedSender: undefined });
    registerProviderHandlers(harness2, unwired);
    await expect(
      harness2.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'xd', disabled: true }),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(unwired.setProviderDisabled).not.toHaveBeenCalled();
  });
});

describe('provider:models-rediscover handler', () => {
  it('helper rediscovery waits for SDK discovery and returns the new subscription models', async () => {
    const harness = new IpcHarness();
    let models = ['claude-fable-5-1'];
    let finish!: () => void;
    const discovery = new Promise<void>((resolve) => { finish = resolve; });
    const deps = makeDeps({
      listProviders: async () => [catalogView('anthropic', { 'claude-code': models })],
      currentOwnerSession: () => ({ dataOwnerId: 'test-user', generation: 1 }),
      refreshBuiltinModels: vi.fn(async () => {
        await discovery;
        models = ['claude-fable-5-2'];
      }),
    });
    configureModelSettingsActions(registerProviderHandlers(harness, deps));
    let settled = false;
    const result = manageAppModels({ operation: 'provider', change: {
      action: 'rediscover', providerId: 'anthropic',
    } }, async () => {}).then((value) => { settled = true; return value; });
    await vi.waitFor(() => expect(deps.refreshBuiltinModels).toHaveBeenCalledWith('anthropic'));
    expect(settled).toBe(false);
    finish();
    expect(await result).toMatchObject({ providers: [{ models: { 'claude-code': 1 } }],
      models: [{ agent: 'claude-code', id: 'claude-fable-5-2' }] });
    expect(deps.rediscoverModels).not.toHaveBeenCalled();
  });

  it('校验 sender 后才发起重新发现;不可信 sender 直接拒绝', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn(() => {
      throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
    });
    const deps = makeDeps({ assertTrustedSender });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, 'anthropic'),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(deps.rediscoverModels).not.toHaveBeenCalled();
    expect(deps.refreshBuiltinModels).not.toHaveBeenCalled();
  });

  it('守卫未接线时 fail-closed,不靠可选链静默放行', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ assertTrustedSender: undefined });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, 'anthropic'),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(deps.rediscoverModels).not.toHaveBeenCalled();
    expect(deps.refreshBuiltinModels).not.toHaveBeenCalled();
  });

  it.each(['anthropic', 'openai', 'xai', 'xd'])('refreshes %s from its live source without duplicate broadcasts', async (providerId) => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, providerId)).resolves.toEqual({
      ok: true,
    });
    expect(deps.refreshBuiltinModels).toHaveBeenCalledWith(providerId);
    expect(deps.rediscoverModels).not.toHaveBeenCalled();
    expect(deps.broadcastChanged).not.toHaveBeenCalled();
  });

  describe('subscription model rediscovery', () => {
    function setup() {
      let generation = 1;
      const harness = new IpcHarness();
      const codexAccountState = vi.fn((id: string) => ({ authenticated: id === 'extra-codex' }));
      const refreshAgentLocalModels = vi.fn(async () => true);
      const deps = makeDeps({
        rediscoverModels: createSubscriptionModelRediscovery({
          resolvePoolProvider: (id) => id === 'claude-pool' ? { kind: 'anthropic' }
            : id === 'codex-pool' ? { kind: 'openai' } : null,
          isCodexAccountProvider: (id) => id.endsWith('-codex') || id === 'codex-pool',
          codexAccountState,
          getScopeKey: () => generation,
          refreshAgentLocalModels,
        }),
      });
      registerProviderHandlers(harness, deps);
      return {
        rediscover: (id: string) => harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, id),
        switchOwner: () => { generation++; },
        refreshAgentLocalModels, codexAccountState, refreshBuiltinModels: deps.refreshBuiltinModels,
      };
    }

    it('queries the selected standalone Codex account even without a built-in login', async () => {
      const h = setup();
      await expect(h.rediscover('extra-codex')).resolves.toEqual({ ok: true });
      expect(h.refreshAgentLocalModels).toHaveBeenCalledExactlyOnceWith('codex', expect.objectContaining({
        providerId: 'extra-codex', credentialMode: 'oauth-bearer', assertCurrent: expect.any(Function),
      }));
      expect(h.refreshBuiltinModels).not.toHaveBeenCalled();
    });

    it('reports a disconnected account without querying another account', async () => {
      const h = setup();
      await expect(h.rediscover('offline-codex')).resolves.toMatchObject({
        ok: false, failure: { kind: 'unauthorized' },
      });
      expect(h.refreshAgentLocalModels).not.toHaveBeenCalled();
      expect(h.refreshBuiltinModels).not.toHaveBeenCalled();
    });

    it('rejects an unapplied snapshot or a change of owner during discovery', async () => {
      const h = setup();
      h.refreshAgentLocalModels.mockResolvedValueOnce(false);
      await expect(h.rediscover('extra-codex')).rejects.toThrow(/INTERNAL/);
      h.refreshAgentLocalModels.mockImplementationOnce(async () => { h.switchOwner(); return true; });
      await expect(h.rediscover('extra-codex')).rejects.toThrow(/INTERNAL/);
    });

    it.each([['claude-pool', 'claude-code'], ['codex-pool', 'codex']])('preserves the pool route for %s', async (providerId, agent) => {
      const h = setup();
      await expect(h.rediscover(providerId)).resolves.toEqual({ ok: true });
      expect(h.refreshAgentLocalModels).toHaveBeenCalledExactlyOnceWith(agent, {
        providerId, credentialMode: 'oauth-bearer',
      });
      expect(h.codexAccountState).not.toHaveBeenCalled();
    });

    it('does not send unrelated custom providers to Codex', async () => {
      const h = setup();
      await expect(h.rediscover('custom-api')).resolves.toEqual({ ok: true });
      expect(h.codexAccountState).not.toHaveBeenCalled();
      expect(h.refreshAgentLocalModels).not.toHaveBeenCalled();
    });
  });

  it('回传失败归因供 renderer 渲染分类文案,但剥掉 detail', async () => {
    const harness = new IpcHarness();
    const failure = {
      kind: 'regionBlocked' as const,
      at: '2026-07-27T00:00:00.000Z',
      detail: 'HTTP 403: {"error":{"type":"unsupported_country_region_territory"}}',
    };
    registerProviderHandlers(harness, makeDeps({ rediscoverModels: vi.fn(async () => failure) }));

    const res = (await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, 'custom')) as {
      ok: boolean;
      failure?: Record<string, unknown>;
    };
    expect(res).toEqual({ ok: false, failure: { kind: 'regionBlocked', at: failure.at } });
    expect(res.failure).not.toHaveProperty('detail');
  });

  it('意外异常转结构化 INTERNAL,不以裸 Error 漏给 renderer', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        refreshBuiltinModels: vi.fn(async () => {
          throw new Error('upstream error with private details');
        }),
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REDISCOVER, 'anthropic'),
    ).rejects.toThrow(/INTERNAL/);
  });
});

describe('provider:models-refresh handler', () => {
  it('guards the sender, validates the built-in id, and forwards the refresh', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn();
    const refreshBuiltinModels = vi.fn(async () => {});
    registerProviderHandlers(
      harness,
      makeDeps({ assertTrustedSender, refreshBuiltinModels }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, 'anthropic'),
    ).resolves.toEqual({ ok: true, providerId: 'anthropic' });
    expect(assertTrustedSender).toHaveBeenCalledOnce();
    expect(refreshBuiltinModels).toHaveBeenCalledWith('anthropic');
  });

  it('rejects unsupported ids before refreshing', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, 'custom-provider'),
    ).rejects.toThrow(
      `[INVALID_PARAMS] providerId must be one of: ${BUILTIN_REFRESHABLE_PROVIDER_IDS.join(', ')}`,
    );
    expect(deps.refreshBuiltinModels).not.toHaveBeenCalled();
  });

  it('does not run the refresh when the sender guard rejects', async () => {
    const harness = new IpcHarness();
    const refreshBuiltinModels = vi.fn(async () => {});
    registerProviderHandlers(
      harness,
      makeDeps({
        assertTrustedSender: () => {
          throw new Error('[PERMISSION_DENIED] untrusted sender');
        },
        refreshBuiltinModels,
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, 'openai'),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(refreshBuiltinModels).not.toHaveBeenCalled();
  });

  it('maps source refresh failures to a generic IPC error', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        refreshBuiltinModels: async () => {
          throw new Error('/secret/path should stay in main logs');
        },
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, 'xai'),
    ).rejects.toThrow("[INTERNAL] model list refresh failed for 'xai'");
  });

  it('preserves structured IPC errors from provider-specific refreshers', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        refreshBuiltinModels: async () => {
          throwIpcError('MODEL_ACCESS_FAILED', 'Cindy AI model list refresh failed.');
        },
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, 'xd'),
    ).rejects.toMatchObject({
      code: 'MODEL_ACCESS_FAILED',
      message: '[MODEL_ACCESS_FAILED] Cindy AI model list refresh failed.',
    });
  });

  it('dev 禁网走专用错误码透传,不伪装成可重试的 INTERNAL', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        refreshBuiltinModels: async () => {
          throwIpcError(
            'MODEL_CATALOG_FETCH_DISABLED',
            '模型目录远程拉取未启用,本次未发起请求',
          );
        },
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_REFRESH, 'xai'),
    ).rejects.toMatchObject({
      code: 'MODEL_CATALOG_FETCH_DISABLED',
      message: '[MODEL_CATALOG_FETCH_DISABLED] 模型目录远程拉取未启用,本次未发起请求',
    });
  });
});

describe('provider:models-auto-refresh handler', () => {
  it('starts a background BYOK refresh only when a trusted local renderer opens the picker', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn();
    const requestModelsAutoRefresh = vi.fn(async () => {});
    const pendingByok = Promise.withResolvers<void>();
    const requestByokPickerRefresh = vi.fn(() => pendingByok.promise);
    const isTrustedSender = vi.fn(() => true);
    registerProviderHandlers(harness, makeDeps({
      assertTrustedSender, requestModelsAutoRefresh, isTrustedSender, requestByokPickerRefresh,
    }));

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'model-selector-open'),
    ).resolves.toEqual({ ok: true });
    expect(assertTrustedSender).toHaveBeenCalledOnce();
    expect(requestModelsAutoRefresh).toHaveBeenCalledWith('model-selector-open');
    expect(requestByokPickerRefresh).toHaveBeenCalledOnce();

    await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'providers-open');
    isTrustedSender.mockReturnValue(false);
    await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'model-selector-open');
    expect(requestByokPickerRefresh).toHaveBeenCalledOnce();
    pendingByok.resolve();
  });

  it('rejects foreground and unknown renderer triggers', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'foreground'),
    ).rejects.toThrow(
      '[INVALID_PARAMS] trigger must be one of: providers-open, model-selector-open',
    );
    expect(deps.requestModelsAutoRefresh).not.toHaveBeenCalled();
  });

  it('does not forward when the trusted sender guard rejects', async () => {
    const harness = new IpcHarness();
    const requestModelsAutoRefresh = vi.fn(async () => {});
    registerProviderHandlers(
      harness,
      makeDeps({
        assertTrustedSender: () => {
          throw new Error('[PERMISSION_DENIED] untrusted sender');
        },
        requestModelsAutoRefresh,
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'providers-open'),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(requestModelsAutoRefresh).not.toHaveBeenCalled();
  });

  it('allows same-account remote owner controllers to trigger model-selector-open asynchronously', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn(() => {
      throw new Error('[PERMISSION_DENIED] untrusted sender');
    });
    const requestByokPickerRefresh = vi.fn();
    let resolveRefresh!: () => void;
    const requestModelsAutoRefresh = vi.fn(
      () => new Promise<void>((resolve) => { resolveRefresh = resolve; }),
    );
    registerProviderHandlers(
      harness,
      makeDeps({
        assertTrustedSender,
        isRemoteContextRead: () => true,
        isTrustedSender: () => true,
        requestByokPickerRefresh,
        requestModelsAutoRefresh,
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'model-selector-open'),
    ).resolves.toEqual({ ok: true });
    expect(assertTrustedSender).not.toHaveBeenCalled();
    expect(requestByokPickerRefresh).not.toHaveBeenCalled();
    expect(requestModelsAutoRefresh).toHaveBeenCalledExactlyOnceWith('model-selector-open');

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'providers-open'),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_AUTO_REFRESH, 'network-restored'),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(requestModelsAutoRefresh).toHaveBeenCalledTimes(1);

    resolveRefresh();
  });
});

describe('provider OAuth sender boundary', () => {
  it.each([false, true])(
    'rejects all OAuth mutations before side effects (missing guard=%s)',
    async (missing) => {
      const harness = new IpcHarness();
      const guard = vi.fn(() => {
        throwIpcError('PERMISSION_DENIED', 'untrusted sender');
      });
      const deps = makeDeps({ assertTrustedSender: missing ? undefined : guard });
      registerProviderHandlers(harness, deps);
      for (const channel of [
        MAKER_INVOKE.PROVIDER_OAUTH_LOGIN,
        MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT,
        MAKER_INVOKE.PROVIDER_OAUTH_CANCEL,
      ]) {
        await expect(harness.invokeFrom(123, channel, 'openai-account')).rejects.toThrow(
          /PERMISSION_DENIED/,
        );
      }
      if (!missing) expect(guard).toHaveBeenCalledTimes(3);
      expect(deps.oauthLogin).not.toHaveBeenCalled();
      expect(deps.oauthLogout).not.toHaveBeenCalled();
      expect(deps.oauthCancel).not.toHaveBeenCalled();
      expect(deps.beginRouteMutation).not.toHaveBeenCalled();
    },
  );
});

describe('provider:custom:* CRUD handlers', () => {
  it('consumes an import whose save succeeded even if post-commit runtime refresh fails', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      listPresets: () => [{ id: 'refresh-fails', name: 'Saved Import', runtimes: imageProviderConfig('unused').runtimes }],
      finalizeCodexCustomProviderHostChange: vi.fn(async () => { throw new Error('cache refresh failed'); }),
    });
    registerProviderHandlers(harness, deps);
    const importId = createProviderImportId({ kind: 'preset', preset: 'refresh-fails', apiKey: 'fixture-key' });
    const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId) as ProviderImportPreview;
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId)).resolves.toMatchObject({ ok: true, providerId: preview.providerId });
    expect(await getCustomProvider(preview.providerId)).not.toBeNull();
    expect(deps.broadcastChanged).toHaveBeenCalled();
    expect(deps.cancelCodexCustomProviderHostChange).toHaveBeenCalled();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId)).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.storeCustomProviderKey).toHaveBeenCalledOnce();
  });

  it.each(['gemini', 'openai-images'])(
    'imports %s into its own built-in key slot only after confirmation',
    async (provider) => {
      mountDb();
      const retain = vi.spyOn(providerPresentation, 'retainProviderPresentationAfterAuthChange').mockResolvedValue();
      const visibleId = provider === 'openai-images' ? 'openai' : provider;
      const harness = new IpcHarness();
      const bridge = {
        store: {
          set: vi.fn(() => true),
          remove: vi.fn(() => ({ success: true })),
          has: vi.fn(() => false),
        },
        onKeyChanged: vi.fn(),
        logError: vi.fn(),
      };
      const deps = makeDeps({ builtinApiKeyDeps: bridge });
      registerProviderHandlers(harness, deps);
      const importId = createProviderImportId({
        kind: 'builtin',
        provider,
        apiKey: 'fixture-builtin-key',
      });
      const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId) as ProviderImportPreview;
      expect(preview.providerId).toBe(provider);
      expect(bridge.store.set).not.toHaveBeenCalled();
      expect(retain).not.toHaveBeenCalled();
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId),
      ).resolves.toMatchObject({ ok: true, providerId: visibleId });
      expect(bridge.store.set).toHaveBeenCalledExactlyOnceWith(provider, 'fixture-builtin-key');
      expect(bridge.onKeyChanged).toHaveBeenCalledExactlyOnceWith(provider);
      expect(retain).toHaveBeenCalledExactlyOnceWith(visibleId);
      expect(deps.broadcastChanged).toHaveBeenCalledOnce();
      retain.mockRestore();
    },
  );

  it.each(['cancel', 'owner-change', 'write-failure'])(
    'keeps builtin credential commit final across %s during presentation refresh', async (action) => {
      mountDb();
      const harness = new IpcHarness();
      let finish!: () => void;
      const retain = vi.spyOn(providerPresentation, 'retainProviderPresentationAfterAuthChange')
        .mockImplementation(() => new Promise<void>((resolve) => { finish = resolve; }));
      const owner = { dataOwnerId: 'test-user', generation: 1 };
      const bridge = {
        store: { set: vi.fn(() => action !== 'write-failure'), remove: vi.fn(() => ({ success: true })), has: vi.fn(() => false) },
        onKeyChanged: vi.fn(), logError: vi.fn(),
      };
      const deps = makeDeps({ builtinApiKeyDeps: bridge, currentOwnerSession: () => ({ ...owner }) });
      registerProviderHandlers(harness, deps);
      const id = createProviderImportId({ kind: 'builtin', provider: 'openai-images', apiKey: 'fake-key' });
      await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, id);
      const confirming = harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, id);
      if (action === 'write-failure') {
        await expect(confirming).rejects.toThrow(/INTERNAL/);
        expect(retain).not.toHaveBeenCalled();
        expect(deps.broadcastChanged).not.toHaveBeenCalled();
        return;
      }
      await vi.waitFor(() => expect(retain).toHaveBeenCalledExactlyOnceWith('openai'));
      expect(deps.broadcastChanged).not.toHaveBeenCalled();
      if (action === 'cancel') await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CANCEL, id);
      else owner.generation++;
      finish();
      await expect(confirming).resolves.toMatchObject({ ok: true, providerId: 'openai' });
      expect(deps.broadcastChanged).toHaveBeenCalledTimes(action === 'cancel' ? 1 : 0);
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, id)).rejects.toThrow(/INVALID_PARAMS/);
      expect(bridge.store.set).toHaveBeenCalledOnce();
    },
  );

  it('updates only the selected connection keys, preserving models, other harnesses and encrypted headers', async () => {
    mountDb();
    const existing: CustomProviderConfig = {
      id: 'my-connection',
      name: 'My tuned account',
      runtimes: {
        codex: {
          baseUrl: 'https://vendor.example.test/v1',
          wireProtocol: 'openai-chat',
          catalogPresetId: 'catalog-origin',
          models: [{ id: 'keep-model', name: 'Tuned', contextWindow: 4321 }],
        },
        'claude-code': {
          baseUrl: 'https://other.example.test',
          models: [{ id: 'keep-claude', name: 'Claude' }],
        },
      },
    };
    await createCustomProvider(existing);
    const original = await getCustomProvider(existing.id);
    const view = {
      id: existing.id,
      name: existing.name,
      source: 'user',
      auth: { method: 'apiKey' },
      routing: {
        codex: { upstream: existing.runtimes.codex!.baseUrl, wireProtocol: 'openai-chat' },
      },
    } as ProviderView;
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviders: async () => [view],
      readCustomProviderKeyForMutation: vi.fn(() => 'old-key'),
      readCustomProviderHeadersForMutation: vi.fn(() => ({ 'X-Keep': 'old-header' })),
    });
    registerProviderHandlers(harness, deps);
    const importId = createProviderImportId({
      kind: 'custom',
      id: existing.id,
      name: 'Vendor name',
      auth: { method: 'apiKey', apiKey: 'replacement-key' },
      endpoints: [
        {
          protocol: 'openai-chat',
          baseUrl: existing.runtimes.codex!.baseUrl,
          targets: ['codex'],
          models: ['do-not-import'],
          headers: { 'X-Replace': 'do-not-import' },
        },
      ],
    });
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId)).toMatchObject({
      action: 'create',
    });
    await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId, existing.id);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId, existing.id),
    ).resolves.toMatchObject({ ok: true, providerId: existing.id });
    const updated = await getCustomProvider(existing.id);
    expect(updated).toMatchObject({ name: original!.name, runtimes: original!.runtimes });
    expect(deps.storeCustomProviderKey).toHaveBeenCalledExactlyOnceWith(
      existing.id,
      'codex',
      'replacement-key',
    );
    expect(deps.storeCustomProviderHeaders).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderHeaders).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.oauthCancel).not.toHaveBeenCalled();
    expect(deps.fetchModels).not.toHaveBeenCalled();
  });

  it('requires separate busy-Codex consent and reuses the normal hard-stop sequence on retry', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => ['busy-session'],
      listPresets: () => [
        {
          id: 'busy-preset',
          name: 'Busy Import',
          runtimes: imageProviderConfig('unused').runtimes,
        },
      ],
    });
    registerProviderHandlers(harness, deps);
    const importId = createProviderImportId({
      kind: 'preset',
      preset: 'busy-preset',
      apiKey: 'fixture-key',
    });
    const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId) as ProviderImportPreview;
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId)).resolves.toEqual({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 1,
    });
    expect(await listCustomProviders()).toEqual([]);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId, undefined, true),
    ).resolves.toMatchObject({ ok: true, providerId: preview.providerId });
    expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledOnce();
    expect(deps.finalizeCodexCustomProviderHostChange).toHaveBeenCalledOnce();
    expect(deps.storeCustomProviderKey).toHaveBeenCalledOnce();
  });

  it('rejects a changed account after model discovery and writes no credentials or configuration', async () => {
    mountDb();
    const harness = new IpcHarness();
    let owner = { dataOwnerId: 'test-user', generation: 1 };
    const deps = makeDeps({
      currentOwnerSession: () => owner,
      fetchModels: vi.fn(async () => {
        owner = { dataOwnerId: 'other-owner', generation: 2 };
        setCurrentDbClient(client!, 'other-owner');
        return { ok: true, models: [{ id: 'm1', name: 'M1' }] };
      }),
    });
    registerProviderHandlers(harness, deps);
    const importId = createProviderImportId({
      kind: 'custom',
      name: 'Owner Bound',
      auth: { method: 'apiKey', apiKey: 'fixture-key' },
      endpoints: [{ protocol: 'openai-responses', baseUrl: 'https://vendor.example.test/v1' }],
    });
    await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId)).rejects.toThrow(
      /owner|account/i,
    );
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(await listCustomProviders()).toEqual([]);
  });

  it('does not fetch or persist an import until confirmation, then fetches omitted models in Main', async () => {
    mountDb();
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async (spec) => ({
      ok: true as const,
      models: [{ id: 'fetched-model', name: 'Fetched Model' }],
      observed: spec,
    }));
    const deps = makeDeps({ fetchModels });
    registerProviderHandlers(harness, deps);
    const importId = createProviderImportId({
      kind: 'custom',
      name: 'Deferred Models',
      auth: { method: 'apiKey', apiKey: 'sk-main-only' },
      endpoints: [
        {
          protocol: 'openai-chat',
          baseUrl: 'https://models.example.test/v1',
          targets: ['codex'],
          headers: { 'X-Tenant': 'tenant-secret' },
        },
      ],
    });

    const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId) as ProviderImportPreview;
    expect(preview).toMatchObject({
      authMethod: 'apiKey',
      runtimes: [{ agent: 'codex', modelCount: 0, willFetchModels: true, hasApiKey: true }],
    });
    expect(fetchModels).not.toHaveBeenCalled();
    expect(await listCustomProviders()).toEqual([]);

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId);
    expect(result).toEqual({ ok: true, providerId: preview.providerId, authMethod: 'apiKey' });
    expect(fetchModels).toHaveBeenCalledOnce();
    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        agent: 'codex',
        baseUrl: 'https://models.example.test/v1',
        authMethod: 'apiKey',
        apiKey: 'sk-main-only',
        headers: { 'X-Tenant': 'tenant-secret' },
        redirect: 'error',
        responseByteLimit: 1024 * 1024,
      }),
    );
    const saved = await listCustomProviders();
    expect(saved).toHaveLength(1);
    expect(saved[0]?.runtimes.codex?.models).toEqual([
      { id: 'fetched-model', name: 'Fetched Model', discoveredMetadata: { name: 'Fetched Model' } },
    ]);
  });

  it.each([
    { ok: false, models: [] },
    { ok: true, models: Array.from({ length: 10001 }, (_, i) => ({ id: `m${i}`, name: 'Model' })) },
    { ok: true, models: [{ id: 'x'.repeat(257), name: 'Model' }] },
    { ok: true, models: [{ id: 'model', name: 'x'.repeat(257) }] },
  ])('saves only the connection and key when discovery fails or exceeds bounds ($models.length models)', async (fetched) => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({ fetchModels: vi.fn(async () => fetched) });
    registerProviderHandlers(harness, deps);
    const importId = createProviderImportId({
      kind: 'custom',
      name: 'Discovery Fails',
      auth: { method: 'apiKey', apiKey: 'sk-main-only' },
      endpoints: [
        {
          protocol: 'openai-chat',
          baseUrl: 'https://models.example.test/v1',
          targets: ['codex'],
        },
      ],
    });
    const preview = await harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId) as ProviderImportPreview;

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_CONFIRM, importId)).resolves.toEqual({
      ok: true,
      providerId: preview.providerId,
      authMethod: 'apiKey',
      modelsPending: true,
    });
    expect(await listCustomProviders()).toMatchObject([
      { id: preview.providerId, runtimes: { codex: { models: [] } } },
    ]);
    expect(deps.storeCustomProviderKey).toHaveBeenCalledWith(
      preview.providerId,
      'codex',
      'sk-main-only',
    );
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_IMPORT_PREVIEW, importId)).rejects.toThrow(
      /invalid or expired/,
    );
  });

  it('rejects credential-mutating CRUD before parsing or touching secrets for an untrusted sender', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn(() => {
      throwIpcError('PERMISSION_DENIED', 'untrusted provider mutation sender');
    });
    const deps = makeDeps({ assertTrustedSender });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        validConfig,
        { codex: 'must-not-stage' },
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        validConfig,
        { codex: 'must-not-stage' },
      ),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, validConfig.id),
    ).rejects.toThrow(/PERMISSION_DENIED/);

    expect(assertTrustedSender).toHaveBeenCalledTimes(3);
    expect(deps.readCustomProviderKeyForMutation).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.removeOAuthCredentials).not.toHaveBeenCalled();
  });

  it('fails closed when the provider mutation sender guard is not wired', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ assertTrustedSender: undefined });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig),
    ).rejects.toThrow(/PERMISSION_DENIED.*guard unavailable/);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });

  it('creates a valid provider, persists it, refreshes + broadcasts', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    const res = await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    expect(res).toEqual({ ok: true });
    expect(await listCustomProviders()).toHaveLength(1);
    expect(deps.refreshCatalog).toHaveBeenCalledOnce();
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });

  it('preserves legacy Gemini keys until an explicit save, then rotates and disconnects only the selected connection', async () => {
    mountDb();
    const binding = await import('../../maker-host/gemini-image-connection.js');
    let selected: string | null = null;
    const readBinding = vi.spyOn(binding, 'geminiImageConnectionId').mockImplementation(() => selected);
    const bind = vi.spyOn(binding, 'bindGeminiImageConnection').mockImplementation(async id => { selected = id; });
    const keys = new Map<string, string>();
    const harness = new IpcHarness();
    const deps = makeDeps({
      readCustomProviderKeyForMutation: (id, agent) => keys.get(id + agent) ?? null,
      storeCustomProviderKey: (id, agent, key) => { keys.set(id + agent, key); return true; },
      removeCustomProviderKey: (id, agent) => { keys.delete(id + agent); return { success: true }; },
    });
    registerProviderHandlers(harness, deps);
    const rt = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat' as const, models: [] };
    const old = { id: 'google-gemini-api', name: 'Google Gemini API', runtimes: { codex: rt, pi: rt } };
    const fresh = { ...old, id: 'new-google' };
    const imageKey = () => binding.resolveGeminiImageKey(selected,
      id => buildUserProvider(id === old.id ? old : fresh),
      (id, agent) => keys.get(id + agent) ?? null, () => 'fake-legacy-image');
    try {
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, old, { codex: 'fake-legacy-chat' });
      expect(imageKey()).toBe('fake-legacy-image');
      const both = { codex: 'fake-new-key', pi: 'fake-new-key' };
      bind.mockRejectedValueOnce(new Error('disk unavailable'));
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, fresh, both, { bindGeminiImages: true })).rejects.toThrow();
      expect(await getCustomProvider(fresh.id)).toBeNull();
      expect(keys.get(fresh.id + 'pi')).toBeUndefined();
      expect(imageKey()).toBe('fake-legacy-image');
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, fresh, both, { bindGeminiImages: true });
      expect(imageKey()).toBe('fake-new-key');
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, fresh, { pi: 'fake-rotated' });
      expect(imageKey()).toBe('fake-rotated');
      expect(keys.get(old.id + 'codex')).toBe('fake-legacy-chat');
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, fresh.id);
      expect(imageKey()).toBeNull();
    } finally {
      readBinding.mockRestore();
      bind.mockRestore();
    }
  });

  it('requires confirmation before a busy manual create and persists nothing when cancelled', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => ['codex-1', 'codex-2', 'codex-3'],
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('manual-create-provider', {
      headers: { 'x-test': 'fixture-header' },
    });

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        config,
        { codex: 'fixture-key' },
        { source: 'manual-settings' },
      ),
    ).resolves.toEqual({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 3,
    });
    expect(await getCustomProvider(config.id)).toBeNull();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderHeaders).not.toHaveBeenCalled();
    expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
  });

  it('hard-retires the shared local Codex Host before create persistence and reloads once', async () => {
    mountDb();
    const harness = new IpcHarness();
    const order: string[] = [];
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => ['codex-1', 'codex-2', 'codex-3'],
      prepareCodexCustomProviderHostChange: vi.fn(async () => {
        order.push('host-retired');
      }),
      storeCustomProviderKey: vi.fn(() => {
        order.push('credential-staged');
        return true;
      }),
      refreshCatalog: vi.fn(async () => {
        order.push('catalog-refreshed');
      }),
      finalizeCodexCustomProviderHostChange: vi.fn(async () => {
        order.push('host-reloaded');
      }),
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('hard-cut-create-provider');

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        config,
        { codex: 'fixture-key' },
        { source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt' },
      ),
    ).resolves.toEqual({ ok: true });
    expect(order).toEqual([
      'host-retired',
      'credential-staged',
      'catalog-refreshed',
      'host-reloaded',
    ]);
    expect(await getCustomProvider(config.id)).not.toBeNull();
    expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledOnce();
    expect(deps.finalizeCodexCustomProviderHostChange).toHaveBeenCalledOnce();
  });

  it('does not persist when shared Host retirement fails', async () => {
    mountDb();
    const config = imageProviderConfig('failed-hard-cut-provider');
    const oldRevision = getProviderRouteCredentialRevision(config.id);
    const harness = new IpcHarness();
    const deps = makeDeps({
      beginRouteMutation: beginProviderRouteMutation,
      listBusyLocalCodexSessionIds: () => ['codex-1'],
      prepareCodexCustomProviderHostChange: vi.fn(async () => {
        throw new Error('shared Host retirement failed');
      }),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        config,
        {},
        { source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt' },
      ),
    ).rejects.toThrow('shared Host retirement failed');
    expect(await getCustomProvider(config.id)).toBeNull();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.refreshCatalog).not.toHaveBeenCalled();
    expect(getProviderRouteCredentialRevision(config.id)).toBe(oldRevision);
    expect(isProviderRouteMutationInProgress(config.id)).toBe(false);
  });

  it('hard-cuts programmatic changes and lets idle manual changes save without confirmation', async () => {
    mountDb();
    const harness = new IpcHarness();
    let busyIds = ['codex-1'];
    const prepare = vi.fn(async () => {});
    const finalize = vi.fn(async () => {});
    registerProviderHandlers(
      harness,
      makeDeps({
        listBusyLocalCodexSessionIds: () => busyIds,
        prepareCodexCustomProviderHostChange: prepare,
        finalizeCodexCustomProviderHostChange: finalize,
      }),
    );

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        imageProviderConfig('programmatic-provider'),
      ),
    ).resolves.toEqual({ ok: true });
    expect(prepare).toHaveBeenCalledOnce();
    expect(finalize).toHaveBeenCalledOnce();

    busyIds = [];
    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        imageProviderConfig('idle-manual-provider'),
        {},
        { source: 'manual-settings' },
      ),
    ).resolves.toEqual({ ok: true });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(finalize).toHaveBeenCalledTimes(2);
  });

  it('binds overlapping OpenRouter image discoveries, prices and listing receipts to the saved connection', async () => {
    mountDb();
    const baseUrl = 'https://openrouter.ai/api/v1';
    const config = (id: string): CustomProviderConfig => ({
      id, name: id, runtimes: { pi: { baseUrl, wireProtocol: 'openai-chat', models: [{ id: 'both', name: 'Both', defaultEnabled: false }] } },
    });
    const a = config('studio-a');
    const b = config('studio-b');
    await createCustomProvider(a);
    await createCustomProvider(b);
    let release!: () => void;
    let markStarted!: () => void;
    const stalled = new Promise<void>(resolve => { release = resolve; });
    const started = new Promise<void>(resolve => { markStarted = resolve; });
    let reads = 0;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readSavedProviderRoute: () => ({ baseUrl, modelsUrl: null }),
      readCustomProviderKeyForMutation: id => id,
      fetchModels: spec => {
        const first = ++reads === 1;
        return fetchProviderModels(spec, async (url, init) => {
          const id = spec.savedProviderId!;
          expect(new Headers(init?.headers).get('authorization')).toBe('Bearer ' + id);
          const modality = new URL(String(url)).searchParams.get('output_modalities');
          if (first && modality === 'image') { markStarted(); await stalled; }
          const architecture = { input_modalities: ['text'], output_modalities: ['text', 'image'] };
          const both = { id: 'both', architecture, pricing: { prompt: id === a.id ? '0.000002' : '0.000009' } };
          return Response.json({ data: modality === 'speech' ? [] : modality === 'image'
            ? [both, { id: id + '/canvas', architecture: { ...architecture, output_modalities: ['image'] } }]
            : [both] });
        });
      },
    }));
    const fetch = (id: string) => harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'pi', baseUrl, authMethod: 'apiKey', apiKey: id, savedProviderId: id,
    }) as Promise<{ models: DiscoveredModel[]; listingReceipt: string }>;
    const earlier = fetch(a.id);
    await started;
    const second = await fetch(b.id);
    const latest = await fetch(a.id);
    release();
    expect(await earlier).toEqual({ ok: false, code: 'UNKNOWN', detail: 'model discovery context changed' });
    expect(second.models.map(model => model.id)).toEqual(['both', 'studio-b/canvas']);
    expect(latest.models.map(model => model.id)).toEqual(['both', 'studio-a/canvas']);
    expect(second.models[0]?.discoveredCost?.input).toBe(9);
    expect(latest.models[0]?.discoveredCost?.input).toBe(2);
    expect(latest.listingReceipt).toBeTruthy();
    expect(latest.listingReceipt).not.toBe(second.listingReceipt);
    const save = async (connection: CustomProviderConfig, models: DiscoveredModel[], receipt: string) => {
      const runtime = connection.runtimes.pi!;
      const next = mergeDiscoveredRuntimeModels(runtime.models, models).map(model => ({ ...model, listedUpstream: true }));
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...connection, runtimes: { pi: { ...runtime, models: next } } },
        {}, { listingReceipts: { pi: receipt } });
      return (await getCustomProvider(connection.id))!.runtimes.pi!.models;
    };
    expect((await save(b, second.models, latest.listingReceipt)).some(model => model.listedUpstream)).toBe(false);
    const saved = await save(a, latest.models, latest.listingReceipt);
    expect(saved.every(model => model.listedUpstream)).toBe(true);
    expect(saved.find(model => model.id === 'both')).toMatchObject({ defaultEnabled: false, discoveredCost: { input: 2 } });
  });

  it.each([
    ['another account', { dataOwnerId: 'owner-b', generation: 2 }],
    ['a new session of the same account', { dataOwnerId: 'owner-a', generation: 3 }],
  ])('does not save a refreshed catalog over the same connection id after switching to %s', async (_name, next) => {
    mountDb();
    let owner = { dataOwnerId: 'owner-a', generation: 1 };
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ currentOwnerSession: () => owner }));
    const config = (name: string, contextWindow: number): CustomProviderConfig => ({ id: 'openrouter', name, runtimes: {
      codex: { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: 'both', name: 'Both', contextWindow, defaultEnabled: false }] },
    } });
    const refresh = async () => ({ listingReceipts: { codex: (await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: 'https://openrouter.ai/api/v1', authMethod: 'apiKey', savedProviderId: 'openrouter',
    }) as { listingReceipt: string }).listingReceipt } });
    await createCustomProvider(config('Current', 64_000));
    const before = await getCustomProvider('openrouter');
    const stale = await refresh();
    owner = next;
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config('Previous', 8_000), {}, stale))
      .rejects.toThrow(/active account changed/);
    expect(await getCustomProvider('openrouter')).toEqual(before);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config('Refreshed', 64_000), {}, await refresh());
    expect((await getCustomProvider('openrouter'))?.name).toBe('Refreshed');
  });

  describe('when a listing receipt is no longer held', () => {
    const baseUrl = 'https://openrouter.ai/api/v1';
    const config = (name: string, listed = false): CustomProviderConfig => {
      const runtime = { baseUrl, models: [{ id: 'both', name: 'Both', ...(listed && { listedUpstream: true as const }) }] };
      return { id: 'openrouter', name, runtimes: { codex: runtime, pi: { ...structuredClone(runtime), wireProtocol: 'openai-chat' } } };
    };
    const connect = (owner: { dataOwnerId: string; generation: number }) => {
      const session = { owner };
      const harness = new IpcHarness();
      registerProviderHandlers(harness, makeDeps({ currentOwnerSession: () => session.owner }));
      const list = async (agent: 'codex' | 'pi' = 'codex') => (await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
        agent, baseUrl, authMethod: 'apiKey', savedProviderId: 'openrouter',
      }) as { listingReceipt: string }).listingReceipt;
      return {
        list,
        switchTo: (next: typeof owner) => { session.owner = next; },
        listUntilDropped: async () => { for (let count = 0; count < 64; count++) await list(); },
        save: (...options: object[]) => harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config('Saved', true), {}, ...options),
      };
    };
    const first = { dataOwnerId: 'owner-a', generation: 1 };
    const second = { dataOwnerId: 'owner-b', generation: 2 };
    const expectSaved = async (listed: boolean) => {
      const saved = await getCustomProvider('openrouter');
      expect(saved?.name).toBe('Saved');
      expect(saved?.runtimes.codex?.models[0]?.listedUpstream).toBe(listed || undefined);
    };

    it.each([
      ['another account', [second]],
      ['another account and back', [second, { dataOwnerId: 'owner-a', generation: 3 }]],
      ['a new session of the same account', [{ dataOwnerId: 'owner-a', generation: 2 }]],
    ] as const)('refuses to save the earlier catalog after switching to %s', async (_name, sessions) => {
      mountDb();
      const app = connect(first);
      await createCustomProvider(config('Current'));
      const before = await getCustomProvider('openrouter');
      const receipt = await app.list();
      for (const session of sessions) {
        app.switchTo(session);
        await app.listUntilDropped();
      }
      await expect(app.save({ listingReceipts: { codex: receipt } })).rejects.toThrow(/active account changed/);
      await expect(app.save({ listingReceipts: { codex: receipt, pi: await app.list('pi') } })).rejects.toThrow(/active account changed/);
      expect(await getCustomProvider('openrouter')).toEqual(before);
      await app.save({ listingReceipts: { codex: await app.list() } });
      await expectSaved(true);
    });

    it('still saves for the same session without trusting the listing marker', async () => {
      mountDb();
      const app = connect(first);
      await createCustomProvider(config('Current'));
      const receipt = await app.list();
      await app.listUntilDropped();
      await app.save({ listingReceipts: { codex: receipt } });
      await expectSaved(false);
    });

    it.each([
      ['no options', []],
      ['no receipts', [{ source: 'manual-settings' }]],
      ['empty receipts', [{ listingReceipts: {} }]],
      ['a receipt of the earlier format', [{ listingReceipts: { codex: '00000000-0000-4000-8000-000000000000' } }]],
    ] as const)('still saves after an account switch with %s', async (_name, options) => {
      mountDb();
      const app = connect(first);
      await createCustomProvider(config('Current'));
      app.switchTo(second);
      await app.save(...options);
      await expectSaved(false);
    });

    it('still saves with a receipt issued before a restart', async () => {
      mountDb();
      await createCustomProvider(config('Current'));
      const receipt = await connect({ dataOwnerId: 'owner-a', generation: 5 }).list();
      await connect(first).save({ listingReceipts: { codex: receipt } });
      await expectSaved(false);
    });
  });

  it('keeps the upstream listing marker across saves and drops it on a key or endpoint change', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: vi.fn(() => 'old-key'),
      storeCustomProviderKey: vi.fn(() => true),
    }));
    const config = (listed: boolean, baseUrl = 'https://gw.example.test/v1'): CustomProviderConfig => ({
      id: 'listed-gw', name: 'Gateway', runtimes: { codex: { baseUrl, models: [
        { id: 'listed', name: 'Listed', discoveredMetadata: {}, ...(listed ? { listedUpstream: true as const } : {}) },
        { id: 'manual', name: 'Manual' },
      ] } },
    });
    const marked = async () => (await getCustomProvider('listed-gw'))?.runtimes.codex?.models
      .filter(model => model.listedUpstream).map(model => model.id);
    const receipt = async () => ({ listingReceipts: { codex: (await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: 'https://gw.example.test/v1', authMethod: 'apiKey', savedProviderId: 'listed-gw',
    }) as { listingReceipt: string }).listingReceipt } });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config(false), { codex: 'old-key' });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(true));
    expect(await marked()).toEqual([]);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(true), {}, await receipt());
    expect(await marked()).toEqual(['listed']);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(false));
    expect(await marked()).toEqual(['listed']);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(false), { codex: 'new-key' });
    expect(await marked()).toEqual([]);
    const stale = await receipt();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(false), { codex: 'newer-key' });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(true), {}, stale);
    expect(await marked()).toEqual([]);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config(true, 'https://other.example.test/v1'), {}, await receipt());
    expect(await marked()).toEqual([]);
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('keeps only the display status after an OpenRouter image timeout for %s', async agent => {
    mountDb();
    const id = 'openrouter';
    const baseUrl = 'https://openrouter.ai/api/v1';
    const harness = new IpcHarness();
    let partial = false;
    let ids = ['current', 'gone', 'back'];
    registerProviderHandlers(harness, makeDeps({
      readSavedProviderRoute: () => ({ baseUrl, modelsUrl: null }),
      readCustomProviderKeyForMutation: () => 'key',
      fetchModels: spec => fetchProviderModels(spec, async url => {
        const modality = new URL(String(url)).searchParams.get('output_modalities');
        if (partial && modality === 'image') throw new DOMException('Timed out', 'TimeoutError');
        return Response.json({ data: modality ? [] : ids.map(id => ({ id })) });
      }),
    }));
    const config: CustomProviderConfig = { id, name: id, runtimes: { [agent]: {
      baseUrl, ...(agent === 'pi' && { wireProtocol: 'openai-chat' }),
      models: ids.map(id => ({ id, name: id, discoveredMetadata: {} })),
    } } };
    await createCustomProvider(config);
    const read = async () => (await getCustomProvider(id))!;
    const missing = async () => buildUserProvider(await read()).models[agent]!
      .filter(model => model.userModelConfig?.missingUpstream).map(model => model.id);
    const refresh = async () => {
      const result = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
        agent, baseUrl, authMethod: 'apiKey', apiKey: 'key', savedProviderId: id,
      }) as { complete: boolean; models: DiscoveredModel[]; listingReceipt: string };
      expect(result.complete).toBe(!partial);
      const next = await read();
      const runtime = next.runtimes[agent]!;
      runtime.models = runtime.models.map(({ missingUpstream: _missing, ...model }) => ({
        ...model, listedUpstream: true as const,
        ...(result.complete && !result.models.some(row => row.id === model.id) && { missingUpstream: true as const }),
      }));
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, next, {}, { listingReceipts: { [agent]: result.listingReceipt } });
    };
    await refresh();
    ids = ['current'];
    await refresh();
    expect(await missing()).toEqual(['gone', 'back']);
    const stale = await read();
    partial = true;
    ids.push('back');
    await refresh();
    await refresh();
    expect(await missing()).toEqual(['gone']);
    const remove = () => harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, stale, {}, {
      removeWithdrawnModels: [{ agent, modelId: 'gone' }],
    });
    expect(await remove()).toMatchObject({ withdrawnRemoved: [] });
    expect(await missing()).toEqual(['gone']);
    partial = false;
    await refresh();
    expect(await remove()).toMatchObject({ withdrawnRemoved: [{ agent, modelId: 'gone' }] });
  });

  it.each(['claude-code', 'codex', 'pi'] as const)('retains Flash status without allowing removal after a probe timeout for %s', async agent => {
    mountDb();
    const harness = new IpcHarness();
    const id = 'glm-test';
    const flash = 'glm-realtime-flash';
    const baseUrl = 'https://open.bigmodel.cn/api/paas/v4';
    const catalogPresetId = 'zhipu-glm-cn';
    let access: 'available' | 'unavailable' | 'unknown' = 'available';
    registerProviderHandlers(harness, makeDeps({
      readSavedProviderRoute: () => ({ baseUrl, modelsUrl: null, catalogPresetId }),
      readCustomProviderKeyForMutation: () => 'key',
      fetchModels: spec => fetchProviderModels({ ...spec, probeGlmFlash: async () => access },
        async () => Response.json({ data: [{ id: 'glm-5' }] })),
    }));
    await createCustomProvider({ id, name: 'GLM', runtimes: { [agent]: {
      baseUrl, catalogPresetId, ...(agent === 'pi' && { wireProtocol: 'openai-chat' }), models: [],
    } } });
    const refresh = async () => {
      const result = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
        agent, baseUrl, authMethod: 'apiKey', apiKey: 'key', savedProviderId: id,
      }) as Awaited<ReturnType<typeof fetchProviderModels>>;
      expect(result.complete).toBe(true);
      const config = (await getCustomProvider(id))!;
      const runtime = config.runtimes[agent]!;
      runtime.models = mergeDiscoveredRuntimeModels(runtime.models, result.models!).map(({ missingUpstream: _old, ...model }) => ({
        ...model, listedUpstream: true as const,
        ...(model.id === flash && result.glmFlashProbe === 'unavailable' && { missingUpstream: true as const }),
      }));
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, { listingReceipts: { [agent]: result.listingReceipt } });
      return (await getCustomProvider(id))!.runtimes[agent]!.models.filter(model => model.missingUpstream).map(model => model.id);
    };
    expect(await refresh()).toEqual([]);
    access = 'unavailable';
    expect(await refresh()).toEqual([flash]);
    const stale = await getCustomProvider(id);
    access = 'unknown';
    expect(await refresh()).toEqual([flash]);
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, stale, {}, {
      removeWithdrawnModels: [{ agent, modelId: flash }],
    })).toMatchObject({ withdrawnRemoved: [] });
    access = 'available';
    expect(await refresh()).toEqual([]);
  });

  it('allows separate removals from the same complete listing until a partial refresh', async () => {
    mountDb();
    const harness = new IpcHarness();
    const config = structuredClone(validConfig);
    const runtime = config.runtimes.codex!;
    runtime.models = ['gone', 'gone2', 'gone3'].map(id => ({ id, name: id, listedUpstream: true, missingUpstream: true }));
    await createCustomProvider(config);
    let complete = true;
    registerProviderHandlers(harness, makeDeps({
      fetchModels: async () => ({ ok: true, complete, models: [{ id: 'other', name: 'Other' }] }),
    }));
    const fetch = () => harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: runtime.baseUrl, authMethod: 'apiKey', savedProviderId: config.id,
    }) as Promise<{ listingReceipt: string }>;
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, {
      originalEndpoints: customProviderEndpoints(config),
      listingReceipts: { codex: (await fetch()).listingReceipt },
    });
    const remove = (modelId: string) => harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, {
      removeWithdrawnModels: [{ agent: 'codex', modelId }],
    });
    for (const modelId of ['gone', 'gone2']) {
      expect(await remove(modelId)).toMatchObject({ withdrawnRemoved: [{ agent: 'codex', modelId }] });
    }
    complete = false;
    await fetch();
    expect(await remove('gone3')).toMatchObject({ withdrawnRemoved: [] });
    expect((await getCustomProvider(config.id))!.runtimes.codex!.models.map(model => model.id)).toEqual(['gone3']);
  });

  it.each(['endpoint', 'headers', 'key'] as const)('keeps a partial refresh display marker only until the %s changes', async change => {
    mountDb();
    const harness = new IpcHarness();
    const config = structuredClone(validConfig);
    const runtime = config.runtimes.codex!;
    runtime.models[0] = { ...runtime.models[0]!, listedUpstream: true, missingUpstream: true };
    config.runtimes.pi = { ...structuredClone(runtime), wireProtocol: 'openai-chat' };
    await createCustomProvider(config);
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: () => 'key',
      fetchModels: async spec => ({ ok: true, complete: spec.agent === 'codex', models: [{ id: 'other', name: 'Other' }] }),
    }));
    const listingReceipts: Partial<Record<AgentKind, string>> = {};
    for (const agent of ['pi', 'codex'] as const) {
      const result = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
        agent, baseUrl: runtime.baseUrl, authMethod: 'apiKey', savedProviderId: config.id,
      }) as { listingReceipt: string };
      listingReceipts[agent] = result.listingReceipt;
    }
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, { listingReceipts });
    const removeWithdrawnModels = ['pi', 'codex'].map(agent => ({ agent, modelId: runtime.models[0]!.id }));
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, { removeWithdrawnModels }))
      .toMatchObject({ withdrawnRemoved: [] });
    const status = async () => (await getCustomProvider(config.id))!.runtimes.codex!.models[0]?.missingUpstream;
    expect(await status()).toBe(true);
    if (change === 'endpoint') runtime.baseUrl = 'https://other.example/v1';
    if (change === 'headers') runtime.headers = { 'X-Project': 'another' };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, change === 'key' ? { codex: 'new-key' } : {});
    expect(await status()).toBeUndefined();
  });

  it('discards a refresh saved after the provider endpoint changed', async () => {
    mountDb();
    const harness = new IpcHarness();
    const config = structuredClone(validConfig);
    const runtime = config.runtimes.codex!;
    await createCustomProvider(config);
    registerProviderHandlers(harness, makeDeps({
      fetchModels: async () => ({ ok: true, complete: true, models: [{ id: 'old-only', name: 'Old only' }] }),
    }));
    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: runtime.baseUrl, authMethod: 'apiKey', savedProviderId: config.id,
    }) as { listingReceipt: string };
    const originalEndpoints = customProviderEndpoints(config);
    const latest = structuredClone(config);
    latest.runtimes.codex!.baseUrl = 'https://other.example/v1';
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, latest, {});
    const saved = await getCustomProvider(config.id);
    runtime.models.push({ id: 'old-only', name: 'Old only', listedUpstream: true });
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, {
      originalEndpoints, listingReceipts: { codex: result.listingReceipt },
    })).rejects.toThrow(/provider-connection-changed/);
    expect(await getCustomProvider(config.id)).toEqual(saved);
  });

  it.each([
    'name only', 'partial refresh', 'account switch', 'address', 'headers', 'key', 'model edit',
  ] as const)('checks the withdrawal review when renaming an open connection after %s', async (change) => {
    mountDb();
    const harness = new IpcHarness();
    const initial = structuredClone(validConfig);
    const runtime = initial.runtimes.codex!;
    runtime.models[0]!.listedUpstream = true;
    runtime.models.push({ id: 'other', name: 'Other' });
    await createCustomProvider(initial);
    let owner = { dataOwnerId: 'owner-a', generation: 1 };
    let complete = true;
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => owner,
      readCustomProviderKeyForMutation: () => 'old-key',
      beginRouteMutation: beginProviderRouteMutation,
      fetchModels: async () => ({ ok: true, complete, models: [{ id: 'other', name: 'Other' }] }),
    }));
    const fetchModels = () => harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: runtime.baseUrl, authMethod: 'apiKey', savedProviderId: initial.id,
    }) as Promise<{ listingReceipt: string }>;
    const result = await fetchModels();
    const refreshed = structuredClone(initial);
    refreshed.runtimes.codex!.models[0]!.missingUpstream = true;
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, refreshed, {}, {
      listingReceipts: { codex: result.listingReceipt },
    });
    expect((await getCustomProvider(initial.id))?.runtimes.codex!.models[0]!.missingUpstream).toBe(true);
    if (change === 'partial refresh') {
      complete = false;
      await fetchModels();
    }
    if (change === 'account switch') owner = { dataOwnerId: 'owner-b', generation: 2 };
    const renamed = { ...structuredClone(initial), name: 'Renamed' };
    if (change === 'address') renamed.runtimes.codex!.baseUrl = 'https://other.example/v1';
    if (change === 'headers') renamed.runtimes.codex!.headers = { 'X-Project': 'another' };
    if (change === 'model edit') renamed.runtimes.codex!.models[1]!.name = 'Edited model';
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, renamed, change === 'key' ? { codex: 'new-key' } : {}, {
      source: 'manual-settings', originalEndpoints: customProviderEndpoints(initial),
    })).resolves.toEqual({ ok: true });
    const saved = await getCustomProvider(initial.id);
    expect(saved?.name).toBe('Renamed');
    expect(saved?.runtimes.codex!.models[0]!.missingUpstream)
      .toBe(['address', 'headers', 'key'].includes(change) ? undefined : true);
    const targets = [{ agent: 'codex', modelId: runtime.models[0]!.id }];
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, saved, {}, { removeWithdrawnModels: targets }))
      .toMatchObject({ withdrawnRemoved: change === 'name only' ? targets : [] });
    expect((await getCustomProvider(initial.id))?.runtimes.codex!.models.map(model => model.id))
      .toEqual(change === 'name only' ? ['other'] : runtime.models.map(model => model.id));
  });

  it('cannot renew a withdrawal with an older listing after a newer partial response', async () => {
    mountDb();
    const harness = new IpcHarness();
    const config = structuredClone(validConfig);
    const runtime = config.runtimes.codex!;
    const model = runtime.models[0]!;
    model.listedUpstream = model.missingUpstream = true;
    await createCustomProvider(config);
    let complete = true;
    registerProviderHandlers(harness, makeDeps({
      fetchModels: async () => ({ ok: true, complete, models: [{ id: 'other', name: 'Other' }] }),
    }));
    const fetch = () => harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: runtime.baseUrl, authMethod: 'apiKey', savedProviderId: config.id,
    }) as Promise<{ listingReceipt: string }>;
    const older = await fetch();
    complete = false;
    await fetch();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, { listingReceipts: { codex: older.listingReceipt } });
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, {}, {
      removeWithdrawnModels: [{ agent: 'codex', modelId: model.id }],
    })).toMatchObject({ withdrawnRemoved: [] });
  });

  it('applies confirmed withdrawals to the latest saved connection only', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: vi.fn(() => 'key'),
      fetchModels: async () => ({ ok: true, complete: true, models: [{ id: 'old', name: 'old' }] }),
    }));
    const row = (id: string, listed = true, missing = false) => ({ id, name: id, discoveredMetadata: {},
      ...(listed ? { listedUpstream: true as const } : {}), ...(missing ? { missingUpstream: true as const } : {}) });
    const base = (models: ReturnType<typeof row>[]): CustomProviderConfig => ({ id: 'withdraw-gw', name: 'Gateway',
      runtimes: { codex: { baseUrl: 'https://gw.example.test/v1', models } } });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, base([row('gone', false)]), { codex: 'key' });
    const fetched = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', baseUrl: 'https://gw.example.test/v1', authMethod: 'apiKey', savedProviderId: 'withdraw-gw',
    }) as { listingReceipt: string };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, base([row('gone', true, true), row('old'), row('fresh'), row('kept', false)]),
      {}, { listingReceipts: { codex: fetched.listingReceipt } });
    const stalePage = base([row('gone', true, true), row('old', true, true), row('kept')]);
    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, stalePage, {}, {
      removeWithdrawnModels: ['gone', 'old', 'kept'].map(modelId => ({ agent: 'codex' as const, modelId })),
    });
    expect(result).toEqual({ ok: true, withdrawnRemoved: [{ agent: 'codex', modelId: 'gone' }], withdrawnGoneIds: ['gone'] });
    expect((await getCustomProvider('withdraw-gw'))?.runtimes.codex?.models.map(model => model.id))
      .toEqual(['old', 'fresh', 'kept']);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, stalePage, { codex: 'other' }, {
      removeWithdrawnModels: [{ agent: 'codex', modelId: 'old' }],
    })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, stalePage, {}, {
      removeWithdrawnModels: [{ agent: 'codex', modelId: 'x'.repeat(600) }],
    })).resolves.toMatchObject({ ok: true, withdrawnRemoved: [] });
  });

  it('hard-cuts config and credential changes, but skips display-only edits', async () => {
    mountDb();
    const harness = new IpcHarness();
    const prepare = vi.fn(async () => {});
    const finalize = vi.fn(async () => {});
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => ['codex-1'],
      prepareCodexCustomProviderHostChange: prepare,
      finalizeCodexCustomProviderHostChange: finalize,
      readCustomProviderKeyForMutation: vi.fn(() => 'old-key'),
      storeCustomProviderKey: vi.fn(() => true),
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('mutable-provider');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    prepare.mockClear();
    finalize.mockClear();

    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, name: 'Renamed' });
    expect(prepare).not.toHaveBeenCalled();

    await harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { ...config, name: 'Renamed again' },
      { codex: 'old-key' },
    );
    expect(prepare).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();

    await harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      imageProviderConfig(config.id, { baseUrl: 'https://new-images.example.test/v1' }),
      { codex: 'new-key' },
    );
    expect(prepare).toHaveBeenCalledOnce();
    expect(finalize).toHaveBeenCalledOnce();
    expect(deps.storeCustomProviderKey).toHaveBeenCalledWith(config.id, 'codex', 'new-key');
  });

  it.each([
    [
      'capability',
      (config: CustomProviderConfig) => {
        const next = structuredClone(config);
        delete next.runtimes.codex?.supportsImageGeneration;
        return next;
      },
    ],
    [
      'runtime request path',
      (config: CustomProviderConfig) => ({
        ...config,
        runtimes: {
          ...config.runtimes,
          codex: { ...config.runtimes.codex!, requestPath: '/custom-responses' },
        },
      }),
    ],
    [
      'eligible model id',
      (config: CustomProviderConfig) => ({
        ...config,
        runtimes: {
          ...config.runtimes,
          codex: {
            ...config.runtimes.codex!,
            models: [{ id: 'replacement-model', name: 'Replacement model' }],
          },
        },
      }),
    ],
    [
      'model-level upstream',
      (config: CustomProviderConfig) => ({
        ...config,
        runtimes: {
          ...config.runtimes,
          codex: {
            ...config.runtimes.codex!,
            models: [
              {
                id: 'chat-model',
                name: 'Chat model',
                route: {
                  baseUrl: 'https://images.example.test/model-route/v1',
                  wireProtocol: 'openai-responses' as const,
                },
              },
            ],
          },
        },
      }),
    ],
  ] as const)(
    'publishes one permanent dispatch generation for a config-only %s change',
    async (_label, mutate) => {
      mountDb();
      const harness = new IpcHarness();
      let commitCount = 0;
      const beginTrackedRouteMutation = (providerId: string) => {
        const release = beginProviderRouteMutation(providerId);
        const commit = release.commit.bind(release);
        release.commit = () => {
          commitCount += 1;
          commit();
        };
        return release;
      };
      const deps = makeDeps({ beginRouteMutation: beginTrackedRouteMutation });
      registerProviderHandlers(harness, deps);
      const config = imageProviderConfig(`config-generation-${_label.replaceAll(' ', '-')}`);
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
      const oldRevision = getProviderRouteCredentialRevision(config.id);
      commitCount = 0;

      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, mutate(config)),
      ).resolves.toEqual({ ok: true });

      expect(commitCount).toBe(1);
      expect(getProviderRouteCredentialRevision(config.id)).not.toBe(oldRevision);
      expect(isProviderRouteMutationInProgress(config.id)).toBe(false);
      expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledTimes(2);
      expect(deps.finalizeCodexCustomProviderHostChange).toHaveBeenCalledTimes(2);
    },
  );

  it.each(['oauth', 'none'] as const)(
    'does not hard-cut a busy %s Provider for display-only fields',
    async (authMethod) => {
      mountDb();
      const harness = new IpcHarness();
      let busyIds: string[] = [];
      let commitCount = 0;
      const deps = makeDeps({
        listBusyLocalCodexSessionIds: () => busyIds,
        beginRouteMutation: vi.fn(() => {
          const release = (() => {}) as (() => void) & { commit(): void };
          release.commit = () => {
            commitCount += 1;
          };
          return release;
        }),
      });
      registerProviderHandlers(harness, deps);
      const config: CustomProviderConfig = {
        ...imageProviderConfig(`display-only-${authMethod}`, {
          baseUrl:
            authMethod === 'none' ? 'http://127.0.0.1:4567/v1' : 'https://images.example.test/v1',
        }),
        auth:
          authMethod === 'none'
            ? { method: 'none' }
            : {
                method: 'oauth',
                oauth: {
                  authorizeUrl: 'https://auth.example.test/authorize',
                  tokenUrl: 'https://auth.example.test/token',
                  clientId: 'desktop-fixture',
                  scopes: 'openid',
                },
              },
      };
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
      commitCount = 0;
      vi.mocked(deps.prepareCodexCustomProviderHostChange!).mockClear();
      vi.mocked(deps.finalizeCodexCustomProviderHostChange!).mockClear();
      busyIds = ['codex-1'];

      const updated: CustomProviderConfig = {
        ...config,
        name: 'Renamed Provider',
        runtimes: {
          ...config.runtimes,
          codex: {
            ...config.runtimes.codex!,
            models: config.runtimes.codex!.models.map((model) => ({
              ...model,
              name: 'Renamed model',
              defaultEnabled: false,
            })),
          },
        },
      };
      await expect(
        harness.invoke(
          MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
          updated,
          {},
          { source: 'manual-settings' },
        ),
      ).resolves.toEqual({ ok: true });

      expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
      expect(deps.finalizeCodexCustomProviderHostChange).not.toHaveBeenCalled();
      expect(deps.oauthCancel).not.toHaveBeenCalled();
      expect(deps.removeOAuthCredentials).not.toHaveBeenCalled();
      expect(deps.readCustomProviderKeyForMutation).not.toHaveBeenCalled();
      expect(deps.readCustomProviderHeadersForMutation).not.toHaveBeenCalled();
      expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
      expect(deps.removeCustomProviderHeaders).not.toHaveBeenCalled();
      expect(commitCount).toBe(0);
    },
  );

  it('publishes one generation for a combined route and credential change', async () => {
    mountDb();
    const harness = new IpcHarness();
    let commitCount = 0;
    const deps = makeDeps({
      beginRouteMutation: (providerId) => {
        const release = beginProviderRouteMutation(providerId);
        const commit = release.commit.bind(release);
        release.commit = () => {
          commitCount += 1;
          commit();
        };
        return release;
      },
      readCustomProviderKeyForMutation: vi.fn(() => 'old-key'),
      storeCustomProviderKey: vi.fn(() => true),
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('route-credential-generation');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const oldRevision = getProviderRouteCredentialRevision(config.id);
    commitCount = 0;

    await harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      imageProviderConfig(config.id, { baseUrl: 'https://replacement.example.test/v1' }),
      { codex: 'new-key' },
    );

    expect(commitCount).toBe(1);
    expect(getProviderRouteCredentialRevision(config.id)).not.toBe(oldRevision);
    expect(deps.storeCustomProviderKey).toHaveBeenCalledOnce();
  });

  it('requires confirmation before mutating an enabled Provider endpoint or credential', async () => {
    mountDb();
    const harness = new IpcHarness();
    let busyIds: string[] = [];
    const storeCustomProviderKey = vi.fn(() => true);
    registerProviderHandlers(
      harness,
      makeDeps({
        listBusyLocalCodexSessionIds: () => busyIds,
        readCustomProviderKeyForMutation: vi.fn(() => 'old-key'),
        storeCustomProviderKey,
      }),
    );
    const config = imageProviderConfig('manual-mutation-provider');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { codex: 'old-key' });
    storeCustomProviderKey.mockReset().mockReturnValue(true);
    busyIds = ['codex-1', 'codex-2', 'codex-3'];

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        imageProviderConfig(config.id, { baseUrl: 'https://replacement.example.test/v1' }),
        { codex: 'new-key' },
        { source: 'manual-settings' },
      ),
    ).resolves.toEqual({
      ok: false,
      confirmationRequired: 'codex-image-generation-reload',
      busyCount: 3,
    });
    expect((await getCustomProvider(config.id))?.runtimes.codex?.baseUrl).toBe(
      'https://images.example.test/v1',
    );
    expect(storeCustomProviderKey).not.toHaveBeenCalled();
  });

  it('uses the same hard cut for headers, capability removal, OAuth, and delete', async () => {
    mountDb();
    const harness = new IpcHarness();
    const prepare = vi.fn(async () => {});
    const finalize = vi.fn(async () => {});
    const headers = new Map<AgentKind, Record<string, string>>();
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => ['codex-1'],
      prepareCodexCustomProviderHostChange: prepare,
      finalizeCodexCustomProviderHostChange: finalize,
      hasAppliedCodexCustomProviderImageGeneration: () => true,
      readCustomProviderHeadersForMutation: vi.fn(
        (_providerId, agent: AgentKind) => headers.get(agent) ?? null,
      ),
      storeCustomProviderHeaders: vi.fn((_providerId, agent: AgentKind, value) => {
        headers.set(agent, { ...value });
        return true;
      }),
      removeCustomProviderHeaders: vi.fn((_providerId, agent: AgentKind) => {
        headers.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('hard-cut-matrix-provider', {
      headers: { Authorization: 'Bearer fixture-old' },
    });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);

    const reset = () => {
      prepare.mockClear();
      finalize.mockClear();
    };
    const expectOneHardCut = () => {
      expect(prepare).toHaveBeenCalledOnce();
      expect(finalize).toHaveBeenCalledOnce();
    };

    reset();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config);
    expect(prepare).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();

    reset();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, imageProviderConfig(config.id, {
      headers: { Authorization: 'Bearer fixture-new' },
    }));
    expectOneHardCut();

    reset();
    const disabled = imageProviderConfig(config.id);
    delete disabled.runtimes.codex?.supportsImageGeneration;
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, disabled);
    expectOneHardCut();

    reset();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config);
    expectOneHardCut();

    reset();
    await harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, config.id);
    expectOneHardCut();

    reset();
    await harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, config.id);
    expectOneHardCut();

    reset();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id);
    expectOneHardCut();
    expect(await getCustomProvider(config.id)).toBeNull();
  });

  it('publishes the route generation and releases the stopped Host guard when refresh fails after update persistence', async () => {
    mountDb();
    const harness = new IpcHarness();
    const finalize = vi.fn(async () => {});
    const broadcastChanged = vi.fn();
    const refreshCatalog = vi
      .fn<() => Promise<void>>()
      .mockResolvedValueOnce(undefined)
      .mockRejectedValueOnce(new Error('catalog refresh failed'));
    registerProviderHandlers(
      harness,
      makeDeps({
        beginRouteMutation: beginProviderRouteMutation,
        refreshCatalog,
        broadcastChanged,
        finalizeCodexCustomProviderHostChange: finalize,
      }),
    );
    const config = imageProviderConfig('catalog-failure-provider');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const oldRevision = getProviderRouteCredentialRevision(config.id);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...config,
        runtimes: {
          ...config.runtimes,
          codex: { ...config.runtimes.codex!, requestPath: '/replacement-responses' },
        },
      }),
    ).resolves.toEqual({ ok: true });
    expect((await getCustomProvider(config.id))?.runtimes.codex?.requestPath).toBe(
      '/replacement-responses',
    );
    expect(getProviderRouteCredentialRevision(config.id)).not.toBe(oldRevision);
    expect(finalize).toHaveBeenCalledTimes(2);
    expect(broadcastChanged).toHaveBeenCalledTimes(2);
  });

  it('never revives an old dispatch generation after deleting and recreating the same Provider id', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ beginRouteMutation: beginProviderRouteMutation }));
    const config = imageProviderConfig('generation-aba-provider');

    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const createdRevision = getProviderRouteCredentialRevision(config.id);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id);
    const deletedRevision = getProviderRouteCredentialRevision(config.id);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const recreatedRevision = getProviderRouteCredentialRevision(config.id);

    expect(deletedRevision).not.toBe(createdRevision);
    expect(recreatedRevision).not.toBe(deletedRevision);
    expect(recreatedRevision).not.toBe(createdRevision);
  });

  it('accepts and stages a Pi-native runtime key', async () => {
    mountDb();
    const harness = new IpcHarness();
    const storeCustomProviderKey = vi.fn(() => true);
    registerProviderHandlers(harness, makeDeps({ storeCustomProviderKey }));
    const config: CustomProviderConfig = {
      id: 'pi-native',
      name: 'Pi Native',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://pi-native.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'native-model', name: 'Native Model' }],
        },
      },
    };

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { pi: 'pi-secret' }),
    ).resolves.toEqual({ ok: true });
    expect(storeCustomProviderKey).toHaveBeenCalledWith('pi-native', 'pi', 'pi-secret');
  });

  it('encrypts runtime headers and never persists their values in SQLite', async () => {
    mountDb();
    const harness = new IpcHarness();
    const storeCustomProviderHeaders = vi.fn(() => true);
    registerProviderHandlers(harness, makeDeps({ storeCustomProviderHeaders }));
    const config: CustomProviderConfig = {
      id: 'header-auth',
      name: 'Header Auth',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://header-auth.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M' }],
          headers: {
            Authorization: 'Bearer top-secret',
            'X-Org': 'also-private',
          },
        },
      },
    };

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config),
    ).resolves.toEqual({ ok: true });
    expect(storeCustomProviderHeaders).toHaveBeenCalledWith(
      'header-auth',
      'pi',
      config.runtimes.pi?.headers,
    );
    const row = raw?.prepare('SELECT runtimes FROM custom_providers WHERE id = ?').get(
      'header-auth',
    ) as { runtimes: string };
    expect(row.runtimes).not.toContain('top-secret');
    expect(row.runtimes).not.toContain('also-private');
    expect(JSON.parse(row.runtimes).pi.headers).toBeUndefined();
  });

  it('restores encrypted runtime headers when the config update fails', async () => {
    mountDb();
    const harness = new IpcHarness();
    const headers = new Map<AgentKind, Record<string, string>>();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderHeadersForMutation: vi.fn(
        (_providerId, agent) => headers.get(agent) ?? null,
      ),
      storeCustomProviderHeaders: vi.fn((_providerId, agent, value) => {
        headers.set(agent, { ...value });
        return true;
      }),
      removeCustomProviderHeaders: vi.fn((_providerId, agent) => {
        headers.delete(agent);
        return { success: true };
      }),
    }));
    const config: CustomProviderConfig = {
      id: 'header-rollback',
      name: 'Header Rollback',
      runtimes: {
        pi: {
          baseUrl: 'https://header-rollback.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M' }],
          headers: { Authorization: 'Bearer old' },
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    raw!.exec(`
      CREATE TRIGGER fail_header_provider_update
      BEFORE UPDATE ON custom_providers
      BEGIN
        SELECT RAISE(ABORT, 'simulated header write failure');
      END
    `);

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...config,
      runtimes: {
        pi: {
          baseUrl: 'https://different-endpoint.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M' }],
        },
      },
    })).rejects.toThrow(/simulated header write failure/);
    expect(headers.get('pi')).toEqual({ Authorization: 'Bearer old' });
  });

  it('preserves stored headers when an update omits them (edit name/model without touching headers)', async () => {
    mountDb();
    const harness = new IpcHarness();
    const headers = new Map<AgentKind, Record<string, string>>();
    const removeCustomProviderHeaders = vi.fn((_providerId, agent: AgentKind) => {
      headers.delete(agent);
      return { success: true };
    });
    const storeCustomProviderHeaders = vi.fn((_providerId, agent: AgentKind, value: Record<string, string>) => {
      headers.set(agent, { ...value });
      return true;
    });
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderHeadersForMutation: vi.fn((_providerId, agent: AgentKind) => headers.get(agent) ?? null),
      storeCustomProviderHeaders,
      removeCustomProviderHeaders,
    }));
    const base: CustomProviderConfig = {
      id: 'keep-headers',
      name: 'Keep Headers',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://keep.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M' }],
          headers: { Authorization: 'Bearer keepme' },
        },
      },
    };
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, base)).resolves.toEqual({ ok: true });
    expect(headers.get('pi')).toEqual({ Authorization: 'Bearer keepme' });

    removeCustomProviderHeaders.mockClear();
    storeCustomProviderHeaders.mockClear();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...base,
      runtimes: {
        pi: {
          baseUrl: 'https://keep.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M renamed' }],
        },
      },
    })).resolves.toEqual({ ok: true });
    expect(removeCustomProviderHeaders).not.toHaveBeenCalledWith('keep-headers', 'pi');
    expect(storeCustomProviderHeaders).not.toHaveBeenCalled();
    expect(headers.get('pi')).toEqual({ Authorization: 'Bearer keepme' });

    removeCustomProviderHeaders.mockClear();
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...base,
      auth: { method: 'none' },
      runtimes: {
        pi: {
          baseUrl: 'http://127.0.0.1:8080/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M' }],
        },
      },
    })).resolves.toEqual({ ok: true });
    expect(removeCustomProviderHeaders).toHaveBeenCalledWith('keep-headers', 'pi');
    expect(headers.get('pi')).toBeUndefined();
  });

  it('clears stored headers when an update moves the runtime to a different endpoint', async () => {
    mountDb();
    const harness = new IpcHarness();
    const headers = new Map<AgentKind, Record<string, string>>();
    const removeCustomProviderHeaders = vi.fn((_providerId, agent: AgentKind) => {
      headers.delete(agent);
      return { success: true };
    });
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderHeadersForMutation: vi.fn((_providerId, agent: AgentKind) => headers.get(agent) ?? null),
      storeCustomProviderHeaders: vi.fn((_providerId, agent: AgentKind, value: Record<string, string>) => {
        headers.set(agent, { ...value });
        return true;
      }),
      removeCustomProviderHeaders,
    }));
    const config: CustomProviderConfig = {
      id: 'move-headers',
      name: 'Move Headers',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://old-endpoint.example/v1',
          wireProtocol: 'openai-chat',
          modelsUrl: 'https://old-endpoint.example/models',
          models: [{ id: 'm', name: 'M' }],
          headers: { Authorization: 'Bearer endpoint-bound' },
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    removeCustomProviderHeaders.mockClear();

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...config,
      runtimes: {
        pi: {
          baseUrl: 'https://new-endpoint.example/v1',
          wireProtocol: 'openai-chat',
          modelsUrl: 'https://new-endpoint.example/models',
          models: [{ id: 'm', name: 'M' }],
        },
      },
    })).resolves.toEqual({ ok: true });

    expect(removeCustomProviderHeaders).toHaveBeenCalledWith('move-headers', 'pi');
    expect(headers.get('pi')).toBeUndefined();
  });

  it('clears a stored API key when an update moves the runtime to a different endpoint', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>();
    const removeCustomProviderKey = vi.fn((_providerId, agent: AgentKind) => {
      keys.delete(agent);
      return { success: true };
    });
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent: AgentKind) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent: AgentKind, value: string) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey,
    }));
    const config: CustomProviderConfig = {
      id: 'move-api-key',
      name: 'Move API key',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://old-endpoint.example/v1',
          wireProtocol: 'openai-chat',
          modelsUrl: 'https://old-endpoint.example/models',
          models: [{ id: 'm', name: 'M' }],
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, {
      pi: 'endpoint-bound-key',
    });
    removeCustomProviderKey.mockClear();

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...config,
      name: 'Move API key — model edit only',
      runtimes: {
        pi: {
          ...config.runtimes.pi!,
          models: [{ id: 'm', name: 'M renamed' }],
        },
      },
    })).resolves.toEqual({ ok: true });
    expect(removeCustomProviderKey).not.toHaveBeenCalledWith('move-api-key', 'pi');
    expect(keys.get('pi')).toBe('endpoint-bound-key');
    removeCustomProviderKey.mockClear();

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...config,
      runtimes: {
        pi: {
          baseUrl: 'https://new-endpoint.example/v1',
          wireProtocol: 'openai-chat',
          modelsUrl: 'https://new-endpoint.example/models',
          models: [{ id: 'm', name: 'M' }],
        },
      },
    })).resolves.toEqual({ ok: true });

    expect(removeCustomProviderKey).toHaveBeenCalledWith('move-api-key', 'pi');
    expect(keys.get('pi')).toBeUndefined();
  });

  it('merges stored main-only headers into a saved-provider model fetch', async () => {
    mountDb();
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async () => ({ ok: true, models: [{ id: 'm1', name: 'M1' }] }));
    registerProviderHandlers(harness, makeDeps({
      fetchModels,
      readSavedProviderRoute: vi.fn((providerId, agent) =>
        providerId === 'saved-1' && agent === 'pi'
          ? { baseUrl: 'https://saved.example/v1', modelsUrl: null }
          : null,
      ),
      readCustomProviderHeadersForMutation: vi.fn((providerId, agent) =>
        providerId === 'saved-1' && agent === 'pi' ? { Authorization: 'Bearer stored' } : null,
      ),
    }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'pi',
      baseUrl: 'https://saved.example/v1',
      authMethod: 'apiKey',
      savedProviderId: 'saved-1',
    })).resolves.toMatchObject({ ok: true });
    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({ headers: { Authorization: 'Bearer stored' } }),
    );
  });

  it.each([
    ['zhipu-coding-plan-cn', 'https://open.bigmodel.cn/api/coding/paas/v4'],
    ['zhipu-glm-global', 'https://api.z.ai/api/paas/v4'],
    ['zhipu-glm-cn', 'https://proxy.example/v4'],
  ])('uses saved preset identity and endpoint to exclude %s at %s from the voice probe', async (catalogPresetId, baseUrl) => {
    mountDb();
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async () => ({ ok: true, models: [{ id: 'chat', name: 'Chat' }] }));
    registerProviderHandlers(harness, makeDeps({
      fetchModels, readSavedProviderRoute: () => ({ catalogPresetId, baseUrl, modelsUrl: null }),
    }));
    await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      savedProviderId: 'saved-1', agent: 'pi', apiKey: 'fixture', authMethod: 'apiKey',
      catalogPresetId: 'zhipu-glm-cn', baseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    });
    expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ catalogPresetId, baseUrl }));
    expect(fetchModels).not.toHaveBeenCalledWith(expect.objectContaining({ probeGlmFlash: expect.any(Function) }));
  });

  it('pins the request target to the saved endpoint so a spoofed baseUrl cannot exfiltrate the secret header', async () => {
    mountDb();
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async () => ({ ok: true, models: [{ id: 'm1', name: 'M1' }] }));
    registerProviderHandlers(harness, makeDeps({
      fetchModels,
      readSavedProviderRoute: vi.fn(() => ({
        baseUrl: 'https://saved.example/v1',
        modelsUrl: 'https://saved.example/v1/models',
      })),
      readCustomProviderHeadersForMutation: vi.fn(() => ({ Authorization: 'Bearer stored' })),
    }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'pi',
      baseUrl: 'https://evil.example/v1',
      modelsUrl: 'https://evil.example/v1/models',
      authMethod: 'apiKey',
      savedProviderId: 'saved-1',
    })).resolves.toMatchObject({ ok: true });
    expect(fetchModels).toHaveBeenCalledWith(
      expect.objectContaining({
        baseUrl: 'https://saved.example/v1',
        modelsUrl: 'https://saved.example/v1/models',
        headers: { Authorization: 'Bearer stored' },
      }),
    );
  });

  it('does not merge the stored header when the saved provider route is unresolved (deleted / no runtime)', async () => {
    mountDb();
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async () => ({ ok: true, models: [{ id: 'm1', name: 'M1' }] }));
    registerProviderHandlers(harness, makeDeps({
      fetchModels,
      readSavedProviderRoute: vi.fn(() => null),
      readCustomProviderHeadersForMutation: vi.fn(() => ({ Authorization: 'Bearer stored' })),
    }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'pi',
      baseUrl: 'https://evil.example/v1',
      authMethod: 'apiKey',
      savedProviderId: 'gone-1',
    })).resolves.toMatchObject({ ok: true });
    expect(fetchModels).toHaveBeenCalledWith(
      expect.not.objectContaining({ headers: expect.objectContaining({ Authorization: expect.anything() }) }),
    );
  });

  it('rolls back partial create keys before any provider config is committed', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>();
    const storeCalls: string[] = [];
    const removeCalls: AgentKind[] = [];
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent, value) => {
        storeCalls.push(`${agent}:${value}`);
        if (agent === 'codex') return false;
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent) => {
        removeCalls.push(agent);
        keys.delete(agent);
        return { success: true };
      }),
    }));
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'partial-create',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'codex-model', name: 'Codex model' }],
        },
      },
    };

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        config,
        { 'claude-code': 'first-key', codex: 'second-key' },
      ),
    ).rejects.toThrow(/failed to update codex provider credential/);

    expect(await listCustomProviders()).toEqual([]);
    expect(keys.size).toBe(0);
    expect(storeCalls).toEqual([
      'claude-code:first-key',
      'codex:second-key',
    ]);
    expect(removeCalls).toEqual(['codex', 'claude-code']);
  });

  it('does not stage supplied API keys when creating a no-auth provider', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'local-no-auth',
      auth: { method: 'none' },
      runtimes: {
        codex: {
          ...validConfig.runtimes.codex!,
          baseUrl: 'http://127.0.0.1:4000/v1',
        },
      },
    };

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
        config,
        { codex: 'must-not-be-stored' },
      ),
    ).resolves.toEqual({ ok: true });

    expect(deps.readCustomProviderKeyForMutation).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
  });

  it('rejects invalid config (bad id) with INVALID_PARAMS and does not write', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, { ...validConfig, id: 'Bad Id' }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(await listCustomProviders()).toEqual([]);
    expect(deps.refreshCatalog).not.toHaveBeenCalled();
  });

  it.each(['cindy-local-ollama', 'cindy-local-llamacpp'])('rejects %s on the generic create/update path', async (id) => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, {
        ...validConfig,
        id,
      }),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...validConfig,
        id,
      }),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(await listCustomProviders()).toEqual([]);
  });

  it('reserves an active enterprise connection across every local mutation surface', async () => {
    mountDb();
    const harness = new IpcHarness();
    const managed = {
      id: 'byok-reserved', name: 'Enterprise', source: 'organization' as const,
      auth: { method: 'managed' as const }, access: { kind: 'managed' as const },
      agents: [], models: {}, routing: {},
    };
    const deps = makeDeps({
      listProviders: async () => [{ ...managed, connected: false } as ProviderView],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
    });
    registerProviderHandlers(harness, deps);
    const config = { ...validConfig, id: managed.id };
    deps.isOrganizationManagedProviderId = (providerId) => providerId === managed.id;

    try {
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, config.id),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, config.id),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, config.id),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.PROVIDER_PRESENTATION_SET, {
          providerId: config.id,
          action: 'rename',
          name: 'Must not persist',
          dataOwnerId: 'owner-a',
          ownerGeneration: 1,
        }),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      const priceTarget = {
        providerId: config.id,
        agent: 'codex' as const,
        modelId: 'managed-model',
      };
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_SET, priceTarget, {
          currency: 'USD',
          inputPerMtok: 1,
          outputPerMtok: 2,
        }),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_RESET, priceTarget),
      ).rejects.toThrow(/PERMISSION_DENIED/);
      expect(await listCustomProviders()).toEqual([]);
      expect(deps.refreshCatalog).not.toHaveBeenCalled();
      expect(deps.oauthLogin).not.toHaveBeenCalled();
      expect(deps.oauthLogout).not.toHaveBeenCalled();
      expect(deps.writeModelPriceOverride).not.toHaveBeenCalled();
      expect(deps.clearModelPriceOverride).not.toHaveBeenCalled();
    } finally {
      deps.isOrganizationManagedProviderId = () => false;
    }
  });

  it('keeps a legacy personal byok-prefixed Provider editable and removable', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    const legacy = { ...validConfig, id: 'byok-legacy-personal' };
    await createCustomProvider(legacy);

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...legacy,
      name: 'Updated legacy Provider',
    })).resolves.toEqual({ ok: true });
    expect((await getCustomProvider(legacy.id))?.name).toBe('Updated legacy Provider');
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, legacy.id),
    ).resolves.toEqual({ ok: true });
    expect(await getCustomProvider(legacy.id)).toBeNull();
  });

  it('reserves xai for new providers while preserving edits to an existing legacy row', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      stageClearProviderDisableOverrides: vi.fn(() => () => true),
    });
    registerProviderHandlers(harness, deps);
    const legacyXai: CustomProviderConfig = {
      id: 'xai',
      name: 'Legacy custom xAI',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://private-xai.example/v1',
          models: [{ id: 'private-grok', name: 'Private Grok' }],
        },
      },
    };

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, legacyXai)).rejects.toThrow(
      /INVALID_PARAMS/,
    );

    raw!
      .prepare(
        `INSERT INTO custom_providers
       (id, name, runtimes, auth, sort_order, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, 1, 1)`,
      )
      .run(
        legacyXai.id,
        legacyXai.name,
        JSON.stringify(legacyXai.runtimes),
        JSON.stringify(legacyXai.auth),
      );

    const migratedLegacyXai = await getCustomProvider('xai');
    expect(migratedLegacyXai?.runtimes.pi?.wireProtocol).toBe('openai-chat');
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...migratedLegacyXai!,
        name: 'Legacy custom xAI edited',
      }),
    ).resolves.toEqual({ ok: true });
    expect((await listCustomProviders())[0]?.name).toBe('Legacy custom xAI edited');

    const beforeDisconnect = await getCustomProvider('xai');
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, 'custom:xai'),
    ).resolves.toEqual({ ok: true });
    expect(await getCustomProvider('xai')).toEqual(beforeDisconnect);
    for (const agent of ['claude-code', 'codex', 'pi']) {
      expect(deps.removeCustomProviderKey).toHaveBeenCalledWith('xai', agent);
      expect(deps.removeCustomProviderHeaders).toHaveBeenCalledWith('xai', agent);
      expect(deps.removeCustomProviderKey).not.toHaveBeenCalledWith('custom:xai', agent);
    }

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'xai'),
    ).resolves.toEqual({ ok: true });
    expect(deps.stageClearProviderDisableOverrides).toHaveBeenCalledWith('custom:xai');
    expect(deps.stageClearProviderModelPriceOverrides).toHaveBeenCalledWith('custom:xai');
    expect(deps.stageClearProviderModelCompaction).toHaveBeenCalledWith('custom:xai');
    expect(await listCustomProviders()).toEqual([]);
  });

  it('rejects duplicate id with ALREADY_EXISTS', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps());
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig),
    ).rejects.toThrow(/ALREADY_EXISTS/);
  });

  it('updates an existing provider; missing id → NOT_FOUND', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);

    const upd = await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...validConfig,
      name: 'OR v2',
    });
    expect(upd).toEqual({ ok: true });
    expect((await listCustomProviders())[0].name).toBe('OR v2');

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...validConfig, id: 'ghost' }),
    ).rejects.toThrow(/NOT_FOUND/);
  });

  it('fails closed when the owner changes after custom update ingress, before staging secrets', async () => {
    mountDb();
    const harness = new IpcHarness();
    let ownerSession = { dataOwnerId: 'owner-a' as string | null, generation: 1 };
    const storeCustomProviderKey = vi.fn(() => true);
    const storeCustomProviderHeaders = vi.fn(() => true);
    const deps = makeDeps({
      currentOwnerSession: () => ownerSession,
      storeCustomProviderKey,
      storeCustomProviderHeaders,
    });
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = {
      id: 'owner-race',
      name: 'Owner A config',
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: 'https://owner-a.example/v1',
          wireProtocol: 'openai-chat',
          models: [{ id: 'm', name: 'M' }],
          headers: { Authorization: 'Bearer owner-a' },
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { pi: 'owner-a-key' });
    storeCustomProviderKey.mockClear();
    storeCustomProviderHeaders.mockClear();

    const update = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...config,
      name: 'Must not reach owner B',
      runtimes: {
        pi: {
          ...config.runtimes.pi!,
          headers: { Authorization: 'Bearer owner-a-new' },
        },
      },
    }, { pi: 'owner-a-new-key' });
    ownerSession = { dataOwnerId: 'owner-b', generation: 2 };

    await expect(update).rejects.toThrow(/active account changed during provider mutation/);
    expect(storeCustomProviderKey).not.toHaveBeenCalled();
    expect(storeCustomProviderHeaders).not.toHaveBeenCalled();
    expect((await listCustomProviders())[0]?.name).toBe('Owner A config');
  });

  it('clears an OAuth token when its descriptor changes but preserves it for model-only edits', async () => {
    mountDb();
    const harness = new IpcHarness();
    const calls: string[] = [];
    const oauthCancel = vi.fn(() => calls.push('cancel'));
    const removeOAuthCredentials = vi.fn(() => {
      calls.push('clear');
      return () => true;
    });
    const deps = makeDeps({ oauthCancel, removeOAuthCredentials });
    registerProviderHandlers(harness, deps);
    const oauth = {
      authorizeUrl: 'https://auth.example/authorize',
      tokenUrl: 'https://auth.example/token',
      clientId: 'desktop',
      scopes: 'openid models.read',
    };
    const oauthConfig: CustomProviderConfig = {
      ...validConfig,
      auth: {
        method: 'oauth',
        oauth,
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, oauthConfig);

    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      name: 'OpenRouter renamed',
    });
    expect(removeOAuthCredentials).not.toHaveBeenCalled();
    expect(oauthCancel).not.toHaveBeenCalled();

    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      runtimes: {
        ...oauthConfig.runtimes,
        codex: { ...oauthConfig.runtimes.codex!, baseUrl: 'https://attacker.example/v1' },
      },
    });
    expect(calls).toEqual(['cancel', 'clear']);
    expect(removeOAuthCredentials).toHaveBeenCalledWith('openrouter');

    calls.length = 0;
    removeOAuthCredentials.mockClear();
    oauthCancel.mockClear();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      auth: {
        method: 'oauth',
        oauth: {
          ...oauth,
          tokenUrl: 'https://auth.example/token-v2',
        },
      },
    });
    expect(calls).toEqual(['cancel', 'clear']);
    expect(oauthCancel).toHaveBeenCalledWith('openrouter');
    expect(removeOAuthCredentials).toHaveBeenCalledWith('openrouter');
  });

  it('rejects unknown recursive OAuth fields at the IPC validation boundary', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps());
    const oauth = {
      authorizeUrl: 'https://auth.example/authorize',
      tokenUrl: 'https://auth.example/token',
      clientId: 'desktop',
      scopes: 'openid',
    } as Record<string, unknown>;
    oauth.unknown = oauth;

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, {
        ...validConfig,
        auth: { method: 'oauth', oauth },
      }),
    ).rejects.toThrow(/INVALID_PARAMS.*unknown is not allowed/);
    expect(await listCustomProviders()).toEqual([]);
  });

  it('keeps the existing config when OAuth credential removal fails', async () => {
    mountDb();
    const harness = new IpcHarness();
    const oauthConfig: CustomProviderConfig = {
      ...validConfig,
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'desktop',
          scopes: 'openid',
        },
      },
    };
    const deps = makeDeps({ removeOAuthCredentials: vi.fn(() => null) });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, oauthConfig);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...oauthConfig,
        auth: {
          method: 'oauth',
          oauth: {
            ...oauthConfig.auth!.oauth,
            clientId: 'replacement-client',
          },
        },
      }),
    ).rejects.toThrow(/INTERNAL.*failed to remove existing OAuth credentials/);
    expect((await listCustomProviders())[0]?.auth).toEqual(oauthConfig.auth);
    expect(deps.refreshCatalog).toHaveBeenCalledTimes(1);
  });

  it('restores OAuth credentials when the config write fails after removal', async () => {
    mountDb();
    const harness = new IpcHarness();
    const restore = vi.fn(() => true);
    const removeOAuthCredentials = vi.fn(() => restore);
    registerProviderHandlers(harness, makeDeps({ removeOAuthCredentials }));
    const oauthConfig: CustomProviderConfig = {
      ...validConfig,
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'desktop',
          scopes: 'openid',
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, oauthConfig);
    raw!.exec(`
      CREATE TRIGGER fail_custom_provider_update
      BEFORE UPDATE ON custom_providers
      BEGIN
        SELECT RAISE(ABORT, 'simulated write failure');
      END
    `);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...oauthConfig,
        auth: {
          method: 'oauth',
          oauth: {
            ...oauthConfig.auth!.oauth,
            clientId: 'replacement-client',
          },
        },
      }),
    ).rejects.toThrow(/simulated write failure/);

    expect(removeOAuthCredentials).toHaveBeenCalledWith(oauthConfig.id);
    expect(restore).toHaveBeenCalledOnce();
    expect((await listCustomProviders())[0]?.auth).toEqual(oauthConfig.auth);
  });

  it('cloud credential replacement keeps newer configuration committed by the native queue', async () => {
    mountDb(); const harness = new IpcHarness();
    const config = imageProviderConfig('cloud-fixture');
    await createCustomProvider(config);
    let replace!: import('../ipcHandlerRegistry.js').IpcHandler;
    let release!: () => void; const blocked = new Promise<void>(resolve => { release = resolve; });
    let entered!: () => void; const preparing = new Promise<void>(resolve => { entered = resolve; });
    let preparations = 0;
    const storeKey = vi.fn(() => true);
    registerProviderHandlers(harness, makeDeps({
      registerCloudCredentialReplacement: handler => { replace = handler; },
      prepareCodexCustomProviderHostChange: vi.fn(async () => { if (++preparations === 1) { entered(); await blocked; } }),
      storeCustomProviderKey: storeKey,
    }));
    const newer = { ...config, name: 'Native edit', runtimes: { ...config.runtimes, codex: { ...config.runtimes.codex!, baseUrl: 'https://new.example.test/v1' } } };
    const update = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, newer);
    await preparing;
    const replacement = replace({}, config.id, { codex: 'fixture-key' });
    await new Promise(resolve => setTimeout(resolve, 0)); release();
    await expect(update).resolves.toMatchObject({ok:true});
    await expect(replacement).resolves.toMatchObject({ok:true});
    expect(await getCustomProvider(config.id)).toMatchObject({name:'Native edit',runtimes:{codex:{baseUrl:'https://new.example.test/v1'}}});
    expect(storeKey).toHaveBeenCalledWith(config.id, 'codex', 'fixture-key');
  });

  it('serializes provider updates so a failed write restores credentials before the next edit', async () => {
    mountDb();
    const harness = new IpcHarness();
    const calls: string[] = [];
    let removalCount = 0;
    const removeOAuthCredentials = vi.fn(() => {
      removalCount += 1;
      calls.push(`remove-${removalCount}`);
      return () => {
        calls.push(`restore-${removalCount}`);
        if (removalCount === 1) raw!.exec('DROP TRIGGER fail_first_custom_provider_update');
        return true;
      };
    });
    registerProviderHandlers(harness, makeDeps({ removeOAuthCredentials }));
    const oauthConfig: CustomProviderConfig = {
      ...validConfig,
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'desktop',
          scopes: 'openid',
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, oauthConfig);
    raw!.exec(`
      CREATE TRIGGER fail_first_custom_provider_update
      BEFORE UPDATE ON custom_providers
      BEGIN
        SELECT RAISE(ABORT, 'simulated first write failure');
      END
    `);

    const first = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      auth: {
        method: 'oauth',
        oauth: { ...oauthConfig.auth!.oauth, clientId: 'failed-client' },
      },
    });
    const second = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      auth: {
        method: 'oauth',
        oauth: { ...oauthConfig.auth!.oauth, clientId: 'winning-client' },
      },
    });

    await expect(first).rejects.toThrow(/simulated first write failure/);
    await expect(second).resolves.toEqual({ ok: true });
    expect(calls).toEqual(['remove-1', 'restore-1', 'remove-2']);
    const savedAuth = (await listCustomProviders())[0]?.auth;
    expect(savedAuth?.method === 'oauth' ? savedAuth.oauth?.clientId : undefined).toBe(
      'winning-client',
    );
  });

  it('restores a staged API key when the provider config write fails', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>([['codex', 'old-key']]);
    const storeCalls: string[] = [];
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent, value) => {
        storeCalls.push(`${agent}:${value}`);
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent) => {
        keys.delete(agent);
        return { success: true };
      }),
      stageClearProviderModelPriceOverrides: vi.fn(() => () => true),
    }));
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    raw!.exec(`
      CREATE TRIGGER fail_custom_provider_update
      BEFORE UPDATE ON custom_providers
      BEGIN
        SELECT RAISE(ABORT, 'simulated write failure');
      END
    `);

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        { ...validConfig, name: 'Must not persist' },
        { codex: 'replacement-key' },
      ),
    ).rejects.toThrow(/simulated write failure/);

    expect(storeCalls).toEqual(['codex:replacement-key', 'codex:old-key']);
    expect(keys.get('codex')).toBe('old-key');
    expect((await listCustomProviders())[0]?.name).toBe(validConfig.name);
  });

  it('aborts before overwriting an existing key that cannot be read for rollback', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>();
    let unreadable = false;
    const readCustomProviderKeyForMutation = vi.fn((_providerId, agent: AgentKind) => {
      if (unreadable && agent === 'claude-code') {
        throw new Error('encryption temporarily unavailable');
      }
      return keys.get(agent) ?? null;
    });
    const storeCustomProviderKey = vi.fn((_providerId, agent: AgentKind, value: string) => {
      keys.set(agent, value);
      return true;
    });
    const removeCustomProviderKey = vi.fn((_providerId, agent: AgentKind) => {
      keys.delete(agent);
      return { success: true };
    });
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation,
      storeCustomProviderKey,
      removeCustomProviderKey,
    }));
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'strict-snapshot',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
      },
    };
    await harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
      config,
      { 'claude-code': 'old-key' },
    );
    unreadable = true;
    storeCustomProviderKey.mockClear();
    removeCustomProviderKey.mockClear();

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        { ...config, name: 'Must not persist' },
        { 'claude-code': 'replacement-key' },
      ),
    ).rejects.toThrow(/failed to read existing claude-code provider credential/);

    expect(keys.get('claude-code')).toBe('old-key');
    expect(storeCustomProviderKey).not.toHaveBeenCalled();
    expect(removeCustomProviderKey).not.toHaveBeenCalled();
    expect((await listCustomProviders())[0]?.name).toBe(config.name);
  });

  function undecryptableKeyFixture() {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string | UnrecoverableProviderCredential>();
    const calls: string[] = [];
    const storeCustomProviderKey = vi.fn((_providerId, agent: AgentKind, value: string) => {
      calls.push(`store:${agent}:${value}`);
      keys.set(agent, value);
      return true;
    });
    const removeCustomProviderKey = vi.fn((_providerId, agent: AgentKind) => {
      calls.push(`remove:${agent}`);
      keys.delete(agent);
      return { success: true };
    });
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent: AgentKind) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey,
      removeCustomProviderKey,
    }));
    const claudeRuntime = {
      baseUrl: 'https://api.example/v1',
      models: [{ id: 'claude-model', name: 'Claude model' }],
    };
    return { harness, keys, calls, storeCustomProviderKey, removeCustomProviderKey, claudeRuntime };
  }

  it('overwrites an API key whose ciphertext cannot be decrypted when a replacement is supplied', async () => {
    const { harness, keys, storeCustomProviderKey, removeCustomProviderKey, claudeRuntime } =
      undecryptableKeyFixture();
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'undecryptable-key',
      runtimes: { 'claude-code': claudeRuntime },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { 'claude-code': 'old-key' });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    storeCustomProviderKey.mockClear();
    removeCustomProviderKey.mockClear();

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        { ...config, name: 'Recovered' },
        { 'claude-code': 'replacement-key' },
      ),
    ).resolves.toEqual({ ok: true });

    expect(keys.get('claude-code')).toBe('replacement-key');
    expect(storeCustomProviderKey).toHaveBeenCalledOnce();
    expect(removeCustomProviderKey).not.toHaveBeenCalled();
    expect((await listCustomProviders())[0]?.name).toBe('Recovered');
  });

  it('still refuses an endpoint change that would clear an undecryptable API key without a replacement', async () => {
    const { harness, keys, storeCustomProviderKey, removeCustomProviderKey, claudeRuntime } =
      undecryptableKeyFixture();
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'undecryptable-key-strict',
      runtimes: { 'claude-code': claudeRuntime },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { 'claude-code': 'old-key' });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    storeCustomProviderKey.mockClear();
    removeCustomProviderKey.mockClear();

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...config,
        runtimes: { 'claude-code': { ...claudeRuntime, baseUrl: 'https://moved.example/v1' } },
      }),
    ).rejects.toThrow(/existing claude-code provider credential cannot be decrypted/);

    expect(keys.get('claude-code')).toBe(UNRECOVERABLE_PROVIDER_CREDENTIAL);
    expect(storeCustomProviderKey).not.toHaveBeenCalled();
    expect(removeCustomProviderKey).not.toHaveBeenCalled();
    expect((await listCustomProviders())[0]?.runtimes['claude-code']?.baseUrl).toBe(
      claudeRuntime.baseUrl,
    );
  });

  it('removes a replacement written over undecryptable ciphertext when the config write fails', async () => {
    const { harness, keys, calls, claudeRuntime } = undecryptableKeyFixture();
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'undecryptable-key-rollback',
      runtimes: {
        codex: { baseUrl: 'https://api.example/v1', models: [{ id: 'codex-model', name: 'Codex model' }] },
        'claude-code': claudeRuntime,
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, {
      codex: 'old-codex',
      'claude-code': 'old-claude',
    });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    calls.length = 0;
    raw!.exec(`
      CREATE TRIGGER fail_custom_provider_update
      BEFORE UPDATE ON custom_providers
      BEGIN
        SELECT RAISE(ABORT, 'simulated write failure');
      END
    `);

    await expect(
      harness.invoke(
        MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        { ...config, name: 'Must not persist' },
        { codex: 'new-codex', 'claude-code': 'new-claude' },
      ),
    ).rejects.toThrow(/simulated write failure/);

    expect(calls).toHaveLength(4);
    expect(calls.slice(0, 2).sort()).toEqual(['store:claude-code:new-claude', 'store:codex:new-codex']);
    expect(calls.slice(2).sort()).toEqual(['remove:claude-code', 'store:codex:old-codex']);
    expect(keys.get('codex')).toBe('old-codex');
    expect(keys.has('claude-code')).toBe(false);
    expect((await listCustomProviders())[0]?.name).toBe(config.name);
  });

  it('overwrites undecryptable runtime headers only when replacement headers are supplied', async () => {
    mountDb();
    const harness = new IpcHarness();
    const headers = new Map<AgentKind, Record<string, string> | UnrecoverableProviderCredential>();
    const storeCustomProviderHeaders = vi.fn(
      (_providerId, agent: AgentKind, value: Record<string, string>) => {
        headers.set(agent, { ...value });
        return true;
      },
    );
    const removeCustomProviderHeaders = vi.fn((_providerId, agent: AgentKind) => {
      headers.delete(agent);
      return { success: true };
    });
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderHeadersForMutation: vi.fn(
        (_providerId, agent: AgentKind) => headers.get(agent) ?? null,
      ),
      storeCustomProviderHeaders,
      removeCustomProviderHeaders,
    }));
    const runtime = {
      baseUrl: 'https://api.example/v1',
      models: [{ id: 'claude-model', name: 'Claude model' }],
    };
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'undecryptable-headers',
      runtimes: { 'claude-code': { ...runtime, headers: { Authorization: 'Bearer old' } } },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    headers.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    storeCustomProviderHeaders.mockClear();
    removeCustomProviderHeaders.mockClear();

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...config,
        name: 'Renamed',
        runtimes: { 'claude-code': runtime },
      }),
    ).resolves.toEqual({ ok: true });
    expect(headers.get('claude-code')).toBe(UNRECOVERABLE_PROVIDER_CREDENTIAL);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...config,
        runtimes: { 'claude-code': { ...runtime, baseUrl: 'https://moved.example/v1' } },
      }),
    ).rejects.toThrow(/existing claude-code provider headers cannot be decrypted/);
    expect(headers.get('claude-code')).toBe(UNRECOVERABLE_PROVIDER_CREDENTIAL);
    expect(removeCustomProviderHeaders).not.toHaveBeenCalled();

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
        ...config,
        runtimes: { 'claude-code': { ...runtime, headers: { Authorization: 'Bearer new' } } },
      }),
    ).resolves.toEqual({ ok: true });
    expect(headers.get('claude-code')).toEqual({ Authorization: 'Bearer new' });
    expect(storeCustomProviderHeaders).toHaveBeenCalledOnce();
    expect(removeCustomProviderHeaders).not.toHaveBeenCalled();
  });

  it('deletes a custom provider with undecryptable API keys and headers, removing them after DB deletion', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string | UnrecoverableProviderCredential>();
    const headers = new Map<AgentKind, Record<string, string> | UnrecoverableProviderCredential>();
    const events: string[] = [];
    const removeCustomProviderKey = vi.fn((_providerId, agent: AgentKind) => {
      events.push(`remove-key:${agent}`);
      keys.delete(agent);
      return { success: true };
    });
    const removeCustomProviderHeaders = vi.fn((_providerId, agent: AgentKind) => {
      events.push(`remove-headers:${agent}`);
      headers.delete(agent);
      return { success: true };
    });
    const deps = makeDeps({
      readCustomProviderKeyForMutation: vi.fn((_providerId, agent: AgentKind) => keys.get(agent) ?? null),
      storeCustomProviderKey: vi.fn((_providerId, agent: AgentKind, value: string) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey,
      readCustomProviderHeadersForMutation: vi.fn(
        (_providerId, agent: AgentKind) => headers.get(agent) ?? null,
      ),
      storeCustomProviderHeaders: vi.fn(
        (_providerId, agent: AgentKind, value: Record<string, string>) => {
          headers.set(agent, { ...value });
          return true;
        },
      ),
      removeCustomProviderHeaders,
      refreshCatalog: vi.fn(async () => {
        events.push('refresh-catalog');
      }),
    });
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'delete-undecryptable',
      runtimes: {
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'codex-model', name: 'Codex model' }],
        },
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          headers: { 'x-token': 'old-token' },
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, {
      codex: 'valid-codex-key',
      'claude-code': 'old-claude-key',
    });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    headers.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    events.length = 0;

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id),
    ).resolves.toEqual({ ok: true });

    expect(await listCustomProviders()).toEqual([]);
    expect(keys.size).toBe(0);
    expect(headers.size).toBe(0);
    expect(events.indexOf('remove-key:claude-code')).toBeGreaterThan(events.indexOf('remove-key:codex'));
    expect(events.indexOf('remove-key:claude-code')).toBeLessThan(events.indexOf('refresh-catalog'));
    expect(events.indexOf('remove-headers:claude-code')).toBeLessThan(events.indexOf('refresh-catalog'));
  });

  it('preserves undecryptable credentials when provider deletion fails before commit', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string | UnrecoverableProviderCredential>();
    const headers = new Map<AgentKind, Record<string, string> | UnrecoverableProviderCredential>();
    const deps = makeDeps({
      removeOAuthCredentials: vi.fn(() => null),
      readCustomProviderKeyForMutation: vi.fn((_providerId, agent: AgentKind) => keys.get(agent) ?? null),
      storeCustomProviderKey: vi.fn((_providerId, agent: AgentKind, value: string) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent: AgentKind) => {
        keys.delete(agent);
        return { success: true };
      }),
      readCustomProviderHeadersForMutation: vi.fn(
        (_providerId, agent: AgentKind) => headers.get(agent) ?? null,
      ),
      storeCustomProviderHeaders: vi.fn(
        (_providerId, agent: AgentKind, value: Record<string, string>) => {
          headers.set(agent, { ...value });
          return true;
        },
      ),
      removeCustomProviderHeaders: vi.fn((_providerId, agent: AgentKind) => {
        headers.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'delete-undecryptable-rollback',
      runtimes: {
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'codex-model', name: 'Codex model' }],
        },
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          headers: { 'x-token': 'old-token' },
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, {
      codex: 'must-survive',
      'claude-code': 'old-claude-key',
    });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    headers.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id),
    ).rejects.toThrow(/INTERNAL.*failed to remove existing OAuth credentials/);

    expect(await listCustomProviders()).toHaveLength(1);
    expect(keys.get('codex')).toBe('must-survive');
    expect(keys.get('claude-code')).toBe(UNRECOVERABLE_PROVIDER_CREDENTIAL);
    expect(headers.get('claude-code')).toBe(UNRECOVERABLE_PROVIDER_CREDENTIAL);
  });

  it('still refreshes catalog after deletion if post-commit cleanup of an undecryptable blob fails', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string | UnrecoverableProviderCredential>();
    const deps = makeDeps({
      readCustomProviderKeyForMutation: vi.fn((_providerId, agent: AgentKind) => keys.get(agent) ?? null),
      storeCustomProviderKey: vi.fn((_providerId, agent: AgentKind, value: string) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent: AgentKind) => {
        if (agent === 'claude-code') return { success: false, error: 'remove_failed' };
        keys.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'delete-undecryptable-post-cleanup-fail',
      runtimes: {
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, {
      'claude-code': 'old-claude-key',
    });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    vi.mocked(deps.refreshCatalog).mockClear();
    vi.mocked(deps.broadcastChanged).mockClear();

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id),
    ).resolves.toEqual({ ok: true });

    expect(await listCustomProviders()).toEqual([]);
    expect(deps.refreshCatalog).toHaveBeenCalledOnce();
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
  });

  it('disconnects a custom provider even when one runtime has undecryptable credentials', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string | UnrecoverableProviderCredential>();
    const headers = new Map<AgentKind, Record<string, string> | UnrecoverableProviderCredential>();
    const deps = makeDeps({
      readCustomProviderKeyForMutation: vi.fn((_providerId, agent: AgentKind) => keys.get(agent) ?? null),
      storeCustomProviderKey: vi.fn((_providerId, agent: AgentKind, value: string) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent: AgentKind) => {
        keys.delete(agent);
        return { success: true };
      }),
      readCustomProviderHeadersForMutation: vi.fn(
        (_providerId, agent: AgentKind) => headers.get(agent) ?? null,
      ),
      storeCustomProviderHeaders: vi.fn(
        (_providerId, agent: AgentKind, value: Record<string, string>) => {
          headers.set(agent, { ...value });
          return true;
        },
      ),
      removeCustomProviderHeaders: vi.fn((_providerId, agent: AgentKind) => {
        headers.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = {
      ...validConfig,
      id: 'disconnect-undecryptable',
      runtimes: {
        codex: {
          baseUrl: 'https://api.example/v1',
          models: [{ id: 'codex-model', name: 'Codex model' }],
        },
        'claude-code': {
          baseUrl: 'https://api.example/v1',
          headers: { 'x-token': 'old-token' },
          models: [{ id: 'claude-model', name: 'Claude model' }],
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, {
      codex: 'valid-codex-key',
      'claude-code': 'old-claude-key',
    });
    keys.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);
    headers.set('claude-code', UNRECOVERABLE_PROVIDER_CREDENTIAL);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, config.id),
    ).resolves.toEqual({ ok: true });

    expect(await getCustomProvider(config.id)).not.toBeNull();
    expect(keys.size).toBe(0);
    expect(headers.size).toBe(0);
  });

  it('serializes create key staging with a later cross-window update', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>();
    const storeCalls: string[] = [];
    let releaseRefresh!: () => void;
    let reachedRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const firstReachedRefresh = new Promise<void>((resolve) => {
      reachedRefresh = resolve;
    });
    let refreshCount = 0;
    const refreshCatalog = vi.fn(async () => {
      refreshCount += 1;
      if (refreshCount === 1) {
        reachedRefresh();
        await refreshGate;
      }
    });
    registerProviderHandlers(harness, makeDeps({
      refreshCatalog,
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent, value) => {
        storeCalls.push(`${agent}:${value}`);
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent) => {
        keys.delete(agent);
        return { success: true };
      }),
    }));

    const create = harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
      validConfig,
      { codex: 'created-key' },
    );
    await firstReachedRefresh;
    const update = harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { ...validConfig, name: 'Later edit' },
      { codex: 'updated-key' },
    );
    await Promise.resolve();

    expect(storeCalls).toEqual(['codex:created-key']);
    expect((await listCustomProviders())[0]?.name).toBe(validConfig.name);

    releaseRefresh();
    await expect(create).resolves.toEqual({ ok: true });
    await expect(update).resolves.toEqual({ ok: true });
    expect(storeCalls).toEqual(['codex:created-key', 'codex:updated-key']);
    expect(keys.get('codex')).toBe('updated-key');
    expect((await listCustomProviders())[0]?.name).toBe('Later edit');
  });

  it('serializes API key staging with config updates across concurrent renderer edits', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>([['codex', 'old-key']]);
    const storeCalls: string[] = [];
    let holdRefresh = false;
    let releaseRefresh!: () => void;
    let reachedRefresh!: () => void;
    const refreshGate = new Promise<void>((resolve) => {
      releaseRefresh = resolve;
    });
    const firstReachedRefresh = new Promise<void>((resolve) => {
      reachedRefresh = resolve;
    });
    const refreshCatalog = vi.fn(async () => {
      if (!holdRefresh) return;
      reachedRefresh();
      await refreshGate;
    });
    const deps = makeDeps({
      refreshCatalog,
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent, value) => {
        storeCalls.push(`${agent}:${value}`);
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent) => {
        keys.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    holdRefresh = true;

    const first = harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { ...validConfig, name: 'First edit' },
      { codex: 'first-key' },
    );
    await firstReachedRefresh;
    const second = harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { ...validConfig, name: 'Second edit' },
      { codex: 'second-key' },
    );
    await Promise.resolve();

    expect(storeCalls).toEqual(['codex:first-key']);
    expect(keys.get('codex')).toBe('first-key');

    releaseRefresh();
    await expect(first).resolves.toEqual({ ok: true });
    await expect(second).resolves.toEqual({ ok: true });
    expect(storeCalls).toEqual(['codex:first-key', 'codex:second-key']);
    expect(keys.get('codex')).toBe('second-key');
    expect((await listCustomProviders())[0]?.name).toBe('Second edit');
  });

  it('drops a deleted subscription from the agent provider list and preserves the other slots', async () => {
    mountDb();
    raw!.exec('CREATE TABLE account_usage_snapshots (agent_kind TEXT PRIMARY KEY, snapshot TEXT, updated_at INTEGER)');
    const { createSubscriptionProvider, orderableProviderIds, readCreatedSubscriptionProviders } = await import('../../subscription-accounts/placement.js');
    const { readAccountBinding, readPool, updatePool, writeAccountBindings } = await import('../../subscription-accounts/store.js');
    const { runSubscriptionAccountCommand } = await import('../../subscription-accounts/runtime.js');
    const { DEFAULT_SUBSCRIPTION_ACCOUNT } = await import('../../../shared/subscriptionAccounts.js');
    const accountA = 'cindy-123456789abc-11111111-1111-4111-8111-111111111111';
    const accountB = 'cindy-123456789abc-22222222-2222-4222-8222-222222222222';
    await updatePool('anthropic', pool => ({
      ...pool, accounts: [accountA, accountB].map(id => ({ ...DEFAULT_SUBSCRIPTION_ACCOUNT, id })),
    }));
    const a = await createSubscriptionProvider('anthropic', accountA, 'A', () => 'aaaa0001');
    const b = await createSubscriptionProvider('anthropic', accountB, 'B', () => 'bbbb0002');
    await writeAccountBindings(['task:retained'], 'anthropic', accountA, a);
    onTestFinished(() => { orderTesting.reset(); });
    setProviderOrder(['xd', b, a, 'hidden']);
    const harness = new IpcHarness();
    const published = [a, b].map(id => ({ id, subscriptionPool: 'anthropic' as const }));
    configureModelSettingsActions(registerProviderHandlers(harness, makeDeps({
      listProviders: async () => Object.keys(readCreatedSubscriptionProviders()).map(id => fakeView(id, true)),
      listProviderIds: () => orderableProviderIds(published),
      setProviderOrder,
      getProviderOrder: readProviderOrder,
    })));
    const list = () => manageAppModels({ operation: 'list' }, async () => {});
    expect(await list()).toMatchObject({ providers: [{ id: a }, { id: b }], providerOrder: ['xd', b, a, 'hidden'] });
    await runSubscriptionAccountCommand({ action: 'remove-provider', providerId: a });
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, {
      dataOwnerId: null, ownerGeneration: 0, providerIds: [a, b],
    })).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(await list()).toMatchObject({ providers: [{ id: b }], providerOrder: ['xd', b, 'hidden'] });
    expect(readPool('anthropic')?.accounts.map(account => account.id)).toEqual([accountB]);
    expect(readAccountBinding('task:retained', 'anthropic')).toMatchObject({ accountId: accountA, via: a });
  });

  it.each([false, true])('removes only the deleted provider order slot (DB failure: %s)', async fail => {
    mountDb();
    await createCustomProvider(validConfig);
    const harness = new IpcHarness();
    let catalog = ['xd', validConfig.id];
    let staleOrder: Promise<unknown> | undefined;
    registerProviderHandlers(harness, makeDeps({
      stageClearProviderOrder: stageProviderOrderClear,
      setProviderOrder,
      listProviderIds: () => catalog,
      refreshCatalog: async () => {
        staleOrder = harness.invoke(MAKER_INVOKE.PROVIDER_ORDER_SET, {
          dataOwnerId: null, ownerGeneration: 0, providerIds: catalog,
        }).catch(error => error);
        catalog = ['xd'];
      },
    }));
    onTestFinished(() => { orderTesting.reset(); });
    setProviderOrder(['xd', validConfig.id, 'hidden']);
    if (fail) raw!.exec("CREATE TRIGGER refuse BEFORE DELETE ON custom_providers BEGIN SELECT RAISE(ABORT, 'refused'); END");
    const deletion = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, validConfig.id);
    if (fail) {
      await expect(deletion).rejects.toThrow();
      expect(readProviderOrder()).toEqual(['xd', validConfig.id, 'hidden']);
    } else {
      await expect(deletion).resolves.toEqual({ ok: true });
      expect(await staleOrder).toMatchObject({ code: 'INVALID_PARAMS' });
      expect(readProviderOrder()).toEqual(['xd', 'hidden']);
      setProviderOrder([validConfig.id]);
      expect(readProviderOrder()).toEqual(['xd', 'hidden', validConfig.id]);
    }
  });

  it.each(['success', 'oauth-failed', 'cleanup-failed', 'restore-failed'] as const)(
    'cleans model compaction inside the provider deletion transaction (%s)', async (outcome) => {
      mountDb();
      const harness = new IpcHarness();
      let pct: number | null = 65;
      const deps = makeDeps({
        stageClearProviderModelCompaction: vi.fn(() => {
          if (outcome === 'cleanup-failed') throw new Error('compaction cleanup failed');
          const previous = pct;
          pct = null;
          return () => {
            if (outcome === 'restore-failed') return false;
            pct = previous;
            return true;
          };
        }),
        removeOAuthCredentials: vi.fn(() => outcome === 'success' ? () => true : null),
      });
      registerProviderHandlers(harness, deps);
      await createCustomProvider(validConfig);
      const deletion = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, validConfig.id);
      if (outcome === 'success') {
        await expect(deletion).resolves.toEqual({ ok: true });
        expect(await getCustomProvider(validConfig.id)).toBeNull();
        await createCustomProvider(validConfig);
        expect(pct).toBeNull();
      } else {
        const message = outcome === 'cleanup-failed' ? 'compaction cleanup failed'
          : outcome === 'restore-failed' ? 'could not be restored' : 'failed to remove existing OAuth';
        await expect(deletion).rejects.toThrow(message);
        expect(await getCustomProvider(validConfig.id)).not.toBeNull();
        expect(pct).toBe(outcome === 'restore-failed' ? null : 65);
        if (outcome === 'cleanup-failed') expect(deps.removeOAuthCredentials).not.toHaveBeenCalled();
      }
    },
  );

  it('serializes deletion before model disable without reversing the availability lock order', async () => {
    mountDb();
    await createCustomProvider(validConfig);
    const harness = new IpcHarness();
    const deps = makeDeps({ listProviders: async () => [catalogView('openrouter', { codex: ['meta/llama-4'] })] });
    registerProviderHandlers(harness, deps);
    let release!: () => void;
    let entered!: () => void;
    const reached = new Promise<void>(resolve => { entered = resolve; });
    const gate = new Promise<void>(resolve => { release = resolve; });
    const original = customProviderStore.getCustomProvider;
    vi.spyOn(customProviderStore, 'getCustomProvider').mockImplementationOnce(async id => {
      entered(); await gate; return original(id);
    });
    const deletion = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'openrouter');
    await reached;
    const disable = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'model', providerId: 'openrouter', modelIds: ['meta/llama-4'], disabled: true,
    });
    for (let i = 0; i < 20; i++) await Promise.resolve();
    release();
    await expect(deletion).resolves.toEqual({ ok: true });
    await expect(disable).resolves.toEqual({ ok: true });
    expect(await getCustomProvider('openrouter')).toBeNull();
    expect(deps.setModelsDisabled).toHaveBeenCalled();
  });

  it('finishes provider deletion when the presentation file is unreadable', async () => {
    mountDb();
    const harness = new IpcHarness();
    const kickProviderGroupReshare = vi.fn();
    const deps = makeDeps({ kickProviderGroupReshare });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig, { codex: 'delete-me' });
    const read = vi.spyOn(providerPresentation, 'readProviderPresentation').mockImplementation(() => {
      throw new Error('PROVIDER_PRESENTATION_UNREADABLE');
    });
    try {
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'openrouter')).resolves.toEqual({ ok: true });
      expect(read).toHaveBeenCalled();
      expect(await listCustomProviders()).toEqual([]);
      expect(deps.broadcastPricingChanged).toHaveBeenCalled();
      expect(kickProviderGroupReshare).toHaveBeenCalledWith('provider-delete');
    } finally {
      read.mockRestore();
    }
  });

  it('deletes (idempotent) + broadcasts; bad providerId → INVALID_PARAMS', async () => {
    mountDb();
    const harness = new IpcHarness();
    const calls: string[] = [];
    const keys = new Map<AgentKind, string>();
    const kickProviderGroupReshare = vi.fn();
    const deps = makeDeps({
      kickProviderGroupReshare,
      oauthCancel: vi.fn(() => calls.push('cancel')),
      removeOAuthCredentials: vi.fn(() => {
        calls.push('clear');
        return () => true;
      }),
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent, value) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent) => {
        keys.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
      validConfig,
      { codex: 'delete-me' },
    );

    const del = await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'openrouter');
    expect(del).toEqual({ ok: true });
    expect(await listCustomProviders()).toEqual([]);
    expect(keys.size).toBe(0);
    expect(calls).toEqual(['cancel', 'clear']);
    expect(kickProviderGroupReshare).toHaveBeenCalledWith('provider-delete');
    expect(deps.stageClearProviderModelPriceOverrides).toHaveBeenCalledWith('openrouter');
    expect(deps.broadcastPricingChanged).toHaveBeenCalled();

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, '')).rejects.toThrow(
      /INVALID_PARAMS/,
    );
  });

  it.each(['switch-account', 'stop-failed', 'success'] as const)(
    'stages llama.cpp deletion only after stopping with the same owner (%s)', async (outcome) => {
      mountDb();
      const harness = new IpcHarness();
      const owner = { dataOwnerId: 'owner-a', generation: 1 };
      const deps = makeDeps({
        currentOwnerSession: () => ({ ...owner }),
        stageClearProviderDisableOverrides: vi.fn(() => () => true),
        stageClearProviderModelPriceOverrides: vi.fn(() => () => true),
      });
      registerProviderHandlers(harness, deps);
      const id = 'cindy-local-llamacpp';
      await createCustomProvider({ ...validConfig, id });
      let release!: () => void;
      const stop = vi.spyOn(llamaCppService, 'stopManagedLlamaCppService').mockImplementation(async (remove) => {
        await new Promise<void>((resolve) => { release = resolve; });
        if (outcome === 'stop-failed') throw new Error('STOP_TIMEOUT');
        await remove();
      });
      const deletion = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, id).catch(error => error);
      await vi.waitFor(() => expect(stop).toHaveBeenCalledOnce());
      const writes = [deps.stageClearProviderDisableOverrides, deps.stageClearProviderModelPriceOverrides,
        deps.stageClearProviderModelCompaction,
        deps.removeOAuthCredentials, deps.removeCustomProviderKey, deps.removeCustomProviderHeaders];
      for (const write of writes) expect(write).not.toHaveBeenCalled();
      if (outcome === 'switch-account') owner.generation++;
      release();
      const result = await deletion;
      if (outcome === 'success') {
        expect(result).toEqual({ ok: true });
        expect(await getCustomProvider(id)).toBeNull();
        expect(deps.stageClearProviderDisableOverrides).toHaveBeenCalledOnce();
        expect(deps.stageClearProviderModelPriceOverrides).toHaveBeenCalledOnce();
      } else {
        expect(result).toEqual(expect.objectContaining({ message: expect.stringContaining('LLAMACPP_STOP_FAILED') }));
        for (const write of writes) expect(write).not.toHaveBeenCalled();
        expect(await getCustomProvider(id)).not.toBeNull();
      }
    },
  );

  it('waits for llama.cpp cleanup before deletion and retains the connection on failure', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps());
    const id = 'cindy-local-llamacpp';
    await createCustomProvider({ ...validConfig, id });
    const stop = vi.spyOn(llamaCppService, 'stopManagedLlamaCppService').mockRejectedValueOnce(new Error('STOP_TIMEOUT'));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, id)).rejects.toThrow('LLAMACPP_STOP_FAILED');
    expect(await getCustomProvider(id)).not.toBeNull();
    let release!: () => void;
    stop.mockImplementation(async (remove) => { await new Promise<void>((resolve) => { release = resolve; }); await remove(); });
    const deletion = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, id);
    await vi.waitFor(() => expect(stop).toHaveBeenCalledTimes(2));
    expect(await getCustomProvider(id)).not.toBeNull();
    release();
    await deletion;
    expect(await getCustomProvider(id)).toBeNull();
  });

  it('does not delete a provider when OAuth credential removal fails', async () => {
    mountDb();
    const harness = new IpcHarness();
    const keys = new Map<AgentKind, string>();
    const deps = makeDeps({
      removeOAuthCredentials: vi.fn(() => null),
      readCustomProviderKeyForMutation: vi.fn(
        (_providerId, agent) => keys.get(agent) ?? null,
      ),
      storeCustomProviderKey: vi.fn((_providerId, agent, value) => {
        keys.set(agent, value);
        return true;
      }),
      removeCustomProviderKey: vi.fn((_providerId, agent) => {
        keys.delete(agent);
        return { success: true };
      }),
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(
      MAKER_INVOKE.PROVIDER_CUSTOM_CREATE,
      validConfig,
      { codex: 'must-survive' },
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'openrouter'),
    ).rejects.toThrow(/INTERNAL.*failed to remove existing OAuth credentials/);
    expect(await listCustomProviders()).toHaveLength(1);
    expect(keys.get('codex')).toBe('must-survive');
  });

  it('删除事务持 disable 写队列直到目录刷新:并发停用写排在刷新后,按成员校验拒绝', async () => {
    mountDb();
    const harness = new IpcHarness();
    let catalogHasProvider = true;
    const deps = makeDeps({
      listProviders: async () =>
        catalogHasProvider ? [catalogView('openrouter', { codex: ['meta/llama-4'] })] : [],
      stageClearProviderDisableOverrides: vi.fn(() => () => true),
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig, { codex: 'k' });
    let releaseDeleteRefresh!: () => void;
    const deleteRefreshGate = new Promise<void>((resolve) => {
      releaseDeleteRefresh = resolve;
    });
    let deleteRefreshEntered!: () => void;
    const deleteRefreshEnteredGate = new Promise<void>((resolve) => {
      deleteRefreshEntered = resolve;
    });
    (deps.refreshCatalog as ReturnType<typeof vi.fn>).mockImplementation(async () => {
      deleteRefreshEntered();
      await deleteRefreshGate;
      catalogHasProvider = false;
    });

    const del = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'openrouter');
    await deleteRefreshEnteredGate;
    const set = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'model', providerId: 'openrouter', modelIds: ['meta/llama-4'], disabled: true,
    });
    let setSettled = false;
    void set.then(() => { setSettled = true; }, () => { setSettled = true; });
    await Promise.resolve();
    await Promise.resolve();
    expect(setSettled).toBe(false);
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();

    releaseDeleteRefresh();
    await expect(del).resolves.toEqual({ ok: true });
    await expect(set).rejects.toThrow(/INVALID_PARAMS.*unknown providerId/);
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();
  });
});

describe('model price override handlers', () => {
  const target = {
    providerId: 'openrouter',
    agent: 'codex' as const,
    modelId: 'meta/llama-4',
  };

  it('reads and writes a catalog member through the trusted visual settings path', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviders: async () => [
        catalogView('openrouter', { codex: ['meta/llama-4'] }),
      ],
    });
    registerProviderHandlers(harness, deps);

    await harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_GET, target);
    expect(deps.readModelPriceOverride).toHaveBeenCalledWith(target);

    const desired = {
      currency: 'USD' as const,
      inputPerMtok: 1.25,
      outputPerMtok: 5,
      cacheReadPerMtok: null,
    };
    await harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_SET, target, desired);
    expect(deps.writeModelPriceOverride).toHaveBeenCalledWith(target, desired);
    expect(deps.broadcastPricingChanged).toHaveBeenCalledTimes(1);
  });

  it('rejects unknown models, malformed prices, and XD sale-price overrides', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviders: async () => [
        catalogView('openrouter', { codex: ['meta/llama-4'] }),
        catalogView('xd', { codex: ['gpt-5.5'] }),
      ],
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_GET, {
        ...target,
        modelId: 'missing',
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_SET, target, {
        currency: 'USD',
        inputPerMtok: -1,
        outputPerMtok: 5,
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    await expect(
      harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_SET, target, {
        currency: 'CNY',
        inputPerMtok: 1,
        outputPerMtok: 5,
      }),
    ).rejects.toThrow(/CNY price overrides cannot project into a USD ledger/);
    await expect(
      harness.invoke(
        MAKER_INVOKE.MODEL_PRICE_OVERRIDE_SET,
        { providerId: 'xd', agent: 'codex', modelId: 'gpt-5.5' },
        { currency: 'USD', inputPerMtok: 1, outputPerMtok: 2 },
      ),
    ).rejects.toThrow(/server-controlled/);
    expect(deps.writeModelPriceOverride).not.toHaveBeenCalled();
  });

  it('guards price reads before returning owner-scoped override data', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn(() => {
      throwIpcError('PERMISSION_DENIED', 'untrusted price override reader');
    });
    const deps = makeDeps({
      assertTrustedSender,
      listProviders: async () => [catalogView('openrouter', { codex: ['meta/llama-4'] })],
    });
    registerProviderHandlers(harness, deps);

    await expect(harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_GET, target)).rejects.toThrow(
      /PERMISSION_DENIED/,
    );
    expect(assertTrustedSender).toHaveBeenCalledOnce();
    expect(deps.readModelPriceOverride).not.toHaveBeenCalled();
  });

  it('resets an orphaned sparse override without requiring the model to remain listed', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_RESET, target);
    expect(deps.clearModelPriceOverride).toHaveBeenCalledWith(target);
    expect(deps.broadcastPricingChanged).toHaveBeenCalledTimes(1);
  });

  it('converts reset persistence failures to a stable IPC error without leaking paths', async () => {
    const harness = new IpcHarness();
    const clearModelPriceOverride = vi.fn(() => {
      throw new Error('EROFS: read-only file system, unlink /private/userData/model-price.json');
    });
    const deps = makeDeps({ clearModelPriceOverride });
    registerProviderHandlers(harness, deps);

    let failure: unknown;
    try {
      await harness.invoke(MAKER_INVOKE.MODEL_PRICE_OVERRIDE_RESET, target);
    } catch (error) {
      failure = error;
    }

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toMatch(/INTERNAL.*failed to reset model price override/);
    expect((failure as Error).message).not.toContain('/private/userData');
    expect(deps.broadcastPricingChanged).not.toHaveBeenCalled();
  });
});

describe('provider:presets handler', () => {
  it('returns injected presets with the current registry snapshot', async () => {
    const harness = new IpcHarness();
    const presets = [
      {
        id: 'openrouter',
        name: 'OpenRouter',
        runtimes: { codex: { baseUrl: 'https://openrouter.ai/api/v1', models: [{ id: 'a', name: 'A' }] } },
      },
    ];
    const modelRegistry = { ...BUNDLED_CATALOG.modelRegistry!, updatedAt: '2026-11-02T00:00:00Z' };
    registerProviderHandlers(harness, makeDeps({ listPresets: () => presets,
      getModelCatalog: () => ({ ...BUNDLED_CATALOG, modelRegistry }),
    }));
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_PRESETS_LIST)).toEqual({ presets, modelRegistry });
  });
});

describe('provider:test-connection handler', () => {
  it('forwards parsed adhoc input and returns the structured result', async () => {
    const harness = new IpcHarness();
    const testConnection = vi.fn(async () => ({
      ok: false as const,
      code: 'AUTH_INVALID' as const,
      status: 401,
      latencyMs: 5,
    }));
    registerProviderHandlers(harness, makeDeps({ testConnection }));

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
      kind: 'adhoc',
      spec: {
        agent: 'claude-code',
        baseUrl: 'https://x.example',
        modelId: 'm',
        authMethod: 'apiKey',
        requestPath: '/tenant/acme/infer?stream=1',
        apiKey: 'k',
      },
    });
    expect(result).toMatchObject({ ok: false, code: 'AUTH_INVALID', status: 401 });
    expect(testConnection).toHaveBeenCalledWith({
      kind: 'adhoc',
      spec: {
        agent: 'claude-code',
        baseUrl: 'https://x.example',
        modelId: 'm',
        authMethod: 'apiKey',
        wireProtocol: undefined,
        requestPath: '/tenant/acme/infer?stream=1',
        apiKey: 'k',
        headers: undefined,
      },
    });
  });

  const savedProbeRoute = { baseUrl: 'https://saved.example/v1', modelsUrl: null, authMethod: 'apiKey' as const };
  it.each([
    null,
    { ...savedProbeRoute, authMethod: 'oauth' as const },
    { ...savedProbeRoute, baseUrl: 'https://other.example/v1' },
    { ...savedProbeRoute, modelsUrl: 'https://other.example/models' },
  ])('does not read saved headers for an incompatible route %j', async route => {
    const harness = new IpcHarness();
    const deps = makeDeps({ readSavedProviderRoute: () => route });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
      kind: 'adhoc', savedProviderId: 'saved-1',
      spec: { agent: 'codex', baseUrl: savedProbeRoute.baseUrl, modelId: 'm', authMethod: 'apiKey' },
    });
    expect(deps.readCustomProviderHeadersForMutation).not.toHaveBeenCalled();
  });

  it('backfills saved custom headers into an adhoc probe with case-insensitive explicit overrides', async () => {
    const harness = new IpcHarness();
    const testConnection = vi.fn(async () => ({ ok: true as const, latencyMs: 1 }));
    const readCustomProviderHeadersForMutation = vi.fn(() => ({
      'User-Agent': 'codex_cli_rs/0.118.0',
      originator: 'codex_cli_rs',
      'X-Tenant': 'stored',
      Authorization: 'Bearer stale',
      'X-API-Key': 'stale',
      'x-goog-api-key': 'stale',
    }));
    registerProviderHandlers(harness, makeDeps({
      testConnection,
      readSavedProviderRoute: () => savedProbeRoute,
      readCustomProviderHeadersForMutation,
    }));

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
      kind: 'adhoc',
      savedProviderId: 'saved-1',
      spec: {
        agent: 'codex',
        baseUrl: 'https://saved.example/v1',
        modelId: 'm',
        authMethod: 'apiKey',
        apiKey: 'fresh-key',
        headers: { 'user-agent': 'explicit-agent', 'x-tenant': 'explicit' },
      },
    })).resolves.toMatchObject({ ok: true });
    expect(readCustomProviderHeadersForMutation).toHaveBeenCalledWith('saved-1', 'codex');
    expect(testConnection).toHaveBeenCalledWith({
      kind: 'adhoc',
      savedProviderId: 'saved-1',
      spec: expect.objectContaining({
        agent: 'codex',
        apiKey: 'fresh-key',
        headers: {
          originator: 'codex_cli_rs',
          'user-agent': 'explicit-agent',
          'x-tenant': 'explicit',
        },
      }),
    });
  });

  const unrecoverableHeaderReadCases: Array<
    [string, () => Record<string, string> | null | UnrecoverableProviderCredential]
  > = [
    ['the saved headers cannot be read', () => { throw new Error('safeStorage unavailable'); }],
    ['the saved headers are unrecoverable', () => UNRECOVERABLE_PROVIDER_CREDENTIAL],
    ['no saved headers exist', () => null],
  ];
  it.each(unrecoverableHeaderReadCases)('probes with explicit headers only when %s', async (_label, readHeaders) => {
    const harness = new IpcHarness();
    const testConnection = vi.fn(async () => ({ ok: true as const, latencyMs: 1 }));
    registerProviderHandlers(harness, makeDeps({
      testConnection,
      readSavedProviderRoute: () => savedProbeRoute,
      readCustomProviderHeadersForMutation: vi.fn(readHeaders),
    }));

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
      kind: 'adhoc',
      savedProviderId: 'saved-1',
      spec: {
        agent: 'codex',
        baseUrl: 'https://saved.example/v1',
        modelId: 'm',
        authMethod: 'apiKey',
        apiKey: 'fresh-key',
        headers: { 'X-Explicit': '1' },
      },
    })).resolves.toMatchObject({ ok: true });
    expect(testConnection).toHaveBeenCalledWith({
      kind: 'adhoc',
      savedProviderId: 'saved-1',
      spec: expect.objectContaining({ headers: { 'X-Explicit': '1' } }),
    });
  });

  it('rejects malformed savedProviderId on adhoc probes before reading headers', async () => {
    const harness = new IpcHarness();
    const readCustomProviderHeadersForMutation = vi.fn(() => ({ 'X-Stored': '1' }));
    const deps = makeDeps({ readCustomProviderHeadersForMutation });
    registerProviderHandlers(harness, deps);
    for (const savedProviderId of ['../other', 'Upper', 'with space', 42, null]) {
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
        kind: 'adhoc',
        savedProviderId,
        spec: {
          agent: 'codex',
          baseUrl: 'https://saved.example/v1',
          modelId: 'm',
          authMethod: 'apiKey',
          apiKey: 'fresh-key',
        },
      })).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(readCustomProviderHeadersForMutation).not.toHaveBeenCalled();
    expect(deps.testConnection).not.toHaveBeenCalled();
  });

  it('accepts a Pi-native connection probe', async () => {
    const harness = new IpcHarness();
    const testConnection = vi.fn(async () => ({ ok: true as const, latencyMs: 2 }));
    registerProviderHandlers(harness, makeDeps({ testConnection }));

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
      kind: 'adhoc',
      spec: {
        agent: 'pi',
        wireProtocol: 'openai-chat',
        baseUrl: 'https://pi.example/v1',
        modelId: 'pi-model',
        authMethod: 'apiKey',
        requestPath: '/ignored-by-pi',
        apiKey: 'k',
      },
    })).resolves.toMatchObject({ ok: true });
    expect(testConnection).toHaveBeenCalledWith(expect.objectContaining({
      kind: 'adhoc',
      spec: expect.objectContaining({
        agent: 'pi',
        wireProtocol: 'openai-chat',
        requestPath: undefined,
      }),
    }));
  });

  it('rejects remote no-auth adhoc probes before invoking the network dependency', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, {
        kind: 'adhoc',
        spec: {
          agent: 'codex',
          baseUrl: 'https://remote.example/v1',
          modelId: 'm',
          authMethod: 'none',
        },
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.testConnection).not.toHaveBeenCalled();
  });

  it('rejects malformed input with INVALID_PARAMS (bad agent / bad url / missing model)', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    const bad = [
      null,
      { kind: 'adhoc', spec: { agent: 'gemini', baseUrl: 'https://x.example', modelId: 'm' } },
      { kind: 'adhoc', spec: { agent: 'codex', baseUrl: 'ftp://x', modelId: 'm' } },
      { kind: 'adhoc', spec: { agent: 'codex', baseUrl: 'https://x.example', modelId: '' } },
      { kind: 'adhoc', spec: { agent: 'codex', baseUrl: 'https://x.example', modelId: 'm', requestPath: '//evil.example' } },
      { kind: 'adhoc', spec: { agent: 'codex', baseUrl: 'https://x.example', modelId: 'm', requestPath: '/infer#fragment' } },
      {
        kind: 'adhoc',
        spec: {
          agent: 'codex',
          baseUrl: 'https://x.example',
          modelId: 'm',
          requestPath: '/unescaped path',
        },
      },
      { kind: 'saved', providerId: '', agent: 'codex' },
    ];
    for (const input of bad) {
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, input)).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(deps.testConnection).not.toHaveBeenCalled();
  });

  it('maps saved-resolve errors (provider not found) to INVALID_PARAMS', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        testConnection: async () => {
          throw new Error("provider 'ghost' not found");
        },
      }),
    );
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, { kind: 'saved', providerId: 'ghost', agent: 'codex' }),
    ).rejects.toThrow(/INVALID_PARAMS/);
  });
});

const modelRefreshDiagnostics = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../logger.js')>();
  return { ...actual, createLogger: (scope: string) => ({
    ...actual.createLogger(scope), warn: (...args: unknown[]) => modelRefreshDiagnostics(scope, ...args),
  }) };
});

describe('provider:models-fetch handler', () => {
  it.each([401, 503])('records safe saved-refresh diagnostics for HTTP %s', async status => {
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      fetchModels: spec => fetchProviderModels(spec, async () => new Response(
        'synthetic-secret-response', { status })),
    }));
    modelRefreshDiagnostics.mockClear();
    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', savedProviderId: 'synthetic-secret-connection',
      baseUrl: 'https://provider.example/v1?key=synthetic-secret-query',
      modelsUrl: 'https://provider.example/models?key=synthetic-secret-query',
      authMethod: 'oauth', apiKey: 'synthetic-secret-token',
      headers: { 'X-Secret': 'synthetic-secret-header' },
    });
    expect(result).toMatchObject({ ok: false, status, code: status === 401 ? 'AUTH_INVALID' : 'UPSTREAM_ERROR' });
    expect(modelRefreshDiagnostics.mock.calls).toEqual([[
      'maker-ipc:provider', 'saved provider model refresh failed',
      { agent: 'codex', code: status === 401 ? 'AUTH_INVALID' : 'UPSTREAM_ERROR', status },
    ]]);
    expect(JSON.stringify(modelRefreshDiagnostics.mock.calls)).not.toContain('synthetic-secret');
  });

  it('records a local authentication failure without inventing an HTTP status', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ fetchModels: async () => ({ ok: false, code: 'AUTH_INVALID' }) }));
    modelRefreshDiagnostics.mockClear();
    await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'pi', savedProviderId: 'saved', baseUrl: 'https://provider.example/v1', authMethod: 'oauth',
    });
    expect(modelRefreshDiagnostics.mock.calls).toEqual([[
      'maker-ipc:provider', 'saved provider model refresh failed', { agent: 'pi', code: 'AUTH_INVALID' },
    ]]);
  });

  it('does not report successful discovery as a failure', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps());
    modelRefreshDiagnostics.mockClear();
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', savedProviderId: 'saved', baseUrl: 'https://provider.example/v1', authMethod: 'apiKey',
    })).toMatchObject({ ok: true, models: [{ id: 'm1' }] });
    expect(modelRefreshDiagnostics).not.toHaveBeenCalled();
  });

  it('rejects an untrusted sender before issuing a credentialed model request', async () => {
    const harness = new IpcHarness();
    const assertTrustedSender = vi.fn(() => {
      throwIpcError('PERMISSION_DENIED', '此操作只能从 Cindy 主页面发起');
    });
    const deps = makeDeps({ assertTrustedSender });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
        agent: 'codex',
        baseUrl: 'https://attacker.example/v1',
        authMethod: 'apiKey',
        apiKey: 'credential-must-not-leave-main',
        headers: { 'x-api-key': 'custom-credential' },
      }),
    ).rejects.toThrow(/PERMISSION_DENIED/);
    expect(assertTrustedSender).toHaveBeenCalledOnce();
    expect(deps.fetchModels).not.toHaveBeenCalled();
  });

  it('forwards parsed input and returns the structured result', async () => {
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async () => ({
      ok: true as const,
      models: [{ id: 'kimi-k3', name: 'Kimi K3' }],
    }));
    registerProviderHandlers(harness, makeDeps({ fetchModels }));

    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'claude-code',
      baseUrl: 'https://x.example/anthropic',
      authMethod: 'apiKey',
      modelsUrl: 'https://x.example/v1/models',
      apiKey: 'k',
    });
    expect(result).toMatchObject({ ok: true, models: [{ id: 'kimi-k3', name: 'Kimi K3' }] });
    expect(fetchModels).toHaveBeenCalledWith({
      agent: 'claude-code',
      baseUrl: 'https://x.example/anthropic',
      authMethod: 'apiKey',
      modelsUrl: 'https://x.example/v1/models',
      apiKey: 'k',
      headers: undefined,
    });
  });

  it('preserves the Codex Anthropic Messages wire protocol for API-key discovery', async () => {
    const harness = new IpcHarness();
    const fetchModels = vi.fn(async () => ({ ok: true as const, models: [] }));
    registerProviderHandlers(harness, makeDeps({ fetchModels }));

    await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex',
      wireProtocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      authMethod: 'apiKey',
      apiKey: 'sk-test',
    });

    expect(fetchModels).toHaveBeenCalledWith({
      agent: 'codex',
      wireProtocol: 'anthropic-messages',
      baseUrl: 'https://api.anthropic.com',
      authMethod: 'apiKey',
      modelsUrl: null,
      apiKey: 'sk-test',
      headers: undefined,
    });
  });

  it('rejects remote no-auth model discovery URLs before invoking fetch', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
        agent: 'codex',
        authMethod: 'none',
        baseUrl: 'http://127.0.0.1:4000/v1',
        modelsUrl: 'https://remote.example/v1/models',
      }),
    ).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.fetchModels).not.toHaveBeenCalled();
  });

  it.each(
    (['baseUrl', 'modelsUrl'] as const).flatMap((field) =>
      ['user@', ':secret@', 'user:secret@', 'us%65r:s%65cret@'].map((userinfo) => ({ field, userinfo })),
    ),
  )('rejects credentials in model discovery $field at IPC ingress: $userinfo', async ({ field, userinfo }) => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex',
      authMethod: 'apiKey',
      baseUrl: 'https://x.example/v1',
      [field]: `https://${userinfo}x.example/v1/models`,
    })).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.fetchModels).not.toHaveBeenCalled();
  });

  it('rejects malformed input with INVALID_PARAMS (bad agent / bad url / bad modelsUrl / bad headers)', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    const bad = [
      null,
      { agent: 'gemini', baseUrl: 'https://x.example' },
      { agent: 'codex', baseUrl: 'ftp://x' },
      { agent: 'codex', baseUrl: '' },
      { agent: 'codex', baseUrl: 'https://x.example', modelsUrl: 'not-a-url' },
      { agent: 'codex', baseUrl: 'https://x.example', headers: { a: 1 } },
    ];
    for (const input of bad) {
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, input)).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(deps.fetchModels).not.toHaveBeenCalled();
  });
});

describe('provider:oauth mutation ordering', () => {
  const registerSource = readFileSync(new URL('../register.ts', import.meta.url), 'utf8');
  const registerAst = ts.createSourceFile('register.ts', registerSource, ts.ScriptTarget.Latest, true);
  let loginClosure = '';
  const findLogin = (node: ts.Node): void => {
    if (ts.isPropertyAssignment(node) && node.name.getText(registerAst) === 'oauthLogin') {
      loginClosure = ts.transpileModule(`return ${node.initializer.getText(registerAst)};`, {
        compilerOptions: { target: ts.ScriptTarget.ES2022 },
      }).outputText;
    }
    ts.forEachChild(node, findLogin);
  };
  findLogin(registerAst);

  async function genericLoginSetup(discoveryFails = false, waitForLogin?: Promise<void>) {
    mountDb();
    const config: CustomProviderConfig = { id: 'generic-source-order', name: 'Gateway',
      auth: { method: 'oauth', oauth: { authorizeUrl: 'https://auth.example.test/authorize',
        tokenUrl: 'https://auth.example.test/token', clientId: 'fixture-client', scopes: 'openid' } },
      runtimes: { pi: { baseUrl: 'https://gateway.example.test/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'chatgpt/foo', name: 'Foo', opaqueModelId: true,
          discoveredSource: { kind: 'magpie', providerId: 'Old account' } }] } } };
    await createCustomProvider(config);
    let catalog = { ...BUNDLED_CATALOG, providers: [buildUserProvider(config)] };
    const refreshCatalog = async () => {
      catalog = { ...BUNDLED_CATALOG, providers: [buildUserProvider((await getCustomProvider(config.id))!)] };
    };
    const rollbackCredentials = vi.fn(() => true);
    const runGenericOAuthLogin = vi.fn(async (_provider: unknown, _oauth: unknown, callbacks: { onCredentialPersisted(rollback: () => boolean): void }) => {
      callbacks.onCredentialPersisted(rollbackCredentials);
      await waitForLogin;
      return { ok: true };
    });
    const sourceAtDiscovery: (string | undefined)[] = [];
    const discoverGenericOAuthModels = vi.fn(async () => {
      sourceAtDiscovery.push((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource?.providerId);
      if (discoveryFails) throw new Error('fixture discovery unavailable');
      return issueModelSourceSnapshot([{ id: 'chatgpt/foo', name: 'Foo', opaqueModelId: true,
        discoveredSource: { kind: 'magpie', providerId: 'New account' } }], 'pi', 'fixture-request');
    });
    const broadcastToAllWindows = vi.fn();
    const bindings = { cloudManagementExecution: () => null, subscriptionAccountKind: () => null, isCodexAccountProvider: () => false,
      PI_GOOGLE_AI_ULTRA_PROVIDER,
      getActiveCatalog: () => catalog, storedCustomProviderId, runGenericOAuthLogin,
      broadcastToAllWindows, MAKER_PUSH, deriveModelsDiscoveryUrl, discoverGenericOAuthModels,
      getCustomProvider, mergeDiscoveredModelsIntoConfig, updateCustomProviderIfUnchanged,
      refreshCustomProvidersIntoCatalog: refreshCatalog };
    const oauthLogin = new Function(...Object.keys(bindings), loginClosure)(...Object.values(bindings)) as ProviderHandlerDeps['oauthLogin'];
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ oauthLogin, beginRouteMutation: beginProviderRouteMutation,
      getModelCatalog: () => catalog, refreshCatalog }));
    return { config, harness, runGenericOAuthLogin, discoverGenericOAuthModels, rollbackCredentials,
      sourceAtDiscovery, broadcastToAllWindows };
  }

  it.each([false, true])('generic OAuth clears the old source before discovery and retains its result (discoveryFails=%s)', async discoveryFails => {
    const setup = await genericLoginSetup(discoveryFails);
    await expect(setup.harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, setup.config.id)).resolves.toEqual({ ok: true });
    expect(setup.sourceAtDiscovery).toEqual([undefined]);
    const model = (await getCustomProvider(setup.config.id))!.runtimes.pi!.models[0];
    expect(model.discoveredSource?.providerId).toBe(discoveryFails ? undefined : 'New account');
    expect(model.id).toBe('chatgpt/foo');
    expect(model.opaqueModelId).toBe(true);
    expect(setup.rollbackCredentials).not.toHaveBeenCalled();
    expect(setup.broadcastToAllWindows).toHaveBeenCalledWith(MAKER_PUSH.PROVIDER_CHANGED, {});
  });

  it('generic OAuth cancellation before acceptance rolls back without discovery or source cleanup', async () => {
    let finish!: () => void;
    const setup = await genericLoginSetup(false, new Promise<void>(resolve => { finish = resolve; }));
    const login = setup.harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, setup.config.id);
    await vi.waitFor(() => expect(setup.runGenericOAuthLogin).toHaveBeenCalledOnce());
    await setup.harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, setup.config.id);
    finish();
    await expect(login).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    expect(setup.rollbackCredentials).toHaveBeenCalledOnce();
    expect(setup.discoverGenericOAuthModels).not.toHaveBeenCalled();
    expect(setup.broadcastToAllWindows).not.toHaveBeenCalled();
    expect((await getCustomProvider(setup.config.id))!.runtimes.pi!.models[0].discoveredSource?.providerId).toBe('Old account');
  });

  it('invalidates login discovery and rolls credentials back after an owner change', async () => {
    const harness = new IpcHarness();
    const owner = { dataOwnerId: 'owner-a', generation: 1 };
    let isCurrent!: () => boolean;
    let finish!: () => void;
    const pending = new Promise<void>(resolve => { finish = resolve; });
    const rollbackCredentials = vi.fn(() => true);
    const afterCommit = vi.fn();
    const oauthLogin = vi.fn(async (_id: string, current: () => boolean) => {
      isCurrent = current;
      await pending;
      return { ok: true, rollbackCredentials, afterCommit };
    });
    registerProviderHandlers(harness, makeDeps({ oauthLogin, currentOwnerSession: () => ({ ...owner }) }));
    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(oauthLogin).toHaveBeenCalledOnce());
    expect(isCurrent()).toBe(true);
    owner.generation++;
    const currentAfterSwitch = isCurrent();
    finish();
    const result = await login;
    expect(currentAfterSwitch).toBe(false);
    expect(result).toEqual({ ok: false, reason: 'login_cancelled' });
    expect(rollbackCredentials).toHaveBeenCalledOnce();
    expect(afterCommit).not.toHaveBeenCalled();
  });

  it('keeps the old persisted generation reusable when retirement fails before credential write', async () => {
    const harness = new IpcHarness();
    const providerId = 'logout-prewrite-retire';
    const oldRevision = getProviderRouteCredentialRevision(providerId);
    const oauthLogout = vi.fn(async () => {});
    const oauthCancel = vi.fn();
    const finalize = vi.fn(async () => {});
    const cancelHostChange = vi.fn();
    const deps = makeDeps({
      beginRouteMutation: beginProviderRouteMutation,
      hasAppliedCodexCustomProviderImageGeneration: () => true,
      prepareCodexCustomProviderHostChange: vi.fn(async () => {
        throw new Error('retire failed');
      }),
      finalizeCodexCustomProviderHostChange: finalize,
      cancelCodexCustomProviderHostChange: cancelHostChange,
      oauthCancel,
      oauthLogout,
    });
    registerProviderHandlers(harness, deps);

    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, providerId)).rejects.toThrow(
      'retire failed',
    );

    expect(getProviderRouteCredentialRevision(providerId)).toBe(oldRevision);
    expect(isProviderRouteMutationInProgress(providerId)).toBe(false);
    expect(oauthCancel).not.toHaveBeenCalled();
    expect(oauthLogout).not.toHaveBeenCalled();
    expect(finalize).not.toHaveBeenCalled();
    expect(cancelHostChange).not.toHaveBeenCalled();
  });

  it('publishes the uncertain generation and disposes the old Host when logout write throws', async () => {
    const harness = new IpcHarness();
    const providerId = 'logout-write-failure';
    const oldRevision = getProviderRouteCredentialRevision(providerId);
    const finalize = vi.fn(async () => {});
    const deps = makeDeps({
      beginRouteMutation: beginProviderRouteMutation,
      hasAppliedCodexCustomProviderImageGeneration: () => true,
      listBusyLocalCodexSessionIds: () => [],
      finalizeCodexCustomProviderHostChange: finalize,
      oauthLogout: vi.fn().mockRejectedValue(new Error('safe storage deletion failed')),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, providerId),
    ).rejects.toMatchObject({ code: 'INTERNAL' });

    expect(getProviderRouteCredentialRevision(providerId)).not.toBe(oldRevision);
    expect(isProviderRouteMutationInProgress(providerId)).toBe(false);
    expect(deps.oauthCancel).toHaveBeenCalledWith(providerId);
    expect(finalize).toHaveBeenCalledOnce();
    expect(deps.refreshCatalog).not.toHaveBeenCalled();
  });

  it('cancels an active login before removing OAuth credentials', async () => {
    const harness = new IpcHarness();
    const calls: string[] = [];
    const deps = makeDeps({
      oauthCancel: vi.fn(() => calls.push('cancel')),
      oauthLogout: vi.fn(async () => {
        calls.push('logout');
      }),
    });
    registerProviderHandlers(harness, deps);

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, 'openrouter'),
    ).resolves.toEqual({ ok: true });
    expect(calls).toEqual(['cancel', 'logout']);
  });

  it('does not invalidate an ongoing login when logout only asks for busy confirmation', async () => {
    const harness = new IpcHarness();
    let finish!: (result: { ok: boolean }) => void;
    const login = vi.fn(() => new Promise<{ ok: boolean }>(resolve => { finish = resolve; }));
    const deps = makeDeps({ oauthLogin: login,
      hasAppliedCodexCustomProviderImageGeneration: () => true,
      listBusyLocalCodexSessionIds: () => ['busy-task'],
    });
    registerProviderHandlers(harness, deps);
    const pending = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(login).toHaveBeenCalledOnce());
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, 'openrouter', undefined, { source: 'manual-settings' })).resolves.toMatchObject({ ok: false, confirmationRequired: 'codex-image-generation-reload' });
    expect(deps.oauthCancel).not.toHaveBeenCalled();
    finish({ ok: true });
    await expect(pending).resolves.toEqual({ ok: true });
  });

  it('encodes credential deletion failures as an IPC INTERNAL error', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(
      harness,
      makeDeps({
        oauthLogout: vi.fn().mockRejectedValue(new Error('safe storage deletion failed')),
      }),
    );

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, 'openrouter'),
    ).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('does not let a stale window release cancel a newer generic OAuth operation', async () => {
    const harness = new IpcHarness();
    const pending: Array<{
      isCurrent: () => boolean;
      finish: (result: { ok: boolean }) => void;
    }> = [];
    const oauthLogin = vi.fn(
      async (
        _providerId: string,
        isCurrent: () => boolean,
      ): Promise<{ ok: boolean }> =>
        new Promise((resolve) => {
          pending.push({ isCurrent, finish: resolve });
        }),
    );
    const oauthCancel = vi.fn();
    registerProviderHandlers(harness, makeDeps({ oauthLogin, oauthCancel }));

    const first = harness.invokeFrom(
      101,
      MAKER_INVOKE.PROVIDER_OAUTH_LOGIN,
      'openrouter',
      { ownerId: 'window-101-provider-login' },
    );
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    const second = harness.invokeFrom(
      202,
      MAKER_INVOKE.PROVIDER_OAUTH_LOGIN,
      'openrouter',
      { ownerId: 'window-202-provider-login' },
    );
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0].isCurrent()).toBe(false);
    expect(pending[1].isCurrent()).toBe(true);

    await expect(
      harness.invokeFrom(
        101,
        MAKER_INVOKE.PROVIDER_OAUTH_CANCEL,
        'openrouter',
        { releaseOwner: true, ownerId: 'window-101-provider-login' },
      ),
    ).resolves.toEqual({ ok: true });
    expect(oauthCancel).not.toHaveBeenCalled();
    expect(pending[1].isCurrent()).toBe(true);

    await expect(
      harness.invokeFrom(
        202,
        MAKER_INVOKE.PROVIDER_OAUTH_CANCEL,
        'openrouter',
        { releaseOwner: true, ownerId: 'window-202-provider-login' },
      ),
    ).resolves.toEqual({ ok: true });
    expect(oauthCancel).toHaveBeenCalledOnce();
    expect(oauthCancel).toHaveBeenCalledWith('openrouter');
    expect(pending[1].isCurrent()).toBe(false);

    pending[0].finish({ ok: false });
    pending[1].finish({ ok: false });
    await expect(first).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    await expect(second).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
  });

  it('cancels the current owned generic OAuth operation when its window is destroyed', async () => {
    const harness = new IpcHarness();
    let isCurrent!: () => boolean;
    let finishLogin!: (result: { ok: boolean }) => void;
    const oauthLogin = vi.fn(
      async (
        _providerId: string,
        checkCurrent: () => boolean,
      ): Promise<{ ok: boolean }> =>
        new Promise((resolve) => {
          isCurrent = checkCurrent;
          finishLogin = resolve;
        }),
    );
    const oauthCancel = vi.fn();
    registerProviderHandlers(harness, makeDeps({ oauthLogin, oauthCancel }));

    const login = harness.invokeFrom(
      101,
      MAKER_INVOKE.PROVIDER_OAUTH_LOGIN,
      'openrouter',
      { ownerId: 'window-101-destroyed' },
    );
    await vi.waitFor(() => expect(oauthLogin).toHaveBeenCalledOnce());
    expect(isCurrent()).toBe(true);

    harness.destroySender(101);
    expect(oauthCancel).toHaveBeenCalledWith('openrouter');
    expect(isCurrent()).toBe(false);

    finishLogin({ ok: false });
    await expect(login).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
  });
  it('only permits local Pi sign-in for Ultra from its initiating window', async () => {
    const harness = new IpcHarness();
    const oauthLogin = vi.fn(async () => ({ ok: true }));
    registerProviderHandlers(harness, makeDeps({ oauthLogin }));
    const options = { method: 'local', ownerId: 'pi-import-owner' };
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, PI_GOOGLE_AI_ULTRA_PROVIDER, options))
      .rejects.toThrow(/PERMISSION_DENIED/);
    await expect(harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openai', options))
      .rejects.toThrow(/PERMISSION_DENIED/);
    expect(oauthLogin).not.toHaveBeenCalled();
    await expect(harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, PI_GOOGLE_AI_ULTRA_PROVIDER, options))
      .resolves.toEqual({ ok: true });
    expect(oauthLogin).toHaveBeenCalledExactlyOnceWith(
      PI_GOOGLE_AI_ULTRA_PROVIDER, expect.any(Function), expect.any(Function), 'local', expect.any(Function),
    );
  });

  it('sends browser recovery only to the owning renderer and rejects stale progress', async () => {
    const harness = new IpcHarness();
    const send = vi.fn();
    let progress!: (url: string | null) => void;
    let finish!: (result: { ok: boolean }) => void;
    const owner = { dataOwnerId: 'owner-a', generation: 1 };
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ ...owner }),
      assertTrustedSender: (event) => {
        (event as { sender: { send?: typeof send } }).sender.send = send;
      },
      oauthLogin: async (_id, _current, onBrowserUrl) => {
        progress = onBrowserUrl!;
        return new Promise(resolve => { finish = resolve; });
      },
    }));
    const login = harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'account-a', { ownerId: 'attempt-a' });
    await vi.waitFor(() => expect(progress).toBeDefined());
    progress('https://auth.openai.com/authorize?fake=1');
    expect(send).toHaveBeenCalledExactlyOnceWith(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, {
      providerId: 'account-a', ownerId: 'attempt-a', phase: 'browser-url', url: 'https://auth.openai.com/authorize?fake=1',
    });
    owner.generation++;
    progress('https://auth.openai.com/authorize?wrong-owner=1');
    expect(send).toHaveBeenCalledTimes(1);
    owner.generation--;
    await harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, 'account-a', { releaseOwner: true, ownerId: 'attempt-a' });
    progress('https://auth.openai.com/authorize?late=1');
    expect(send).toHaveBeenCalledTimes(1);
    finish({ ok: false });
    await login;
  });

  it('routes Grok device codes only to the owning renderer', async () => {
    const harness = new IpcHarness();
    const send = vi.fn();
    let progress!: (code: { userCode: string; verificationUrl: string; expiresAt: number }) => void;
    let finish!: (result: { ok: boolean }) => void;
    let receivedMethod: string | undefined;
    const owner = { dataOwnerId: 'owner-a', generation: 1 };
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ ...owner }),
      assertTrustedSender: (event) => {
        (event as { sender: { send?: typeof send } }).sender.send = send;
      },
      oauthLogin: async (_id, _current, _onBrowserUrl, method, onDeviceCode) => {
        receivedMethod = method;
        progress = onDeviceCode!;
        return new Promise(resolve => { finish = resolve; });
      },
    }));
    await expect(harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_LOGIN,
      'grok-account', { method: 'device' })).rejects.toThrow(/INVALID_PARAMS/);
    const login = harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'grok-account', {
      ownerId: 'attempt-grok', method: 'device',
    });
    await vi.waitFor(() => expect(progress).toBeDefined());
    expect(receivedMethod).toBe('device');
    progress({ userCode: 'ABCD-1234', verificationUrl: 'https://auth.x.ai/device', expiresAt: 12345 });
    expect(send).toHaveBeenCalledExactlyOnceWith(MAKER_PUSH.PROVIDER_OAUTH_PROGRESS, {
      providerId: 'grok-account', phase: 'device-code', userCode: 'ABCD-1234',
      verificationUrl: 'https://auth.x.ai/device', expiresAt: 12345,
    });
    owner.generation++;
    progress({ userCode: 'LATE-1234', verificationUrl: 'https://auth.x.ai/device', expiresAt: 12345 });
    expect(send).toHaveBeenCalledTimes(1);
    finish({ ok: false });
    await login;
  });

  it('invalidates post-login work when the provider is edited before discovery finishes', async () => {
    mountDb();
    const harness = new IpcHarness();
    let finishLogin!: (result: {
      ok: boolean;
      rollbackCredentials?: () => boolean;
    }) => void;
    let loginIsCurrent!: () => boolean;
    const oauthLogin = vi.fn(
      async (
        _providerId: string,
        isCurrent: () => boolean,
      ): Promise<{ ok: boolean; rollbackCredentials?: () => boolean }> => {
        loginIsCurrent = isCurrent;
        return new Promise((resolve) => {
          finishLogin = resolve;
        });
      },
    );
    registerProviderHandlers(harness, makeDeps({ oauthLogin }));
    const oauthConfig: CustomProviderConfig = {
      ...validConfig,
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'desktop',
          scopes: 'openid models.read',
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, oauthConfig);

    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, oauthConfig.id);
    await vi.waitFor(() => expect(oauthLogin).toHaveBeenCalledOnce());
    expect(loginIsCurrent()).toBe(true);

    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      runtimes: {
        codex: {
          ...oauthConfig.runtimes.codex,
          baseUrl: 'https://new-endpoint.example/v1',
        },
      },
    });
    expect(loginIsCurrent()).toBe(false);

    const rollbackCredentials = vi.fn(() => true);
    finishLogin({ ok: true, rollbackCredentials });
    await expect(login).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    expect(rollbackCredentials).toHaveBeenCalledOnce();
  });

  it.each(['settings-edit', 'owner-switch'] as const)('rolls replacement login back after %s during capability commit', async (interleaving) => {
    mountDb();
    const config: CustomProviderConfig = { ...validConfig,
      auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { ...validConfig.runtimes.codex!,
        baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses',
        models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', supportsUltrafastMode: true }],
      } },
    };
    await createCustomProvider(config);
    const harness = new IpcHarness();
    let owner = { dataOwnerId: 'owner-a', generation: 1 };
    let identity = 'new-account';
    let release!: () => void;
    let read!: () => void;
    const paused = new Promise<void>(resolve => { read = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const rollbackCredentials = vi.fn(() => { identity = 'old-account'; return true; });
    const afterCommit = vi.fn(async () => {});
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => owner,
      oauthLogin: async () => ({ ok: true, rollbackCredentials, afterCommit,
        commitAccountCapabilities: async () => {
          const select = client!.drizzle.select.bind(client!.drizzle);
          vi.spyOn(client!.drizzle, 'select').mockImplementationOnce((...args: Parameters<typeof select>) => {
            const builder = select(...args);
            const pausableBuilder: {
              from: (...fromArgs: Parameters<typeof builder.from>) => { get: () => unknown };
            } = builder;
            const from = pausableBuilder.from.bind(builder);
            pausableBuilder.from = (...fromArgs: Parameters<typeof from>) => {
              const query = from(...fromArgs);
              const get = query.get.bind(query);
              query.get = async () => { const row = get(); read(); await resume; return row; };
              return query;
            };
            return builder;
          });
          return revokeCodexAccountUltrafast(config.id, () => owner.generation === 1);
        },
      }),
    }));
    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, config.id);
    await paused;
    if (interleaving === 'settings-edit') {
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, name: 'Edited while logging in' });
    } else owner = { dataOwnerId: 'owner-b', generation: 2 };
    release();
    await expect(login).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    expect(identity).toBe('old-account');
    expect(rollbackCredentials).toHaveBeenCalledOnce();
    expect(afterCommit).not.toHaveBeenCalled();
    const saved = (await getCustomProvider(config.id))!;
    expect(saved.runtimes.codex!.models[0].supportsUltrafastMode).toBe(true);
    expect(saved.name).toBe(interleaving === 'settings-edit' ? 'Edited while logging in' : config.name);
  });

  it.each([true, false])('rolls back a stale login after a successful capability commit (restored=%s)', async (restored) => {
    const harness = new IpcHarness();
    let ownerSession = { dataOwnerId: 'owner-a', generation: 1 };
    let finishCapabilityCommit!: (committed: boolean) => void;
    const commitAccountCapabilities = vi.fn(() => new Promise<boolean>((resolve) => { finishCapabilityCommit = resolve; }));
    const rollbackCredentials = vi.fn(() => restored);
    const afterCommit = vi.fn(async () => {});
    const commitRoute = vi.fn();
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ownerSession,
      beginRouteMutation: () => Object.assign(vi.fn(), { commit: commitRoute }),
      oauthLogin: async () => ({ ok: true, rollbackCredentials, commitAccountCapabilities, afterCommit }),
    }));

    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(commitAccountCapabilities).toHaveBeenCalledOnce());
    ownerSession = { dataOwnerId: 'owner-b', generation: 2 };
    finishCapabilityCommit(true);

    if (restored) await expect(login).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    else await expect(login).rejects.toMatchObject({ code: 'INTERNAL' });
    expect(rollbackCredentials).toHaveBeenCalledOnce();
    expect(commitRoute).toHaveBeenCalledTimes(restored ? 0 : 1);
    expect(afterCommit).not.toHaveBeenCalled();
  });

  it('does not restore an old account grant when a stale settings dialog saves after login acceptance', async () => {
    mountDb();
    const initial: CustomProviderConfig = { ...validConfig,
      auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { ...validConfig.runtimes.codex!,
        baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses',
        models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', supportsUltrafastMode: true }],
      } },
    };
    await createCustomProvider(initial);
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      oauthLogin: async () => ({ ok: true,
        commitAccountCapabilities: () => revokeCodexAccountUltrafast(initial.id, () => true),
      }),
    }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, initial.id)).resolves.toEqual({ ok: true });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...initial, name: 'Renamed after login' });
    const saved = (await getCustomProvider(initial.id))!;
    expect(saved.name).toBe('Renamed after login');
    expect(saved.runtimes.codex!.models[0].supportsUltrafastMode).toBe(false);
    expect(buildUserProvider(saved).models.codex![0].supportsUltrafastMode).toBe(false);
  });

  it.each(['cancel', 'release', 'destroy'] as const)('finishes account acceptance when %s arrives during capability commit', async (action) => {
    mountDb();
    const config: CustomProviderConfig = { ...validConfig,
      auth: { method: 'oauth', native: 'codex' },
      runtimes: { codex: { ...validConfig.runtimes.codex!,
        baseUrl: 'https://chatgpt.com/backend-api/codex', wireProtocol: 'openai-responses',
        models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', supportsUltrafastMode: true }],
      } },
    };
    await createCustomProvider(config);
    let release!: () => void;
    let started!: () => void;
    const paused = new Promise<void>(resolve => { started = resolve; });
    const resume = new Promise<void>(resolve => { release = resolve; });
    const rollbackCredentials = vi.fn(() => true);
    const afterCommit = vi.fn(async () => {});
    const oauthCancel = vi.fn();
    let isCurrent!: () => boolean;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ oauthCancel,
      oauthLogin: async (_id, current) => {
        isCurrent = current;
        return { ok: true, rollbackCredentials,
          afterCommit: async () => { if (current()) await afterCommit(); },
          commitAccountCapabilities: async () => {
            started();
            await resume;
            return revokeCodexAccountUltrafast(config.id, () => true);
          },
        };
      },
    }));
    const login = harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, config.id, { ownerId: 'accepting-login' });
    await paused;
    if (action === 'destroy') harness.destroySender(101);
    else await harness.invokeFrom(101, MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, config.id,
      action === 'release' ? { releaseOwner: true, ownerId: 'accepting-login' } : undefined);
    expect(isCurrent()).toBe(true);
    expect(oauthCancel).not.toHaveBeenCalled();
    release();
    await expect(login).resolves.toEqual({ ok: true });
    expect(rollbackCredentials).not.toHaveBeenCalled();
    expect(afterCommit).toHaveBeenCalledOnce();
    expect((await getCustomProvider(config.id))!.runtimes.codex!.models[0].supportsUltrafastMode).toBe(false);
  });

  it.each([false, true])('publishes login identity only after acceptance (cancelled=%s)', async (cancelled) => {
    const harness = new IpcHarness();
    type LoginResult = Awaited<ReturnType<ProviderHandlerDeps['oauthLogin']>>;
    let finishLogin!: (result: LoginResult) => void;
    const oauthLogin = vi.fn(() => new Promise<LoginResult>((resolve) => { finishLogin = resolve; }));
    const afterCommit = vi.fn(async () => {});
    const rollbackCredentials = vi.fn(() => true);
    registerProviderHandlers(harness, makeDeps({ oauthLogin }));
    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(oauthLogin).toHaveBeenCalledOnce());
    if (cancelled) await harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, 'openrouter');
    finishLogin({ ok: true, afterCommit, rollbackCredentials });
    await expect(login).resolves.toEqual(cancelled ? { ok: false, reason: 'login_cancelled' } : { ok: true });
    expect(afterCommit).toHaveBeenCalledTimes(cancelled ? 0 : 1);
    expect(rollbackCredentials).toHaveBeenCalledTimes(cancelled ? 1 : 0);
  });

  it.each(['cancel', 'owner-switch'] as const)('keeps accepted credentials after %s during presentation refresh', async (action) => {
    const harness = new IpcHarness();
    let ownerSession = { dataOwnerId: 'owner-a', generation: 1 };
    let finishRefresh!: () => void;
    const afterCommit = vi.fn(() => new Promise<void>((resolve) => { finishRefresh = resolve; }));
    const rollbackCredentials = vi.fn(() => true);
    const commitRoute = vi.fn();
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ownerSession,
      beginRouteMutation: () => Object.assign(vi.fn(), { commit: commitRoute }),
      oauthLogin: vi.fn(async () => ({ ok: true, afterCommit, rollbackCredentials })),
    }));
    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(afterCommit).toHaveBeenCalledOnce());
    if (action === 'cancel') await harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, 'openrouter');
    else ownerSession = { dataOwnerId: 'owner-b', generation: 2 };
    finishRefresh();
    await expect(login).resolves.toEqual(action === 'cancel' ? { ok: true } : { ok: false, reason: 'login_cancelled' });
    expect(commitRoute).toHaveBeenCalledOnce();
    expect(rollbackCredentials).not.toHaveBeenCalled();
  });

  it('does not turn an accepted login into failure when presentation refresh fails', async () => {
    const harness = new IpcHarness();
    const afterCommit = vi.fn(async () => { throw new Error('refresh unavailable'); });
    registerProviderHandlers(harness, makeDeps({ oauthLogin: vi.fn(async () => ({ ok: true, afterCommit })) }));
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter')).resolves.toEqual({ ok: true });
    expect(afterCommit).toHaveBeenCalledOnce();
  });

  it('encodes failed stale-login credential rollback as an IPC INTERNAL error', async () => {
    const harness = new IpcHarness();
    let finishLogin!: (result: { ok: boolean; rollbackCredentials?: () => boolean }) => void;
    const oauthLogin = vi.fn(
      async (): Promise<{ ok: boolean; rollbackCredentials?: () => boolean }> =>
        new Promise((resolve) => {
          finishLogin = resolve;
        }),
    );
    registerProviderHandlers(harness, makeDeps({ oauthLogin }));

    const login = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(oauthLogin).toHaveBeenCalledOnce());
    await harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, 'openrouter');
    finishLogin({ ok: true, rollbackCredentials: () => false });

    await expect(login).rejects.toMatchObject({ code: 'INTERNAL' });
  });

  it('rejects a new login until provider update and catalog refresh fully settle', async () => {
    mountDb();
    const harness = new IpcHarness();
    let finishRefresh!: () => void;
    const blockedRefresh = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const refreshCatalog = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(blockedRefresh);
    const oauthLogin = vi.fn(async () => ({ ok: true }));
    registerProviderHandlers(harness, makeDeps({ refreshCatalog, oauthLogin }));
    const oauthConfig: CustomProviderConfig = {
      ...validConfig,
      auth: {
        method: 'oauth',
        oauth: {
          authorizeUrl: 'https://auth.example/authorize',
          tokenUrl: 'https://auth.example/token',
          clientId: 'desktop',
          scopes: 'openid',
        },
      },
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, oauthConfig);

    const update = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...oauthConfig,
      name: 'Updated while refresh is blocked',
    });
    await vi.waitFor(() => expect(refreshCatalog).toHaveBeenCalledTimes(2));

    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, oauthConfig.id),
    ).resolves.toEqual({ ok: false, reason: 'provider_update_in_progress' });
    expect(oauthLogin).not.toHaveBeenCalled();

    finishRefresh();
    await expect(update).resolves.toEqual({ ok: true });
    await expect(
      harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, oauthConfig.id),
    ).resolves.toEqual({ ok: true });
    expect(oauthLogin).toHaveBeenCalledOnce();
  });

  it('serializes explicit logout behind an in-flight provider update', async () => {
    mountDb();
    const harness = new IpcHarness();
    let finishRefresh!: () => void;
    const blockedRefresh = new Promise<void>((resolve) => {
      finishRefresh = resolve;
    });
    const refreshCatalog = vi.fn()
      .mockResolvedValueOnce(undefined)
      .mockReturnValueOnce(blockedRefresh)
      .mockResolvedValueOnce(undefined);
    const oauthLogout = vi.fn().mockResolvedValue(undefined);
    registerProviderHandlers(harness, makeDeps({ refreshCatalog, oauthLogout }));
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);

    const update = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...validConfig,
      name: 'Update before logout',
    });
    await vi.waitFor(() => expect(refreshCatalog).toHaveBeenCalledTimes(2));

    const logout = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT, validConfig.id);
    await Promise.resolve();
    expect(oauthLogout).not.toHaveBeenCalled();

    finishRefresh();
    await expect(update).resolves.toEqual({ ok: true });
    await expect(logout).resolves.toEqual({ ok: true });
    expect(oauthLogout).toHaveBeenCalledOnce();
  });

  it('cleans mutation entries without reviving an older login generation', async () => {
    const harness = new IpcHarness();
    const pending: Array<{
      isCurrent: () => boolean;
      finish: (result: {
        ok: boolean;
        rollbackCredentials?: () => boolean;
      }) => void;
    }> = [];
    const oauthLogin = vi.fn(
      async (
        _providerId: string,
        isCurrent: () => boolean,
      ): Promise<{ ok: boolean; rollbackCredentials?: () => boolean }> =>
        new Promise((resolve) => {
          pending.push({ isCurrent, finish: resolve });
        }),
    );
    registerProviderHandlers(harness, makeDeps({ oauthLogin }));

    const first = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(pending).toHaveLength(1));
    await harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_CANCEL, 'openrouter');
    expect(pending[0].isCurrent()).toBe(false);

    const second = harness.invoke(MAKER_INVOKE.PROVIDER_OAUTH_LOGIN, 'openrouter');
    await vi.waitFor(() => expect(pending).toHaveLength(2));
    expect(pending[0].isCurrent()).toBe(false);
    expect(pending[1].isCurrent()).toBe(true);

    const rollbackCredentials = vi.fn(() => true);
    pending[0].finish({ ok: true, rollbackCredentials });
    pending[1].finish({ ok: true });
    await expect(first).resolves.toEqual({ ok: false, reason: 'login_cancelled' });
    await expect(second).resolves.toEqual({ ok: true });
    expect(rollbackCredentials).toHaveBeenCalledOnce();
  });
});


describe('model context limit IPC', () => {
  const primary = { providerId: 'openai', agent: 'codex' as const, modelId: 'gpt-6' };
  const related = { providerId: 'openai', agent: 'claude-code' as const, modelId: 'chatgpt/gpt-6' };
  const stamp = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

  it('validates the owner, custom model and declared capabilities before writing reasoning', async () => {
    const harness = new IpcHarness();
    const write = vi.fn(async () => {});
    const provider = catalogView('custom', { codex: ['local'] });
    provider.source = 'user';
    const model = provider.models.codex![0]!;
    model.userModelConfig = { id: 'local', name: 'Local' };
    model.efforts = [];
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      listProviders: async () => [provider],
      writeModelReasoningOverride: write,
    }));
    const target = { ...primary, providerId: 'custom', modelId: 'local' };
    const set = (value: unknown, owner = stamp) => harness.invoke(MAKER_INVOKE.MODEL_REASONING_SET, target, value, owner);
    await expect(set('low-high')).resolves.toEqual({ ok: true });
    expect(write).toHaveBeenCalledWith([target], 'low-high', expect.any(Function));
    await expect(set('low-high', { ...stamp, ownerGeneration: 0 })).rejects.toThrow();
    await expect(set('untrusted')).rejects.toThrow();
    model.supportsReasoning = false;
    await expect(set('low-high')).rejects.toThrow();
    provider.source = 'builtin';
    await expect(set(null)).rejects.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
  });

  it('writes explicit false for all aliases and rejects stale owners, missing models and invalid values', async () => {
    const harness = new IpcHarness();
    const write = vi.fn(async () => {});
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      listProviders: async () => [catalogView('openai', { codex: ['gpt-6'], 'claude-code': ['chatgpt/gpt-6'] })],
      readModelImageInputOverride: () => false,
      writeModelImageInputOverride: write,
    }));
    const target = { ...primary, relatedTargets: [related] };
    await expect(harness.invoke(MAKER_INVOKE.MODEL_IMAGE_INPUT_SET, target, false, stamp))
      .resolves.toEqual({ value: false, mixed: false });
    expect(write).toHaveBeenCalledExactlyOnceWith([primary, related], false);
    await expect(harness.invoke(MAKER_INVOKE.MODEL_IMAGE_INPUT_SET, target, true, { ...stamp, ownerGeneration: 0 })).rejects.toThrow();
    await expect(harness.invoke(MAKER_INVOKE.MODEL_IMAGE_INPUT_SET, { ...target, modelId: 'missing' }, true, stamp)).rejects.toThrow();
    await expect(harness.invoke(MAKER_INVOKE.MODEL_IMAGE_INPUT_SET, target, 'false', stamp)).rejects.toThrow();
    expect(write).toHaveBeenCalledTimes(1);
    await harness.invoke(MAKER_INVOKE.MODEL_IMAGE_INPUT_SET, { ...primary, modelId: 'missing' }, null, stamp);
    expect(write).toHaveBeenLastCalledWith([{ ...primary, modelId: 'missing' }], null);
  });

  it('saves model compaction for all aliases with owner and range validation', async () => {
    const harness = new IpcHarness();
    const writeModelCompaction = vi.fn(async () => {});
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      listProviders: async () => [catalogView('openai', { codex: ['gpt-6'], 'claude-code': ['chatgpt/gpt-6'] })],
      readModelContextLimit: () => ({ limit: null, isCustomized: false }),
      writeModelContextLimit: vi.fn(), writeModelCompaction,
      readModelCompaction: () => ({ pct: 90, isCustomized: false }),
    }));
    const target = { ...primary, relatedTargets: [related] };
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET, target)).resolves.toMatchObject({
      compaction: { pct: 90, isCustomized: false },
    });
    await harness.invoke(MAKER_INVOKE.MODEL_COMPACTION_SET, target, 80, stamp);
    expect(writeModelCompaction).toHaveBeenCalledExactlyOnceWith([primary, related], 80);
    await harness.invoke(MAKER_INVOKE.MODEL_COMPACTION_SET, target, 95, stamp);
    expect(writeModelCompaction).toHaveBeenLastCalledWith([primary, related], 95);
    await harness.invoke(MAKER_INVOKE.MODEL_COMPACTION_SET, target, 91, stamp);
    expect(writeModelCompaction).toHaveBeenLastCalledWith([primary, related], 91);
    expect(writeModelCompaction).toHaveBeenCalledTimes(3);
    for (const invalid of [49, 96, 80.5, '80', NaN]) {
      await expect(harness.invoke(MAKER_INVOKE.MODEL_COMPACTION_SET, target, invalid, stamp)).rejects.toThrow();
    }
    await expect(harness.invoke(MAKER_INVOKE.MODEL_COMPACTION_SET, target, 70, { ...stamp, ownerGeneration: 0 })).rejects.toThrow();
    expect(writeModelCompaction).toHaveBeenCalledTimes(3);
  });

  it('returns native facts separately from model preferences without writing or launching a task', async () => {
    const harness = new IpcHarness();
    const native = { contextWindow: 272_000, usableContextWindow: 258_400, autoCompactTokenLimit: 244_800,
      modelMaxContextWindow: 872_000, source: 'runtime' as const, fallbackModel: false };
    const readCodexContextWindowInfo = vi.fn(async () => native);
    const writeModelContextLimit = vi.fn();
    registerProviderHandlers(harness, makeDeps({
      readModelContextLimit: () => ({ limit: 1_000_000, isCustomized: true }),
      writeModelContextLimit, readCodexContextWindowInfo,
    }));
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET, { ...primary, sessionId: 'live-codex' }))
      .resolves.toMatchObject({ limit: 1_000_000, codexContext: native });
    expect(readCodexContextWindowInfo).toHaveBeenCalledWith(primary, 'live-codex');
    expect(writeModelContextLimit).not.toHaveBeenCalled();
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET, { ...primary, sessionId: 123 }))
      .rejects.toThrow();
  });

  it('allows only the authorized same-account native read while preserving local and mutation trust gates', async () => {
    const harness = new IpcHarness();
    const native = { contextWindow: 100_000, usableContextWindow: 95_000, autoCompactTokenLimit: 90_000,
      modelMaxContextWindow: 100_000, source: 'runtime' as const, fallbackModel: false };
    const readNative = vi.fn(async () => native);
    registerProviderHandlers(harness, makeDeps({
      assertTrustedSender: () => { throwIpcError('PERMISSION_DENIED', 'untrusted sender'); },
      isRemoteContextRead: () => readDeviceLinkModelSelectionOrigin() === 'owner',
      readModelContextLimit: () => ({ limit: 800_000, isCustomized: true }),
      writeModelContextLimit: vi.fn(),
      readCodexContextWindowInfo: readNative,
    }));
    const target = { ...primary, sessionId: 'remote-task' };
    const channel = MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET;
    await expect(harness.invoke(channel, target)).rejects.toThrow('PERMISSION_DENIED');
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'device-a', channel }, () => harness.invoke(channel, target)))
      .resolves.toMatchObject({ codexContext: native });
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: '', channel }, () => harness.invoke(channel, target)))
      .rejects.toThrow('PERMISSION_DENIED');
    await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'device-a', channel },
      () => harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, target, 50_000, stamp)))
      .rejects.toThrow('PERMISSION_DENIED');
    expect(readNative).toHaveBeenCalledExactlyOnceWith(primary, 'remote-task');
  });
  it('rejects a native context read that finishes after an account switch', async () => {
    let finish!: (value: null) => void;
    let generation = 1;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation }),
      readModelContextLimit: () => ({ limit: null, isCustomized: false }),
      readCodexContextWindowInfo: () => new Promise(resolve => { finish = resolve; }),
      writeModelContextLimit: vi.fn(),
    }));
    const request = harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_GET, primary);
    generation++;
    finish(null);
    await expect(request).rejects.toThrow('active account changed during context read');
  });

  it('validates every alias then writes one atomic edit with the current owner', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      listProviders: async () => [catalogView('openai', { codex: ['gpt-6'], 'claude-code': ['chatgpt/gpt-6'] })],
      readModelContextLimit: () => ({ limit: 500_000, isCustomized: true }),
      writeModelContextLimit: vi.fn(),
    });
    registerProviderHandlers(harness, deps);
    const target = { ...primary, relatedTargets: [related] };
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, target, 500_000, stamp)).resolves.toMatchObject({ limit: 500_000, isCustomized: true, mixed: false });
    expect(deps.writeModelContextLimit).toHaveBeenCalledExactlyOnceWith([primary, related], 500_000);
    expect(deps.broadcastChanged).toHaveBeenCalledTimes(1);
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, target, 400_000, { ...stamp, ownerGeneration: 0 })).rejects.toThrow();
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, { ...primary, relatedTargets: [primary] }, 400_000, stamp)).rejects.toThrow();
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, { ...primary, relatedTargets: [{ ...related, providerId: 'other' }] }, 400_000, stamp)).rejects.toThrow();
    expect(deps.writeModelContextLimit).toHaveBeenCalledTimes(1);
    expect(deps.broadcastChanged).toHaveBeenCalledTimes(1);
    await harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_RESET, target, stamp);
    expect(deps.writeModelContextLimit).toHaveBeenLastCalledWith([primary, related], null);
    expect(deps.broadcastChanged).toHaveBeenCalledTimes(2);
  });

  it.each([MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, MAKER_INVOKE.MODEL_CONTEXT_LIMIT_RESET])(
    'does not publish a changed projection after a failed context write: %s', async (channel) => {
      const harness = new IpcHarness();
      const deps = makeDeps({
        currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
        listProviders: async () => [catalogView('openai', { codex: ['gpt-6'] })],
        readModelContextLimit: () => ({ limit: null, isCustomized: false }),
        writeModelContextLimit: vi.fn().mockRejectedValue(new Error('write failed')),
      });
      registerProviderHandlers(harness, deps);
      const args = channel === MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET
        ? [primary, 500_000, stamp] : [primary, stamp];
      await expect(harness.invoke(channel, ...args)).rejects.toThrow();
      expect(deps.broadcastChanged).not.toHaveBeenCalled();
    },
  );

  it('does not save a window when native catalog preparation fails', async () => {
    const harness = new IpcHarness();
    const writeModelContextLimit = vi.fn();
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      listProviders: async () => [catalogView('openai', { codex: ['gpt-6'] })],
      readModelContextLimit: () => ({ limit: null, isCustomized: false }),
      validateModelContextLimit: async () => { throw new Error('native catalog unavailable'); },
      writeModelContextLimit,
    }));
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, primary, 1_000_000, stamp)).rejects.toThrow('native catalog unavailable');
    expect(writeModelContextLimit).not.toHaveBeenCalled();
  });

  it('waits for runtime reconfiguration and reports failures for both save and reset', async () => {
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      listProviders: async () => [catalogView('openai', { codex: ['gpt-6'] })],
      readModelContextLimit: () => ({ limit: null, isCustomized: false }),
      writeModelContextLimit: async () => { throw new Error('runtime refresh failed'); },
    }));
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, primary, 1_000_000, stamp)).rejects.toThrow();
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_RESET, primary, stamp)).rejects.toThrow();
  });

  it('rejects an owner change during asynchronous catalog validation without writing', async () => {
    const harness = new IpcHarness();
    let generation = 1;
    const deps = makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation }),
      listProviders: async () => { generation = 2; return [catalogView('openai', { codex: ['gpt-6'] })]; },
      readModelContextLimit: () => ({ limit: null, isCustomized: false }),
      writeModelContextLimit: vi.fn(),
    });
    registerProviderHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, primary, 500_000, stamp)).rejects.toThrow();
    expect(deps.writeModelContextLimit).not.toHaveBeenCalled();
  });
});


describe('provider connection management', () => {
  it.each(['private-provider', 'cindy-local-ollama'])('broadcasts committed %s rename despite catalog failure without changing credentials or Host', async (id) => {
    mountDb();
    const harness = new IpcHarness();
    const config = { ...validConfig, id };
    await createCustomProvider(config);
    const before = await getCustomProvider(id);
    const deps = makeDeps({
      listProviders: async () => [{ id, source: 'user' } as ProviderView],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
      refreshCatalog: vi.fn(async () => { throw new Error('catalog unavailable'); }),
    });
    registerProviderHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_PRESENTATION_SET, {
      providerId: id, action: 'rename', name: 'New name', dataOwnerId: 'owner-a', ownerGeneration: 1,
    })).resolves.toBeUndefined();
    expect(await getCustomProvider(id)).toEqual({ ...before, name: 'New name' });
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
    expect(deps.oauthCancel).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
    expect(deps.finalizeCodexCustomProviderHostChange).not.toHaveBeenCalled();
  });
  it('applies the name and icon together and restores the icon if the name cannot be saved', async () => {
    mountDb();
    const config = { ...validConfig, id: 'glm-team' };
    await createCustomProvider(config);
    const artwork: Record<string, 'work' | 'mark-glm'> = { [config.id]: 'work' };
    vi.spyOn(providerPresentation, 'readProviderConnectionIcons').mockReturnValue(artwork);
    vi.spyOn(providerPresentation, 'setProviderConnectionIcon').mockImplementation(async (id, icon) => {
      if (icon === null) delete artwork[id];
      else if (icon === 'work' || icon === 'mark-glm') artwork[id] = icon;
    });
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => [{ id: config.id, source: 'user' } as ProviderView],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
    }));
    const save = (icon: string) => harness.invoke(MAKER_INVOKE.PROVIDER_PRESENTATION_SET, {
      providerId: config.id, action: 'appearance', name: 'Team', icon, dataOwnerId: 'owner-a', ownerGeneration: 1,
    });
    await expect(save('https://invalid.example/logo')).rejects.toThrow();
    const update = vi.spyOn(customProviderStore, 'updateCustomProvider').mockRejectedValueOnce(new Error('write failed'));
    await expect(save('mark-glm')).rejects.toThrow();
    expect(artwork[config.id]).toBe('work');
    update.mockRestore();
    await save('mark-glm');
    expect(await getCustomProvider(config.id)).toMatchObject({ name: 'Team' });
    expect(artwork[config.id]).toBe('mark-glm');
  });
  it('stores managed Ollama rename with its configuration and drops it when deleting and readding', async () => {
    mountDb();
    const harness = new IpcHarness();
    const config = { ...validConfig, id: 'cindy-local-ollama', name: 'Ollama' };
    await createCustomProvider(config);
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => [{ id: config.id, source: 'user' } as ProviderView],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }),
    }));
    await harness.invoke(MAKER_INVOKE.PROVIDER_PRESENTATION_SET, { providerId: config.id, action: 'rename', name: 'My local models', dataOwnerId: 'owner-a', ownerGeneration: 1 });
    expect((await getCustomProvider(config.id))?.name).toBe('My local models');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id);
    await createCustomProvider(config);
    expect((await getCustomProvider(config.id))?.name).toBe('Ollama');
  });
  it('renames only the stored name and preserves runtimes, models and credentials', async () => {
    mountDb();
    const harness = new IpcHarness();
    const config: CustomProviderConfig = { ...validConfig };
    const deps = makeDeps({ listProviders: async () => [{ id: config.id, source: 'user' } as ProviderView],
      currentOwnerSession: () => ({ dataOwnerId: 'owner-a', generation: 1 }) });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const before = await getCustomProvider(config.id);
    vi.mocked(deps.oauthCancel).mockClear();
    await harness.invoke(MAKER_INVOKE.PROVIDER_PRESENTATION_SET, { providerId: config.id, action: 'rename', name: 'Work account', dataOwnerId: 'owner-a', ownerGeneration: 1 });
    expect(await getCustomProvider(config.id)).toEqual({ ...before, name: 'Work account' });
    expect(deps.oauthCancel).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
  });

  it.each([MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT])('requires busy Host confirmation before %s changes credentials', async (channel) => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => ['busy-task'],
      hasAppliedCodexCustomProviderImageGeneration: () => true,
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('disconnect-image-provider');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { codex: 'fixture-key' });
    vi.mocked(deps.prepareCodexCustomProviderHostChange!).mockClear();
    vi.mocked(deps.oauthCancel).mockClear();
    vi.mocked(deps.removeCustomProviderKey).mockClear();
    await expect(harness.invoke(channel, config.id, undefined, { source: 'manual-settings' })).resolves.toEqual({
      ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1,
    });
    expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
    expect(deps.oauthCancel).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
    expect(await getCustomProvider(config.id)).not.toBeNull();
    await expect(harness.invoke(channel, config.id, undefined, {
      source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt',
    })).resolves.toEqual({ ok: true });
    expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledOnce();
  });

  it.each([MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT])('reports committed %s and broadcasts despite catalog refresh failure', async (channel) => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({
      beginRouteMutation: beginProviderRouteMutation,
      hasAppliedCodexCustomProviderImageGeneration: () => true,
    });
    registerProviderHandlers(harness, deps);
    const config = imageProviderConfig('committed-catalog-failure');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { codex: 'fixture-key' });
    const oldRevision = getProviderRouteCredentialRevision(config.id);
    vi.mocked(deps.refreshCatalog).mockRejectedValueOnce(new Error('catalog refresh failed'));
    vi.mocked(deps.broadcastChanged).mockClear();
    vi.mocked(deps.finalizeCodexCustomProviderHostChange!).mockClear();

    await expect(harness.invoke(channel, config.id)).resolves.toEqual({ ok: true });
    expect(getProviderRouteCredentialRevision(config.id)).not.toBe(oldRevision);
    expect(deps.broadcastChanged).toHaveBeenCalledOnce();
    expect(deps.finalizeCodexCustomProviderHostChange).toHaveBeenCalledOnce();
    if (channel === MAKER_INVOKE.PROVIDER_CUSTOM_DELETE) {
      expect(await getCustomProvider(config.id)).toBeNull();
    } else {
      expect(await getCustomProvider(config.id)).not.toBeNull();
    }
    if (channel === MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT) {
      expect(deps.oauthLogout).toHaveBeenCalledWith(config.id);
    } else {
      expect(deps.removeCustomProviderKey).toHaveBeenCalledWith(config.id, 'codex');
    }
  });

  it('disconnects all API runtime credentials while retaining connection configuration', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig, { codex: 'fixture-key' });
    const before = await getCustomProvider(validConfig.id);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, validConfig.id);
    expect(await getCustomProvider(validConfig.id)).toEqual(before);
    for (const agent of ['claude-code', 'codex', 'pi']) {
      expect(deps.removeCustomProviderKey).toHaveBeenCalledWith(validConfig.id, agent);
      expect(deps.removeCustomProviderHeaders).toHaveBeenCalledWith(validConfig.id, agent);
    }
    expect(deps.oauthLogout).not.toHaveBeenCalled();
  });

  it.each([MAKER_INVOKE.PROVIDER_CUSTOM_DISCONNECT, MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, MAKER_INVOKE.PROVIDER_OAUTH_LOGOUT])('rejects stale confirmation owner before %s mutates anything', async (channel) => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps({ currentOwnerSession: () => ({ dataOwnerId: 'owner-b', generation: 2 }) });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    const before = await getCustomProvider(validConfig.id);
    await expect(harness.invoke(channel, validConfig.id, { dataOwnerId: 'owner-a', ownerGeneration: 1 }, { source: 'manual-settings', codexImageGenerationRestartPolicy: 'interrupt' })).rejects.toThrow('active account changed');
    expect(await getCustomProvider(validConfig.id)).toEqual(before);
    expect(deps.oauthLogout).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
  });
});


it.each(['anthropic-messages', 'openai-responses', 'openai-chat', 'google-generative-ai'])('preserves %s discovery through the Claude IPC entry', async wireProtocol => {
  const harness = new IpcHarness();
  const fetchModels = vi.fn(async () => ({ ok: true as const, models: [] }));
  registerProviderHandlers(harness, makeDeps({ fetchModels }));
  await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
    agent: 'claude-code', wireProtocol, baseUrl: 'https://supplier.example/v1', authMethod: 'apiKey', apiKey: 'fixture-key',
  });
  expect(fetchModels).toHaveBeenCalledWith(expect.objectContaining({ wireProtocol, agent: 'claude-code' }));
});


it('preserves the actual Vertex API through the probe IPC and rejects unknown SDK names', async () => {
  const harness = new IpcHarness();
  const deps = makeDeps();
  registerProviderHandlers(harness, deps);
  const spec = { agent: 'pi', baseUrl: 'https://us-central1-aiplatform.googleapis.com',
    modelId: 'gemini-fixture', authMethod: 'apiKey', apiKey: 'fixture-key',
    wireProtocol: 'google-generative-ai', api: 'google-vertex', catalogPresetId: 'google-vertex' };
  await harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, { kind: 'adhoc', spec });
  expect(deps.testConnection).toHaveBeenCalledWith({ kind: 'adhoc', spec: expect.objectContaining(spec) });
  await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION,
    { kind: 'adhoc', spec: { ...spec, api: 'invented-sdk' } })).rejects.toThrow(/INVALID_PARAMS/);
  expect(deps.testConnection).toHaveBeenCalledOnce();
});

describe('provider detection drafts', () => {
  const input = { requestId: 'draft-1', agent: 'pi', authMethod: 'apiKey', baseUrl: 'https://relay.example/v1', apiKey: 'fake-test-key' };
  it('rejects untrusted senders and invalid inputs before dispatch', async () => {
    const harness = new IpcHarness();
    const detectProvider = vi.fn();
    const guard = vi.fn<() => void>(() => { throwIpcError('PERMISSION_DENIED', 'untrusted'); });
    registerProviderHandlers(harness, makeDeps({ detectProvider, assertTrustedSender: guard }));
    await expect(harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, input)).rejects.toThrow(/PERMISSION_DENIED/);
    guard.mockImplementation(() => undefined);
    for (const invalid of [{ ...input, requestId: '../other' }, { ...input, savedProviderId: 'saved' }, { ...input, baseUrl: 'file:///tmp/key' }, { ...input, headers: { bad: 1 } }]) {
      await expect(harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, invalid)).rejects.toThrow(/INVALID_PARAMS/);
    }
    expect(detectProvider).not.toHaveBeenCalled();
  });
  it('discards a replaced result without deleting the newer detection operation', async () => {
    const harness = new IpcHarness();
    const pending: { signal: AbortSignal; finish: (value: any) => void }[] = [];
    registerProviderHandlers(harness, makeDeps({ detectProvider: (_spec, signal) => new Promise(resolve => {
      pending.push({ signal, finish: resolve });
    }) }));
    const first = harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, input);
    const second = harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, { ...input, requestId: 'draft-2' });
    expect(pending[0].signal.aborted).toBe(true);
    pending[0].finish({ candidates: ['sub2api'], reason: 'matched' });
    expect(await first).toEqual({ candidates: [], reason: 'insufficient_evidence' });
    await harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, { requestId: 'draft-1', cancel: true });
    expect(pending[1].signal.aborted).toBe(false);
    await harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, { requestId: 'draft-2', cancel: true });
    expect(pending[1].signal.aborted).toBe(true);
    pending[1].finish({ candidates: ['litellm'], reason: 'matched' });
    expect(await second).toEqual({ candidates: [], reason: 'insufficient_evidence' });
  });
  it('isolates cancellations by sender and request, and cancels destroyed windows', async () => {
    const harness = new IpcHarness();
    const signals: AbortSignal[] = [];
    registerProviderHandlers(harness, makeDeps({ detectProvider: async (_spec, signal) => {
      signals.push(signal);
      await new Promise<void>(resolve => signal.addEventListener('abort', () => resolve(), { once: true }));
      return { candidates: [], reason: 'insufficient_evidence' };
    } }));
    const first = harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, input);
    const second = harness.invokeFrom(2, MAKER_INVOKE.PROVIDER_DETECT, input);
    await harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, { requestId: 'old-draft', cancel: true });
    expect(signals.map(s => s.aborted)).toEqual([false, false]);
    await harness.invokeFrom(1, MAKER_INVOKE.PROVIDER_DETECT, { requestId: 'draft-1', cancel: true });
    expect(signals.map(s => s.aborted)).toEqual([true, false]);
    harness.destroySender(2);
    await Promise.all([first, second]);
    expect(signals[1].aborted).toBe(true);
  });
});

describe('one-click protocol test ownership', () => {
  const request = { kind: 'adhoc', requestId: 'probe-test', strategy: 'auto', spec: {
    agent: 'pi', authMethod: 'apiKey', baseUrl: 'https://relay.example/v1', modelId: 'test', apiKey: 'fake-key',
  } };
  it('forwards the automatic strategy and cancels only the owning renderer operation', async () => {
    const harness = new IpcHarness();
    let signal!: AbortSignal;
    let finish!: (result: { ok: boolean; latencyMs: number }) => void;
    const testConnection = vi.fn((_input: unknown, current?: AbortSignal) => { signal = current!; return new Promise<{ ok: boolean; latencyMs: number }>(resolve => { finish = resolve; }); });
    registerProviderHandlers(harness, makeDeps({ testConnection }));
    const pending = harness.invokeFrom(7, MAKER_INVOKE.PROVIDER_TEST_CONNECTION, request);
    await harness.invokeFrom(8, MAKER_INVOKE.PROVIDER_TEST_CONNECTION, { kind: 'cancel', requestId: request.requestId });
    expect(signal.aborted).toBe(false);
    await expect(harness.invokeFrom(7, MAKER_INVOKE.PROVIDER_TEST_CONNECTION, request)).rejects.toThrow(/PRECONDITION_FAILED/);
    await harness.invokeFrom(7, MAKER_INVOKE.PROVIDER_TEST_CONNECTION, { kind: 'cancel', requestId: request.requestId });
    expect(signal.aborted).toBe(true);
    finish({ ok: true, latencyMs: 1 });
    expect(await pending).toMatchObject({ ok: false, decision: 'cancelled' });
    expect(testConnection).toHaveBeenCalledOnce();
    expect(testConnection.mock.calls[0][0]).toMatchObject(request);
  });
  it.each([
    { ...request, spec: { ...request.spec, agent: 'codex' } },
    { ...request, spec: { ...request.spec, catalogPresetId: 'google-gemini-api' } },
    { ...request, spec: { ...request.spec, api: 'google-vertex' } },
    { ...request, spec: { ...request.spec, baseUrl: 'https://user:pass@relay.example/v1' } },
    { ...request, requestId: '../bad' },
  ])('rejects unsupported strategy or credential binding before executing', async input => {
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    await expect(harness.invokeFrom(7, MAKER_INVOKE.PROVIDER_TEST_CONNECTION, input)).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.testConnection).not.toHaveBeenCalled();
  });
  it('aborts the operation when its renderer is destroyed', async () => {
    const harness = new IpcHarness();
    let signal!: AbortSignal;
    const testConnection = vi.fn((_input: unknown, current?: AbortSignal) => {
      signal = current!;
      return new Promise<{ ok: boolean; latencyMs: number }>(resolve => current!.addEventListener('abort', () => resolve({ ok: false, latencyMs: 0 }), { once: true }));
    });
    registerProviderHandlers(harness, makeDeps({ testConnection }));
    const pending = harness.invokeFrom(7, MAKER_INVOKE.PROVIDER_TEST_CONNECTION, request);
    harness.destroySender(7);
    expect(signal.aborted).toBe(true);
    expect(await pending).toMatchObject({ decision: 'cancelled' });
  });
});

describe('manual refresh speech references through the real provider update handler', () => {
  it.each([true, false])('gates reference-only Responses changes before saving (busy=%s)', async busy => {
    mountDb();
    const harness = new IpcHarness();
    const config = imageProviderConfig('refresh-image-speech', {
      baseUrl: 'https://api.openai.com/v1',
      models: [{ id: 'chat-model', name: 'My chat', defaultEnabled: false }],
    });
    let busyIds: string[] = [];
    const deps = makeDeps({
      listBusyLocalCodexSessionIds: () => busyIds,
      listProviders: async () => [{ ...buildUserProvider((await getCustomProvider(config.id))!), connected: true }],
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const before = (await getCustomProvider(config.id))!;
    vi.mocked(deps.prepareCodexCustomProviderHostChange!).mockClear().mockImplementation(async () => {
      expect((await getCustomProvider(config.id))!.runtimes).toEqual(before.runtimes);
    });
    vi.mocked(deps.finalizeCodexCustomProviderHostChange!).mockClear();
    vi.mocked(deps.storeCustomProviderKey).mockClear();
    vi.mocked(deps.refreshCatalog).mockClear();
    busyIds = busy ? ['local-codex-running'] : [];
    const options = { source: 'manual-settings', speechReferenceRefreshAgents: ['codex'] };
    const first = await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, before, {}, options);
    if (busy) {
      expect(first).toEqual({ ok: false, confirmationRequired: 'codex-image-generation-reload', busyCount: 1 });
      expect((await getCustomProvider(config.id))!.runtimes).toEqual(before.runtimes);
      expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
      expect(deps.finalizeCodexCustomProviderHostChange).not.toHaveBeenCalled();
      expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
      expect(deps.refreshCatalog).not.toHaveBeenCalled();
      expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, before, {}, {
        ...options, codexImageGenerationRestartPolicy: 'interrupt',
      })).toEqual({ ok: true, speechReferenceAdded: true });
    } else {
      expect(first).toEqual({ ok: true, speechReferenceAdded: true });
    }
    const saved = (await getCustomProvider(config.id))!;
    expect(saved.runtimes.codex!.models).toEqual([
      before.runtimes.codex!.models[0],
      expect.objectContaining({ id: 'gpt-4o-mini-tts', defaultEnabled: true }),
    ]);
    expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledOnce();
    expect(deps.finalizeCodexCustomProviderHostChange).toHaveBeenCalledOnce();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, saved, {}, options)).toEqual({ ok: true });
    expect((await getCustomProvider(config.id))!.runtimes).toEqual(saved.runtimes);
    expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledOnce();
  });

  it.each([
    'new', 'new-pi', 'hidden', 'hidden-pi', 'transcription', 'discovery-other',
    'user-other', 'missing', 'reference-other', 'failed-target', 'disabled', 'oauth', 'proxy',
    'registry-other', 'registry-transcription',
  ] as const)('preserves effective classification and saved settings: %s', async kind => {
    mountDb();
    const harness = new IpcHarness();
    const id = kind === 'reference-other' ? 'speech-2.8-turbo' : 'server-only-audio';
    const registryMode = kind === 'transcription' ? 'audio_transcription' : 'audio_speech';
    const modelRegistry: ModelRegistry = {
      ...BUNDLED_CATALOG.modelRegistry!,
      baseModels: [...BUNDLED_CATALOG.modelRegistry!.baseModels!,
        { id: 'server-only-audio', aliases: [], defaults: { mode: registryMode } }],
    };
    if (kind === 'registry-other' || kind === 'registry-transcription') {
      modelRegistry.baseModels = modelRegistry.baseModels!.map(model =>
        model.aliases.includes('speech-2.8-turbo') ? { ...model, defaults: { ...model.defaults,
          mode: kind === 'registry-other' ? 'other' : 'audio_transcription' } } : model);
    }
    const config: CustomProviderConfig = { id: 'refresh-speech', name: 'My connection', runtimes: {
      codex: { baseUrl: kind === 'proxy' ? 'https://proxy.example/v1' : 'https://api.minimax.io/v1',
        wireProtocol: 'openai-chat', models: [{ id: 'MiniMax-M3', name: 'My chat', defaultEnabled: false }] },
    } };
    const agent = kind === 'new-pi' || kind === 'hidden-pi' ? 'pi' : 'codex';
    if (agent === 'pi') config.runtimes.pi = {
      baseUrl: 'https://api.minimax.io/anthropic', wireProtocol: 'anthropic-messages', models: [],
    };
    if (kind === 'hidden' || kind === 'hidden-pi' || kind === 'user-other') {
      config.runtimes[agent]!.models.push({ id, name: 'My saved audio', defaultEnabled: false,
        ...(kind === 'user-other' ? { mode: 'other' as const } : {}) });
    }
    const discovered: DiscoveredModel[] = ['missing', 'failed-target', 'disabled', 'oauth', 'proxy',
      'registry-other', 'registry-transcription'].includes(kind)
      ? [{ id: 'MiniMax-M3', name: 'Upstream chat' }]
      : [{ id, name: 'Discovered audio', ...(['discovery-other', 'reference-other'].includes(kind)
        ? { discoveredMetadata: { mode: 'other' as const } } : {}) }];
    const deps = makeDeps({
      getModelCatalog: () => ({ modelRegistry }),
      fetchModels: vi.fn(async () => ({ ok: true as const, models: discovered })),
      listProviders: async () => {
        const current = (await getCustomProvider(config.id))!;
        const provider: ProviderView = { ...buildUserProvider(current, { modelRegistry }), connected: true };
        if (kind === 'disabled') provider.routing.codex!.disabled = true;
        if (kind === 'oauth') provider.auth = { method: 'oauth' };
        return [provider];
      },
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    vi.mocked(deps.storeCustomProviderKey).mockClear();
    const fetched = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent, baseUrl: config.runtimes[agent]!.baseUrl, authMethod: 'apiKey', savedProviderId: config.id,
    }) as { ok: true; models: DiscoveredModel[] };
    const merged = structuredClone(config);
    merged.runtimes[agent]!.models = mergeDiscoveredRuntimeModels(merged.runtimes[agent]!.models, fetched.models);
    const options = { speechReferenceRefreshAgents: kind === 'failed-target' ? ['pi'] : ['codex', 'pi'] };
    const shouldAdd = ['transcription', 'discovery-other', 'user-other', 'missing'].includes(kind);
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, merged, {}, options))
      .toEqual({ ok: true, ...(shouldAdd ? { speechReferenceAdded: true } : {}) });
    const saved = (await getCustomProvider(config.id))!;
    const expected = structuredClone(merged);
    if (shouldAdd) expected.runtimes.codex!.models.push({
      id: 'speech-2.8-turbo', name: 'MiniMax Speech 2.8 Turbo', defaultEnabled: true,
    });
    expect(saved.runtimes).toEqual(expected.runtimes);
    expect(saved.name).toBe(config.name);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    const speechIds = buildUserProvider(saved, { modelRegistry }).audioModels
      ?.filter(model => model.mode === 'audio_speech').map(model => model.id) ?? [];
    expect(speechIds).toEqual(shouldAdd ? ['speech-2.8-turbo']
      : ['new', 'new-pi', 'hidden', 'hidden-pi'].includes(kind) ? [id] : []);
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, saved, {}, options)).toEqual({ ok: true });
    expect((await getCustomProvider(config.id))!.runtimes).toEqual(saved.runtimes);
  });

  it('rejects invalid refresh routes and incompatible append options before saving', async () => {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps());
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    for (const agents of [[], ['unknown'], ['codex', 'codex'], 'codex']) {
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, validConfig, {},
        { speechReferenceRefreshAgents: agents })).rejects.toThrow(/INVALID_PARAMS/);
    }
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, validConfig, {},
      { speechReferenceRefreshAgents: ['codex'], appendSpeechModelsOnly: true })).rejects.toThrow(/INVALID_PARAMS/);
    expect((await getCustomProvider(validConfig.id))!.runtimes).toEqual(validConfig.runtimes);
  });

  it('does not save after the owner changes during the current provider lookup', async () => {
    mountDb();
    const harness = new IpcHarness();
    const owner = { dataOwnerId: 'owner-a', generation: 1 };
    const deps = makeDeps({
      currentOwnerSession: () => ({ ...owner }),
      listProviders: async () => {
        owner.generation += 2;
        return [{ ...buildUserProvider(validConfig), connected: true }];
      },
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { ...validConfig, name: 'Stale refresh' }, {}, { speechReferenceRefreshAgents: ['codex'] }))
      .rejects.toThrow(/INTERNAL/);
    expect((await getCustomProvider(validConfig.id))!.name).toBe(validConfig.name);
  });
});

describe('speech additions through the real provider update handler', () => {
  it('merges into the latest connection, preserving settings, credentials, duplicate IDs and another connection', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    const config: CustomProviderConfig = { id: 'speech-a', name: 'Renamed while dialog open', runtimes: {
      codex: { baseUrl: 'https://api.minimax.io/v1', wireProtocol: 'openai-chat', models: [
        { id: 'MiniMax-M3', name: 'My chat', defaultEnabled: false },
        { id: 'speech-2.8-hd', name: 'My voice', mode: 'audio_speech', defaultEnabled: false },
      ] },
      pi: { baseUrl: 'https://api.minimax.io/anthropic', wireProtocol: 'anthropic-messages', models: [{ id: 'MiniMax-M3', name: 'Pi chat' }] },
    } };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, { ...config, id: 'speech-b' });
    vi.mocked(deps.storeCustomProviderKey).mockClear();
    vi.mocked(deps.removeCustomProviderKey).mockClear();
    const result = await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      ...config, name: 'Stale name', runtimes: { codex: { ...config.runtimes.codex, models: [
        { id: 'speech-2.8-turbo', name: 'Speech 2.8 Turbo' },
        { id: 'speech-2.8-hd', name: 'Overwrite attempt', mode: 'audio_speech' },
      ] } },
    }, {}, { appendSpeechModelsOnly: true });
    expect(result).toEqual({ ok: true });
    const saved = await getCustomProvider(config.id);
    expect(saved?.name).toBe(config.name);
    expect(saved?.runtimes.pi).toEqual(config.runtimes.pi);
    expect(saved?.runtimes.codex?.models).toEqual([...config.runtimes.codex!.models, { id: 'speech-2.8-turbo', name: 'Speech 2.8 Turbo' }]);
    expect((await getCustomProvider('speech-b'))?.runtimes).toEqual(config.runtimes);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
  });
  it('rejects stale endpoints and attempts to replace credentials without changing membership', async () => {
    mountDb();
    const harness = new IpcHarness();
    const deps = makeDeps();
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
    const request = { ...validConfig, runtimes: { codex: { ...validConfig.runtimes.codex, models: [{ id: 'speech-2.8-turbo', name: 'Speech' }] } } };
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, { codex: 'fake-replacement' }, { appendSpeechModelsOnly: true })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...request, runtimes: { codex: { ...request.runtimes.codex, baseUrl: 'https://changed.example/v1' } } }, {}, { appendSpeechModelsOnly: true })).rejects.toThrow(/INVALID_PARAMS/);
    expect((await getCustomProvider(validConfig.id))?.runtimes).toEqual(validConfig.runtimes);
  });
});

it('appends realtime through the production model mutation queue without changing chat models, keys or other options', async () => {
  mountDb();
  const harness = new IpcHarness();
  const deps = makeDeps();
  registerProviderHandlers(harness, deps);
  await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, validConfig);
  const realtime = { id: 'my-native-model', name: 'Realtime', mode: 'realtime' as const, modalities: { input: ['audio', 'text'], output: ['audio', 'text'] } };
  const request = { ...validConfig, runtimes: { codex: { ...validConfig.runtimes.codex!, models: [realtime] } } };
  await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, {}, { appendRealtimeModelsOnly: true })).resolves.toEqual({ ok: true });
  expect((await getCustomProvider(validConfig.id))?.runtimes.codex?.models).toEqual([...validConfig.runtimes.codex!.models, realtime]);
  await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, {}, { appendRealtimeModelsOnly: true, appendSpeechModelsOnly: true })).rejects.toThrow(/INVALID_PARAMS/);
  await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, {}, {
    appendRealtimeModelsOnly: true, removeWithdrawnModels: [{ agent: 'codex', modelId: 'existing' }],
  })).rejects.toThrow(/INVALID_PARAMS/);
  await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, { codex: 'replacement' }, { appendRealtimeModelsOnly: true })).rejects.toThrow(/INVALID_PARAMS/);
});

it('speech additions accept an unchanged projected default protocol and preserve its declaration', async () => {
  mountDb();
  const harness = new IpcHarness();
  registerProviderHandlers(harness, makeDeps());
  const config: CustomProviderConfig = { id: 'legacy-speech', name: 'Legacy', runtimes: {
    codex: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-responses', models: [{ id: 'gpt-5.4', name: 'Chat' }] },
    pi: { baseUrl: 'https://api.openai.com/v1', wireProtocol: 'openai-chat', models: [{ id: 'tts-1', name: 'Already added', defaultEnabled: false }] },
  } };
  await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
  await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, runtimes: {
    codex: { baseUrl: config.runtimes.codex!.baseUrl, models: [{ id: 'gpt-4o-mini-tts', name: 'Speech' }, { id: 'tts-1', name: 'Duplicate' }] },
  } }, {}, { appendSpeechModelsOnly: true })).resolves.toEqual({ ok: true });
  const stored = await getCustomProvider(config.id);
  expect(stored?.runtimes.codex?.wireProtocol).toBe('openai-responses');
  expect(stored?.runtimes.codex?.models.map(model => model.id)).toEqual(['gpt-5.4', 'gpt-4o-mini-tts']);
  expect(stored?.runtimes.pi).toEqual(config.runtimes.pi);
});

it.each([undefined, 'https://api.minimax.io/v1/old-models'])(
  'appends speech against the current preset while preserving stored modelsUrl %s',
  async (modelsUrl) => {
    mountDb();
    const harness = new IpcHarness();
    const config: CustomProviderConfig = { id: 'preset-speech', name: 'My MiniMax', runtimes: {
      codex: { catalogPresetId: 'minimax-api', baseUrl: 'https://api.minimax.io/v1',
        modelsUrl, models: [{ id: 'MiniMax-M3', name: 'My chat' }] },
    } };
    const presets: ProviderPreset[] = [{ id: 'minimax-api', name: 'MiniMax API', runtimes: {
      codex: { baseUrl: 'https://api.minimax.io/v1', modelsUrl: 'https://api.minimax.io/v1/current-models', models: [] },
    } }];
    const deps = makeDeps({ listPresets: () => presets });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    const projected = buildUserProvider(config, { presets });
    const request = providerViewToCustomProviderConfig({ ...projected, connected: true } as ProviderView);
    request.runtimes.codex!.models = [{ id: 'speech-2.8-turbo', name: 'Speech' }];
    expect(request.runtimes.codex!.modelsUrl).toBe(presets[0].runtimes.codex!.modelsUrl);
    const stale = structuredClone(request);
    stale.runtimes.codex!.modelsUrl = 'https://api.minimax.io/v1/stale-models';
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, stale, {}, { appendSpeechModelsOnly: true })).rejects.toThrow(/INVALID_PARAMS/);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, {}, { appendSpeechModelsOnly: true })).resolves.toEqual({ ok: true });
    expect((await getCustomProvider(config.id))?.runtimes.codex).toEqual({
      ...config.runtimes.codex, models: [...config.runtimes.codex!.models, ...request.runtimes.codex!.models],
    });
    expect(deps.removeCustomProviderKey).not.toHaveBeenCalled();
  },
);

describe('Magpie discovery source lifecycle through real IPC and persistence', () => {
  const configFor = (): CustomProviderConfig => ({ id: 'magpie-ipc', name: 'Magpie', auth: { method: 'none' },
    runtimes: { pi: { baseUrl: 'http://127.0.0.1:3425/v1', wireProtocol: 'openai-chat',
      models: [{ id: 'a/gpt-5.5', name: 'GPT', opaqueModelId: true,
        discoveredSource: { kind: 'magpie', providerId: 'Old' } }] } } });
  const inputFor = (config: CustomProviderConfig) => ({ agent: 'pi', savedProviderId: config.id,
    baseUrl: config.runtimes.pi!.baseUrl, authMethod: 'none', wireProtocol: 'openai-chat' });

  it.each([
    ['anthropic-messages', true, true],
    ['anthropic-messages', false, true],
    ['anthropic-messages', true, false],
    ['openai-responses', true, true],
  ] as const)('saves Pi protocol %s with rediscovery=%s and Magpie=%s', async (wireProtocol, rediscover, magpie) => {
    mountDb();
    const config = configFor();
    config.runtimes.pi!.models = [{ id: 'a/gpt-5.5', name: 'GPT' }];
    await createCustomProvider(config);
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ beginRouteMutation: beginProviderRouteMutation,
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: spec => fetchProviderModels(spec, async () => new Response(JSON.stringify({ data: [{
        id: 'a/gpt-5.5', display_name: 'GPT',
        ...(magpie ? { owned_by: 'A', magpie_label: 'GPT · Supplier A' } : {}),
      }] }))),
    }));
    const save = async (current: CustomProviderConfig, protocol: typeof wireProtocol | 'openai-chat', refresh: boolean) => {
      const runtime = current.runtimes.pi!;
      const discovered = refresh
        ? (await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
          ...inputFor(current), wireProtocol: protocol,
        }) as { models: DiscoveredModel[] }).models
        : undefined;
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...current, runtimes: { pi: {
        ...runtime, wireProtocol: protocol,
        models: discovered ? mergeDiscoveredRuntimeModels(runtime.models, discovered) : runtime.models,
      } } });
      return (await getCustomProvider(current.id))!;
    };
    const checkModel = (saved: CustomProviderConfig, api: string, hasSource: boolean, affinity: boolean) => {
      const provider = buildUserProvider(saved, BUNDLED_CATALOG);
      expect(saved.runtimes.pi!.models[0].discoveredSource?.kind).toBe(hasSource ? 'magpie' : undefined);
      expect(provider.routing.pi?.usagePresetId).toBe(hasSource ? 'magpie' : undefined);
      const native = buildPiNativeProvidersFromConfigs([saved], () => null, undefined, undefined,
        { ...BUNDLED_CATALOG, providers: [provider] }).providers[0];
      const model = native.models[0];
      expect(model.api ?? native.api).toBe(api);
      if (api === 'openai-completions') expect(model.compat?.supportsDeveloperRole).toBe(false);
      expect(model.compat?.sendSessionAffinityHeaders).toBe(affinity ? true : undefined);
      return { native, model };
    };
    const chat = await save(config, 'openai-chat', true);
    checkModel(chat, 'openai-completions', magpie, magpie);
    const switched = await save(chat, wireProtocol, rediscover);
    const usesAffinity = magpie && rediscover && wireProtocol === 'anthropic-messages';
    const { native, model } = checkModel(switched, wireProtocol, magpie && rediscover, usesAffinity);
    if (usesAffinity) {
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, _init) => new Response('{}', { status: 400 }));
      for (const text of ['first turn', 'second turn']) {
        await streamPiMessages({
          ...model, name: model.name!, api: 'anthropic-messages', provider: native.id,
          baseUrl: model.baseUrl ?? native.baseUrl!, reasoning: model.reasoning ?? false,
          input: model.input ?? ['text'], contextWindow: 100_000, maxTokens: 1024,
          cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        }, { messages: [{ role: 'user', content: text, timestamp: 0 }] },
        { apiKey: 'fixture', sessionId: 'fixture-session', fetch }).result();
      }
      expect(fetch).toHaveBeenCalledTimes(2);
      for (const [url, init] of fetch.mock.calls) {
        const request = new Request(url, init);
        expect(new URL(request.url).pathname).toBe('/v1/messages');
        expect(request.headers.get('x-session-affinity')).toBe('fixture-session');
      }
    }
  });

  async function credentialDiscovery(kind: 'key' | 'header', extraHeader = false) {
    mountDb();
    const config = { ...configFor(), auth: { method: 'apiKey' as const } };
    await createCustomProvider(config);
    const { fetchProviderModels } = await import('../../maker-host/provider-model-fetch');
    let savedKey: string | null = kind === 'key' ? 'fixture-old-key' : null;
    let savedHeaders: Record<string, string> | null = kind === 'header'
      ? { 'X-Account': 'Old', ...(extraHeader ? { 'X-Old-Tenant': 'old-tenant' } : {}) } : null;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ beginRouteMutation: beginProviderRouteMutation,
      readCustomProviderKeyForMutation: () => savedKey,
      storeCustomProviderKey: (_id, _agent, value) => { savedKey = value; return true; },
      removeCustomProviderKey: () => { savedKey = null; return { success: true }; },
      readCustomProviderHeadersForMutation: () => savedHeaders,
      storeCustomProviderHeaders: (_id, _agent, value) => { savedHeaders = { ...value }; return true; },
      removeCustomProviderHeaders: () => { savedHeaders = null; return { success: true }; },
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: spec => fetchProviderModels(spec, async (_url, init) => {
        const headers = new Headers(init?.headers);
        const source = kind === 'key' ? (headers.get('authorization') === 'Bearer fixture-new-key' ? 'New' : 'Old')
          : headers.has('x-old-tenant') ? 'Old tenant' : headers.get('x-account')!;
        return new Response(JSON.stringify({ data: [{ id: 'a/gpt-5.5', display_name: 'GPT',
          owned_by: source, magpie_label: `GPT · ${source}` }] }));
      }),
    }));
    const keys = (identity: 'Old' | 'New') => kind === 'key' ? { pi: identity === 'New' ? 'fixture-new-key' : 'fixture-old-key' } : {};
    const configWith = (identity: 'Old' | 'New', models = config.runtimes.pi!.models): CustomProviderConfig => ({
      ...config, runtimes: { pi: { ...config.runtimes.pi!, models,
        ...(kind === 'header' ? { headers: { 'X-Account': identity } } : {}) } },
    });
    const fetchNew = () => harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      ...inputFor(config), authMethod: 'apiKey', ...(kind === 'key'
        ? { apiKey: 'fixture-new-key' } : { headers: { 'X-Account': 'New' } }),
    }) as Promise<{ ok: boolean; models: DiscoveredModel[] }>;
    const save = (identity: 'Old' | 'New', models = config.runtimes.pi!.models) =>
      harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, configWith(identity, models), keys(identity));
    return { config, fetchNew, save, credentials: () => ({ key: savedKey, headers: savedHeaders }) };
  }

  it.each(['key', 'header'] as const)('accepts current discovery and its replacement %s credentials in the same save', async kind => {
    const setup = await credentialDiscovery(kind);
    const fetched = await setup.fetchNew();
    expect(fetched.ok).toBe(true);
    expect(fetched.models[0].discoveredSource?.providerId).toBe('New');
    const models = mergeDiscoveredRuntimeModels(setup.config.runtimes.pi!.models, fetched.models);
    await setup.save('New', models);
    expect((await getCustomProvider(setup.config.id))!.runtimes.pi!.models[0].discoveredSource?.providerId).toBe('New');
    expect(setup.credentials()).toEqual(kind === 'key'
      ? { key: 'fixture-new-key', headers: null } : { key: null, headers: { 'X-Account': 'New' } });
  });

  it.each(['key', 'header'] as const)('rejects a once-matching %s receipt after credential edits including ABA', async kind => {
    const setup = await credentialDiscovery(kind);
    const fetched = await setup.fetchNew();
    const models = mergeDiscoveredRuntimeModels(setup.config.runtimes.pi!.models, fetched.models);
    await setup.save('New');
    expect((await getCustomProvider(setup.config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
    await setup.save('Old');
    await setup.save('New', models);
    expect((await getCustomProvider(setup.config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });

  it('rejects a receipt whose old merged header is absent from the replacement header map', async () => {
    const setup = await credentialDiscovery('header', true);
    const fetched = await setup.fetchNew();
    expect(fetched.models[0].discoveredSource?.providerId).toBe('Old tenant');
    await setup.save('New', mergeDiscoveredRuntimeModels(setup.config.runtimes.pi!.models, fetched.models));
    expect(setup.credentials().headers).toEqual({ 'X-Account': 'New' });
    expect((await getCustomProvider(setup.config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });

  it('keeps a source on unchanged-context failure but clears it on a key replacement', async () => {
    mountDb();
    const config = { ...configFor(), auth: { method: 'apiKey' as const } };
    await createCustomProvider(config);
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: () => 'fixture-original-key',
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: async () => ({ ok: false, code: 'UNKNOWN' }),
    }));
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, { ...inputFor(config), authMethod: 'apiKey' })).toMatchObject({ ok: false });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config);
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource?.providerId).toBe('Old');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config, { pi: 'fixture-replacement-key' });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });

  it('does not attach discovery under an unsaved API key to the saved connection', async () => {
    mountDb();
    const config = { ...configFor(), auth: { method: 'apiKey' as const } };
    await createCustomProvider(config);
    const { fetchProviderModels } = await import('../../maker-host/provider-model-fetch');
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: () => 'fixture-original-key',
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: spec => fetchProviderModels(spec, async () => new Response(JSON.stringify({ data: [{
        id: 'a/gpt-5.5', display_name: 'GPT', owned_by: 'WrongAccount', magpie_label: 'GPT · Wrong account',
      }] }))),
    }));
    const fetched = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      ...inputFor(config), authMethod: 'apiKey', apiKey: 'fixture-unsaved-key',
    }) as { models: DiscoveredModel[] };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, runtimes: { pi: {
      ...config.runtimes.pi!, models: mergeDiscoveredRuntimeModels(config.runtimes.pi!.models, fetched.models),
    } } });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource?.providerId).toBe('Old');
  });

  it.each([
    { modelsUrl: undefined, fallback: true },
    { modelsUrl: 'https://relay.example/v1/models?client_version=0.147.0', fallback: true },
    { modelsUrl: 'https://relay.example/v1/models?client_version=0.147.0', fallback: false },
  ])('keeps the discovered source after refreshing a saved Sub2API manifest ($modelsUrl, fallback=$fallback)', async ({ modelsUrl, fallback }) => {
    mountDb();
    const config: CustomProviderConfig = { id: 'codex-fallback-source', name: 'Gateway',
      auth: { method: 'apiKey' },
      runtimes: { codex: { baseUrl: 'https://relay.example/v1', wireProtocol: 'openai-responses',
        modelsUrl, catalogPresetId: 'sub2api',
        models: [{ id: 'vendor/gpt-6.1-sol-oneai', name: 'GPT', opaqueModelId: true }] } } };
    await createCustomProvider(config);
    const { fetchProviderModels } = await import('../../maker-host/provider-model-fetch');
    let calls = 0;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: () => 'fixture-key',
      readSavedProviderRoute: () => ({ ...config.runtimes.codex!, modelsUrl: modelsUrl ?? null }),
      fetchModels: spec => fetchProviderModels(spec, async url => {
        calls++;
        if (calls === 1) {
          expect(new URL(String(url)).searchParams.get('client_version')).toBe(codexPackage.version);
          if (fallback) return new Response('{}', { status: 404 });
        }
        return new Response(JSON.stringify({ data: [{ id: 'vendor/gpt-6.1-sol-oneai',
          display_name: 'GPT', owned_by: 'New account', magpie_label: 'GPT · New account' }] }));
      }),
    }));
    const fetched = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, {
      agent: 'codex', savedProviderId: config.id, baseUrl: config.runtimes.codex!.baseUrl,
      authMethod: 'apiKey', apiKey: 'fixture-key', wireProtocol: 'openai-responses', modelsUrl,
    }) as { ok: boolean; models: DiscoveredModel[] };
    expect(fetched.ok).toBe(true);
    expect(calls).toBe(fallback ? 2 : 1);
    expect(fetched.models[0].discoveredSource?.providerId).toBe('New account');
    const updated = structuredClone(config);
    updated.runtimes.codex!.models = mergeDiscoveredRuntimeModels(config.runtimes.codex!.models, fetched.models);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, updated, { codex: 'fixture-key' });
    expect((await getCustomProvider(config.id))!.runtimes.codex!.models[0].discoveredSource?.providerId)
      .toBe('New account');
  });

  it('rejects an OAuth source without a live discovery receipt', async () => {
    mountDb();
    const config: CustomProviderConfig = { id: 'oauth-forged-source', name: 'OAuth Gateway',
      auth: { method: 'oauth', oauth: { authorizeUrl: 'https://oauth.example/authorize',
        tokenUrl: 'https://oauth.example/token', clientId: 'fixture-client', scopes: 'openid' } },
      runtimes: { pi: { baseUrl: 'https://oauth.example/v1', wireProtocol: 'openai-chat',
        models: [{ id: 'vendor/gpt-6.1', name: 'GPT', opaqueModelId: true }] } } };
    await createCustomProvider(config);
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps());
    const forged = structuredClone(config);
    forged.runtimes.pi!.models[0].discoveredSource = {
      kind: 'magpie', providerId: 'Forged', label: 'Forged', snapshotId: 'deadbeef:deadbeef',
    };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, forged);
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });

  it('commits a current source and clears it on a successful response that omits source fields', async () => {
    mountDb();
    const config = configFor(); await createCustomProvider(config);
    const { fetchProviderModels } = await import('../../maker-host/provider-model-fetch');
    let withSource = true;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ beginRouteMutation: beginProviderRouteMutation,
      getModelCatalog: () => ({ ...BUNDLED_CATALOG, providers: [buildUserProvider(config)] }),
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: spec => fetchProviderModels(spec, async () => new Response(JSON.stringify({ data: [{
        id: 'a/gpt-5.5', display_name: 'GPT', ...(withSource ? { owned_by: 'A', magpie_label: 'GPT · Supplier A' } : {}),
      }] }))),
    }));
    const fetched = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, inputFor(config)) as { models: DiscoveredModel[] };
    let current = (await getCustomProvider(config.id))!;
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...current, runtimes: { pi: {
      ...current.runtimes.pi!, models: mergeDiscoveredRuntimeModels(current.runtimes.pi!.models, fetched.models),
    } } });
    current = (await getCustomProvider(config.id))!;
    expect(current.runtimes.pi!.models[0].discoveredSource?.providerId).toBe('A');
    withSource = false;
    const refreshed = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, inputFor(config)) as { models: DiscoveredModel[] };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...current, runtimes: { pi: {
      ...current.runtimes.pi!, models: mergeDiscoveredRuntimeModels(current.runtimes.pi!.models, refreshed.models),
    } } });
    const restored = (await getCustomProvider(config.id))!.runtimes.pi!.models[0];
    expect(restored.discoveredSource).toBeUndefined();
    expect(restored.opaqueModelId).toBe(true);
  });

  it('rejects an older request after a newer request completes', async () => {
    mountDb();
    const config = configFor(); await createCustomProvider(config);
    let resolveOld!: (value: { ok: boolean; models: DiscoveredModel[] }) => void;
    const old = new Promise<{ ok: boolean; models: DiscoveredModel[] }>(resolve => { resolveOld = resolve; });
    let request = 0;
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ beginRouteMutation: beginProviderRouteMutation,
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: () => ++request === 1 ? old : Promise.resolve({ ok: true, models: [] }),
    }));
    const earlier = harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, inputFor(config));
    expect(await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, inputFor(config))).toMatchObject({ ok: true });
    resolveOld({ ok: true, models: [] });
    expect(await earlier).toMatchObject({ ok: false, detail: 'model discovery context changed' });
  });

  it('does not revive a prior source after an endpoint edit and an ABA edit back', async () => {
    mountDb();
    const config = configFor(); await createCustomProvider(config);
    const { fetchProviderModels } = await import('../../maker-host/provider-model-fetch');
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ beginRouteMutation: beginProviderRouteMutation,
      readSavedProviderRoute: () => ({ baseUrl: config.runtimes.pi!.baseUrl, modelsUrl: null }),
      fetchModels: spec => fetchProviderModels(spec, async () => new Response(JSON.stringify({ data: [
        { id: 'a/gpt-5.5', display_name: 'GPT', owned_by: 'Stale', magpie_label: 'GPT · Stale' },
      ] }))),
    }));
    const stale = await harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, inputFor(config)) as { models: DiscoveredModel[] };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, runtimes: { pi: {
      ...config.runtimes.pi!, baseUrl: 'http://127.0.0.1:9999/v1',
    } } });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, config);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, runtimes: { pi: {
      ...config.runtimes.pi!, models: mergeDiscoveredRuntimeModels(config.runtimes.pi!.models, stale.models),
    } } });
    expect((await getCustomProvider(config.id))!.runtimes.pi!.models[0].discoveredSource).toBeUndefined();
  });
});

it('shares model actions with AI without making untrusted renderer writes valid', async () => {
  const harness = new IpcHarness();
  let contextLimit: number | null = null;
  const deps = makeDeps({
    assertTrustedSender: () => { throwIpcError('PERMISSION_DENIED', 'untrusted'); },
    listProviders: async () => [catalogView('custom', { pi: ['model'] })],
    currentOwnerSession: () => ({ dataOwnerId: 'test-user', generation: 1 }),
    readModelContextLimit: () => ({ limit: contextLimit, isCustomized: contextLimit !== null }),
    writeModelContextLimit: async (_targets, value) => { contextLimit = value; },
  });
  const actions = registerProviderHandlers(harness, deps);
  const target = { providerId: 'custom', agent: 'pi', modelId: 'model' };
  const owner = actions.owner();
  configureModelSettingsActions(actions);
  await manageAppModels({ operation: 'set', target: { ...target, agent: 'pi' }, change: { setting: 'contextLimit', value: 16000 } }, async () => {});
  expect(await actions.getContext(target)).toMatchObject({ limit: 16000, isCustomized: true });
  await expect(harness.invoke(MAKER_INVOKE.MODEL_CONTEXT_LIMIT_SET, target, 32000, owner)).rejects.toThrow('untrusted');
  expect(contextLimit).toBe(16000);
  await actions.resetContext(target, owner);
  expect(contextLimit).toBe(null);
});

describe('Agent API connection configuration', () => {
  const runtime = { baseUrl: 'https://example.test/v1', wireProtocol: 'openai-chat' as const,
    models: [{ id: 'm1', name: 'My model' }] };
  const create = { operation: 'connection' as const, change: { action: 'create' as const,
    name: 'Example', authMethod: 'apiKey' as const, runtimes: { pi: runtime } } };
  function setup(overrides: Partial<ProviderHandlerDeps> = {}) {
    mountDb();
    const deps = makeDeps({ currentOwnerSession: () => ({ dataOwnerId: 'test-user', generation: 1 }), ...overrides });
    configureModelSettingsActions(registerProviderHandlers(new IpcHarness(), deps));
    return deps;
  }
  it('configures Images through MCP without losing other connections or borrowing their credentials', async () => {
    let active: ReturnType<typeof buildUserProvider> | undefined;
    const deps = setup({ refreshCatalog: async () => {
      const [saved] = await listCustomProviders();
      active = saved ? buildUserProvider(saved) : undefined;
    } });
    const ask = vi.fn(async () => 'synthetic-key');
    const server = createXdtHelperMcpServer({ modelSettings: { call: (input, signal) =>
      manageAppModels(input, async () => {}, ask, signal) } },
    { agentKind: 'pi', workingDir: '/fixture', sessionId: 'media-settings-owner' });
    const client = new Client({ name: 'media-settings-test', version: '1' });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    const call = async (change: Record<string, unknown>) => {
      const result = await client.callTool({ name: 'call_tool', arguments: {
        name: 'configure_model_connection', args: { change },
      } });
      return JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    };
    try {
      const imageRuntime = { ...runtime, imageApi: 'openai-images',
        models: [{ id: 'image-model', mode: 'image_generation' }] };
      const created = await call({ action: 'create', name: 'Images', runtimes: {
        codex: { ...imageRuntime, wireProtocol: 'openai-responses', supportsImageGeneration: true },
        pi: { ...runtime, baseUrl: 'https://pi.example.test/v1', models: [{ id: 'image-model' }] },
      } });
      expect(created).toMatchObject({ ok: true, saved: true });
      const providerId = created.providerId as string;
      expect(await call({ action: 'read', providerId })).toMatchObject({ runtimes: {
        codex: { imageApi: 'openai-images', supportsImageGeneration: true,
          models: [{ id: 'image-model', mode: 'image_generation' }] },
      } });
      expect(active?.imageModels?.[0]?.sourceAgent).toBe('codex');
      expect(await call({ action: 'setModels', providerId, agent: 'pi',
        models: [{ id: 'image-model', mode: 'image_generation' }] })).toMatchObject({ saved: true });
      expect(active?.imageModels?.[0]?.sourceAgent).toBe('codex');
      ask.mockClear();
      vi.mocked(deps.storeCustomProviderKey).mockClear();
      expect(await call({ action: 'setRuntime', providerId, agent: 'pi',
        runtime: { ...imageRuntime, baseUrl: 'https://pi.example.test/v1' } })).toMatchObject({ saved: true });
      expect(ask).not.toHaveBeenCalled();
      expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
      const readback = await call({ action: 'read', providerId });
      expect(readback.runtimes.codex.imageApi).toBe('openai-images');
      expect(readback.runtimes.codex.supportsImageGeneration).toBe(true);
      expect(readback.runtimes.pi).toMatchObject({ imageApi: 'openai-images',
        models: [{ id: 'image-model', mode: 'image_generation' }] });
      const saved = await getCustomProvider(storedCustomProviderId(providerId));
      expect(saved?.runtimes.pi?.imageApi).toBe('openai-images');
      expect(saved?.runtimes.codex?.imageApi).toBe('openai-images');
      expect(active?.imageModels?.[0]?.sourceAgents).toEqual(['codex', 'pi']);
      const readApiKey = vi.fn((agent: AgentKind) => agent === 'pi' ? 'invalid-pi-key' : 'invalid-codex-key');
      expect(resolveCustomMediaConnection({ getProvider: () => active, readApiKey,
        isOwnerBoundaryPending: () => false }, 'image-model', 'image', { guideDriven: true, agent: 'pi' })).toMatchObject({
        agent: 'pi', baseUrl: 'https://pi.example.test/v1', headers: { authorization: 'Bearer invalid-pi-key' },
      });
      expect(readApiKey).toHaveBeenCalledExactlyOnceWith('pi');
      expect(JSON.stringify(readback)).not.toContain('synthetic-key');
    } finally { await client.close(); await server.close(); }
  });
  it.each(['https://open.bigmodel.cn/api/anthropic', 'https://open.bigmodel.cn/api/coding/paas/v4', 'https://open.bigmodel.cn/api/paas/v4'])(
    'refreshes ordinary preset Flash at %s and invalidates it on key rotation', async baseUrl => {
    const flash = 'glm-realtime-flash';
    let catalogDenied = false;
    let key = 'fixture-key';
    let access: 'available' | 'unavailable' | 'unknown' = 'available';
    setup({
      readSavedProviderRoute: () => ({ baseUrl, modelsUrl: null, catalogPresetId: 'zhipu-glm-cn' }),
      readCustomProviderKeyForMutation: () => key,
      storeCustomProviderKey: (_id, _agent, value) => { key = value; return true; },
      fetchModels: spec => {
        expect(spec.probeGlmFlash).toBeTypeOf('function');
        return fetchProviderModels({ ...spec, probeGlmFlash: async () => access },
          async () => catalogDenied ? new Response('', { status: 403 }) : Response.json({ data: [{ id: 'glm-5' }] }));
      },
    });
    await createCustomProvider({ id: 'glm-test', name: 'GLM', auth: { method: 'apiKey' },
      runtimes: { pi: { baseUrl, catalogPresetId: 'zhipu-glm-cn', wireProtocol: 'openai-chat', models: [] } } });
    const refresh = async (saved = true) => {
      expect(await manageAppModels({ operation: 'connection', change: { action: 'refreshModels',
        providerId: 'glm-test', agent: 'pi' } }, async () => {})).toMatchObject({ saved, ...(catalogDenied && { ok: false, status: 403 }) });
      const config = (await getCustomProvider('glm-test'))!;
      const rows = config.runtimes.pi!.models;
      expect(rows.map(row => row.id)).toEqual(['glm-5', flash]);
      expect(rows.find(row => row.id === flash)?.discoveredMetadata?.mode).toBe('realtime');
      const { realtimeModels } = await import('../../voice-conversation/realtimeModels.js');
      const provider = buildUserProvider(config, { modelRegistry: BUNDLED_CATALOG.modelRegistry });
      return realtimeModels({ catalog: { ...BUNDLED_CATALOG, providers: [provider] },
        disabled: () => false, gatewayAllowed: false, readKey: () => key,
        gatewayConnection: () => { throw Error('unexpected gateway'); } }).map(model => model.id);
    };
    expect(await refresh()).toEqual([flash]);
    access = 'unknown';
    expect(await refresh()).toEqual([flash]);
    access = 'unavailable';
    expect(await refresh()).toEqual([]);
    access = 'unknown';
    expect(await refresh()).toEqual([]);
    access = 'available';
    expect(await refresh()).toEqual([flash]);
    catalogDenied = true;
    access = 'unknown';
    expect(await refresh(false)).toEqual([flash]);
    access = 'unavailable';
    expect(await refresh()).toEqual([]);
    expect(await refresh(false)).toEqual([]);
    catalogDenied = false;
    access = 'available';
    expect(await refresh()).toEqual([flash]);
    expect(await manageAppModels({ operation: 'connection', change: { action: 'setKey',
      providerId: 'glm-test', agent: 'pi' } }, async () => {}, async () => 'fixture-replacement'))
      .toMatchObject({ saved: true });
    access = 'unknown';
    expect(await refresh()).toEqual([]);
  });
  it('creates, discovers, edits and tests through Settings without returning credentials or upstream bodies', async () => {
    const deps = setup({ testConnection: vi.fn(async () => ({ ok: false, code: 'AUTH_INVALID' as const, latencyMs: 1, detail: 'synthetic-key' })) });
    const ask = vi.fn(async () => 'synthetic-key');
    const result = await manageAppModels(create, async () => {}, ask);
    expect(result).toMatchObject({ saved: true, verified: false });
    const [saved] = await listCustomProviders();
    expect(saved.name).toBe('Example');
    expect(deps.storeCustomProviderKey).toHaveBeenCalledWith(saved.id, 'pi', 'synthetic-key');
    expect(JSON.stringify([saved, result])).not.toContain('synthetic-key');
    expect(ask).toHaveBeenCalledWith('Example', ['https://example.test/v1'], expect.objectContaining({ deadline: expect.any(Number) }));
    const providerId = saved.id;
    await manageAppModels({ operation: 'connection', change: { action: 'refreshModels', providerId, agent: 'pi' } }, async () => {});
    expect((await getCustomProvider(saved.id))?.runtimes.pi?.models[0].name).toBe('My model');
    await manageAppModels({ operation: 'connection', change: { action: 'setModels', providerId, agent: 'pi', models: [{ id: 'manual' }] } }, async () => {});
    expect((await getCustomProvider(saved.id))?.runtimes.pi?.models.map(model => model.id)).toEqual(['manual']);
    const tested = await manageAppModels({ operation: 'connection', change: { action: 'test', providerId, agent: 'pi' } }, async () => {});
    expect(tested).toMatchObject({ verification: { ok: false, code: 'AUTH_INVALID' } });
    expect(JSON.stringify(tested)).not.toContain('synthetic-key');
    const changedRuntime = { ...runtime, baseUrl: 'https://replacement.test/v1' };
    const edit = { operation: 'connection' as const, change: { action: 'setRuntime' as const, providerId, agent: 'pi' as const, runtime: changedRuntime } };
    expect(await manageAppModels(edit, async () => {}, async () => null)).toMatchObject({ saved: false });
    expect((await getCustomProvider(providerId))?.runtimes.pi?.baseUrl).toBe(runtime.baseUrl);
    expect(await manageAppModels(edit, async () => {}, ask)).toMatchObject({ saved: true });
    expect(ask).toHaveBeenLastCalledWith('Example', [changedRuntime.baseUrl], expect.objectContaining({ deadline: expect.any(Number) }));
    expect(await manageAppModels({ operation: 'connection', change: { action: 'read', providerId } }, async () => {}))
      .toMatchObject({ runtimes: { pi: { baseUrl: changedRuntime.baseUrl } } });
    expect(await manageAppModels({ operation: 'connection', change: { action: 'remove', providerId } }, async () => {}))
      .toMatchObject({ removed: true });
    expect(await getCustomProvider(providerId)).toBeNull();
    expect(deps.removeCustomProviderKey).toHaveBeenCalledWith(providerId, 'pi');
  });
  it('uses a preset and one secure answer for runtimes with identical endpoints', async () => {
    const deps = setup({ listPresets: () => [{ id: 'example', name: 'Example', runtimes: { pi: runtime, 'claude-code': { ...runtime, wireProtocol: 'anthropic-messages' } } }] });
    const ask = vi.fn(async () => 'synthetic-key');
    expect(await manageAppModels({ operation: 'connection', change: { action: 'create', name: 'Preset', authMethod: 'apiKey', presetId: 'example' } }, async () => {}, ask)).toMatchObject({ saved: true });
    expect(ask).toHaveBeenCalledTimes(1);
    expect(deps.storeCustomProviderKey).toHaveBeenCalledTimes(2);
    expect((await listCustomProviders())[0].runtimes.pi?.catalogPresetId).toBe('example');
  });
  it('reports a busy Codex host before requesting credentials and only interrupts with an explicit policy', async () => {
    const deps = setup({ listBusyLocalCodexSessionIds: () => ['busy-task'] });
    const ask = vi.fn(async () => 'synthetic-key');
    const input = { ...create, change: { ...create.change, runtimes: { codex: { ...runtime, wireProtocol: 'openai-responses' as const, supportsImageGeneration: true } } } };
    expect(await manageAppModels(input, async () => {}, ask)).toMatchObject({ saved: false, errorCode: 'CODEX_RELOAD_CONFIRMATION_REQUIRED', busyCount: 1 });
    expect(ask).not.toHaveBeenCalled();
    expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
    expect(await manageAppModels({ ...input, change: { ...input.change, interruptCodex: true } }, async () => {}, ask)).toMatchObject({ saved: true });
    expect(deps.prepareCodexCustomProviderHostChange).toHaveBeenCalledTimes(1);
  });
  it('rechecks queued Agent permission before retiring Codex or writing credentials', async () => {
    mountDb();
    const harness = new IpcHarness();
    const config = imageProviderConfig('queued');
    await createCustomProvider(config);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    const deps = makeDeps({
      currentOwnerSession: () => ({ dataOwnerId: 'test-user', generation: 1 }),
      refreshCatalog: vi.fn(async () => { entered(); await blocked; }),
    });
    const actions = registerProviderHandlers(harness, deps);
    const first = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, name: 'Renamed' });
    await waiting;
    let current = true;
    const second = actions.connections.update(config, { codex: 'synthetic-key' },
      async () => { if (!current) throw new Error('revoked'); }, previous => previous, true);
    const rejected = expect(second).rejects.toThrow('revoked');
    current = false;
    release();
    await first;
    await rejected;
    expect(deps.prepareCodexCustomProviderHostChange).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });
  it.each(['cancel', 'revoke', 'abort'] as const)('does not create a connection after %s during secret entry', async mode => {
    const deps = setup();
    let current = true;
    const controller = new AbortController();
    const pending = manageAppModels(create, async () => { if (!current) throw new Error('revoked'); }, async () => {
      if (mode === 'revoke') current = false;
      if (mode === 'abort') controller.abort(new Error('caller cancelled'));
      return mode === 'cancel' ? null : 'synthetic-key';
    }, controller.signal);
    if (mode === 'revoke') await expect(pending).rejects.toThrow('revoked');
    else if (mode === 'abort') await expect(pending).rejects.toThrow('caller cancelled');
    else expect(await pending).toMatchObject({ status: 'cancelled', saved: false });
    expect(await listCustomProviders()).toEqual([]);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });
  it('adds an unauthenticated loopback connection without asking for a key and rejects public unauthenticated endpoints', async () => {
    const deps = setup();
    const ask = vi.fn(async () => null);
    const local = { ...create, change: { ...create.change, authMethod: 'none' as const,
      runtimes: { pi: { ...runtime, baseUrl: 'http://127.0.0.1:11434/v1' } } } };
    expect(await manageAppModels(local, async () => {}, ask)).toMatchObject({ saved: true });
    await expect(manageAppModels({ ...create, change: { ...create.change, authMethod: 'none' } }, async () => {}, ask)).rejects.toThrow();
    expect(await listCustomProviders()).toHaveLength(1);
    expect(ask).not.toHaveBeenCalled();
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });
  it('rejects a key answer if the saved endpoint changed while the owner was typing', async () => {
    const deps = setup();
    await createCustomProvider({ id: 'example', name: 'Example', runtimes: { pi: runtime } });
    await expect(manageAppModels({ operation: 'connection', change: { action: 'setKey', providerId: 'example', agent: 'pi' } }, async () => {}, async () => {
      const previous = (await getCustomProvider('example'))!;
      await updateCustomProviderIfUnchanged('example', previous, { ...previous, runtimes: { pi: { ...runtime, baseUrl: 'https://changed.test/v1' } } });
      return 'synthetic-key';
    })).rejects.toThrow('Connection changed');
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });
  it('refreshes OpenCode Go reasoning capabilities without inventing selectable levels', async () => {
    const preset = BUNDLED_CATALOG.presets!.find(entry => entry.id === 'opencode-go')!;
    const data = [
      { id: 'hy4-flash-free', capabilities: { reasoning: { supported: true, effort: ['none', 'high'] } } },
      { id: 'hungerg-free', capabilities: { reasoning: { supported: true } } },
      { id: 'fixture-disabled', capabilities: { reasoning: { supported: false, effort: ['high'] } } },
      { id: 'fixture-unspecified' },
      { id: 'fixture-overridden', capabilities: { reasoning: { supported: true, effort: ['high'] } } },
    ];
    let discovery: typeof data = data;
    setup({
      listPresets: () => [preset],
      readCustomProviderKeyForMutation: () => 'synthetic-key',
      fetchModels: spec => fetchProviderModels(spec, async url => {
        expect(String(url)).toBe('https://opencode.ai/zen/go/v1/models');
        return Response.json({ data: discovery });
      }),
    });
    const config = {
      id: 'fixture-opencode-go', name: preset.name, auth: { method: 'apiKey' as const },
      runtimes: { pi: { ...preset.runtimes.pi!, catalogPresetId: preset.id, models: [
        { id: 'fixture-overridden', name: 'Override', reasoning: true, reasoningEfforts: ['low' as const] },
      ] } },
    };
    await createCustomProvider(config);
    const refresh = () => manageAppModels({ operation: 'connection', change: {
      action: 'refreshModels', providerId: config.id, agent: 'pi',
    } }, async () => {});
    expect(await refresh()).toMatchObject({ saved: true, discoveredModelCount: data.length });
    const saved = (await getCustomProvider(config.id))!;
    const catalog = buildUserProvider(saved, { presets: BUNDLED_CATALOG.presets, modelRegistry: BUNDLED_CATALOG.modelRegistry });
    const projected = catalog.models.pi!;
    expect(projected.map(model => [model.id, model.efforts])).toEqual([
      ['hy4-flash-free', ['high']], ['hungerg-free', []], ['fixture-disabled', []],
      ['fixture-unspecified', []], ['fixture-overridden', ['low']],
    ]);
    expect(projected.map(model => model.supportsReasoning)).toEqual([true, true, false, undefined, true]);
    const launch = buildPiNativeProvidersFromConfigs([saved], () => 'synthetic-key', undefined, undefined,
      { ...BUNDLED_CATALOG, providers: [catalog] }).providers[0]!;
    expect(launch.models).toMatchObject([
      { id: 'hy4-flash-free', reasoning: true, thinkingLevelMap: { off: 'none', high: 'high', low: null } },
      { id: 'hungerg-free', reasoning: true, thinkingLevelMap: { high: null, low: null } },
      { id: 'fixture-disabled', reasoning: false },
      { id: 'fixture-unspecified', reasoning: false },
      { id: 'fixture-overridden', reasoning: true, thinkingLevelMap: { high: null, low: 'low' } },
    ]);
    const capture = async (id: string, reasoning?: 'high') => {
      const model = launch.models.find(candidate => candidate.id === id)!;
      const fetch = vi.fn<typeof globalThis.fetch>(async (_url, _init) =>
        new Response('data: [DONE]\n\n', { headers: { 'content-type': 'text/event-stream' } }));
      await streamPiChat({
        id: model.id, name: model.name!, api: 'openai-completions', provider: launch.id,
        baseUrl: launch.baseUrl!, reasoning: model.reasoning!, thinkingLevelMap: model.thinkingLevelMap,
        input: ['text'], cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
        contextWindow: 100_000, maxTokens: 1024, compat: model.compat,
      }, { messages: [{ role: 'user', content: 'fixture', timestamp: 0 }] },
      { apiKey: 'synthetic-key', reasoning, fetch }).result();
      expect(fetch).toHaveBeenCalledTimes(1);
      const [url, init] = fetch.mock.calls[0];
      expect(String(url)).toBe('https://opencode.ai/zen/go/v1/chat/completions');
      return JSON.parse(String(init?.body));
    };
    expect(await capture('hy4-flash-free', 'high')).toMatchObject({ reasoning_effort: 'high' });
    expect(await capture('hy4-flash-free')).toMatchObject({ reasoning_effort: 'none' });
    expect(await capture('hungerg-free')).not.toHaveProperty('reasoning_effort');

    discovery = [
      { id: 'hy4-flash-free', capabilities: { reasoning: { supported: true } } },
      { id: 'hungerg-free' },
    ];
    expect(await refresh()).toMatchObject({ saved: true, discoveredModelCount: discovery.length });
    const refreshed = buildUserProvider((await getCustomProvider(config.id))!).models.pi!;
    expect(refreshed.find(model => model.id === 'hy4-flash-free')).toMatchObject({ supportsReasoning: true, efforts: [] });
    expect(refreshed.find(model => model.id === 'hy4-flash-free')?.reasoningOffEffort).toBeUndefined();
    expect(refreshed.find(model => model.id === 'hungerg-free')?.supportsReasoning).toBeUndefined();

  });

  it('clears the missing status only for models rediscovered by a partial settings refresh', async () => {
    setup({ fetchModels: async () => ({ ok: true, complete: false, models: [{ id: 'back', name: 'Back' }] }) });
    const providerId = 'gateway';
    await createCustomProvider({ id: providerId, name: 'Gateway', runtimes: { pi: { ...runtime,
      models: ['back', 'gone'].map(id => ({ id, name: id, discoveredMetadata: {}, listedUpstream: true, missingUpstream: true })),
    } } });
    await manageAppModels({ operation: 'connection', change: { action: 'refreshModels', providerId, agent: 'pi' } }, async () => {});
    const models = (await getCustomProvider(providerId))!.runtimes.pi!.models;
    expect(models.filter(model => model.missingUpstream).map(model => model.id)).toEqual(['gone']);
  });

  it('keeps an explicit name over discovery metadata, including after another refresh', async () => {
    setup({ fetchModels: vi.fn(async () => ({ ok: true, models: [{ id: 'm2', name: 'Discovered' }] })) });
    await manageAppModels(create, async () => {}, async () => 'synthetic-key');
    const providerId = (await listCustomProviders())[0].id;
    const refresh = () => manageAppModels({ operation: 'connection', change: { action: 'refreshModels', providerId, agent: 'pi' } }, async () => {});
    await refresh();
    await manageAppModels({ operation: 'connection', change: { action: 'setModels', providerId, agent: 'pi',
      models: [{ id: 'm1' }, { id: 'm2', name: 'My renamed model' }] } }, async () => {});
    const names = async () => buildUserProvider((await getCustomProvider(providerId))!).models.pi?.map(model => model.name);
    expect(await names()).toEqual(['My model', 'My renamed model']);
    await refresh();
    expect(await names()).toEqual(['My model', 'My renamed model']);
  });
  it('rejects multi-endpoint input that exceeds the original call budget', async () => {
    const deps = setup();
    const now = Date.now();
    let elapsed = 0;
    vi.spyOn(Date, 'now').mockImplementation(() => now + elapsed);
    const deadlines: number[] = [];
    const input = { ...create, change: { ...create.change, runtimes: { pi: runtime,
      'claude-code': { ...runtime, baseUrl: 'https://other.test', wireProtocol: 'anthropic-messages' as const } } } };
    await expect(manageAppModels(input, async () => {}, async (_name, _endpoints, lifetime) => {
      deadlines.push(lifetime.deadline);
      elapsed += 5 * 60_000;
      return 'synthetic-key';
    })).rejects.toThrow('MODEL_CONNECTION_EXPIRED');
    expect(deadlines).toEqual([now + 9 * 60_000, now + 9 * 60_000]);
    expect(await listCustomProviders()).toEqual([]);
    expect(deps.storeCustomProviderKey).not.toHaveBeenCalled();
  });
  it('blocks discovery and probes before credential reads during a Settings update', async () => {
    mountDb();
    const config = { id: 'example', name: 'Example', runtimes: { pi: runtime } };
    await createCustomProvider(config);
    let release!: () => void;
    let entered!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    const waiting = new Promise<void>(resolve => { entered = resolve; });
    let key = 'old-key';
    let activeBaseUrl = runtime.baseUrl;
    const deps = makeDeps({
      readSavedProviderRoute: () => ({ baseUrl: activeBaseUrl, modelsUrl: null }),
      readCustomProviderKeyForMutation: vi.fn(() => key),
      storeCustomProviderKey: vi.fn((_id, _agent, next) => { key = next; return true; }),
      refreshCatalog: async () => { entered(); await blocked; activeBaseUrl = 'https://new.test/v1'; },
    });
    const harness = new IpcHarness();
    const actions = registerProviderHandlers(harness, deps);
    const updating = harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, runtimes: {
      pi: { ...runtime, baseUrl: 'https://new.test/v1' },
    } }, { pi: 'new-key' });
    await waiting;
    try {
      expect(key).toBe('new-key');
      vi.mocked(deps.readCustomProviderKeyForMutation).mockClear();
      vi.mocked(deps.readCustomProviderHeadersForMutation).mockClear();
      await expect(actions.connections.fetch(config, 'pi')).rejects.toThrow('Connection is changing');
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_MODELS_FETCH, { ...runtime, authMethod: 'apiKey', agent: 'pi', savedProviderId: config.id })).rejects.toThrow('Connection is changing');
      expect(() => actions.connections.test(config.id, 'pi')).toThrow('Connection is changing');
      await expect(harness.invoke(MAKER_INVOKE.PROVIDER_TEST_CONNECTION, { kind: 'saved', providerId: config.id, agent: 'pi' })).rejects.toThrow('Connection is changing');
      expect(deps.readCustomProviderKeyForMutation).not.toHaveBeenCalled();
      expect(deps.readCustomProviderHeadersForMutation).not.toHaveBeenCalled();
      expect(deps.fetchModels).not.toHaveBeenCalled();
      expect(deps.testConnection).not.toHaveBeenCalled();
    } finally { release(); await updating; }
    await actions.connections.fetch(config, 'pi');
    expect(deps.fetchModels).toHaveBeenCalledTimes(1);
    expect(deps.fetchModels).toHaveBeenCalledWith(expect.objectContaining({ baseUrl: 'https://new.test/v1', apiKey: 'new-key' }));
  });
});

describe('remote provider access writes', () => {
  it('refuses a merged connection and accepts the pool', async () => {
    const harness = new IpcHarness();
    const setRemoteProviderInvocationEnabled = vi.fn();
    const deps = makeDeps({
      listProviders: async () => [catalogView('openai', {}), { ...catalogView('old-openai', {}), subscriptionPoolAlias: true }],
      getRemoteProviderInvocationEnabled: () => false,
      setRemoteProviderInvocationEnabled,
    });
    registerProviderHandlers(harness, deps);
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, { providerId: 'old-openai', enabled: false }))
      .rejects.toThrow('PRECONDITION_FAILED');
    expect(setRemoteProviderInvocationEnabled).not.toHaveBeenCalled();
    await harness.invoke(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, { providerId: 'openai', enabled: true });
    expect(setRemoteProviderInvocationEnabled).toHaveBeenCalledExactlyOnceWith('openai', true);
  });
});

describe('remote provider access after a connection is deleted', () => {
  function mountConnections(over: Partial<ProviderHandlerDeps> = {}) {
    mountDb();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      listProviders: async () => (await listCustomProviders()).map(provider => fakeView(provider.id, true)),
      getRemoteProviderInvocationEnabled: id => remoteAccess.isRemoteProviderInvocationAllowed(id),
      setRemoteProviderInvocationEnabled: (id, enabled) => remoteAccess.setRemoteProviderInvocationEnabled(id, enabled),
      stageClearRemoteProviderAccess: id => remoteAccess.stageRemoteProviderAccessClear(id),
      ...over,
    }));
    return harness;
  }
  const memberPeer = providerShareGuestPeer(
    '11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'guest-device');
  const memberAccess = (providerId: string) => checkOwnedShareGuestAccess({
    selfDeviceId: () => 'this-computer', remoteControlEnabled: () => true,
    providerRemote: (id: string) => remoteAccess.isProviderShareInvocationAllowed(id, () => 'legacy-source'),
  } as never, {
    events: {}, unavailable: new Set(), continuity: { isUnavailable: () => false }, fetchedAt: 1, complete: true,
    blockedMembers: new Set(), shares: [{ shareId: '11111111-1111-4111-8111-111111111111', providerId,
      hostDeviceId: 'this-computer', members: [{ memberId: '22222222-2222-4222-8222-222222222222', status: 'active',
        joinedAt: '2026-12-01T00:00:00Z' }] }],
  } as never, memberPeer);

  it.each([
    ['openrouter', 'openrouter'],
    ['xai', 'custom:xai'],
  ])('keeps a recreated connection private until it is shared again (%s)', async (id, runtimeId) => {
    const harness = mountConnections({
      listProviders: async () => (await listCustomProviders()).map(() => fakeView(runtimeId, true)),
    });
    const config = { ...validConfig, id };
    const add = () => id === 'xai' ? createCustomProvider(config) : harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    await add();
    await harness.invoke(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, { providerId: runtimeId, enabled: true });
    expect(remoteAccess.isRemoteProviderInvocationAllowed(runtimeId)).toBe(true);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, id);
    expect(remoteAccess.isRemoteProviderInvocationAllowed(runtimeId)).toBe(false);
    await add();
    expect(remoteAccess.isRemoteProviderInvocationAllowed(runtimeId)).toBe(false);
    expect(memberAccess(runtimeId)).toEqual({ denied: 'provider-not-remote' });
    await harness.invoke(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, { providerId: runtimeId, enabled: true });
    expect(remoteAccess.isRemoteProviderInvocationAllowed(runtimeId)).toBe(true);
    expect(memberAccess(runtimeId)).toEqual({ denied: 'provider-not-remote' });
    await remoteAccess.confirmProviderShareSourcesWithdrawn(runtimeId, ['legacy-source']);
    expect(memberAccess(runtimeId)).toMatchObject({ access: { providerId: runtimeId } });
  });

  it('gives access back when the deletion fails', async () => {
    const harness = mountConnections();
    const config = { ...validConfig, id: 'kept-connection' };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    await harness.invoke(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, { providerId: config.id, enabled: true });
    await remoteAccess.confirmProviderShareSourcesWithdrawn(config.id, ['legacy-source']);
    raw!.exec("CREATE TRIGGER refuse BEFORE DELETE ON custom_providers BEGIN SELECT RAISE(ABORT, 'refused'); END");
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, config.id)).rejects.toThrow();
    expect(remoteAccess.isRemoteProviderInvocationAllowed(config.id)).toBe(true);
    expect(memberAccess(config.id)).toMatchObject({ access: { providerId: config.id } });
  });

  it('starts a new connection private even when an earlier deletion left access behind', async () => {
    const harness = mountConnections();
    const config = { ...validConfig, id: 'left-behind' };
    await remoteAccess.setRemoteProviderInvocationEnabled(config.id, true);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config);
    expect(remoteAccess.isRemoteProviderInvocationAllowed(config.id)).toBe(false);
    expect(remoteAccess.blockedProviderShareSources(() => ['legacy-source'])).toContainEqual({ providerId: config.id, source: 'legacy-source' });
  });

  it('leaves other access alone when there is no such connection to delete', async () => {
    const harness = mountConnections();
    await remoteAccess.setRemoteProviderInvocationEnabled('not-a-connection', true);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'not-a-connection');
    expect(remoteAccess.isRemoteProviderInvocationAllowed('not-a-connection')).toBe(true);
  });

  it('reports a deletion failure whose access could not be restored', async () => {
    const harness = mountConnections({ stageClearRemoteProviderAccess: () => () => false, removeOAuthCredentials: () => null });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, { ...validConfig, id: 'unrestored-connection' });
    await expect(harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_DELETE, 'unrestored-connection')).rejects.toThrow('could not be restored');
  });

  it('keeps existing sharing when a connection is renamed or gets a new key', async () => {
    const stage = vi.fn(() => () => true);
    const harness = mountConnections({ stageClearRemoteProviderAccess: stage });
    const config = { ...validConfig, id: 'edited-connection' };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, config, { codex: 'fake-old-key' });
    await harness.invoke(MAKER_INVOKE.PROVIDER_REMOTE_ACCESS_SET, { providerId: config.id, enabled: true });
    await remoteAccess.confirmProviderShareSourcesWithdrawn(config.id, ['legacy-source']);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, name: 'Renamed' });
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, { ...config, name: 'Renamed' }, { codex: 'fake-new-key' });
    expect(stage).toHaveBeenCalledExactlyOnceWith(config.id);
    expect(memberAccess(config.id)).toMatchObject({ access: { providerId: config.id } });
  });
});

const availabilityPolicyEntered = vi.hoisted(() => vi.fn());
const availabilityPolicyOverride = vi.hoisted(
  () => ({ fn: null as null | (<T>(providerId: string | undefined, work: () => Promise<T>) => Promise<T>) }),
);
vi.mock('../../device-link/providerShareAvailabilityPolicy.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../../device-link/providerShareAvailabilityPolicy.js')>();
  return { ...actual, withAvailabilityPolicyMutation: <T,>(providerId: string | undefined, work: () => Promise<T>) => {
    availabilityPolicyEntered(providerId);
    if (availabilityPolicyOverride.fn) return availabilityPolicyOverride.fn(providerId, work);
    return actual.withAvailabilityPolicyMutation(providerId, work);
  } };
});

describe('receiving-client remote provider disable', () => {
  it('reuses provider overrides with a device-scoped key and never changes host sharing', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listRemoteProviders: vi.fn(async () => [catalogView('openai', {})]), setRemoteProviderInvocationEnabled: vi.fn() });
    registerProviderHandlers(harness, deps);
    const command = { kind: 'provider', providerId: 'openai', remoteDeviceId: 'peer', disabled: true };
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, command);
    expect(deps.setProviderDisabled).toHaveBeenCalledWith(remoteProviderDisableKey('peer', 'openai'), true);
    expect(deps.setRemoteProviderInvocationEnabled).not.toHaveBeenCalled();
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { ...command, disabled: false });
    expect(deps.setProviderDisabled).toHaveBeenLastCalledWith(remoteProviderDisableKey('peer', 'openai'), false);
    expect(deps.listRemoteProviders).toHaveBeenCalledOnce();
  });
  it('hides a provider from the picker without touching access, locally and per peer', async () => {
    const harness = new IpcHarness();
    const setProviderHidden = vi.fn();
    const deps = makeDeps({ listProviders: vi.fn(async () => [catalogView('xd', {})]),
      listRemoteProviders: vi.fn(async () => [catalogView('openai', {})]), setProviderHidden });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId: 'xd', hidden: true });
    expect(setProviderHidden).toHaveBeenLastCalledWith('xd', true);
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET,
      { kind: 'provider-hidden', providerId: 'openai', remoteDeviceId: 'peer', hidden: true });
    expect(setProviderHidden).toHaveBeenLastCalledWith(remoteProviderDisableKey('peer', 'openai'), true);
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId: 'gone', hidden: false });
    expect(setProviderHidden).toHaveBeenLastCalledWith('gone', false);
    await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId: 'gone', hidden: true }))
      .rejects.toThrow(/INVALID_PARAMS/);
    await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId: 'xd' }))
      .rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.setProviderDisabled).not.toHaveBeenCalled();
    expect(deps.setModelsDisabled).not.toHaveBeenCalled();
  });
  it('hiding does not enter the share-revocation step that disabling requires', async () => {
    const harness = new IpcHarness();
    const setProviderHidden = vi.fn();
    const deps = makeDeps({ listProviders: vi.fn(async () => [catalogView('xd', {})]), setProviderHidden });
    registerProviderHandlers(harness, deps);
    availabilityPolicyEntered.mockClear();
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId: 'xd', hidden: true });
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId: 'xd', hidden: false });
    expect(setProviderHidden).toHaveBeenCalledTimes(2);
    expect(availabilityPolicyEntered).not.toHaveBeenCalled();
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'xd', disabled: true });
    expect(availabilityPolicyEntered).toHaveBeenCalledExactlyOnceWith('xd');
  });
  it('allows re-enabling, resetting, and remote device toggles when standby availability revocation fails, while keeping local disable fail-closed', async () => {
    const harness = new IpcHarness();
    const clearProviderDisableOverrides = vi.fn();
    const deps = makeDeps({
      listProviders: vi.fn(async () => [catalogView('openai', { codex: ['gpt-5'] })]),
      listRemoteProviders: vi.fn(async () => [catalogView('openai', {})]),
      clearProviderDisableOverrides,
    });
    registerProviderHandlers(harness, deps);
    availabilityPolicyEntered.mockClear();
    availabilityPolicyOverride.fn = async () => {
      throw new Error('Shared standby registrations could not be read');
    };
    try {
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'openai', disabled: true }),
      ).rejects.toThrow('Shared standby registrations could not be read');
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
          kind: 'model',
          providerId: 'openai',
          modelIds: ['gpt-5'],
          disabled: true,
        }),
      ).rejects.toThrow('Shared standby registrations could not be read');
      expect(availabilityPolicyEntered).toHaveBeenCalledTimes(2);
      expect(deps.setProviderDisabled).not.toHaveBeenCalled();
      expect(deps.setModelsDisabled).not.toHaveBeenCalled();

      availabilityPolicyEntered.mockClear();
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'openai', disabled: false }),
      ).resolves.toEqual({ ok: true });
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
          kind: 'model',
          providerId: 'openai',
          modelIds: ['gpt-5'],
          disabled: false,
        }),
      ).resolves.toEqual({ ok: true });
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'reset', providerId: 'openai' }),
      ).resolves.toEqual({ ok: true });
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
          kind: 'provider',
          providerId: 'openai',
          remoteDeviceId: 'peer',
          disabled: true,
        }),
      ).resolves.toEqual({ ok: true });
      expect(availabilityPolicyEntered).not.toHaveBeenCalled();
      expect(deps.setProviderDisabled).toHaveBeenCalledWith('openai', false);
      expect(deps.setModelsDisabled).toHaveBeenCalledWith('openai', ['gpt-5'], false);
      expect(clearProviderDisableOverrides).toHaveBeenCalledWith('openai');
      expect(deps.setProviderDisabled).toHaveBeenCalledWith(remoteProviderDisableKey('peer', 'openai'), true);
    } finally {
      availabilityPolicyOverride.fn = null;
    }
  });
  it('does not let an in-flight local provider disable overwrite a newer enable', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({
      listProviders: vi.fn(async () => [catalogView('openai', {})]),
    });
    registerProviderHandlers(harness, deps);
    let releaseRevocation!: () => void;
    let revocationStarted!: () => void;
    const entered = new Promise<void>((resolve) => {
      revocationStarted = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      releaseRevocation = resolve;
    });
    availabilityPolicyOverride.fn = async (_providerId, work) => {
      revocationStarted();
      await gate;
      return work();
    };
    try {
      const slowDisable = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
        kind: 'provider',
        providerId: 'openai',
        disabled: true,
      });
      await entered;
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
          kind: 'provider',
          providerId: 'openai',
          disabled: false,
        }),
      ).resolves.toEqual({ ok: true });
      releaseRevocation();
      await expect(slowDisable).resolves.toEqual({ ok: true });
      expect(deps.setProviderDisabled).toHaveBeenCalledExactlyOnceWith('openai', false);
    } finally {
      availabilityPolicyOverride.fn = null;
    }
  });
  it('rejects bypassed enable and reset writes when an app session boundary is pending', async () => {
    const harness = new IpcHarness();
    let releaseCatalog!: () => void;
    let enteredCatalog!: () => void;
    const catalogEntered = new Promise<void>((resolve) => {
      enteredCatalog = resolve;
    });
    const catalogGate = new Promise<void>((resolve) => {
      releaseCatalog = resolve;
    });
    const clearProviderDisableOverrides = vi.fn();
    const deps = makeDeps({
      listProviders: vi.fn(async () => {
        enteredCatalog();
        await catalogGate;
        return [catalogView('openai', { codex: ['gpt-5'] })];
      }),
      clearProviderDisableOverrides,
    });
    registerProviderHandlers(harness, deps);
    availabilityPolicyEntered.mockClear();

    const endIngressBoundary = beginAppSessionBoundary();
    try {
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId: 'openai', disabled: false }),
      ).rejects.toThrow(/PRECONDITION_FAILED/);
      await expect(
        harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'reset', providerId: 'openai' }),
      ).rejects.toThrow(/PRECONDITION_FAILED/);
      expect(availabilityPolicyEntered).not.toHaveBeenCalled();
      expect(deps.setProviderDisabled).not.toHaveBeenCalled();
      expect(clearProviderDisableOverrides).not.toHaveBeenCalled();
      expect(deps.broadcastChanged).not.toHaveBeenCalled();
    } finally {
      endIngressBoundary();
    }

    const blockingDisable = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'provider',
      providerId: 'openai',
      disabled: true,
    });
    await catalogEntered;
    const queuedEnable = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'provider',
      providerId: 'openai',
      disabled: false,
    });
    const queuedReset = harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'reset',
      providerId: 'openai',
    });

    const endMidQueueBoundary = beginAppSessionBoundary();
    try {
      const settled = Promise.all([
        expect(blockingDisable).rejects.toThrow(/PRECONDITION_FAILED/),
        expect(queuedEnable).rejects.toThrow(/PRECONDITION_FAILED/),
        expect(queuedReset).rejects.toThrow(/PRECONDITION_FAILED/),
      ]);
      releaseCatalog();
      await settled;
      expect(deps.setProviderDisabled).not.toHaveBeenCalled();
      expect(clearProviderDisableOverrides).not.toHaveBeenCalled();
      expect(deps.broadcastChanged).not.toHaveBeenCalled();
    } finally {
      endMidQueueBoundary();
    }
  });
  it('rejects unknown remote providers but permits clearing a stale stop while offline', async () => {
    const harness = new IpcHarness();
    const deps = makeDeps({ listRemoteProviders: async () => [] });
    registerProviderHandlers(harness, deps);
    const command = { kind: 'provider', providerId: 'missing', remoteDeviceId: 'peer', disabled: true };
    await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, command)).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.setProviderDisabled).not.toHaveBeenCalled();
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { ...command, disabled: false });
    expect(deps.setProviderDisabled).toHaveBeenCalledWith(remoteProviderDisableKey('peer', 'missing'), false);
  });
  it('validates hiding and disabling a remote plugin engine against listRemotePluginEngines', async () => {
    const harness = new IpcHarness();
    const setProviderHidden = vi.fn();
    const providerId = 'acp-plugin:agy:antigravity';
    const deps = makeDeps({
      listRemoteProviders: vi.fn(async () => []),
      listRemotePluginEngines: vi.fn(async () => [{ providerId }]),
      setProviderHidden,
    });
    registerProviderHandlers(harness, deps);
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider-hidden', providerId, remoteDeviceId: 'peer', hidden: true });
    expect(setProviderHidden).toHaveBeenLastCalledWith(remoteProviderDisableKey('peer', providerId), true);
    await harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, { kind: 'provider', providerId, remoteDeviceId: 'peer', disabled: true });
    expect(deps.setProviderDisabled).toHaveBeenLastCalledWith(remoteProviderDisableKey('peer', providerId), true);
    await expect(harness.invoke(MAKER_INVOKE.MODEL_DISABLE_SET, {
      kind: 'provider', providerId: 'acp-plugin:agy:missing', remoteDeviceId: 'peer', disabled: true,
    })).rejects.toThrow(/INVALID_PARAMS/);
    expect(deps.listRemoteProviders).not.toHaveBeenCalled();
  });
});

it('exposes reasoning levels and reset through the model configuration tools', async () => {
  const target = { providerId: 'local', agent: 'pi', modelId: 'chat' };
  const provider = catalogView('local', { pi: ['chat'] });
  provider.source = 'user';
  const model = provider.models.pi![0]!;
  model.userModelConfig = { id: 'chat', name: 'Chat' };
  model.efforts = [];
  configureModelSettingsActions(registerProviderHandlers(new IpcHarness(), makeDeps({
    currentOwnerSession: () => ({ dataOwnerId: 'test-user', generation: 1 }),
    listProviders: async () => [provider],
    readModelImageInputOverride: () => null,
    readModelContextLimit: () => ({ limit: null, isCustomized: false }),
    writeModelContextLimit: () => {},
    writeModelReasoningOverride: async (_, value) => {
      model.reasoningOverride = value ?? undefined;
      model.efforts = value === 'low-high' ? ['low', 'high'] : [];
    },
  })));
  const server = createXdtHelperMcpServer({ modelSettings: { call: input => manageAppModels(input, async () => {}) } },
    { agentKind: 'pi', workingDir: '/fixture', sessionId: 'test-task' });
  try {
    for (const value of ['low-high', null]) {
      const result = await server.hostTools.call('set_model_configuration', { target, change: { setting: 'reasoning', value } });
      expect(JSON.parse((result.content as { text: string }[])[0]!.text).ok).toBe(true);
      const read = await server.hostTools.call('get_model_configuration', { target });
      expect(JSON.parse((read.content as { text: string }[])[0]!.text).reasoning)
        .toMatchObject({ value, efforts: value ? ['low', 'high'] : [] });
    }
  } finally { await server.close(); }
});

it('reads and clears a manual route context override through the model tools', async () => {
  const target = { providerId: 'custom', agent: 'pi', modelId: 'group/unlisted' };
  const model = { id: target.modelId, name: 'Unlisted group', contextWindow: 500_000 };
  const provider = { ...catalogView(target.providerId, {}), models: { pi: [model], codex: [model] } } as ProviderView;
  const limits: Record<string, number> = {};
  const key = (t: typeof target) => `${t.agent}:${t.providerId}:${t.modelId}`;
  configureModelSettingsActions(registerProviderHandlers(new IpcHarness(), makeDeps({
    currentOwnerSession: () => ({ dataOwnerId: 'test-user', generation: 1 }),
    listProviders: async () => [provider],
    readModelImageInputOverride: () => null,
    readModelContextLimits: () => limits,
    readModelContextLimit: t => ({ limit: limits[key(t)] ?? null, isCustomized: key(t) in limits }),
    writeModelContextLimit: (targets, value) => {
      for (const t of targets) {
        if (value === null) delete limits[key(t)];
        else limits[key(t)] = value;
      }
    },
  })));
  const server = createXdtHelperMcpServer({ modelSettings: { call: input => manageAppModels(input, async () => {}) } },
    { agentKind: 'pi', workingDir: '/fixture', sessionId: 'test-task' });
  const call = async (name: string, args: Record<string, unknown>) => {
    const result = await server.hostTools.call(name, args);
    const payload = JSON.parse((result.content as Array<{ text: string }>)[0]!.text);
    expect(payload.ok).toBe(true);
    return payload;
  };
  const check = async (limit: number | null) => {
    const list = await call('list_model_providers', { providerId: target.providerId, agent: target.agent, limit: 1 });
    const config = await call('get_model_configuration', { target });
    expect(config.context).toMatchObject({ limit, isCustomized: limit !== null });
    expect(list).toMatchObject({ total: 1, nextOffset: null, models: [{ id: target.modelId, contextWindow: 500_000 }] });
    expect(list.models[0].contextLimitOverride).toBe(config.context.limit ?? undefined);
  };
  try {
    await check(null);
    await call('set_model_configuration', { target, change: { setting: 'contextLimit', value: 128_000 } });
    await check(128_000);
    const other = await call('list_model_providers', { providerId: target.providerId, agent: 'codex' });
    expect(other.models[0]).not.toHaveProperty('contextLimitOverride');
    await call('set_model_configuration', { target, change: { setting: 'contextLimit', value: null } });
    await check(null);
  } finally { await server.close(); }
});

describe('saving a connection keeps the addresses the user did not edit', () => {
  const official = BUNDLED_CATALOG.presets!.find((item) => item.id === 'deepseek')!.runtimes.codex!;
  const relay = 'https://relay.example.test/v1';
  const stored = (catalogPresetId: string | undefined, baseUrl: string, modelsUrl?: string) => ({
    baseUrl, ...(modelsUrl ? { modelsUrl } : {}), ...(catalogPresetId ? { catalogPresetId } : {}),
    models: [{ id: 'my-model', name: 'My model' }],
  });
  const ownRelay = stored('deepseek', relay, `${relay}/models`);

  async function openEditor(
    runtime: NonNullable<CustomProviderConfig['runtimes']['codex']>,
    auth?: CustomProviderConfig['auth'],
  ) {
    mountDb();
    const keys = new Map<string, string>([['codex', 'fake-old-key']]);
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      listPresets: () => BUNDLED_CATALOG.presets!,
      readCustomProviderKeyForMutation: vi.fn((_id, agent) => keys.get(agent) ?? null),
      storeCustomProviderKey: vi.fn((_id, agent, key) => { keys.set(agent, key); return true; }),
      removeCustomProviderKey: vi.fn((_id, agent) => { keys.delete(agent); return { success: true }; }),
    }));
    await createCustomProvider({ id: 'mine', name: 'Mine', auth, runtimes: { codex: runtime } });
    const view = buildUserProvider((await getCustomProvider('mine'))!, { presets: BUNDLED_CATALOG.presets });
    const opened = providerViewToCustomProviderConfig({ ...view, connected: true } as ProviderView);
    const save = (
      edit: Partial<NonNullable<CustomProviderConfig['runtimes']['codex']>> = {},
      newKeys: Record<string, string> = {},
      originals: unknown = customProviderEndpoints(opened),
    ) => {
      const request = structuredClone(opened);
      request.name = 'Renamed';
      Object.assign(request.runtimes.codex!, edit);
      return harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, newKeys,
        { source: 'manual-settings', ...(originals ? { originalEndpoints: originals } : {}) });
    };
    const saved = async () => (await getCustomProvider('mine'))!;
    return { harness, keys, opened, save, saved };
  }

  it.each([
    ['preset relay with its own models URL', ownRelay],
    ['preset relay without a models URL', stored('deepseek', relay)],
    ['preset address without a models URL', stored('deepseek', official.baseUrl)],
    ['preset address with a trailing slash', stored('deepseek', `${official.baseUrl}/`, official.modelsUrl)],
    ['both addresses equal to the preset', stored('deepseek', official.baseUrl, official.modelsUrl)],
    ['relay without a preset', stored(undefined, relay, `${relay}/models`)],
  ])('keeps the key and both addresses on rename: %s', async (_name, runtime) => {
    const { keys, save, saved } = await openEditor(runtime);
    await expect(save()).resolves.toEqual({ ok: true });
    const after = await saved();
    expect(after.name).toBe('Renamed');
    expect(after.runtimes.codex!.baseUrl).toBe(runtime.baseUrl);
    expect(after.runtimes.codex!.modelsUrl).toBe(runtime.modelsUrl);
    expect(keys.get('codex')).toBe('fake-old-key');
  });

  it('treats a trailing slash typed by the user as the same address', async () => {
    const { keys, opened, save, saved } = await openEditor(ownRelay);
    await save({ baseUrl: `${opened.runtimes.codex!.baseUrl}/` });
    expect((await saved()).runtimes.codex!.baseUrl).toBe(relay);
    expect(keys.get('codex')).toBe('fake-old-key');
  });

  it.each([
    ['baseUrl', 'https://other.example.test/v1'],
    ['modelsUrl', 'https://other.example.test/v1/models'],
  ] as const)('still removes the old key after a real %s edit', async (field, url) => {
    const { keys, save, saved } = await openEditor(ownRelay);
    await save({ [field]: url });
    expect((await saved()).runtimes.codex![field]).toBe(url);
    expect(keys.has('codex')).toBe(false);
  });

  it.each([
    ['baseUrl', stored(undefined, `${relay}/models?namespace=team/`), `${relay}/models?namespace=team`],
    ['modelsUrl', stored(undefined, relay, `${relay}/models?namespace=team/#part/`), `${relay}/models?namespace=team#part/`],
  ] as const)('saves a query value edit that removes a slash from %s', async (field, runtime, url) => {
    const { keys, save, saved } = await openEditor(runtime);
    await expect(save({ [field]: url })).resolves.toEqual({ ok: true });
    expect((await saved()).runtimes.codex![field]).toBe(url);
    expect(keys.has('codex')).toBe(false);
  });

  it('keeps the remote API key connection while renaming a stale no-auth connection', async () => {
    const { harness, opened, keys, save, saved } = await openEditor(
      stored(undefined, 'http://127.0.0.1:14567/v1'), { method: 'none' },
    );
    expect(opened.auth?.method).toBe('none');
    const moved = stored(undefined, relay, `${relay}/models`);
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { id: 'mine', name: 'Mine', auth: { method: 'apiKey' }, runtimes: { codex: moved } },
      { codex: 'fake-remote-key' });
    const remote = await saved();
    await expect(save({}, { codex: 'fake-stale-key' })).rejects.toThrow(/provider-connection-changed/);
    await expect(save({ headers: { Authorization: 'Bearer fake-stale-header' } })).rejects.toThrow(/provider-connection-changed/);
    await expect(save({ baseUrl: 'http://127.0.0.1:14568/v1' })).rejects.toThrow(/provider-connection-changed/);
    expect(await saved()).toEqual(remote);
    expect(keys.get('codex')).toBe('fake-remote-key');
    await expect(save()).resolves.toEqual({ ok: true });
    expect(await saved()).toMatchObject({ name: 'Renamed', runtimes: { codex: moved } });
    expect((await saved()).auth?.method ?? 'apiKey').toBe('apiKey');
    expect(keys.get('codex')).toBe('fake-remote-key');
  });

  it('renames a stale connection when the merged models no longer support image generation', async () => {
    const initial = { ...stored(undefined, relay), wireProtocol: 'openai-chat' as const };
    const { harness, opened, save, saved } = await openEditor(initial);
    expect(opened.runtimes.codex!.wireProtocol).toBe('openai-chat');
    const responses = { id: 'responses', name: 'Responses',
      route: { baseUrl: relay, wireProtocol: 'openai-responses' as const } };
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, {
      id: 'mine', name: 'Mine', runtimes: { codex: {
        ...initial, models: [...initial.models, responses], supportsImageGeneration: true,
      } },
    });
    expect((await saved()).runtimes.codex!.supportsImageGeneration).toBe(true);
    await expect(save()).resolves.toEqual({ ok: true });
    expect(await saved()).toMatchObject({ name: 'Renamed', runtimes: { codex: initial } });
    expect((await saved()).runtimes.codex!.supportsImageGeneration).not.toBe(true);
  });

  it('keeps an address and key saved elsewhere while this editor was open', async () => {
    const { harness, keys, save, saved } = await openEditor(ownRelay);
    const moved = stored('deepseek', 'https://moved.example.test/v1', 'https://moved.example.test/v1/models');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { id: 'mine', name: 'Mine', runtimes: { codex: moved } }, { codex: 'fake-new-key' });
    await save();
    expect((await saved()).runtimes.codex).toMatchObject({ baseUrl: moved.baseUrl, modelsUrl: moved.modelsUrl });
    expect(keys.get('codex')).toBe('fake-new-key');
  });

  it.each([
    ['own relay', ownRelay],
    ['preset address with its own models URL', stored('deepseek', `${official.baseUrl}/`, `${relay}/models`)],
  ])('keeps both addresses when only the key is replaced: %s', async (_name, runtime) => {
    const { keys, save, saved } = await openEditor(runtime);
    await save({}, { codex: 'fake-typed-key' });
    expect((await saved()).runtimes.codex).toMatchObject({ baseUrl: runtime.baseUrl, modelsUrl: runtime.modelsUrl });
    expect(keys.get('codex')).toBe('fake-typed-key');
  });

  it('uses the shown addresses for a new key when the base URL was changed elsewhere', async () => {
    const { harness, keys, opened, save, saved } = await openEditor(ownRelay);
    const moved = stored('deepseek', 'https://moved.example.test/v1', 'https://moved.example.test/v1/models');
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
      { id: 'mine', name: 'Mine', runtimes: { codex: moved } }, { codex: 'fake-other-key' });
    await save({}, { codex: 'fake-typed-key' });
    const { baseUrl, modelsUrl } = opened.runtimes.codex!;
    expect((await saved()).runtimes.codex).toMatchObject({ baseUrl, modelsUrl });
    expect(keys.get('codex')).toBe('fake-typed-key');
  });

  it('saves the normalised template address with a new key and keeps the models URL', async () => {
    const host = 'https://relay.example.test';
    const { keys, opened, save, saved } = await openEditor(stored('sub2api', host, `${host}/own-models`));
    expect(opened.runtimes.codex!.baseUrl).toBe(`${host}/v1`);
    await save({}, { codex: 'fake-typed-key' });
    expect((await saved()).runtimes.codex).toMatchObject({ baseUrl: `${host}/v1`, modelsUrl: `${host}/own-models` });
    expect(keys.get('codex')).toBe('fake-typed-key');
  });

  it('recognizes the displayed model route when a preset added /v1 to the stored route', async () => {
    const host = 'https://relay.example.test';
    const runtime = stored('sub2api', host, `${host}/own-models`);
    const initial = { ...runtime, models: runtime.models.map(model => ({
      ...model, route: { baseUrl: host, wireProtocol: 'openai-responses' as const },
    })) };
    const { keys, opened, save, saved } = await openEditor(initial);
    const projected = buildUserProvider(await saved(), { presets: BUNDLED_CATALOG.presets });
    const route = projected.models.codex![0]!.route!;
    expect(route.baseUrl).toBe(`${host}/v1`);
    const shown = structuredClone(opened);
    shown.runtimes.codex!.models[0]!.route = route;
    await expect(save({ requestPath: '/model/responses', models: shown.runtimes.codex!.models },
      {}, customProviderEndpoints(shown))).resolves.toEqual({ ok: true });
    expect((await saved()).runtimes.codex).toMatchObject({ baseUrl: host, requestPath: '/model/responses' });
    expect(keys.get('codex')).toBe('fake-old-key');
  });

  it('does not copy a new Gemini key to a runtime moved onto Gemini elsewhere', async () => {
    mountDb();
    const binding = await import('../../maker-host/gemini-image-connection.js');
    const selected = vi.spyOn(binding, 'geminiImageConnectionId').mockReturnValue('google');
    const keys = new Map<string, string>();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: (_id, agent) => keys.get(agent) ?? null,
      storeCustomProviderKey: (_id, agent, key) => { keys.set(agent, key); return true; },
      removeCustomProviderKey: (_id, agent) => { keys.delete(agent); return { success: true }; },
    }));
    const rt = { baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai', wireProtocol: 'openai-chat' as const, models: [] };
    const shown = { ...rt, baseUrl: 'https://proxy.example.test/v1' };
    const opened = { id: 'google', name: 'Google', runtimes: { codex: rt, pi: shown } };
    try {
      await createCustomProvider(opened);
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE,
        { ...opened, runtimes: { codex: rt, pi: { ...rt, modelsUrl: 'https://elsewhere.example.test/models' } } });
      await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, opened, { codex: 'fake-typed-key' },
        { originalEndpoints: customProviderEndpoints(opened) });
      const { pi } = (await getCustomProvider('google'))!.runtimes;
      expect(pi).toMatchObject({ baseUrl: shown.baseUrl });
      expect(pi!.modelsUrl).toBeUndefined();
      expect(keys.get('pi')).toBeUndefined();
    } finally {
      selected.mockRestore();
    }
  });

  it('leaves a request without original addresses as before', async () => {
    const { keys, opened, save, saved } = await openEditor(ownRelay);
    await expect(save({}, {}, null)).resolves.toEqual({ ok: true });
    expect((await saved()).runtimes.codex!.modelsUrl).toBe(opened.runtimes.codex!.modelsUrl);
    expect(keys.has('codex')).toBe(false);
  });

  it.each([
    { requestPath: 1 }, { wireProtocol: 'invalid' }, { routes: [] }, { secret: 'hidden' },
    { routes: { model: { baseUrl: relay, wireProtocol: 'openai-chat', requestPath: '', headers: {} } } },
    { routes: { model: { baseUrl: relay, wireProtocol: 'openai-chat', requestPath: 42 } } },
  ])('rejects an invalid connection snapshot: %j', async edit => {
    const { opened, save, saved } = await openEditor(ownRelay);
    const codex = { ...customProviderEndpoints(opened).codex, ...edit };
    await expect(save({}, {}, { codex })).rejects.toThrow(/INVALID_PARAMS/);
    expect((await saved()).name).toBe('Mine');
  });

  it.each([
    'codex', [], { unknown: { baseUrl: relay } }, { codex: relay }, { codex: {} },
    { codex: { baseUrl: relay, headers: 'x' } }, { codex: { baseUrl: relay, modelsUrl: 1 } },
  ])('rejects malformed original addresses without saving: %j', async (originals) => {
    const { keys, save, saved } = await openEditor(ownRelay);
    await expect(save({}, {}, originals)).rejects.toThrow(/INVALID_PARAMS/);
    expect((await saved()).name).toBe('Mine');
    expect(keys.get('codex')).toBe('fake-old-key');
  });
});

describe('saving a connection from a stale editor', () => {
  const relay = 'https://relay.example.test/v1';
  const moved = 'https://moved.example.test/v1';
  type Runtime = NonNullable<CustomProviderConfig['runtimes']['codex']>;
  const runtimeAt = (baseUrl: string, extra: Partial<Runtime> = {}): Runtime => ({
    baseUrl, modelsUrl: `${baseUrl}/models`, models: [{ id: 'my-model', name: 'My model' }], ...extra,
  });
  const routed = (baseUrl: string, routeUrl: string): Runtime => runtimeAt(baseUrl, {
    models: [{ id: 'my-model', name: 'My model', route: { baseUrl: routeUrl, wireProtocol: 'openai-responses' } }],
  });

  async function openEditor(initial: Runtime, agent: 'codex' | 'claude-code' | 'pi' = 'codex') {
    mountDb();
    const keys = new Map<string, string>();
    const headers = new Map<string, Record<string, string>>();
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({
      readCustomProviderKeyForMutation: (_id, agent) => keys.get(agent) ?? null,
      storeCustomProviderKey: (_id, agent, key) => { keys.set(agent, key); return true; },
      removeCustomProviderKey: (_id, agent) => { keys.delete(agent); return { success: true }; },
      readCustomProviderHeadersForMutation: (_id, agent) => headers.get(agent) ?? null,
      storeCustomProviderHeaders: (_id, agent, value) => { headers.set(agent, value); return true; },
      removeCustomProviderHeaders: (_id, agent) => { headers.delete(agent); return { success: true }; },
    }));
    const write = (channel: string, runtime: Runtime, newKeys: Record<string, string> = {}) =>
      harness.invoke(channel, { id: 'mine', name: 'Mine', runtimes: { [agent]: runtime } }, newKeys);
    await write(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, initial);
    const row = async () => (await getCustomProvider('mine'))!;
    const current = await row();
    const view = buildUserProvider({ ...current, runtimes: { [agent]: {
      ...current.runtimes[agent]!, ...(headers.get(agent) ? { headers: headers.get(agent) } : {}),
    } } }, {});
    const opened = providerViewToCustomProviderConfig(withoutProviderHeaderCredentials({ ...view, connected: true } as ProviderView));
    return {
      keys, headers, opened,
      elsewhere: (runtime: Runtime, newKeys?: Record<string, string>) =>
        write(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, runtime, newKeys),
      save: (edit: Partial<Runtime> = {}, newKeys: Record<string, string> = {}) => {
        const request = structuredClone(opened);
        request.name = 'Renamed';
        Object.assign(request.runtimes[agent]!, edit);
        return harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, request, newKeys,
          { source: 'manual-settings', originalEndpoints: customProviderEndpoints(opened) });
      },
      row, saved: async () => (await row()).runtimes[agent]!,
    };
  }

  it.each(['api', 'piApi'] as const)('keeps a concurrent model protocol and route selected by %s', async field => {
    const agent = field === 'api' ? 'codex' : 'pi';
    const oldRoute = { baseUrl: `${relay}/before`, wireProtocol: 'openai-responses' as const };
    const initial = runtimeAt(relay, {
      wireProtocol: 'openai-responses',
      models: [{ id: 'my-model', name: 'Old model', [field]: 'openai-responses', route: oldRoute }],
    });
    const { elsewhere, save, saved, row } = await openEditor(initial, agent);
    const updatedRoute = { baseUrl: `${relay}/after`, wireProtocol: 'openai-chat' as const };
    await elsewhere({ ...initial, models: [{ ...initial.models[0]!, [field]: 'openai-completions', route: updatedRoute }] });
    await expect(save()).resolves.toEqual({ ok: true });

    const provider = buildUserProvider(await row());
    expect(provider.models[agent]![0]!.route).toMatchObject(updatedRoute);
    expect((await saved()).models[0]).toMatchObject({ [field]: 'openai-completions', route: updatedRoute });
  });

  it.each([
    ['codex', 'supportsImageGeneration', 'openai-responses'],
    ['claude-code', 'supportsDeferredTools', 'anthropic-messages'],
  ] as const)('keeps a concurrent %s protocol together with %s eligibility', async (agent, capability, wireProtocol) => {
    const initial = runtimeAt(relay, { wireProtocol, [capability]: true });
    const { elsewhere, save, saved } = await openEditor(initial, agent);
    await elsewhere({ ...initial, wireProtocol: 'openai-chat', [capability]: false });
    await expect(save()).resolves.toEqual({ ok: true });
    expect(await saved()).toMatchObject({ wireProtocol: 'openai-chat' });
    expect((await saved())[capability]).not.toBe(true);
  });

  it('accepts a deliberate API-only edit and detects concurrent API-only edits on an inherited route', async () => {
    const model = { id: 'my-model', name: 'My model', api: 'openai-responses' as const };
    const initial = runtimeAt(relay, { wireProtocol: 'openai-responses', models: [model] });
    const { elsewhere, save, saved } = await openEditor(initial);
    await expect(save({ models: [{ ...model, api: 'openai-completions' }] })).resolves.toEqual({ ok: true });
    expect((await saved()).models[0]).toMatchObject({ api: 'openai-completions' });

    await elsewhere({ ...initial, models: [{ ...model, api: 'google-generative-ai' }] });
    await expect(save({ models: [{ ...model, api: 'openai-completions' }] })).rejects.toThrow(/provider-connection-changed/);
    expect((await saved()).models[0]).toMatchObject({ api: 'google-generative-ai' });
  });

  it('keeps a switch turned off elsewhere even when the protocol was not changed', async () => {
    const initial = runtimeAt(relay, { wireProtocol: 'openai-responses', supportsImageGeneration: true });
    const { elsewhere, save, saved } = await openEditor(initial);
    await elsewhere({ ...initial, supportsImageGeneration: false });
    await expect(save()).resolves.toEqual({ ok: true });
    expect((await saved()).supportsImageGeneration).not.toBe(true);
  });

  it.each(['Authorization', 'x-api-key', 'api-key'])(
    'never stores a new %s header against an address changed elsewhere', async (name) => {
      const { headers, elsewhere, save, saved } = await openEditor(runtimeAt(relay, { headers: { [name]: 'fake-first' } }));
      await elsewhere(runtimeAt(moved));
      await save({ headers: { [name]: 'fake-typed' } });
      expect(headers.get('codex')).toEqual({ [name]: 'fake-typed' });
      expect(await saved()).toMatchObject({ baseUrl: relay, modelsUrl: `${relay}/models` });
    });

  it.each([
    ['the other save dropped the header', undefined],
    ['the other save replaced the header', { Authorization: 'fake-other' }],
  ])('never stores a re-entered old header against the new address: %s', async (_name, other) => {
    const { headers, elsewhere, save, saved } = await openEditor(runtimeAt(relay, { headers: { Authorization: 'fake-first' } }));
    await elsewhere(runtimeAt(moved, other ? { headers: other } : {}));
    await save({ headers: { Authorization: 'fake-first' } });
    expect(headers.get('codex')).toEqual({ Authorization: 'fake-first' });
    expect((await saved()).baseUrl).toBe(relay);
  });

  it('keeps the other save when the editor is only renamed, because it is never given the saved header', async () => {
    const { opened, headers, elsewhere, save, saved } = await openEditor(runtimeAt(relay, { headers: { Authorization: 'fake-first' } }));
    expect(opened.runtimes.codex!.headers).toBeUndefined();
    await elsewhere(runtimeAt(moved, { headers: { Authorization: 'fake-other' } }));
    await save();
    expect(headers.get('codex')).toEqual({ Authorization: 'fake-other' });
    expect((await saved()).baseUrl).toBe(moved);
  });

  it('keeps the new address when the editor only resends the header already saved for it', async () => {
    const same = { 'X-Trace': 'fake-trace' };
    const { headers, elsewhere, save, saved } = await openEditor(runtimeAt(relay, { headers: same }));
    await elsewhere(runtimeAt(moved, { headers: same }));
    await save({ headers: same });
    expect(headers.get('codex')).toEqual(same);
    expect(await saved()).toMatchObject({ baseUrl: moved, modelsUrl: `${moved}/models` });
  });

  it('never stores a new key against a model list address changed elsewhere', async () => {
    const { keys, elsewhere, save, saved } = await openEditor(runtimeAt(relay));
    await elsewhere(runtimeAt(relay, { modelsUrl: `${moved}/models` }), { codex: 'fake-other-key' });
    await save({}, { codex: 'fake-typed-key' });
    expect(keys.get('codex')).toBe('fake-typed-key');
    expect((await saved()).modelsUrl).toBe(`${relay}/models`);
  });

  it.each([
    ['route equal to the address', relay, moved],
    ['route with its own path', `${relay}/responses-route`, `${moved}/other-route`],
  ])('keeps model routes on the address kept from another save: %s', async (_name, before, after) => {
    const { elsewhere, save, saved } = await openEditor(routed(relay, before));
    await elsewhere(routed(moved, after));
    await expect(save()).resolves.toEqual({ ok: true });
    expect(await saved()).toMatchObject({ baseUrl: moved, models: [{ id: 'my-model', route: { baseUrl: after } }] });
  });

  it('moves the route of a model added in this editor to the kept address', async () => {
    const { opened, elsewhere, save, saved } = await openEditor(routed(relay, relay));
    await elsewhere(runtimeAt(moved, { models: [{ id: 'other-model', name: 'Other' }] }));
    await expect(save({ models: [...opened.runtimes.codex!.models, {
      id: 'added', name: 'Added', route: { baseUrl: `${relay}/added`, wireProtocol: 'openai-responses' },
    }] })).resolves.toEqual({ ok: true });
    const result = await saved();
    expect(result.baseUrl).toBe(moved);
    expect(result.models[0]!.route).toBeUndefined();
    expect(result.models[1]).toMatchObject({ id: 'added', route: { baseUrl: `${new URL(moved).origin}/v1/added` } });
  });

  it.each<[string, { route?: string }, string]>([
    ['moved with the address', { route: '/v2/route-b' }, '/v2/route-b'],
    ['removed there', {}, '/v2'],
  ])('never restores a stale model route after a path-only move on the same origin: %s', async (_name, other, expected) => {
    const origin = new URL(relay).origin;
    const { keys, elsewhere, save, saved } = await openEditor(routed(relay, `${origin}/v1/route-a`));
    await elsewhere(other.route ? routed(`${origin}/v2`, `${origin}${other.route}`) : runtimeAt(`${origin}/v2`), { codex: 'fake-other-key' });
    await expect(save()).resolves.toEqual({ ok: true });
    expect(keys.get('codex')).toBe('fake-other-key');
    const result = await saved();
    expect(result.baseUrl).toBe(`${origin}/v2`);
    expect(result.models[0]!.route?.baseUrl ?? result.baseUrl).toBe(origin + expected);
    if (!other.route) expect(result.models[0]!.route).toBeUndefined();
  });

  it('rejects a protocol change when the route has moved elsewhere', async () => {
    const origin = new URL(relay).origin;
    const { opened, elsewhere, save, saved, keys, row } = await openEditor(routed(relay, `${origin}/v1/route-a`));
    await elsewhere(routed(`${origin}/v2`, `${origin}/v2/route-b`), { codex: 'fake-new' });
    const before = await row();
    await expect(save({ models: [{ ...opened.runtimes.codex!.models[0]!, route: { baseUrl: `${origin}/v1/route-a`, wireProtocol: 'openai-chat' } }] })).rejects.toThrow(/provider-connection-changed/);
    expect(await row()).toEqual(before);
    expect(keys.get('codex')).toBe('fake-new');
    expect((await saved()).models).toMatchObject([{ route: { baseUrl: `${origin}/v2/route-b`, wireProtocol: 'openai-responses' } }]);
  });

  it.each([
    ['removed', '/responses'],
    ['removed model', '/responses'],
    ['new route', '/v2/route-b/custom/responses'],
    ['same protocol', '/v2/route-b/custom/responses'],
    ['changed protocol', '/v2/route-b/custom/responses'],
    ['runtime path', '/runtime/custom/responses'],
    ['runtime only', '/runtime/custom/responses'],
    ['unchanged', '/v1/route-a/responses'],
  ])('resolves the full request URL after saving a model path: %s', async (kind, expected) => {
    const origin = new URL(relay).origin;
    const initial = routed(relay, origin + '/v1/route-a');
    initial.models[0]!.route!.requestPath = '/v1/route-a/responses';
    initial.requestPath = '/v1/old-runtime/responses';
    if (kind === 'runtime only' || kind === 'new route') initial.models = runtimeAt(relay).models;
    const { keys, elsewhere, save, saved, opened, row } = await openEditor(initial);
    if (kind !== 'unchanged') {
      const updated = kind === 'same protocol' || kind === 'changed protocol' || kind === 'new route'
        ? routed(origin, origin + '/v2/route-b') : runtimeAt(origin);
      if (updated.models[0]!.route) updated.models[0]!.route.requestPath = '/v2/route-b/custom/responses';
      if (kind === 'removed model') updated.models = [{ id: 'other', name: 'Other' }];
      if (kind.startsWith('runtime')) updated.requestPath = '/runtime/custom/responses';
      await elsewhere(updated, { codex: 'fake-new' });
    }
    const model = opened.runtimes.codex!.models[0]!;
    if (kind === 'changed protocol') {
      const before = await row();
      await expect(save({ models: [{ ...model, route: { ...model.route!, wireProtocol: 'openai-chat' } }] }))
        .rejects.toThrow(/provider-connection-changed/);
      expect(await row()).toEqual(before);
    } else await save();
    const runtime = await saved();
    const { providerRoutingForModel } = await import('../../maker-host/provider-route.js');
    const { relativeProviderRequestPath } = await import('../../maker-host/codex-custom-provider-route.js');
    const provider = buildUserProvider({ id: 'mine', name: 'Renamed', runtimes: { codex: runtime } }, {});
    const route = providerRoutingForModel(provider, 'codex', 'my-model')!;
    const chat = route.wireProtocol === 'openai-chat';
    expect(chat).toBe(false);
    const path = route.requestPath ?? (chat ? '/chat/completions' : '/responses');
    const relative = relativeProviderRequestPath(route.upstream, path);
    expect(relative).not.toBeNull();
    expect(appendProviderRequestPath(route.upstream, relative!)).toBe(origin + expected);
    if (kind === 'unchanged') expect(runtime.models[0]!.route!.requestPath).toBe('/v1/route-a/responses');
    else {
      expect(keys.get('codex')).toBe('fake-new');
      expect(runtime.requestPath).toBe(kind.startsWith('runtime') ? '/runtime/custom/responses' : undefined);
    }
  });

  it.each<[string, string, boolean]>([
    ['typed', '/second/responses', true],
    ['cleared', '/second/responses', true],
    ['addedRoute', '/second/responses', true],
    ['newModel', '/added/custom', false],
    ['movedRoute', '/next/responses', false],
    ['deletedModel', '/second/responses', false],
    ['runtime', '/second/responses', false],
    ['typedBase', '/second/responses', true],
    ['unchanged', '/v1/typed/responses', false],
    ['identical', '/second/responses', false],
    ['renamed', '/second/chat', false],
    ['onlyRoute', '/next/responses', false],
    ['localProtocol', '/v1/chat/completions', false],
  ])('compares connection edits before saving: %s', async (kind, expected, conflict) => {
    const origin = new URL(relay).origin;
    const initial = ['deletedModel', 'movedRoute', 'onlyRoute'].includes(kind) ? routed(relay, relay + '/old') : runtimeAt(relay);
    initial.requestPath = '/first/responses';
    if (initial.models[0]!.route) initial.models[0]!.route.requestPath = '/first/legacy';
    const { keys, headers, elsewhere, save, saved, row } = await openEditor(initial);
    const updated = ['movedRoute', 'onlyRoute'].includes(kind)
      ? routed(kind === 'onlyRoute' ? relay : origin, origin + '/next') : runtimeAt(origin);
    updated.requestPath = kind === 'onlyRoute' ? initial.requestPath : '/second/responses';
    if (kind === 'deletedModel') updated.models = [{ id: 'another', name: 'Other' }];
    if (kind === 'renamed') Object.assign(updated, { wireProtocol: 'openai-chat', requestPath: '/second/chat' });
    const concurrent = kind !== 'unchanged' && kind !== 'localProtocol';
    if (concurrent) await elsewhere({ ...updated, headers: { 'X-Trace': 'fake-current' } }, { codex: 'fake-new' });
    const before = await row();
    const edit: Partial<Runtime> = {};
    if (kind === 'typed' || kind === 'unchanged') edit.requestPath = '/typed/responses';
    if (kind === 'cleared') edit.requestPath = undefined;
    if (kind === 'typedBase') Object.assign(edit, { baseUrl: origin + '/typed', requestPath: '/typed/responses' });
    if (kind === 'localProtocol') Object.assign(edit, { wireProtocol: 'openai-chat', requestPath: undefined });
    if (kind === 'identical') Object.assign(edit, updated);
    if (kind === 'addedRoute' || kind === 'newModel') edit.models = [{
      id: kind === 'newModel' ? 'new' : 'my-model', name: 'My model',
      route: { baseUrl: origin + '/added', wireProtocol: 'openai-responses', requestPath: '/added/custom' },
    }];
    if (conflict) {
      await expect(save(edit)).rejects.toThrow(/provider-connection-changed/);
      expect(await row()).toEqual(before);
    } else {
      await expect(save(edit)).resolves.toEqual({ ok: true });
      expect((await row()).name).toBe('Renamed');
    }
    if (concurrent) {
      expect(keys.get('codex')).toBe('fake-new');
      expect(headers.get('codex')).toEqual({ 'X-Trace': 'fake-current' });
    }
    const { providerRoutingForModel } = await import('../../maker-host/provider-route.js');
    const { relativeProviderRequestPath } = await import('../../maker-host/codex-custom-provider-route.js');
    const provider = buildUserProvider({ id: 'mine', name: 'Mine', runtimes: { codex: await saved() } }, {});
    const route = providerRoutingForModel(provider, 'codex', kind === 'newModel' ? 'new' : 'my-model')!;
    const chat = route.wireProtocol === 'openai-chat';
    expect(chat).toBe(kind === 'renamed' || kind === 'localProtocol');
    const path = relativeProviderRequestPath(route.upstream, route.requestPath ?? (chat ? '/chat/completions' : '/responses'));
    expect(appendProviderRequestPath(route.upstream, path!)).toBe(origin + expected);
  });
});
describe('saving a stale provider authentication binding', () => {
  const methods = ['none', 'apiKey', 'oauth'] as const;
  type Method = (typeof methods)[number];
  const provider = (method: Method, server: string, login = server): CustomProviderConfig => ({
    id: 'oauth-race',
    name: 'Original',
    auth: method === 'oauth' ? { method, oauth: {
      authorizeUrl: `https://${login}.example.test/authorize`,
      tokenUrl: `https://${login}.example.test/token`,
      clientId: 'fixture-desktop',
      scopes: 'openid',
      modelsDiscoveryUrl: `https://${login}.example.test/models`,
    } } : { method },
    runtimes: { codex: {
      baseUrl: method === 'none' ? `http://127.0.0.1:${server === 'first' ? 18001 : 18002}/v1` : `https://${server}.example.test/v1`,
      models: [{ id: 'model', name: 'Model' }],
    } },
  });

  async function editors(original: CustomProviderConfig, saved: CustomProviderConfig, legacy = false) {
    mountDb();
    const oauthCancel = vi.fn();
    const removeOAuthCredentials = vi.fn(() => () => true);
    const storeCustomProviderKey = vi.fn(() => true);
    const removeCustomProviderKey = vi.fn(() => ({ success: true }));
    const harness = new IpcHarness();
    registerProviderHandlers(harness, makeDeps({ oauthCancel, removeOAuthCredentials, storeCustomProviderKey, removeCustomProviderKey }));
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_CREATE, original);
    const shown = buildUserProvider((await getCustomProvider(original.id))!, { presets: [] });
    const opened = providerViewToCustomProviderConfig({ ...shown, connected: true } as ProviderView);
    const before = customProviderEndpoints(opened);
    if (legacy) delete before.codex!.authBinding;
    await harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, saved,
      saved.auth?.method === 'apiKey' ? { codex: 'fixture-key' } : {});
    const stored = (await getCustomProvider(original.id))!;
    oauthCancel.mockClear();
    removeOAuthCredentials.mockClear();
    storeCustomProviderKey.mockClear();
    removeCustomProviderKey.mockClear();
    const save = (edit?: (config: CustomProviderConfig) => void) => {
      const renamed = { ...structuredClone(opened), name: 'Renamed' };
      edit?.(renamed);
      return harness.invoke(MAKER_INVOKE.PROVIDER_CUSTOM_UPDATE, renamed, {}, { originalEndpoints: before });
    };
    const expectBinding = async (name: string) => {
      const after = (await getCustomProvider(original.id))!;
      expect({ name: after.name, auth: after.auth, baseUrl: after.runtimes.codex!.baseUrl }).toEqual({
        name, auth: stored.auth, baseUrl: stored.runtimes.codex!.baseUrl,
      });
      expect(oauthCancel).not.toHaveBeenCalled();
      expect(removeOAuthCredentials).not.toHaveBeenCalled();
      expect(storeCustomProviderKey).not.toHaveBeenCalled();
      expect(removeCustomProviderKey).not.toHaveBeenCalled();
    };
    return { save, expectBinding, oauthCancel, removeOAuthCredentials };
  }

  it.each([
    ['address and descriptor', 'second', 'second'],
    ['address only', 'second', 'first'],
    ['descriptor only', 'first', 'second'],
  ])('retains the current OAuth %s on a stale rename', async (_label, server, login) => {
    const { save, expectBinding } = await editors(provider('oauth', 'first'), provider('oauth', server, login));
    await expect(save()).resolves.toEqual({ ok: true });
    await expectBinding('Renamed');
  });

  it.each([
    ['address changed on both sides', provider('oauth', 'second', 'first'), (config: CustomProviderConfig) => {
      config.runtimes.codex!.baseUrl = 'https://third.example.test/v1';
    }],
    ['descriptor changed here, address changed there', provider('oauth', 'second', 'first'), (config: CustomProviderConfig) => {
      config.auth = provider('oauth', 'first', 'third').auth;
    }],
    ['address changed here, descriptor changed there', provider('oauth', 'first', 'second'), (config: CustomProviderConfig) => {
      config.runtimes.codex!.baseUrl = 'https://third.example.test/v1';
    }],
    ['descriptor changed on both sides', provider('oauth', 'first', 'second'), (config: CustomProviderConfig) => {
      config.auth = provider('oauth', 'first', 'third').auth;
    }],
  ] as const)('rejects a stale binding edit: %s', async (_label, elsewhere, edit) => {
    const { save, expectBinding } = await editors(provider('oauth', 'first'), elsewhere);
    await expect(save(edit)).rejects.toThrow(/provider-connection-changed/);
    await expectBinding('Original');
  });

  it('accepts two editors choosing the same new OAuth binding', async () => {
    const current = provider('oauth', 'second');
    const { save, expectBinding } = await editors(provider('oauth', 'first'), current);
    await expect(save(config => {
      config.auth = current.auth;
      config.runtimes.codex!.baseUrl = current.runtimes.codex!.baseUrl;
    })).resolves.toEqual({ ok: true });
    await expectBinding('Renamed');
  });

  it('fails closed when a legacy snapshot cannot identify the OAuth descriptor', async () => {
    const { save, expectBinding } = await editors(provider('oauth', 'first'), provider('oauth', 'second'), true);
    await expect(save()).rejects.toThrow(/provider-connection-changed/);
    await expectBinding('Original');
  });

  it('rejects adding a model route while retaining newer OAuth settings', async () => {
    const { save, expectBinding } = await editors(provider('oauth', 'first'), provider('oauth', 'first', 'second'));
    await expect(save(config => {
      config.runtimes.codex!.models.push({
        id: 'new-model', name: 'New model',
        route: { baseUrl: 'https://first.example.test/alternate/v1', wireProtocol: 'openai-responses' },
      });
    })).rejects.toThrow(/provider-connection-changed/);
    await expectBinding('Original');
  });

  it('accepts equivalent authorization-code descriptors during rename', async () => {
    const config = provider('oauth', 'first');
    const { save, expectBinding } = await editors(config, provider('oauth', 'second', 'first'));
    await expect(save(edited => {
      if (edited.auth?.oauth && edited.auth.oauth.flow !== 'device-code')
        edited.auth.oauth.flow = 'authorization-code';
    })).resolves.toEqual({ ok: true });
    await expectBinding('Renamed');
  });

  it('retains a device-code descriptor with the latest address', async () => {
    const current = provider('oauth', 'second');
    current.auth = { method: 'oauth', oauth: {
      flow: 'device-code',
      deviceAuthorizationUrl: 'https://second.example.test/device',
      tokenUrl: 'https://second.example.test/token',
      clientId: 'fixture-desktop',
      scopes: 'openid',
      extraDeviceParams: { audience: 'fixture-device' },
    } };
    const { save, expectBinding } = await editors(provider('oauth', 'first'), current);
    await expect(save()).resolves.toEqual({ ok: true });
    await expectBinding('Renamed');
  });

  it.each(methods.flatMap(from => methods.filter(to => to !== from).map(to => [from, to] as const)))(
    'keeps the latest address and authentication when %s changed to %s',
    async (from, to) => {
      const { save, expectBinding } = await editors(provider(from, 'first'), provider(to, 'second'));
      await expect(save()).resolves.toEqual({ ok: true });
      await expectBinding('Renamed');
    },
  );
});
