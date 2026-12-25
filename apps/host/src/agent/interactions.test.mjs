import { test } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { isSystemPermissionDenialReason } from '@cindy/maker-core';
import { createFakeMaker } from '../test-support/input-queue-maker.mjs';
import { createInteractionBroker } from './interactions.mjs';
import { createTurnExecutor } from './turn-executor.mjs';
import { redactToolInputForUntrustedBoundary } from '../../../desktop/src/main/toolInputRedaction.ts';
import { beginUnattendedTurn } from '../../../desktop/src/main/mcp-integrations/unattendedTurn.ts';
import { defaultDecisionForPending } from '../../../desktop/src/main/maker-ipc/sessionEventPreparationSteps.ts';
import { beginInteractionRoute, HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON } from '../../../desktop/src/main/maker-ipc/interactionRouter.ts';
import { noteSessionHidden, resetSessionFlagRegistryForTesting } from '../../../desktop/src/main/localDb/sessionFlagRegistry.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';

function createSession(id = 'task') {
  const session = {
    id,
    listener: null,
    setInteractionListener(listener) {
      session.listener = listener;
    },
  };
  return session;
}

test('historical App permission uses the shared router and only accepts one client answer', async () => {
  const broker = createInteractionBroker({ hub: { publish() {} } });
  const controller = new AbortController();
  const result = broker.requestHost('history', { kind: 'permission', requestId: 'page-1',
    metadata: { mcpApp: { serverId: 'plugin', scope: 'once' } } }, controller.signal, { isCurrent: () => true });
  assert.equal(broker.pending('history').length, 1);
  assert.equal(broker.respond('other-task', 'page-1', { behavior: 'allow' }), false);
  assert.equal(broker.respond('history', 'page-1', { behavior: 'allow' }), true);
  assert.equal(broker.respond('history', 'page-1', { behavior: 'deny' }), false);
  assert.equal((await result).behavior, 'allow');
  broker.dispose();
});

test('disconnecting the owner cancels pending historical page confirmation', async () => {
  let current = true;
  const broker = createInteractionBroker({ hub: { publish() {} } });
  const result = broker.requestHost('history', { kind: 'permission', requestId: 'page-2' },
    new AbortController().signal, { isCurrent: () => current });
  current = false;
  assert.equal(broker.respond('history', 'page-2', { behavior: 'allow' }), false);
  assert.equal((await result).behavior, 'deny'); broker.dispose();
});

test('publishes the request and resolves the decision the client returns', async () => {
  const events = [];
  const pendingSessions = [];
  const broker = createInteractionBroker({
    hub: { publish: (event) => events.push(event) },
    onPendingInteraction: (sessionId) => pendingSessions.push(sessionId),
  });
  const session = createSession();
  broker.attach(session, 'task-1');

  const decisionPromise = session.listener({ requestId: 'req-1', kind: 'permission' });
  await Promise.resolve();
  assert.deepEqual(pendingSessions, ['task-1']);
  assert.deepEqual(events[0], {
    type: 'interaction_request',
    sessionId: 'task-1',
    request: { requestId: 'req-1', kind: 'permission', input: undefined },
  });
  assert.deepEqual(broker.pending('task-1').map((entry) => entry.requestId), ['req-1']);
  assert.equal(broker.respond('another-task', 'req-1', { kind: 'permission', behavior: 'allow' }), false);
  assert.equal(broker.pending('task-1').length, 1);

  assert.equal(
    broker.respond('task-1', 'req-1', { kind: 'permission', behavior: 'allow' }),
    true,
  );
  assert.deepEqual(await decisionPromise, { kind: 'permission', behavior: 'allow' });
  assert.deepEqual(events.at(-1), {
    type: 'interaction_dismissed',
    sessionId: 'task-1',
    requestId: 'req-1',
    reason: 'resolved',
    decision: { kind: 'permission', behavior: 'allow' },
  });
  assert.deepEqual(broker.pending('task-1'), []);
});

