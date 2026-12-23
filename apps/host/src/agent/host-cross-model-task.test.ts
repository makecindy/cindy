import assert from 'node:assert/strict';
import test from 'node:test';
import {
  computeDynamicReplyDigest,
  createRealLoopbackHostNode,
  startLocalTestModelServer,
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

test('property(seed=20261224): Model A delegates to explicit Model B (built-in or ACP) through real Host queue/Maker/HTTP test server and receives dynamic reply while Model A stays unchanged', async t => {
  const rng = mulberry32(20261224);
  const modelServer = await startLocalTestModelServer();
  t.after(() => modelServer.close());

  const host = await createRealLoopbackHostNode({
    deviceId: 'host-local',
    ownerId: 'owner-cross-model',
    modelServerUrl: modelServer.url,
    initialCompanion: {
      botId: 'bot-a',
      sessionId: 'session-companion-a',
      name: 'Companion A',
      agentKind: 'cc',
      model: 'claude-model-a',
      providerId: 'provider-a',
    },
  });
  t.after(() => host.close());

  const acpProviderId = host.acpProviderId!;
  assert.ok(acpProviderId.startsWith('acp-plugin:'));

  const targets = [
    { kind: 'builtin' as const, agent: 'codex', provider: 'provider-b', model: 'codex-model-b' },
    { kind: 'builtin' as const, agent: 'pi', provider: 'provider-b', model: 'pi-model-b' },
    { kind: 'acp' as const, agent: 'acp', provider: acpProviderId, model: 'gemini-acp-b' },
    { kind: 'builtin' as const, agent: 'codex', provider: 'provider-b', model: 'codex-model-b' },
  ];

  for (let round = 0; round < targets.length; round++) {
    const spec = targets[round]!;
    const nonce = `r${round}-${Math.floor(rng() * 1e9).toString(16)}`;
    const reqOffset = modelServer.requests.length;
    const toolOffset = host.toolOutcomes.length;

    const prompt = [
      `[DIRECTIVE:DELEGATE_LOCAL targetAgent=${spec.agent} targetProvider=${spec.provider} targetModel=${spec.model} nonce=${nonce}]`,
      `Please delegate computation for nonce=${nonce}.`,
    ].join(' ');

    await host.enqueueUserTurn('session-companion-a', prompt, `user-turn-${nonce}`);

    const expectedDigest = computeDynamicReplyDigest({
      nonce,
      hostId: 'host-local',
      agentKind: spec.agent,
      providerId: spec.provider,
      model: spec.model,
    });

    await waitUntil(
      () => {
        const dbState = host.readDbState();
        return dbState.messages.some(
          (row: any) => row.session_id === 'session-companion-a' && String(row.content).includes(expectedDigest),
        );
      },
      15_000,
      `round ${round} dynamic reply returned to Companion A`,
    );

    await waitUntil(
      () => modelServer.requests.slice(reqOffset).some(
        r => r.sessionId === 'session-companion-a' && r.text.includes(expectedDigest),
      ),
      10_000,
      `round ${round} Companion A consumed returned reply`,
    );

    const roundReqs = modelServer.requests.slice(reqOffset);
    const roundTools = host.toolOutcomes.slice(toolOffset);

    const createCall = roundTools.find(
      c => c.sessionId === 'session-companion-a' && c.tool === 'send_to_session' && !c.args.target_session_id,
    );
    assert.ok(createCall, `round ${round}: Model A must invoke send_to_session create`);
    assert.equal(createCall.result.ok, true, `round ${round}: create failed: ${JSON.stringify(createCall.result)}`);
    const childSessionId = String(createCall.result.target_session_id);
    assert.ok(childSessionId && childSessionId !== 'session-companion-a');

    const childReqs = roundReqs.filter(r => r.sessionId === childSessionId);
    assert.equal(childReqs.length, 1, `round ${round}: child task must execute exactly once on Model B`);
    assert.equal(childReqs[0]!.agentKind, spec.agent);
    assert.equal(childReqs[0]!.providerId, spec.provider);
    assert.equal(childReqs[0]!.model, spec.model);
    assert.ok(childReqs[0]!.text.includes(nonce));

    const leakedToModelA = childReqs.filter(r => r.model === 'claude-model-a' || r.providerId === 'provider-a');
    assert.equal(leakedToModelA.length, 0, `round ${round}: Model A must never execute delegated child task`);

    const replyCall = roundTools.find(
      c => c.sessionId === childSessionId && c.tool === 'send_to_session' && c.args.target_session_id === 'session-companion-a',
    );
    assert.ok(replyCall, `round ${round}: Model B must send dynamic result back through real send_to_session`);
    assert.equal(replyCall.result.ok, true, `round ${round}: Model B reply blocked by auth: ${JSON.stringify(replyCall.result)}`);
    assert.equal(replyCall.args.message, expectedDigest);

    const dbState = host.readDbState();
    const companionRow = dbState.sessions.find((s: any) => s.id === 'session-companion-a') as Record<string, any>;
    assert.equal(companionRow.agent_kind, 'cc');
    assert.equal(companionRow.model, 'claude-model-a');
    assert.equal(companionRow.provider_id, 'provider-a');

    const liveA = host.maker.getSession('session-companion-a');
    assert.equal(liveA?.agentKind, 'claude-code');
    assert.equal(liveA?.model, 'claude-model-a');
  }
});

test('property(seed=20261224): unavailable, disconnected, or unauthorized Model B explicitly fails with zero model execution and never falls back to Model A', async t => {
  const modelServer = await startLocalTestModelServer();
  t.after(() => modelServer.close());

  const host = await createRealLoopbackHostNode({
    deviceId: 'host-local-neg',
    ownerId: 'owner-cross-model-neg',
    modelServerUrl: modelServer.url,
    initialCompanion: {
      botId: 'bot-a-neg',
      sessionId: 'session-companion-a-neg',
      name: 'Companion A',
      agentKind: 'cc',
      model: 'claude-model-a',
      providerId: 'provider-a',
    },
  });
  t.after(() => host.close());

  const failureCases = [
    { agent: 'codex', provider: 'provider-disconnected', model: 'offline-model-x', expected: 'PROVIDER_ROUTE_UNAVAILABLE' },
    { agent: 'acp', provider: 'acp-plugin:missing-plugin:ghost', model: 'missing-model', expected: 'PROVIDER_ROUTE_UNAVAILABLE' },
  ];

  for (let idx = 0; idx < failureCases.length; idx++) {
    const c = failureCases[idx]!;
    const nonce = `fail-${idx}`;
    const reqOffset = modelServer.requests.length;
    const toolOffset = host.toolOutcomes.length;
    const sessionCountBefore = host.readDbState().sessions.length;

    await host.enqueueUserTurn(
      'session-companion-a-neg',
      `[DIRECTIVE:DELEGATE_LOCAL targetAgent=${c.agent} targetProvider=${c.provider} targetModel=${c.model} nonce=${nonce}] try fail`,
      `user-fail-${nonce}`,
    );

    await waitUntil(
      () => host.toolOutcomes.slice(toolOffset).some(o => o.tool === 'send_to_session'),
      10_000,
      `failure case ${idx} tool outcome`,
    );

    const outcome = host.toolOutcomes.slice(toolOffset).find(o => o.tool === 'send_to_session')!;
    assert.equal(outcome.result.ok, false);
    assert.equal(outcome.result.errorCode, c.expected, JSON.stringify(outcome.result));
    assert.equal(host.readDbState().sessions.length, sessionCountBefore);

    const extraChildReqs = modelServer.requests.slice(reqOffset).filter(r => r.sessionId !== 'session-companion-a-neg');
    assert.equal(extraChildReqs.length, 0, 'failed delegation must never fall back to Model A or run any child model');
  }

  host.setBlockedStates({ sharedSessionId: 'session-companion-a-neg' });
  const toolOffsetAuth = host.toolOutcomes.length;
  const reqOffsetAuth = modelServer.requests.length;
  await host.enqueueUserTurn(
    'session-companion-a-neg',
    '[DIRECTIVE:DELEGATE_LOCAL targetAgent=codex targetProvider=provider-b targetModel=codex-model-b nonce=unauth] blocked',
    'user-unauth',
  );
  await waitUntil(
    () => host.toolOutcomes.slice(toolOffsetAuth).some(o => o.tool === 'send_to_session'),
    10_000,
    'unauthorized caller outcome',
  );
  const unauthOutcome = host.toolOutcomes.slice(toolOffsetAuth).find(o => o.tool === 'send_to_session')!;
  assert.equal(unauthOutcome.result.ok, false);
  assert.ok(
    unauthOutcome.result.errorCode === 'PERMISSION_DENIED' || unauthOutcome.result.errorCode === 'TASK_ACTION_AUTHORIZATION_REQUIRED',
    JSON.stringify(unauthOutcome.result),
  );
  const childAuthReqs = modelServer.requests.slice(reqOffsetAuth).filter(r => r.sessionId !== 'session-companion-a-neg');
  assert.equal(childAuthReqs.length, 0);
  host.clearBlockedStates('session-companion-a-neg');
});
