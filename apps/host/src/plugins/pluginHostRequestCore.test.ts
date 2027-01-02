import assert from 'node:assert/strict';
import test from 'node:test';
import type { MachineStatus } from '@cindy/device-link';
import type { CindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalog.js';
import type { InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { hostPluginImageCatalog } from './pluginCindyImageCore.js';
import { createHostPluginHostRequests } from './pluginHostRequestCore.js';

function probeGhost(enabled = true, cindy: Record<string, string[]> = { image: ['generate'] }): InstalledGhost {
  return {
    id: 'probe', dir: '/plugins/probe', enabled,
    manifest: { id: 'probe', cindy },
  } as unknown as InstalledGhost;
}

function machine(availableBytes: number): MachineStatus {
  return {
    capturedAt: 'fixture',
    cpu: { logicalCores: 8, busyPercent: 12, loadAverage1m: null },
    memory: { totalBytes: 16, availableBytes },
    disk: null, idleSeconds: null, onBattery: null, runningTasks: null,
  };
}

const catalog: CindyMediaCatalogConfig = {
  models: [{ id: 'img-a', label: 'A', providerId: 'xd', supportsEdit: true }],
  defaults: { standard: 'img-a', draft: 'img-a', best: 'img-a' },
};

test('resource usage drops a sample when the plugin changes mid-read, reuses one machine read per second and logs only the first failure', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: 10_000 });
  let ghost: InstalledGhost | null = probeGhost();
  const reads: Array<PromiseWithResolvers<MachineStatus>> = [];
  const warnings: string[] = [];
  const requests = createHostPluginHostRequests({
    media: () => null,
    machineStatus: () => {
      const read = Promise.withResolvers<MachineStatus>();
      reads.push(read);
      return read.promise;
    },
    warn: message => warnings.push(message),
  });
  const usage = () => requests.resourceUsage(() => ghost, () => true);

  const stale = usage();
  ghost = probeGhost(false);
  reads[0]!.resolve(machine(4));
  await assert.rejects(stale, { code: 'PERMISSION_DENIED' });

  ghost = probeGhost();
  const reused = await usage();
  assert.equal(reads.length, 1);
  assert.deepEqual(reused.machine, {
    memoryTotalBytes: 16, memoryAvailableBytes: 4, cpuBusyPercent: 12, cpuLogicalCores: 8, cpuLoadAverage1m: null,
  });
  assert.deepEqual({ plugin: reused.plugin, gpu: reused.gpu }, { plugin: { memoryBytes: null, cpuPercent: null }, gpu: { memoryBytes: null } });

  t.mock.timers.tick(1_000);
  const failed = usage();
  reads[1]!.reject(new Error('vm_stat unavailable'));
  assert.equal((await failed).machine.memoryTotalBytes, null);
  t.mock.timers.tick(1_000);
  const failedAgain = usage();
  reads[2]!.reject(new Error('vm_stat unavailable'));
  assert.equal((await failedAgain).machine.cpuLogicalCores, null);
  t.mock.timers.tick(1_000);
  const recovered = usage();
  reads[3]!.resolve(machine(6));
  assert.equal((await recovered).machine.memoryAvailableBytes, 6);
  assert.equal(reads.length, 4);
  assert.deepEqual(warnings, ['plugin resource usage machine sample failed']);
});

test('media preference rechecks the plugin after preparing the catalog and never reads a revoked catalog', async t => {
  let ghost: InstalledGhost | null = probeGhost();
  const prepared = Promise.withResolvers<void>();
  let configReads = 0;
  const requests = createHostPluginHostRequests({
    media: () => ({
      prepare: () => prepared.promise,
      config: () => {
        configReads += 1;
        return catalog;
      },
    }),
    machineStatus: () => Promise.resolve(machine(1)),
    warn() {},
  });
  const pending = requests.cindyPreference(() => ghost, 'image.generate', () => true, t.signal);
  ghost = probeGhost(false);
  prepared.resolve();
  assert.deepEqual(await pending, { ok: false, errorCode: 'NOT_AVAILABLE', message: '插件当前不可用' });
  assert.equal(configReads, 0);

  ghost = probeGhost();
  assert.deepEqual(await requests.cindyPreference(() => ghost, 'image.generate', () => true, t.signal),
    { ok: true, capability: 'image.generate', modelId: 'img-a', providerId: 'xd' });
  assert.equal(configReads, 1);
});

test('media preference prepares the Host gateway catalog and answers with the default a media call would use', async t => {
  let prepared = false;
  const image = hostPluginImageCatalog({
    disableOverrides: () => ({}),
    providers: () => [{
      id: 'xd',
      imageModels: [{ id: 'image-fast', name: 'Fast' }, { id: 'image-pro', name: 'Pro' }],
      imageDefaults: { standard: 'image-pro' },
    }],
    xdGatewayModels: () => [{ id: 'image-fast', mode: 'image_generation' }, { id: 'image-pro', mode: 'image_generation' }],
    isExecutableForLegacyInput: (modelId, capability) => prepared && (capability === 'image.generate' || modelId === 'image-fast'),
    isKnownEmbeddingModel: () => false,
    isXdGatewayProviderReady: providerId => providerId === 'xd',
    isMediaModelVisible: () => true,
    warn() {},
  });
  const requests = createHostPluginHostRequests({
    media: type => (type === 'image' ? { prepare: async () => { prepared = true; }, config: image.config } : null),
    machineStatus: () => Promise.resolve(machine(1)),
    warn() {},
  });
  const ghost = probeGhost(true, { image: ['generate', 'edit'], video: ['generate'] });
  const ask = (capability: unknown) => requests.cindyPreference(() => ghost, capability, () => true, t.signal);

  assert.deepEqual(await ask('image.generate'), { ok: true, capability: 'image.generate', modelId: 'image-pro', providerId: 'xd' });
  assert.deepEqual(await ask('image.edit'), { ok: true, capability: 'image.edit', modelId: 'image-fast', providerId: 'xd' });
  assert.deepEqual(await ask('video.generate'), { ok: false, errorCode: 'NOT_AVAILABLE', message: '当前没有可用的媒体模型' });
  assert.deepEqual(await ask('video.edit'), { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未声明 Cindy video.edit 能力' });
  assert.deepEqual(await ask('audio.generate'), { ok: false, errorCode: 'INVALID_REQUEST', message: '未知的 Cindy 媒体能力' });
});