test('IM and App share one permission across pause, cancellation and takeover', async t => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  const session = createSession();
  t.after(() => broker.dispose());
  let paused = true;
  broker.attach(session, session.id, { isPaused: () => paused });
  let shared;
  const route = beginInteractionRoute(session, {
    route: { sessionId: session.id, turnId: 'im-turn', origin: 'im', interactionSurface: 'channel-card' },
    handle: async (_request, permission) => {
      shared = permission;
      return permission.result;
    },
  });
  const allow = { kind: 'permission', behavior: 'allow' };
  const deny = { kind: 'permission', behavior: 'deny' };
  const abort = new AbortController();
  const cancelled = session.listener({ requestId: 'im-tool', kind: 'permission' }, abort.signal);
  assert.equal(shared.decide(allow), true);
  assert.equal(broker.respond(session.id, 'im-tool', deny), false);
  assert.equal(shared.decision, undefined);
  assert.equal(events.filter(event => event.type === 'interaction_dismissed').length, 0);
  abort.abort();
  assert.equal((await cancelled).reason, 'session_aborted');
  assert.equal((await shared.result).reason, 'session_aborted');
  assert.equal(shared.decide(allow), false);
  route.release();

  const original = session.listener({ requestId: 'taken-tool', kind: 'permission' });
  const [taken] = broker.takeForChannel(session.id);
  assert.equal(taken.requestId, 'taken-tool');
  assert.deepEqual(broker.takeForChannel(session.id), []);
  assert.equal(broker.respond(session.id, 'taken-tool', allow), true);
  assert.equal(taken.sharedPermission.decide(deny), false);
  assert.equal(taken.sharedPermission.decision, undefined);
  paused = false;
  broker.resume(session.id);
  assert.deepEqual(await original, allow);
  assert.deepEqual(await taken.sharedPermission.result, allow);
  assert.deepEqual(events.filter(event => event.requestId === 'taken-tool').map(event => event.decision), [allow]);
});

test('denies when the turn aborts and reports the dismissal', async () => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: (event) => events.push(event) } });
  const session = createSession();
  broker.attach(session, 'task-2');

  const controller = new AbortController();
  const decisionPromise = session.listener({ requestId: 'req-2', kind: 'permission' }, controller.signal);
  await Promise.resolve();
  controller.abort();

  const decision = await decisionPromise;
  assert.equal(decision.behavior, 'deny');
  assert.equal(decision.reason, 'session_aborted');
  assert.deepEqual(broker.pending('task-2'), []);
  assert.equal(events.filter(event => event.type === 'interaction_dismissed').length, 1);
  assert.equal(events.at(-1).reason, 'aborted');
});

test('an answered request removes its abort listener and cannot dismiss a later request', async () => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  const session = createSession();
  broker.attach(session, 'task');
  const controller = new AbortController();
  const first = session.listener({ requestId: 'reused', kind: 'permission' }, controller.signal);
  broker.respond('task', 'reused', { kind: 'permission', behavior: 'allow' });
  await first;
  const second = session.listener({ requestId: 'reused', kind: 'permission' });
  controller.abort();
  assert.equal(broker.pending('task').length, 1);
  assert.equal(events.filter(event => event.type === 'interaction_dismissed').length, 1);
  broker.respond('task', 'reused', { kind: 'permission', behavior: 'deny' });
  assert.equal((await second).behavior, 'deny');
});

test('unknown requests are rejected instead of silently accepted', () => {
  const broker = createInteractionBroker({ hub: { publish: () => {} } });
  assert.equal(broker.respond('task-3', 'missing', { kind: 'permission', behavior: 'allow' }), false);
});

