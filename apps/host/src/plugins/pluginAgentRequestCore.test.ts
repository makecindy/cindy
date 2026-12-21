import assert from 'node:assert/strict';
import test from 'node:test';
import { buildRegistry, type Catalog, type Provider } from '@cindy/model-providers';
import { createHostPluginAgentRequests, type HostPluginAgentCall } from './pluginAgentRequestCore.js';

const ghost = { enabled: true, manifest: { id: 'p', name: 'Cards', version: '1.0.0', agent: { background: true, errand: true } } };

function harness() {
  const consumed: string[] = [];
  const origins: unknown[] = [];
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  let reading!: () => void;
  const lookup = new Promise<void>(resolve => { reading = resolve; });
  const execution = {
    capture: () => () => {},
    tasks: {
      idle: () => true, drain: async () => {}, bind: () => () => {}, onSilentStopSettled: () => () => {},
      queue: () => { throw new Error('no queue in this test'); },
    },
    sessionCreated() {},
  };
  const requests = createHostPluginAgentRequests({
    getGhost: () => ghost as never,
    userActions: {
      peek: token => ({ ok: true, sessionId: 'card-' + token }),
      consume(token) { consumed.push(token); return true; },
    },
    execution: () => execution as never,
    getSession: () => undefined,
    modelRouteSources: (() => ({ localViews: async () => [], localAgents: () => [] })) as never,
    callSession: () => undefined,
    store: {
      async readSessionRow() { reading(); await blocked; return null; },
      readConfig() { throw new Error('errand stops here'); },
    },
    log: {
      info(message, meta) { if (message === 'ghost errand run start') origins.push(meta?.origin); },
      warn() {},
    },
  });
  const call = (live = true) => {
    const state = { live };
    const value: HostPluginAgentCall = { signal: new AbortController().signal, isLive: () => state.live, canWrite: () => true };
    return { state, value };
  };
  return { requests, consumed, origins, release, lookup, call };
}

async function errandWhileAgentRuns(retire: 'agent' | 'errand') {
  const h = harness();
  const agentCall = h.call();
  const agent = h.requests.handleAgentRequest('p', {
    type: 'agent-request', mode: 'continue', promptTemplate: '{{user_message}}', userMessage: 'go', userActionToken: 'agent',
  }, agentCall.value);
  await h.lookup;
  if (retire === 'agent') agentCall.state.live = false;
  const errand = await h.requests.handleErrandRequest('p', {
    type: 'agent-errand-request', kind: 'run', task: 'Summarize', userActionToken: 'errand',
  }, h.call(retire !== 'errand').value);
  h.release();
  await agent;
  h.requests.close();
  return { h, errand };
}

test('an errand card token is spent only through the errand call that carries it', async () => {
  const dead = await errandWhileAgentRuns('errand');
  assert.equal(dead.errand.ok, true);
  assert.deepEqual(dead.h.consumed, ['agent']);
  assert.deepEqual(dead.h.origins, ['background']);

  const live = await errandWhileAgentRuns('agent');
  assert.equal(live.errand.ok, true);
  assert.deepEqual(live.h.consumed, ['agent', 'errand']);
  assert.deepEqual(live.h.origins, ['user-action']);
});

function startedInput(after: 'started-then-held' | 'started-then-refused' | 'held-before-start') {
  const execution = {
    capture: () => () => {},
    tasks: {
      idle: () => true, drain: async () => {}, bind: () => () => {}, onSilentStopSettled: () => () => {},
      queue: () => ({
        async enqueueAgentInput(_target: string, input: { onAccepted?(): void }) {
          if (after !== 'held-before-start') input.onAccepted?.();
          if (after === 'started-then-refused') return { ok: false, errorCode: 'HOST_NOT_READY', message: 'held' };
          throw Object.assign(new Error('held'), { code: 'PERMISSION_DENIED' });
        },
      }),
    },
    sessionCreated() {},
  };
  const requests = createHostPluginAgentRequests({
    getGhost: () => ghost as never,
    userActions: { peek: () => ({ ok: true, sessionId: 'card' }), consume: () => true },
    execution: () => execution as never,
    getSession: () => undefined,
    modelRouteSources: (() => ({ localViews: async () => [], localAgents: () => [] })) as never,
    callSession: () => undefined,
    taskSessions: { ready: () => true, create: async () => ({ ok: true, sessionId: 'fresh' }) },
    store: {
      readSessionRow: async () => ({
        status: 'active', agentKind: 'cc', model: 'm', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null,
        permissionMode: 'plan', workingDir: null, workspaceKind: 'dialogue', projectDir: null, remoteHostId: null,
      }),
      readConfig() { throw new Error('unused'); },
    },
    log: { info() {}, warn() {} },
  });
  const call: HostPluginAgentCall = { signal: new AbortController().signal, isLive: () => true, canWrite: () => true };
  return (mode: 'new' | 'continue') => requests.handleAgentRequest('p', {
    type: 'agent-request', mode, promptTemplate: '{{user_message}}', userMessage: 'go', userActionToken: mode,
  }, call).finally(() => requests.close());
}

test('a plugin turn whose input already started reports its task even if the Host is held right after', async () => {
  for (const after of ['started-then-held', 'started-then-refused'] as const) {
    assert.deepEqual(await startedInput(after)('new'), { ok: true, sessionId: 'fresh', mode: 'new', disposition: 'created' }, after);
    assert.deepEqual(await startedInput(after)('continue'), { ok: true, sessionId: 'card', mode: 'continue', disposition: 'resumed' }, after);
  }
  for (const mode of ['new', 'continue'] as const) {
    const refused = await startedInput('held-before-start')(mode) as { ok: boolean; errorCode?: string };
    assert.deepEqual([refused.ok, refused.errorCode], [false, 'HOST_NOT_READY'], mode);
  }
});

