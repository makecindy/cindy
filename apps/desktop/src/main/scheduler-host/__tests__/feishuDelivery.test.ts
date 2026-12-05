import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { configureImText } from '../../im/shared/imText';
import { createMainI18n } from '../../i18n';
import type { Schedule } from '@cindy/maker-scheduler';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { beginChannelToolScope } from '../../im/shared/channelToolScope';
import { captureFeishuPlanOwner } from '../../im/feishu/scheduledCardTurn';
import { registerScheduledOfficial, type ScheduledFeishuChannel } from '../../hook-control/taskCards';
import type { FeishuIM } from '@cindy/im';
import type { FeishuToolTransport } from '../../im/shared/channelToolScope';
import { attachPersonalCards, runFeishuCard } from '../../im/feishu/personalCards';
import { authorizeSavedSchedule, beginScheduledFeishuDelivery, confirmFeishuDelivery, feishuDeliveryPreview } from '../feishuDelivery';
import { deliverySummary, readRunDeliveries } from '../feishuDeliveryStore';

// Unit: the bound runner and the model's real card entry share the same persistent grant.
// A legacy plan or one intervening rebind must never put a single message on the wire.
let dir: string;
let runId = 'first';
let personal = false;
let detach: (() => void) | undefined;
const session = { id: 'task', instanceId: 'instance', getCurrentTurnOrigin: () => ({ kind: 'scheduler', runId }) };
vi.mock('../../im/shared/runtimePorts.js', () => ({ readImRuntimePorts: () => ({ maker: () => ({ getSession: () => session }) }) }));
vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => false, activeOwnerScopeKey: () => dir,
  ownerScopedUserDataPath: (part: string) => path.join(dir, part),
}));
const db = { client: { drizzle: { select: (columns: Record<string, unknown>) => {
  const rows = 'source' in columns ? [{ status: 'active', source: 'feishu', dir: '/test', ...(personal ? { appId: 'app', lane: 'g/group/topic' } : {}) }]
    : 'name' in columns ? [{ name: '测试群' }] : 'status' in columns ? [{ status: 'active' }] : [];
  const query = { from: () => query, leftJoin: () => query, where: () => query, orderBy: () => query, limit: () => Promise.resolve(rows) };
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
  generation = 1; runId = 'first'; personal = false;
  send.mockReset().mockResolvedValue(undefined); apply.mockReset().mockResolvedValue(undefined);
  registerScheduledOfficial(() => ({ route, bindingGeneration: generation, sendText: send,
    caller: requestId => ({ route, requestId, assertCurrent() {}, apply }) }));
});
afterEach(async () => { detach?.(); detach = undefined; await fs.rm(dir, { force: true, recursive: true }); });
const ownerTurn = (owner: boolean) => beginChannelToolScope({ ...host, scope: {
  channel: 'hook', hookSource: 'feishu', botId: 'connection', laneUserId: route.conversation, chatId: route.conversation,
  chatKind: 'group', requesterIsOwner: owner, companion: false,
} });
const begin = async () => (await beginScheduledFeishuDelivery(schedule, runId, new AbortController().signal, async () => schedule))!;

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

// Unit, #15755: exercise the real card and run completion entries. An unsupported card
// with acknowledged text used to fail the run; permission and uncertain outcomes still must.
it.each([
  ['CARD_SCHEDULE_UNSUPPORTED', '不支持定时任务'], ['UNSUPPORTED', '不支持定时任务'], ['OUTCOME_UNKNOWN', '送达状态未知'],
  ['CARD_SEND_UNKNOWN', '送达状态未知'], ['INVALID_ARGS', '参数'], ['BINDING_MISMATCH', '绑定已变更'],
  ['BOUND_SCOPE_UNAVAILABLE', '对话已不可用'], ['NOT_CHAT_MEMBER', '查询群成员'], ['RATE_LIMITED', '太频繁'],
  ['IDEMPOTENCY_CONFLICT', '内容发生变化'], ['CARD_UNAVAILABLE', '无法发送'],
  ['FEISHU_300301', '300301'], ['CARD_PERMISSION_MISSING_ORG_APP', '企业自建机器人'],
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

it('reuses both the card and its bound request after an uncertain send across runner restart', async () => {
  await authorizeSavedSchedule(schedule, 'desktop');
  const first = await begin();
  apply.mockRejectedValueOnce(new Error('OUTCOME_UNKNOWN'));
  try { await expect(runFeishuCard(card, host)).rejects.toThrow('OUTCOME_UNKNOWN'); } finally { first.release(); }
  const resumed = await begin();
  try {
    await expect(runFeishuCard({ ...card, operationId: 'different' }, host)).rejects.toThrow('CARD_DELIVERY_UNKNOWN');
    await runFeishuCard(card, host);
    expect(apply.mock.calls[1][1]).toEqual(apply.mock.calls[0][1]);
    expect(readRunDeliveries()(runId)).toEqual({ card: 'sent' });
  } finally { resumed.release(); }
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


it('sends a desktop-bound plan to the personal topic and refuses to widen the target when the anchor disappears', async () => {
  // The native Feishu API is the boundary. A thread container cannot be passed as a reply message ID.
  const native = vi.fn<FeishuToolTransport['callApi']>(async args => {
    if (args.path.endsWith('/is_in_chat')) return { data: { is_in_chat: true } };
    if (args.method === 'GET') return { data: { items: [{ message_id: 'anchor', chat_id: 'group', thread_id: 'topic' }] } };
    if (args.path === '/open-apis/cardkit/v1/cards') return { data: { card_id: 'entity' } };
    return { data: { message_id: 'sent' } };
  });
  personal = true;
  registerScheduledOfficial(() => undefined);
  detach = attachPersonalCards({
    getBotAppId: () => 'app', getOwnerOpenId: () => 'owner', getStatus: () => ({ kind: 'connected' }),
    cardBindingGeneration: () => 'generation', onStatusChange: () => () => {}, onTaskCardAction: () => () => {},
    callApi: native,
  } as unknown as FeishuIM, 'personal-test');
  await authorizeSavedSchedule(schedule, 'desktop');
  const current = await begin();
  try {
    await expect(runFeishuCard(card, host)).resolves.toMatchObject({ revision: 1 });
    await expect(current.finish('result')).resolves.toBeUndefined();
  } finally { current.release(); }
  const posts = native.mock.calls.map(([call]) => call).filter(call => call.path.endsWith('/reply'));
  expect(posts.map(call => call.data)).toMatchObject([
    { msg_type: 'interactive', reply_in_thread: true }, { msg_type: 'text', reply_in_thread: true },
  ]);
  expect(posts.every(call => call.path === '/open-apis/im/v1/messages/anchor/reply')).toBe(true);
  runId = 'another';
  native.mockClear().mockResolvedValue({ data: { items: [] } });
  const missing = await begin();
  try { expect(await missing.finish('must stay local')).toContain('没有发到飞书'); } finally { missing.release(); }
  expect(native.mock.calls.map(([call]) => call.method)).toEqual(['GET']);
});
