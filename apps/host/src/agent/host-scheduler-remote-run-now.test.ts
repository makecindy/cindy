import assert from 'node:assert/strict';
import test from 'node:test';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import {
  createRealLoopbackHostNode,
  spawnLoopbackHostPeer,
  startLocalTestModelServer,
  unwrapFramePayload,
  waitUntil,
} from '../test-support/loopback-host-peer.js';

function mulberry32(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

test('property(seed=20261225): real loopback Host A -> Host B schedule_run_now traverses production auth, Device Link allowlist, isolated Scheduler execution, distinguishes acceptance vs completion, and never retries or misfires locally', async t => {
  const rng = mulberry32(20261225);
  const modelServer = await startLocalTestModelServer();
  t.after(() => modelServer.close());

  let dropNextRunNowResult = false;
  let hostBBlackholed = false;
  const runNowInvokeIds = new Set<string>();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host-a', 'host-b'],
    notifyDisconnect: () => true,
    dropFrame: (src: string, frame: any) => {
      if (src === 'host-b' && hostBBlackholed) return true;
      const inner = unwrapFramePayload(frame);
      if (src === 'host-a' && frame.kind === 'invoke' && inner?.channel === 'maker:schedule:run-now' && dropNextRunNowResult) {
        runNowInvokeIds.add(frame.id);
        return false;
      }
      if (src === 'host-b' && frame.kind === 'invoke-result' && runNowInvokeIds.has(frame.id)) {
        runNowInvokeIds.delete(frame.id);
        dropNextRunNowResult = false;
        hostBBlackholed = true;
        const sockA = relay.sockets.get('host-a');
        if (sockA) {
          sockA.send(JSON.stringify({ v: 1, kind: 'link-close', src: 'host-b', dst: 'host-a', payload: { reason: 'shutdown' } }));
        }
        const sockB = relay.sockets.get('host-b');
        if (sockB) sockB.close();
        return true;
      }
      return false;
    },
  } as any);
  t.after(() => relay.close());

  const hostBPeer = await spawnLoopbackHostPeer({
    deviceId: 'host-b',
    deviceName: 'Peer-Host-B',
    ownerId: 'owner-sched-loopback',
    relayUrl: relay.url,
    modelServerUrl: modelServer.url,
    peers: [{
      deviceId: 'host-a',
      name: 'Init-Host-A',
      platform: 'linux',
      app: 'cindy',
      appVersion: '0.1.198',
      lastSeenAt: null,
      online: true,
      busy: false,
      remoteControlEnabled: true,
      controlEnabled: true,
      isSelf: false,
    }],
  });
  t.after(() => hostBPeer.close());

  const hostA = await createRealLoopbackHostNode({
    deviceId: 'host-a',
    deviceName: 'Init-Host-A',
    ownerId: 'owner-sched-loopback',
    relayUrl: relay.url,
    modelServerUrl: modelServer.url,
    peers: [
      {
        deviceId: 'host-b',
        name: 'Peer-Host-B',
        platform: 'darwin',
        app: 'cindy',
        appVersion: '0.1.198',
        lastSeenAt: null,
        online: true,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      },
      {
        deviceId: 'host-offline',
        name: 'Offline-Computer',
        platform: 'win32',
        app: 'cindy',
        appVersion: '0.1.198',
        lastSeenAt: null,
        online: false,
        busy: false,
        remoteControlEnabled: true,
        controlEnabled: true,
        isSelf: false,
      },
    ],
    initialSessions: [{
      id: 'owner-session-a',
      title: 'Owner Task A',
      agentKind: 'cc',
      model: 'claude-model-a',
      providerId: 'provider-a',
    }],
  });
  t.after(() => hostA.close());

  const localDecoy = await hostA.createIsolatedSchedule({
    name: 'Local Decoy Schedule',
    prompt: 'never fire locally for remote calls',
  });

  for (let round = 0; round < 3; round++) {
    const tag = `r${round}-${Math.floor(rng() * 1e9).toString(16)}`;
    const remoteSched = await hostBPeer.call<{ id: string }>('createIsolatedSchedule', {
      name: `Remote Job ${tag}`,
      prompt: `side-effect-free test ${tag}`,
    });

    await hostBPeer.call('setHoldNextScheduleRun', { hold: true });

    const beforeRemoteFires = (await hostBPeer.call<any>('readDbState')).scheduleFires.length;
    const accepted = await hostA.runMcpInRealTurn(
      'cindy_scheduler',
      'schedule_run_now',
      { id: remoteSched.id, device: 'host-b' },
      'owner-session-a',
    );

    assert.equal(accepted.ok, true, `round ${round}: schedule_run_now failed: ${JSON.stringify(accepted)}`);
    assert.equal(accepted.deviceId, 'host-b');
    const runId = String((accepted.data as any)?.runId ?? accepted.runId ?? '');
    assert.ok(runId.length > 0, `round ${round}: missing runId in acceptance receipt: ${JSON.stringify(accepted)}`);

    await waitUntil(async () => {
      const st = await hostBPeer.call<any>('readDbState');
      return st.scheduleFires.length === beforeRemoteFires + 1;
    }, 10_000, `round ${round}: remote runner fired`);

    const stateWhileHeld = await hostBPeer.call<any>('readDbState');
    assert.equal(stateWhileHeld.scheduleFires.length, beforeRemoteFires + 1, 'target must trigger exactly once');
    assert.equal(stateWhileHeld.scheduleFires.at(-1).completed, false, 'acceptance must return before run completes');
    assert.equal(hostA.scheduleFires.length, 0, 'local decoy scheduler must never fire');

    await hostBPeer.call('releaseAllScheduleGates', {});
    await waitUntil(async () => {
      const st = await hostBPeer.call<any>('readDbState');
      return st.scheduleRuns.some((r: any) => r.id === runId && r.status === 'success');
    }, 10_000, `round ${round}: remote run completed`);

    const runsRes = await hostA.runMcpInRealTurn(
      'cindy_scheduler',
      'schedule_list_runs',
      { scheduleId: remoteSched.id, device: 'host-b', limit: 5 },
      'owner-session-a',
    );
    assert.equal(runsRes.ok, true, JSON.stringify(runsRes));
    const groupRuns = Array.isArray(runsRes.groups)
      ? (runsRes.groups as Array<Record<string, any>>).find(g => g.deviceId === 'host-b')?.data
      : undefined;
    const runsList = (Array.isArray(groupRuns)
      ? groupRuns
      : Array.isArray(runsRes.data)
        ? runsRes.data
        : runsRes.runs ?? []) as Array<Record<string, any>>;
    const completedRun = runsList.find(r => r.id === runId);
    assert.ok(completedRun, `round ${round}: run ${runId} must appear in schedule_list_runs: ${JSON.stringify(runsRes)}`);
    assert.equal(completedRun.status, 'success');
    assert.ok(String(completedRun.resultText ?? '').includes(`schedule-executed::host-b::${remoteSched.id}::${runId}`));
  }

  const allRes = await hostA.runMcpInRealTurn(
    'cindy_scheduler',
    'schedule_run_now',
    { id: localDecoy.id, device: 'all' },
    'owner-session-a',
  );
  assert.equal(allRes.ok, false);
  assert.equal(allRes.code ?? allRes.errorCode, 'INVALID_PARAMS', JSON.stringify(allRes));

  const offlineRes = await hostA.runMcpInRealTurn(
    'cindy_scheduler',
    'schedule_run_now',
    { id: localDecoy.id, device: 'host-offline' },
    'owner-session-a',
  );
  assert.equal(offlineRes.ok, false);
  assert.equal(offlineRes.code ?? offlineRes.errorCode, 'REMOTE_DEVICE_OFFLINE', JSON.stringify(offlineRes));
  assert.equal(hostA.scheduleFires.length, 0);

  for (const [tool, args] of [
    ['schedule_create', { device: 'host-b', name: 'Blocked', prompt: 'no', cronExpr: '0 9 * * *', timezone: 'UTC', recurring: false, agentKind: 'pi' }],
    ['schedule_update', { device: 'host-b', id: localDecoy.id, name: 'Blocked' }],
    ['schedule_pause', { device: 'host-b', id: localDecoy.id }],
    ['schedule_resume', { device: 'host-b', id: localDecoy.id }],
    ['schedule_delete', { device: 'host-b', id: localDecoy.id }],
  ] as const) {
    const blockedWrite = await hostA.runMcpInRealTurn(
      'cindy_scheduler',
      tool,
      args as Record<string, unknown>,
      'owner-session-a',
    );
    assert.equal(blockedWrite.ok, false, `${tool} must remain blocked remotely`);
    assert.equal(blockedWrite.code ?? blockedWrite.errorCode, 'REMOTE_UNSUPPORTED', `${tool}: ${JSON.stringify(blockedWrite)}`);
  }

  const readOnlyGuard = await hostA.hostLink!.invokeSameAccountScheduleRead('host-b', 'maker:schedule:run-now', ['x']);
  assert.equal(readOnlyGuard.ok, false);
  if (!readOnlyGuard.ok) assert.equal(readOnlyGuard.error.code, 'CHANNEL_NOT_ALLOWED');

  const callDeleteGuard = await hostA.hostLink!.invokeSameAccountScheduleCall('host-b', 'maker:schedule:delete', ['x']);
  assert.equal(callDeleteGuard.ok, false);
  if (!callDeleteGuard.ok) assert.equal(callDeleteGuard.error.code, 'CHANNEL_NOT_ALLOWED');

  hostA.setBlockedStates({ sharedSessionId: 'owner-session-a' });
  const sharedDenied = await hostA.runMcpInRealTurn(
    'cindy_scheduler',
    'schedule_run_now',
    { id: localDecoy.id, device: 'host-b' },
    'owner-session-a',
  );
  assert.equal(sharedDenied.ok, false);
  assert.equal(sharedDenied.errorCode ?? sharedDenied.code, 'PERMISSION_DENIED', JSON.stringify(sharedDenied));
  hostA.clearBlockedStates('owner-session-a');

  const dropSched = await hostBPeer.call<{ id: string }>('createIsolatedSchedule', {
    name: 'Drop Result Schedule',
    prompt: 'verify no auto retry on unknown outcome',
  });
  await hostBPeer.call('setHoldNextScheduleRun', { hold: false });
  const firesBeforeDrop = (await hostBPeer.call<any>('readDbState')).scheduleFires.length;
  dropNextRunNowResult = true;

  const uncertainRes = await hostA.runMcpInRealTurn(
    'cindy_scheduler',
    'schedule_run_now',
    { id: dropSched.id, device: 'host-b' },
    'owner-session-a',
  );
  assert.equal(uncertainRes.ok, false, JSON.stringify(uncertainRes));
  const uncertainCode = uncertainRes.code ?? uncertainRes.errorCode;
  assert.ok(
    uncertainCode === 'REMOTE_RESULT_UNKNOWN' || uncertainCode === 'REMOTE_TIMEOUT',
    `expected unknown outcome code, got ${JSON.stringify(uncertainRes)}`,
  );

  await waitUntil(async () => {
    const st = await hostBPeer.call<any>('readDbState');
    return st.scheduleFires.length === firesBeforeDrop + 1;
  }, 10_000, 'dropped run-now executed once on Host B');

  const stateAfterDrop = await hostBPeer.call<any>('readDbState');
  assert.equal(stateAfterDrop.scheduleFires.length, firesBeforeDrop + 1, 'must NEVER auto-retry after unknown outcome');
  assert.equal(hostA.scheduleFires.length, 0, 'local scheduler must never misfire on remote drop');
});
