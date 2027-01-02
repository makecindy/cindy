import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import type { Session } from '@cindy/maker-core';
import { getActiveDataOwnerPushStamp, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { createDbClientForHandle } from '../../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../../desktop/src/main/localDb/client/current.js';
import { openOwnerDatabase } from '../../../../desktop/src/main/localDb/startupCore.js';
import { bindNativeProviderAuth, unbindNativeProviderAuth } from '../../../../desktop/src/main/maker-host/nativeProviderAuthBinding.js';
import { teammateProjectMemoryDir, teammateWorkspaceDir } from '../../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import { GLOBAL_MEMORY_TIDY_STATE_FILE } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { accountOwnerPrefix, updatePool } from '../../../../desktop/src/main/subscription-accounts/store.js';
import { writeStoredAccountUsage } from '../../../../desktop/src/main/usage/accountUsageStorage.js';
import { configureAppDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { resolveHostRegion } from '../../profile-path.mjs';
import { hostRuntimeLayout } from '../../runtime-layout.mjs';
import { lifoCleanup } from '../../test-support/cleanup.mjs';
import { configureHostOwner } from '../claude-auth.mjs';
import { admitHostProfile } from '../handover-admission.js';
import { createHostWriteAdmission } from '../profile-hold.js';
import { createWave4MaintenanceRuntime } from './maintenanceRuntime.js';

const OWNER = 'synthetic-maintenance-tidy-quota';

async function until(ready: () => boolean | Promise<boolean>, label: string) {
  const deadline = Date.now() + 10_000;
  while (!(await ready())) {
    if (Date.now() > deadline) assert.fail(`timed out waiting for ${label}`);
    await new Promise(resolve => setImmediate(resolve));
  }
}

test('composed Host maintenance runtime skips an exhausted multi-account subscription pool without manual reader injection', async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'maintenance-tidy-quota-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'CindyHost', resolveHostRegion());
  const source = path.join(root, 'source');
  for (const dir of [profile, source]) fs.mkdirSync(dir, { recursive: true });
  const savedAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = root;
  t.after(() => {
    if (savedAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = savedAppData;
  });

  const occupancy = await admitHostProfile(profile, path.join(root, 'migrations'), {
    target: profile,
    importSource: source,
    assertCurrent() {},
    verifyRetirement: async real => ({
      profile: real,
      inventory: 'complete',
      writerPids: [],
      telegram: 'unused',
      discord: 'unused',
      feishu: 'unused',
    }),
  }, () => false);
  t.after(() => occupancy.release());
  configureAppDataDir(path.join(root, 'app-data'));
  configureHostOwner({ userDataDir: profile, ownerId: OWNER });
  t.after(() => configureHostOwner({ userDataDir: profile, ownerId: null }));
  const layout = hostRuntimeLayout();
  const { db, drizzle } = await openOwnerDatabase({
    userDataDir: profile,
    ownerId: OWNER,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db, drizzle, dispose: async () => { db.close(); } });
  setCurrentDbClient(client, OWNER);
  t.after(async () => { clearCurrentDbClient(client); await client.dispose(); });

  const botWorkspace = teammateWorkspaceDir(ownerScopedUserDataPath(), 'bot-quota');
  const memoryDir = teammateProjectMemoryDir(botWorkspace);
  fs.mkdirSync(memoryDir, { recursive: true });
  fs.writeFileSync(path.join(memoryDir, 'note.md'), 'pending tidy note\n');
  db.exec(`INSERT INTO bot_profiles(id, display_name, status, current_version, created_at, updated_at)
    VALUES('bot-quota', 'Quota Buddy', 'active', 1, 1, 1);
    INSERT INTO bot_profile_versions(id, bot_id, version, identity_source, capabilities_json, created_at)
    VALUES('bot-quota-v1', 'bot-quota', 1, '', '{"memory":true}', 1);`);
  fs.writeFileSync(
    ownerScopedUserDataPath(GLOBAL_MEMORY_TIDY_STATE_FILE),
    JSON.stringify({
      version: 1,
      baselineAt: 1,
      lastRunAt: 0,
      lastErrorAt: 0,
      lastOutcome: null,
      lastSummary: '',
      lastTouchedBots: [],
      bots: {},
      globalSkillsReviewedAt: 0,
    }),
  );

  bindNativeProviderAuth('anthropic');
  t.after(() => unbindNativeProviderAuth('anthropic'));
  const secondId = `cindy-${accountOwnerPrefix()}-00000000-0000-4000-8000-000000000002`;
  await updatePool('anthropic', () => ({
    strategy: 'order',
    disconnected: false,
    accounts: [
      { id: 'default', paused: false, limit: 100, weight: 1 },
      { id: secondId, paused: false, limit: 100, weight: 1, lastConfirmedIdentity: 'secondary@example.test' },
    ],
  }));
  const now = Date.now();
  const exhaustedSnapshot = {
    updatedAt: now,
    fiveHour: { utilization: 100, resetsAt: Math.floor((now + 3_600_000) / 1000) },
    sevenDay: { utilization: 40, resetsAt: Math.floor((now + 86_400_000) / 1000) },
  };
  await writeStoredAccountUsage('anthropic', 'default', exhaustedSnapshot);
  await writeStoredAccountUsage('anthropic', secondId, exhaustedSnapshot);

  const acp = { harness: 'acp' as const, providerId: 'acp-plugin:agy:agy', model: 'gemini-3-pro', effort: 'high', fastMode: false };
  const claude = { harness: 'claude' as const, providerId: 'anthropic', model: 'claude-sonnet-4-6', effort: 'medium', fastMode: false };
  const codex = { harness: 'codex' as const, providerId: 'openai', model: 'gpt-5.4', effort: 'high', fastMode: false };
  const startedRoutes: Array<{ agentKind?: string; providerId?: string | null; model?: string }> = [];
  const writeAdmission = createHostWriteAdmission(() => null, () => false);
  const runtime = createWave4MaintenanceRuntime({
    profile,
    lease: () => occupancy.admission,
    heldReason: writeAdmission.reason,
    queue: {
      profileHoldGeneration: () => 0,
      isTurnRunning: () => false,
      isTurnRecovering: () => false,
    },
    agent: () => ({ listActiveSessions: () => [], getSession: () => undefined }),
    hasBackgroundActivity: () => false,
    documentRole: id => id === 'main-doc' ? 'main' : null,
    idleMaintenance: () => null,
    tidy: {
      cindyMemory: { getMaker: () => null, getManager: () => null, requestUtilityText: async () => ({ ok: false, reason: 'no_candidate', attempts: [] }) },
      getMaker: () => ({
        async createSession(opts, _context, admission) {
          await admission?.assertStartCurrent?.();
          startedRoutes.push({ agentKind: opts.agentKind, providerId: opts.providerId, model: opts.model });
          let emit: Parameters<Session['onEvent']>[0];
          return {
            id: opts.id,
            onEvent(listener) { emit = listener; return () => {}; },
            async send(_message, sendOptions) {
              sendOptions?.onDispatching?.();
              emit({ type: 'text', data: { text: 'Updated memory', isFinal: true } });
              emit({ type: 'done', data: {} });
              return { accepted: true };
            },
          } as Session;
        },
        async closeSession() {},
      }),
      inspectModel: async () => ({ current: acp, available: [{ route: acp }, { route: claude }, { route: codex }] }),
      demotedBotIds: () => [],
      sessionPatched() {},
      log: { info() {}, warn() {} },
    },
  });
  t.after(() => runtime.retire());

  context.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  runtime.startTidy();
  const commands = runtime.forCall({
    caller: 'local',
    callerDocument: 'main-doc',
    owner: getActiveDataOwnerPushStamp(),
    signal: new AbortController().signal,
    assertCallerAuthorized() {},
  });
  context.mock.timers.tick(5 * 60_000);
  await until(async () => startedRoutes.length > 0 && !(await commands.tidyStatus()).running, 'composed tidy run');
  assert.deepEqual(startedRoutes, [
    { agentKind: 'codex', providerId: 'openai', model: 'gpt-5.4' },
  ]);
});
