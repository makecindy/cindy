import { expect, it } from 'vitest';
import WebSocket from 'ws';
import { DeviceLinkClient, type Envelope, type InvokePayload } from '@cindy/device-link';
import { createGroupListReads } from '../../main/maker-ipc/chatGroupListReads';
import { createControlledModelCatalogReader } from '../../main/maker-ipc/controlledModelCatalog';
import { createCachedWorkerAgentLocationsReader } from '../../main/maker-ipc/workerAgentLocations';
import { createEventLoopLagMonitor } from '../../main/diagnostics/eventLoopLagMonitorCore';
import { CONTROLLED_MODEL_CATALOG_CHANNEL, type ControlledModelLocation } from '../../shared/controlledModelCatalog';
import { startBaselineRelay } from './relay';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const quietLogger = { debug() {}, info() {}, warn() {}, error() {} };

function percentile(values: readonly number[], ratio: number): number {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil(sorted.length * ratio) - 1));
  return Number((sorted[index] ?? 0).toFixed(2));
}

async function sampleLatencies(rounds: number, work: () => Promise<void>): Promise<{ p50: number; p95: number; max: number }> {
  const samples: number[] = [];
  for (let i = 0; i < rounds; i += 1) {
    const start = performance.now();
    await work();
    samples.push(performance.now() - start);
  }
  return {
    p50: percentile(samples, 0.5),
    p95: percentile(samples, 0.95),
    max: percentile(samples, 1),
  };
}

