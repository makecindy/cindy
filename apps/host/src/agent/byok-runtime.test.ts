import { requestDeltas } from '../../../../packages/anthropic-compat-proxy/src/delta-request.js';
import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  BYOK_CREDENTIALS_PATH,
  BYOK_PLUGIN_ENGINES_CAPABILITY,
  BYOK_PROVIDERS_PATHS,
} from '@cindy/model-providers';
import {
  HOST_INSTANCE_HEADER,
  HOST_IPC_CONTRACT_HEADER,
  hostIpcFingerprint,
} from '@cindy/maker-shared/host-ipc-registry';
import { MODEL_ACCESS_BYOK_IPC } from '../../../../packages/maker-shared/src/hostIpcEntries/modelAccessByok.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { configureSqliteVecExtPath } from '../../../desktop/src/main/localDb/sqliteVecLoader.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import { flushMainLogSync, initLogger, getCurrentMainLogPath } from '../../../desktop/src/main/logger.js';
import { getActiveCatalog, setManagedProviders } from '../../../desktop/src/main/maker-host/active-catalog.js';
import {
  hasCustomProviderKey,
  resolveProviderRouteDecision,
} from '../../../desktop/src/main/maker-host/provider-route.js';
import {
  isInstalledByokProvider,
  readByokCredential,
  readByokInferenceBase,
} from '../../../desktop/src/main/model-access/byokCredentials.js';
import { getByokPricing, setByokPricing } from '../../../desktop/src/main/model-access/byokPricing.js';
import { ownerStoragePrefix } from '../../../desktop/src/main/secrets/providerSecretOwnerKey.js';
import { ServerApiError, type ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { customProviderSecretStorageKey } from '../../../desktop/src/shared/providerSecrets.js';
import type { ByokStatus } from '../../../desktop/src/shared/modelAccess.js';
import { modelAccessByokFamily } from '../assembly/model-access-byok.js';
import { createPreparedLinuxCredentialStore } from '../credentials/store.mjs';
import { createHostIpcRoute } from '../ipc-route.mjs';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostByokCodexRefresher, createHostByokRuntime, type HostByokCredentialStore } from './byok-runtime.js';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostPiNativeProviders } from './pi-native-providers.js';
import { createHostProviderConfig } from './provider-config.js';

const OWNER_A = 'enterprise-member-a';
const OWNER_B = 'enterprise-member-b';
const ORG_A = 'org-enterprise-a';
const ORG_B = 'org-enterprise-b';
const REALM = 'cn';
const FAKE_KEY_A = 'fake-enterprise-key-alpha-9911';
const FAKE_KEY_B = 'fake-enterprise-key-beta-8822';
const FAKE_LOCAL_KEY = 'fake-local-custom-key-do-not-fallback-7733';

