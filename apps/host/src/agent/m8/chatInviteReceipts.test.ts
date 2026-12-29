import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test, type TestContext } from 'node:test';
import { acquireHostAdmission } from '@cindy/maker-core/handover-gate';
import {
  ChatOperationReceipts, createChatRoomOperations, type ChatRoomPorts,
} from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { bindChatInviteReceipts, type ChatReceiptKey, type ChatReceiptTransport } from './chatInviteReceipts.js';

async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), 'm8-receipts-'));
  const gate = await acquireHostAdmission(dir, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const db = new DatabaseSync(join(dir, 'transport.sqlite'));
  const life = new AbortController();
  t.after(() => { life.abort(); db.close(); gate.release(); rmSync(dir, { recursive: true, force: true }); });
  db.exec('CREATE TABLE operations(id TEXT, stage TEXT, identity TEXT, value TEXT, PRIMARY KEY(id, stage))');
  const state = {
    lose: '', actor: 'admin', token: 'original', hold: 0, joins: 0, owner: 'A', result: 'actual',
    after: (_stage: string) => {}, onQuery: () => {}, sent: [] as string[], queries: [] as string[],
  };
  const id = randomUUID();
  const transport: ChatReceiptTransport = {
    async lookup(key, check) {
      await Promise.resolve();
      state.onQuery();
      check();
      state.queries.push(key.stage);
      if (state.result === 'unknown') return { state: 'unknown' };
      if (state.result === 'absent') return { state: 'absent' };
      const row = db.prepare('SELECT identity, value FROM operations WHERE id=? AND stage=?')
        .get(key.operationId, key.stage);
      if (!row) return { state: 'absent' };
      const identity: ChatReceiptKey = JSON.parse(String(row.identity));
      if (state.result === 'other') identity.principal = 'B';
      return { state: 'committed', key: identity, value: JSON.parse(String(row.value)) };
    },
    commands(key) {
      async function commit<T>(check: () => void, value: T) {
        await Promise.resolve();
        check();
        state.sent.push(key.stage);
        db.prepare('INSERT INTO operations VALUES(?,?,?,?)').run(key.operationId, key.stage, JSON.stringify(key), JSON.stringify(value));
        state.after(key.stage);
        if (key.stage === state.lose) throw Error('RESPONSE_LOST');
        return value;
      }
      return {
        issueInvite: (_room, _op, _actor, check) => commit(check, { token: state.token, expiresAt: null }),
        shareInvite: (_room, token, _actor, check) => commit(check, 'https://example.test/' + token),
        accept: (_target, _op, check, options) => commit(check, options?.mode === 'request'
          ? { groupId: 'r', status: 'pending' as const, requestId: 'req-1', expiresAt: '2026-12-31T00:00:00.000Z' }
          : { groupId: 'r' }),
        revoke: (_room, _token, _op, _actor, check) => commit(check, { revoked: true as const }),
        react: async () => { throw Error('Unexpected reaction'); },
        manage: (input, _op, check) => commit(check, input.action.type === 'withdrawJoinRequest' ? {} : { listState: undefined }),
      };
    },
  };
  const receipts = new ChatOperationReceipts();
  function api(cache = receipts) {
    const generation = state.hold;
    const readable = () => {
      gate.admission!.assertCurrent();
      if (state.owner !== 'A') throw Error('OWNER_CHANGED');
    };
    const auth = {
      principal: 'realm:A', requestId: randomUUID(), receiptLifetime: life.signal,
      assertReadable: readable,
      assertWritable() { readable(); if (state.hold !== generation) throw Error('HOLD_ADVANCED'); },
    };
    const ports = {
      ...bindChatInviteReceipts(auth, transport),
      async invitation() { return { actor: state.actor }; },
      async resolveToken() { return state.token; },
      joined() { state.joins++; },
    };
    return createChatRoomOperations(ports as unknown as ChatRoomPorts, auth, cache);
  }
  return { api, state, id, db, life, gate };
}

for (const stage of ['issueInvite', 'shareInvite', 'accept', 'revoke']) {
  test('reconciles a lost ' + stage + ' receipt from disk without another command', async t => {
    const { api, state, id, db } = await fixture(t);
    const invite = { groupId: 'r', clientId: id };
    const link = 'https://example.test/invite';
    const run = (cache?: ChatOperationReceipts) => stage === 'accept' ? api(cache).acceptInvite({ link, clientId: id })
      : stage === 'revoke' ? api(cache).revokeInvite({ ...invite, link }) : api(cache).createInvite(invite);
    state.lose = stage;
    await assert.rejects(run(), /RESPONSE_LOST/);
    const sent = [...state.sent];
    state.result = 'unknown';
    await assert.rejects(run(), /UNKNOWN_OUTCOME/);
    state.result = 'absent';
    await assert.rejects(run(), /UNKNOWN_OUTCOME/);
    state.result = 'other';
    await assert.rejects(run(), /OPERATION_CONFLICT/);
    assert.deepEqual(state.sent, sent);
    state.result = 'actual';
    const expected = stage === 'accept' ? { groupId: 'r' } : stage === 'revoke' ? { revoked: true }
      : { link: 'https://example.test/original', expiresAt: null };
    const count = state.queries.length;
    assert.deepEqual(await Promise.all([run(), run()]), [expected, expected]);
    const writes = ['accept', 'revoke'].includes(stage) ? [stage] : ['issueInvite', 'shareInvite'];
    assert.equal(state.queries.length - count, stage === 'issueInvite' ? 2 : 1);
    assert.deepEqual(state.sent, writes);
    assert.equal(state.joins, stage === 'accept' ? 1 : 0);
    assert.deepEqual(await run(new ChatOperationReceipts()), expected);
    assert.deepEqual(state.sent, writes);
    assert.equal(db.prepare('SELECT count(*) AS n FROM operations').get()!.n, writes.length);
  });
}

