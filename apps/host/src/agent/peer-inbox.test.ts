import assert from 'node:assert/strict';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import type { ApiFetchOptions } from '../../../desktop/src/main/serverApiClient.js';
import type { PeerInboxOutcome } from '../../../desktop/src/main/peer-inbox/peerInboxCore.js';
import { createHostGroupChatRequest } from './group-chat-request.js';
import { createHostPeerInbox, hostPeerInboxRoute, type HostPeerInboxHandoff } from './peer-inbox.js';
import { createHostAccountPreferenceRequest } from './provider-sync.js';

const LIN = '00000000-0000-4000-8000-000000000002';
const MESSAGE = '10000000-0000-4000-8000-000000000001';
const REPLY = '10000000-0000-4000-8000-000000000002';

function host(t: TestContext, options: {
  ready?: boolean;
  message?: Record<string, unknown>;
  local?: unknown;
  usable?: string[];
  beforeRequest?: (route: string) => Promise<void> | undefined;
  enqueue?: () => Promise<{ ok: true } | { ok: false; errorCode: string }>;
} = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-peer-inbox-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const file = path.join(root, 'peer-inbox.json');
  if (options.local) fs.writeFileSync(file, JSON.stringify(options.local));
  let ready = options.ready ?? true;
  let holdGeneration = 0;
  let outcome: ((messageId: string, sessionId: string, outcome: PeerInboxOutcome, clientId?: string) => Promise<void> | undefined) | null = null;
  const paths: string[] = [];
  const posted: Array<{ path: string; body: unknown }> = [];
  const created: Array<Record<string, unknown>> = [];
  const discarded: string[] = [];
  const enqueued: Array<{ sessionId: string; item: { clientId: string; text: string }; handoff: HostPeerInboxHandoff }> = [];
  const pushes = { count: 0 };
  const message = {
    id: MESSAGE, seq: '1', threadId: MESSAGE, fromId: LIN, toId: 'me', replyToId: null, text: 'Is the build green?',
    createdAt: '2026-12-17T00:00:00.000Z', recalled: false, state: 'new', handledAt: null, outcome: null,
    requestedAt: '2026-12-17T00:00:01.000Z', attempts: 0, claimed: false, ...options.message,
  };
  const inbox = createHostPeerInbox({
    ready: () => ready,
    profileHoldGeneration: () => holdGeneration,
    request: async (route, init) => {
      await options.beforeRequest?.(route);
      init.assertCurrent?.();
      paths.push(route);
      if (route === '/inbox/settings') return { enabled: true, deviceId: 'host', thisDevice: 'host', revision: 1, seenAt: null, unseen: 0 };
      if (route.startsWith('/inbox/messages?box=in')) return { messages: [message], people: { [LIN]: { id: LIN, name: 'Lin' } }, nextBefore: null };
      if (route.startsWith('/inbox/messages?box=out')) return { messages: [], people: {} };
      if (route === '/inbox/contacts') return [];
      if (route.endsWith('/claim')) return { epoch: 1 };
      if (route.endsWith('/state') || route.endsWith('/release') || route === '/inbox/messages') {
        posted.push({ path: route, body: init.body });
        message.state = 'handled';
        return { id: REPLY };
      }
      return {};
    },
    subscribePreferenceChanges: () => () => {},
    bindTurnOutcome: sink => {
      outcome = sink;
      return () => { outcome = null; };
    },
    ownerKey: () => 'owner-a',
    localStateFile: () => file,
    deviceName: () => 'Build Host',
    defaultRoute: () => ({ agentKind: 'codex', model: 'gpt-fixture', providerId: 'openai', effort: 'high' }),
    taskTitle: name => `Message from ${name}`,
    createTask: async input => { created.push(input); },
    discardTask: async sessionId => { discarded.push(sessionId); },
    enqueue: async (sessionId, item, handoff) => {
      enqueued.push({ sessionId, item, handoff });
      return options.enqueue ? options.enqueue() : { ok: true };
    },
    isSessionUsable: async sessionId => (options.usable ?? []).includes(sessionId),
    hasPendingInput: async () => false,
    publishChanged: () => { pushes.count += 1; },
    createId: () => 'task-new',
    warn: () => {},
  });
  t.after(() => inbox.dispose());
  return {
    inbox, file, paths, posted, created, discarded, enqueued, pushes,
    setReady: (value: boolean) => { ready = value; holdGeneration += 1; },
    outcome: () => outcome,
  };
}

