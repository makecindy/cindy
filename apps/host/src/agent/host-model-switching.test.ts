import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setImmediate as nextTurn } from 'node:timers/promises';
import test from 'node:test';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket from 'ws';
import type { ProviderView } from '@cindy/model-providers';
import { DeviceLinkClient, PROTOCOL_VERSION } from '@cindy/device-link';
import { MAKER_INVOKE } from '../../../desktop/src/main/maker-ipc/channels.ts';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { createHandleSetModel } from '../../../desktop/src/main/maker-ipc/sessionRuntimeSelectionApply.ts';
import { validateGhostManifest } from '@cindy/plugin-protocol';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.ts';
import { configurePluginHarnessRegistry, reconcilePluginHarnesses } from '../../../desktop/src/main/cindy-brain/pluginHarnesses.ts';
import { readModelDisableOverrides } from '../../../desktop/src/main/maker-host/model-disable-store.ts';
import { listPluginEngineViews } from '../../../desktop/src/main/maker-ipc/pluginEnginesIpc.ts';
import { validateHostBotModelRoute } from './companion-settings.ts';
import {
  botProfiles,
  botProfileVersions,
  botSessionLinks,
  messages,
  sessions,
} from '../../../desktop/src/main/localDb/schema.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostRuntimeSelection } from './runtime-selection.ts';
import { createHostDeviceLink } from '../device-link.ts';
import { createEventHub } from '../events.mjs';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';

async function waitFor(condition: () => boolean) {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error('Timed out waiting for test relay');
    await nextTurn();
  }
}

