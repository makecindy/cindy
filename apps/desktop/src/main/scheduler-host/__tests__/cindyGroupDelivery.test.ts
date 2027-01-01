import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { Schedule } from '@cindy/maker-scheduler';
import type { BotGroupSummary } from '@cindy/maker-shared/botGroupChat';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMainI18n } from '../../i18n';
import { beginChannelToolScope, resetChannelToolScopeForTests } from '../../im/shared/channelToolScope';
import { configureImText } from '../../im/shared/imText';
import { withSharedGuestTurn } from '../../maker-host/sharedGuestTurnRegistry';
import type { GroupChatAgentService } from '../../maker-ipc/chatServerAgentTools';
import {
  authorizeSavedCindyGroupSchedule,
  beginScheduledCindyGroupDelivery,
  captureCindyGroupPlanOwner,
  cindyGroupDeliveryPreview,
  confirmCindyGroupDelivery,
  parseBotGroupRouteKey,
  projectCindyGroupDeliveryTargets,
  resolveScheduledCindyGroupRoute,
  scheduledCindyGroupTarget,
} from '../cindyGroupDelivery';
import { readGroupRunDeliveries, readGroupScheduleGrant } from '../cindyGroupDeliveryStore';
import { deliverySummary, saveRunDelivery } from '../feishuDeliveryStore';
import { FeishuScheduleStorage } from '../feishuScheduleStorage';
import { DrizzleScheduleStorage as SharedScheduleStorage } from '../storage';

const GROUP_ID = 'b84c8fd4-452e-4aaf-b7a0-4de23ced987b';
const THREAD_ID = '11111111-2222-4333-8444-555555555555';
const ASSISTANT_ACTOR_ID = '17a74a6f-60f7-48ca-abe2-2173c96645b7';
const BOT_ACTOR_ID = '1fccda9e-0410-446a-a243-beca116204ae';
const BOT_PROFILE_ID = 'bot_1796472922529_askcindy';

let dir: string;
let ownerEpoch = 1;
let boundaryPending = false;
let planRow: { revision: number; updatedAt: number; target: string | null; status?: Schedule['status'] } = {
  revision: 1,
  updatedAt: 100,
  target: 'group-session',
};
let botLinkRow: { botId: string; role: string; routeKey: string | null; botStatus: string; sessionStatus: string } | null = null;
let livePlanIds = ['plan-1'];

vi.mock('../../appSessionState.js', () => ({
  isAppSessionBoundaryPending: () => boundaryPending,
  activeOwnerScopeKey: () => `${dir}:${ownerEpoch}`,
  ownerScopedUserDataPath: (part: string) => path.join(dir, part),
}));

let activeDb: unknown;
function makeDbSnapshot() {
  return {
    client: {
      drizzle: {
        select: (columns: Record<string, unknown>) => {
          const query = {
            from: () => ('id' in columns ? Promise.resolve(livePlanIds.map(id => ({ id }))) : query),
            innerJoin: () => query,
            where: () => query,
            limit: () => {
              if ('routeKey' in columns) return Promise.resolve(botLinkRow ? [botLinkRow] : []);
              if ('revision' in columns) return Promise.resolve([planRow]);
              if ('botId' in columns) return Promise.resolve(botLinkRow ? [{ botId: botLinkRow.botId, botStatus: botLinkRow.botStatus }] : []);
              return Promise.resolve([]);
            },
          };
          return query;
        },
      },
    },
  };
}

vi.mock('../../localDb/client/current.js', () => ({
  getCurrentDbClientSnapshot: () => activeDb,
}));

const postScheduledGroupMessage = vi.fn<GroupChatAgentService['postScheduledGroupMessage']>();
const resolveGroupActorTarget = vi.fn<GroupChatAgentService['resolveGroupActorTarget']>();
const resolveSessionGroupBinding = vi.fn<GroupChatAgentService['resolveSessionGroupBinding']>();

function mockService(): GroupChatAgentService {
  return {
    defaultGroupForSession: () => undefined,
    resolveSessionGroupBinding,
    resolveScheduledAssistantBinding: async sessionId => resolveSessionGroupBinding(sessionId),
    resolveGroupActorTarget,
    postScheduledGroupMessage,
    listGroups: vi.fn(),
    getGroup: vi.fn(),
    searchMessages: vi.fn(),
    readMessages: vi.fn(),
    listThreads: vi.fn(),
    sendMessage: vi.fn(),
    replyThread: vi.fn(),
    setReaction: vi.fn(),
  };
}

