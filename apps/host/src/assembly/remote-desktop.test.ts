import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { turnMarkerPath } from '../../../remote-daemon/src/credentials/recovery.js';
import { readAuthEndpoints } from '../auth/endpoints.mjs';
import { assembleHostRemoteDesktop, isEverydayDesktopProfile, remoteDesktopInstallDirectories, type HostRemoteDesktopSources } from './remote-desktop.js';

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
    settled: true, signedIn: null, leaving: null, release: { packaged: true, version: '1.0.0', root: '/opt/Cindy/resources/host' },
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
    signedIn: null, leaving: { userId: 'owner', deviceId: 'computer', token: 'synthetic-token', realm: 'global' },
    release: { packaged: true, version: '1.0.0', root: path.join(appDataDir, 'app', 'resources', 'host') },
    request: async <T>(_route: string, options: { method?: string; token?: string | null }) => {
      asked.push([options.method, options.token]);
      return { revoked: true } as T;
    },
    fetch: async () => assert.fail(), activityChanged() {}, permissionsNeeded() {},
  })!;
  t.after(() => desktop.close());
  await desktop.revoke();
  assert.deepEqual(asked, [['DELETE', 'synthetic-token']]);
  assert.equal(fs.existsSync(marker), false);
});
