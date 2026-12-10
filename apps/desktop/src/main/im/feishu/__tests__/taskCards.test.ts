import { EventEmitter } from 'node:events';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, expect, it, vi } from 'vitest';
import { FeishuApiError, type FeishuIM } from '@cindy/im';
import { beginInteractionRoute } from '../../../maker-ipc/interactionRouter';
import { beginChannelToolScope } from '../../shared/channelToolScope';
import { attachPersonalCards, runFeishuCard } from '../personalCards';
import { prepareFeishuCardReply, createCardReplySender, createOfficialCardRequests } from '../../../hook-control/taskCards';
import { applyCardKit } from '../cardKit';
import { bindFeishuCardInput, operateTaskCard, receiveTaskCard, recoverPersonalTaskCards, type CardCaller, type CardInput } from '../taskCards';

let dir: string;
let sessionActive = true;
const events = new EventEmitter();
const liveSession = { getTurnGeneration: () => 1, onStatusChange: () => () => {},
  onEvent: (fn: () => void) => { events.on('event', fn); return () => { events.off('event', fn); }; },
  id: 'card-sender', instanceId: 'card-sender-instance', setInteractionListener() {} };
const cardWarning = vi.hoisted(() => vi.fn());
vi.mock('../../../logger.js', async importOriginal => {
  const logger = await importOriginal<typeof import('../../../logger.js')>();
  return { ...logger, createLogger: (scope: string) => {
    const scoped = logger.createLogger(scope);
    return scope === 'feishu-card-reply' ? { ...scoped, warn: cardWarning } : scoped;
  } };
});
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

it('waits out a task that is moving, and closes the card for good once it moved to another computer', async () => {
  const { cardId } = await operateTaskCard('moving-task', caller, { op: 'create', operationId: 'moved', card });
  const receipt = { cardId, revision: 1, actorOpenId: 'alice', action: 'refresh', fields: {}, submissionId: 'm1' };
  const movedAway = vi.fn(async () => {});
  const moving = bindFeishuCardInput(async () => { throw new Error('TASK_MOVING: this task is moving'); });
  await expect(receiveTaskCard(receipt, () => true, undefined, movedAway)).rejects.toThrow('TASK_MOVING');
  moving();
  const moved = bindFeishuCardInput(async () => { throw new Error('TASK_MOVED: this task now continues on "Studio"'); });
  try {
    expect(await receiveTaskCard(receipt, () => true, undefined, movedAway)).toEqual({ status: 'rejected', reason: 'revoked' });
    expect(movedAway).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ cardId, sessionId: 'moving-task' }));
    expect((await receiveTaskCard({ ...receipt, submissionId: 'm2' }, () => true)).reason).toBe('expired');
  } finally { moved(); }
});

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

function personalTransport(connected = false) {
  const send = vi.fn(async (_req: Parameters<FeishuIM['callApi']>[0]) => ({
    data: { card_id: 'entity', message_id: 'message', chat_id: 'oc_target' },
  }));
  const im = { getStatus: () => ({ kind: connected ? 'connected' : 'idle' }), onStatusChange: () => () => {}, onTaskCardAction: () => () => {},
    cardBindingGeneration: () => 'binding', getOwnerOpenId: () => 'ou_owner', getBotAppId: () => 'app', callApi: send } as unknown as FeishuIM;
  return { im, send };
}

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