test('the Host opens a conversation task for a Cindy message and queues it as a guest turn', async t => {
  const h = host(t);
  await h.inbox.inbox()!.sync();
  assert.deepEqual(h.created, [{
    id: 'task-new', title: 'Message from Lin', agentKind: 'codex', model: 'gpt-fixture', providerId: 'openai', effort: 'high',
    workspaceKind: 'dialogue', permissionMode: 'default', deferRuntimeStart: true,
  }]);
  assert.deepEqual(h.enqueued, [{
    sessionId: 'task-new',
    item: { clientId: `peer-inbox:${MESSAGE}:1`, text: 'Is the build green?' },
    handoff: { sourcePlugin: { pluginId: `cindy-peer:${LIN}`, name: 'Lin' },
      peerInbox: { messageId: MESSAGE, claimClientId: `peer-inbox:${MESSAGE}:1` }, firstInput: true },
  }]);
  assert.deepEqual(h.discarded, []);
  assert.equal(h.inbox.inbox()!.snapshot().sessions[MESSAGE], 'task-new');
  assert.ok(h.pushes.count > 0);
});

test('a reply from the other person continues the task that asked', async t => {
  const h = host(t, {
    message: { replyToId: REPLY, requestedAt: null },
    local: { outbound: { [REPLY]: 'task-origin' } },
    usable: ['task-origin'],
  });
  await h.inbox.inbox()!.sync();
  assert.deepEqual(h.created, []);
  assert.equal(h.enqueued.length, 1);
  assert.equal(h.enqueued[0].sessionId, 'task-origin');
  assert.deepEqual(h.enqueued[0].handoff, {
    sourcePlugin: { pluginId: `cindy-peer:${LIN}:reply`, name: 'Lin' },
    peerInbox: { messageId: MESSAGE, claimClientId: `peer-inbox:${MESSAGE}:1` }, firstInput: false,
  });
});

test('the finished turn goes back to the sender as the reply', async t => {
  const h = host(t);
  await h.inbox.inbox()!.sync();
  await h.outcome()!(MESSAGE, 'task-new', { kind: 'reply', text: 'Green since 14:00.' }, `peer-inbox:${MESSAGE}:1`);
  assert.equal(h.posted.length, 1);
  assert.equal(h.posted[0].path, '/inbox/messages');
  assert.deepEqual({ ...(h.posted[0].body as Record<string, unknown>), operationId: undefined },
    { operationId: undefined, to: LIN, text: 'Green since 14:00.', replyToId: MESSAGE, settle: { epoch: 1 } });
});

test('a task the queue refused is removed again and the message is released for another try', async t => {
  const h = host(t, { enqueue: async () => ({ ok: false, errorCode: 'NOT_FOUND' }) });
  await h.inbox.inbox()!.sync();
  assert.deepEqual(h.discarded, ['task-new']);
  assert.deepEqual(h.posted, [{ path: `/inbox/messages/${MESSAGE}/release`, body: { epoch: 1 } }]);
});

test('a task whose first message could not be queued is removed again', async t => {
  const h = host(t, { enqueue: async () => { throw new Error('PRECONDITION_FAILED'); } });
  await h.inbox.inbox()!.sync();
  assert.deepEqual(h.discarded, ['task-new']);
  assert.deepEqual(h.posted, [{ path: `/inbox/messages/${MESSAGE}/release`, body: { epoch: 1 } }]);
});

test('the Host has no inbox while it is signed out or the desktop app holds the profile', async t => {
  const h = host(t, { ready: false });
  assert.equal(h.inbox.inbox(), null);
  h.inbox.noteChanged();
  assert.deepEqual(h.paths, []);

  h.setReady(true);
  const live = h.inbox.inbox()!;
  await live.sync();
  assert.equal(h.enqueued.length, 1);

  h.setReady(false);
  const before = h.paths.length;
  await assert.rejects(live.thread(MESSAGE), { code: 'UNAVAILABLE' });
  h.outcome()!(MESSAGE, 'task-new', { kind: 'reply', text: 'late' }, `peer-inbox:${MESSAGE}:1`);
  assert.equal(h.inbox.inbox(), null);
  await live.sync();
  assert.equal(h.paths.length, before);
  assert.deepEqual(h.posted, []);

  h.setReady(true);
  assert.notEqual(h.inbox.inbox(), live);
});

