import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configureImText } from '../../im/shared/imText';
import { createMainI18n } from '../../i18n';
import type { Schedule } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginChannelToolScope } from '../../im/shared/channelToolScope';
import { registerOfficialBoundTasks, registerScheduledOfficial, type ScheduledFeishuChannel } from '../../hook-control/taskCards';
import { FeishuApiError, type FeishuIM } from '@cindy/im';
import { RepeatedScheduledFeishuPermissionError } from '@cindy/maker-shared/feishu-card-setup';
import type { FeishuToolTransport } from '../../im/shared/channelToolScope';
import { attachPersonalCards, hasScheduledCardDelivery, runFeishuCard } from '../../im/feishu/personalCards';
import { bindFeishuCardInput, receiveTaskCard } from '../../im/feishu/taskCards';
import { authorizeSavedSchedule, beginScheduledFeishuDelivery, captureFeishuPlanOwner, confirmFeishuDelivery, createFeishuPermissionReminders, feishuDeliveryPreview, localFeishuDeliveryStatus, scheduledFeishuTarget } from '../feishuDelivery';
import { deliverySummary, readRunDeliveries } from '../feishuDeliveryStore';

let dir: string;
let ownerScope: string | undefined;
let runId = 'first';
let personal = false;
let personalBinding: string | null;
let groupName: string | undefined;
let online = true;
let planIds = ['plan'];
let detach: (() => void) | undefined;
const session = { id: 'task', instanceId: 'instance', getCurrentTurnOrigin: () => ({ kind: 'scheduler', runId }) };
vi.mock('../../im/shared/runtimePorts.js', () => ({ readImRuntimePorts: () => ({ maker: () => ({ getSession: () => session }) }) }));
vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => false, activeOwnerScopeKey: () => ownerScope ?? dir,
  ownerScopedUserDataPath: (part: string) => path.join(dir, part),
}));
const db = { client: { drizzle: { select: (columns: Record<string, unknown>) => {
  const rows = 'dir' in columns ? [{ status: 'active', dir: '/test', target: 'task', personal: personalBinding, revision: 1, updatedAt: 1 }]
    : 'nativeCreatedAt' in columns ? [{ source: 'feishu', nativeAppId: 'app', nativeLane: 'g/oc_group/omt_topic',
      nativeCreatedAt: 100, attachedAt: null, companionRoute: null }]
    : 'target' in columns ? [{ target: 'task' }] : 'name' in columns && groupName ? [{ name: groupName }] : 'status' in columns ? [{ status: 'active' }] : [];
  const query = { from: () => 'id' in columns ? Promise.resolve(planIds.map(id => ({ id }))) : query,
    leftJoin: () => query, where: () => query, orderBy: () => query, limit: () => Promise.resolve(rows) };
  return query;
} } } };
vi.mock('../../localDb/client/current.js', () => ({ getCurrentDbClientSnapshot: () => db }));
const schedule = { id: 'plan', name: '计划', targetSessionId: 'task', prompt: 'test' } as Schedule;
const route = { channel: 'official' as const, scopeId: 'app', respondent: 'owner', bindingId: 'binding',
  conversation: 'feishu:topic:app:group:thread:owner:g1', group: true, companion: null };
const card = { op: 'create' as const, operationId: 'one', card: { title: 'test' } };
const host = { sessionId: 'task', sessionInstanceId: 'instance' };
let generation = 1;
const send = vi.fn<ScheduledFeishuChannel['sendText']>();
const apply = vi.fn();
beforeEach(async () => {
  configureImText(createMainI18n(() => ['zh-CN']));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-scheduled-feishu-'));
  ownerScope = undefined;
  generation = 1; runId = 'first'; personal = false; personalBinding = null; groupName = '测试群'; online = true; planIds = ['plan'];
  send.mockReset().mockResolvedValue(undefined); apply.mockReset().mockResolvedValue(undefined);
  registerOfficialBoundTasks(id => !personal && id === 'task');
  registerScheduledOfficial(() => {
    if (!online) return;
    const boundAt = generation;
    const assertCurrent = () => { if (boundAt !== generation) throw new Error('CARD_ROUTE_CHANGED'); };
    return { route, assertCurrent, bindingGeneration: boundAt, sendText: send,
      caller: requestId => ({ route, requestId, assertCurrent, apply }) };
  });
});
afterEach(async () => { detach?.(); detach = undefined; await fs.rm(dir, { force: true, recursive: true }); });
const ownerTurn = (owner: boolean) => beginChannelToolScope({ ...host, scope: {
  channel: 'hook', hookSource: 'feishu', botId: 'connection', laneUserId: route.conversation, chatId: route.conversation,
  chatKind: 'group', requesterIsOwner: owner, companion: false,
} });
const begin = async () => (await beginScheduledFeishuDelivery(schedule, runId, new AbortController().signal, async () => schedule, scheduledFeishuTarget(schedule, null)!))!;