test('guest-origin async errands and background agent turns keep shared-guest work active until settled and idle', async () => {
  const activeSessions = new Set<string>();
  let sharedGuest = false;
  let releaseEnqueue!: () => void;
  const enqueueGate = new Promise<void>(resolve => { releaseEnqueue = resolve; });
  let enqueueReached!: () => void;
  const reachedEnqueue = new Promise<void>(resolve => { enqueueReached = resolve; });
  let enqueueMode: 'queued' | 'accept' = 'queued';
  const execution = {
    capture: () => () => {},
    tasks: {
      idle: (sessionId: string) => !activeSessions.has(sessionId),
      drain: async () => {},
      bind: () => () => {},
      onSilentStopSettled: () => () => {},
      queue: () => ({
        async enqueueAgentInput(target: string, input: { onAccepted?(): void }) {
          if (enqueueMode === 'queued') {
            enqueueReached();
            await enqueueGate;
            activeSessions.add(target);
            return { ok: true, wakeKind: 'queued' };
          }
          input.onAccepted?.();
          activeSessions.add(target);
          return { ok: true, wakeKind: 'resumed' };
        },
      }),
    },
    sessionCreated() {},
  };
  const provider: Provider = {
    id: 'xd',
    name: 'Cindy AI',
    source: 'builtin',
    agents: ['claude-code'],
    auth: { method: 'apiKey' },
    routing: { 'claude-code': { wireProtocol: 'anthropic-messages', authStrategy: 'api_key' } as never },
    models: {
      'claude-code': [{
        id: 'm',
        name: 'm',
        contextWindow: 200_000,
        efforts: ['low', 'medium', 'high'],
        defaultEffort: 'medium',
      }],
    },
  };
  const localViews = buildRegistry({ providers: [provider] } as Catalog, { xd: true }, {}, { disabledModels: {}, disabledProviders: {} });
  const requests = createHostPluginAgentRequests({
    getGhost: () => ghost as never,
    isSharedGuestCall: () => sharedGuest,
    getOwnerScopeKey: () => 'owner-a',
    isOwnerBoundaryPending: () => false,
    userActions: {
      peek: () => ({ ok: true, sessionId: 'card-session' }),
      consume: () => true,
    },
    execution: () => execution as never,
    getSession: () => undefined,
    modelRouteSources: () => ({
      localViews: async () => localViews,
      localAgents: () => ['claude-code'],
    }),
    callSession: () => undefined,
    store: {
      readConfig: () => ({ agentKind: 'cc', model: 'm', providerId: 'xd' }),
      readSessionId: () => 'errand-session',
      writeSessionId() {},
      readSessionRow: async () => ({
        status: 'active', agentKind: 'cc', model: 'm', providerId: 'xd', effort: null, fastMode: false, agentDeviceId: null,
        permissionMode: 'plan', workingDir: null, workspaceKind: 'dialogue', projectDir: null, remoteHostId: null,
      }),
      createSession: async () => 'errand-session',
      readLatestAssistantText: async () => null,
      readSourceExecution: async () => ({}),
      readDefaultExecution: async () => undefined,
      isUserPickedDir: () => false,
    },
    log: { info() {}, warn() {} },
  });
  const call: HostPluginAgentCall = { signal: new AbortController().signal, isLive: () => true, canWrite: () => true };
  try {
    sharedGuest = true;
    const accepted = await requests.handleErrandRequest('p', {
      type: 'agent-errand-request', kind: 'run', task: 'Background errand',
    }, call) as { ok: boolean; jobId?: string; status?: string };
    assert.deepEqual([accepted.ok, accepted.status], [true, 'running']);
    sharedGuest = false;
    await reachedEnqueue;
    assert.equal(requests.hasPendingSharedGuestWorkFor('p'), true);
    releaseEnqueue();
    let queried = await requests.handleErrandRequest('p', {
      type: 'agent-errand-request', kind: 'query', jobId: accepted.jobId,
    }, call) as { ok: boolean; status?: string; errorCode?: string };
    while (queried.ok && queried.status === 'running') {
      await new Promise<void>(resolve => setImmediate(resolve));
      queried = await requests.handleErrandRequest('p', {
        type: 'agent-errand-request', kind: 'query', jobId: accepted.jobId,
      }, call) as { ok: boolean; status?: string; errorCode?: string };
    }
    assert.deepEqual([queried.ok, queried.errorCode], [false, 'BUSY']);
    assert.equal(requests.hasPendingSharedGuestWorkFor('p'), true);
    activeSessions.delete('errand-session');
    assert.equal(requests.hasPendingSharedGuestWorkFor('p'), false);

    enqueueMode = 'accept';
    requests.userActionIssued('p', 'card-session');
    sharedGuest = true;
    const bg = await requests.handleAgentRequest('p', {
      type: 'agent-request',
      mode: 'continue',
      trigger: 'background',
      sessionId: 'card-session',
      promptTemplate: '{{user_message}}',
      userMessage: 'from guest',
    }, call);
    sharedGuest = false;
    assert.equal(bg.ok, true);
    assert.equal(requests.hasPendingSharedGuestWorkFor('p'), true);
    activeSessions.delete('card-session');
    assert.equal(requests.hasPendingSharedGuestWorkFor('p'), false);
  } finally {
    requests.close();
  }
});
