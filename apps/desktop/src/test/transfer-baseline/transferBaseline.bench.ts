/**
 * Device Link transfer baseline: one fixed session per controller profile over a
 * loopback self-hosted relay, counted frame by frame on the controller socket.
 * Run with `pnpm transfer:baseline` (see ./README.md). Output directory comes from
 * TRANSFER_BASELINE_OUT (default: <os tmp>/cindy-transfer-baseline).
 */
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdir, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import type WebSocket from 'ws';
import { encodeReliableFrames, MAX_TRANSPORT_CHUNK_BYTES, PROTOCOL_VERSION, type DeviceLinkTiming } from '@cindy/device-link';
import { buildFixture, buildWeakNetFixture, LARGE_SIDEBAR_SESSIONS, type WeakNetFixtureBundle } from './fixture';
import { startBaselineHost } from './hostHarness';
import { LinkShaper, type StageNetworkSummary } from './linkShaper';
import { INFLIGHT_WEAK_NETWORK, PROFILES, resolveNetworkProfile, type ControllerProfile, type NetworkProfile } from './profiles';
import { buildReport, renderMarkdown, type BaselineReport, type ProfileResult, type SelfCheck } from './report';
import { startBaselineRelay } from './relay';
import {
  EXTRA_STAGES,
  LIST_REPEAT_STAGES,
  LIST_SCALE_SUFFIX,
  STAGES,
  V4_STAGES,
  V5_WEAK_NET_STAGES,
  runListRepeat,
  runProfile,
  runV4,
  runV5WeakNet,
  withListScale,
  type ScenarioEnv,
} from './scenarios';
import { applyCapabilitySwitches, readCapabilitySwitches, readHarnessSwitches } from './switches';
import type { DeclaredCapabilities } from './wireMeter';
import { webSocketFrameBytes, WireMeter } from './wireMeter';

// PR #9937: the meter's public socket tap must attribute duplicate segments'
// frames, bytes and retransmit counts to the same channel. The fixed-session
// self-checks did not inject duplicates. Manual baseline tier, in-memory socket.
it('wire meter attributes in-flight and completed retransmits to their actual channel', () => {
  const meter = new WireMeter();
  const socket = Object.assign(new EventEmitter(), { send: () => {} });
  meter.tap(socket as unknown as WebSocket, 'controller');
  meter.setStage('segmented');
  const logical = { channel: 'maker:event', payload: { text: 'x'.repeat(MAX_TRANSPORT_CHUNK_BYTES + 1) } };
  const frames = encodeReliableFrames({ v: PROTOCOL_VERSION, kind: 'push', payload: logical }, 'meter-stream', 1);
  expect(frames.length).toBeGreaterThan(1);
  const observed = [frames[0], frames[0], ...frames.slice(1), frames[0]];
  for (const frame of observed) socket.emit('message', Buffer.from(JSON.stringify(frame)), false);
  const rows = meter.finish().rows;
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({ channel: 'maker:event', kind: 'push', frames: observed.length,
    retransmitFrames: 2, messages: 1, decodedBytes: Buffer.byteLength(JSON.stringify(logical)),
    wireBytes: observed.reduce((sum, frame) => sum + webSocketFrameBytes(Buffer.byteLength(JSON.stringify(frame)), false), 0) });
});

const HOST_ID = 'baseline-host';

interface EnvironmentOptions {
  fixture: ReturnType<typeof buildFixture>;
  meter: WireMeter;
  dropTransfer: readonly string[];
  weakNetFixture?: WeakNetFixtureBundle;
  network?: NetworkProfile;
  networkTimeScale?: number | null;
}

