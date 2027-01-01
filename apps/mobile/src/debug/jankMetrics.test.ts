import { afterEach, describe, expect, it } from "vitest";
import {
  invokeMetricLabel,
  recordGunzip,
  recordInvokeSent,
  recordInvokeTransfer,
  recordLoopLag,
  recordPresenceUpdate,
  recordPushHandled,
  recordUiThreadLag,
  setJankMetricsEnabled,
  setRemoteSessionStoreSizeSource,
  setRuntimeHealthSource,
  takeJankMetrics,
  takeLoopWork,
  timedHomeBuild,
  recordHomeRowRender,
  takeSyncWorkMetrics,
} from "./jankMetrics";
import { readGcTotals, readJsHeapSnapshot, readRuntimeHealthMetrics } from "./runtimeHealth";
import { serializeMobileDebugRecord } from "./mobileDebugRecord";

const store = {
  sessionCount: 2,
  messageCount: 120,
  maxSessionMessageCount: 80,
  subscriberCount: 40,
  homeStatusSubscriberCount: 12,
  previewSubscriberCount: 30,
};

describe("jank metrics", () => {
  afterEach(() => {
    setJankMetricsEnabled(false);
    setRuntimeHealthSource(null);
  });

  it("keeps the largest relay channels within the actual log writer budget", () => {
    setJankMetricsEnabled(true);
    setRemoteSessionStoreSizeSource(() => store);
    for (let i = 0; i < 10; i++) {
      const channel = `channel:${i}`;
      recordPushHandled(channel, i + 1);
      recordInvokeSent(channel);
      recordInvokeTransfer({ channel, phase: 'sent' });
      recordInvokeTransfer({ channel, phase: 'result', payloadBytes: (i + 1) * 100 });
    }
    const line = serializeMobileDebugRecord('debug', 'performance', ['jank metrics', takeJankMetrics()]);
    expect(line).not.toContain('[truncated]');
    const snapshot = JSON.parse(line).args[1];
    expect(snapshot.relayTransfers[0]).toMatchObject({ channel: 'channel:9', payloadBytes: 1000 });
    expect(snapshot.relayTransfers).toHaveLength(6);
    expect(snapshot.relayTransfersOmitted).toBe(4);
    expect(snapshot.pushCount).toBe(10);
    expect(snapshot.invokeCount).toBe(10);
  });

  it("records nothing while diagnostics are off", () => {
    recordPushHandled("local-db:messages:created", 5);
    setJankMetricsEnabled(true);
    expect(takeJankMetrics()).toMatchObject({
      pushCount: 0,
      invokeCount: 0,
      pushes: [],
      invokes: [],
    });
  });

  it("reports per-channel push time and request counts for one interval, then resets", () => {
    setJankMetricsEnabled(true);
    setRemoteSessionStoreSizeSource(() => store);
    recordPushHandled("maker:event", 1);
    recordPushHandled("local-db:messages:created", 4);
    recordPushHandled("local-db:messages:created", 10);
    recordInvokeSent("git-context:pr-status");
    recordInvokeSent("git-context:pr-status");

    expect(takeJankMetrics()).toEqual({
      store,
      pushCount: 3,
      pushMs: 15,
      pushes: [
        {
          channel: "local-db:messages:created",
          count: 2,
          totalMs: 14,
          maxMs: 10,
        },
        { channel: "maker:event", count: 1, totalMs: 1, maxMs: 1 },
      ],
      invokeCount: 2,
      invokes: [{ channel: "git-context:pr-status", count: 2 }],
      relayTransfers: [],
      relayTransfersOmitted: 0,
    });
    expect(takeJankMetrics()).toMatchObject({ pushCount: 0, invokeCount: 0 });
  });

  it("reports sync work on its own line, within the writer budget, then resets", () => {
    setJankMetricsEnabled(true);
    for (let i = 0; i < 10; i++) {
      recordInvokeTransfer({ channel: `channel:${i}`, phase: 'decoded', inflateMs: i, parseMs: 1 });
    }
    const channel = invokeMetricLabel('maker:remote-resources:invoke', [{ collectionId: 'plugins', actionId: 'settings:open' }]);
    recordInvokeTransfer({ channel, phase: 'result', payloadBytes: 950_000, gzip: true });
    recordInvokeTransfer({ channel, phase: 'decoded', inflateMs: 812.4, parseMs: 96.6 });
    recordGunzip({ offThread: true });
    recordGunzip({ offThread: false, onThreadMs: 40.4, fallback: true });
    recordLoopLag(100);
    recordLoopLag(1500);
    recordUiThreadLag(20);
    recordUiThreadLag(700);
    recordPresenceUpdate();
    recordPresenceUpdate();

    const line = serializeMobileDebugRecord('debug', 'performance', ['sync work metrics', takeSyncWorkMetrics()]);
    expect(line).not.toContain('[truncated]');
    expect(line).not.toContain('[redacted]');
    const snapshot = JSON.parse(line).args[1];
    expect(snapshot.decodes).toHaveLength(6);
    expect(snapshot.decodes[0]).toEqual({
      channel: 'maker:remote-resources:invoke#plugins/settings:open', count: 1, inflateMs: 812, parseMs: 97,
    });
    expect(snapshot).toMatchObject({
      gunzip: { offThread: 1, onThread: 1, onThreadMs: 40, fallbacks: 1 },
      loopLag: { maxMs: 1500, over250: 1, over1000: 1 },
      uiThread: { pings: 2, maxLagMs: 700, over250: 1 },
      presenceUpdates: 2,
    });
    expect(takeSyncWorkMetrics()).toEqual({
      decodes: [],
      gunzip: { offThread: 0, onThread: 0, onThreadMs: 0, fallbacks: 0 },
      loopLag: { maxMs: 0, over250: 0, over1000: 0 },
      uiThread: { pings: 0, maxLagMs: 0, over250: 0 },
      presenceUpdates: 0,
    });
  });

  it("names a resource action only from the known allowlist", () => {
    const label = (request: unknown) => invokeMetricLabel('maker:remote-resources:invoke', [request]);
    expect(invokeMetricLabel('git-context:pr-status', [{ actionId: 'ignored' }])).toBe('git-context:pr-status');
    expect(label({ collectionId: 'teammates', actionId: 'management:settings', input: { op: 'channels.im.listLanes' } }))
      .toBe('maker:remote-resources:invoke#teammates/management:settings/channels.im.listLanes');
    expect(label({ collectionId: 'plugins', actionId: 'settings:open' }))
      .toBe('maker:remote-resources:invoke#plugins/settings:open');
    expect(label({
      collectionId: 'acme-private',
      actionId: 'opaque-token',
      resourceRef: { id: 'instance-id' },
      input: { query: 'private text', op: 'opaque-op' },
    })).toBe('maker:remote-resources:invoke#?/?/?');
    expect(label({ collectionId: 'plugins', actionId: 'manage_connection:connection:acct-secret-id' }))
      .toBe('maker:remote-resources:invoke#plugins/?');
    expect(label(undefined)).toBe('maker:remote-resources:invoke#?/?');
  });

  it("keeps every number through the debug log redaction", () => {
    setJankMetricsEnabled(true);
    setRemoteSessionStoreSizeSource(() => store);
    recordPushHandled("auth:token-refreshed", 3);
    recordInvokeSent("local-db:messages:view");
    recordInvokeTransfer({ channel: 'local-db:messages:view', phase: 'sent' });
    recordInvokeTransfer({ channel: 'local-db:messages:view', phase: 'result', payloadBytes: 95, notModified: true });
    recordInvokeTransfer({ channel: 'local-db:sessions:list', phase: 'result', payloadBytes: 40, delta: true });
    const line = serializeMobileDebugRecord("debug", "performance", [
      "jank metrics",
      takeJankMetrics(),
    ]);

    expect(line).not.toContain("[redacted]");
    expect(JSON.parse(line).args[1]).toMatchObject({
      store,
      pushes: [{ count: 1, totalMs: 3 }],
      invokes: [{ channel: "local-db:messages:view", count: 1 }],
      relayTransfers: [
        { channel: 'local-db:messages:view', sent: 1, results: 1, payloadBytes: 95, notModified: 1, gzip: 0 },
        { channel: 'local-db:sessions:list', results: 1, payloadBytes: 40, delta: 1 },
      ],
    });
    expect(JSON.parse(line).args[1].relayTransfers[0]).not.toHaveProperty('delta');
    expect(takeJankMetrics().relayTransfers).toEqual([]);
  });

  it("describes only the work done since the previous loop sample", () => {
    setJankMetricsEnabled(true);
    const gc = (count: number, time: number, allocatedMb: number) => ({ count, time, allocatedMb });
    recordPushHandled("early", 90);
    expect(takeLoopWork(gc(3, 10, 50), 100)).toEqual({ pushCount: 1, pushMs: 90, topPush: "early", topPushMs: 90, replies: 0, parseMs: 0,
      homeBuilds: 0, homeBuildMs: 0, homeRows: 0 });
    recordPushHandled("small", 4);
    recordPushHandled("large", 30);
    recordInvokeTransfer({ channel: "a", phase: "decoded", inflateMs: 5, parseMs: 12 });
    const build = timedHomeBuild((value: number) => value + 1);
    expect([build(1), build(2)]).toEqual([2, 3]);
    recordHomeRowRender();
    const work = takeLoopWork(gc(5, 10.25, 58.5), 140);
    expect(work).toEqual({
      pushCount: 2, pushMs: 34, topPush: "large", topPushMs: 30, replies: 1, parseMs: 12,
      rowRenders: 40, gcCount: 2, gcTime: 0.25, allocatedMb: 8.5,
      homeBuilds: 2, homeBuildMs: expect.any(Number), homeRows: 1,
    });
    const line = serializeMobileDebugRecord("warn", "performance", ["loop stall", { lagMs: 900, ...work }]);
    expect(JSON.parse(line).args[1]).toEqual({ lagMs: 900, ...work });
    expect(takeLoopWork(null, 140)).toEqual({ pushCount: 0, pushMs: 0, replies: 0, parseMs: 0, rowRenders: 0,
      homeBuilds: 0, homeBuildMs: 0, homeRows: 0 });
  });

  it("reads garbage collection totals only when the runtime reports all of them", () => {
    const stats = (value: object) => ({ HermesInternal: { getInstrumentedStats: () => value } });
    expect(readGcTotals(stats({ js_numGCs: 4, js_gcTime: 1.5, js_totalAllocatedBytes: 2 * 1024 * 1024 })))
      .toEqual({ count: 4, time: 1.5, allocatedMb: 2 });
    expect(readGcTotals(stats({ js_numGCs: 4 }))).toBeNull();
    expect(readGcTotals({})).toBeNull();
  });

  it("includes thermalState and JS heap snapshot in sync work metrics within the writer budget", () => {
    setJankMetricsEnabled(true);
    setRuntimeHealthSource(() => readRuntimeHealthMetrics(
      () => 'serious',
      {
        HermesInternal: {
          getInstrumentedStats: () => ({
            js_allocatedBytes: 42.5 * 1024 * 1024,
            js_heapSize: 64 * 1024 * 1024,
            js_numGCs: 18,
          }),
        },
      },
    ));
    for (let i = 0; i < 8; i++) {
      recordInvokeTransfer({ channel: `channel:${i}`, phase: 'decoded', inflateMs: i + 10, parseMs: 5 });
    }
    const line = serializeMobileDebugRecord('debug', 'performance', ['sync work metrics', takeSyncWorkMetrics()]);
    expect(line).not.toContain('[truncated]');
    expect(line).not.toContain('[redacted]');
    const snapshot = JSON.parse(line).args[1];
    expect(snapshot.decodes).toHaveLength(6);
    expect(snapshot.thermalState).toBe('serious');
    expect(snapshot.heap).toEqual({ usedMb: 42.5, heapMb: 64, gcCount: 18 });
  });

  it("degrades smoothly when native thermalState or Hermes stats are unavailable", () => {
    expect(readRuntimeHealthMetrics(() => null, {})).toBeNull();
    expect(readRuntimeHealthMetrics(() => { throw new Error('old binary'); }, {})).toBeNull();
    expect(readJsHeapSnapshot({
      performance: { memory: { usedJSHeapSize: 12 * 1024 * 1024, totalJSHeapSize: 32 * 1024 * 1024 } },
    })).toEqual({ usedMb: 12, heapMb: 32 });
    expect(readJsHeapSnapshot({
      HermesInternal: {
        getInstrumentedStats: () => ({
          js_allocatedBytes: 20 * 1024 * 1024,
          js_heapSize: 64 * 1024 * 1024,
          js_numGCs: 5,
          js_externalBytes: 12.5 * 1024 * 1024,
        }),
      },
    })).toEqual({ usedMb: 20, heapMb: 64, gcCount: 5, externalMb: 12.5 });
    setRuntimeHealthSource(() => { throw new Error('sampler boom'); });
    expect(takeSyncWorkMetrics()).not.toHaveProperty('thermalState');
    expect(takeSyncWorkMetrics()).not.toHaveProperty('heap');
  });
});
