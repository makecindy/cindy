import { and, eq } from 'drizzle-orm';
import type { GroupChatToolCallbacks, GroupToolOutcome } from '@cindy/mcps';
import type { MessageSourceGroup } from '@cindy/maker-shared/message-source';
import { tryGetDbClient } from '../localDb/client/current.js';
import { botSessionLinks, orcaTeams, orcaWorkers } from '../localDb/schema.js';
import { GroupToolDenial } from '../maker-ipc/botGroupToolAuthorizationCore.js';
import type { GroupChatAgentService } from '../maker-ipc/chatServerAgentTools.js';
import { assertTaskActionCurrent, TaskActionAuthorizationError } from '../maker-ipc/taskActionAuthorization.js';

export interface GroupLaneGrant {
  sourceGroup?: MessageSourceGroup;
  assertCurrent(): void;
}

export interface GroupChatToolCallbackDeps {
  getService(): GroupChatAgentService | null | undefined;
  withAccountDataAccess<T>(
    sessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
  /** Must verify live owner-action authority when a `botSessionLinks.role === 'group'` lane calls a group tool. */
  authorizeGroupLane?(sessionId: string, botId: string): Promise<GroupLaneGrant>;
  /** Returns active owner-mode `sourceGroup` for `@Cindy` or Bot group turns when live. */
  readLiveGroupSource?(sessionId: string): MessageSourceGroup | undefined;
}

function mapAccessError(error: unknown): GroupToolOutcome {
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

export function createGroupChatToolCallbacks(deps: GroupChatToolCallbackDeps): GroupChatToolCallbacks {
  async function resolveCallerAccess(
    callerSessionId: string | undefined,
    service: GroupChatAgentService,
  ): Promise<{ defaultGroupId?: string; assertGrantsCurrent(): void }> {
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

    const directLaneGroup = await checkSessionLink(callerSessionId);
    defaultGroupId =
      directLaneGroup ??
      deps.readLiveGroupSource?.(callerSessionId)?.groupId ??
      service.defaultGroupForSession(callerSessionId);

    // If caller is an active Orca worker, also honor its lead session's group boundary and default group.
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
    ) => Promise<GroupToolOutcome>,
  ): Promise<GroupToolOutcome> {
    try {
      return await deps.withAccountDataAccess(callerSessionId, async assertAccountCurrent => {
        if (isWrite) await assertTaskActionCurrent();
        const service = deps.getService();
        if (!service) {
          return {
            ok: false,
            errorCode: 'CHAT_UNAVAILABLE',
            message: '云端群聊服务尚未就绪或当前账号未登录。',
          };
        }
        const caller = await resolveCallerAccess(callerSessionId, service);
        const beforeWrite = async () => {
          await assertTaskActionCurrent();
          caller.assertGrantsCurrent();
          await assertAccountCurrent();
        };
        caller.assertGrantsCurrent();
        await assertAccountCurrent();
        const outcome = await run(service, caller.defaultGroupId, beforeWrite);
        if (!isWrite) {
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

    sendMessage: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite) =>
        service.sendMessage({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}), beforeWrite }),
      ),

    replyThread: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite) =>
        service.replyThread({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}), beforeWrite }),
      ),

    setReaction: ({ callerSessionId, ...rest }) =>
      execute(callerSessionId, true, (service, defaultGroupId, beforeWrite) =>
        service.setReaction({ ...rest, ...(defaultGroupId ? { defaultGroupId } : {}), beforeWrite }),
      ),
  };
}
