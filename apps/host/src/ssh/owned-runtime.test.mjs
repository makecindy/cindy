import assert from 'node:assert/strict';
import { realpathSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setImmediate } from 'node:timers/promises';
import test from 'node:test';
import { buildAgentProxyMarkerContent } from '../../../desktop/src/main/remote-ssh/agentProxyMarkerCore.ts';
import { sshHostPrefsPath } from '../../../desktop/src/main/remote-ssh/sshHostPrefsCore.ts';
import { createOwnedSshRuntime } from './owned-runtime.ts';

test('owned SSH proxy closes the old forward before rearming on a new connection', async t => {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'owned-ssh-proxy-'));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const config = { id: 'fixture', hostname: 'fixture.invalid' };
  const agentProxy = { enabled: true, mode: 'tunnel', localHost: '127.0.0.1', localPort: 7890, remotePort: 17893 };
  await writeFile(sshHostPrefsPath(profileDir), JSON.stringify({ [config.id]: { agentProxy } }));
  const marker = buildAgentProxyMarkerContent('http://127.0.0.1:17893');
  const assertCurrent = () => {};
  const trace = [];
  const admissions = [];
  const statuses = [];
  let status = 'disconnected';
  let epoch = 0;
  let onStatus;
  const host = {
    id: config.id,
    config,
    getStatus: () => status,
    snapshot: () => ({ config, status }),
    async captureReadyHostKey() {
      const captured = epoch;
      return { fingerprint: 'fixture', assertCurrent() {
        if (epoch !== captured || status !== 'ready') throw new Error('SSH connection changed');
      } };
    },
    async exec(_command, options) {
      return { stdout: options.label === 'read-agent-proxy-marker' ? marker : '', stderr: '', exitCode: 0 };
    },
    async ensureRemoteForward({ admission }) {
      admission.assertCurrent();
      admissions.push(admission);
      trace.push('open');
      return { remotePort: agentProxy.remotePort, async close() { trace.push('close'); } };
    },
  };
  const pool = {
    get: () => host,
    assertReplyIdentity: assertCurrent,
    captureAdmission: () => assertCurrent,
    captureActionTarget: async () => assertCurrent,
    directory: { list: () => [host.snapshot()], onStatus(listener) { onStatus = listener; return () => {}; } },
  };
  const runtime = createOwnedSshRuntime(pool, {
    profileDir, homeDir: profileDir, controlDisabled: () => false, maker: () => undefined,
    publish(channel, payload) { if (channel === 'maker:remote-ssh:status-changed') statuses.push(payload); },
    logger: { warn() {} },
  }, { profile: realpathSync.native(profileDir), assertCurrent }, new AbortController().signal);
  try {
    status = 'ready';
    onStatus(host.snapshot());
    await setImmediate();
    assert.deepEqual(trace, ['open']);
    assert.equal(statuses.at(-1).agentProxyTunnel?.phase, 'active');

    status = 'reconnecting';
    onStatus(host.snapshot());
    epoch++;
    status = 'ready';
    onStatus(host.snapshot());
    await setImmediate();

    assert.deepEqual([...trace], ['open', 'close', 'open']);
    assert.equal(admissions[0].signal.aborted, true);
    admissions[1].assertCurrent();
    assert.equal(statuses.at(-1).agentProxyTunnel?.phase, 'active');
  } finally {
    await runtime.close();
  }
});