/** One loopback relay + controlled host for one profile; torn down even when a stage fails. */
async function withEnvironment(
  options: EnvironmentOptions,
  run: (env: ScenarioEnv) => Promise<void>,
): Promise<StageNetworkSummary[]> {
  const shaper = options.network && options.network.id !== 'loopback'
    ? new LinkShaper(options.network, {
        ...(options.networkTimeScale != null ? { timeScale: options.networkTimeScale } : {}),
      })
    : undefined;
  const hostTiming: Partial<DeviceLinkTiming> | undefined = shaper
    ? { transportRetryIntervalMs: shaper.scaledRetryIntervalMs() }
    : undefined;
  const controllerTiming: Partial<DeviceLinkTiming> | undefined = shaper
    ? {
        transportRetryIntervalMs: shaper.scaledRetryIntervalMs(),
        reconnectBaseMs: 50,
        reconnectMaxMs: 250,
        requestTimeoutMs: Math.max(45_000, Math.ceil(240_000 * shaper.timeScale)),
      }
    : undefined;
  const relay = await startBaselineRelay(HOST_ID, PROFILES.map((p) => ({ deviceId: p.deviceId, deviceName: p.deviceName, platform: p.platform })));
  try {
    const host = await startBaselineHost({
      wsUrl: relay.wsUrl,
      deviceId: HOST_ID,
      credential: relay.credentials.get(HOST_ID)!,
      meter: options.meter,
      fixture: options.fixture,
      weakNetFixture: options.weakNetFixture,
      timing: hostTiming,
    });
    try {
      await expect.poll(() => host.client.getStatus(), { timeout: 15_000, interval: 20 }).toBe('online');
      await run({
        host,
        meter: options.meter,
        wsUrl: relay.wsUrl,
        credentials: relay.credentials,
        shaper,
        controllerTiming,
        dropTransfer: options.dropTransfer,
      });
    } finally {
      await host.close();
    }
  } finally {
    await relay.close();
  }
  return shaper ? shaper.finish() : [];
}

function sourceInfo(): { commit: string | null; dirty: boolean | null } {
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    const dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { encoding: 'utf8' }).trim().length > 0;
    return { commit, dirty };
  } catch {
    return { commit: null, dirty: null };
  }
}

it('measures the fixed remote session for every controller profile', async () => {
  const harness = readHarnessSwitches();
  const fixture = buildFixture(undefined, { realisticRows: harness.realisticRows });
  const largeFixture = buildFixture(LARGE_SIDEBAR_SESSIONS, { realisticRows: harness.realisticRows });
  const scope = process.env.TRANSFER_BASELINE_SCOPE ?? 'all';
  if (!['all', 'v1', 'lists', 'weaknet'].includes(scope)) {
    throw new Error('TRANSFER_BASELINE_SCOPE must be all, v1, lists or weaknet');
  }
  const needWeakNetFixture = scope === 'all' || scope === 'weaknet' || harness.richFixtures;
  const weakNetFixture = needWeakNetFixture ? buildWeakNetFixture() : undefined;
  const defaultNetwork = resolveNetworkProfile(harness.network);
  const only = process.env.TRANSFER_BASELINE_PROFILE;
  const profiles = PROFILES.filter((p) => !only || p.id === only);
  if (profiles.length === 0) throw new Error(`TRANSFER_BASELINE_PROFILE must be one of: ${PROFILES.map((p) => p.id).join(', ')}`);
  const results: ProfileResult[] = [];
  // Debug aids: TRANSFER_BASELINE_TRACE=stage,stage (or *) keeps a per-message timeline in the
  // JSON; TRANSFER_BASELINE_SCOPE=v1 stops after the v1 stages, =lists runs only the v3 list
  // stages (both sizes), =weaknet runs only the v5 inflight weak-network high-traffic stages.
  const traceStages = new Set((process.env.TRANSFER_BASELINE_TRACE ?? '').split(',').map((name) => name.trim()).filter(Boolean));
  const v1Only = scope === 'v1';
  for (const base of profiles) {
    const switches = readCapabilitySwitches(base.id);
    const profile = applyCapabilitySwitches(base, switches);
    // v1 + v2 on one host; v3 (two list sizes), v4, and v5 weak-net each on fresh hosts.
    interface RunSpec {
      fixture: ReturnType<typeof buildFixture>;
      weakNetFixture?: WeakNetFixtureBundle;
      network?: NetworkProfile;
      run: (env: ScenarioEnv) => Promise<void>;
    }
    const runs: RunSpec[] = [];
    if (scope === 'all' || scope === 'v1') {
      runs.push({
        fixture,
        weakNetFixture: harness.richFixtures ? weakNetFixture : undefined,
        network: defaultNetwork,
        run: (env) => runProfile(env, profile, { v1Only }),
      });
    }
    if (scope === 'all' || scope === 'lists') {
      runs.push({
        fixture,
        weakNetFixture: harness.richFixtures ? weakNetFixture : undefined,
        network: defaultNetwork,
        run: (env) => runListRepeat(env, profile),
      });
      runs.push({
        fixture: largeFixture,
        weakNetFixture: harness.richFixtures ? weakNetFixture : undefined,
        network: defaultNetwork,
        run: (env) => runListRepeat(env, profile, LIST_SCALE_SUFFIX),
      });
    }
    if (scope === 'all') {
      runs.push({
        fixture,
        weakNetFixture: harness.richFixtures ? weakNetFixture : undefined,
        network: defaultNetwork,
        run: (env) => runV4(env, profile),
      });
    }
    if (scope === 'all' || scope === 'weaknet') {
      runs.push({
        fixture,
        weakNetFixture,
        network: INFLIGHT_WEAK_NETWORK,
        run: (env) => runV5WeakNet(env, profile),
      });
    }
    const parts = [];
    const declared: DeclaredCapabilities = {};
    for (const spec of runs) {
      const meter = new WireMeter(traceStages);
      const network = await withEnvironment(
        {
          fixture: spec.fixture,
          meter,
          dropTransfer: switches.dropTransfer,
          weakNetFixture: spec.weakNetFixture,
          network: spec.network,
          networkTimeScale: harness.networkTimeScale,
        },
        spec.run,
      );
      parts.push({ ...meter.finish(), network, trace: meter.trace });
      for (const key of ['hello', 'linkOpen', 'subscribe'] as const) {
        const seen = meter.declared[key];
        if (seen) declared[key] = [...new Set([...(declared[key] ?? []), ...seen])];
      }
    }
    results.push({
      profile: profile.id,
      rows: parts.flatMap((part) => part.rows),
      sockets: parts.flatMap((part) => part.sockets),
      network: parts.flatMap((part) => part.network),
      declared,
      switches,
      trace: parts.flatMap((part) => part.trace),
    });
  }
  const report = buildReport(results, sourceInfo(), harness);
  report.selfChecks = selfChecks(report);
  const outDir = process.env.TRANSFER_BASELINE_OUT || path.join(os.tmpdir(), 'cindy-transfer-baseline');
  await mkdir(outDir, { recursive: true });
  const markdown = renderMarkdown(report);
  await writeFile(path.join(outDir, 'transfer-baseline.json'), `${JSON.stringify(report, null, 2)}\n`);
  await writeFile(path.join(outDir, 'transfer-baseline.md'), `${markdown}\n`);
  process.stdout.write(`\n${markdown}\n\nWrote ${path.join(outDir, 'transfer-baseline.json')}\n`);
  // Written first, so a failed check still leaves the data; `unknown` (undecodable pushes) does not fail.
  const failed = (report.selfChecks ?? []).filter((check) => check.result === 'fail');
  expect(failed.map((check) => `${check.profile} ${check.name}: ${check.detail}`)).toEqual([]);
});

