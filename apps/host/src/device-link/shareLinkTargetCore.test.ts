import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { REMOTE_AGENT_MAX_UPLOAD_CHUNKS, REMOTE_AGENT_UPLOAD_CHUNK_BYTES, providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import type { ShareExecutorGrant, ShareLinkTarget } from '../agent/wave4/providerShareExecutorLinkContract.ts';
import {
  SHARE_GRANTED_EXECUTOR_OPS, SHARE_OWNER_CONVERSATION_OPS, SHARE_OWNER_LINK_OPS, SHARE_PENDING_EXECUTOR_OPS,
  resolveShareLinkTarget, resolveShareOwnerConversationTarget, shareLinkRequestOp,
} from './shareLinkTargetCore.ts';

const SHARE = 'share-1';
const OWNER = providerShareHostPeer(SHARE, 'owner-pc');
const EXEC = providerShareHostPeer(SHARE, 'exec-pc');
const hosts: Record<string, string | null> = { [SHARE]: 'owner-pc' };
const received = (shareId: string) => hosts[shareId] ?? null;

function access(overrides: Record<string, unknown> = {}) {
  const state = { current: true };
  return {
    state,
    value: { shareId: SHARE, memberId: 'member-1', hostDeviceId: 'owner-pc', accessEpoch: 1,
      assertCurrent() { if (!state.current) throw new Error('[PERMISSION_DENIED] access changed'); }, ...overrides } as never,
  };
}

function grant(overrides: Partial<ShareExecutorGrant> = {}) {
  const state = { current: true, calls: 0 };
  const value: ShareExecutorGrant = {
    shareId: SHARE, sessionId: 'guest-session', memberKey: 'member-1', hostDeviceId: 'owner-pc',
    executorDeviceId: 'exec-pc', executorPeer: EXEC, generation: randomUUID(), expiresAt: Date.now() + 60_000, phase: 'granted',
    assertCurrent() { state.calls++; if (!state.current) throw new Error('[PERMISSION_DENIED] grant ended'); },
    ...overrides,
  };
  return { state, value };
}

const executor = (g: ShareExecutorGrant, wirePeer = EXEC, shareId = SHARE): ShareLinkTarget => ({ role: 'executor', shareId, wirePeer, grant: g });

const runId = randomUUID();
const requests = {
  caps: { op: 'caps' },
  allocate: { op: 'allocate', agentKind: 'claude-code', model: 'claude-opus', sessionId: 'guest-session' },
  'direct-release': { op: 'direct-release', sessionId: 'guest-session', generation: randomUUID() },
  open: { op: 'open', runId, agentKind: 'claude-code', payload: { json: { hello: true } } },
  call: { op: 'call', runId, callId: randomUUID(), method: 'send', payload: { json: [] } },
  poll: { op: 'poll', runs: [{ runId, cursor: 0 }] },
  push: { op: 'push', runId, seq: 0, frames: [{ connId: 'c1', kind: 'message', data: 'x' }] },
  reply: { op: 'reply', runId, requestId: randomUUID(), payload: { json: null } },
  close: { op: 'close', runId, mode: 'close', reason: 'navigation' },
  upload: { op: 'upload', uploadId: randomUUID(), index: 0, data: Buffer.from('chunk').toString('base64') },
  images: { op: 'images', sessionId: 'guest-session', action: 'list', offset: 0 },
  'direct-locate': { op: 'direct-locate', sessionId: 'guest-session' },
  delegate: { op: 'delegate', action: 'revoke', shareId: SHARE, memberId: 'member-1', guestDeviceId: 'g', providerId: 'p', model: 'm', sessionId: 's' },
  fork: { op: 'fork' },
} as Record<string, Record<string, unknown>>;

test('each role and phase permits exactly its own requests, each checked against its own shape', () => {
  const table: Array<[string, ReadonlySet<string>, string[]]> = [
    ['owner conversation', SHARE_OWNER_CONVERSATION_OPS, ['open', 'call', 'poll', 'push', 'reply', 'close', 'upload']],
    ['owner link', SHARE_OWNER_LINK_OPS, ['caps', 'allocate', 'direct-release', 'direct-locate']],
    ['pending executor', SHARE_PENDING_EXECUTOR_OPS, ['caps']],
    ['granted executor', SHARE_GRANTED_EXECUTOR_OPS, ['caps', 'open', 'call', 'poll', 'push', 'reply', 'close', 'upload']],
  ];
  for (const [label, ops, expected] of table) {
    const permitted = Object.entries(requests).filter(([, request]) => {
      try { shareLinkRequestOp([request], ops); return true; } catch { return false; }
    }).map(([op]) => op);
    assert.deepEqual(permitted, expected, label);
  }
  assert.throws(() => shareLinkRequestOp([requests.caps, requests.caps], SHARE_OWNER_LINK_OPS), /PERMISSION_DENIED/);
  assert.throws(() => shareLinkRequestOp([], SHARE_OWNER_LINK_OPS), /PERMISSION_DENIED/);
  assert.throws(() => shareLinkRequestOp('caps' as never, SHARE_OWNER_LINK_OPS), /PERMISSION_DENIED/);
});

test('malformed requests are refused by their own shape, not by a shared runId rule', () => {
  const ops = SHARE_GRANTED_EXECUTOR_OPS;
  for (const bad of [
    { op: 'open', runId: 'run-1', agentKind: 'claude-code', payload: { json: 1 } },
    { op: 'open', runId, agentKind: 'not-an-agent', payload: { json: 1 } },
    { op: 'open', runId, agentKind: 'claude-code', payload: {} },
    { op: 'call', runId, callId: 'c', method: 'send', payload: { json: 1 } },
    { op: 'poll', runs: [] },
    { op: 'poll', runs: [{ runId, cursor: 0 }, { runId, cursor: 1 }] },
    { op: 'close', runId, mode: 'close', reason: 'whatever' },
    { op: 'upload', uploadId: 'not-a-uuid', index: 0, data: 'AA==' },
    { op: 'upload', uploadId: randomUUID(), index: REMOTE_AGENT_MAX_UPLOAD_CHUNKS, data: 'AA==' },
    { op: 'upload', uploadId: randomUUID(), index: -1, data: 'AA==' },
    { op: 'upload', uploadId: randomUUID(), index: 0, data: 'not base64!' },
    { op: 'upload', uploadId: randomUUID(), index: 0, data: 'A'.repeat(Math.ceil(REMOTE_AGENT_UPLOAD_CHUNK_BYTES / 3) * 4 + 4) },
    { op: 'open', runId, agentKind: 'claude-code', payload: { uploadId: randomUUID(), chunks: 1, bytes: REMOTE_AGENT_UPLOAD_CHUNK_BYTES + 1 } },
  ]) assert.throws(() => shareLinkRequestOp([bad], ops), /PERMISSION_DENIED/, JSON.stringify(bad).slice(0, 80));
  assert.equal(shareLinkRequestOp([{ op: 'upload', uploadId: randomUUID(), index: REMOTE_AGENT_MAX_UPLOAD_CHUNKS - 1,
    data: Buffer.alloc(REMOTE_AGENT_UPLOAD_CHUNK_BYTES).toString('base64') }], ops), 'upload');
  assert.equal(shareLinkRequestOp([{ op: 'open', runId, agentKind: 'claude-code',
    payload: { uploadId: randomUUID(), chunks: 2, bytes: REMOTE_AGENT_UPLOAD_CHUNK_BYTES + 1 } }], ops), 'open');
});

test('the owner target is the received share owner with current access, nothing else', () => {
  const a = access();
  const resolved = resolveShareLinkTarget({ role: 'owner', shareId: SHARE, wirePeer: OWNER, access: a.value }, received);
  assert.equal(resolved.ownerPeer, OWNER);
  assert.equal(resolved.hostDeviceId, 'owner-pc');
  assert.equal(resolved.ops, SHARE_OWNER_LINK_OPS);
  for (const [label, target] of [
    ['executor peer as owner', { role: 'owner', shareId: SHARE, wirePeer: EXEC, access: a.value }],
    ['other share', { role: 'owner', shareId: 'share-2', wirePeer: OWNER, access: a.value }],
    ['access of another share', { role: 'owner', shareId: SHARE, wirePeer: OWNER, access: access({ shareId: 'share-2' }).value }],
    ['access of another owner', { role: 'owner', shareId: SHARE, wirePeer: OWNER, access: access({ hostDeviceId: 'exec-pc' }).value }],
    ['guest peer', { role: 'owner', shareId: SHARE, wirePeer: providerShareGuestPeer(SHARE, 'member-1', 'g'), access: a.value }],
    ['plain device', { role: 'owner', shareId: SHARE, wirePeer: 'owner-pc', access: a.value }],
  ] as const) assert.throws(() => resolveShareLinkTarget(target as never, received), /PERMISSION_DENIED/, label);
  a.state.current = false;
  assert.throws(() => resolved.assertCurrent(), /access changed/);
  a.state.current = true;
  hosts[SHARE] = 'someone-else';
  try {
    assert.throws(() => resolved.assertCurrent(), /owner changed/);
  } finally {
    hosts[SHARE] = 'owner-pc';
  }
});

test('the executor target must match its grant, the current share owner and a current grant', () => {
  const g = grant();
  const resolved = resolveShareLinkTarget(executor(g.value), received);
  assert.equal(resolved.ops, SHARE_GRANTED_EXECUTOR_OPS);
  assert.equal(resolved.ownerPeer, OWNER);
  assert.equal(resolveShareLinkTarget(executor(grant({ phase: 'pending' }).value), received).ops, SHARE_PENDING_EXECUTOR_OPS);
  for (const [label, target] of [
    ['grant names another computer', executor(grant({ executorDeviceId: 'third-pc', executorPeer: EXEC }).value)],
    ['wire peer is not the grant peer', executor(g.value, providerShareHostPeer(SHARE, 'third-pc'))],
    ['grant peer differs from the wire peer of the same computer', executor(grant({ executorPeer: providerShareHostPeer(SHARE, 'third-pc') }).value)],
    ['grant of another share', executor(grant({ shareId: 'share-2', executorPeer: providerShareHostPeer('share-2', 'exec-pc') }).value,
      providerShareHostPeer('share-2', 'exec-pc'), 'share-2')],
    ['target share differs from grant', executor(g.value, EXEC, 'share-2')],
    ['owner differs from received share', executor(grant({ hostDeviceId: 'third-pc' }).value)],
    ['expired (assertCurrent throws)', executor(grant({ assertCurrent() { throw new Error('[PERMISSION_DENIED] grant expired'); } }).value)],
    ['replaced (assertCurrent throws)', executor(grant({ assertCurrent() { throw new Error('[PERMISSION_DENIED] grant replaced'); } }).value)],
    ['unknown phase', executor(grant({ phase: 'later' as never }).value)],
  ] as const) assert.throws(() => resolveShareLinkTarget(target, received), /PERMISSION_DENIED/, label);
  g.state.current = false;
  assert.throws(() => resolved.assertCurrent(), /grant ended/);
});

test('an elapsed expiresAt or an old generation does not refuse a grant that is still current', () => {
  const g = grant({ expiresAt: Date.now() - 60_000, generation: 'renewed-in-place-but-old-on-this-object' });
  const resolved = resolveShareLinkTarget(executor(g.value), received);
  resolved.assertCurrent();
  assert.ok(g.state.calls >= 2, 'expiry is judged only by assertCurrent()');
});

test('the owner conversation target needs the received share owner itself', () => {
  assert.equal(resolveShareOwnerConversationTarget(OWNER, received)?.ops, SHARE_OWNER_CONVERSATION_OPS);
  assert.equal(resolveShareOwnerConversationTarget(EXEC, received), null);
  assert.equal(resolveShareOwnerConversationTarget('owner-pc', received), null);
  assert.equal(resolveShareOwnerConversationTarget(providerShareHostPeer('share-2', 'owner-pc'), received), null);
});