test('pins the original actor, room, recipient and resolved target during reconciliation', async t => {
  const { api, state, id } = await fixture(t);
  const input = { groupId: 'r', clientId: id };
  state.lose = 'issueInvite';
  await assert.rejects(api().createInvite(input), /RESPONSE_LOST/);
  state.actor = 'replacement';
  await assert.rejects(api().createInvite(input), /ROLE_REQUIRED/);
  await assert.rejects(api().createInvite({ ...input, groupId: 'other' }), /OPERATION_CONFLICT/);
  state.actor = 'admin';
  const accept = { link: 'https://example.test/invite', clientId: randomUUID() };
  state.lose = 'accept';
  await assert.rejects(api().acceptInvite(accept), /RESPONSE_LOST/);
  state.token = 'replacement';
  await assert.rejects(api().acceptInvite(accept), /OPERATION_CONFLICT/);
  state.token = 'original';
  state.onQuery = () => { state.owner = 'B'; };
  await assert.rejects(api().acceptInvite(accept), /OWNER_CHANGED/);
  assert.equal(state.joins, 0);
  assert.deepEqual(state.sent, ['issueInvite', 'accept']);
});

test('resumes sharing only under fresh admission and delivers a committed share through hold', async t => {
  const { api, state, id } = await fixture(t);
  const input = { groupId: 'r', clientId: id };
  state.after = () => { state.hold++; };
  await assert.rejects(api().createInvite(input), /HOLD_ADVANCED/);
  assert.deepEqual(state.sent, ['issueInvite']);
  const expected = { link: 'https://example.test/original', expiresAt: null };
  assert.deepEqual(await api().createInvite(input), expected);
  assert.deepEqual(await api().createInvite(input), expected);
  assert.deepEqual(state.sent, ['issueInvite', 'shareInvite']);
});

test('reconciles a pending approval accept receipt without joining and keeps withdrawJoinRequest unbound to room membership', async t => {
  const { api, state } = await fixture(t);
  const reqId = randomUUID();
  const pendingInput = { link: 'https://example.test/invite', clientId: reqId, mode: 'request' as const, note: 'hello' };
  state.lose = 'accept';
  await assert.rejects(api().acceptInvite(pendingInput), /RESPONSE_LOST/);
  state.lose = '';
  const reconciled = await api(new ChatOperationReceipts()).acceptInvite(pendingInput);
  assert.deepEqual(reconciled, { groupId: 'r', status: 'pending', requestId: 'req-1', expiresAt: '2026-12-31T00:00:00.000Z' });
  assert.equal(state.joins, 0);
  assert.deepEqual(state.sent, ['accept']);
  await assert.rejects(api(new ChatOperationReceipts()).acceptInvite({ ...pendingInput, note: 'changed' }), /OPERATION_CONFLICT/);

  const checkedRooms: Array<string | undefined> = [];
  const dir = mkdtempSync(join(tmpdir(), 'm8-withdraw-'));
  const gate = await acquireHostAdmission(dir, { async verifyRetirement() {}, async fenceDatabases() {} }, true);
  const life = new AbortController();
  t.after(() => { life.abort(); gate.release(); rmSync(dir, { recursive: true, force: true }); });
  const auth = {
    principal: 'realm:A', requestId: randomUUID(), receiptLifetime: life.signal,
    assertReadable(room?: string) { checkedRooms.push(room); if (room !== undefined) throw Error('ROOM_MEMBERSHIP_REQUIRED'); },
    assertWritable(room?: string) { checkedRooms.push(room); if (room !== undefined) throw Error('ROOM_MEMBERSHIP_REQUIRED'); },
  };
  const transport: ChatReceiptTransport = {
    async lookup() { return { state: 'absent' }; },
    commands() {
      return {
        issueInvite: async () => { throw Error('Unexpected'); },
        shareInvite: async () => { throw Error('Unexpected'); },
        accept: async () => { throw Error('Unexpected'); },
        revoke: async () => { throw Error('Unexpected'); },
        react: async () => { throw Error('Unexpected'); },
        manage: async () => ({}),
      };
    },
  };
  const ops = createChatRoomOperations(bindChatInviteReceipts(auth, transport) as unknown as ChatRoomPorts, auth, new ChatOperationReceipts());
  const withdrawn = await ops.manage({ groupId: randomUUID(), action: { type: 'withdrawJoinRequest' } });
  assert.deepEqual(withdrawn, {});
  assert.ok(checkedRooms.length > 0 && checkedRooms.every(room => room === undefined));
});