it('preserves only official permission failures from a matching card result', async () => {
  const requests = createOfficialCardRequests();
  const req = { requestId: 'turn', operationId: 'operation', cardId: 'card', revision: 1, op: 'update' as const, card: {} };
  for (const error of ['CARD_PERMISSION_MISSING_ORG_APP', 'CARD_PERMISSION_MISSING_STORE_APP', 'FEISHU_99991672', 'FEISHU_300301', 'CARD_UNAVAILABLE', 'OUTCOME_UNKNOWN', 'CARD_SEND_UNKNOWN', 'private error text']) {
    const pending = requests.send(req, () => true);
    requests.result({ ...req, ok: false, error });
    await expect(pending).rejects.toThrow(['CARD_PERMISSION_MISSING_ORG_APP', 'CARD_PERMISSION_MISSING_STORE_APP', 'FEISHU_99991672'].includes(error) ? error : 'CARD_OPERATION_REJECTED');
    if (['OUTCOME_UNKNOWN', 'CARD_SEND_UNKNOWN', 'CARD_UNAVAILABLE'].includes(error)) {
      await expect(pending).rejects.toMatchObject({ message: 'CARD_OPERATION_REJECTED', cause: 'CARD_DELIVERY_UNKNOWN' });
    }
    expect(cardWarning).toHaveBeenLastCalledWith('Official Feishu card request failed', {
      op: 'update', operationSuffix: req.operationId.slice(-8),
      errorCode: error === 'private error text' ? 'UNRECOGNIZED_CODE' : error,
    });
  }
});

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

it('replies to a submitted personal topic card after the original scope ends', async () => {
  const { im, send } = personalTransport(true);
  const ctx = { sessionId: liveSession.id, sessionInstanceId: liveSession.instanceId };
  const detach = attachPersonalCards(im, undefined);
  const release = beginChannelToolScope({ ...ctx, scope: { channel: 'feishu', botId: 'app',
    chatId: 'oc_target', laneUserId: 'g/oc_target/omt_topic', chatKind: 'group', threadId: 'omt_topic',
    triggerMessageId: 'trigger', requesterIsOwner: false, respondent: 'alice', companion: false, im } });
  const received = vi.fn(async (id, clientId, text, _check, _companion, _guest, reply) => {
    expect(reply).toBeDefined();
    const start = await prepareFeishuCardReply(id, clientId, text, reply);
    start?.(liveSession);
  });
  const unbind = bindFeishuCardInput(received);
  try {
    const { cardId } = await runFeishuCard({ op: 'create', operationId: 'personal-follow-up', card }, ctx);
    release();
    const click = { cardId, action: 'refresh', actorOpenId: 'alice', revision: 1, submissionId: 'click', fields: {} };
    await receiveTaskCard(click, () => true);
    await receiveTaskCard(click, () => true);
    expect(received).toHaveBeenCalledTimes(1);
    send.mockClear();
    events.emit('event', { type: 'text', data: { text: 'answer', isFinal: true } });
    events.emit('event', { type: 'done', data: {} });
    await vi.waitFor(() => expect(send).toHaveBeenCalledTimes(1));
    expect(send.mock.calls[0]?.[0]).toMatchObject({ path: '/open-apis/im/v1/messages/message/reply',
      data: { msg_type: 'text', reply_in_thread: true, content: JSON.stringify({ text: 'answer' }) } });
  } finally { unbind(); release(); detach(); }
});

it.each(['personal', 'official'] as const)('keeps the previous revision usable after a confirmed %s update refusal', async channel => {
  let rejectUpdate = true;
  const requests = createOfficialCardRequests();
  const run: CardCaller = { ...caller, route: { ...route, channel }, async apply(_row, req) {
    if (req.op !== 'update' || !rejectUpdate) return;
    if (channel === 'personal') throw new FeishuApiError({ code: 300301, msg: 'invalid element' });
    const response = requests.send(req, () => true);
    requests.result({ ...req, ok: false, error: 'FEISHU_300301' });
    await response;
  } };
  const unbind = bindFeishuCardInput(async () => {});
  try {
    const { cardId } = await operateTaskCard('task', run, { op: 'create', operationId: 'refusal-' + channel, card });
    const update = { op: 'update' as const, operationId: 'invalid', cardId, revision: 2, card: { markdown: 'update' } };
    await expect(operateTaskCard('task', run, update)).rejects.toThrow();
    expect(await receiveTaskCard({ cardId, action: 'refresh', actorOpenId: 'alice', revision: 1,
      submissionId: 'click', fields: {} }, () => true)).toEqual({ status: 'accepted' });
    rejectUpdate = false;
    await expect(operateTaskCard('task', run, { ...update, operationId: 'corrected' })).resolves.toEqual({ cardId, revision: 2 });
  } finally { unbind(); }
});