it('offers scheduled card guidance only for the registered run and session instance', async () => {
  expect(hasScheduledCardDelivery(host)).toBe(false);
  await expect(runFeishuCard(card, host)).rejects.toMatchObject({ message: 'CARD_SCOPE_UNAVAILABLE', cause: 'NO_SCHEDULED_FEISHU_TARGET' });
  const delivery = await begin();
  try {
    expect(hasScheduledCardDelivery(host)).toBe(true);
    expect(hasScheduledCardDelivery({ ...host, sessionInstanceId: 'stale' })).toBe(false);
    runId = 'another-run';
    expect(hasScheduledCardDelivery(host)).toBe(false);
  } finally { delivery.release(); }
});

it('reads local Feishu status without issuing a token, updating the grant or delivering', async () => {
  expect(await localFeishuDeliveryStatus({ ...schedule, targetSessionId: undefined })).toBeNull();
  expect(await localFeishuDeliveryStatus(schedule)).toBeNull();
  expect(await fs.readdir(dir)).toEqual([]);
  await authorizeSavedSchedule(schedule, 'desktop');
  const file = path.join(dir, 'scheduled-feishu-grants.json');
  const before = await fs.stat(file, { bigint: true });
  let canReply: (() => boolean) | undefined;
  expect(await localFeishuDeliveryStatus(schedule, check => { canReply = check; })).toEqual({ state: 'authorized' });
  expect(canReply?.()).toBe(true);
  generation++;
  expect(canReply).toThrow('CARD_ROUTE_CHANGED');
  expect(await localFeishuDeliveryStatus(schedule)).toBeNull();
  expect((await fs.stat(file, { bigint: true })).ctimeNs).toBe(before.ctimeNs);
  generation--;
  await fs.unlink(file);
  expect(canReply?.()).toBe(false);
  expect(send).not.toHaveBeenCalled();
  expect(apply).not.toHaveBeenCalled();
});

it('requires confirmation for an old plan, including after detach and rebind to the same conversation', async () => {
  const guest = ownerTurn(false);
  try { expect(captureFeishuPlanOwner(host)).toBeUndefined(); } finally { guest(); }
  const old = await begin();
  try {
    await expect(runFeishuCard(card, host)).rejects.toThrow('CARD_SCHEDULE_NEEDS_CONFIRMATION');
    await old.finish('desktop result');
  } finally { old.release(); }
  expect(send).not.toHaveBeenCalled();
  expect(readRunDeliveries()(runId)).toEqual({ text: 'CONFIRM', card: 'CONFIRM' });
  const view = await feishuDeliveryPreview(schedule);
  expect(view).toMatchObject({ state: 'confirm', name: expect.stringContaining('测试群') });
  await confirmFeishuDelivery(schedule, view!.token!);
  runId = 'second';
  const next = await begin();
  try {
    await expect(runFeishuCard(card, host)).resolves.toMatchObject({ revision: 1 });
    await expect(next.finish('新结果')).resolves.toBeUndefined();
  } finally { next.release(); }
  expect(apply.mock.calls[0][1]).toMatchObject({ op: 'create', requestId: expect.stringMatching(/^bound:/) });
  expect(send).toHaveBeenCalledExactlyOnceWith('新结果', 'schedule-second', expect.any(Function));
  runId = 'third';
  const rebind = await begin();
  generation++;
  await expect(rebind.finish('must stay local')).resolves.toContain('没有发到飞书');
  rebind.release();
  expect(send).toHaveBeenCalledTimes(1);
  expect(await feishuDeliveryPreview(schedule)).toMatchObject({ state: 'confirm' });
});