const baseSchedule = (overrides: Partial<Schedule> = {}): Schedule =>
  ({
    id: 'plan-1',
    name: 'Cindy反馈交流 · 每日汇总',
    prompt: '汇总未处理反馈',
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'claude-code',
    workspaceKind: 'project',
    useWorktree: false,
    targetSessionId: 'group-session',
    notify: { desktop: true, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 100,
    scheduleRevision: 1,
    ...overrides,
  }) as Schedule;

beforeEach(async () => {
  configureImText(createMainI18n(() => ['zh-CN']));
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-scheduled-group-'));
  ownerEpoch = 1;
  boundaryPending = false;
  activeDb = makeDbSnapshot();
  planRow = { revision: 1, updatedAt: 100, target: 'group-session' };
  botLinkRow = null;
  livePlanIds = ['plan-1'];
  postScheduledGroupMessage.mockReset().mockResolvedValue({ messageId: 'msg-1', seq: '42' });
  resolveGroupActorTarget.mockReset().mockImplementation(async input => ({
    ok: true,
    groupId: input.groupId,
    groupName: 'Cindy反馈交流',
    ...(input.threadRootId ? { threadRootId: input.threadRootId } : {}),
    actorId: input.sender === 'bot' ? BOT_ACTOR_ID : ASSISTANT_ACTOR_ID,
    actorName: input.sender === 'bot' ? 'Ask Cindy' : 'Cindy',
    sender: input.sender,
    ...(input.botId ? { botId: input.botId } : {}),
  }));
  resolveSessionGroupBinding.mockReset().mockReturnValue(undefined);
});

afterEach(async () => {
  resetChannelToolScopeForTests();
  await fs.rm(dir, { force: true, recursive: true });
});

it('keeps the Feishu delivery summary and sleep catch-up note as readable run text', async () => {
  const note = 'Catch-up after sleep. Originally scheduled for 2026-12-14 14:05:00 UTC.';
  const row = { id: 'late-run', scheduleId: 'plan-1', status: 'success' as const, firedAt: 1,
    resultText: '原始结果\n\n' + note };
  const delivery = { text: 'sent' as const };
  await saveRunDelivery(row.id, delivery, () => {});
  const read = vi.spyOn(SharedScheduleStorage.prototype, 'listRuns').mockResolvedValue([row]);
  try {
    const storage = new FeishuScheduleStorage(() => ({}) as never, () => {});
    const [run] = await storage.listRuns(row.scheduleId);
    expect(run.resultText).toBe(deliverySummary(delivery) + '\n\n原始结果\n\n' + note);
  } finally { read.mockRestore(); }
});

describe('parseBotGroupRouteKey', () => {
  it('parses main group, thread, and access lane keys while ignoring plan/talk lanes', () => {
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}`)).toEqual({ groupId: GROUP_ID, threadRootId: null });
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:access:owner:1`)).toEqual({ groupId: GROUP_ID, threadRootId: null });
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:access:owner:1:thread:${THREAD_ID}`)).toEqual({
      groupId: GROUP_ID,
      threadRootId: THREAD_ID,
    });
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:access:tools:2:policy:ro:thread:${THREAD_ID}`)).toEqual({
      groupId: GROUP_ID,
      threadRootId: THREAD_ID,
    });
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:plan:abc`)).toBeNull();
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:talk:abc`)).toBeNull();
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:access:owner:1:plan:abc`)).toBeNull();
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:access:tools:1:policy:ro:talk:abc`)).toBeNull();
    expect(parseBotGroupRouteKey(`group:${GROUP_ID}:access:owner:1:personal-digest`)).toBeNull();
    expect(parseBotGroupRouteKey('im:feishu:123')).toBeNull();
  });
});

