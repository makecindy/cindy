import assert from 'node:assert/strict';
import test from 'node:test';
import { DL_SESSION_HANDOFF_CHANNEL } from '@cindy/device-link';
import { startClassicDeviceLinkRelay } from '../test-support/classic-device-link-relay.mjs';
import {
  computeDynamicQuestionDigest,
  computeDynamicReplyDigest,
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

test('property(seed=20261226): real dual-Host loopback Device Link supports remote discovery, create with explicit Model B, multi-turn dialogue, companion Q&A, reverse dispatch, and strict real auth boundaries', async t => {
  const rng = mulberry32(20261226);
  const modelServer = await startLocalTestModelServer();
  t.after(() => modelServer.close());

  let dropNextHandoffCreateResult = false;
  let hostBBlackholed = false;
  const droppedHandoffIds = new Set<string>();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host-a', 'host-b'],
    notifyDisconnect: () => true,
    dropFrame: (src: string, frame: any) => {
      if (src === 'host-b' && hostBBlackholed) return true;
      if (frame.dst && frame.id && (frame.kind === 'link-open' || frame.kind === 'invoke')) {
        const targetSock = relay.sockets.get(frame.dst);
        if (!targetSock || targetSock.readyState !== 1) {
          const srcSock = relay.sockets.get(src);
          if (srcSock && srcSock.readyState === 1) {
            srcSock.send(JSON.stringify({
              v: 1,
              kind: 'relay-error',
              id: frame.id,
              payload: { dst: frame.dst, code: 'DEVICE_OFFLINE', message: 'Target device is offline' },
            }));
          }
          return true;
        }
      }
      const inner = unwrapFramePayload(frame);
      if (
        src === 'host-a'
        && frame.kind === 'invoke'
        && inner?.channel === DL_SESSION_HANDOFF_CHANNEL
        && inner?.args?.[0]?.action === 'create'
        && dropNextHandoffCreateResult
      ) {
        droppedHandoffIds.add(frame.id);
        return false;
      }
      if (src === 'host-b' && frame.kind === 'invoke-result' && droppedHandoffIds.has(frame.id)) {
        droppedHandoffIds.delete(frame.id);
        dropNextHandoffCreateResult = false;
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
    ownerId: 'owner-xdev-loopback',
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
    initialCompanion: {
      botId: 'bot-b',
      sessionId: 'companion-session-b',
      name: 'Companion B',
      agentKind: 'codex',
      model: 'codex-model-b',
      providerId: 'provider-b',
    },
    hiddenCompanion: {
      botId: 'bot-b-hidden',
      sessionId: 'companion-session-b-hidden',
      name: 'Hidden Companion B',
    },
    initialSessions: [{
      id: 'existing-task-b',
      title: 'Existing Task B',
      agentKind: 'codex',
      model: 'codex-model-b',
      providerId: 'provider-b',
    }],
  });
  t.after(() => hostBPeer.close());

  const hostBInfo = await hostBPeer.call<any>('readDbState');
  const hostBProjectDir = String((hostBInfo.sessions as Array<Record<string, any>>)[0]!.working_dir);
  const hostBAcpProvider = 'acp-plugin:fixture-plugin:antigravity';

  const hostA = await createRealLoopbackHostNode({
    deviceId: 'host-a',
    deviceName: 'Init-Host-A',
    ownerId: 'owner-xdev-loopback',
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
        name: 'Offline-Host',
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
    initialSessions: [
      {
        id: 'origin-session-a',
        title: 'Origin Session A',
        agentKind: 'cc',
        model: 'claude-model-a',
        providerId: 'provider-a',
      },
      {
        id: 'decoy-session-a',
        title: 'Decoy Session A',
        agentKind: 'cc',
        model: 'claude-model-a',
        providerId: 'provider-a',
      },
    ],
  });
  t.after(() => hostA.close());

  await t.test('phase 1: remote discovery (devices, teammates, sessions, projects, models)', async () => {
    const devicesRes = await hostA.runMcpInRealTurn('cindy_helper', 'host_devices', {}, 'origin-session-a');
    assert.equal(devicesRes.ok, true, JSON.stringify(devicesRes));
    assert.equal(devicesRes.crossDeviceAvailable, true);
    assert.ok((devicesRes.devices as any[]).some(d => d.deviceId === 'host-b' && d.available === true));

    const teammatesRes = await hostA.runMcpInRealTurn('cindy_helper', 'list_teammates', { device: 'host-b' }, 'origin-session-a');
    assert.equal(teammatesRes.ok, true, `list_teammates on host-b failed: ${JSON.stringify(teammatesRes)}`);
    const teammateGroup = Array.isArray(teammatesRes.groups)
      ? (teammatesRes.groups as Array<Record<string, any>>).find(g => g.deviceId === 'host-b')
      : teammatesRes;
    const discoveredTeammates = (teammateGroup?.teammates ?? []) as Array<Record<string, any>>;
    assert.ok(discoveredTeammates.some(b => b.id === 'bot-b'), `expected bot-b in ${JSON.stringify(teammatesRes)}`);
    assert.equal(discoveredTeammates.some(b => b.id === 'bot-b-hidden'), false, 'hidden companion must not leak remotely');

    const sessionsRes = await hostA.runMcpInRealTurn('cindy_helper', 'list_sessions', { device: 'host-b' }, 'origin-session-a');
    assert.equal(sessionsRes.ok, true, JSON.stringify(sessionsRes));
    const sessionGroup = Array.isArray(sessionsRes.groups)
      ? (sessionsRes.groups as Array<Record<string, any>>).find(g => g.deviceId === 'host-b')
      : sessionsRes;
    const discoveredSessions = (sessionGroup?.sessions ?? []) as Array<Record<string, any>>;
    assert.ok(
      discoveredSessions.some(s => s.sessionId === 'host-b::existing-task-b' || s.id === 'host-b::existing-task-b'),
      `expected existing-task-b in ${JSON.stringify(sessionsRes)}`,
    );
    assert.ok(
      discoveredSessions.some(s => s.sessionId === 'host-b::companion-session-b' || s.id === 'host-b::companion-session-b'),
      `expected companion-session-b in ${JSON.stringify(sessionsRes)}`,
    );

    const projectsRes = await hostA.runMcpInRealTurn('cindy_helper', 'list_projects', { device: 'host-b' }, 'origin-session-a');
    assert.equal(projectsRes.ok, true, JSON.stringify(projectsRes));
    const projectList = (
      Array.isArray(projectsRes.projects)
        ? projectsRes.projects
        : Array.isArray(projectsRes.groups)
          ? (projectsRes.groups as Array<Record<string, any>>).find(g => g.deviceId === 'host-b')?.projects ?? []
          : []
    ) as Array<Record<string, any>>;
    assert.ok(
      projectList.some(p => p.working_dir === hostBProjectDir || p.workingDir === hostBProjectDir),
      `expected ${hostBProjectDir} in ${JSON.stringify(projectsRes)}`,
    );

    const modelsRes = await hostA.runMcpInRealTurn('cindy_helper', 'list_available_models', { device: 'host-b' }, 'origin-session-a');
    assert.equal(modelsRes.ok, true, `list_available_models on host-b failed: ${JSON.stringify(modelsRes)}`);
    assert.ok((modelsRes.codex as any[]).some(m => m.id === 'codex-model-b'), JSON.stringify(modelsRes));
    assert.ok(
      (modelsRes.plugin_engines as any[]).some(e => e.provider_id === hostBAcpProvider && e.available === true),
      JSON.stringify(modelsRes),
    );
  });

  const dispatchSpecs = [
    { agent: 'codex', provider: '', model: 'codex-model-b', expectedProvider: 'provider-b' },
    { agent: 'acp', provider: hostBAcpProvider, model: 'gemini-acp-b', expectedProvider: hostBAcpProvider },
  ];

  let lastCreatedRemoteTarget = '';

  await t.test('phase 2: remote create with explicit Model B and multi-turn continuation', async () => {
    for (let round = 0; round < dispatchSpecs.length; round++) {
      const spec = dispatchSpecs[round]!;
      const nonce1 = `create-${round}-${Math.floor(rng() * 1e9).toString(16)}`;
      const reqOffset = modelServer.requests.length;
      const toolOffset = hostA.toolOutcomes.length;

      const providerDirective = spec.provider ? ` targetProvider=${spec.provider}` : '';
      await hostA.enqueueUserTurn(
        'origin-session-a',
        `[DIRECTIVE:DELEGATE_REMOTE device=host-b targetAgent=${spec.agent}${providerDirective} targetModel=${spec.model} workingDir=${hostBProjectDir} nonce=${nonce1}] dispatch`,
        `turn-create-${nonce1}`,
      );

      const expectedReply1 = computeDynamicReplyDigest({
        nonce: nonce1,
        hostId: 'host-b',
        agentKind: spec.agent,
        providerId: spec.expectedProvider,
        model: spec.model,
      });

      await waitUntil(
        () => hostA.readDbState().messages.some(
          (m: any) => m.session_id === 'origin-session-a' && String(m.content).includes(expectedReply1),
        ),
        15_000,
        `round ${round}: dynamic reply from Host B arrived in Host A origin-session-a`,
      );

      const createOutcome = hostA.toolOutcomes.slice(toolOffset).find(
        o => o.sessionId === 'origin-session-a' && o.tool === 'send_to_session' && o.args.device === 'host-b',
      );
      assert.ok(createOutcome && createOutcome.result.ok === true, JSON.stringify(createOutcome));
      const qualifiedTarget = String(createOutcome.result.target_session_id);
      assert.ok(qualifiedTarget.startsWith('host-b::'));
      const rawChildId = qualifiedTarget.slice('host-b::'.length);
      lastCreatedRemoteTarget = qualifiedTarget;

      const childReqsOnB = modelServer.requests.slice(reqOffset).filter(r => r.hostId === 'host-b' && r.sessionId === rawChildId);
      assert.equal(childReqsOnB.length, 1);
      assert.equal(childReqsOnB[0]!.agentKind, spec.agent);
      assert.equal(childReqsOnB[0]!.model, spec.model);
      assert.equal(childReqsOnB[0]!.providerId, spec.expectedProvider);

      const leakedToHostA = modelServer.requests.slice(reqOffset).filter(r => r.hostId === 'host-a' && r.sessionId === rawChildId);
      assert.equal(leakedToHostA.length, 0, 'remote create must never execute locally on Host A');

      const decoyMsgs = hostA.readDbState().messages.filter((m: any) => m.session_id === 'decoy-session-a');
      assert.equal(decoyMsgs.length, 0, 'reply must never leak into decoy session');

      const nonce2 = `cont-${round}-${Math.floor(rng() * 1e9).toString(16)}`;
      await hostA.enqueueUserTurn(
        'origin-session-a',
        `[DIRECTIVE:CONTINUE_REMOTE target=${qualifiedTarget} nonce=${nonce2}] continue`,
        `turn-cont-${nonce2}`,
      );

      const expectedReply2 = computeDynamicReplyDigest({
        nonce: nonce2,
        hostId: 'host-b',
        agentKind: spec.agent,
        providerId: spec.expectedProvider,
        model: spec.model,
      });

      await waitUntil(
        () => hostA.readDbState().messages.some(
          (m: any) => m.session_id === 'origin-session-a' && String(m.content).includes(expectedReply2),
        ),
        15_000,
        `round ${round}: multi-turn continuation reply arrived in origin-session-a`,
      );

      const historyRes = await hostA.runMcpInRealTurn(
        'cindy_helper',
        'get_chat_history',
        { session_ids: [qualifiedTarget] },
        'origin-session-a',
      );
      assert.equal(historyRes.ok, true, JSON.stringify(historyRes));
      const historyText = JSON.stringify(historyRes.messages);
      assert.ok(historyText.includes(nonce1) && historyText.includes(nonce2), 'both turns must be persisted on Host B');
    }
  });

  await t.test('phase 3: companion two-round follow-up Q&A on same remote conversation', async () => {
    const companionQNonce = `comp-q-${Math.floor(rng() * 1e9).toString(16)}`;
    const expectedQuestion = computeDynamicQuestionDigest({
      nonce: companionQNonce,
      hostId: 'host-b',
      model: 'codex-model-b',
    });
    await hostA.enqueueUserTurn(
      'origin-session-a',
      `[DIRECTIVE:CONTINUE_REMOTE target=host-b::companion-session-b mode=question nonce=${companionQNonce}] ask companion question`,
      `turn-comp-q-${companionQNonce}`,
    );
    await waitUntil(
      () => hostA.readDbState().messages.some(
        (m: any) => m.session_id === 'origin-session-a' && String(m.content).includes(expectedQuestion),
      ),
      15_000,
      'companion on Host B sent follow-up question back to origin-session-a',
    );

    const companionANonce = `comp-a-${Math.floor(rng() * 1e9).toString(16)}`;
    const expectedCompReply = computeDynamicReplyDigest({
      nonce: companionANonce,
      hostId: 'host-b',
      agentKind: 'codex',
      providerId: 'provider-b',
      model: 'codex-model-b',
    });
    await hostA.enqueueUserTurn(
      'origin-session-a',
      `[DIRECTIVE:CONTINUE_REMOTE target=host-b::companion-session-b nonce=${companionANonce}] answer companion follow-up`,
      `turn-comp-a-${companionANonce}`,
    );
    await waitUntil(
      () => hostA.readDbState().messages.some(
        (m: any) => m.session_id === 'origin-session-a' && String(m.content).includes(expectedCompReply),
      ),
      15_000,
      'companion on Host B replied with final answer to origin-session-a',
    );
  });

  await t.test('phase 4: reverse dispatch from Host B to Host A', async () => {
    const reverseNonce = `rev-${Math.floor(rng() * 1e9).toString(16)}`;
    await hostBPeer.call('enqueueUserTurn', {
      sessionId: 'existing-task-b',
      text: `[DIRECTIVE:REVERSE_DISPATCH device=host-a targetAgent=codex targetModel=codex-model-b workingDir=${hostA.projectDir} nonce=${reverseNonce}] reverse`,
      clientId: `rev-turn-${reverseNonce}`,
    });

    const expectedReverseReply = computeDynamicReplyDigest({
      nonce: reverseNonce,
      hostId: 'host-a',
      agentKind: 'codex',
      providerId: 'provider-b',
      model: 'codex-model-b',
    });

    await waitUntil(async () => {
      const stB = await hostBPeer.call<any>('readDbState');
      return stB.messages.some(
        (m: any) => m.session_id === 'existing-task-b' && String(m.content).includes(expectedReverseReply),
      );
    }, 15_000, 'reverse-dispatched task executed on Host A and replied back to Host B');

    const reverseChildReqsOnA = modelServer.requests.filter(
      r => r.hostId === 'host-a' && r.agentKind === 'codex' && r.model === 'codex-model-b' && r.text.includes(reverseNonce),
    );
    assert.equal(reverseChildReqsOnA.length, 1, 'Host A must receive and execute reverse-dispatched task once');
  });

  await t.test('phase 5: strict real auth boundaries for blocked callers and channel allowlist', async () => {
    for (const mode of ['shared', 'guest', 'non-owner-group'] as const) {
      hostA.setBlockedStates({
        ...(mode === 'shared' ? { sharedSessionId: 'origin-session-a' } : {}),
        ...(mode === 'guest' ? { guestSessionId: 'origin-session-a' } : {}),
        ...(mode === 'non-owner-group' ? { nonOwnerGroupId: 'origin-session-a' } : {}),
      });
      try {
        for (const [tool, args] of [
          ['host_devices', {}],
          ['list_teammates', { device: 'host-b' }],
          ['list_sessions', { device: 'host-b' }],
          ['list_projects', { device: 'host-b' }],
          ['list_available_models', { device: 'host-b' }],
          ['list_available_models', { execution_device_id: 'host-b' }],
          ['get_chat_history', { session_ids: [lastCreatedRemoteTarget || 'host-b::existing-task-b'] }],
          ['send_to_session', { target_session_id: lastCreatedRemoteTarget || 'host-b::existing-task-b', message: 'unauthorized' }],
        ] as const) {
          const denied = await hostA.runMcpInRealTurn(
            'cindy_helper',
            tool,
            args as Record<string, unknown>,
            'origin-session-a',
          );
          assert.equal(denied.ok, false, `${mode} must be blocked on ${tool}`);
          assert.equal(denied.errorCode, 'PERMISSION_DENIED', `${mode} on ${tool}: ${JSON.stringify(denied)}`);
        }
      } finally {
        hostA.clearBlockedStates('origin-session-a');
      }
    }

    for (const badChan of ['maker:schedule:delete', 'fs:write', 'ssh:exec']) {
      const blockedChan = await hostA.hostLink!.invokeSameAccountTool('host-b', badChan, []);
      assert.equal(blockedChan.ok, false);
      if (!blockedChan.ok) assert.equal(blockedChan.error.code, 'CHANNEL_NOT_ALLOWED');
    }
  });

  await t.test('phase 6: offline target, remote-control disable/revocation, and drop-result DELIVERY_UNKNOWN', async () => {
    const offlineSend = await hostA.runMcpInRealTurn(
      'cindy_helper',
      'send_to_session',
      {
        device: 'host-offline',
        message: 'must not fall back locally',
      },
      'origin-session-a',
    );
    assert.equal(offlineSend.ok, false);

    await hostA.hostLink!.setEnabled(false);
    const disabledSend = await hostA.runMcpInRealTurn(
      'cindy_helper',
      'send_to_session',
      {
        target_session_id: lastCreatedRemoteTarget || 'host-b::existing-task-b',
        message: 'blocked when remote control disabled',
      },
      'origin-session-a',
    );
    assert.equal(disabledSend.ok, false);
    assert.equal(disabledSend.errorCode, 'REMOTE_DISABLED', JSON.stringify(disabledSend));
    await hostA.hostLink!.setEnabled(true);
    await waitUntil(() => hostA.hostLink!.state().status === 'online', 10_000, 'hostA re-enabled online');

    await hostBPeer.call('setRemoteControlEnabled', { enabled: false });
    const peerDisabledSend = await hostA.runMcpInRealTurn(
      'cindy_helper',
      'send_to_session',
      {
        target_session_id: lastCreatedRemoteTarget || 'host-b::existing-task-b',
        message: 'blocked when peer revokes remote control',
      },
      'origin-session-a',
    );
    assert.equal(peerDisabledSend.ok, false, JSON.stringify(peerDisabledSend));
    await hostBPeer.call('setRemoteControlEnabled', { enabled: true });
    await waitUntil(async () => {
      const check = await hostA.runMcpInRealTurn('cindy_helper', 'list_sessions', { device: 'host-b' }, 'origin-session-a');
      return check.ok === true;
    }, 15_000, 'hostB re-enabled and reachable again');

    const reqBeforeDrop = modelServer.requests.filter(r => r.hostId === 'host-b').length;
    dropNextHandoffCreateResult = true;
    const dropRes = await hostA.runMcpInRealTurn(
      'cindy_helper',
      'send_to_session',
      {
        device: 'host-b',
        agent_kind: 'codex',
        model: 'codex-model-b',
        working_dir: hostBProjectDir,
        message: 'verify unknown delivery on transport drop',
      },
      'origin-session-a',
    );
    assert.equal(dropRes.ok, false, JSON.stringify(dropRes));
    assert.equal(dropRes.errorCode, 'DELIVERY_UNKNOWN', JSON.stringify(dropRes));
    const recoveryTarget = String((dropRes.data as any)?.target_session_id ?? '');
    assert.ok(recoveryTarget.startsWith('host-b::'), `expected host-b:: recovery target in ${JSON.stringify(dropRes)}`);
    await waitUntil(
      () => modelServer.requests.filter(r => r.hostId === 'host-b').length === reqBeforeDrop + 1,
      10_000,
      'dropped create executed once without retry',
    );
    assert.equal(modelServer.requests.filter(r => r.hostId === 'host-b').length, reqBeforeDrop + 1);
  });
});
