import { fork } from 'node:child_process';
import { once } from 'node:events';
import { appendFileSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { connect } from 'node:net';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { readDesktopProcessIdentity } from '../../desktop/src/main/desktopProcessIdentity.js';
import { ensureBackgroundHost } from '../src/background.mjs';
import { createMaintenanceEvidenceStore } from '../src/maintenance-exit-proof.ts';
import { createMaintenanceSpawn } from '../src/maintenance-launch.ts';
import { hasLaunchClaimExited } from '../src/maintenance-launch-claim.ts';
import { waitForMaintenanceRelease } from '../src/maintenance-release.ts';

const [mode, profile, port, id] = process.argv.slice(2) as [string, string, string, string];
const endpoint = join(profile, 'probe-ready');
const count = (event: string) => appendFileSync(join(profile, 'probe-events'), event + '\n');
if (mode === 'child') {
  const release = waitForMaintenanceRelease(id);
  const cleanup = connect(Number(port), '127.0.0.1');
  cleanup.once('close', () => process.exit(0));
  await once(cleanup, 'connect');
  await release;
  count('resume');
  writeFileSync(endpoint + id, JSON.stringify({ instanceId: id, pid: process.pid }), { flag: 'wx' });
  renameSync(endpoint + id, endpoint);
} else {
  const maintenanceSpawn = createMaintenanceSpawn({
    machine: { machineId: 'probe', bootId: 'probe-boot' }, prior: [], ownerRoot: profile,
    store: createMaintenanceEvidenceStore(profile, async () => {}, async () => {}),
    hasExited: host => hasLaunchClaimExited(host),
    async armAtCreatorGate(_command, _args, _options, obs) {
      const child = fork(fileURLToPath(import.meta.url), ['child', profile, port, obs.observerId], {
        stdio: ['ignore', 'ignore', 'inherit', 'ipc'], detached: true,
      });
      count('arm');
      const processIdentity = child.pid ? await readDesktopProcessIdentity(child.pid) : null;
      return { child, tree: { observerId: obs.observerId, rootMember: 0,
        host: { pid: child.pid!, instanceId: obs.observerId, startedAtMs: processIdentity?.startedAtMs ?? Date.now(), executablePath: process.execPath } } };
    },
    onObservedHost(host) {
      if (mode === 'crash') {
        process.send!(host);
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 30_000);
        throw new Error('Creator was not terminated at the claim latch');
      }
    },
    ownerGeneration: () => 1, waitForEndpointRevocation: async () => false, onBound() {},
  });
  const result = await ensureBackgroundHost({ profile, command: process.execPath, cwd: profile, args: [], timeoutMs: 15_000 }, {
    maintenanceSpawn, existingHost: async () => {
      try { return JSON.parse(readFileSync(endpoint, 'utf8')); }
      catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null; throw error; }
    },
  });
  process.send!(result);
}
