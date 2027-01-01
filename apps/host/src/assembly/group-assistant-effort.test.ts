import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  LOCAL_DATA_OWNER_ID,
} from '../../../desktop/src/main/appSessionState.js';
import {
  clearCurrentDbClient,
  getCurrentDbClientSnapshot,
  setCurrentDbClient,
} from '../../../desktop/src/main/localDb/client/current.js';
import { setSessionOpeningModelAdmission } from '../../../desktop/src/main/localDb/sessionOpening.js';
import { syncNewMakerDraftCache } from '../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { resolveSessionExecutionSelection } from '../../../desktop/src/main/maker-ipc/sessionExecutionSelection.js';
import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import { createHostGroupToolAuthority } from '../agent/group-execution-local.js';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createHostGroupExecutionBinder, type HostGroupExecutionBinderPorts } from './wave4-group-rooms-local-startup.js';

test('host group assistant omits a stale unsupported default effort instead of failing to open', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-group-effort-'));
  const previousAppDataDir = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  configureUserDataDir(root);
  configureAppDataDir(root);
  configureHostOwner({ userDataDir: root, ownerId: LOCAL_DATA_OWNER_ID, mode: 'local' });
  const ownerId = LOCAL_DATA_OWNER_ID;
  const inserted: Array<Record<string, unknown>> = [];
  const client = {
    drizzle: {
      insert: () => ({
        values: (row: Record<string, unknown>) => ({
          run: async () => { inserted.push(row); },
        }),
      }),
    },
  };
  setCurrentDbClient(client as never, ownerId);
  t.after(() => {
    clearCurrentDbClient(client as never);
    configureHostOwner({ userDataDir: root, ownerId: null });
    if (previousAppDataDir === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = previousAppDataDir;
    fs.rmSync(root, { recursive: true, force: true });
  });

  const model = 'custom-pi-gateway/model-a';
  const providerId = 'custom-pi';
  const selected = { harness: 'pi' as const, model, providerId, effort: 'low', fastMode: false };
  const scopeKey = activeOwnerScopeKey();
  const ownerStamp = getActiveDataOwnerPushStamp();
  assert.equal(syncNewMakerDraftCache({
    ownerStamp, selectedRoute: selected, lastByVendor: {}, effortByModel: {}, fastModeByModel: {},
  }, ownerStamp, scopeKey, false), true);
  setSessionOpeningModelAdmission(async (body) => {
    const execution = resolveSessionExecutionSelection({
      selection: body,
      availableAgents: ['pi'],
      availableModels: [{ id: model, efforts: [], defaultEffort: null }],
      providerRouting: {
        availability: {
          'claude-code': [],
          codex: [],
          pi: [{ id: providerId, name: 'Custom Pi', models: [model] }],
        },
        resolveDefaultProviderIdForModel: () => providerId,
      },
      hasCindyAiApiKey: false,
    });
    return { ...body, ...execution, effort: execution.effort ?? '',
      agentKind: execution.agentKind === 'claude-code' ? 'cc' : execution.agentKind };
  });

  const deny = () => { throw new Error('Unexpected fallback'); };
  const bind = createHostGroupExecutionBinder({
    input: {
      dispatchGroup: deny, isGroupInputLive: () => false,
      stopGroupInput: async () => deny(), closeRuntime: async () => deny(),
    },
    maker: () => null,
    worktree: () => createHostWorktreeLifecycle(root),
    companionCanClaim: () => false,
    readPrimaryRoute: async () => ({ harness: 'pi', model, providerId, effort: 'low', fastMode: false }),
    authority: createHostGroupToolAuthority((key: string) => key),
    translate: (key: string) => key,
    log: { warn: () => {} },
    sessionCreated: () => {},
    sessionPatched: () => {},
    pendingInteraction: () => false,
    readLocalActivity: async () => ({ phase: 'idle' }) as never,
    requestUtilityText: async () => '',
    activeOwnerScopeKey: () => scopeKey,
    readAgents: () => ['pi'],
    readProviders: async () => [],
  } as unknown as HostGroupExecutionBinderPorts);

  const bindings = bind({
    owner: getCurrentDbClientSnapshot()!,
    endpoint: 'local',
    deviceId: 'device',
    actorId: ownerId,
    current: () => true,
    request: deny as never,
  });
  const ensure = bindings.runtime.ensureGroupAssistantSession;
  assert.ok(ensure);
  const ensured = await ensure({ title: 'Group Cindy', projectDir: null });
  assert.equal(ensured.ok, true, JSON.stringify(ensured));
  assert.equal(inserted.length, 1);
  assert.equal(inserted[0]!.model, model);
  assert.equal(inserted[0]!.providerId, providerId);
  assert.equal(inserted[0]!.effort, '');
});