it.each([false, true])('reports an unresolvable official target only with a grant (grant=%s)', async granted => {
  if (granted) await authorizeSavedSchedule(schedule, 'desktop');
  personalBinding = 'personal-bot';
  const run = await begin();
  try {
    if (!granted) await expect.soft(runFeishuCard(card, host)).rejects.toThrow('CARD_SCHEDULE_NEEDS_CONFIRMATION');
    const result = await run.finish('desktop result');
    if (granted) {
      expect(result).toBe(deliverySummary({ text: 'CONNECTION' }));
      expect(readRunDeliveries()(runId)).toEqual({ text: 'CONNECTION' });
    } else {
      expect.soft(result).toBeUndefined();
      expect(readRunDeliveries()(runId)).toBeUndefined();
    }
    expect(send).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  } finally { run.release(); }
});

it.each([1, 1025])('delivers with newer run history (%i entries)', async count => {
  const file = path.join(dir, 'scheduled-feishu-runs.json');
  const entries = Array.from({ length: count }, (_, index) => ({
    key: createHash('sha256').update('older-' + index).digest('hex'),
    value: { text: count === 1 ? 'FUTURE_REASON_2' : 'sent' },
  }));
  await fs.writeFile(file, JSON.stringify({ entries }));
  await authorizeSavedSchedule(schedule, 'desktop');
  const run = await begin();
  try {
    await expect.soft(run.finish('result')).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledOnce();
    expect(readRunDeliveries()(runId)).toEqual({ text: 'sent' });
    const stored = JSON.parse(await fs.readFile(file, 'utf8')).entries;
    if (count === 1) {
      expect(stored[0]).toEqual(entries[0]);
      expect(deliverySummary(readRunDeliveries()('older-0')!)).toBe(deliverySummary({ text: 'FAILED' }));
    } else {
      expect(stored).toHaveLength(1024);
      expect(stored[0]).toEqual(entries[2]);
    }
  } finally { run.release(); }
});

it.each([
  ['```cindy-ui\n{"version":1,"seq":1,"op":"create","id":"result","kind":"heading","props":{"text":"完成"}}\n```\n\n[报告](/local/result.txt)', '### 完成\n\n报告'],
  ['```cindy', '部分内容未能显示。'],
])('delivers a readable final message to Feishu for %j', async (source, expected) => {
  await authorizeSavedSchedule(schedule, 'desktop');
  const run = await begin();
  try {
    await run.finish(source);
    expect(send).toHaveBeenCalledExactlyOnceWith(expected, 'schedule-' + runId, expect.any(Function));
    expect(readRunDeliveries()(runId)).toEqual({ text: 'sent' });
  } finally { run.release(); }
});

it('records a silent official run without sending its final text', async () => {
  await authorizeSavedSchedule(schedule, 'desktop');
  const run = await begin();
  try {
    await expect(run.finish('unpublished final', true)).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
    expect(deliverySummary(readRunDeliveries()(runId)!)).toContain('静默');
  } finally { run.release(); }
});

it.each([false, true])('retains an existing grant while the official channel reconnects (online=%s)', async reconnect => {
  groupName = undefined;
  const view = await feishuDeliveryPreview(schedule);
  expect(view?.name).toContain(schedule.name);
  await confirmFeishuDelivery(schedule, view!.token!);
  online = false;
  const run = await begin();
  try {
    online = reconnect;
    const result = await run.finish('final');
    if (reconnect) expect(result).toBeUndefined();
    else expect(result).toContain('连接');
    expect(readRunDeliveries()(runId)?.text).toBe(reconnect ? 'sent' : 'CONNECTION');
    expect(send).toHaveBeenCalledTimes(reconnect ? 1 : 0);
  } finally { run.release(); }
});