it('offers only groups with an advertised Cindy sender or a locally eligible companion', () => {
  const service = mockService();
  service.canPostAsGroupBuddy = actor => actor === BOT_ACTOR_ID;
  const group = (id: string, fields: Partial<BotGroupSummary> = {}) => ({ id, name: id, ...fields }) as BotGroupSummary;
  const buddy = { actorKind: 'bot', actorId: BOT_ACTOR_ID, botId: BOT_PROFILE_ID, status: 'active', name: 'Ask Cindy' };
  const members = [buddy] as BotGroupSummary['members'];

  expect(projectCindyGroupDeliveryTargets([
    group('old-server'),
    group('old-server-with-buddy', { members }),
    group('advertised', { supportsGroupAssistant: true }),
    group('enabled', { assistantEnabled: true }),
    group('disabled', { supportsGroupAssistant: true, assistantEnabled: false }),
    group('disabled-with-buddy', { supportsGroupAssistant: true, assistantEnabled: false, members }),
    group('not-homed-here', { members: [{ ...buddy, actorId: ASSISTANT_ACTOR_ID }] as BotGroupSummary['members'] }),
    group('direct', { conversationKind: 'direct', supportsGroupAssistant: true, members }),
  ], service)).toEqual([
    { id: 'old-server-with-buddy', name: 'old-server-with-buddy', assistantEnabled: false, eligibleBuddies: [{ botId: BOT_PROFILE_ID, name: 'Ask Cindy' }] },
    { id: 'advertised', name: 'advertised', assistantEnabled: true, eligibleBuddies: [] },
    { id: 'enabled', name: 'enabled', assistantEnabled: true, eligibleBuddies: [] },
    { id: 'disabled-with-buddy', name: 'disabled-with-buddy', assistantEnabled: false, eligibleBuddies: [{ botId: BOT_PROFILE_ID, name: 'Ask Cindy' }] },
  ]);
});