const SUITE_LOG_DIR = fs.realpathSync.native(fs.mkdtempSync(join(tmpdir(), 'host-byok-runtime-logs-')));
initLogger({ logDir: SUITE_LOG_DIR, isPackaged: true, level: 'debug', version: 'host-byok-runtime-fixture' });
test.after(() => {
  flushMainLogSync({ enterSyncMode: true });
  try {
    fs.rmSync(SUITE_LOG_DIR, { recursive: true, force: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException)?.code;
    if (code !== 'EBUSY' && code !== 'EPERM') throw error;
  }
});

function providersPayload(
  orgId: string,
  revision: string,
  providers: readonly {
    id: string;
    name?: string;
    connectionRevision?: number;
    models: readonly {
      id: string;
      agents: readonly ('claude-code' | 'codex' | 'pi')[];
      inputCostPerToken?: number;
      outputCostPerToken?: number;
    }[];
    imageBinding?: { enabled: true; modelId: string; wireModel: string; litellmModel: string; supportsEdit: boolean };
  }[],
) {
  return {
    schemaVersion: 3,
    revision,
    organizationId: orgId,
    capabilities: [BYOK_PLUGIN_ENGINES_CAPABILITY],
    providers: providers.map((provider) => ({
      id: provider.id,
      name: provider.name ?? `Enterprise ${provider.id}`,
      connectionRevision: provider.connectionRevision ?? 1,
      ...(provider.imageBinding ? { imageBinding: provider.imageBinding } : {}),
      models: provider.models.map((model) => ({
        id: model.id,
        name: model.id,
        agents: [...model.agents],
        mode: 'chat',
        currency: 'USD',
        inputCostPerToken: model.inputCostPerToken ?? 0.000003,
        outputCostPerToken: model.outputCostPerToken ?? 0.000015,
        contextWindow: 128_000,
        perAgent: Object.fromEntries(
          model.agents.map((agent) => [
            agent,
            { wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-responses' },
          ]),
        ),
      })),
    })),
  };
}

function credentialsPayload(
  orgId: string,
  entries: readonly {
    providerId: string;
    connectionRevision?: number;
    status: 'ready' | 'pending' | 'unavailable';
    endpoint?: string;
    apiKey?: string;
  }[],
) {
  return {
    schemaVersion: 1,
    organizationId: orgId,
    credentials: entries.map((entry) =>
      entry.status === 'ready'
        ? {
            providerId: entry.providerId,
            connectionRevision: entry.connectionRevision ?? 1,
            status: 'ready',
            endpoint: entry.endpoint ?? 'https://enterprise-gateway.invalid',
            apiKey: entry.apiKey ?? FAKE_KEY_A,
          }
        : {
            providerId: entry.providerId,
            connectionRevision: entry.connectionRevision ?? 1,
            status: entry.status,
          },
    ),
  };
}

async function createHostByokFixture(
  t: TestContext,
  options: {
    ownerId?: string;
    profileMode?: 'exclusive' | 'shared';
    now?: () => number;
    onCatalogChanged?: () => void;
    serverApi: <T>(path: string, opts: ApiFetchOptions) => Promise<T>;
  },
) {
  const cleanups: Array<() => unknown> = [];
  const after = (step: () => unknown) => { cleanups.push(step); };
  t.after(async () => {
    let firstError: unknown;
    while (cleanups.length > 0) {
      const step = cleanups.pop()!;
      try { await step(); } catch (err) { firstError ??= err; }
    }
    if (firstError !== undefined) throw firstError;
  });

  const rawRoot = await mkdtemp(join(fs.realpathSync.native(tmpdir()), 'host-byok-runtime-'));
  const root = fs.realpathSync.native(rawRoot);
  const profileDir = join(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  after(() => rm(root, { recursive: true, force: true }));

  const ownerId = options.ownerId ?? OWNER_A;
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: profileDir, ownerId, mode: 'cloud' });

  const layout = hostRuntimeLayout();
  configureSqliteVecExtPath(layout.sqliteVecPath);
  const db = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  const dbClient = createDbClientForHandle(db);
  setCurrentDbClient(dbClient, ownerId);
  after(() => {
    clearCurrentDbClient(dbClient);
    db.db.close();
  });

  const baseCredentials = await createPreparedLinuxCredentialStore({
    userDataDir: profileDir,
    keyPromise: Promise.resolve(randomBytes(16)),
  });
  let writeCount = 0;
  const credentials: HostByokCredentialStore & typeof baseCredentials = {
    ...baseCredentials,
    write(key: string, value: string, assertCommit?: () => void) {
      writeCount += 1;
      baseCredentials.write(key, value, assertCommit);
    },
  };

  let held = false;
  let holdGen = 0;
  let ownerGen = 1;
  let activeOwnerId: string | null = ownerId;
  const statusEvents: ByokStatus[] = [];
  let catalogChanges = 0;
  let pricingChanges = 0;
  let codexChanges = 0;

  const runtime = createHostByokRuntime({
    ownerId,
    credentials,
    profileMode: options.profileMode ?? 'exclusive',
    serverApi: options.serverApi,
    modelAccessApiBaseUrl: () => 'https://model-access.invalid',
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
    assertWritable: () => {
      if (held) throw Object.assign(new Error('Profile is currently held for desktop'), { code: 'PRECONDITION_FAILED' });
    },
    onStatusChange: (status) => { statusEvents.push(status); },
    onCatalogChanged: () => {
      catalogChanges += 1;
      options.onCatalogChanged?.();
    },
    onPricingChanged: () => { pricingChanges += 1; },
    onCodexRoutesChanged: () => { codexChanges += 1; },
    now: options.now,
  });
  after(() => {
    runtime.close();
    setManagedProviders([]);
    setByokPricing({});
  });

  const providerConfig = createHostProviderConfig({
    profileDir,
    ownerId,
    credentials,
    openExternal: async () => {},
    readByokDisplayProviders: (onUnavailable) => runtime.getDisplayProviders(onUnavailable),
    isProfileHeld: () => held,
    profileHoldGeneration: () => holdGen,
  });
  after(async () => { await providerConfig.close(); });
  await providerConfig.loadCatalog({ disableFetch: true });

  const instanceId = 'host-byok-rt-test-1';
  const ctx = {
    byok: () => runtime,
    assertWritable: () => {
      if (held) throw Object.assign(new Error('Profile is currently held for desktop'), { code: 'PRECONDITION_FAILED' });
    },
    ownerIngress: {
      isOwnerCurrent: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) =>
        stamp.dataOwnerId === activeOwnerId && stamp.ownerGeneration === ownerGen,
      isOwnerBoundaryPending: () => false,
    },
  };
  const route = createHostIpcRoute({
    instanceId,
    entries: MODEL_ACCESS_BYOK_IPC,
    bindings: modelAccessByokFamily.bind(ctx as never),
    readOwnerStamp: () => ({ dataOwnerId: activeOwnerId, ownerGeneration: ownerGen }),
    assertWritable: ctx.assertWritable,
    captureReplyScope: () => modelAccessByokFamily.replyScope(ctx as never),
  });
  const callIpc = async (channel: 'model-access:byok-status' | 'model-access:byok-retry') => {
    const entry = MODEL_ACCESS_BYOK_IPC.find((item) => item.channel === channel)!;
    return route.handle({
      channel,
      caller: 'local-api:desktop',
      trustedNativeClient: true,
      headers: {
        [HOST_INSTANCE_HEADER]: instanceId,
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      },
      body: {
        args: [],
        owner: { dataOwnerId: activeOwnerId, ownerGeneration: ownerGen },
      },
    });
  };

  return {
    after,
    root,
    profileDir,
    logDir: SUITE_LOG_DIR,
    credentials,
    runtime,
    providerConfig,
    callIpc,
    statusEvents,
    get writeCount() { return writeCount; },
    get catalogChanges() { return catalogChanges; },
    get pricingChanges() { return pricingChanges; },
    get codexChanges() { return codexChanges; },
    setHeld(next: boolean) {
      if (next !== held) {
        held = next;
        holdGen += 1;
      }
    },
    setOwnerStamp(nextOwnerId: string | null, nextGen: number) {
      activeOwnerId = nextOwnerId;
      ownerGen = nextGen;
    },
  };
}