it.each([
  ['CARD_SCHEDULE_UNSUPPORTED', '不支持定时任务'], ['UNSUPPORTED', '不支持定时任务'], ['OUTCOME_UNKNOWN', '送达状态未知'],
  ['CARD_SEND_UNKNOWN', '送达状态未知'], ['INVALID_ARGS', '参数'], ['BINDING_MISMATCH', '绑定已变更'],
  ['BOUND_SCOPE_UNAVAILABLE', '对话已不可用'], ['NOT_CHAT_MEMBER', '查询群成员'], ['RATE_LIMITED', '太频繁'],
  ['IDEMPOTENCY_CONFLICT', '内容发生变化'], ['CARD_UNAVAILABLE', '送达状态未知'],
  ['CARD_GROUP_PERMISSION_MISSING_ORG_APP', '99991672'], ['CARD_GROUP_PERMISSION_MISSING_STORE_APP', '99991672'],
  ['FEISHU_99991672', '99991672'], ['FEISHU_300301', '300301'], ['CARD_PERMISSION_MISSING_ORG_APP', '企业自建机器人'],
])('keeps a card failure visible even when the final text arrives: %s', async (code, reason) => {
  const owner = ownerTurn(true);
  try { await captureFeishuPlanOwner(host)!(schedule); } finally { owner(); }
  const current = await begin();
  try {
    apply.mockRejectedValue(new Error(code));
    await expect(runFeishuCard(card, host)).rejects.toThrow(code);
    if (code === 'OUTCOME_UNKNOWN') {
      await expect(runFeishuCard({ ...card, operationId: 'another' }, host)).rejects.toThrow('CARD_DELIVERY_UNKNOWN');
    }
    const error = await current.finish('文字说明');
    const summary = deliverySummary(readRunDeliveries()(runId)!);
    expect(summary).toContain('文字已送达飞书');
    expect(summary).toContain(reason);
    if (code === 'CARD_SCHEDULE_UNSUPPORTED' || code === 'UNSUPPORTED') expect(error).toBeUndefined();
    else expect(error).toBe(summary);
    expect(send).toHaveBeenCalledTimes(1);
    expect(apply).toHaveBeenCalledTimes(1);
  } finally { current.release(); }
});

it.each([false, true])('settles a reconnected card operation independently (another failure=%s)', async anotherFailure => {
  await authorizeSavedSchedule(schedule, 'desktop');
  online = false;
  const run = await begin();
  try {
    if (anotherFailure) {
      await expect(runFeishuCard({ ...card, operationId: 'other' }, host)).rejects.toThrow('CARD_CONNECTION_UNAVAILABLE');
    }
    await expect(runFeishuCard(card, host)).rejects.toThrow('CARD_CONNECTION_UNAVAILABLE');
    online = true;
    await runFeishuCard(card, host);
    const error = await run.finish('final');
    expect(apply).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(1);
    const outcome = { card: anotherFailure ? 'CONNECTION' : 'sent', text: 'sent' } as const;
    expect.soft(readRunDeliveries()(runId)).toEqual(outcome);
    expect(error).toBe(anotherFailure ? deliverySummary(outcome) : undefined);
  } finally { run.release(); }
});

it.each(['OUTCOME_UNKNOWN', 'CARD_UNAVAILABLE'])('reuses the card and bound request after restart when create returns %s', async code => {
  await authorizeSavedSchedule(schedule, 'desktop');
  const first = await begin();
  apply.mockRejectedValueOnce(new Error(code));
  try { await expect(runFeishuCard(card, host)).rejects.toThrow(code); } finally { first.release(); }
  const resumed = await begin();
  try {
    await expect(runFeishuCard({ ...card, operationId: 'different' }, host)).rejects.toThrow('CARD_DELIVERY_UNKNOWN');
    await runFeishuCard(card, host);
    expect(apply.mock.calls[1][1]).toEqual(apply.mock.calls[0][1]);
    expect(readRunDeliveries()(runId)).toEqual({ card: 'sent' });
  } finally { resumed.release(); }
});

it.each([false, true])('bounds the grant ledger after confirmation (orphan present=%s)', async orphan => {
  const hash = (value: string) => createHash('sha256').update(value).digest('hex');
  const oldIds = Array.from({ length: 1024 }, (_, index) => 'old-' + index);
  planIds.push(...oldIds.filter((_, index) => !orphan || index !== 500));
  const entries = oldIds.map(id => ({ key: hash(id), value: { fingerprint: hash(id), generation: randomUUID() } }));
  const file = path.join(dir, 'scheduled-feishu-grants.json');
  await fs.writeFile(file, JSON.stringify({ entries }));
  const preview = await feishuDeliveryPreview(schedule);
  await confirmFeishuDelivery(schedule, preview!.token!);
  const stored = JSON.parse(await fs.readFile(file, 'utf8')).entries.map((entry: { key: string }) => entry.key);
  expect(stored).toHaveLength(1024);
  expect(stored).toContain(hash('plan'));
  expect(stored).not.toContain(hash(orphan ? 'old-500' : 'old-0'));
  expect(await feishuDeliveryPreview(schedule)).toMatchObject({ state: 'authorized' });
});

