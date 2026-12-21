import assert from 'node:assert/strict';
import test from 'node:test';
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
