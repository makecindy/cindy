import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { createHostMaintenanceSupervisor } from '../agent/wave4/maintenanceSupervisorProcessCore.js';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import {
  LOCAL_OWNER,
  needsObserver,
  hostDir,
  CH_WS_CHOOSE,
  CH_WS_SCHEDULE,
  realMainArgs,
  controlledChildArgs,
  dedicatedHostProfile,
  buildIsolatedHostEnv,
  prepareLocalProfileSession,
  waitForRuntimeState,
  connectRealHostClient,
  seedLocalBuddyWorkspace,
  workspaceJournalFiles,
  awaitCondition,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

test('supervised cold start rebinds a registered move that never got a controlled restart to the new Host and runs it exactly once, after next-start scheduling, a refused restart, or a Host crash', { skip: needsObserver, timeout: 600_000 }, async (context) => {
  for (const scenario of ['next-start', 'refused-restart', 'host-crash'] as const) {
    await context.test(scenario, async (sub) => {
      const t = lifoCleanup(sub);
      const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-cold-')));
      t.after(() => fs.rmSync(root, { recursive: true, force: true }));
      const profileDir = dedicatedHostProfile(root, 'profile');
      const targetParent = path.join(root, 'ws-dest-parent');
      const activityFile = path.join(root, 'maintenance-activity.json');
      fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
      fs.mkdirSync(targetParent, { recursive: true, mode: 0o700 });
      await prepareLocalProfileSession(profileDir);
      const { publicKey, privateKey } = generateKeyPairSync('ed25519');
      const spki = publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');

      const registrarSupervisor = createHostMaintenanceSupervisor({
        profileDir,
        ownerId: LOCAL_OWNER,
        args: controlledChildArgs(),
        cwd: hostDir,
        env: buildIsolatedHostEnv(profileDir, { CINDY_TEST_MAINT_ACTIVITY_FILE: activityFile }),
        windowPublicKeySpki: spki,
        timeoutMs: 120_000,
      });
      t.after(() => registrarSupervisor.dispose());
      const host1 = await registrarSupervisor.startInitialHost();
      await waitForRuntimeState(profileDir, host1.instanceId, ['ready']);
      const botId = `bot-cold-${scenario}`;
      const sourceWorkspace = seedLocalBuddyWorkspace(profileDir, LOCAL_OWNER, botId);
      const client = await connectRealHostClient({
        t,
        profileDir,
        baseUrl: host1.baseUrl,
        instanceId: host1.instanceId,
        privateKey,
        owner: { dataOwnerId: LOCAL_OWNER, ownerGeneration: 1 },
        pickDialog: async () => ({ canceled: false, filePaths: [targetParent] }),
      });
      const picked = await client.invoke<{ selected: boolean; preview?: { grantId: string; target: string } }>(
        CH_WS_CHOOSE,
        [botId, false],
      );
      assert.equal(picked.status, 200, JSON.stringify(picked.body));
      const expectedTarget = picked.body.result!.preview!.target;
      if (scenario === 'refused-restart') fs.writeFileSync(activityFile, JSON.stringify({ terminal: 'busy' }));
      const scheduled = await client.invoke<{ status: { phase: string } }>(CH_WS_SCHEDULE, [
        { botId, grantId: picked.body.result!.preview!.grantId, restartNow: scenario === 'refused-restart' },
      ]);
      t.diagnostic(`${scenario} schedule reply ${JSON.stringify({ status: scheduled.status, body: scheduled.body })}`);
      assert.equal(registrarSupervisor.isRestartInFlight(), false);
      assert.equal(registrarSupervisor.currentHost()?.instanceId, host1.instanceId);
      const [markerPath] = workspaceJournalFiles(profileDir);
      assert.ok(markerPath);
      const marker = JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string; processToken: string };
      assert.equal(marker.phase, 'pending');
      assert.match(marker.processToken, /^maintenance-v1:/);
      await client.close();

      if (scenario === 'host-crash') {
        const crashedPid = registrarSupervisor.currentHost()!.pid;
        process.kill(crashedPid, 'SIGKILL');
        assert.equal(await awaitCondition(() => {
          try {
            process.kill(crashedPid, 0);
            return false;
          } catch {
            return true;
          }
        }), true);
      }
      await registrarSupervisor.dispose();
      fs.rmSync(activityFile, { force: true });
      assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'pending');
      assert.equal(fs.existsSync(expectedTarget), false);

      async function coldStart() {
        const retired: Array<{ receipt: string; exit: string }> = [];
        const recovered: Array<{ receipt: string; exit: string }> = [];
        const supervisor = createHostMaintenanceSupervisor({
          profileDir,
          ownerId: LOCAL_OWNER,
          args: realMainArgs(),
          cwd: hostDir,
          env: buildIsolatedHostEnv(profileDir),
          windowPublicKeySpki: spki,
          timeoutMs: 120_000,
          onEvent(event) {
            if (event.type === 'leftover-receipts-retired') retired.push(...(event.receipts as typeof retired));
            if (event.type === 'leftover-receipts-recovered') recovered.push(...(event.receipts as typeof recovered));
          },
        });
        t.after(() => supervisor.dispose());
        const host = await supervisor.startInitialHost();
        const status = await waitForRuntimeState(profileDir, host.instanceId, ['ready', 'error']);
        return { supervisor, status, retired, recovered };
      }

      const second = await coldStart();
      assert.equal(second.status.runtime?.state, 'ready', JSON.stringify(second.status.runtime));
      t.diagnostic(`${scenario} recovered ${JSON.stringify(second.recovered.map(entry => entry.exit))}`);
      assert.deepEqual(second.recovered.map(entry => entry.exit), ['observed']);
      assert.deepEqual(second.retired, []);
      assert.deepEqual(Object.keys(second.recovered[0]!).sort(), ['exit', 'receipt']);
      assert.equal((JSON.parse(fs.readFileSync(markerPath, 'utf8')) as { phase: string }).phase, 'completed');
      assert.equal(fs.readFileSync(path.join(expectedTarget, 'notes.txt'), 'utf8'), 'real-host-workspace-data');
      assert.equal(fs.lstatSync(sourceWorkspace).isSymbolicLink(), true);
      fs.writeFileSync(path.join(expectedTarget, 'after-move.txt'), 'kept', 'utf8');
      const settled = fs.readFileSync(markerPath);
      await second.supervisor.dispose();

      const third = await coldStart();
      assert.equal(third.status.runtime?.state, 'ready', JSON.stringify(third.status.runtime));
      assert.deepEqual(fs.readFileSync(markerPath), settled);
      assert.equal(fs.readFileSync(path.join(expectedTarget, 'after-move.txt'), 'utf8'), 'kept');
      assert.deepEqual(third.recovered, []);
      assert.deepEqual(third.retired.map(entry => entry.exit), ['observed']);
      await third.supervisor.dispose();
    });
  }
});