test('cutover exclusive BYOK exposes enterprise models in selector, routes sends, updates pricing/Codex, and never leaks keys', async (t) => {
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    serverApi: async (requestPath) => {
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        return providersPayload(ORG_A, 'rev-1', [{
          id: 'byok-acme',
          name: 'Acme Enterprise',
          models: [
            { id: 'acme/claude-opus', agents: ['claude-code', 'pi'] },
            { id: 'acme/codex-pro', agents: ['codex', 'pi'] },
          ],
          imageBinding: {
            enabled: true,
            modelId: 'gpt-image-1',
            wireModel: 'gpt-image-1',
            litellmModel: 'openai/gpt-image-1',
            supportsEdit: true,
          },
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        return credentialsPayload(ORG_A, [{
          providerId: 'byok-acme',
          status: 'ready',
          endpoint: 'https://acme-ai.invalid/v1',
          apiKey: FAKE_KEY_A,
        }]) as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  assert.equal(await f.runtime.sync(), true);

  const views = await f.providerConfig.publicViews(false);
  const enterprise = views.find((provider) => provider.id === 'byok-acme');
  assert.ok(enterprise, 'enterprise provider must appear in Host provider selector views');
  assert.equal(enterprise.connected, true);
  assert.equal(enterprise.source, 'organization');
  assert.deepEqual(enterprise.models['claude-code']?.map((m) => m.id), ['acme/claude-opus']);
  assert.deepEqual(enterprise.models.codex?.map((m) => m.id), ['acme/codex-pro']);
  assert.deepEqual(enterprise.models.pi?.map((m) => m.id), ['acme/claude-opus', 'acme/codex-pro']);

  assert.equal(isInstalledByokProvider('byok-acme'), true);
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_A);
  assert.equal(readByokCredential('byok-acme', 'claude-code'), FAKE_KEY_A);
  assert.equal(readByokInferenceBase('byok-acme'), 'https://acme-ai.invalid');
  assert.equal(hasCustomProviderKey('byok-acme', 'codex'), true);

  const codexRoute = await resolveProviderRouteDecision('byok-acme', 'codex', null, 'acme/codex-pro');
  assert.ok(codexRoute?.decision, 'enterprise Codex route must resolve for message send');
  assert.equal(codexRoute.routing.upstream, 'https://acme-ai.invalid/v1');
  assert.equal(codexRoute.decision.upstreamOverride, 'https://acme-ai.invalid/v1');
  assert.equal(codexRoute.decision.headerOverride?.authorization, `Bearer ${FAKE_KEY_A}`);
  const claudeRoute = await resolveProviderRouteDecision('byok-acme', 'claude-code', null, 'acme/claude-opus');
  assert.ok(claudeRoute?.decision, 'enterprise Claude Code route must resolve for message send');
  assert.equal(claudeRoute.routing.upstream, 'https://acme-ai.invalid');
  assert.equal(claudeRoute.decision.upstreamOverride, 'https://acme-ai.invalid');
  assert.equal(claudeRoute.decision.headerOverride?.['x-api-key'], FAKE_KEY_A);

  const pricing = getByokPricing();
  assert.ok(pricing['byok-acme'], 'enterprise reference pricing must be bound');
  assert.ok(f.catalogChanges > 0);
  assert.ok(f.pricingChanges > 0);
  assert.equal(f.codexChanges, 1);
  assert.ok(f.writeCount > 0);

  let codexPrepared = 0;
  let codexFinalized = 0;
  const codexDone = Promise.withResolvers<void>();
  const refreshCodex = createHostByokCodexRefresher({
    getCodexHostChange: () => ({
      listBusyLocalSessionIds: () => [],
      async prepare(assertWritable) {
        assertWritable();
        codexPrepared += 1;
        return { finalize: async () => { codexFinalized += 1; codexDone.resolve(); }, cancel: () => {} };
      },
    }),
    assertWritable: () => {},
  });
  refreshCodex();
  await codexDone.promise;
  assert.equal(codexPrepared, 1);
  assert.equal(codexFinalized, 1);

  const statusReply = await f.callIpc('model-access:byok-status');
  assert.equal(statusReply.status, 200);
  const retryReply = await f.callIpc('model-access:byok-retry');
  assert.equal(retryReply.status, 200);
  const logFile = getCurrentMainLogPath();
  const logText = logFile && fs.existsSync(logFile) ? await readFile(logFile, 'utf8') : '';
  const serialized = JSON.stringify({ views, statusEvents: f.statusEvents, statusReply, retryReply, logText });
  assert.equal(serialized.includes(FAKE_KEY_A), false, 'enterprise secret key must never appear in views, events, replies, or logs');
});

test('local Pi uses the real BYOK compat route only while request delta is enabled', async t => {
  const providerId = 'byok-native-fixture';
  const model = 'fixture-enterprise/responses';
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    serverApi: async requestPath => {
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) return providersPayload(ORG_A, 'fixture-revision', [{
        id: providerId, models: [{ id: model, agents: ['pi'] }],
      }]) as never;
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        return credentialsPayload(ORG_A, [{ providerId, status: 'ready' }]) as never;
      }
      throw new Error(`unexpected fixture path ${requestPath}`);
    },
  });
  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  assert.equal(await f.runtime.sync(), true);
  let enabled = false;
  let ready = false;
  let starts = 0;
  const endpoint = 'http://127.0.0.1:43121';
  const pi = createHostPiNativeProviders({
    userDataDir: process.cwd(), piBinaryPath: null, getCatalog: getActiveCatalog, endpoint: () => endpoint,
    isRequestDeltaEnabled: () => enabled,
    claudeProxy: { isReady: () => ready, async ready() { starts++; ready = true; } },
    providerConfig: f.providerConfig,
  });
  const resolve = (remoteHostId?: string, purpose?: 'startup' | 'preview' | 'live-refresh') =>
    pi.resolvePiNativeProviders({ sessionId: 'native-fixture', workingDir: process.cwd(), providerId, model, remoteHostId, purpose });
  const direct = await resolve();
  const original = direct.providers.find(value => value.id === providerId)!;
  assert.ok(original);
  assert.equal(original.models[0]?.baseUrl ?? original.baseUrl, 'https://enterprise-gateway.invalid/v1');
  assert.ok(Object.values(direct.env).includes(FAKE_KEY_A));
  assert.equal(starts, 0);

  enabled = true;
  const proxied = await resolve();
  const selected = proxied.providers.find(value => value.id === providerId)!;
  assert.ok(selected);
  assert.equal(selected.models[0]?.baseUrl ?? selected.baseUrl, endpoint + '/v1');
  assert.equal(selected.models[0]?.cacheIdentityBaseUrl, 'https://enterprise-gateway.invalid/v1');
  assert.equal(selected.headers?.['x-cindy-pi-provider-id'], providerId);
  assert.equal(selected.headers?.['x-cindy-pi-session-token'], '$CINDY_PI_SESSION_TOKEN');
  assert.equal(Object.values(proxied.env).includes(FAKE_KEY_A), false);
  assert.equal(starts, 1);
  assert.deepEqual(await resolve('remote-fixture'), direct);
  assert.deepEqual(await resolve(undefined, 'preview'), proxied);
  enabled = false;
  const disabled = await resolve(undefined, 'live-refresh');
  assert.deepEqual(disabled.providers.find(value => value.id === providerId), original);
  assert.equal(disabled.env[original.apiKeyEnvVar!], FAKE_KEY_A);
});