test('questions and plan reviews use shared cancellation and unattended rules', async () => {
  const broker = createInteractionBroker({ hub: { publish() {} } });
  const session = createSession('background');
  broker.attach(session, session.id);
  for (const kind of ['ask_user_question', 'plan_review']) {
    const controller = new AbortController();
    const pending = session.listener({ requestId: kind, kind }, controller.signal);
    controller.abort();
    const decision = await pending;
    assert.equal(decision.kind, kind);
    if (kind === 'plan_review') assert.equal(decision.dismissed, true);
    else assert.deepEqual(decision.answers, {});
  }
  const end = beginUnattendedTurn(session.id);
  try {
    assert.deepEqual(await session.listener({ requestId: 'timer', kind: 'ask_user_question' }),
      { kind: 'ask_user_question', answers: {}, dismissed: true });
    assert.deepEqual(broker.pending(session.id), []);

    const asyncPending = session.listener({
      requestId: 'timer-async',
      kind: 'ask_user_question',
      delivery: 'async',
      questions: [{ question: 'Keep slim bundle?' }],
    });
    assert.equal(broker.pending(session.id).length, 1);
    assert.equal(broker.pending(session.id)[0].requestId, 'timer-async');
    assert.equal(broker.respond(session.id, 'timer-async', {
      kind: 'ask_user_question',
      answers: { 'Keep slim bundle?': 'Yes' },
    }), true);
    assert.deepEqual(await asyncPending, {
      kind: 'ask_user_question',
      answers: { 'Keep slim bundle?': 'Yes' },
    });
  } finally { end(); broker.dispose(); }
});

test('rejects mismatched answers and consumes the first valid answer exactly once', async () => {
  const broker = createInteractionBroker({ hub: { publish() {} } });
  const session = createSession();
  broker.attach(session, session.id);
  const answer = session.listener({ requestId: 'q', kind: 'ask_user_question', isBlocking: false });
  assert.equal(broker.respond('task', 'q', { kind: 'permission', behavior: 'allow' }), false);
  assert.equal(broker.respond('task', 'q', { answers: { q: [] } }), false);
  assert.equal(broker.respond('task', 'q', { kind: 'ask_user_question', inProgress: true }), true);
  assert.equal(broker.pending('task').length, 1);
  assert.equal(broker.respond('task', 'q', { answers: { q: 'first' } }), true);
  assert.equal(broker.respond('task', 'q', { answers: { q: 'second' } }), false);
  assert.deepEqual(await answer, { kind: 'ask_user_question', answers: { q: 'first' } });
  broker.dispose();
});

test('an owner change denies a stale answer without publishing into the new account', async () => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  const session = createSession();
  let current = true;
  broker.attach(session, session.id, { isCurrent: () => current });
  const answer = session.listener({ requestId: 'private', kind: 'permission' });
  current = false;
  assert.equal(broker.pending('task').length, 0);
  assert.equal(broker.respond('task', 'private', { behavior: 'allow' }), false);
  assert.equal((await answer).behavior, 'deny');
  assert.equal(events.length, 1);
  broker.dispose();
});

test('permission requests leave the Host with the desktop tool-input redaction', { timeout: 60_000 }, async () => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: (event) => events.push(event) } });
  const session = createSession();
  broker.attach(session, 'task-proxy');
  const input = { name: 'browser', args: { action: 'open', proxyServer: 'http://fixture-user:fixture-pass@proxy.test:8080' } };
  const request = { requestId: 'req-proxy', kind: 'permission', toolName: 'mcp__cindy_browser__call_tool', input };
  const decision = session.listener(request);
  await Promise.resolve();
  const expected = { ...request, input: redactToolInputForUntrustedBoundary(request.toolName, request.input) };
  assert.deepEqual(events[0], { type: 'interaction_request', sessionId: 'task-proxy', request: expected });
  assert.deepEqual(broker.pending('task-proxy'), [{ requestId: 'req-proxy', request: expected }]);
  assert.equal(JSON.stringify([events, broker.pending('task-proxy')]).includes('fixture-pass'), false);
  assert.equal(expected.input.args.proxyServer, '[REDACTED]');
  assert.equal(input.args.proxyServer.includes('fixture-pass'), true, 'the original stays with the Host');
  assert.equal(broker.respond('task-proxy', 'req-proxy', { kind: 'permission', behavior: 'deny' }), true);
  assert.equal((await decision).behavior, 'deny');
  const question = { requestId: 'req-question', kind: 'ask_user_question', questions: [] };
  void session.listener(question);
  await Promise.resolve();
  assert.deepEqual(events.at(-1).request, question);
  broker.dispose();
});

