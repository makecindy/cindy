import { test } from 'node:test';
import assert from 'node:assert/strict';

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { createInteractionBroker } from './interactions.mjs';
import { redactToolInputForUntrustedBoundary } from '../../../desktop/src/main/toolInputRedaction.ts';
import { beginUnattendedTurn } from '../../../desktop/src/main/mcp-integrations/unattendedTurn.ts';
import { defaultDecisionForPending } from '../../../desktop/src/main/maker-ipc/sessionEventPreparationSteps.ts';
import { beginInteractionRoute } from '../../../desktop/src/main/maker-ipc/interactionRouter.ts';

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
    // The desktop's boundary request: a permission request carries its (here absent) tool input
    // through the same redaction before it leaves.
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

// Unit regression at the Host's real SDK listener and App answer entry. A
// simultaneous IM answer must share the pause and final-decision boundary.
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

// Shared-router regressions: a cancellation must retain the request kind, and
// timer-triggered questions must follow Desktop's unattended-turn policy.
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

    // Non-blocking async questions stay open during a scheduled turn so the user can answer later.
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

// Two clients may answer concurrently. A rejected payload or an editing receipt
// cannot consume the question; only one final answer can resume its provider.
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

// A permission request's tool input leaves the Host (the hub, then the event stream and the device
// link, and the pending snapshot for reconnecting clients) through the desktop's tool-input
// redaction; the decision still resolves the original request. Fixture credentials only.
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
  // Questions are not tool calls and pass unchanged, as on the desktop.
  const question = { requestId: 'req-question', kind: 'ask_user_question', questions: [] };
  void session.listener(question);
  await Promise.resolve();
  assert.deepEqual(events.at(-1).request, question);
  broker.dispose();
});

// Unit, the broker's real attach and detach: a task stopped with its cards pending (main.ts passes the
// abort's reason to detach). Rule: each card gets the desktop's default decision for a card closed
// without an answer (register.ts defaultDecisionForPending), the same one the clients are told.
// Gap: the broker had its own fallback, whose permission decision also carried dismissed: true.
// Minimal input: one pending card of each kind, then the task's abort.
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

// Unit regression: Host broker must match Desktop's ask_user decision normalization —
// strip client-forged answeredBy, sanitize skippedKeys, and mark empty {} closes as dismissed.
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
