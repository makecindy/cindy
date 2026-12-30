import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderShareReceived } from '@cindy/device-link';
import type { CrossRegion, CrossRegionMarkerFs } from '../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.ts';
import {
  createHostCrossRegionLiveCore,
  type HostCrossRegionClientConfig,
  type HostCrossRegionLinkClient,
} from '../agent/wave4/providerShareCrossRegionLiveCore.ts';
import { createHostCrossRegionShareExecutorLink } from './provider-share-cross-region-executor-link.ts';

function memoryMarkerFs(): CrossRegionMarkerFs {
  const files = new Map<string, string>();
  return {
    readText: file => files.get(file) ?? null,
    mkdirp: async () => {},
    writeFile: async (file, text) => { files.set(file, text); },
    rename: async (from, to) => {
      const value = files.get(from);
      if (value !== undefined) files.set(to, value);
      files.delete(from);
    },
    remove: async file => { files.delete(file); },
  };
}

function makeShare(): ProviderShareReceived {
  return {
    shareId: 's1',
    memberId: 'm1',
    owner: { displayName: 'Owner', avatarUrl: null, region: 'cn' },
    providerId: 'anthropic',
    providerLabel: 'Anthropic',
    hostDeviceId: 'host-1',
    deviceName: 'Owner Desk',
    hostOnline: true,
    hostCapable: true,
    status: 'active',
  };
}

class StubClient implements HostCrossRegionLinkClient {
  status = 'online';
  constructor(readonly config: HostCrossRegionClientConfig) {}
  start(): void { this.status = 'online'; }
  stop(): void { this.status = 'stopped'; }
  getStatus(): string { return this.status; }
  getConnectionEpoch(): number { return 1; }
  getPeerLinkGeneration(): number { return 1; }
  isOutboundExplicitlyClosed(): boolean { return false; }
  onStatusChange(): () => void { return () => {}; }
  onFrame(): () => void { return () => {}; }
  onPeerStreamAccepted(): () => void { return () => {}; }
  isLinkReady(): boolean { return true; }
  needsLinkRecovery(): boolean { return false; }
  hasOfflineDirectPath(): boolean { return false; }
  async waitUntilOnline(): Promise<void> {}
  async openLink(): Promise<unknown> { return {}; }
  async invoke(): Promise<{ ok: true; result: unknown }> { return { ok: true, result: {} }; }
}

test('cross-region executor link stays dormant with zero production importers and no IPC registration', async () => {
  const repoRoot = path.resolve(import.meta.dirname, '../../../..');
  const scanRoots = [
    path.join(repoRoot, 'apps/host/src'),
    path.join(repoRoot, 'apps/desktop/src'),
    path.join(repoRoot, 'packages'),
  ];
  const offenders: string[] = [];
  const pattern = /provider-share-cross-region-executor-link|providerShareCrossRegionExecutorLinkCore|createHostCrossRegionShareExecutorLink|createCrossRegionShareExecutorLink/;
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === 'dist') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (/\.(ts|tsx|mjs|js)$/.test(entry.name) && !/\.test\./.test(entry.name)) {
        const rel = path.relative(repoRoot, full).replaceAll('\\', '/');
        if (rel === 'apps/host/src/assembly/provider-share-cross-region-executor-link.ts'
          || rel === 'apps/host/src/assembly/provider-share-guest-execution.ts'
          || rel === 'apps/host/src/agent/wave4/providerShareCrossRegionExecutorLinkCore.ts') continue;
        if (pattern.test(fs.readFileSync(full, 'utf8'))) offenders.push(rel);
      }
    }
  };
  for (const root of scanRoots) walk(root);
  assert.deepEqual(offenders, []);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);

  let writable = true;
  let current = true;
  const live = createHostCrossRegionLiveCore({
    account: () => 'a'.repeat(64),
    epoch: () => 'e1',
    peerRegion: (): CrossRegion => 'cn',
    isWritable: () => writable,
    assertWritable: () => { if (!writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    peerBase: async () => 'https://link.cn.fixture.invalid/',
    identityCard: async (_p, _n, before) => { before(); return 'card'; },
    peerRequest: async () => ({
      shares: [makeShare()],
      credential: 'A'.repeat(43),
      expiresAt: new Date(Date.now() + 12 * 60 * 60_000).toISOString(),
      directoryReadSupported: true,
    }),
    device: () => ({ id: 'guest-dev', name: 'Guest', platform: 'darwin' }),
    appVersion: () => '1.0.0',
    sha256Hex: v => v,
    markerFile: () => '/profile/remote-agent/provider-share-regions.json',
    markerFs: memoryMarkerFs(),
    createClient: cfg => new StubClient(cfg),
  });
  const assembled = createHostCrossRegionShareExecutorLink({
    live,
    current: () => current,
    assertWritable: () => { if (!writable) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    ownerScopeKey: () => 'owner-1',
    holdGeneration: () => 1,
  });

  assert.equal(assembled.crossRegion(), null);
  live.guestCrossRegion.start({ changed: () => {}, catalogChanged: () => {}, peerRestart: () => {} }, { userDataDir: '/profile' });
  await live.guestCrossRegion.waitForReceived();
  assert.equal(assembled.crossRegion(), assembled.link);

  writable = false;
  assert.equal(assembled.crossRegion(), null);
  writable = true;
  current = false;
  assert.equal(assembled.crossRegion(), null);
  current = true;
  live.guestCrossRegion.stop();
  assert.equal(assembled.crossRegion(), null);
});