it('retains the card error when the run ledger becomes unreadable before completion', async () => {
  await authorizeSavedSchedule(schedule, 'desktop');
  const run = await begin();
  try {
    apply.mockImplementationOnce(async () => {
      await fs.writeFile(path.join(dir, 'scheduled-feishu-runs.json'), '{truncated');
      throw new Error('NOT_CHAT_MEMBER');
    });
    await expect(runFeishuCard(card, host)).rejects.toThrow('NOT_CHAT_MEMBER');
    await expect(run.finish('')).resolves.toContain('查询群成员');
  } finally { run.release(); }
});

it('preserves an unreadable grant file and leaves the scheduled result on the desktop', async () => {
  const file = path.join(dir, 'scheduled-feishu-grants.json');
  await fs.writeFile(file, '{truncated');
  await authorizeSavedSchedule(schedule, 'desktop');
  const view = await feishuDeliveryPreview(schedule);
  await expect(confirmFeishuDelivery(schedule, view!.token!)).rejects.toThrow();
  const current = await begin();
  try { await current.finish('result'); } finally { current.release(); }
  expect(send).not.toHaveBeenCalled();
  expect(await fs.readFile(file, 'utf8')).toBe('{truncated');
});


it.each([
  { replay: false, denySend: false },
  { replay: true, denySend: false },
  { replay: true, denySend: true },
])('distinguishes personal permissions from an earlier unresolved send (%j)', async ({ replay, denySend }) => {
  const appId = 'cli_0123456789abcdef';
  const candidates = ['im:chat:readonly', 'im:chat', 'im:chat.group_info:readonly', 'im:chat.members:read'];
  const refusal = new FeishuApiError({ code: 99991672, httpStatus: 400, msg: 'denied', missingPermissions: candidates });
  const native = vi.fn<FeishuToolTransport['callApi']>().mockRejectedValue(refusal);
  if (replay) {
    native.mockResolvedValueOnce({ data: { is_in_chat: true } })
      .mockResolvedValueOnce({ data: { card_id: 'entity' } })
      .mockRejectedValueOnce(new Error('CARD_SEND_UNKNOWN'));
    if (denySend) native.mockResolvedValueOnce({ data: { is_in_chat: true } });
  }
  personal = true;
  detach = attachPersonalCards({
    getBotAppId: () => appId, getCardSetupApp: () => ({ service: 'feishu', appId }),
    getOwnerOpenId: () => 'owner', getStatus: () => ({ kind: 'connected' }),
    cardBindingGeneration: () => 'generation', onStatusChange: () => () => {}, onTaskCardAction: () => () => {},
    callApi: native,
  } as unknown as FeishuIM, 'personal-test', undefined, id => id === 'task' ? 'g/group' : undefined);

  if (replay) {
    const first = await begin();
    try {
      await expect(runFeishuCard(card, host)).rejects.toThrow('CARD_SEND_UNKNOWN');
      expect(native).toHaveBeenLastCalledWith(expect.objectContaining({ method: 'POST', path: '/open-apis/im/v1/messages' }));
      expect(readRunDeliveries()(runId)).toMatchObject({ card: 'UNKNOWN', pending: expect.any(Object) });
    } finally { first.release(); }
    native.mockClear();
  }

  const current = await begin();
  try {
    if (replay) {
      await expect(runFeishuCard(card, host)).rejects.toThrow('CARD_DELIVERY_UNKNOWN');
      expect(readRunDeliveries()(runId)).toMatchObject({ card: 'UNKNOWN', pending: expect.any(Object) });
    } else {
      await expect(runFeishuCard(card, host)).rejects.toMatchObject({ message: 'FEISHU_99991672', service: 'feishu', appId, permissions: candidates });
      expect(readRunDeliveries()(runId)).toEqual({ card: 'FEISHU_99991672' });
      await expect(current.finish('result')).resolves.toContain('99991672');
    }
    expect(native).toHaveBeenNthCalledWith(1, { method: 'GET', path: '/open-apis/im/v1/chats/group/members/is_in_chat' });
    if (denySend) {
      expect(native).toHaveBeenCalledTimes(2);
      expect(native).toHaveBeenNthCalledWith(2, expect.objectContaining({ method: 'POST', path: '/open-apis/im/v1/messages' }));
    } else {
      expect(native).toHaveBeenCalledTimes(1);
    }
  } finally { current.release(); }
});

