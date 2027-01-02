import assert from 'node:assert/strict';
import { generateKeyPairSync, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { generateIdentity, issueCertificate, publicBytes } from '@cindy/agent-net-relay';
import { AgentNetClient } from '@cindy/agent-net-relay/client';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { createDesktopTurnProvisionerCore } from '../../../desktop/src/main/remote-daemon-bridge/desktopTurnCore.js';
import { grantPath, stopRequestPath, turnMarkerPath } from '../../../remote-daemon/src/credentials/recovery.js';
import { createOwnerBoundaryStop } from '../agent/owner-boundary.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { remoteDesktopCloseLimitMsForStop } from '../device-link/remoteDesktopCore.js';
import { finishHostShutdown } from '../finish-host-shutdown.js';
import { finishHostStop } from './host-stop.js';
import {
  assembleHostRemoteDesktop, hostDesktopTurnPorts, isEverydayDesktopProfile, remoteDesktopInstallDirectories, type HostRemoteDesktopSources,
} from './remote-desktop.js';

test('Host registers the service from the same application folder as the desktop', () => {
  assert.deepEqual(remoteDesktopInstallDirectories('/Applications/Cindy.app/Contents/Resources/host', 'darwin'),
    { resourcesDir: '/Applications/Cindy.app/Contents/Resources', installDir: '/Applications/Cindy.app' });
  assert.deepEqual(remoteDesktopInstallDirectories('/opt/Cindy/resources/host', 'linux'),
    { resourcesDir: '/opt/Cindy/resources', installDir: '/opt/Cindy' });
  assert.deepEqual(remoteDesktopInstallDirectories('C:\\Apps\\Cindy\\resources\\host', 'win32'),
    { resourcesDir: 'C:\\Apps\\Cindy\\resources', installDir: 'C:\\Apps\\Cindy' });
});

test('only a packaged Host that took over the everyday profile runs remote desktop', () => {
  const appDataDir = path.resolve('/data');
  const everyday = path.join(appDataDir, BRAND_IDENTITY.userDataDirNameByRegion.global);
  assert.equal(isEverydayDesktopProfile(everyday, appDataDir, 'global'), true);
  assert.equal(isEverydayDesktopProfile(path.join(appDataDir, BRAND_IDENTITY.userDataDirNameByRegion.cn), appDataDir, 'global'), false);
  assert.equal(isEverydayDesktopProfile(path.join(appDataDir, 'Isolated'), appDataDir, 'global'), false);
  assert.equal(isEverydayDesktopProfile(everyday, appDataDir, 'unknown'), false);
  const sources = {
    instanceId: 'instance', profileDir: everyday, appDataDir, region: 'global', adopted: true, unattended: false, held: false,
    settled: true, signedIn: null, leaving: null, platformClient: null, release: { packaged: true, version: '1.0.0', root: '/opt/Cindy/resources/host' },
    request: async () => assert.fail(), fetch: async () => assert.fail(), activityChanged() {}, permissionsNeeded() {},
  } satisfies HostRemoteDesktopSources;
  assert.equal(assembleHostRemoteDesktop({ ...sources, release: { ...sources.release, packaged: false } }), undefined);
  assert.equal(assembleHostRemoteDesktop({ ...sources, adopted: false }), undefined);
  assert.equal(assembleHostRemoteDesktop({ ...sources, unattended: true }), undefined);
  assert.equal(assembleHostRemoteDesktop({ ...sources, profileDir: path.join(appDataDir, 'Isolated') }), undefined);
});

test('a sign-out withdraws the relay permission on the server with the account that is leaving', async t => {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-desktop-leave-'));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));
  const profileDir = path.join(appDataDir, BRAND_IDENTITY.userDataDirNameByRegion.global);
  const baseUrl = String(readAuthEndpoints('global').deviceLinkApiBaseUrl).replace(/\/+$/, '');
  const marker = turnMarkerPath(path.join(profileDir, 'remote-desktop-service'), baseUrl, 'owner', 'computer');
  fs.mkdirSync(path.dirname(marker), { recursive: true });
  fs.writeFileSync(marker, 'synthetic-grant');
  const asked: unknown[] = [];
  const desktop = assembleHostRemoteDesktop({
    instanceId: 'leaving-instance', profileDir, appDataDir, region: 'global', adopted: true, unattended: false, held: false, settled: true,
    signedIn: null, leaving: { userId: 'owner', deviceId: 'computer', token: 'synthetic-token', realm: 'global' }, platformClient: null,
    release: { packaged: true, version: '1.0.0', root: path.join(appDataDir, 'app', 'resources', 'host') },
    request: async <T>(_route: string, options: { method?: string; token?: string | null }) => {
      asked.push([options.method, options.token]);
      return { revoked: true } as T;
    },
    fetch: async () => assert.fail(), activityChanged() {}, permissionsNeeded() {},
  })!;
  t.after(() => desktop.close(5_000));
  await desktop.revoke();
  assert.deepEqual(asked, [['DELETE', 'synthetic-token']]);
  assert.equal(fs.existsSync(marker), false);
});

function packagedProfile(t: TestContext, prefix: string) {
  const appDataDir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(appDataDir, { recursive: true, force: true }));
  const profileDir = path.join(appDataDir, BRAND_IDENTITY.userDataDirNameByRegion.global);
  fs.mkdirSync(path.join(profileDir, 'remote-desktop-service', 'state'), { recursive: true });
  return {
    instanceId: prefix, profileDir, appDataDir, region: 'global', adopted: true, unattended: false, held: false, settled: true,
    signedIn: null, leaving: null, platformClient: null, release: { packaged: true, version: '1.0.0', root: path.join(appDataDir, 'app', 'resources', 'host') },
    request: async () => assert.fail(), fetch: async () => assert.fail(), activityChanged() {}, permissionsNeeded() {},
  } satisfies HostRemoteDesktopSources;
}