describe('scheduled Cindy group delivery', () => {
  it('requires confirmation for an existing bound @Cindy group session, then delivers as assistant after confirm', async () => {
    resolveSessionGroupBinding.mockReturnValue({ groupId: GROUP_ID, sender: 'assistant' });
    const schedule = baseSchedule({ recurring: false });
    const service = mockService();

    const preview = await cindyGroupDeliveryPreview(schedule, () => service);
    expect(preview).toMatchObject({ state: 'confirm', name: 'Cindy反馈交流', senderName: 'Cindy', sender: 'assistant' });

    const unconfirmed = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-unconfirmed',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    expect(await unconfirmed.finish('@Chris 每日汇总：剩 9 条')).toEqual({ needsConfirmation: true });
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
    expect(readGroupRunDeliveries()('run-unconfirmed')).toEqual({ text: 'CONFIRM' });

    await confirmCindyGroupDelivery(schedule, preview!.token!, () => service);
    expect(await cindyGroupDeliveryPreview(schedule, () => service)).toMatchObject({ state: 'authorized' });

    const authorized = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-ok',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    expect(await authorized.finish('@Chris 每日汇总：剩 9 条')).toBeUndefined();
    await authorized.finish('@Chris 每日汇总：剩 9 条');
    expect(postScheduledGroupMessage).toHaveBeenCalledTimes(1);
    expect(postScheduledGroupMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: GROUP_ID,
        actorId: ASSISTANT_ACTOR_ID,
        text: '@Chris 每日汇总：剩 9 条',
        operationId: 'schedule-group:run-ok',
      }),
    );
    expect(readGroupRunDeliveries()('run-ok')).toEqual({ text: 'sent' });
  });

  it('waits for the actor-scoped binding on cold startup before deciding whether to deliver', async () => {
    const schedule = baseSchedule();
    const service = mockService();
    let readBinding!: () => void;
    let releaseIdentity!: () => void;
    const readStarted = new Promise<void>(resolve => { readBinding = resolve; });
    const identityReady = new Promise<void>(resolve => { releaseIdentity = resolve; });
    const binding = { groupId: GROUP_ID, threadRootId: THREAD_ID, sender: 'assistant' } as const;
    resolveSessionGroupBinding.mockReturnValue(binding);
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);

    resolveSessionGroupBinding.mockReturnValue(undefined);
    service.resolveScheduledAssistantBinding = async sessionId => {
      readBinding();
      await identityReady;
      return resolveSessionGroupBinding(sessionId);
    };
    const probe = scheduledCindyGroupTarget(schedule, () => service);
    expect(await Promise.race([probe.then(() => 'skipped'), readStarted.then(() => 'waiting')])).toBe('waiting');
    resolveSessionGroupBinding.mockReturnValue(binding);
    releaseIdentity();
    expect(await probe).toMatchObject(binding);

    const run = await beginScheduledCindyGroupDelivery(
      schedule, 'run-cold', new AbortController().signal, async () => schedule, () => service,
    );
    await run.finish('每日汇总');
    expect(postScheduledGroupMessage).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({
      actorId: ASSISTANT_ACTOR_ID,
      threadRootId: THREAD_ID,
      operationId: 'schedule-group:run-cold',
    }));
    expect(readGroupRunDeliveries()('run-cold')).toEqual({ text: 'sent' });
  });

  it('resolves implicit companion group thread lanes and delivers with the companion actor', async () => {
    botLinkRow = {
      botId: BOT_PROFILE_ID,
      role: 'group',
      routeKey: `group:${GROUP_ID}:access:owner:1:thread:${THREAD_ID}`,
      botStatus: 'active',
      sessionStatus: 'active',
    };
    const schedule = baseSchedule();
    const service = mockService();

    const route = await resolveScheduledCindyGroupRoute(schedule, () => service);
    expect(route).toMatchObject({
      groupId: GROUP_ID,
      threadRootId: THREAD_ID,
      sender: 'bot',
      botId: BOT_PROFILE_ID,
      implicit: true,
    });

    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    const delivery = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-thread',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    expect(await delivery.finish('发布完成')).toBeUndefined();
    expect(postScheduledGroupMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: GROUP_ID,
        threadRootId: THREAD_ID,
        actorId: BOT_ACTOR_ID,
        text: '发布完成',
      }),
    );
  });

  it('supports explicit groupDelivery from a companion DM and only auto-grants owner-authored turns', async () => {
    const schedule = baseSchedule({
      targetSessionId: 'dm-ask-cindy',
      groupDelivery: {
        groupId: GROUP_ID,
        sender: 'bot',
        botId: BOT_PROFILE_ID,
        groupName: 'Cindy反馈交流',
      },
    });
    planRow = { revision: 1, updatedAt: 100, target: 'dm-ask-cindy' };
    const service = mockService();

    const nonOwner = captureCindyGroupPlanOwner(
      { sessionId: 'dm-ask-cindy', sessionInstanceId: 'inst-1' },
      {
        getService: () => service,
        getInputState: () => ({ ownerInput: false, key: 'k-non-owner', boundary: 'b1' }),
        getSessionInstanceId: () => 'inst-1',
      },
    );
    expect(nonOwner).toBeUndefined();

    const owner = captureCindyGroupPlanOwner(
      { sessionId: 'dm-ask-cindy', sessionInstanceId: 'inst-1' },
      {
        getService: () => service,
        getInputState: () => ({ ownerInput: true, key: 'k-owner', boundary: 'b1' }),
        getSessionInstanceId: () => 'inst-1',
      },
    );
    expect(owner).toBeDefined();
    expect(await owner!(schedule)).toBe('authorized');
    expect(readGroupScheduleGrant(schedule.id)).toBeDefined();

    const delivery = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-release',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    expect(await delivery.finish('Cindy v0.1.163 公开测试版来了！')).toBeUndefined();
    expect(postScheduledGroupMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: GROUP_ID,
        actorId: BOT_ACTOR_ID,
        text: 'Cindy v0.1.163 公开测试版来了！',
      }),
    );
  });

  it('requires confirmation when same-turn steer replaces input key mid-flight under the same boundary', async () => {
    const schedule = baseSchedule({
      id: 'plan-steer-key-replaced',
      targetSessionId: 'dm-ask-cindy',
      groupDelivery: undefined,
    });
    const service = mockService();
    let inputState: { ownerInput: boolean; accountScoped?: boolean; key: string; boundary: unknown } = {
      ownerInput: true,
      accountScoped: true,
      key: 'k-owner-initial',
      boundary: 'b1',
    };
    service.resolveScheduledAssistantBinding = async () => {
      inputState = {
        ownerInput: false,
        accountScoped: true,
        key: 'k-steered-handoff',
        boundary: 'b1',
      };
      return { groupId: GROUP_ID, sender: 'assistant' };
    };
    const authorize = captureCindyGroupPlanOwner(
      { sessionId: 'dm-ask-cindy', sessionInstanceId: 'inst-1' },
      {
        getService: () => service,
        getInputState: () => inputState,
        getSessionInstanceId: () => 'inst-1',
      },
    );
    expect(authorize).toBeDefined();
    expect(await authorize!(schedule)).toBe('confirm');
    expect(readGroupScheduleGrant(schedule.id)).toBeUndefined();
  });

  it('rejects group grant capture or persistence when a non-owner channel scope or shared guest turn is active', async () => {
    const schedule = baseSchedule({
      id: 'plan-guest-blocked',
      targetSessionId: 'dm-ask-cindy',
      groupDelivery: {
        groupId: GROUP_ID,
        sender: 'bot',
        botId: BOT_PROFILE_ID,
      },
    });
    const service = mockService();
    const releaseNonOwnerScope = beginChannelToolScope({
      sessionId: 'dm-ask-cindy',
      sessionInstanceId: 'inst-1',
      scope: {
        channel: 'discord',
        botId: BOT_PROFILE_ID,
        laneUserId: 'guest-user',
        chatId: 'chat-1',
        chatKind: 'group',
        requesterIsOwner: false,
        companion: true,
      },
    });
    try {
      expect(
        captureCindyGroupPlanOwner(
          { sessionId: 'dm-ask-cindy', sessionInstanceId: 'inst-1' },
          {
            getService: () => service,
            getInputState: () => ({ ownerInput: true, accountScoped: true, key: 'k-1', boundary: 'b1' }),
            getSessionInstanceId: () => 'inst-1',
          },
        ),
      ).toBeUndefined();
    } finally {
      releaseNonOwnerScope();
    }

    const authorizeBeforeMidFlightScope = captureCindyGroupPlanOwner(
      { sessionId: 'dm-ask-cindy', sessionInstanceId: 'inst-1' },
      {
        getService: () => service,
        getInputState: () => ({ ownerInput: false, accountScoped: true, key: 'k-self', boundary: 'b1' }),
        getSessionInstanceId: () => 'inst-1',
      },
    );
    expect(authorizeBeforeMidFlightScope).toBeDefined();
    const releaseMidFlightScope = beginChannelToolScope({
      sessionId: 'dm-ask-cindy',
      sessionInstanceId: 'inst-1',
      scope: {
        channel: 'discord',
        botId: BOT_PROFILE_ID,
        laneUserId: 'owner-user',
        chatId: 'chat-1',
        chatKind: 'direct',
        requesterIsOwner: true,
        companion: true,
      },
    });
    try {
      expect(await authorizeBeforeMidFlightScope!(schedule)).toBe('confirm');
      expect(readGroupScheduleGrant(schedule.id)).toBeUndefined();
    } finally {
      releaseMidFlightScope();
    }

    const authorizeBeforeGuest = captureCindyGroupPlanOwner(
      { sessionId: 'dm-ask-cindy', sessionInstanceId: 'inst-1' },
      {
        getService: () => service,
        getInputState: () => ({ ownerInput: true, accountScoped: true, key: 'k-owner', boundary: 'b1' }),
        getSessionInstanceId: () => 'inst-1',
      },
    );
    expect(authorizeBeforeGuest).toBeDefined();
    let releaseGuestTurn!: () => void;
    const guestTurnStarted = new Promise<void>(resolve => {
      releaseGuestTurn = resolve;
    });
    let guestDone!: () => void;
    const holdGuestTurn = new Promise<void>(resolve => {
      guestDone = resolve;
    });
    const tracked = withSharedGuestTurn(
      { id: 'dm-ask-cindy', instanceId: 'inst-1', getTurnGeneration: () => 1 },
      async opts => {
        await opts.afterTurnReserved?.();
        releaseGuestTurn();
        await holdGuestTurn;
        return { accepted: false, reason: 'cancelled-before-dispatch' };
      },
    )({});
    await guestTurnStarted;
    try {
      expect(await authorizeBeforeGuest!(schedule)).toBe('confirm');
      expect(readGroupScheduleGrant(schedule.id)).toBeUndefined();
    } finally {
      guestDone();
      await tracked;
    }
  });

  it('invalidates authorization when the schedule prompt changes after grant', async () => {
    const schedule = baseSchedule({
      groupDelivery: { groupId: GROUP_ID, sender: 'bot', botId: BOT_PROFILE_ID },
    });
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);

    const mutated = baseSchedule({
      prompt: '被篡改的 prompt',
      groupDelivery: { groupId: GROUP_ID, sender: 'bot', botId: BOT_PROFILE_ID },
    });
    const delivery = await beginScheduledCindyGroupDelivery(
      mutated,
      'run-tampered',
      new AbortController().signal,
      async () => mutated,
      () => service,
    );
    await delivery.finish('不应发出的消息');
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
    expect(readGroupRunDeliveries()('run-tampered')).toEqual({ text: 'CONFIRM' });
  });

  it.each(['cleared', 'paused', 'aborted'] as const)('denies the next transport attempt when delivery was %s', async action => {
    const schedule = baseSchedule({ groupDelivery: { groupId: GROUP_ID, sender: 'assistant' } });
    const service = mockService();
    const controller = new AbortController();
    let current = schedule;
    let attempts = 0;
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    postScheduledGroupMessage.mockImplementationOnce(async input => {
      const beforeAttempt = async () => {
        await input.beforeWrite?.();
        input.assertWriteCurrent?.();
        attempts++;
      };
      await beforeAttempt();
      if (action === 'cleared') {
        current = { ...schedule, groupDelivery: undefined, scheduleRevision: 2 };
        planRow = { ...planRow, revision: 2 };
      } else if (action === 'paused') {
        planRow = { ...planRow, status: 'paused', updatedAt: 101 };
      } else {
        controller.abort();
      }
      await beforeAttempt();
      return { messageId: 'unexpected-retry' };
    });
    const run = await beginScheduledCindyGroupDelivery(
      schedule, 'late-retry', controller.signal, async () => current, () => service,
    );
    await run.finish('每日汇总');
    expect(attempts).toBe(1);
    expect(readGroupRunDeliveries()('late-retry')).toEqual({ text: 'CONFIRM' });
  });

  it.each(['cleared', 'cleared before upgrade', 'switched to another group'] as const)('needs fresh consent when the same route is restored (%s)', async change => {
    const schedule = baseSchedule({ groupDelivery: { groupId: GROUP_ID, sender: 'assistant' } });
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    let stored = schedule;
    const get = vi.spyOn(SharedScheduleStorage.prototype, 'get').mockImplementation(async () => stored);
    const update = vi.spyOn(SharedScheduleStorage.prototype, 'update').mockImplementation(async (_id, patch) => {
      stored = { ...stored, ...patch, updatedAt: stored.updatedAt + 1 };
      return stored;
    });
    try {
      const storage = new FeishuScheduleStorage(() => ({}) as never, () => {});
      if (change === 'cleared before upgrade') {
        stored = { ...stored, groupDelivery: undefined };
      } else {
        await storage.update(schedule.id, {
          groupDelivery: change === 'cleared' ? undefined : { groupId: 'c0ffee00-452e-4aaf-b7a0-4de23ced987b', sender: 'assistant' },
        });
        expect(readGroupScheduleGrant(schedule.id)).toBeUndefined();
      }
      await storage.update(schedule.id, { groupDelivery: schedule.groupDelivery });
    } finally {
      get.mockRestore();
      update.mockRestore();
    }
    planRow = { revision: 1, updatedAt: stored.updatedAt, target: 'group-session' };
    const deliver = async (runId: string) => (await beginScheduledCindyGroupDelivery(
      stored, runId, new AbortController().signal, async () => stored, () => service,
    )).finish('每日汇总');
    await deliver('restored');
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
    expect(readGroupRunDeliveries()('restored')).toEqual({ text: 'CONFIRM' });
    await authorizeSavedCindyGroupSchedule(stored, 'desktop', () => service);
    await deliver('reconfirmed');
    expect(readGroupRunDeliveries()('reconfirmed')).toEqual({ text: 'sent' });
  });

  it('keeps sweeping orphan grants on later cleanup passes that delete nothing', async () => {
    const service = mockService();
    const ids = Array.from({ length: 20 }, (_, index) => `expired-${index}`);
    livePlanIds = ids;
    for (const id of ids) {
      await authorizeSavedCindyGroupSchedule(
        baseSchedule({ id, groupDelivery: { groupId: GROUP_ID, sender: 'assistant' } }), 'desktop', () => service,
      );
    }
    expect(ids.filter(id => readGroupScheduleGrant(id))).toHaveLength(20);
    livePlanIds = [];
    const prune = vi.spyOn(SharedScheduleStorage.prototype, 'pruneExpiredSchedules')
      .mockResolvedValueOnce(['expired-0']).mockResolvedValue([]);
    try {
      const storage = new FeishuScheduleStorage(() => ({}) as never, () => {});
      await storage.pruneExpiredSchedules(Date.now(), 100, []);
      expect(ids.filter(id => readGroupScheduleGrant(id))).toHaveLength(4);
      await storage.pruneExpiredSchedules(Date.now(), 100, []);
      expect(ids.filter(id => readGroupScheduleGrant(id))).toHaveLength(0);
    } finally {
      prune.mockRestore();
    }
  });

  it('refuses to turn delivery on while the grant ledger is unreadable', async () => {
    const stored = baseSchedule();
    await fs.writeFile(path.join(dir, 'scheduled-cindy-group-grants.json'), '{not json');
    const get = vi.spyOn(SharedScheduleStorage.prototype, 'get').mockResolvedValue(stored);
    const update = vi.spyOn(SharedScheduleStorage.prototype, 'update').mockResolvedValue(stored);
    try {
      const storage = new FeishuScheduleStorage(() => ({}) as never, () => {});
      await expect(storage.update(stored.id, { groupDelivery: { groupId: GROUP_ID, sender: 'assistant' } }))
        .rejects.toMatchObject({ code: 'UNREADABLE' });
      expect(update).not.toHaveBeenCalled();
    } finally {
      get.mockRestore();
      update.mockRestore();
    }
  });

  it.each([false, true])('preserves an explicit grant only for the host-created binding (edited: %s)', async edited => {
    const schedule = baseSchedule({
      targetSessionId: undefined,
      persistentSession: true,
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    const next = { ...schedule, targetSessionId: 'new-task', scheduleRevision: 2, updatedAt: 101,
      prompt: edited ? 'Unapproved new prompt' : schedule.prompt };
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    const delivery = await beginScheduledCindyGroupDelivery(
      schedule, 'first', new AbortController().signal, async () => next, () => service,
    );
    planRow = { revision: 2, updatedAt: 101, target: 'new-task' };
    await delivery.advanceHostScheduleUpdate(schedule, next);
    await delivery.finish('first result');
    const later = await beginScheduledCindyGroupDelivery(
      next, 'second', new AbortController().signal, async () => next, () => service,
    );
    await later.finish('second result');
    expect(readGroupRunDeliveries()('first')).toEqual({ text: edited ? 'CONFIRM' : 'sent' });
    expect(readGroupRunDeliveries()('second')).toEqual({ text: edited ? 'CONFIRM' : 'sent' });
    expect(postScheduledGroupMessage).toHaveBeenCalledTimes(edited ? 0 : 2);
  });

  it.each([false, true])('preserves an explicit grant only for host dialogue workspaceKind normalization (edited: %s)', async edited => {
    const schedule = baseSchedule({
      targetSessionId: undefined,
      workingDir: undefined,
      useWorktree: false,
      workspaceKind: 'project',
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    const next = {
      ...schedule,
      workspaceKind: 'dialogue' as const,
      scheduleRevision: 2,
      updatedAt: 101,
      prompt: edited ? 'Unapproved new prompt' : schedule.prompt,
    };
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    const delivery = await beginScheduledCindyGroupDelivery(
      schedule, 'dialogue-first', new AbortController().signal, async () => next, () => service,
    );
    planRow = { revision: 2, updatedAt: 101, target: null };
    await delivery.advanceHostScheduleUpdate(schedule, next);
    const firstOutcome = await delivery.finish('first result');
    const later = await beginScheduledCindyGroupDelivery(
      next, 'dialogue-second', new AbortController().signal, async () => next, () => service,
    );
    await later.finish('second result');
    expect(firstOutcome).toEqual(edited ? { needsConfirmation: true } : undefined);
    expect(readGroupRunDeliveries()('dialogue-first')).toEqual({ text: edited ? 'CONFIRM' : 'sent' });
    expect(readGroupRunDeliveries()('dialogue-second')).toEqual({ text: edited ? 'CONFIRM' : 'sent' });
    expect(postScheduledGroupMessage).toHaveBeenCalledTimes(edited ? 0 : 2);
  });

  it('rejects dialogue workspaceKind advancement when unauthorized, project-dir bound, or switching to project', async () => {
    const service = mockService();

    const unapproved = baseSchedule({
      targetSessionId: undefined,
      workingDir: undefined,
      workspaceKind: 'project',
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    const unapprovedNext = { ...unapproved, workspaceKind: 'dialogue' as const, updatedAt: 101 };
    const unapprovedDelivery = await beginScheduledCindyGroupDelivery(
      unapproved, 'unapproved-dialogue', new AbortController().signal, async () => unapprovedNext, () => service,
    );
    planRow = { revision: 1, updatedAt: 101, target: null };
    await unapprovedDelivery.advanceHostScheduleUpdate(unapproved, unapprovedNext);
    expect(await unapprovedDelivery.finish('blocked')).toEqual({ needsConfirmation: true });
    expect(readGroupScheduleGrant(unapproved.id)).toBeUndefined();

    const withDir = baseSchedule({
      id: 'sch-with-dir',
      targetSessionId: undefined,
      workingDir: '/repo',
      workspaceKind: 'project',
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    livePlanIds = ['sch-1', 'sch-with-dir', 'sch-reverse'];
    await authorizeSavedCindyGroupSchedule(withDir, 'desktop', () => service);
    const withDirNext = { ...withDir, workspaceKind: 'dialogue' as const, updatedAt: 102 };
    const withDirDelivery = await beginScheduledCindyGroupDelivery(
      withDir, 'with-dir-dialogue', new AbortController().signal, async () => withDirNext, () => service,
    );
    planRow = { revision: 1, updatedAt: 102, target: null };
    await withDirDelivery.advanceHostScheduleUpdate(withDir, withDirNext);
    expect(await withDirDelivery.finish('blocked')).toEqual({ needsConfirmation: true });

    const reverse = baseSchedule({
      id: 'sch-reverse',
      targetSessionId: undefined,
      workingDir: undefined,
      workspaceKind: 'dialogue',
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    await authorizeSavedCindyGroupSchedule(reverse, 'desktop', () => service);
    const reverseNext = { ...reverse, workspaceKind: 'project' as const, updatedAt: 103 };
    const reverseDelivery = await beginScheduledCindyGroupDelivery(
      reverse, 'reverse-dialogue', new AbortController().signal, async () => reverseNext, () => service,
    );
    planRow = { revision: 1, updatedAt: 103, target: null };
    await reverseDelivery.advanceHostScheduleUpdate(reverse, reverseNext);
    expect(await reverseDelivery.finish('blocked')).toEqual({ needsConfirmation: true });
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
  });

  it.each([true, false])('preserves grant on combined persistent unbind + dialogue normalization only when persistent (%s)', async persistentSession => {
    const schedule = baseSchedule({
      targetSessionId: 'old-task',
      persistentSession,
      workingDir: undefined,
      useWorktree: false,
      workspaceKind: 'project',
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    const next = {
      ...schedule,
      targetSessionId: undefined,
      workspaceKind: 'dialogue' as const,
      scheduleRevision: 2,
      updatedAt: 105,
    };
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    const delivery = await beginScheduledCindyGroupDelivery(
      schedule, 'combined-unbind', new AbortController().signal, async () => next, () => service,
    );
    planRow = { revision: 2, updatedAt: 105, target: null };
    await delivery.advanceHostScheduleUpdate(schedule, next);
    await delivery.finish('combined result');
    expect(readGroupRunDeliveries()('combined-unbind')).toEqual({ text: persistentSession ? 'sent' : 'CONFIRM' });
    expect(postScheduledGroupMessage).toHaveBeenCalledTimes(persistentSession ? 1 : 0);
  });

  it('skips posting on silent runs and NO_REPLY responses', async () => {
    const schedule = baseSchedule({
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);

    const silentDelivery = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-silent',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    expect(await silentDelivery.finish('不会发出的内容', true)).toBeUndefined();
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
    expect(readGroupRunDeliveries()('run-silent')).toEqual({ text: 'SILENT' });

    const noReplyDelivery = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-noreply',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    expect(await noReplyDelivery.finish('NO_REPLY', false)).toBeUndefined();
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
    expect(readGroupRunDeliveries()('run-noreply')).toEqual({ text: 'SILENT' });
  });

  it('blocks posting if the active account switches mid-run', async () => {
    const schedule = baseSchedule({
      groupDelivery: { groupId: GROUP_ID, sender: 'assistant' },
    });
    const service = mockService();
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);

    const delivery = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-switched',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    ownerEpoch = 2;
    activeDb = makeDbSnapshot();
    const err = await delivery.finish('账号已切走');
    expect(postScheduledGroupMessage).not.toHaveBeenCalled();
    expect(err).toBeTruthy();
  });

  it('forwards scheduled turn context for automatic group attachment uploads', async () => {
    const schedule = baseSchedule();
    const service = mockService();
    resolveSessionGroupBinding.mockReturnValue({ groupId: GROUP_ID, sender: 'assistant' });
    await authorizeSavedCindyGroupSchedule(schedule, 'desktop', () => service);
    const delivery = await beginScheduledCindyGroupDelivery(
      schedule,
      'run-with-turn',
      new AbortController().signal,
      async () => schedule,
      () => service,
    );
    const turn = {
      sessionId: 'group-session',
      workingDir: '/tmp/workspace',
      inputClientId: 'input-1',
      turnStartedAt: 123456,
    };
    expect(await delivery.finish('每日报告已生成', false, turn)).toBeUndefined();
    expect(postScheduledGroupMessage).toHaveBeenCalledWith(
      expect.objectContaining({
        groupId: GROUP_ID,
        actorId: ASSISTANT_ACTOR_ID,
        text: '每日报告已生成',
        operationId: 'schedule-group:run-with-turn',
        turn,
      }),
    );
  });
});