it('limits scheduled personal permission instructions per account, binding and error while recording every run', async () => {
  const appId = 'cli_0123456789abcdef';
  const groupError = 'FEISHU_99991672';
  const cardError = 'CARD_PERMISSION_MISSING_PERSONAL_APP';
  const groupCandidates = ['im:chat', 'im:chat.group_info:readonly', 'im:chat.members:read', 'im:chat:readonly'];
  let missingPermissions = ['cardkit:card:write'];
  let denied: 'group' | 'card' | null = 'card';
  const refusal = () => new FeishuApiError({ code: 99991672, httpStatus: 403, msg: 'Feishu permission denied', missingPermissions });
  const native = vi.fn<FeishuToolTransport['callApi']>(async ({ path }) => {
    if (path.endsWith('/is_in_chat')) {
      if (denied === 'group') throw refusal();
      return { data: { is_in_chat: true } };
    }
    if (path === '/open-apis/cardkit/v1/cards') {
      if (denied === 'card') throw refusal();
      return { data: { card_id: 'entity' } };
    }
    return { data: { message_id: 'sent', chat_id: 'oc_group' } };
  });
  personal = true;
  detach = attachPersonalCards({
    getBotAppId: () => appId, getCardSetupApp: () => ({ service: 'feishu', appId }),
    getOwnerOpenId: () => 'owner', getStatus: () => ({ kind: 'connected' }),
    cardBindingGeneration: () => String(generation), onStatusChange: () => () => {}, onTaskCardAction: () => () => {},
    callApi: native,
  } as unknown as FeishuIM, 'personal-test', undefined, id => id === 'task' ? 'g/oc_group' : undefined);

  let nextRun = 0;
  async function fire(expected: string, withSetup = true) {
    runId = `permission-${++nextRun}`;
    const delivery = await begin();
    try {
      const result = runFeishuCard(card, host);
      if (expected === 'sent') {
        await expect(result).resolves.toMatchObject({ revision: 1 });
      } else {
        await expect(result).rejects.toHaveProperty('message', expected);
        if (withSetup) await expect(result).rejects.toMatchObject({ service: 'feishu', appId, permissions: missingPermissions });
        else await expect(result).rejects.toBeInstanceOf(RepeatedScheduledFeishuPermissionError);
      }
      expect(readRunDeliveries()(runId)).toEqual({ card: expected });
    } finally { delivery.release(); }
  }

  await fire(cardError);
  missingPermissions = ['cardkit:card:write', 'im:message:send_as_bot'];
  await fire(cardError, false);
  missingPermissions = [];
  await fire(cardError, false);
  denied = 'group';
  missingPermissions = groupCandidates;
  await fire(groupError);
  missingPermissions = [];
  await fire(groupError, false);
  generation++;
  await fire(groupError);
  ownerScope = dir + '/other-account';
  await fire(groupError);
  denied = 'card';
  await fire(cardError);
  denied = null;
  await fire('sent');
  denied = 'group';
  await fire(groupError);
  denied = 'card';
  await fire(cardError);
});

it('reopens each scheduled permission reminder after its own 24-hour window', () => {
  const hour = 60 * 60 * 1000;
  let time = 0;
  const reminders = createFeishuPermissionReminders(() => time);
  const binding = 'app-binding';
  const cardError = 'CARD_PERMISSION_MISSING_PERSONAL_APP';
  const groupError = 'FEISHU_99991672';

  expect(reminders.isRepeat(binding, cardError)).toBe(false);
  time = 23 * hour;
  expect(reminders.isRepeat(binding, cardError)).toBe(true);
  expect(reminders.isRepeat(binding, groupError)).toBe(false);
  time = 24 * hour;
  expect(reminders.isRepeat(binding, cardError)).toBe(false);
  expect(reminders.isRepeat(binding, groupError)).toBe(true);
});

