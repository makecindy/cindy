import { and, eq, isNull } from 'drizzle-orm';
import type { GroupChatToolCallbacks, GroupToolOutcome } from '@cindy/mcps';
import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';
import { tryGetDbClient } from '../localDb/client/current.js';
import { botProfiles, botSessionLinks, orcaTeams, orcaWorkers } from '../localDb/schema.js';
import { GroupToolDenial } from '../maker-ipc/botGroupToolAuthorizationCore.js';
import type { GroupChatAgentService } from '../maker-ipc/chatServerAgentTools.js';
import type { GroupReplyFollowPort } from '../maker-ipc/groupReplyFollows.js';
import { assertTaskActionCurrent, TaskActionAuthorizationError } from '../maker-ipc/taskActionAuthorization.js';

export interface GroupLaneGrant {
  sourceGroup?: MessageSourceGroup;
  assertCurrent(): void;
}

export interface GroupChatToolCallbackDeps {
  getService(): GroupChatAgentService | null | undefined;
  withAccountDataAccess<T>(
    sessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>, assertCurrentSync?: () => void) => Promise<T>,
  ): Promise<T>;
  authorizeGroupLane?(sessionId: string, botId: string): Promise<GroupLaneGrant>;
  readLiveGroupSource?(sessionId: string): MessageSourceGroup | undefined;
  isSharedGuestCaller?(callerSessionId: string | undefined): boolean;
  canResolveGroupByName?(callerSessionId: string | undefined): boolean;
  replyFollows?: GroupReplyFollowPort;
}

class SharedGuestGroupAccessDeniedError extends Error {
  constructor() {
    super('共享访客无权访问宿主账号的群聊。');
  }
}

function mapAccessError(error: unknown): GroupToolOutcome {
  if (error instanceof SharedGuestGroupAccessDeniedError) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: error.message,
    };
  }
  if (error instanceof GroupToolDenial) {
    return {
      ok: false,
      errorCode: error.code,
      message: error.message,
    };
  }
  if (error instanceof TaskActionAuthorizationError) {
    return {
      ok: false,
      errorCode: error.code,
      message: error.reason ?? error.message,
    };
  }
  if (error instanceof Error) {
    if (error.message === 'Account changed' || error.message === 'OWNER_SCOPE_CHANGED') {
      return { ok: false, errorCode: 'OWNER_SCOPE_CHANGED', message: '当前登录账号已切换，请重试。' };
    }
    if (error.message === 'Account data is unavailable for this task') {
      return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前任务上下文无权访问账号群聊数据。' };
    }
    if (error.message === 'Account data caller unavailable') {
      return { ok: false, errorCode: 'CAPABILITY_NOT_AVAILABLE', message: '无法识别调用方任务身份。' };
    }
  }
  return {
    ok: false,
    errorCode: 'PERMISSION_DENIED',
    message: error instanceof Error ? error.message : '群聊访问校验未通过。',
  };
}

function startReplyFollow(
  follows: GroupReplyFollowPort,
  sessionId: string,
  sent: Extract<GroupToolOutcome, { ok: true }>,
): Record<string, unknown> {
  const text = (value: unknown) => (typeof value === 'string' && value ? value : undefined);
  const groupId = text(sent.group_id);
  const questionMessageId = text(sent.message_id);
  const askerActorId = text(sent.author_actor_id);
  if (!groupId || !questionMessageId || !askerActorId) {
    return { status: 'unavailable', message: '消息已发出，但回执缺少跟进所需的信息；不要重发，可稍后用 read_group_messages 查看回复。' };
  }
  try {
    const started = follows.start({
      sessionId,
      groupId,
      groupName: text(sent.group_name) ?? groupId,
      questionMessageId,
      askerActorId,
      seq: typeof sent.seq === 'string' && /^\d+$/.test(sent.seq) ? sent.seq : '0',
    });
    return { status: 'following', until: started.until, max_deliveries: started.maxDeliveries };
  } catch (error) {
    return {
      status: 'unavailable',
      message: '消息已发出，但未能开始跟进回复；不要重发，可稍后用 read_group_messages 查看回复。',
      ...(error instanceof Error ? { reason: error.message } : {}),
    };
  }
}