const SEED = 20261223;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function openSessionDb(ownerId: string) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, messages, botProfiles, botProfileVersions, botSessionLinks]) {
    sqlite.exec(
      `CREATE TABLE "${getTableName(table)}" (${Object.values(getTableColumns(table))
        .map(column => `"${column.name}" ${column.getSQLType()}`)
        .join(',')})`,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  setCurrentDbClient(db, ownerId);
  return { sqlite, db };
}

function syntheticProviders(connectedB = true): ProviderView[] {
  return [
    {
      id: 'anthropic',
      name: 'Provider A',
      source: 'builtin',
      connected: true,
      agents: ['claude-code', 'pi'],
      routing: { 'claude-code': { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        'claude-code': [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        pi: [{ id: 'claude-sonnet-4-6', name: 'Claude Sonnet Pi', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
    } as unknown as ProviderView,
    {
      id: 'openai-alt',
      name: 'Provider B',
      source: 'user',
      connected: connectedB,
      agents: ['codex', 'pi'],
      routing: { codex: { kind: 'api' }, pi: { kind: 'api' } },
      models: {
        codex: [{ id: 'gpt-5.4', name: 'GPT 5.4', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
        pi: [{ id: 'gpt-5.4-pi', name: 'GPT 5.4 Pi', efforts: ['low', 'medium', 'high'], defaultEffort: 'medium', defaultEnabled: true }],
      },
    } as unknown as ProviderView,
  ];
}

test('property(seed=20261223): Device Link SWITCH_SESSION_AGENT accepts local { agentDeviceId: null } and still rejects remote agentDeviceId', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-switch-dl-'));
  const ownerId = 'owner-switch-dl';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openSessionDb(ownerId);
  const relay = await startClassicDeviceLinkRelay({ devices: ['host', 'desktop'] } as never);
  const hub = createEventHub();

  const forwardedSwitches: Array<Record<string, unknown>> = [];
  const hostLink = createHostDeviceLink({
    profileDir,
    worktree: createHostWorktreeLifecycle(profileDir),
    canRegister: () => true,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    version: '0.1.198',
    subscribe: hub.subscribe,
    invoke: async (route: string, body: Record<string, unknown>) => {
      if (route === '/api/sessions/switch-agent') {
        forwardedSwitches.push(body);
        return { status: 200, body: { deferred: true, intent: { targetAgentKind: body.targetAgentKind, model: body.model, providerId: body.providerId } } };
      }
      return { status: 200, body: {} };
    },
    createWebSocket: (target: string, headers: Record<string, string>) => new WebSocket(target, { headers }) as never,
  } as never);

  const desktop = new DeviceLinkClient({
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-desktop',
    getHello: () => ({ deviceName: 'desktop', platform: 'win32', appVersion: '0.1.198', remoteControlEnabled: false, busy: false }),
    createWebSocket: (target, headers) => new WebSocket(target, { headers }) as never,
  });

  t.after(async () => {
    desktop.stop();
    await hostLink.stop();
    await relay.close();
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  await hostLink.setEnabled(true);
  desktop.start();
  await waitFor(() => hostLink.state().status === 'online' && desktop.getStatus() === 'online');
  await desktop.openLink('host', { controllerName: 'desktop', protocolVersion: PROTOCOL_VERSION, appVersion: '0.1.198' });

  const rand = createRng(SEED);
  const pairs: Array<[string, string, string]> = [
    ['codex', 'gpt-5.4', 'openai-alt'],
    ['pi', 'gpt-5.4-pi', 'openai-alt'],
    ['claude-code', 'claude-sonnet-4-6', 'anthropic'],
    ['acp', 'default', 'acp-plugin:fixture:engine'],
  ];

  for (let round = 0; round < 10; round++) {
    const [targetKind, model, providerId] = pairs[Math.floor(rand() * pairs.length)]!;
    const localSwitch = await desktop.invoke('host', {
      channel: MAKER_INVOKE.SWITCH_SESSION_AGENT,
      args: [`sess-${round}`, targetKind, model, providerId, 'medium', false, { agentDeviceId: null }, undefined],
    }, 8_000);
    assert.equal(
      localSwitch.ok,
      true,
      `seed=${SEED} round=${round}: local cross-framework switch with { agentDeviceId: null } failed: ${JSON.stringify(localSwitch)}`,
    );

    const remoteSwitch = await desktop.invoke('host', {
      channel: MAKER_INVOKE.SWITCH_SESSION_AGENT,
      args: [`sess-${round}`, targetKind, model, providerId, 'medium', false, { agentDeviceId: 'other-mac' }, undefined],
    }, 8_000);
    assert.equal(remoteSwitch.ok, false, `seed=${SEED} round=${round}: remote agentDeviceId must still be rejected`);
    assert.match(remoteSwitch.error.message, /UNSUPPORTED_CAPABILITY/);
  }
  assert.equal(forwardedSwitches.length, 10);
});

test('property(seed=20261223): staged cross-provider and cross-framework switch persists across Host restart and restores before next turn', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-switch-restart-'));
  const ownerId = 'owner-switch-restart';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openSessionDb(ownerId);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const makeSelection = () => createHostRuntimeSelection({
    getMaker: () => ({
      getSession: () => undefined,
      getSessionMeta: async () => null,
      listActiveSessions: () => [],
      closeSession: async () => undefined,
      closeSessionIfCurrent: async () => undefined,
      getCapabilities: () => ({ permissionModes: [{ id: 'ask' }, { id: 'auto' }] }),
    }) as never,
    getMakerIfReady: () => null,
    publish: () => {},
    createDbMessage: async () => ({ id: 'm1' }),
    pendingHandoff: {
      set: () => 1,
      readGeneration: () => 0,
    },
    listProviderViews: async () => syntheticProviders(true),
    userDataDir: profileDir,
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    contextWindowBudgetChangesEffectiveWindow: () => false,
    codexProxyAuthInjectionState: () => null,
    inputQueue: {
      canSettleTurnControls: () => true,
      isTurnRunning: () => false,
      retryTurnSettlement: () => {},
      cancelDeferredQuietArchive: () => {},
      discardWorkingDirectoryRecovery: () => {},
      refreshQueuedRoute: () => {},
      wakeSession: () => {},
      sessionDbAgentKind: () => null,
      startPorts: () => ({}) as never,
      contextRecoveryRollover: () => null,
      profileRouteStartupSignal: () => new AbortController().signal,
      accountSelectionReplay: () => undefined,
      recordRuntimeControlError: () => {},
      isHeldForDesktop: () => false,
      cancelUsageLimitWait: () => {},
    } as never,
    readProviderGroupBinding: () => null,
    readProviderGroup: () => null,
    log: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
  });

  sqlite.exec(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, working_dir, created_at, updated_at)
    VALUES ('sess-restart-1', 'desktop', 'Restart Test', 'active', 'cc', 'claude-sonnet-4-6', 'anthropic', '/tmp/work', 100, 100);
  `);

  const beforeRestart = makeSelection();
  await beforeRestart.switchAgent({
    sessionId: 'sess-restart-1',
    targetAgentKind: 'codex',
    model: 'gpt-5.4',
    providerId: 'openai-alt',
    effort: 'medium',
    fastMode: false,
  });
  const stagedBefore = beforeRestart.projectIntent('sess-restart-1');
  assert.equal(stagedBefore?.targetAgentKind, 'codex');
  assert.equal(stagedBefore?.providerId, 'openai-alt');

  const afterRestart = makeSelection();
  const restored = await (afterRestart as unknown as {
    restoreAndProjectIntent?: (sessionId: string) => Promise<{ targetAgentKind?: string; providerId?: string | null; model?: string } | null>;
  }).restoreAndProjectIntent?.('sess-restart-1') ?? afterRestart.projectIntent('sess-restart-1');
  assert.equal(
    restored?.targetAgentKind,
    'codex',
    `seed=${SEED}: staged cross-framework switch was lost across simulated Host restart`,
  );
  assert.equal(restored?.providerId, 'openai-alt');
  assert.equal(restored?.model, 'gpt-5.4');
});

test('property(seed=20261223): cold-session setModel still validates route usability against stored runtimeStatus.agentKind', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-cold-setmodel-'));
  const ownerId = 'owner-cold-setmodel';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const { sqlite } = openSessionDb(ownerId);
  t.after(() => {
    clearCurrentDbClient();
    sqlite.close();
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  sqlite.exec(`
    INSERT INTO sessions(id, source, title, status, agent_kind, model, provider_id, working_dir, created_at, updated_at)
    VALUES ('sess-cold-1', 'desktop', 'Cold Task', 'active', 'codex', 'gpt-5.4', 'openai-alt', '/tmp/work', 100, 100);
  `);

  let usabilityChecks = 0;
  const handleSetModel = createHandleSetModel(() => ({
    maker: {
      getSession: () => undefined,
      getSessionMeta: async () => null,
      closeSession: async () => undefined,
    } as never,
    agentSwitchPending: {
      get: () => undefined,
      set: async () => undefined,
      clear: async () => undefined,
    } as never,
    broadcastSessionRuntimeProjection: async () => undefined,
    assertReviewSettingsUnlocked: async () => undefined,
    canApplyAutomaticRuntimeSelection: () => true,
    applyAgentDeviceRuntimeSelection: async () => ({ deferred: false, superseded: false }),
    assertModelRouteUsable: async () => {
      usabilityChecks += 1;
      throw new Error('[PROVIDER_NOT_CONNECTED] provider disconnected');
    },
    readUsableAgentDeviceProviders: async () => [],
    agentSwitchDeps: {} as never,
    resolvePendingRuntimeAxisPatch: async () => ({}),
    rehydrateColdPiRuntimeForWindowVerification: async () => undefined,
    updateScheduledPreference: async () => true,
    reconcileBotModelRoute: { acceptTaskChoice: async () => undefined },
    needsSubscriptionAccountHandoff: undefined,
    recordSessionContextSnapshot: async () => {},
    log: { trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {} },
    localModelWindowSwitchErrorCode: code => code,
    wakeSessionInputAfterCredentialSwitch: () => {},
    pendingCredentialSwitchHolder: null,
    clearPendingCredentialSwitchForSession: () => {},
    isSessionInTurn: () => false,
    contextOverflowRolloverHolder: null,
    getPendingCredentialSwitchTarget: () => undefined,
    captureSharedTaskSettingGuard: () => Object.assign(() => {}, { admit: () => {} }) as never,
    registerPendingCredentialSwitchForSession: async () => {},
    agentInputCoordinatorHolder: null,
    getSessionDbAgentKind: () => null,
    broadcastSessionPatched: () => {},
    persistSessionFields: async () => {},
    markRemoteSettingPersistedInsideHandler: () => {},
    getDesktopProviderService: () => ({ listProviders: async () => syntheticProviders(false) }) as never,
    resolveConfiguredContextWindow: () => 200_000,
    readStoredSessionContextWindowBudget: async () => null,
    listSshCodexProviders: async () => [],
    getCodexProxyAuthInjectionState: () => null,
  }));

  await assert.rejects(
    () => handleSetModel('sess-cold-1', 'gpt-5.4', 'openai-alt', undefined, undefined, { source: 'user' }),
    /PROVIDER_NOT_CONNECTED/,
    `seed=${SEED}: cold session with null getSessionDbAgentKind skipped assertModelRouteUsable`,
  );
  assert.equal(usabilityChecks, 1);
});

test('property(seed=20261223): Host companion validateHostBotModelRoute supports cross-provider, default providerId=null, and ACP plugin engines while rejecting unavailable routes', async t => {
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-bot-route-'));
  const ownerId = 'owner-bot-route';
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  commitVolatileAppSession('cloud', ownerId, true);
  const parsedManifest = validateGhostManifest({
    schemaVersion: 3,
    minCindyVersion: '0.1.61',
    id: 'switch-fixture-acp',
    name: 'Switch ACP',
    version: '1.0.0',
    entry: 'main.js',
    node: { entry: 'worker.js', protocol: 'json-rpc-stdio', entries: ['acp.js'] },
    harnesses: [{ id: 'acp-switch', name: 'Switch ACP Engine', protocol: 'acp', entry: 'acp.js' }],
  });
  assert.equal(parsedManifest.ok, true);
  const ghost = {
    manifest: parsedManifest.manifest,
    dir: profileDir,
    enabled: true,
    approval: { state: 'approved' as const, revision: '00000000-0000-4000-8000-000000000002' },
    approvedHarnesses: ['acp-switch'],
    approvedNode: true,
  };
  configurePluginHarnessRegistry({
    listGhosts: () => [ghost] as never,
    isAvailable: () => true,
    uiLocale: () => 'en',
    readAvailability: () => ({
      harnesses: [{
        id: 'acp-switch',
        available: true,
        modes: ['auto'],
        models: [{ id: 'gemini-switch', name: 'Gemini Switch', efforts: ['medium', 'high'], defaultEffort: 'medium' }],
      }],
    }) as never,
    spawn: async () => { throw new Error('synthetic test does not spawn'); },
  });
  reconcilePluginHarnesses([ghost] as never);
  const acpProviderId = `acp-plugin:${installedGhostStoragePart(ghost as never)}:acp-switch`;
  t.after(() => {
    reconcilePluginHarnesses([]);
    fs.rmSync(profileDir, { recursive: true, force: true });
  });

  const ports = {
    readProviders: async () => syntheticProviders(true),
    availableAgents: () => new Set<'cc' | 'codex' | 'pi'>(['cc', 'codex', 'pi']),
    listPluginEngines: listPluginEngineViews,
    readModelDisableOverrides,
  };

  assert.equal(
    await validateHostBotModelRoute({ harness: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', effort: 'medium', fastMode: false }, ports),
    true,
  );
  assert.equal(
    await validateHostBotModelRoute({ harness: 'codex', model: 'gpt-5.4', providerId: null, effort: 'medium', fastMode: false }, ports),
    true,
  );
  assert.equal(
    await validateHostBotModelRoute({ harness: 'pi', model: 'gpt-5.4-pi', providerId: 'openai-alt', effort: 'high', fastMode: false }, ports),
    true,
  );
  assert.equal(
    await validateHostBotModelRoute({ harness: 'acp', model: 'gemini-switch', providerId: acpProviderId, effort: 'medium', fastMode: false }, ports),
    true,
  );
  assert.equal(
    await validateHostBotModelRoute({ harness: 'acp', model: 'gemini-switch', providerId: acpProviderId, effort: 'medium', fastMode: true }, ports),
    false,
  );
  assert.equal(
    await validateHostBotModelRoute({ harness: 'codex', model: 'nonexistent-model', providerId: 'openai-alt', effort: 'medium', fastMode: false }, ports),
    false,
  );
  assert.equal(
    await validateHostBotModelRoute({ harness: 'codex', model: 'gpt-5.4', providerId: 'openai-alt', effort: 'medium', fastMode: false, agentDeviceId: 'other-pc' }, ports),
    false,
  );
});