test('a stopped task closes its pending cards with the desktop\'s default decisions', async () => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  const session = createSession('stopped');
  broker.attach(session, 'stopped');
  const kinds = ['permission', 'ask_user_question', 'plan_review'];
  const decisions = kinds.map(kind => session.listener({ requestId: `${kind}-card`, kind }));
  broker.detach('stopped', 'session_aborted');
  const expected = kinds.map(kind => defaultDecisionForPending(kind, 'session_aborted'));
  assert.deepEqual(await Promise.all(decisions), expected);
  assert.deepEqual(expected[0], { kind: 'permission', behavior: 'deny', reason: 'session_aborted' });
  assert.deepEqual(events.filter(event => event.type === 'interaction_dismissed').map(event => event.decision), expected);
});

test('broker strips forged answeredBy, keeps valid skippedKeys, and marks empty ask_user close dismissed', async () => {
  const broker = createInteractionBroker({ hub: { publish() {} } });
  const session = createSession('ask-norm');
  broker.attach(session, 'ask-norm');

  const first = session.listener({ requestId: 'q-skip', kind: 'ask_user_question' });
  assert.equal(
    broker.respond('ask-norm', 'q-skip', {
      kind: 'ask_user_question',
      answers: { Q1: 'A', Q2: '' },
      skippedKeys: [42],
    }),
    false,
  );
  assert.equal(
    broker.respond('ask-norm', 'q-skip', {
      kind: 'ask_user_question',
      answers: { Q1: 'A', Q2: '' },
      skippedKeys: ['Q2', '  '],
      answeredBy: { kind: 'shared_member', displayName: 'Forged' },
    }),
    true,
  );
  assert.deepEqual(await first, {
    kind: 'ask_user_question',
    answers: { Q1: 'A', Q2: '' },
    skippedKeys: ['Q2'],
  });

  const second = session.listener({ requestId: 'q-empty', kind: 'ask_user_question' });
  assert.equal(
    broker.respond('ask-norm', 'q-empty', {
      kind: 'ask_user_question',
      answers: {},
    }),
    true,
  );
  assert.deepEqual(await second, {
    kind: 'ask_user_question',
    answers: {},
    dismissed: true,
  });
  broker.dispose();
});