it('retains the exact update for replay after an ambiguous official response', async () => {
  const requests = createOfficialCardRequests();
  let reason: string | undefined = 'OUTCOME_UNKNOWN';
  const run: CardCaller = { ...caller, route: { ...route, channel: 'official' }, async apply(_row, req) {
    if (req.op !== 'update') return;
    const response = requests.send(req, () => true);
    requests.result({ ...req, ok: !reason, ...(reason && { error: reason }) });
    await response;
  } };
  const { cardId } = await operateTaskCard('task', run, { op: 'create', operationId: 'uncertain-update', card });
  const update = { op: 'update' as const, operationId: 'edit', cardId, revision: 2, card };
  await expect(operateTaskCard('task', run, update)).rejects.toThrow('CARD_OPERATION_REJECTED');
  reason = 'FEISHU_300301';
  await expect(operateTaskCard('task', run, update)).rejects.toThrow('CARD_OPERATION_REJECTED');
  await expect(operateTaskCard('task', run, { ...update, operationId: 'other' })).rejects.toThrow('CARD_OPERATION_PENDING');
  reason = undefined;
  await expect(operateTaskCard('task', run, update)).resolves.toMatchObject({ revision: 2 });
});

it('normalizes whitelisted session button URLs before CardKit validation and still rejects disallowed links', async () => {
  const { im, send } = personalTransport();
  let shareBaseUrl: () => string | null = () => 'https://share.cindy.com.cn';
  Object.assign(im, { getShareBaseUrl: () => shareBaseUrl() });
  const ctx = { sessionId: liveSession.id, sessionInstanceId: liveSession.instanceId };
  const detach = attachPersonalCards(im, undefined);
  const run = async (withScope: boolean, input: CardInput) => {
    const release = withScope ? beginChannelToolScope({ ...ctx, scope: { channel: 'feishu', im,
      chatKind: 'direct', chatId: 'oc_target', laneUserId: 'ou_owner', threadId: '', triggerMessageId: 'message',
      botId: 'app', respondent: 'ou_owner', requesterIsOwner: true, companion: false } }) : undefined;
    try { return await runFeishuCard(input, ctx); }
    finally { release?.(); }
  };
  try {
    const created = await run(true, {
      op: 'create',
      operationId: 'session-link-button',
      card: {
        markdown: '查看 [任务](cindy://session/abc?device=mac-1)',
        links: [{ label: '打开会话', url: 'cindy://session/abc?device=mac-1' }],
      },
    });
    expect(created.revision).toBe(1);
    expect(JSON.stringify(send.mock.calls[0]?.[0]?.data)).toContain(
      'https://share.cindy.com.cn/open#session/abc?device=mac-1',
    );

    const updated = await run(false, {
      op: 'update',
      operationId: 'session-link-button-update',
      cardId: created.cardId,
      revision: 2,
      card: {
        links: [{ label: '定位消息', url: 'xdt-maker://session/abc?message=m1' }],
      },
    });
    expect(updated.revision).toBe(2);
    expect(JSON.stringify(send.mock.calls.at(-1)?.[0]?.data)).toContain(
      'https://share.cindy.com.cn/open#session/abc?message=m1',
    );

    send.mockClear();
    await expect(run(true, {
      op: 'create',
      operationId: 'disallowed-cindy-link',
      card: { links: [{ label: '设置', url: 'cindy://settings/im-bot' }] },
    })).rejects.toThrow('INVALID_CARD');
    await expect(run(true, {
      op: 'create',
      operationId: 'disallowed-js-link',
      card: { links: [{ label: '恶意', url: 'javascript:alert(1)' }] },
    })).rejects.toThrow('INVALID_CARD');
    shareBaseUrl = () => null;
    await expect(run(true, {
      op: 'create',
      operationId: 'no-share-base-link',
      card: { links: [{ label: '打开会话', url: 'cindy://session/abc' }] },
    })).rejects.toThrow('INVALID_CARD');
    expect(send).not.toHaveBeenCalled();
  } finally { detach(); }
});
