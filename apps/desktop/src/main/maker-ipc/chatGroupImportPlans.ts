import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import type { getDbClient } from '../localDb/client/current.js';
import { botGroups, botGroupPlans, botGroupPlanSteps } from '../localDb/schema.js';
import type { ServerPlan } from './chatExecutionCore.js';
import type { Actor, Snapshot } from './chatServerGroupCore.js';
import type { ChatApi } from './chatServerMigration.js';
import type { chatServerWorkspaces } from './chatServerWorkspaces.js';

export async function importGroupPlans(source: string, room: string, {
  db, workspaces, isLegacyGroupFolder, actors, snapshot, api, managementActor,
}: {
  db: ReturnType<typeof getDbClient>['drizzle'];
  workspaces: () => ReturnType<typeof chatServerWorkspaces>;
  isLegacyGroupFolder?: (source: string, dir: string) => boolean;
  actors: () => Actor[];
  snapshot: (room: string) => Promise<Snapshot>;
  api: ChatApi;
  managementActor: (room: Snapshot) => string | undefined;
}) {
  const [group] = await db.select().from(botGroups).where(eq(botGroups.id, source)).limit(1);
  if (group && !workspaces().read(room)) workspaces().save(room, { projectDir: group.projectDir && !isLegacyGroupFolder?.(source, group.projectDir) ? group.projectDir : null, plans: {} });
  if (group?.organizerBotId) {
    const s = await snapshot(room);
    const organizerId = actors().find(a => a.externalId === group.organizerBotId)?.id;
    if (organizerId && !s.room.organizer_id) await api(`/conversations/${room}`, 'PATCH', { operationId: randomUUID(), expectedRevision: s.room.revision, organizerId }, managementActor(s));
  }
  const plans = await db.select().from(botGroupPlans).where(eq(botGroupPlans.groupId, source));
  for (const plan of plans) {
    const steps = await db.select().from(botGroupPlanSteps).where(eq(botGroupPlanSteps.planId, plan.id)).orderBy(asc(botGroupPlanSteps.position));
    const imported = await api<{ messageId: string }>(`/conversations/${room}/import/plan-source?sourceId=${source}&planId=${plan.id}`);
    const actorId = (bot: string) => { const a = actors().find(a => a.externalId === bot); if (!a) throw new Error('MEMBER_UNAVAILABLE'); return a.id; };
    const result = await api<ServerPlan>(`/conversations/${room}/plans`, 'POST', { operationId: `import-plan:${source}:${plan.id}`, sourceId: plan.id,
      sourceMessageId: imported.messageId, organizerId: actorId(plan.organizerBotId), request: plan.requestText,
      status: plan.status, currentStep: plan.currentStep,
      steps: steps.map(step => ({ botId: actorId(step.botId), task: step.task, status: step.status })) });
    const settings = workspaces().read(room) ?? { projectDir: null, plans: {} };
    if (plan.workDir && !settings.plans[result.id]) {
      settings.plans[result.id] = { workDir: plan.workDir, branch: plan.branch, ownerSessionId: null };
      workspaces().save(room, settings);
    }
  }
}
