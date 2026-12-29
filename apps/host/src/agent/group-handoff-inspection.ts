import { and, asc, desc, eq, isNull } from 'drizzle-orm';
import { chatGroupLaneRouteKey, type ChatLaneAccess } from '@cindy/maker-shared/botGroupChat';
import type { getDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { botGroupMessages, botGroupPlans, botGroupPlanSteps, botGroups, botSessionLinks, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { inspectImportedGroup } from '../../../desktop/src/main/maker-ipc/chatGroupHandoff.js';
import { chatMigrationReceipts } from '../../../desktop/src/main/maker-ipc/chatMigrationReceipts.js';
import type { ServerPlan } from '../../../desktop/src/main/maker-ipc/chatExecutionCore.js';
import { ChatResponseError } from '../../../desktop/src/main/maker-ipc/chatServerErrors.js';
import type { Actor, Snapshot } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { chatServerAutoContinueRooms, chatServerWorkspaces } from '../../../desktop/src/main/maker-ipc/chatServerWorkspaces.js';

type Db = ReturnType<typeof getDbClient>['drizzle'];
interface GroupHandoffContext {
  db: Db;
  endpoint: string;
  selfId: string;
  current(): boolean;
  get<T>(route: string): Promise<T>;
  actorId(localBotId: string): string | undefined;
}

function activeGroup(room: Snapshot['room']): boolean {
  return room.kind === 'group' && room.archived === false && !room.dissolved_at;
}

export function inspectHostGroupHistory(ctx: GroupHandoffContext, sourceId: string) {
  const { db } = ctx;
  return inspectImportedGroup(sourceId, {
    current: ctx.current,
    receipts: chatMigrationReceipts(ctx.endpoint, ctx.selfId, ctx.current),
    actorId: ctx.actorId,
    async source(groupId) {
      const [group] = await db.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, groupId));
      if (!group) return null;
      const [tail] = await db.select({ sequence: botGroupMessages.sequence }).from(botGroupMessages)
        .where(eq(botGroupMessages.groupId, groupId)).orderBy(desc(botGroupMessages.sequence)).limit(1);
      const rows = await db.select().from(botGroupPlans).where(eq(botGroupPlans.groupId, groupId)).orderBy(asc(botGroupPlans.id));
      const plans = await Promise.all(rows.map(async plan => ({
        id: plan.id, status: plan.status, currentStep: plan.currentStep,
        steps: await db.select().from(botGroupPlanSteps).where(eq(botGroupPlanSteps.planId, plan.id)).orderBy(asc(botGroupPlanSteps.position)),
      })));
      return { sequence: tail?.sequence ?? 0, plans };
    },
    async snapshot(room) {
      try {
        const data = await ctx.get<Snapshot>(`/conversations/${room}/snapshot`);
        return { id: data.room.id, archived: !activeGroup(data.room),
          joined: data.members.some(member => member.id === ctx.selfId && member.state === 'joined') };
      } catch (error) {
        if (error instanceof ChatResponseError && error.status === 404 && error.message === 'CONVERSATION_NOT_FOUND') return null;
        throw error;
      }
    },
    async cursor(room, group) {
      return (await ctx.get<{ sourceId: string | null }>(`/conversations/${room}/import?sourceId=${group}`)).sourceId;
    },
    plans: room => ctx.get<ServerPlan[]>(`/conversations/${room}/plans`),
    async planMessage(room, group, plan) {
      return (await ctx.get<{ messageId: string }>(`/conversations/${room}/import/plan-source?sourceId=${group}&planId=${encodeURIComponent(plan)}`)).messageId;
    },
  });
}

export async function inspectWaitingGroupSession(ctx: GroupHandoffContext, room: string, planId: string,
  original: { deviceId: string; botId: string; sessionId: string; access: ChatLaneAccess }) {
  if (!ctx.current()) return null;
  const indexed = chatServerAutoContinueRooms(ctx.endpoint, ctx.selfId, ctx.current);
  const workspaces = chatServerWorkspaces(ctx.endpoint, ctx.selfId, ctx.current);
  const started = () => {
    const ws = workspaces.readPrimary(room);
    return ws?.autoContinue === true && ws.startedHere?.includes(planId) && indexed.readPrimary().includes(room);
  };
  if (!started()) return null;
  const plans = await ctx.get<ServerPlan[]>(`/conversations/${room}/plans?ids=${encodeURIComponent(planId)}`);
  const plan = plans.find(p => p.id === planId);
  if (!ctx.current() || !plan || plan.kind !== 'work' || plan.creator_id !== ctx.selfId ||
      plan.status !== 'waiting' || plan.current_step === null) return null;
  const current = plan.steps[plan.current_step], next = plan.steps[plan.current_step + 1];
  if (current?.position !== plan.current_step || current.status !== 'done' || !next ||
      next.position !== current.position + 1 || next.status !== 'pending' || next.botId !== ctx.actorId(original.botId)) return null;
  if (original.access.mode !== 'owner' || original.access.maskOwnerId || original.access.guestPolicy || !original.deviceId) return null;
  const snapshot = await ctx.get<Snapshot>(`/conversations/${room}/snapshot`);
  if (!ctx.current() || snapshot.room.id !== room || !activeGroup(snapshot.room) ||
      !snapshot.members.some(member => member.id === ctx.selfId && member.state === 'joined')) return null;
  const member = snapshot.members.find(member => member.id === next.botId);
  if (member?.kind !== 'bot' || member.state !== 'joined' || member.ownerActorId !== ctx.selfId ||
      member.accessRevision !== original.access.revision) return null;
  const actors = await ctx.get<Actor[]>('/actors');
  if (!ctx.current() || !actors.some(actor => actor.id === next.botId && actor.kind === 'bot' &&
      actor.externalId === original.botId && !actor.disabled && actor.homeDeviceId === original.deviceId)) return null;
  const route = `${chatGroupLaneRouteKey(room, original.access)}:plan:${plan.id}`;
  const lanes = await ctx.db.select({ sessionId: sessions.id }).from(botSessionLinks)
    .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
    .where(and(eq(botSessionLinks.botId, original.botId), eq(botSessionLinks.role, 'group'),
      eq(botSessionLinks.routeKey, route), isNull(botSessionLinks.archivedAt), eq(sessions.source, 'bot'), eq(sessions.status, 'active'))).limit(2);
  return ctx.current() && started() && lanes.length === 1 && lanes[0]?.sessionId === original.sessionId
    ? original.sessionId : null;
}