/** The stages that ran must have measured what they are named after (stages a scope skipped are not checked). */
function selfChecks(report: BaselineReport): SelfCheck[] {
  const checks: SelfCheck[] = [];
  for (const [id, profile] of Object.entries(report.profiles)) {
    const ran = (stage: string) => stage in profile.stages;
    const channel = (stage: string, kind: string, name: string) =>
      profile.stages[stage]?.channels.find((row) => row.direction === 'host_to_controller' && row.kind === kind && row.channel === name);
    const check = (name: string, ok: boolean, detail: string, unknown = false) =>
      checks.push({ profile: id, name, result: unknown ? 'unknown' : ok ? 'pass' : 'fail', detail });
    const atLeast = (name: string, stage: string, kind: string, channelName: string, min: number) => {
      if (!ran(stage)) return;
      const count = channel(stage, kind, channelName)?.messages ?? 0;
      check(name, count >= min, `${count} ${channelName} ${kind} messages (want >= ${min})`);
    };
    const decodedAtLeast = (name: string, stage: string, channelName: string, minBytes: number) => {
      if (!ran(stage)) return;
      const bytes = channel(stage, 'result', channelName)?.decodedBytes ?? 0;
      check(name, bytes >= minBytes, `${bytes} B decoded on ${channelName} (want >= ${minBytes})`);
    };
    const repeat = withListScale(LIST_REPEAT_STAGES[id as ControllerProfile['id']]);
    for (const stage of [...STAGES, ...EXTRA_STAGES, ...repeat, ...V4_STAGES, ...V5_WEAK_NET_STAGES].filter(ran)) {
      const messages = profile.stages[stage].totals.host_to_controller.messages;
      check(`${stage} has traffic`, messages > 0, `${messages} messages`);
      if (report.harness.network === 'inflight-weak') {
        const shaped = profile.stages[stage].network?.profile;
        check(`${stage} has weak-net metrics`, shaped === 'inflight-weak', shaped ?? 'missing');
      }
    }
    atLeast('expand details', 'expand_work_groups', 'result', 'local-db:messages:work-details', 2);
    if (ran('live_turn_tool_results')) {
      const batch = channel('live_turn_tool_results', 'push', 'maker:event:batch');
      const visible = batch?.breakdown?.['event:tool_result_full']?.count ?? 0;
      check('visible results', visible === 6, `${visible} tool_result_full events (want 6)`, (batch?.decodedUnknownMessages ?? 0) > 0);
    }
    atLeast('expanded refetch', 'live_turn_with_expanded', 'result', 'local-db:messages:work-details', 1);
    for (const stage of repeat) atLeast(`${stage} list read`, stage, 'result', 'local-db:sessions:list', 1);
    atLeast('noskip read-ahead', 'reconnect_after_prefetch_noskip', 'result', 'local-db:messages:view', 5);
    atLeast('running group expanded', 'live_turn_expanded_running', 'result', 'local-db:messages:work-details', 1);

    // Scenario v5 weak-net self-checks (2026-12-07 flight channels + inflight-weak shaper + retransmits).
    if (ran('weak_net_cold_boot')) {
      decodedAtLeast('weak-net cold schedule index', 'weak_net_cold_boot', 'maker:schedule:list-sidebar-index-runs', 150 * 1024);
      atLeast('weak-net cold auto-icons count', 'weak_net_cold_boot', 'result', 'sidebar-settings:get-project-auto-icon', 4);
      decodedAtLeast('weak-net cold auto-icons bytes', 'weak_net_cold_boot', 'sidebar-settings:get-project-auto-icon', 600 * 1024);
      decodedAtLeast('weak-net cold composer list', 'weak_net_cold_boot', 'ghosts:composer-list', 600 * 1024);
      atLeast('weak-net cold remote resources count', 'weak_net_cold_boot', 'result', 'maker:remote-resources:list', 3);
      decodedAtLeast('weak-net cold remote resources bytes', 'weak_net_cold_boot', 'maker:remote-resources:list', 600 * 1024);
      atLeast('weak-net cold remote desktop', 'weak_net_cold_boot', 'result', 'device-link:remote-desktop:v1', 2);
      atLeast('weak-net cold model catalog', 'weak_net_cold_boot', 'result', 'maker:model-catalog:read', 10);
      const simMs = profile.stages.weak_net_cold_boot.network?.simulatedDurationMs ?? 0;
      check('weak-net cold shaped duration', simMs > 0, `simulatedDurationMs=${simMs}`);
    }
    if (ran('weak_net_warm_unchanged')) {
      const notModified = profile.stages.weak_net_warm_unchanged.totals.host_to_controller.notModifiedMessages;
      check('weak-net warm unchanged notModified', notModified >= 3, `${notModified} notModified results (want >= 3)`);
      atLeast('weak-net warm screens poll', 'weak_net_warm_unchanged', 'result', 'device-link:remote-desktop:v1', 2);
    }
    if (ran('weak_net_warm_changed')) {
      decodedAtLeast('weak-net warm changed schedule index', 'weak_net_warm_changed', 'maker:schedule:list-sidebar-index-runs', 150 * 1024);
      decodedAtLeast('weak-net warm changed remote resources', 'weak_net_warm_changed', 'maker:remote-resources:list', 600 * 1024);
      const composerBytes = channel('weak_net_warm_changed', 'result', 'ghosts:composer-list')?.decodedBytes ?? 0;
      if (id === 'desktop') {
        check('weak-net warm changed composer iconRefs reuse', composerBytes > 0 && composerBytes < 48 * 1024, `${composerBytes} B decoded (want < 48 KiB via iconRefs)`);
      } else {
        check('weak-net warm changed composer full resend', composerBytes >= 600 * 1024, `${composerBytes} B decoded (want >= 600 KiB without iconRefs)`);
      }
      atLeast('weak-net warm changed screens poll', 'weak_net_warm_changed', 'result', 'device-link:remote-desktop:v1', 3);
    }
    if (ran('weak_net_reconnect_retransmit')) {
      const retrans = profile.stages.weak_net_reconnect_retransmit.totals.host_to_controller.retransmitFrames;
      check('weak-net reconnect retransmits', retrans >= 1, `${retrans} retransmitFrames (want >= 1)`);
      const dropped = profile.stages.weak_net_reconnect_retransmit.network?.droppedFrames.host_to_controller ?? 0;
      check('weak-net reconnect downlink drop injected', dropped >= 1, `${dropped} dropped downlink frames (want >= 1)`);
    }
  }
  return checks;
}