test('getPending keeps full plugin confirmation request while findPending projects only bounded shared-task fields across missing, stale, cancelled, settled, and cross-owner states', async () => {
  const broker = createInteractionBroker({ hub: { publish() {} } });
  let current = true;
  const session = createSession('dual-consumer');
  broker.attach(session, session.id, { isCurrent: () => current });

  assert.equal(broker.getPending('missing'), undefined);
  assert.equal(broker.findPending('missing'), undefined);
  assert.equal(broker.getPending(null), undefined);
  assert.equal(broker.findPending(undefined), undefined);

  const suggestions = [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'mcp__cindy__ghost_forge_install' }] }];
  const rawRequest = {
    requestId: 'req-dual-1',
    kind: 'permission',
    toolName: 'mcp__cindy__ghost_forge_install',
    input: { token: 'raw-secret-token', command: 'install' },
    metadata: { hostOwnedConfirmation: 'plugin_install', internalSecret: 'meta-secret' },
    suggestions,
  };
  const abort = new AbortController();
  const pendingDecision = session.listener(rawRequest, abort.signal);
  await Promise.resolve();

  const full = broker.getPending('req-dual-1');
  assert.equal(full?.sessionId, 'dual-consumer');
  assert.equal(full?.request, rawRequest);
  assert.equal(full?.request.metadata?.hostOwnedConfirmation, 'plugin_install');
  assert.equal(full?.request.input?.token, 'raw-secret-token');

  const projected = broker.findPending('req-dual-1');
  assert.deepEqual(Object.keys(projected).sort(), ['hostOwnedConfirmation', 'kind', 'sessionId', 'suggestions', 'toolName']);
  assert.equal(projected.sessionId, 'dual-consumer');
  assert.equal(projected.kind, 'permission');
  assert.equal(projected.toolName, 'mcp__cindy__ghost_forge_install');
  assert.equal(projected.hostOwnedConfirmation, true);
  assert.deepEqual(projected.suggestions, suggestions);
  assert.equal('request' in projected, false);
  assert.equal('input' in projected, false);
  assert.equal('metadata' in projected, false);
  assert.equal(JSON.stringify(projected).includes('raw-secret-token'), false);
  assert.equal(JSON.stringify(projected).includes('meta-secret'), false);

  projected.suggestions.push({ type: 'tampered' });
  projected.suggestions[0].behavior = 'deny';
  assert.equal(full.request.suggestions.length, 1);
  assert.equal(full.request.suggestions[0].behavior, 'allow');

  current = false;
  assert.equal(broker.getPending('req-dual-1'), undefined);
  assert.equal(broker.findPending('req-dual-1'), undefined);
  current = true;
  assert.ok(broker.getPending('req-dual-1'));
  assert.ok(broker.findPending('req-dual-1'));

  abort.abort();
  assert.equal((await pendingDecision).reason, 'session_aborted');
  assert.equal(broker.getPending('req-dual-1'), undefined);
  assert.equal(broker.findPending('req-dual-1'), undefined);

  const staleDecision = session.listener({
    requestId: 'req-stale-gen',
    kind: 'permission',
    toolName: 'Bash',
    input: { command: 'echo hi' },
  });
  await Promise.resolve();
  assert.ok(broker.getPending('req-stale-gen'));
  assert.deepEqual(broker.findPending('req-stale-gen'), {
    sessionId: 'dual-consumer',
    kind: 'permission',
    toolName: 'Bash',
  });
  const replacement = createSession('dual-consumer');
  broker.attach(replacement, 'dual-consumer', { isCurrent: () => current });
  assert.equal((await staleDecision).behavior, 'deny');
  assert.equal(broker.getPending('req-stale-gen'), undefined);
  assert.equal(broker.findPending('req-stale-gen'), undefined);

  const settledDecision = replacement.listener({
    requestId: 'req-settled',
    kind: 'ask_user_question',
    questions: [{ question: 'Private prompt?' }],
  });
  await Promise.resolve();
  const projectedQuestion = broker.findPending('req-settled');
  assert.deepEqual(projectedQuestion, { sessionId: 'dual-consumer', kind: 'ask_user_question' });
  assert.equal('questions' in projectedQuestion, false);
  assert.equal(broker.respond('dual-consumer', 'req-settled', {
    kind: 'ask_user_question',
    answers: { 'Private prompt?': 'Yes' },
  }), true);
  await settledDecision;
  assert.equal(broker.getPending('req-settled'), undefined);
  assert.equal(broker.findPending('req-settled'), undefined);

  broker.dispose();
});

test('a tool request raised while the Host closes its runtime is a system denial without a card', async t => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  t.after(() => broker.dispose());
  const maker = createFakeMaker();
  const id = 'closing-runtime';
  const runtime = { id, agentKind: 'codex', status: 'active', model: 'fixture-model' };
  const executor = createTurnExecutor({ getMaker: () => maker, assertCurrent() {}, isCurrent: () => true,
    readSession: async () => runtime, interactions: broker });
  const session = await maker.createSession(runtime);
  session.setInteractionListener = listener => { session.listener = listener; };
  executor.startPorts.bindSession(id, session);
  const close = maker.closeSession.bind(maker);
  let decision;
  maker.closeSession = async (...args) => {
    decision = await session.listener({ requestId: 'late-tool', kind: 'permission', toolName: 'mcp:cindy_helper' });
    return close(...args);
  };
  await executor.closeRuntime(id);
  assert.deepEqual(decision, { kind: 'permission', behavior: 'deny', reason: 'owner_changed' });
  assert.deepEqual(events.filter(event => event.type === 'interaction_request'), []);
  assert.equal(isSystemPermissionDenialReason(decision.reason), true);
});