it('measures real-link p50/p95 before vs after SWR and caching on slow desktop host RPCs', async () => {
  const hostId = 'slow-rpc-bench-host';
  const controllerId = 'slow-rpc-bench-mac';
  const relay = await startBaselineRelay(hostId, [
    { deviceId: controllerId, deviceName: 'Bench Mac', platform: 'darwin' },
  ]);

  const uncachedGroupReads = createGroupListReads<{ ok: true; groups: Array<{ id: string }> }>(() => 1);
  const groupRevision = 1;
  const cachedGroupReads = createGroupListReads<{ ok: true; groups: Array<{ id: string }> }>(
    () => groupRevision,
    { ttlMs: 15_000, swrMs: 60_000 },
  );

  const benchLocation: ControlledModelLocation = {
    agentDeviceId: hostId,
    name: 'Bench Host',
  };

  let fakeNow = Date.now();
  const cachedLocations = createCachedWorkerAgentLocationsReader({
    freshMs: 30_000,
    swrMs: 120_000,
    now: () => fakeNow,
    captureOwner: () => 'bench-owner',
    directoryGeneration: () => 1,
    canUseDeviceLink: () => true,
    isBoundaryPending: () => false,
    listDevices: async () => {
      await sleep(120);
      return { devices: [] };
    },
    projectLocations: () => [
      { agentDeviceId: hostId, name: 'Bench Host' },
    ],
  });

  const uncachedCatalog = createControlledModelCatalogReader({
    assertReceivedShareNotRemoved: null,
    assertCaller: () => {},
    captureOwner: () => () => {},
    retryShareDirectory: async () => ({ receivedChangeSequence: 1 }),
    locations: async () => {
      await sleep(120);
      return {
        status: 'complete',
        locations: [benchLocation],
      };
    },
    invoke: async () => ({ ok: true, result: [] }),
  });

  const cachedCatalog = createControlledModelCatalogReader({
    assertReceivedShareNotRemoved: null,
    assertCaller: () => {},
    captureOwner: () => () => {},
    retryShareDirectory: async () => ({ receivedChangeSequence: 1 }),
    locations: async () => {
      const result = await cachedLocations.read();
      return {
        status: result.status,
        locations: result.locations.map((loc) => ({
          agentDeviceId: loc.agentDeviceId,
          name: loc.name,
        })),
      };
    },
    invoke: async () => ({ ok: true, result: [] }),
  });

  let usageCache: { value: { updatedAt: number; remaining: number }; at: number } | null = null;
  let usageRefreshFlight: Promise<void> | null = null;
  const readSlowUsage = async (swr: boolean) => {
    const now = fakeNow;
    if (swr && usageCache && now - usageCache.at < 180_000) return usageCache.value;
    if (swr && usageCache && now - usageCache.at < 600_000) {
      if (!usageRefreshFlight) {
        usageRefreshFlight = (async () => {
          await sleep(150);
          usageCache = { value: { updatedAt: fakeNow, remaining: 82 }, at: fakeNow };
        })().finally(() => { usageRefreshFlight = null; });
      }
      return usageCache.value;
    }
    await sleep(150);
    usageCache = { value: { updatedAt: now, remaining: 85 }, at: now };
    return usageCache.value;
  };

  let claudeStatusCache: { loggedIn: boolean; at: number } | null = null;
  let claudeStatusFlight: Promise<void> | null = null;
  const readClaudeStatus = async (swr: boolean) => {
    const now = fakeNow;
    if (claudeStatusCache && now - claudeStatusCache.at < 60_000) return { loggedIn: claudeStatusCache.loggedIn };
    if (swr && claudeStatusCache) {
      if (!claudeStatusFlight) {
        claudeStatusFlight = (async () => {
          await sleep(140);
          claudeStatusCache = { loggedIn: true, at: fakeNow };
        })().finally(() => { claudeStatusFlight = null; });
      }
      return { loggedIn: claudeStatusCache.loggedIn };
    }
    await sleep(140);
    claudeStatusCache = { loggedIn: true, at: now };
    return { loggedIn: true };
  };

  const host = new DeviceLinkClient({
    getWsUrl: () => relay.wsUrl,
    getToken: async () => relay.credentials.get(hostId)!,
    authorizationScheme: 'CindyRelay',
    getHello: () => ({
      capabilities: [],
      deviceName: 'Bench Host',
      platform: 'darwin',
      appVersion: '0.0.0-bench',
      remoteControlEnabled: true,
      busy: false,
    }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    timing: { pingIntervalMs: 3_600_000 },
    logger: quietLogger,
  });

  const handleInvoke = async (payload: InvokePayload): Promise<unknown> => {
    const arg = (payload.args?.[0] ?? {}) as Record<string, unknown>;
    if (payload.channel === 'maker:remote-resources:list:bot-groups:baseline') {
      return uncachedGroupReads.run('rw:1', async () => {
        await sleep(130);
        return { ok: true, groups: [{ id: 'g1' }] };
      });
    }
    if (payload.channel === 'maker:remote-resources:list:bot-groups:optimized') {
      return cachedGroupReads.run(
        'rw:1',
        async () => {
          await sleep(130);
          return { ok: true, groups: [{ id: 'g1' }] };
        },
        { allowCache: true },
      );
    }
    if (payload.channel === `${CONTROLLED_MODEL_CATALOG_CHANNEL}:baseline`) {
      return uncachedCatalog({ op: 'locations' });
    }
    if (payload.channel === `${CONTROLLED_MODEL_CATALOG_CHANNEL}:optimized`) {
      return cachedCatalog({ op: 'locations' });
    }
    if (payload.channel === 'maker:subscription-accounts:bench') {
      return readSlowUsage(arg.swr === true);
    }
    if (payload.channel === 'maker:agent:status:bench') {
      return readClaudeStatus(arg.swr === true);
    }
    return { ok: true };
  };

  const unbindFrame = host.onFrame((envelope: Envelope) => {
    if (envelope.kind !== 'invoke' || !envelope.src || !envelope.id) return;
    const payload = envelope.payload as InvokePayload;
    void handleInvoke(payload)
      .then((result) => host.sendInvokeResult(envelope.src!, envelope.id!, { ok: true, result }))
      .catch((error: unknown) => {
        host.sendInvokeResult(envelope.src!, envelope.id!, {
          ok: false,
          error: { code: 'INTERNAL', message: error instanceof Error ? error.message : 'error' },
        });
      });
  });

  const controller = new DeviceLinkClient({
    getWsUrl: () => relay.wsUrl,
    getToken: async () => relay.credentials.get(controllerId)!,
    authorizationScheme: 'CindyRelay',
    getHello: () => ({
      capabilities: [],
      deviceName: 'Bench Mac',
      platform: 'darwin',
      appVersion: '0.0.0-bench',
      remoteControlEnabled: false,
      busy: false,
    }),
    createWebSocket: (url, headers) => new WebSocket(url, { headers }),
    timing: { pingIntervalMs: 3_600_000 },
    logger: quietLogger,
  });

  const invoke = async (channel: string, args: unknown[] = []) => {
    const reply = await controller.invoke(hostId, { channel, args });
    if (!reply.ok) throw new Error(`${channel} failed: ${reply.error?.message ?? 'unknown'}`);
    return reply.result;
  };

  try {
    host.start();
    controller.start();
    await expect.poll(() => host.getStatus(), { timeout: 15_000, interval: 20 }).toBe('online');
    await expect.poll(() => controller.getStatus(), { timeout: 15_000, interval: 20 }).toBe('online');

    const groupBefore = await sampleLatencies(6, async () => {
      await invoke('maker:remote-resources:list:bot-groups:baseline');
    });
    await invoke('maker:remote-resources:list:bot-groups:optimized');
    const groupAfter = await sampleLatencies(12, async () => {
      await invoke('maker:remote-resources:list:bot-groups:optimized');
    });

    const catalogBefore = await sampleLatencies(6, async () => {
      await invoke(`${CONTROLLED_MODEL_CATALOG_CHANNEL}:baseline`);
    });
    await invoke(`${CONTROLLED_MODEL_CATALOG_CHANNEL}:optimized`);
    const catalogAfterWarm = await sampleLatencies(12, async () => {
      await invoke(`${CONTROLLED_MODEL_CATALOG_CHANNEL}:optimized`);
    });
    fakeNow += 45_000;
    const catalogAfterSwr = await sampleLatencies(6, async () => {
      await invoke(`${CONTROLLED_MODEL_CATALOG_CHANNEL}:optimized`);
    });

    const usageBefore = await sampleLatencies(6, async () => {
      await invoke('maker:subscription-accounts:bench', [{ swr: false }]);
    });
    fakeNow += 200_000;
    const usageAfterSwr = await sampleLatencies(12, async () => {
      await invoke('maker:subscription-accounts:bench', [{ swr: true }]);
    });

    const statusBefore = await sampleLatencies(6, async () => {
      fakeNow += 65_000;
      await invoke('maker:agent:status:bench', [{ swr: false }]);
    });
    fakeNow += 65_000;
    const statusAfterSwr = await sampleLatencies(12, async () => {
      await invoke('maker:agent:status:bench', [{ swr: true }]);
    });

    const lagWarnings: Array<{ lagMs: number }> = [];
    const monitor = createEventLoopLagMonitor({
      logger: {
        info: () => {},
        warn: (_message, meta) => {
          if (typeof meta?.lagMs === 'number') lagWarnings.push({ lagMs: meta.lagMs });
        },
      },
      sampleIntervalMs: 40,
      warnThresholdMs: 120,
      severeThresholdMs: 300,
      reportCooldownMs: 0,
    });
    await sleep(160);
    const asyncMaxLagMs = monitor.snapshot().maxObservedLagMs;
    monitor.stop();

    const summary = {
      botGroupsList: { before: groupBefore, afterWarm: groupAfter },
      modelCatalogLocations: { before: catalogBefore, afterWarm: catalogAfterWarm, afterSwr: catalogAfterSwr },
      subscriptionAccountsSwr: { before: usageBefore, afterSwr: usageAfterSwr },
      agentStatusSwr: { before: statusBefore, afterSwr: statusAfterSwr },
      eventLoopAsyncMaxLagMs: Number(asyncMaxLagMs.toFixed(2)),
      eventLoopWarnings: lagWarnings.length,
    };
    console.log('SLOW_RPC_BENCHMARK_JSON=' + JSON.stringify(summary));

    expect(groupBefore.p50).toBeGreaterThanOrEqual(120);
    expect(groupAfter.p95).toBeLessThan(50);
    expect(catalogBefore.p50).toBeGreaterThanOrEqual(110);
    expect(catalogAfterWarm.p95).toBeLessThan(50);
    expect(catalogAfterSwr.p95).toBeLessThan(50);
    expect(usageBefore.p50).toBeGreaterThanOrEqual(140);
    expect(usageAfterSwr.p95).toBeLessThan(50);
    expect(statusBefore.p50).toBeGreaterThanOrEqual(130);
    expect(statusAfterSwr.p95).toBeLessThan(50);
    expect(lagWarnings).toHaveLength(0);
  } finally {
    unbindFrame();
    cachedGroupReads.dispose();
    uncachedGroupReads.dispose();
    controller.stop();
    host.stop();
    await relay.close();
  }
});