export function createGroupChatToolCallbacks(deps: GroupChatToolCallbackDeps): GroupChatToolCallbacks {
  async function resolveCallerAccess(
    callerSessionId: string | undefined,
    service: GroupChatAgentService,
    includeCallerBotId: boolean,
  ): Promise<{ defaultGroupId?: string; callerBotId?: string; assertGrantsCurrent(): void }> {
    if (!callerSessionId) {
      return { assertGrantsCurrent: () => undefined };
    }
    const db = tryGetDbClient();
    const guards: Array<() => void> = [];
    let defaultGroupId: string | undefined;

    const checkSessionLink = async (sessionId: string): Promise<string | undefined> => {
      if (!db) return undefined;
      const [link] = await db.drizzle
        .select({ botId: botSessionLinks.botId, role: botSessionLinks.role })
        .from(botSessionLinks)
        .where(eq(botSessionLinks.sessionId, sessionId))
        .limit(1);
      if (link?.role === 'group') {
        if (!deps.authorizeGroupLane) {
          throw new GroupToolDenial('Group lane authorization is unavailable.');
        }
        const grant = await deps.authorizeGroupLane(sessionId, link.botId);
        grant.assertCurrent();
        guards.push(() => grant.assertCurrent());
        return grant.sourceGroup?.groupId;
      }
      return undefined;
    };

    const resolveCallerBotId = async (sessionId: string | undefined): Promise<string | undefined> => {
      if (!includeCallerBotId || !sessionId || !db) return undefined;
      const [row] = await db.drizzle
        .select({ botId: botSessionLinks.botId, status: botProfiles.status })
        .from(botSessionLinks)
        .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.sessionId, sessionId), isNull(botSessionLinks.archivedAt)))
        .limit(1);
      return row && row.status === 'active' ? row.botId : undefined;
    };

    const directLaneGroup = await checkSessionLink(callerSessionId);
    const callerBotId = await resolveCallerBotId(callerSessionId);
    defaultGroupId =
      directLaneGroup ??
      deps.readLiveGroupSource?.(callerSessionId)?.groupId ??
      service.defaultGroupForSession(callerSessionId);

    if (db) {
      const [workerLead] = await db.drizzle
        .select({ leadSessionId: orcaTeams.leadSessionId })
        .from(orcaWorkers)
        .innerJoin(orcaTeams, eq(orcaTeams.id, orcaWorkers.teamId))
        .where(and(eq(orcaWorkers.sessionId, callerSessionId), eq(orcaTeams.status, 'active')))
        .limit(1);
      if (workerLead?.leadSessionId) {
        const leadLaneGroup = await checkSessionLink(workerLead.leadSessionId);
        if (!defaultGroupId) {
          defaultGroupId =
            leadLaneGroup ??
            deps.readLiveGroupSource?.(workerLead.leadSessionId)?.groupId ??
            service.defaultGroupForSession(workerLead.leadSessionId);
        }
      }
    }

    return {
      ...(defaultGroupId ? { defaultGroupId } : {}),
      ...(callerBotId ? { callerBotId } : {}),
      assertGrantsCurrent() {
        for (const check of guards) check();
      },
    };
  }

  async function execute(
    callerSessionId: string | undefined,
    isWrite: boolean,
    run: (
      service: GroupChatAgentService,
      defaultGroupId: string | undefined,
      beforeWrite: () => Promise<void>,
      callerBotId: string | undefined,
      beforeWriteSync: () => void,
    ) => Promise<GroupToolOutcome>,
    includeCallerBotId = false,
  ): Promise<GroupToolOutcome> {
    try {
      const assertNotSharedGuest = () => {
        if (deps.isSharedGuestCaller?.(callerSessionId)) {
          throw new SharedGuestGroupAccessDeniedError();
        }
      };
      assertNotSharedGuest();
      return await deps.withAccountDataAccess(callerSessionId, async (assertAccountCurrent, assertAccountCurrentSync) => {
        assertNotSharedGuest();
        if (isWrite) await assertTaskActionCurrent();
        const service = deps.getService();
        if (!service) {
          return {
            ok: false,
            errorCode: 'CHAT_UNAVAILABLE',
            message: '云端群聊服务尚未就绪或当前账号未登录。',
          };
        }
        const caller = await resolveCallerAccess(callerSessionId, service, includeCallerBotId);
        const beforeWriteSync = () => {
          assertNotSharedGuest();
          caller.assertGrantsCurrent();
          assertAccountCurrentSync?.();
        };
        const beforeWrite = async () => {
          assertNotSharedGuest();
          await assertTaskActionCurrent();
          caller.assertGrantsCurrent();
          await assertAccountCurrent();
        };
        assertNotSharedGuest();
        caller.assertGrantsCurrent();
        await assertAccountCurrent();
        const outcome = await run(service, caller.defaultGroupId, beforeWrite, caller.callerBotId, beforeWriteSync);
        if (!isWrite) {
          assertNotSharedGuest();
          caller.assertGrantsCurrent();
          await assertAccountCurrent();
        }
        return outcome;
      });
    } catch (error) {
      return mapAccessError(error);
    }
  }

  return {
    listGroups: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, service => service.listGroups(rest)),

    getGroup: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.getGroup({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    searchMessages: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.searchMessages({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    readMessages: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.readMessages({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    listThreads: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, false, (service, defaultGroupId) =>
        service.listThreads({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}) }),
      ),

    sendMessage: ({ callerSessionId, asTeammate, followReplies, ...rest }) =>
      execute(callerSessionId, true, async (service, defaultGroupId, beforeWrite, callerBotId, beforeWriteSync) => {
        if (asTeammate && (!callerSessionId || !callerBotId)) {
          return {
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法使用 as_teammate=true 以伙伴身份发消息。',
          };
        }
        const follows = followReplies ? deps.replyFollows : undefined;
        if (followReplies) {
          const refusal = !callerSessionId ? '无法识别调用方任务身份。'
            : !follows ? '当前环境不支持跟进群回复。'
            : await follows.refusal(callerSessionId);
          if (refusal) {
            return { ok: false, errorCode: 'FOLLOW_REPLIES_UNAVAILABLE', message: `${refusal} 消息未发送；可去掉 follow_replies 后再发。` };
          }
        }
        const sent = await service.sendMessage({
          ...rest,
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(asTeammate && callerBotId ? { asBotId: callerBotId } : {}),
          ...(deps.canResolveGroupByName ? { allowGroupNameLookup: deps.canResolveGroupByName(callerSessionId) } : {}),
          beforeWrite,
          beforeWriteSync,
        });
        if (!sent.ok || !follows || !callerSessionId) return sent;
        return { ...sent, follow_replies: startReplyFollow(follows, callerSessionId, sent) };
      }, asTeammate === true),

    replyThread: ({ callerSessionId, asTeammate, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite, callerBotId, beforeWriteSync) => {
        if (asTeammate && (!callerSessionId || !callerBotId)) {
          return Promise.resolve({
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法使用 as_teammate=true 以伙伴身份回复话题。',
          });
        }
        return service.replyThread({
          ...rest,
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(asTeammate && callerBotId ? { asBotId: callerBotId } : {}),
          ...(deps.canResolveGroupByName ? { allowGroupNameLookup: deps.canResolveGroupByName(callerSessionId) } : {}),
          beforeWrite,
          beforeWriteSync,
        });
      }, asTeammate === true),

    setReaction: ({ callerSessionId, asTeammate, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite, callerBotId, beforeWriteSync) => {
        if (asTeammate && (!callerSessionId || !callerBotId)) {
          return Promise.resolve({
            ok: false,
            errorCode: 'TEAMMATE_IDENTITY_UNAVAILABLE',
            message: '当前会话不属于已启用的伙伴，无法使用 as_teammate=true 以伙伴身份操作表情。',
          });
        }
        return service.setReaction({
          ...rest,
          ...(defaultGroupId ? { defaultGroupId } : {}),
          ...(asTeammate && callerBotId ? { asBotId: callerBotId } : {}),
          ...(deps.canResolveGroupByName ? { allowGroupNameLookup: deps.canResolveGroupByName(callerSessionId) } : {}),
          beforeWrite,
          beforeWriteSync,
        });
      }, asTeammate === true),
  };
}