test('Host boundary denials after a card differ from user and unlisted denials', async t => {
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  t.after(() => broker.dispose());
  let current = true;
  const cards = () => events.filter(event => event.type === 'interaction_request').length;
  const ask = (session, requestId) => session.listener({ requestId, kind: 'permission' });
  const first = createSession();
  broker.attach(first, first.id, { isCurrent: () => current });

  for (const [requestId, reason] of [['user', 'User denied'], ['unlisted', 'unknown_code']]) {
    const answered = ask(first, requestId);
    assert.equal(broker.respond(first.id, requestId, { behavior: 'deny', reason }), true);
    assert.deepEqual(await answered, { kind: 'permission', behavior: 'deny', reason });
    assert.equal(isSystemPermissionDenialReason(reason), false);
  }

  const replaced = ask(first, 'replaced');
  assert.equal(cards(), 3);
  const second = createSession();
  broker.attach(second, second.id, { isCurrent: () => current });
  assert.deepEqual(await replaced, { kind: 'permission', behavior: 'deny', reason: 'session_replaced' });

  const changed = ask(second, 'changed');
  assert.equal(cards(), 4);
  current = false;
  assert.equal(broker.respond(second.id, 'changed', { behavior: 'allow' }), false);
  assert.deepEqual(await changed, { kind: 'permission', behavior: 'deny', reason: 'owner_changed' });

  for (const reason of ['session_replaced', 'owner_changed']) assert.equal(isSystemPermissionDenialReason(reason), true);
});

test('hidden background sessions fast-deny interactions without publishing cards and dismiss pending ones when hidden', async t => {
  const client = {
    drizzle: {
      select: () => ({
        from: () => ({
          where: async () => [],
        }),
      }),
    },
  };
  setCurrentDbClient(client, 'host-owner');
  const events = [];
  const broker = createInteractionBroker({ hub: { publish: event => events.push(event) } });
  t.after(() => {
    broker.dispose();
    resetSessionFlagRegistryForTesting();
    clearCurrentDbClient(client);
  });

  const session = createSession('hidden-bg');
  broker.attach(session, session.id);
  noteSessionHidden(session.id, true, client);

  const perm = await session.listener({ requestId: 'h-perm', kind: 'permission', toolName: 'Read' });
  const askDecision = await session.listener({ requestId: 'h-ask', kind: 'ask_user_question', questions: [] });
  const planDecision = await session.listener({ requestId: 'h-plan', kind: 'plan_review', plan: 'Plan' });

  assert.deepEqual(perm, {
    kind: 'permission',
    behavior: 'deny',
    reason: HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON,
  });
  assert.equal(isSystemPermissionDenialReason(perm.reason), true);
  assert.deepEqual(askDecision, { kind: 'ask_user_question', answers: {}, dismissed: true });
  assert.deepEqual(planDecision, {
    kind: 'plan_review',
    behavior: 'deny',
    reason: HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON,
    dismissed: true,
  });
  assert.deepEqual(broker.pending(session.id), []);
  assert.deepEqual(events.filter(event => event.type === 'interaction_request'), []);

  noteSessionHidden(session.id, false, client);
  const pending = session.listener({ requestId: 'dangling-perm', kind: 'permission', toolName: 'Shell' });
  assert.equal(broker.pending(session.id).length, 1);

  noteSessionHidden(session.id, true, client);
  assert.deepEqual(await pending, {
    kind: 'permission',
    behavior: 'deny',
    reason: HIDDEN_SESSION_INTERACTION_UNAVAILABLE_REASON,
  });
  assert.deepEqual(broker.pending(session.id), []);
  assert.equal(events.at(-1).type, 'interaction_dismissed');
});
