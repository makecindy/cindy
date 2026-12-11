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

async function ownedProxyFixture(t, { live = () => false, stopDaemon = () => {} } = {}) {
  const profileDir = await mkdtemp(path.join(os.tmpdir(), 'owned-ssh-proxy-'));
  t.after(() => rm(profileDir, { recursive: true, force: true }));
  const config = { id: 'fixture', hostname: 'fixture.invalid' };
  const agentProxy = { enabled: true, mode: 'tunnel', localHost: '127.0.0.1', localPort: 7890, remotePort: 17893 };
  const writePrefs = proxy => writeFile(sshHostPrefsPath(profileDir), JSON.stringify({ [config.id]: { agentProxy: proxy } }));
  await writePrefs(agentProxy);
  let marker = buildAgentProxyMarkerContent('http://127.0.0.1:17893');
  const assertCurrent = () => {};
  const trace = [];
  const admissions = [];
  const statuses = [];
  const markerWrites = [];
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
      if (options.label === 'write-agent-proxy-marker') {
        marker = options.input;
        markerWrites.push(marker.trim());
      }
      if (options.label === 'kill-codex-daemon') stopDaemon();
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
  const session = { id: 'live-session', remoteHostId: config.id, isTurnRunning: live };
  const runtime = createOwnedSshRuntime(pool, {
    profileDir, homeDir: profileDir, controlDisabled: () => false,
    maker: () => ({ listActiveSessions: () => [session] }), busy: () => false,
    publish(channel, payload) { if (channel === 'maker:remote-ssh:status-changed') statuses.push(payload); },
    logger: { warn() {} },
  }, { profile: realpathSync.native(profileDir), assertCurrent }, new AbortController().signal);
  t.after(() => runtime.close());
  return {
    agentProxy, trace, admissions, statuses, markerWrites, writePrefs,
    afterTurnSettled: runtime.afterTurnSettled,
    async connect() {
      status = 'ready';
      onStatus(host.snapshot());
      await setImmediate();
    },
    async reconnect() {
      status = 'reconnecting';
      onStatus(host.snapshot());
      epoch++;
      await this.connect();
    },
  };
}

test('owned SSH proxy closes the old forward before rearming on a new connection', async t => {
  const fixture = await ownedProxyFixture(t);
  await fixture.connect();
  assert.deepEqual(fixture.trace, ['open']);
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');

  await fixture.reconnect();

  assert.deepEqual([...fixture.trace], ['open', 'close', 'open']);
  assert.equal(fixture.admissions[0].signal.aborted, true);
  fixture.admissions[1].assertCurrent();
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');
});

test('owned SSH proxy restores an unchanged forward after reconnect during a live turn and defers real drift', async t => {
  let live = false;
  const fixture = await ownedProxyFixture(t, { live: () => live });
  await fixture.connect();
  assert.deepEqual(fixture.trace, ['open']);

  live = true;
  await fixture.reconnect();

  assert.deepEqual([...fixture.trace], ['open', 'close', 'open']);
  fixture.admissions[1].assertCurrent();
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');

  await fixture.writePrefs({ ...fixture.agentProxy, localPort: 7891 });
  await fixture.reconnect();

  assert.deepEqual([...fixture.trace], ['open', 'close', 'open', 'close']);

  await fixture.afterTurnSettled();
  assert.deepEqual([...fixture.trace], ['open', 'close', 'open', 'close']);

  live = false;
  await Promise.all([fixture.afterTurnSettled(), fixture.afterTurnSettled()]);
  assert.deepEqual([...fixture.trace], ['open', 'close', 'open', 'close', 'open']);
  fixture.admissions[2].assertCurrent();
  assert.equal(fixture.statuses.at(-1).agentProxyTunnel?.phase, 'active');
});

test('owned SSH proxy rolls back its marker when stopping Codex throws', async t => {
  const fixture = await ownedProxyFixture(t, { stopDaemon() { throw new Error('remote stop timed out'); } });
  await fixture.writePrefs({ ...fixture.agentProxy, remotePort: 17894 });

  await fixture.connect();

  assert.deepEqual(fixture.markerWrites, [17894, 17893].map(port =>
    buildAgentProxyMarkerContent('http://127.0.0.1:' + port).trim()));
  assert.deepEqual(fixture.trace, []);
});