test('admin model revocation, unavailable managed provider, and org departure fail closed without falling back to local keys', async (t) => {
  let stage: 'initial' | 'revoked-codex-model' | 'provider-unavailable' = 'initial';
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    serverApi: async (requestPath) => {
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        if (stage === 'initial') {
          return providersPayload(ORG_A, 'rev-1', [{
            id: 'byok-acme',
            models: [
              { id: 'acme/claude-opus', agents: ['claude-code'] },
              { id: 'acme/codex-pro', agents: ['codex'] },
            ],
          }]) as never;
        }
        if (stage === 'revoked-codex-model') {
          return providersPayload(ORG_A, 'rev-2', [{
            id: 'byok-acme',
            connectionRevision: 2,
            models: [{ id: 'acme/claude-opus', agents: ['claude-code'] }],
          }]) as never;
        }
        return providersPayload(ORG_A, 'rev-3', [{
          id: 'byok-acme',
          connectionRevision: 3,
          models: [{ id: 'acme/claude-opus', agents: ['claude-code'] }],
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        if (stage === 'initial') {
          return credentialsPayload(ORG_A, [{ providerId: 'byok-acme', connectionRevision: 1, status: 'ready', apiKey: FAKE_KEY_A }]) as never;
        }
        if (stage === 'revoked-codex-model') {
          return credentialsPayload(ORG_A, [{ providerId: 'byok-acme', connectionRevision: 2, status: 'ready', apiKey: FAKE_KEY_A }]) as never;
        }
        return credentialsPayload(ORG_A, [{ providerId: 'byok-acme', connectionRevision: 3, status: 'unavailable' }]) as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });

  f.credentials.write(
    ownerStoragePrefix(OWNER_A) + customProviderSecretStorageKey('byok-acme', 'codex'),
    FAKE_LOCAL_KEY,
  );

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  assert.equal(await f.runtime.sync(), true);
  assert.equal(f.providerConfig.readKey('byok-acme', 'codex'), FAKE_KEY_A);

  const gateway = readByokInferenceBase('byok-acme')!;
  const platform = requestDeltas.retainGateway(gateway, 'fake-platform-key');
  const original = requestDeltas.retainGateway(gateway, FAKE_KEY_A, 'byok-acme');
  t.after(() => requestDeltas.clear());
  stage = 'revoked-codex-model';
  assert.equal(await f.runtime.sync(), true);
  assert.equal(requestDeltas.isCurrentGateway(original), false);
  assert.equal(requestDeltas.isCurrentGateway(platform), true);
  const afterRevision = requestDeltas.retainGateway(gateway, FAKE_KEY_A, 'byok-acme');
  assert.equal(readByokCredential('byok-acme', 'codex'), null);
  assert.equal(f.providerConfig.readKey('byok-acme', 'codex'), null, 'revoked enterprise agent must never fall back to local custom key');
  const viewsAfterRevoke = await f.providerConfig.publicViews(false);
  const afterRevoke = viewsAfterRevoke.find((p) => p.id === 'byok-acme');
  assert.ok(afterRevoke);
  assert.equal(afterRevoke.models.codex, undefined);
  assert.deepEqual(afterRevoke.models['claude-code']?.map((m) => m.id), ['acme/claude-opus']);

  stage = 'provider-unavailable';
  assert.equal(await f.runtime.sync(), true);
  assert.equal(requestDeltas.isCurrentGateway(afterRevision), false);
  assert.equal(requestDeltas.isCurrentGateway(platform), true);
  assert.equal(isInstalledByokProvider('byok-acme'), true);
  assert.equal(readByokCredential('byok-acme', 'claude-code'), null);
  assert.equal(f.providerConfig.readKey('byok-acme', 'codex'), null);
  const viewsUnavailable = await f.providerConfig.publicViews(false);
  assert.equal(viewsUnavailable.find((p) => p.id === 'byok-acme')?.connected, false);

  f.runtime.setOwner(null, null, null, 2);
  assert.equal(isInstalledByokProvider('byok-acme'), false);
  assert.equal(readByokCredential('byok-acme', 'claude-code'), null);
  assert.deepEqual(getByokPricing(), {});
  const viewsLeftOrg = await f.providerConfig.publicViews(false);
  assert.equal(viewsLeftOrg.some((p) => p.id === 'byok-acme'), false);
});

test('owner switch immediately invalidates previous owner keys and discards in-flight sync', async (t) => {
  const inflightCreds = Promise.withResolvers<unknown>();
  const credsDispatched = Promise.withResolvers<void>();
  let call = 0;
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    serverApi: async (requestPath) => {
      call += 1;
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        return providersPayload(ORG_A, `rev-${call}`, [{
          id: 'byok-org-a',
          models: [{ id: 'a/model', agents: ['codex'] }],
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        if (call === 2) {
          return credentialsPayload(ORG_A, [{ providerId: 'byok-org-a', status: 'ready', apiKey: FAKE_KEY_A }]) as never;
        }
        credsDispatched.resolve();
        return inflightCreds.promise as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  assert.equal(await f.runtime.sync(), true);
  assert.equal(readByokCredential('byok-org-a', 'codex'), FAKE_KEY_A);

  const pendingRefresh = f.runtime.sync();
  await credsDispatched.promise;
  const writesBeforeSwitch = f.writeCount;

  f.setOwnerStamp(OWNER_B, 2);
  f.runtime.setOwner(OWNER_B, REALM, ORG_B, 2);
  assert.equal(readByokCredential('byok-org-a', 'codex'), null);
  assert.equal(isInstalledByokProvider('byok-org-a'), false);
  assert.equal(getActiveCatalog().providers.some((p) => p.id === 'byok-org-a'), false);

  inflightCreds.resolve(credentialsPayload(ORG_A, [{ providerId: 'byok-org-a', status: 'ready', apiKey: FAKE_KEY_B }]));
  await pendingRefresh.catch(() => false);
  assert.equal(readByokCredential('byok-org-a', 'codex'), null);
  assert.equal(f.writeCount, writesBeforeSwitch, 'stale in-flight sync after owner switch must not write cache');
});

test('profile write-hold refuses sync and guarantees zero cache writes during hold, then resumes once on release', async (t) => {
  const fetchStarted = Promise.withResolvers<void>();
  const fetchGate = Promise.withResolvers<void>();
  const resumedCreds = Promise.withResolvers<void>();
  let holdTriggered = false;
  let postReleaseProviderFetches = 0;
  let postReleaseCredFetches = 0;
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    serverApi: async (requestPath, opts) => {
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        if (!holdTriggered) {
          holdTriggered = true;
          fetchStarted.resolve();
          await fetchGate.promise;
          opts.signal?.throwIfAborted();
        }
        postReleaseProviderFetches += 1;
        return providersPayload(ORG_A, 'rev-1', [{
          id: 'byok-acme',
          models: [{ id: 'acme/codex-pro', agents: ['codex'] }],
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        postReleaseCredFetches += 1;
        resumedCreds.resolve();
        return credentialsPayload(ORG_A, [{ providerId: 'byok-acme', status: 'ready', apiKey: FAKE_KEY_A }]) as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  f.setHeld(true);
  await assert.rejects(() => f.runtime.sync(), /Profile is currently held/);
  assert.equal(f.writeCount, 0);

  f.setHeld(false);
  const inflight = f.runtime.sync();
  await fetchStarted.promise;
  f.setHeld(true);
  f.runtime.notifyWriteAuthorityLost();
  fetchGate.resolve();
  await assert.rejects(() => inflight, /Profile is currently held|write authority|ABORT/i);
  assert.equal(f.writeCount, 0, 'entering hold mid-sync must write zero cache entries');
  await assert.rejects(() => f.runtime.sync(), /Profile is currently held/);

  f.setHeld(false);
  f.runtime.resumeAfterProfileHold();
  f.runtime.resumeAfterProfileHold();
  await resumedCreds.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  f.runtime.resumeAfterProfileHold();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(postReleaseProviderFetches, 1, 'releasing hold must resume sync exactly once');
  assert.equal(postReleaseCredFetches, 1, 'releasing hold must fetch credentials exactly once');
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_A);
  assert.ok(f.writeCount > 0, 'releasing hold resumes sync and writes encrypted cache');
});

test('offline unexpired cache (<24h) keeps working while expired cache (>24h) fails clearly', async (t) => {
  let clock = 1_700_000_000_000;
  let online = true;
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    now: () => clock,
    serverApi: async (requestPath) => {
      if (!online) throw new ServerApiError('BYOK_UNAVAILABLE', 503, 'offline');
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        return providersPayload(ORG_A, 'rev-1', [{
          id: 'byok-offline',
          models: [{ id: 'off/codex', agents: ['codex'] }],
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        return credentialsPayload(ORG_A, [{ providerId: 'byok-offline', status: 'ready', apiKey: FAKE_KEY_A }]) as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  assert.equal(await f.runtime.sync(), true);
  assert.ok(f.writeCount > 0);
  f.runtime.close();

  f.credentials.write(
    ownerStoragePrefix(OWNER_A) + customProviderSecretStorageKey('byok-offline', 'codex'),
    FAKE_LOCAL_KEY,
  );
  let offlineMode: 'down' | 'partial-creds-503' | 'empty-live' | 'v2-only' = 'down';
  online = false;
  clock += 12 * 3_600_000;
  const freshOffline = createHostByokRuntime({
    ownerId: OWNER_A,
    credentials: f.credentials,
    profileMode: 'exclusive',
    serverApi: async (requestPath) => {
      if (offlineMode === 'down') throw new ServerApiError('BYOK_UNAVAILABLE', 503, 'offline');
      if (offlineMode === 'partial-creds-503') {
        if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
          return providersPayload(ORG_A, 'rev-1', [{
            id: 'byok-offline',
            models: [{ id: 'off/codex', agents: ['codex'] }],
          }]) as never;
        }
        throw new ServerApiError('BYOK_UNAVAILABLE', 503, 'creds unavailable');
      }
      if (offlineMode === 'empty-live') {
        return providersPayload(ORG_A, 'rev-empty', []) as never;
      }
      if (requestPath === BYOK_PROVIDERS_PATHS[0]) {
        throw new ServerApiError('INVALID_PARAMS', 400, 'v3 unsupported');
      }
      if (requestPath === BYOK_PROVIDERS_PATHS[1]) {
        return {
          ...providersPayload(ORG_A, 'rev-v2', [{
            id: 'byok-v2',
            models: [{ id: 'v2/codex', agents: ['codex'] }],
          }]),
          schemaVersion: 2,
          capabilities: undefined,
        } as never;
      }
      return credentialsPayload(ORG_A, [{ providerId: 'byok-v2', status: 'ready', apiKey: FAKE_KEY_B }]) as never;
    },
    modelAccessApiBaseUrl: () => 'https://model-access.invalid',
    now: () => clock,
  });
  f.after(() => freshOffline.close());
  freshOffline.setOwner(OWNER_A, REALM, ORG_A, 2);
  assert.equal(readByokCredential('byok-offline', 'codex'), FAKE_KEY_A, 'unexpired offline cache (<24h) must load and stay usable');
  assert.equal(await freshOffline.sync(), false);
  assert.equal(readByokCredential('byok-offline', 'codex'), FAKE_KEY_A);
  const viewsOffline = await f.providerConfig.publicViews(false);
  assert.equal(viewsOffline.find((p) => p.id === 'byok-offline')?.connected, true);

  clock += 13 * 3_600_000;
  const expiredIpcRoute = createHostIpcRoute({
    instanceId: 'host-byok-expired-ipc',
    entries: MODEL_ACCESS_BYOK_IPC,
    bindings: modelAccessByokFamily.bind({
      byok: () => freshOffline,
      assertWritable: () => {},
      ownerIngress: {
        isOwnerCurrent: (stamp: { dataOwnerId: string | null; ownerGeneration: number }) =>
          stamp.dataOwnerId === OWNER_A && stamp.ownerGeneration === 2,
        isOwnerBoundaryPending: () => false,
      },
    } as never),
    readOwnerStamp: () => ({ dataOwnerId: OWNER_A, ownerGeneration: 2 }),
    assertWritable: () => {},
    captureReplyScope: () => modelAccessByokFamily.replyScope({ byok: () => freshOffline } as never),
  });
  const callExpiredIpc = (channel: 'model-access:byok-status' | 'model-access:byok-retry') => {
    const entry = MODEL_ACCESS_BYOK_IPC.find((item) => item.channel === channel)!;
    return expiredIpcRoute.handle({
      channel,
      caller: 'local-api:desktop',
      trustedNativeClient: true,
      headers: {
        [HOST_INSTANCE_HEADER]: 'host-byok-expired-ipc',
        [HOST_IPC_CONTRACT_HEADER]: hostIpcFingerprint(entry),
      },
      body: { args: [], owner: { dataOwnerId: OWNER_A, ownerGeneration: 2 } },
    });
  };
  assert.equal(readByokCredential('byok-offline', 'codex'), null, 'in-process cache must expire after 24h offline');
  assert.equal(f.providerConfig.readKey('byok-offline', 'codex'), null, 'expired enterprise provider must never fall back to local custom key');
  const expiredStatusIpc = await callExpiredIpc('model-access:byok-status');
  assert.equal(expiredStatusIpc.status, 200, 'in-process expiry must not trigger spurious OWNER_CHANGED on byok-status');
  assert.deepEqual(expiredStatusIpc.body, { ok: true, result: { state: 'failed', providers: [] } });
  const viewsExpired = await f.providerConfig.publicViews(false);
  assert.equal(viewsExpired.find((p) => p.id === 'byok-offline')?.connected ?? false, false);
  assert.deepEqual(await freshOffline.getStatus(), { state: 'failed', providers: [] });

  offlineMode = 'partial-creds-503';
  await freshOffline.sync();
  assert.equal(readByokCredential('byok-offline', 'codex'), null, 'partial online recovery with 503 credentials must never resurrect expired keys');
  assert.equal(f.providerConfig.readKey('byok-offline', 'codex'), null);

  offlineMode = 'empty-live';
  const recoveredRetryIpc = await callExpiredIpc('model-access:byok-retry');
  assert.equal(recoveredRetryIpc.status, 200, 'byok-retry after expiry must not trigger spurious OWNER_CHANGED');
  assert.deepEqual(recoveredRetryIpc.body, { ok: true, result: { state: 'ready', providers: [] } });
  assert.deepEqual(await freshOffline.getStatus(), { state: 'ready', providers: [] }, 'empty live directory must clear sticky cacheExpired state');

  offlineMode = 'v2-only';
  await freshOffline.sync();
  assert.equal(readByokCredential('byok-v2', 'codex'), FAKE_KEY_B);
  clock += 25 * 3_600_000;
  assert.equal(readByokCredential('byok-v2', 'codex'), null, 'v2 fallback sync must still enforce 24h TTL');
  assert.deepEqual(await freshOffline.getStatus(), { state: 'failed', providers: [] });
  freshOffline.close();

  const expiredColdStart = createHostByokRuntime({
    ownerId: OWNER_A,
    credentials: f.credentials,
    profileMode: 'exclusive',
    serverApi: async () => { throw new ServerApiError('BYOK_UNAVAILABLE', 503, 'offline'); },
    modelAccessApiBaseUrl: () => 'https://model-access.invalid',
    now: () => clock,
  });
  f.after(() => expiredColdStart.close());
  expiredColdStart.setOwner(OWNER_A, REALM, ORG_A, 3);
  assert.equal(readByokCredential('byok-offline', 'codex'), null, 'expired cache (>24h) on cold start must not be loaded');
  assert.equal(isInstalledByokProvider('byok-offline'), false);
  assert.equal(await expiredColdStart.sync(), false);
  assert.deepEqual(await expiredColdStart.getStatus(), { state: 'failed', providers: [] });
});

test('single-writer boundary: shared profile mode refuses sync and never writes cache or binds exclusive credentials', async (t) => {
  let serverCalls = 0;
  const f = await createHostByokFixture(t, {
    profileMode: 'shared',
    serverApi: async () => {
      serverCalls += 1;
      throw new Error('shared mode must not fetch BYOK');
    },
  });

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  f.runtime.syncBackground();
  await new Promise<void>((resolve) => setImmediate(resolve));
  await assert.rejects(() => f.runtime.sync(), /exclusive profile write access/);
  const retryReply = await f.callIpc('model-access:byok-retry');
  assert.equal(retryReply.status, 409);
  assert.equal((retryReply.body as { error?: { code?: string } }).error?.code, 'PRECONDITION_FAILED');
  await f.runtime.getDisplayProviders();
  await f.runtime.getStatus();
  assert.equal(serverCalls, 0);
  assert.equal(f.writeCount, 0);
  assert.equal(readByokCredential('byok-acme', 'codex'), null);
});

test('throttled read refresh recovers after startup failure, tracks server updates without loops, auto-resyncs on 24h expiry, and defers during hold', async (t) => {
  let clock = 1_700_000_000_000;
  let stage: 'startup-fail' | 'v1' | 'v2' | 'expiry-offline' | 'expiry-resync' | 'post-hold' = 'startup-fail';
  let providerFetches = 0;
  let credFetches = 0;
  let catalogChangeNotifications = 0;
  let nextStageSettled = Promise.withResolvers<void>();
  let v1Gate = Promise.withResolvers<void>();
  let v1FetchDispatched = Promise.withResolvers<void>();
  let runtimeRef: ReturnType<typeof createHostByokRuntime> | null = null;

  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    now: () => clock,
    onCatalogChanged: () => {
      catalogChangeNotifications += 1;
      void runtimeRef?.getDisplayProviders();
      void runtimeRef?.getStatus();
    },
    serverApi: async (requestPath) => {
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        providerFetches += 1;
        if (stage === 'startup-fail' || stage === 'expiry-offline') {
          nextStageSettled.resolve();
          throw new ServerApiError('BYOK_UNAVAILABLE', 503, 'transient error');
        }
        if (stage === 'v1') {
          v1FetchDispatched.resolve();
          await v1Gate.promise;
          return providersPayload(ORG_A, 'rev-1', [{
            id: 'byok-acme',
            connectionRevision: 1,
            models: [{ id: 'acme/model-v1', agents: ['codex'] }],
          }]) as never;
        }
        if (stage === 'v2') {
          return providersPayload(ORG_A, 'rev-2', [{
            id: 'byok-acme',
            connectionRevision: 2,
            models: [{ id: 'acme/model-v2', agents: ['codex'] }],
          }]) as never;
        }
        if (stage === 'expiry-resync') {
          return providersPayload(ORG_A, 'rev-3', [{
            id: 'byok-acme',
            connectionRevision: 3,
            models: [{ id: 'acme/model-v3', agents: ['codex'] }],
          }]) as never;
        }
        return providersPayload(ORG_A, 'rev-4', [{
          id: 'byok-acme',
          connectionRevision: 4,
          models: [{ id: 'acme/model-v4', agents: ['codex'] }],
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        credFetches += 1;
        const rev = stage === 'v1' ? 1 : stage === 'v2' ? 2 : stage === 'expiry-resync' ? 3 : 4;
        const apiKey = stage === 'v2' || stage === 'post-hold' ? FAKE_KEY_B : FAKE_KEY_A;
        queueMicrotask(() => nextStageSettled.resolve());
        return credentialsPayload(ORG_A, [{ providerId: 'byok-acme', connectionRevision: rev, status: 'ready', apiKey }]) as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });
  runtimeRef = f.runtime;

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  f.runtime.syncBackground();
  await nextStageSettled.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerFetches, 1);
  assert.equal((await f.runtime.getStatus()).state, 'failed');

  clock += 30_000;
  stage = 'v1';
  assert.deepEqual(await f.runtime.getDisplayProviders(), []);
  assert.equal((await f.runtime.getStatus()).state, 'failed');
  assert.equal(providerFetches, 1, 'failed startup sync must still obey the 60s read throttle');

  clock += 30_000;
  nextStageSettled = Promise.withResolvers<void>();
  const immediateRead = await f.runtime.getDisplayProviders();
  assert.deepEqual(immediateRead, [], 'read must return immediately without awaiting background refresh');
  await v1FetchDispatched.promise;
  assert.deepEqual(await f.runtime.getDisplayProviders(), []);
  await f.runtime.getStatus();
  assert.equal(providerFetches, 2, 'concurrent reads within 60s must trigger only one background request');
  v1Gate.resolve();
  await nextStageSettled.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_A);
  assert.equal(providerFetches, 2, 'catalog change notification re-reads must not trigger refresh loops');
  assert.equal(credFetches, 1);

  clock += 45_000;
  stage = 'v2';
  await f.runtime.getDisplayProviders();
  await f.runtime.getStatus();
  assert.equal(providerFetches, 2, 'reads within 60s after success must not trigger another fetch');

  clock += 16_000;
  nextStageSettled = Promise.withResolvers<void>();
  await f.runtime.getDisplayProviders();
  await f.runtime.getDisplayProviders();
  await nextStageSettled.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerFetches, 3, 'normal catalog read after 60s refreshes server model and key updates once');
  assert.equal(credFetches, 2);
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_B);
  const v2Views = await f.providerConfig.publicViews(false);
  assert.deepEqual(v2Views.find((p) => p.id === 'byok-acme')?.models.codex?.map((m) => m.id), ['acme/model-v2']);
  assert.ok(catalogChangeNotifications >= 2);

  stage = 'expiry-offline';
  nextStageSettled = Promise.withResolvers<void>();
  clock += 24 * 3_600_000 + 1;
  assert.deepEqual(await f.runtime.getDisplayProviders(), [], 'expired read immediately clears stale catalog while resync starts in background');
  await nextStageSettled.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerFetches, 4, '24h expiry must immediately attempt a replacement sync');

  clock += 10_000;
  assert.deepEqual(await f.runtime.getDisplayProviders(), []);
  assert.deepEqual(await f.runtime.getStatus(), { state: 'failed', providers: [] });
  assert.equal(providerFetches, 4, 'repeated reads while offline after 24h expiry must still obey the 60s throttle');

  stage = 'expiry-resync';
  clock += 51_000;
  nextStageSettled = Promise.withResolvers<void>();
  assert.deepEqual(await f.runtime.getDisplayProviders(), []);
  await nextStageSettled.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerFetches, 5, 'throttled read after 60s recovers once server comes back online after 24h expiry');
  assert.equal(credFetches, 3);
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_A);
  const v3Views = await f.providerConfig.publicViews(false);
  assert.deepEqual(v3Views.find((p) => p.id === 'byok-acme')?.models.codex?.map((m) => m.id), ['acme/model-v3']);

  stage = 'post-hold';
  clock += 61_000;
  f.setHeld(true);
  await f.runtime.getDisplayProviders();
  await f.runtime.getStatus();
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerFetches, 5, 'reads during profile hold must not dispatch network requests');

  nextStageSettled = Promise.withResolvers<void>();
  f.setHeld(false);
  f.runtime.resumeAfterProfileHold();
  f.runtime.resumeAfterProfileHold();
  await nextStageSettled.promise;
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(providerFetches, 6, 'releasing profile hold must resume deferred refresh exactly once');
  assert.equal(credFetches, 4);
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_B);
});

test('cold start with expired BYOK cache blocks fallback to same-id local custom key without blocking user-named byok-* custom providers', async (t) => {
  let clock = 1_700_000_000_000;
  const f = await createHostByokFixture(t, {
    profileMode: 'exclusive',
    now: () => clock,
    serverApi: async (requestPath) => {
      if ((BYOK_PROVIDERS_PATHS as readonly string[]).includes(requestPath)) {
        return providersPayload(ORG_A, 'rev-cold-1', [{
          id: 'byok-acme',
          models: [{ id: 'acme/codex', agents: ['codex'] }],
        }]) as never;
      }
      if (requestPath === BYOK_CREDENTIALS_PATH) {
        return credentialsPayload(ORG_A, [{ providerId: 'byok-acme', status: 'ready', apiKey: FAKE_KEY_A }]) as never;
      }
      throw new Error(`unexpected path ${requestPath}`);
    },
  });

  f.runtime.setOwner(OWNER_A, REALM, ORG_A, 1);
  assert.equal(await f.runtime.sync(), true);
  assert.equal(readByokCredential('byok-acme', 'codex'), FAKE_KEY_A);
  f.runtime.close();

  f.credentials.write(
    ownerStoragePrefix(OWNER_A) + customProviderSecretStorageKey('byok-acme', 'codex'),
    FAKE_LOCAL_KEY,
  );
  f.credentials.write(
    ownerStoragePrefix(OWNER_A) + customProviderSecretStorageKey('byok-user-custom', 'codex'),
    FAKE_KEY_B,
  );

  clock += 25 * 3_600_000;
  const coldOffline = createHostByokRuntime({
    ownerId: OWNER_A,
    credentials: f.credentials,
    profileMode: 'exclusive',
    serverApi: async () => { throw new ServerApiError('BYOK_UNAVAILABLE', 503, 'offline'); },
    modelAccessApiBaseUrl: () => 'https://model-access.invalid',
    now: () => clock,
  });
  f.after(() => coldOffline.close());
  coldOffline.setOwner(OWNER_A, REALM, ORG_A, 2);

  assert.equal(readByokCredential('byok-acme', 'codex'), null, 'expired cache credentials must not load on cold start');
  assert.equal(isInstalledByokProvider('byok-acme'), true, 'expired cache provider id must remain guarded on cold start');
  assert.equal(f.providerConfig.readKey('byok-acme', 'codex'), null, 'cold start with expired cache must refuse fallback to same-id local custom key');
  assert.equal(f.providerConfig.readKey('byok-user-custom', 'codex'), FAKE_KEY_B, 'unrelated user-created byok-* custom provider must still read its local key');
  assert.equal(await coldOffline.sync(), false);
  assert.equal(f.providerConfig.readKey('byok-acme', 'codex'), null, 'failed offline sync must keep blocking same-id local custom key fallback');

  coldOffline.setOwner(OWNER_B, REALM, ORG_B, 3);
  assert.equal(isInstalledByokProvider('byok-acme'), false, 'switching owner must clear previous owner expired provider guards');
});
