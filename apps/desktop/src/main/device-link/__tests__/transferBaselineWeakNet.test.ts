/**
 * 测试价值（engineering-conventions.md §3.2）：
 * - 生产入口与可观察结果：
 *   1) `buildWeakNetFixture` / `buildDeterministicPngDataUrl` 与真实生产消费端（`parseAutomaticProjectIcon`、
 *      `createGhostComposerListHandlerCore`、`RemoteResourceRegistry`、`RemoteDesktopController`、
 *      `createControlledModelCatalogReader`、`runningLiveScreens`/`taskLiveScreens`）联合校验；
 *   2) `INFLIGHT_WEAK_NETWORK` + `LinkShaper` + `WireMeter` + `createDropOnceReliableResultRule` 在
 *      `vi.useFakeTimers()` 下的确定性时序、耗时换算、重传归因与断链清理；
 *   3) `readHarnessSwitches` / `resolveNetworkProfile` 的参数解析与非法输入拒绝。
 * - Bug / 规则依据：2026-12-07 航班弱网日志暴露基准对 6 条高流量通道长期使用空 stub、缺少弱网链路整形与
 *   重传观测；本单测把确定性 fixture 形态、压缩熵特征、iconRefs 复用对比及 LinkShaper 虚拟时钟/丢帧重传语义
 *   纳入毫秒级 CI 回归门禁。
 * - 现有覆盖缺口：此前 `apps/desktop/src/test/transfer-baseline/` 仅在手工 bench 跑完后做聚合检查，unit tier
 *   对弱网 fixture 生成器、网络 profile 与 LinkShaper 零覆盖。
 * - 最小失败输入：PNG 熵退化导致 gzip 折叠、任一通道结构偏离生产解析器、`LinkShaper` 丢帧早于 `WireMeter`
 *   导致重传漏计、或报告耗时未按倍率换算真实间隔。
 * - tier：desktop unit（纯进程内 + `vi.useFakeTimers()`，无真实等待，单文件 < 1s）。
 */
