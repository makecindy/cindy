import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { FeishuApiError, type FeishuIM } from '@cindy/im';
import { beginInteractionRoute } from '../../../maker-ipc/interactionRouter';
import { beginChannelToolScope } from '../../shared/channelToolScope';
import { attachPersonalCards, runFeishuCard } from '../personalCards';
import { createCardReplySender, createOfficialCardRequests } from '../../../hook-control/taskCards';
import { applyCardKit } from '../cardKit';
import { bindFeishuCardInput, operateTaskCard, receiveTaskCard, recoverPersonalTaskCards, type CardCaller, type CardInput } from '../taskCards';

// feishu-cards-v1: legacy question tests have no durable routing or native entity mutations.
// Unit, isolated owner directory. One uncertain close or one duplicated click must never
// create another IM message or send the same input twice.
let dir: string;
let sessionActive = true;
const liveSession = { id: 'card-sender', instanceId: 'card-sender-instance', setInteractionListener() {} };
vi.mock('../../shared/runtimePorts.js', () => ({
  readImRuntimePorts: () => ({ maker: () => ({ getSession: () => liveSession }) }),
}));
vi.mock('../../shared/personalChannelStore.js', () => ({ personalFeishuCardGeneration: () => 0 }));
const database = { client: { drizzle: { select: () => ({ from: () => ({ where: () => ({
  limit: () => sessionActive ? [{ status: 'active' }] : [],
}) }) }) } } };
vi.mock('../../../appSessionState.js', () => ({ isAppSessionBoundaryPending: () => false, ownerScopedUserDataPath: () => dir }));
vi.mock('../../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => database }));

beforeAll(async () => { dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-card-test-')); });
afterAll(async () => { await fs.rm(dir, { recursive: true, force: true }); });
const route = { channel: 'personal' as const, scopeId: 'cli_test', bindingId: 'binding', respondent: 'alice',
  conversation: 'group/topic', group: true, companion: null };
const caller: CardCaller = { route, requestId: 'dispatch-a', assertCurrent() {}, apply: async () => {} };
const card = { forms: [{ name: 'booking', fields: [{ name: 'date', type: 'date' as const, required: true, label: 'Date' }] }],
  actions: [{ name: 'reserve', mode: 'once' as const, form: 'booking', label: 'Reserve' },
    { name: 'refresh', mode: 'repeat' as const, label: 'Refresh' }] };

it('closes the last stream text and attaches controls to the same message, replaying the same native ids after a lost reply', async () => {
  let loseReply = true;
  const api = vi.fn(async (req: Parameters<Parameters<typeof applyCardKit>[0]['callApi']>[0]) => {
    if (req.path.endsWith('/settings') && loseReply) { loseReply = false; throw new Error('timeout'); }
    return { code: 0, data: { card_id: 'entity', message_id: 'message', chat_id: 'room' } };
  });
  const run: CardCaller = { ...caller, apply: (state, req, save) => applyCardKit({ callApi: api }, { chatId: 'room' },
    state, req, save, () => {}, [], state.sequence) };
  const { cardId } = await operateTaskCard('task', run, { op: 'create', operationId: 'stream-open', streaming: true, card: {} });
  const close = { op: 'close' as const, operationId: 'close', cardId, revision: 2, text: 'Final' };
  await expect(operateTaskCard('task', run, close)).rejects.toThrow('timeout');
  await operateTaskCard('task', run, close);
  expect(api.mock.calls[2]).toEqual(api.mock.calls[4]);
  expect(api.mock.calls[3]).toEqual(api.mock.calls[5]);
  await operateTaskCard('task', run, { op: 'update', cardId, operationId: 'attach', revision: 3, card });
  expect(api.mock.calls.at(-1)?.[0]).toMatchObject({ path: '/open-apis/cardkit/v1/cards/entity', method: 'PUT' });
  expect(api.mock.calls.filter(([r]) => r.path === '/open-apis/im/v1/messages')).toHaveLength(1);
  await expect(operateTaskCard('task', run, { ...close, revision: 4 })).rejects.toThrow('INVALID_CARD_STREAM_STATE');
});

it('delivers only matching actors and valid named fields, distinguishes redelivery from the next press', async () => {
  const delivered: string[] = [];
  const unbind = bindFeishuCardInput(async (_id, input) => { delivered.push(input); });
  try {
    const { cardId } = await operateTaskCard('task', caller, { op: 'create', operationId: 'form', card });
    const e = { cardId, action: 'reserve', actorOpenId: 'alice', revision: 1, submissionId: 'event-a', fields: { date: '2028-02-29' } };
    const submit = (input: Parameters<typeof receiveTaskCard>[0]) => receiveTaskCard(input, () => true);
    expect((await submit({ ...e, action: '', formButton: 0, actorOpenId: 'bob' })).reason).toBe('revoked');
    expect((await submit({ ...e, fields: { date: '2027-02-29' } })).reason).toBe('invalid');
    expect((await submit({ ...e, action: '', formButton: 0, revision: 2 })).reason).toBe('invalid');
    expect((await submit({ ...e, action: '', formButton: 1 })).reason).toBe('invalid');
    expect((await submit({ ...e, action: '', formButton: 0 })).status).toBe('accepted');
    expect((await submit(e)).status).toBe('accepted');
    expect((await submit({ ...e, submissionId: 'second-submit' })).reason).toBe('invalid');
    for (const id of ['click1', 'click1', 'click2']) await submit({ ...e, action: 'refresh', fields: {}, submissionId: id });
    expect(delivered).toHaveLength(3);
    expect(new Set(delivered).size).toBe(3);
    expect((await receiveTaskCard(e, () => false)).reason).toBe('revoked');
    const now = vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 2 * 86400000);
    try { expect((await submit({ ...e, submissionId: 'late', action: '', formButton: 0 })).reason).toBe('expired'); }
    finally { now.mockRestore(); }
  } finally { unbind(); }
});

it('retains a received input until its task accepts it and reuses its durable id on recovery', async () => {
  const { cardId } = await operateTaskCard('original', caller, { op: 'create', operationId: 'recover', card });
  const receipt = { cardId, revision: 1, actorOpenId: 'alice', action: 'refresh', fields: {}, submissionId: 'one' };
  const attempts: string[] = [];
  const fail = bindFeishuCardInput(async (_id, clientId) => { attempts.push(clientId); throw new Error('disk offline'); });
  await expect(receiveTaskCard(receipt, () => true)).rejects.toThrow('disk offline');
  fail();
  const finish = bindFeishuCardInput(async (id, clientId, body) => {
    expect(id).toBe('original'); expect(JSON.parse(body)).toMatchObject({ type: 'feishu.card.submit', action: 'refresh' });
    attempts.push(clientId);
  });
  try {
    await recoverPersonalTaskCards(row => row.cardId === cardId, async () => {});
    expect(attempts).toHaveLength(2);
    expect(attempts[1]).toBe(attempts[0]);
    sessionActive = false;
    expect((await receiveTaskCard({ ...receipt, submissionId: 'next' }, () => true)).reason).toBe('target-gone');
  } finally { sessionActive = true; finish(); }
});

// Unit: recovery must visit both durable submissions even if the first target is offline.
it('recovers independent cards after a delivery failure in the same scan', async () => {
  const ids = new Set<string>();
  const offline = bindFeishuCardInput(async () => { throw new Error('offline'); });
  try {
    for (const operationId of ['recover-a', 'recover-b']) {
      const { cardId } = await operateTaskCard('original', caller, { op: 'create', operationId, card });
      ids.add(cardId);
      await expect(receiveTaskCard({ cardId, revision: 1, actorOpenId: 'alice', action: 'refresh',
        fields: {}, submissionId: operationId }, () => true)).rejects.toThrow('offline');
    }
  } finally { offline(); }
  let attempts = 0;
  const reconnect = bindFeishuCardInput(async () => {
    if (++attempts === 1) throw new Error('still offline');
  });
  try {
    const recover = () => recoverPersonalTaskCards(row => ids.has(row.cardId), async () => {});
    await expect(recover()).rejects.toThrow('CARD_RECOVERY_INCOMPLETE');
    expect(attempts).toBe(2);
    await recover();
    expect(attempts).toBe(3);
  } finally { reconnect(); }
});

function personalTransport() {
  const send = vi.fn(async (_req: Parameters<FeishuIM['callApi']>[0]) => ({
    data: { card_id: 'entity', message_id: 'message', chat_id: 'oc_target' },
  }));
  const im = { getStatus: () => ({ kind: 'idle' }), onStatusChange: () => () => {}, onTaskCardAction: () => () => {},
    cardBindingGeneration: () => 'binding', getOwnerOpenId: () => 'ou_owner', getBotAppId: () => 'app', callApi: send } as unknown as FeishuIM;
  return { im, send };
}

// Unit (#14439): two people can share a personal group task. Checking submissions alone
// missed edits from the second person's turn. Exercise the actual tool and its CardKit writes.
it('allows only the creator, the owner or the original task to edit a personal group card', async () => {
  const { im, send } = personalTransport();
  const ctx = { sessionId: liveSession.id, sessionInstanceId: liveSession.instanceId };
  const detach = attachPersonalCards(im, undefined);
  const run = async (speaker: string | null, input: CardInput) => {
    const release = speaker === null ? undefined : beginChannelToolScope({ ...ctx, scope: { channel: 'feishu', im,
      chatKind: 'group', chatId: 'oc_target', laneUserId: 'g/oc_target', threadId: '', triggerMessageId: 'message',
      botId: 'app', respondent: speaker, requesterIsOwner: speaker === im.getOwnerOpenId(), companion: false } });
    try { return await runFeishuCard(input, ctx); }
    finally { release?.(); }
  };
  try {
    const { cardId } = await run('alice', { op: 'create', operationId: 'group-card', streaming: true, card: {} });
    await expect(run(null, { op: 'create', operationId: 'after-turn', card })).rejects.toThrow('CARD_SCOPE_UNAVAILABLE');
    send.mockClear();
    const stream = { op: 'stream', operationId: 'chunk', cardId, revision: 2, text: 'Draft' } as const;
    const close = { op: 'close', operationId: 'finish', cardId, revision: 3, text: 'Final' } as const;
    await expect(run('bob', stream)).rejects.toThrow('CARD_SCOPE_UNAVAILABLE');
    expect(send).not.toHaveBeenCalled();
    await expect(run('alice', stream)).resolves.toMatchObject({ revision: 2 });
    await expect(run('bob', close)).rejects.toThrow('CARD_SCOPE_UNAVAILABLE');
    await expect(run('ou_owner', close)).resolves.toMatchObject({ revision: 3 });
    const update = { op: 'update', operationId: 'form', cardId, revision: 4, card } as const;
    await expect(run('bob', update)).rejects.toThrow('CARD_SCOPE_UNAVAILABLE');
    await expect(run(null, update)).resolves.toMatchObject({ revision: 4 });
    const unbind = bindFeishuCardInput(async () => {});
    try {
      const event = { cardId, revision: 4, action: 'refresh', submissionId: 'group-click', fields: {} };
      expect(await receiveTaskCard({ ...event, actorOpenId: 'bob' }, () => true)).toEqual({ status: 'rejected', reason: 'revoked' });
      expect(await receiveTaskCard({ ...event, actorOpenId: 'alice' }, () => true)).toEqual({ status: 'accepted' });
    } finally { unbind(); }

    const file = path.join(dir, cardId + '.json');
    const legacy = JSON.parse(await fs.readFile(file, 'utf8'));
    delete legacy.route.respondent;
    await fs.writeFile(file, JSON.stringify(legacy));
    const next = { ...update, operationId: 'legacy-edit', revision: 5 };
    await expect(run('alice', next)).rejects.toThrow('CARD_SCOPE_UNAVAILABLE');
    await expect(run('ou_owner', next)).resolves.toMatchObject({ revision: 5 });
    await expect(run(null, { ...next, operationId: 'resume', revision: 6 })).resolves.toMatchObject({ revision: 6 });
  } finally { detach(); }
});

// Unit, IM turn-flow. Earlier tests start after recipient selection. A personal channel
// without a tool scope or an adopted task without vendorOptions must never notify the owner.
it.each(['wecom', 'adopted-telegram', 'desktop', 'feishu'] as const)(
  'checks the actual destination before creating a card from %s', async origin => {
    const { im, send } = personalTransport();
    const ctx = { sessionId: liveSession.id, sessionInstanceId: liveSession.instanceId,
      ...(origin === 'wecom' || origin === 'feishu' ? { vendorOptions: { source: origin } } : {}) };
    const detach = attachPersonalCards(im, undefined);
    const lease = origin === 'adopted-telegram' ? beginInteractionRoute(liveSession, {
      route: { sessionId: ctx.sessionId, turnId: 'adopted', origin: { kind: 'hook', source: 'telegram' }, interactionSurface: 'headless' },
      handle: async () => { throw new Error('unexpected interaction'); },
    }) : undefined;
    const endScope = origin === 'feishu' ? beginChannelToolScope({ ...ctx, scope: {
      channel: 'feishu', botId: 'app', chatId: 'oc_group', laneUserId: 'g/oc_group', chatKind: 'group',
      threadId: '', triggerMessageId: 'trigger', requesterIsOwner: false, respondent: 'member', companion: false, im,
    } }) : undefined;
    try {
      const result = runFeishuCard({ op: 'create', operationId: origin, card: { title: 'Notice' } }, ctx);
      if (origin !== 'feishu') {
        await expect(result).rejects.toThrow('CARD_SCOPE_UNAVAILABLE');
        expect(send).not.toHaveBeenCalled();
      } else {
        await expect(result).resolves.toMatchObject({ revision: 1 });
        expect(send).toHaveBeenCalledWith(expect.objectContaining({ data: expect.objectContaining({
          receive_id: 'oc_group',
        }) }));
      }
    } finally { endScope?.(); lease?.release(); detach(); }
  },
);

// Unit: a matched negative official receipt previously discarded the actionable permission code.
it('preserves only official permission failures from a matching card result', async () => {
  const requests = createOfficialCardRequests();
  const req = { requestId: 'turn', operationId: 'operation', cardId: 'card', revision: 1, op: 'update' as const, card: {} };
  for (const error of ['CARD_PERMISSION_MISSING_ORG_APP', 'CARD_PERMISSION_MISSING_STORE_APP', 'FEISHU_99991672', 'OTHER']) {
    const pending = requests.send(req, () => true);
    requests.result({ ...req, ok: false, error });
    await expect(pending).rejects.toThrow(error === 'OTHER' ? 'CARD_OPERATION_REJECTED' : error);
  }
});

// Unit: a missing CardKit scope is actionable on entity writes, but never on the subsequent IM send.
it('reports a personal app permission hint only on a confirmed CardKit refusal', async () => {
  const req = { op: 'create' as const, operationId: 'op', requestId: 'turn', cardId: 'card', revision: 1, card: {}, expiresAt: 1 };
  for (const [state, missing, mapped] of [[{}, true, true], [{}, false, false], [{ entityId: 'entity' }, true, false]] as const) {
    const error = new FeishuApiError({ code: 99991672, msg: 'denied', missingCardWritePermission: missing });
    const operation = applyCardKit({ callApi: vi.fn().mockRejectedValue(error) }, { chatId: 'room' },
      state, req, async () => {}, () => {}, [], 1);
    if (mapped) await expect(operation).rejects.toThrow('CARD_PERMISSION_MISSING_PERSONAL_APP');
    else await expect(operation).rejects.toBe(error);
  }
});

// Official group main and topic lanes share the same prefix. Sending to the main chat
// for a topic submit discloses the reply outside its thread (F3, unit, actual gateway frame).
it.each([['oc_room', null], ['om_root', 'om_root']])('returns the final to its original group lane %s', async (root, threadId) => {
  const sender = createCardReplySender();
  const record = { route: { ...route, channel: 'official' as const, conversation: `feishu:topic:cli_test:oc_room:${root}:alice:g1` } };
  await sender.send(record, 'answer', 'input-key', frame => {
    if (frame.type !== 'tool.request') throw new Error('Expected outbound gateway request');
    expect(frame.payload).toMatchObject({ tool: 'im.send_message', args: {
      bindingId: 'binding', kind: 'group', chatId: 'oc_room', threadId, text: 'answer', idempotencyKey: 'input-key-0',
    } });
    sender.result({ replyTo: frame.payload.requestId, ok: true });
    return true;
  });
});