test('closing Host finishes saving a stop that was chosen in the service menu, and writes nothing afterwards', async t => {
  const sources = packagedProfile(t, 'remote-desktop-menu-stop-');
  const { profileDir } = sources;
  const settingsFile = path.join(profileDir, 'device-link-settings.json');
  const request = stopRequestPath(path.join(profileDir, 'remote-desktop-service'));
  fs.writeFileSync(settingsFile, JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: true, revokedControllers: [] }));
  fs.writeFileSync(request, 'stopped');
  const store = createDeviceLinkSettingsStore({
    getUserDataDir: () => profileDir, preserveUnreadable: true, getRemoteControlAccount: () => null,
    withAvailabilityPolicyMutation: async (_scope, run) => run(),
  });
  const desktop = assembleHostRemoteDesktop(sources)!;
  const asked = Promise.withResolvers<void>();
  desktop.bind({
    settings: () => store.readDeviceLinkSettings(), identityRefused: () => false, edgeConfig: async () => null,
    agentNetClient: () => null, connect() {},
    async turnOff() {
      asked.resolve();
      await fs.promises.writeFile(path.join(profileDir, 'before-the-setting'), '');
      await store.writeDeviceLinkSetting('remoteDesktopEnabled', false);
    },
  });
  await asked.promise;
  await desktop.close(5_000);
  const saved = fs.readFileSync(settingsFile, 'utf8');
  assert.equal(JSON.parse(saved).remoteDesktopEnabled, false);
  assert.equal(fs.existsSync(request), false);
  const { mtimeMs } = fs.statSync(settingsFile);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(fs.statSync(settingsFile).mtimeMs, mtimeMs);
});

test('closing Host cuts short a relay permission that is being withdrawn and leaves it for the next start', async t => {
  const sources = packagedProfile(t, 'remote-desktop-closing-');
  const baseUrl = String(readAuthEndpoints('global').deviceLinkApiBaseUrl).replace(/\/+$/, '');
  const marker = turnMarkerPath(path.join(sources.profileDir, 'remote-desktop-service'), baseUrl, 'owner', 'computer');
  fs.writeFileSync(marker, 'synthetic-grant');
  const asked = Promise.withResolvers<void>();
  let finished = false;
  const desktop = assembleHostRemoteDesktop({
    ...sources, leaving: { userId: 'owner', deviceId: 'computer', token: 'synthetic-token', realm: 'global' },
    request: async <T>(_route: string, { signal }: { signal?: AbortSignal | null }) => {
      asked.resolve();
      if (!signal!.aborted) await new Promise<void>(resolve => signal!.addEventListener('abort', () => setImmediate(resolve), { once: true }));
      finished = true;
      return Promise.reject<T>(new Error('cut short'));
    },
  })!;
  const revoked = desktop.revoke();
  await asked.promise;
  await desktop.close(5_000);
  assert.equal(finished, true);
  await revoked;
  assert.equal(fs.readFileSync(marker, 'utf8'), 'revoking');
});