import { EventEmitter } from 'node:events';
import { gzipSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type WebSocket from 'ws';
import {
  encodeReliableFrames,
  PROTOCOL_VERSION,
  runningLiveScreens,
  taskLiveScreens,
} from '@cindy/device-link';
import { isProjectImageDraft, parseAutomaticProjectIcon } from '@cindy/maker-shared/project-alias-sync';
import { createGhostComposerListHandlerCore } from '../../cindy-brain/ghostComposerIpcCore';
import { createControlledModelCatalogReader } from '../../maker-ipc/controlledModelCatalog';
import { RemoteDesktopController } from '../../remote-desktop/controller';
import { GHOST_COMPOSER_LIST_CHANNEL } from '../../../shared/ghostComposer';
import { PLUGIN_ENGINES_INVOKE } from '../../../shared/pluginEngines';
import { runDeviceLinkInvokeContext } from '../invoke-context';
import { RemoteResourceRegistry } from '../remoteResourceRegistry';
import {
  buildDeterministicPngDataUrl,
  buildWeakNetFixture,
  LONG_SESSION_ID,
  mutateComposerPlugins,
  mutateRemoteResources,
  mutateScheduleSidebarIndex,
  WEAK_NET_PROJECT_KEYS,
} from '../../../test/transfer-baseline/fixture';
import {
  createDropOnceReliableResultRule,
  LinkShaper,
} from '../../../test/transfer-baseline/linkShaper';
import {
  INFLIGHT_WEAK_NETWORK,
  LOOPBACK_NETWORK,
  resolveNetworkProfile,
} from '../../../test/transfer-baseline/profiles';
import { readHarnessSwitches } from '../../../test/transfer-baseline/switches';
import { WireMeter } from '../../../test/transfer-baseline/wireMeter';

afterEach(() => {
  vi.useRealTimers();
});

describe('transfer-baseline weak-net fixtures and production handlers', () => {
  it('generates deterministic, high-entropy valid PNG data URLs that pass project icon validation', () => {
    const first = buildDeterministicPngDataUrl(42, 192, 192);
    const second = buildDeterministicPngDataUrl(42, 192, 192);
    const other = buildDeterministicPngDataUrl(43, 192, 192);

    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(isProjectImageDraft(first)).toBe(true);

    // Valid PNG magic header + realistic size (~195–210 KiB base64) that gzip cannot trivially collapse.
    const base64 = first.slice('data:image/png;base64,'.length);
    const rawPng = Buffer.from(base64, 'base64');
    expect(rawPng.subarray(0, 8)).toEqual(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    expect(first.length).toBeGreaterThan(170 * 1024);
    expect(first.length).toBeLessThan(260 * 1024);
    expect(gzipSync(Buffer.from(first, 'utf8')).byteLength).toBeGreaterThan(130 * 1024);
  });

  it('produces realistic non-empty fixtures accepted by all 6 production channel contracts', async () => {
    const fixture = buildWeakNetFixture(20261207);
    expect(buildWeakNetFixture(20261207)).toEqual(fixture);

    // 1. maker:schedule:list-sidebar-index-runs (~220–260 KiB decoded, unread + failed + running + latest)
    const scheduleBytes = Buffer.byteLength(JSON.stringify(fixture.scheduleIndex), 'utf8');
    expect(scheduleBytes).toBeGreaterThan(180 * 1024);
    expect(scheduleBytes).toBeLessThan(350 * 1024);
    expect(fixture.scheduleIndex.inflightRunIds.length).toBeGreaterThanOrEqual(2);
    expect(fixture.scheduleIndex.runs.some((r) => r.readAt === undefined)).toBe(true);
    expect(fixture.scheduleIndex.runs.some((r) => r.status === 'failed' && !!r.errorMsg)).toBe(true);
    const mutatedSchedule = mutateScheduleSidebarIndex(fixture.scheduleIndex, 1);
    expect(mutatedSchedule.runs.at(-1)?.runId).not.toBe(fixture.scheduleIndex.runs.at(-1)?.runId);
    expect(mutatedSchedule.runs.length).toBe(fixture.scheduleIndex.runs.length);

    // 2. sidebar-settings:get-project-auto-icon (4 projects × ~200 KiB valid PNG)
    let totalAutoIconBytes = 0;
    for (const key of WEAK_NET_PROJECT_KEYS) {
      const parsed = parseAutomaticProjectIcon(fixture.projectAutoIcons[key]);
      expect(parsed).not.toBeNull();
      expect(parsed?.image).toMatch(/^data:image\/png;base64,/);
      totalAutoIconBytes += Buffer.byteLength(JSON.stringify(parsed), 'utf8');
    }
    expect(totalAutoIconBytes).toBeGreaterThan(700 * 1024);

    // 3. ghosts:composer-list via real createGhostComposerListHandlerCore (legacy vs iconRefs/knownIcons)
    let currentPlugins = fixture.composerPlugins;
    const composerHandler = createGhostComposerListHandlerCore({
      list: () => currentPlugins,
      disabledIds: () => [],
      assertTrustedLocalEvent: () => {},
    });
    const invokeComposer = (args: unknown[]) =>
      runDeviceLinkInvokeContext(
        { controllerDeviceId: 'baseline-desktop', channel: GHOST_COMPOSER_LIST_CHANNEL },
        () => composerHandler({}, ...args),
      );
    const legacyReply = invokeComposer(['/workspace/demo']);
    const legacyBytes = Buffer.byteLength(JSON.stringify(legacyReply), 'utf8');
    expect(legacyBytes).toBeGreaterThan(750 * 1024);

    const coldWithRefs = invokeComposer(['/workspace/demo', { iconRefs: 1 }]);
    const knownIcons = coldWithRefs.map((entry) => entry.iconRef).filter((ref): ref is string => Boolean(ref));
    expect(knownIcons.length).toBe(8);

    currentPlugins = mutateComposerPlugins(currentPlugins, 1);
    const warmWithRefs = invokeComposer(['/workspace/demo', { iconRefs: 1, knownIcons }]);
    const warmBytes = Buffer.byteLength(JSON.stringify(warmWithRefs), 'utf8');
    expect(warmWithRefs.every((entry) => entry.iconDataUrl === undefined)).toBe(true);
    expect(warmBytes).toBeLessThan(24 * 1024);

    // 4. maker:remote-resources:list via real RemoteResourceRegistry
    const registry = new RemoteResourceRegistry();
    registry.register({
      collection: { id: 'plugins', resourceKind: 'plugin', title: 'Plugins' },
      list: async () => ({ collectionId: 'plugins', revision: 'r1', items: fixture.remoteResources.plugins }),
    });
    const pluginList = await registry.list(
      { controllerDeviceId: 'baseline-phone' },
      { client: { protocolVersion: 1, primitives: ['markdown'] }, collectionId: 'plugins' },
    );
    expect(Buffer.byteLength(JSON.stringify(pluginList), 'utf8')).toBeGreaterThan(700 * 1024);
    const mutatedResources = mutateRemoteResources(fixture.remoteResources, 1);
    expect(mutatedResources.plugins[0].revision).not.toBe(fixture.remoteResources.plugins[0].revision);

    // 5. device-link:remote-desktop:v1 via real RemoteDesktopController
    const desktopController = new RemoteDesktopController({
      authorized: () => true,
      capabilities: async () => fixture.remoteDesktop.capabilities,
      liveScreens: {
        list: async () => fixture.remoteDesktop.screens,
        open: async () => { throw new Error('unused'); },
        close: () => {},
      },
      frame: async () => null,
      startInput: async () => {},
      input: () => {},
      stopInput: () => {},
      stopVideo: () => {},
      offer: async () => '',
      changed: () => {},
    });
    const caps = (await desktopController.request('baseline-phone', { op: 'capabilities' }, 'relay')) as { liveScreens?: boolean };
    expect(caps.liveScreens).toBe(true);
    const screensReply = await desktopController.request('baseline-phone', { op: 'screens' }, 'relay');
    expect(runningLiveScreens(screensReply)).toHaveLength(1);
    expect(taskLiveScreens(screensReply, LONG_SESSION_ID)).toHaveLength(1);

    // 6. maker:model-catalog:read via real createControlledModelCatalogReader
    const readCatalog = createControlledModelCatalogReader({
      assertCaller: () => {},
      captureOwner: () => () => {},
      retryShareDirectory: async () => ({ receivedChangeSequence: 1 }),
      locations: async () => ({ status: 'complete', locations: fixture.modelCatalog.locations }),
      invoke: async (deviceId, channel, args) => {
        if (channel === 'maker:provider:list') return { ok: true, result: fixture.modelCatalog.providersByLocation[deviceId] };
        if (channel === PLUGIN_ENGINES_INVOKE.LIST) return { ok: true, result: fixture.modelCatalog.pluginEnginesByLocation[deviceId] };
        return { ok: true, result: fixture.modelCatalog.capabilitiesByLocation[deviceId]?.[String(args[0])] };
      },
    });
    const locations = (await readCatalog({ op: 'locations' })) as { locations: Array<{ agentDeviceId: string }> };
    expect(locations.locations).toHaveLength(3);
    const engines = (await readCatalog({
      op: 'read',
      agentDeviceId: locations.locations[0].agentDeviceId,
      channel: PLUGIN_ENGINES_INVOKE.LIST,
      args: [],
    })) as unknown[];
    expect(engines).toHaveLength(2);
    const sharedProviders = (await readCatalog({
      op: 'read',
      agentDeviceId: 'share:baseline-share-01',
      channel: 'maker:provider:list',
      args: [],
    })) as { providers: unknown[] };
    expect(sharedProviders.providers.length).toBeGreaterThan(0);
  });
});

describe('network profiles, switches, and deterministic LinkShaper', () => {
  it('resolves loopback and inflight-weak network profiles and rejects invalid env switches', () => {
    expect(resolveNetworkProfile(undefined)).toEqual(LOOPBACK_NETWORK);
    expect(resolveNetworkProfile('inflight-weak')).toEqual(INFLIGHT_WEAK_NETWORK);
    expect(INFLIGHT_WEAK_NETWORK.rttMs).toBe(1_000);
    expect(INFLIGHT_WEAK_NETWORK.bandwidthBytesPerSec).toBe(28 * 1024);
    expect(() => resolveNetworkProfile('mars-link')).toThrow(/Unknown network profile/);

    expect(readHarnessSwitches({
      TRANSFER_BASELINE_NETWORK: 'inflight-weak',
      TRANSFER_BASELINE_NETWORK_TIME_SCALE: '0.05',
      TRANSFER_BASELINE_RICH_FIXTURES: '1',
    })).toMatchObject({
      network: 'inflight-weak',
      networkTimeScale: 0.05,
      richFixtures: true,
    });
    expect(() => readHarnessSwitches({ TRANSFER_BASELINE_NETWORK_TIME_SCALE: '0' })).toThrow(/must be in \(0, 1\]/);
    expect(() => readHarnessSwitches({ TRANSFER_BASELINE_NETWORK_TIME_SCALE: '2' })).toThrow(/must be in \(0, 1\]/);
  });

  it('paces simultaneous frames in FIFO order and cancels timers on close', () => {
    vi.useFakeTimers();
    const runWithScale = (timeScale: number) => {
      vi.setSystemTime(1_000_000);
      const sentOrder: string[] = [];
      const recvOrder: string[] = [];
      const emitter = new EventEmitter();
      const rawSocket = Object.assign(emitter, {
        readyState: 1,
        send: (data: string) => { sentOrder.push(data); },
        terminate() { emitter.emit('close'); },
      });
      const shaper = new LinkShaper(
        { ...INFLIGHT_WEAK_NETWORK, jitterMs: 0 },
        { timeScale, seed: 7 },
      );
      shaper.setStage('shaped_stage');
      shaper.wrap(rawSocket as unknown as WebSocket);
      rawSocket.on('message', (data: Buffer) => recvOrder.push(data.toString()));

      const payloadA = 'A'.repeat(28 * 1024); // exactly 1000 ms serialization at 28 KiB/s
      const payloadB = 'B'.repeat(14 * 1024); // exactly 500 ms serialization at 28 KiB/s
      rawSocket.send(payloadA);
      rawSocket.send(payloadB);
      rawSocket.emit('message', Buffer.from(payloadA), false);
      rawSocket.emit('message', Buffer.from(payloadB), false);

      expect(sentOrder).toEqual([]);
      expect(recvOrder).toEqual([]);
      expect(shaper.pendingCount()).toBe(4);

      // Advance past both frames (1000ms + 500ms serialize + 500ms one-way = 2000ms sim).
      vi.advanceTimersByTime(Math.ceil(2_500 * timeScale));
      expect(sentOrder).toEqual([payloadA, payloadB]);
      expect(recvOrder).toEqual([payloadA, payloadB]);
      expect(shaper.pendingCount()).toBe(0);
      shaper.setStage('cancelled');

      // Queue another frame and close the socket immediately: timer must be canceled.
      rawSocket.send(payloadA);
      expect(shaper.pendingCount()).toBe(1);
      rawSocket.terminate();
      expect(shaper.pendingCount()).toBe(0);
      vi.advanceTimersByTime(5_000);
      expect(sentOrder).toHaveLength(2);

      return shaper.finish().find((s) => s.stage === 'shaped_stage')!;
    };

    const realTime = runWithScale(1);
    const compressed = runWithScale(0.04);

    expect(compressed.simulatedDurationMs).toBe(realTime.simulatedDurationMs);
    expect(compressed.wallDurationMs).toBeLessThan(realTime.wallDurationMs / 10);
    expect(compressed.peakQueueBytes.host_to_controller).toBeGreaterThan(40 * 1024);
  });

  it.each([1, 0.02])('projects a real processing gap at scale %s without counting trailing idle', (timeScale) => {
    vi.useFakeTimers();
    const rawSocket = Object.assign(new EventEmitter(), { readyState: 1, send: vi.fn() });
    const shaper = new LinkShaper(
      { ...INFLIGHT_WEAK_NETWORK, bandwidthBytesPerSec: null, jitterMs: 0 },
      { timeScale },
    );
    const socket = shaper.wrap(rawSocket as unknown as WebSocket);
    shaper.setStage('processing_gap');
    socket.send('request');
    vi.advanceTimersByTime(500 * timeScale);
    vi.advanceTimersByTime(400);
    rawSocket.emit('message', Buffer.from('response'), false);
    vi.advanceTimersByTime(500 * timeScale + 2_000);
    expect(shaper.finish()).toMatchObject([{
      stage: 'processing_gap',
      simulatedDurationMs: 1_000 + 400 / timeScale,
      wallDurationMs: 1_000 * timeScale + 400,
    }]);
  });

  it('drops one inbound reliable result segment after WireMeter so retransmits are attributed accurately', () => {
    vi.useFakeTimers();
    vi.setSystemTime(2_000_000);

    const meter = new WireMeter();
    const shaper = new LinkShaper({ ...INFLIGHT_WEAK_NETWORK, jitterMs: 0 }, { timeScale: 0.04 });
    const rawSocket = Object.assign(new EventEmitter(), {
      readyState: 1,
      send: (_data: string) => {},
    });

    // Exact production harness order: WireMeter.tap BEFORE LinkShaper.wrap.
    meter.tap(rawSocket as unknown as WebSocket, 'controller');
    shaper.wrap(rawSocket as unknown as WebSocket);
    meter.setStage('retransmit_stage');
    shaper.setStage('retransmit_stage');
    shaper.setDropRule(createDropOnceReliableResultRule([1]));

    const delivered: string[] = [];
    rawSocket.on('message', (data: Buffer) => delivered.push(data.toString()));

    // Register request id -> channel in WireMeter via outbound invoke.
    const invokeFrames = encodeReliableFrames(
      { v: PROTOCOL_VERSION, kind: 'invoke', id: 'req-sched-1', payload: { channel: 'maker:schedule:list-sidebar-index-runs', args: [] } },
      'ctrl-stream',
      1,
    );
    rawSocket.send(JSON.stringify(invokeFrames[0]));
    vi.advanceTimersByTime(100);

    // Host sends reliable invoke-result; first arrival is dropped by shaper, duplicate retry is delivered.
    const resultFrames = encodeReliableFrames(
      { v: PROTOCOL_VERSION, kind: 'invoke-result', id: 'req-sched-1', payload: { ok: true, result: { runs: [{ runId: 'r1' }] } } },
      'host-stream',
      1,
    );
    const rawText = JSON.stringify(resultFrames[0]);
    rawSocket.emit('message', Buffer.from(rawText), false);
    vi.advanceTimersByTime(200);
    expect(delivered).toHaveLength(0);

    // Host retransmits the same reliable frame; shaper allows the retry through.
    rawSocket.emit('message', Buffer.from(rawText), false);
    vi.advanceTimersByTime(200);
    expect(delivered).toHaveLength(1);

    const rows = meter.finish().rows.filter((r) => r.stage === 'retransmit_stage' && r.direction === 'host_to_controller');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      channel: 'maker:schedule:list-sidebar-index-runs',
      kind: 'result',
      messages: 1,
      frames: 2,
      retransmitFrames: 1,
    });
    const summary = shaper.finish().find((s) => s.stage === 'retransmit_stage');
    expect(summary?.droppedFrames.host_to_controller).toBe(1);
  });
});