test('a reply prepared before a profile hold cannot dispatch after desktop releases the profile', async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const h = host(t, {
    beforeRequest: route => {
      if (route !== '/inbox/messages') return;
      started.resolve();
      return release.promise;
    },
  });
  const stale = h.inbox.inbox()!;
  await stale.sync();
  const reply = h.outcome()!(MESSAGE, 'task-new', { kind: 'reply', text: 'Too late' }, `peer-inbox:${MESSAGE}:1`);
  await started.promise;
  h.setReady(false);
  h.setReady(true);
  release.resolve();
  await reply;
  assert.deepEqual(h.posted, []);
  const state = JSON.parse(fs.readFileSync(h.file, 'utf8'));
  assert.equal(state.claims[MESSAGE].settlement.outcome.text, 'Too late');
  assert.notEqual(h.inbox.inbox(), stale);
});

test('a local inbox write cannot commit after desktop takes the profile', async t => {
  const started = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const writeFile = fsPromises.writeFile;
  const h = host(t);
  const live = h.inbox.inbox()!;
  await live.sync();
  const before = fs.readFileSync(h.file, 'utf8');
  t.mock.method(fsPromises, 'writeFile', async (...args: Parameters<typeof writeFile>) => {
    await writeFile(...args);
    if (String(args[0]).startsWith(h.file + '.')) {
      started.resolve();
      await release.promise;
    }
  });
  const reply = h.outcome()!(MESSAGE, 'task-new', { kind: 'reply', text: 'Too late' }, `peer-inbox:${MESSAGE}:1`);
  await started.promise;
  h.setReady(false);
  release.resolve();
  await reply;
  assert.equal(fs.readFileSync(h.file, 'utf8'), before);
  assert.deepEqual(h.posted, []);
});

test('only a model on this computer can open the task', () => {
  assert.deepEqual(hostPeerInboxRoute({ harness: 'claude', model: 'claude-fixture', providerId: 'anthropic', effort: 'high', fastMode: true }),
    { agentKind: 'claude-code', model: 'claude-fixture', providerId: 'anthropic', effort: 'high', fastMode: true });
  assert.equal(hostPeerInboxRoute({ harness: 'codex', model: 'gpt-fixture', providerId: 'openai', effort: '', fastMode: false, agentDeviceId: 'other-computer' }), undefined);
  assert.equal(hostPeerInboxRoute(undefined), undefined);
});

test('inbox requests keep the server codes the inbox acts on', async () => {
  const allowed = new Map<string, readonly string[]>();
  const chat = createHostGroupChatRequest({
    endpoint: () => 'https://chat.invalid',
    serverApi: async <T>(route: string, options: ApiFetchOptions) => {
      allowed.set(route, options.allowedRedactedErrorCodes ?? []);
      return {} as T;
    },
  });
  const request = createHostAccountPreferenceRequest({ endpoint: () => 'https://chat.invalid', request: chat });
  await request('/inbox/messages/1/claim', { method: 'POST', body: {} });
  await request('/preferences?key=peer-inbox.v1', { method: 'GET' });
  const inboxCodes = ['INBOX_UNAVAILABLE', 'ORGANIZATION_REQUIRED', 'HUMAN_REQUIRED', 'NOT_HANDLING_DEVICE', 'DEVICE_REQUIRED',
    'CLAIM_LOST', 'INBOX_MESSAGE_NOT_FOUND', 'REPLY_TARGET_NOT_FOUND'];
  for (const code of inboxCodes) {
    assert.ok(allowed.get('/v1/inbox/messages/1/claim')!.includes(code), code);
    assert.equal(allowed.get('/v1/preferences?key=peer-inbox.v1')!.includes(code), false, code);
  }
});
