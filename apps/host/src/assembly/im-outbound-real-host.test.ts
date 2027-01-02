import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { readHostEndpoint, requestHostStop } from '../control.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { esmImportSpecifier } from '../test-support/esm-import-specifier.js';
import type { RealHostImOutboundResult } from '../test-support/real-host-im-outbound-probe.js';
import {
  buildIsolatedHostEnv, dedicatedHostProfile, hostDir, maintenanceLoader, prepareLocalProfileSession, waitForRuntimeState,
} from '../test-support/workspace-maintenance-real-host-fixture.js';

const probeLoader = fileURLToPath(new URL('../test-support/real-host-im-outbound-loader.ts', import.meta.url));

test('a running Host offers the messaging tools and sends through its own bot connection', { timeout: 120_000 }, async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'host-im-outbound-real-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profileDir = dedicatedHostProfile(root, 'profile');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  await prepareLocalProfileSession(profileDir);
  const probeFile = path.join(root, 'probe-port');
  const child = spawn(process.execPath, [
    '--import', 'tsx', '--import', './src/loaders/register-raw.mjs',
    '--import', esmImportSpecifier(maintenanceLoader), '--import', esmImportSpecifier(probeLoader),
    'src/main.ts', 'serve',
  ], { cwd: hostDir, env: buildIsolatedHostEnv(profileDir, { CINDY_TEST_IM_OUTBOUND_PROBE_FILE: probeFile }), stdio: ['ignore', 'ignore', 'pipe'] });
  let stderr = '';
  child.stderr.on('data', chunk => { stderr += String(chunk); });
  const exited = once(child, 'exit');
  t.after(async () => {
    if (child.exitCode === null) child.kill('SIGKILL');
    await exited;
  });
  const until = async <T>(read: () => T | null): Promise<T> => {
    for (;;) {
      const value = read();
      if (value) return value;
      assert.equal(child.exitCode, null, stderr);
      // real-wait: poll files written by the real Host child process.
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  const endpoint = await until(() => readHostEndpoint(profileDir));
  await waitForRuntimeState(profileDir, endpoint.instanceId, ['ready']);
  const port = await until(() => fs.existsSync(probeFile) ? fs.readFileSync(probeFile, 'utf8') : null);
  const response = await fetch(`http://127.0.0.1:${port}/`);
  const body = await response.text();
  assert.equal(response.status, 200, body);
  const probe = JSON.parse(body) as RealHostImOutboundResult;

  assert.ok(probe.providerNames.includes('cindy_im'), probe.providerNames.join(', '));
  assert.deepEqual(probe.tools, ['delete_message', 'edit_message', 'list_targets', 'pin_message', 'read_messages',
    'send_file', 'send_message', 'send_poll', 'set_reaction']);
  assert.deepEqual(probe.targets, ['personal:wecom:bot-1:dm:owner-1']);
  assert.equal(probe.slackAvailable, false);
  assert.equal(probe.owner.ok, true, JSON.stringify(probe.owner));
  assert.deepEqual(probe.sent, [{ lane: 'owner-1', text: 'from the real Host' }]);
  assert.equal(probe.outsideFile.errorCode, 'FILE_ACCESS_DENIED', JSON.stringify(probe.outsideFile));
  assert.ok(probe.groupMember.errorCode, JSON.stringify(probe.groupMember));

  await requestHostStop(profileDir);
  const [exitCode] = await exited;
  assert.equal(exitCode, 0, stderr);
});