it('sends a desktop-bound plan to the personal topic and refuses to widen the target when the anchor disappears', async () => {
  const native = vi.fn<FeishuToolTransport['callApi']>(async args => {
    if (args.path.endsWith('/is_in_chat')) return { data: { is_in_chat: true } };
    if (args.path === '/open-apis/cardkit/v1/cards') return { data: { card_id: 'entity' } };
    return { data: { message_id: 'sent' } };
  });
  const resolveGroupTopicReplyAnchor = vi.fn<FeishuIM['resolveGroupTopicReplyAnchor']>(
    async (_lane, _assertCurrent, readBindingCreatedAt) =>
      (await readBindingCreatedAt?.()) === 100 ? 'om_anchor' : undefined,
  );
  personal = true;
  registerScheduledOfficial(() => undefined);
  detach = attachPersonalCards({
    getBotAppId: () => 'app', getOwnerOpenId: () => 'owner', getStatus: () => ({ kind: 'connected' }),
    cardBindingGeneration: () => 'generation', onStatusChange: () => () => {}, onTaskCardAction: () => () => {},
    callApi: native, resolveGroupTopicReplyAnchor,
  } as unknown as FeishuIM, 'personal-test', undefined, id => id === 'task' ? 'g/oc_group/omt_topic' : undefined);
  expect(await feishuDeliveryPreview(schedule)).toBeNull();
  const current = await begin();
  const topicCard = { ...card, card: { ...card.card, actions: [{ name: 'ack', label: 'OK', mode: 'repeat' as const }] } };
  const submit = vi.fn<Parameters<typeof bindFeishuCardInput>[0]>(async () => {});
  const unbind = bindFeishuCardInput(submit);
  try {
    const { cardId, revision } = await runFeishuCard(topicCard, host);
    expect(revision).toBe(1);
    await expect(current.finish('result')).resolves.toBeUndefined();
    await expect(receiveTaskCard({
      cardId, revision, action: 'ack', actorOpenId: 'owner', submissionId: 'click', fields: {},
    }, row => row.route.conversation === 'g/oc_group/omt_topic' && row.chatId === 'oc_group' && row.messageId === 'sent'))
      .resolves.toMatchObject({ status: 'accepted' });
    expect(submit.mock.calls.map(([sessionId]) => sessionId)).toEqual(['task']);
  } finally { current.release(); unbind(); }
  expect(resolveGroupTopicReplyAnchor).toHaveBeenCalledExactlyOnceWith('g/oc_group/omt_topic', expect.any(Function), expect.any(Function));
  const posts = native.mock.calls.map(([call]) => call).filter(call => call.path.endsWith('/reply'));
  expect(posts.map(call => call.data)).toMatchObject([
    { msg_type: 'interactive', reply_in_thread: true },
  ]);
  expect(posts.every(call => call.path === '/open-apis/im/v1/messages/om_anchor/reply')).toBe(true);
  runId = 'another';
  native.mockClear();
  resolveGroupTopicReplyAnchor.mockClear().mockResolvedValue(undefined);
  const missing = await begin();
  try {
    await expect(runFeishuCard(card, host)).rejects.toThrow('CARD_SCHEDULE_TOPIC_UNAVAILABLE');
    expect(await missing.finish('fallback')).toContain('原飞书对话已不可用');
    expect(readRunDeliveries()(runId)).toEqual({ card: 'BOUND_SCOPE_UNAVAILABLE' });
  } finally { missing.release(); }
  expect(resolveGroupTopicReplyAnchor).toHaveBeenCalledExactlyOnceWith('g/oc_group/omt_topic', expect.any(Function), expect.any(Function));
  expect(native).toHaveBeenCalledExactlyOnceWith({ method: 'GET', path: '/open-apis/im/v1/chats/oc_group/members/is_in_chat' });
});

it('skips registering scheduled Feishu run ownership when signal aborts before ownScheduledFeishuRun', async () => {
  const controller = new AbortController();
  controller.abort();
  const handle = await beginScheduledFeishuDelivery(
    schedule,
    'aborted-run',
    controller.signal,
    async () => schedule,
    'official',
  );
  expect(handle).toBeUndefined();
  runId = 'aborted-run';
  expect(hasScheduledCardDelivery(host)).toBe(false);
});