test('closing Host does not wait for a server to take back a relay permission it has just given', { timeout: 10_000 }, async t => {
  const { profileDir } = packagedProfile(t, 'remote-desktop-late-permission-');
  const identity = generateIdentity('computer');
  const root = generateKeyPairSync('ed25519').privateKey;
  const certificate = issueCertificate(root, { networkId: 'account:test', subject: 'owner', identity, role: 'owner' });
  const client = new AgentNetClient('https://agent.invalid', identity, certificate, publicBytes(root));
  const closing = new AbortController();
  const asked: unknown[] = [];
  const turn = createDesktopTurnProvisionerCore(profileDir, hostDesktopTurnPorts({
    leaving: { userId: 'owner', deviceId: 'computer', token: 'synthetic-token', realm: 'global' },
    request: async <T>() => { closing.abort(); return { grantId: randomBytes(32).toString('base64url'), expiresIn: 1_209_600 } as T; },
    fetch: async (url, init) => {
      asked.push([url, init!.signal!.aborted]);
      throw new Error('cut short');
    },
  }, () => 'https://relay.invalid', () => client, closing.signal));
  await turn.provision({
    mode: 'agent-net', relayUrl: client.base, deviceName: 'Computer', certificate, rootPublicKey: publicBytes(root),
    signingPrivateKey: '', transportPrivateKey: '',
  }, 'grant', () => !closing.signal.aborted);
  await turn.settled();
  assert.deepEqual(asked, [['https://relay.invalid/api/device-link/desktop-turn/revoke', true]], 'the request would otherwise run for three more seconds');
});

test('a system command that never returns ends with Host, after its tasks, files and database', {
  skip: process.platform === 'win32', timeout: 12_000,
}, async t => {
  const sources = packagedProfile(t, 'remote-desktop-stuck-command-');
  const bin = path.join(sources.appDataDir, 'bin');
  const started = path.join(sources.appDataDir, 'command-started');
  fs.mkdirSync(bin);
  for (const command of ['launchctl', 'systemctl']) {
    fs.writeFileSync(path.join(bin, command), `#!/bin/sh\necho $$ > '${started}'\nexec /bin/sleep 60\n`, { mode: 0o755 });
  }
  const searchPath = process.env.PATH;
  process.env.PATH = bin;
  t.after(() => { process.env.PATH = searchPath; });
  fs.writeFileSync(path.join(sources.profileDir, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, remoteDesktopEnabled: false, revokedControllers: [] }));
  fs.writeFileSync(grantPath(path.join(sources.profileDir, 'remote-desktop-service')),
    JSON.stringify({ id: randomUUID(), scope: '0'.repeat(64), installDir: sources.appDataDir, serviceName: 'cindy' }));
  const desktop = assembleHostRemoteDesktop(sources)!;
  await desktop.start();
  while (!fs.existsSync(started) || !fs.readFileSync(started, 'utf8').trim()) await new Promise(resolve => setImmediate(resolve));
  const pid = Number(fs.readFileSync(started, 'utf8'));
  const owner = { source: 'sigterm', intent: null, handoff: true } as const;
  const steps: string[] = [];
  const closed = desktop.close(remoteDesktopCloseLimitMsForStop(owner, 'darwin'));
  const outcome = await finishHostStop(owner, {
    shutdown: () => finishHostShutdown(createOwnerBoundaryStop({ beginStop() {} }), {
      stopAccepting: async () => ({ drained: true }), closeAllConnections() {},
    }, {
      async handoff() {},
      prepare: () => closed,
      async dispose() { steps.push('tasks and database'); },
      async stopProxy() { steps.push('logs'); },
      closeResources() { steps.push('resources'); },
      releaseService() { steps.push('service lock'); },
    }),
    async finishClean() { steps.push('clean exit'); },
    async closeAfter() { steps.push('profile lock'); },
    ownershipLost: () => false,
  }, { error() {}, fail() {} });
  assert.deepEqual(steps, ['tasks and database', 'logs', 'resources', 'service lock', 'profile lock']);
  assert.equal(outcome.status, 'failed');
  while (process.getActiveResourcesInfo().includes('ProcessWrap')) await new Promise(resolve => setImmediate(resolve));
  assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' }, 'the command would otherwise keep the process open for fifteen seconds');
});
