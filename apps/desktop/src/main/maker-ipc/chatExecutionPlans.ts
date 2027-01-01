import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { canStopBotGroupPlan, canStopBotGroupWork } from '@cindy/maker-shared/botGroupChat';
import { chatGroupManagementActor } from '@cindy/maker-shared/botGroupPresentation';
import { noteUserTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import { createGroupRoundControls } from './groupRoundControlCore.js';
import type { ChatExecutionCorePorts, ServerPlan } from './chatExecutionCore.js';
import { ChatResponseError, chatErrorDiagnostic, retryableResponse } from './chatServerErrors.js';
import { chatId as id, type ChatRequest, type Member } from './chatServerGroupCore.js';

type PlanPorts = Pick<ChatExecutionCorePorts, 'actors' | 'changed' | 'current' | 'groupRoom' | 'hasPlanning'
  | 'recentSnapshot' | 'replacePlanIntent' | 'request' | 'selfId' | 'trackAutoContinueRoom' | 'workspaces'> & {
    projection: Pick<ChatExecutionCorePorts['projection'], 'isAssistant'>;
    runtime: Pick<ChatExecutionCorePorts['runtime'], 'log'>;
  };

export { discussionSource } from './groupRoundControlCore.js';


export function createChatExecutionPlans(
  ports: PlanPorts,
  cancelLocalRun: (executionId: string, epoch?: number) => Promise<void> | undefined,
) {
  const { request: api, changed, current, runtime: deps, workspaces } = ports;
  const { isAssistant } = ports.projection;

  function mayStopWork(members: Member[], botId: string, requesterId?: string) {
    const member = members.find(m => m.id === botId && m.kind === 'bot');
    return canStopBotGroupWork(member && { assistant: isAssistant(member), isOwned: member.ownerActorId === ports.selfId }, requesterId === ports.selfId);
  }
  async function actPlan(input: unknown, action: string) {
    const i = z.object({ groupId: id, planId: id, position: z.number().int().min(0).max(11).optional(),
      action: z.enum(['remove','reassign','skip']).optional(), botId: z.string().optional(), executionId: id.optional() }).parse(input);
    const room = await ports.groupRoom(i.groupId);
    await ports.replacePlanIntent(room);
    const plans = await api<ServerPlan[]>(`/conversations/${room}/plans?ids=${i.planId}`);
    const plan = plans.find(p => p.id === i.planId); if (!plan) throw new Error('PLAN_CLOSED');
    const botId = i.botId ? ports.actors.find(a => a.externalId === i.botId)?.id ?? id.parse(i.botId) : undefined;
    const serverAction = action === 'dismiss' && plan.status === 'waiting' ? 'stop' : i.action ?? action;
    const snapshot = await ports.recentSnapshot(room);
    if (serverAction === 'stop' && !canStopBotGroupPlan(plan, ports.selfId, (bot, requester) => mayStopWork(snapshot.members, bot, requester))) throw new Error('ROLE_REQUIRED');
    if (serverAction === 'skip') {
      const step = plan.steps.find(step => step.position === i.position);
      if (!step || !mayStopWork(snapshot.members, step.botId, plan.creator_id)) throw new Error('ROLE_REQUIRED');
    }
    if (['start', 'continue', 'retry'].includes(serverAction)) noteUserTokenRequest();
    const manager = plan.creator_id === ports.selfId ? undefined : chatGroupManagementActor(snapshot.members, ports.selfId);
    const asManager = manager === ports.selfId ? undefined : manager;
    await api(`/conversations/${room}/plans/${plan.id}`, 'POST', { operationId: randomUUID(), expectedRevision: plan.revision,
      action: serverAction, position: i.position, botId, ...(serverAction === 'skip' ? { executionId: i.executionId } : {}) }, asManager);
    changed(room); return { ok: true as const };
  }
  const autoContinueRuns = new Map<string, boolean>();
  function startedHere(plan: ServerPlan, workspace: ReturnType<ReturnType<ChatExecutionCorePorts['workspaces']>['read']>) {
    return plan.kind === 'work' && plan.creator_id === ports.selfId && workspace?.startedHere?.includes(plan.id) === true;
  }
  function markStartedHere(roomId: string, planId: string) {
    try {
      const settings = workspaces().read(roomId) ?? { projectDir: null, plans: {} };
      workspaces().save(roomId, { ...settings, startedHere: [...(settings.startedHere ?? []).filter(known => known !== planId), planId].slice(-50) });
      if (settings.autoContinue) ports.trackAutoContinueRoom?.(roomId, true);
    } catch (error) { deps.log?.warn('Group 分工 origin could not be saved', { groupId: roomId, ...chatErrorDiagnostic(error) }); }
  }
  const autoContinued = new Map<string, { revision: number; operationId: string } | null>();
  async function checkAutoContinue(roomId: string, workRequest?: ChatRequest) {
    if (!current()) return;
    if (!workspaces().read(roomId)?.autoContinue) { ports.trackAutoContinueRoom?.(roomId, false); return; }
    const request = workRequest ?? api;
    const plans = await request<ServerPlan[]>(`/conversations/${roomId}/plans`);
    if (workRequest && !current()) return;
    const workspace = workspaces().read(roomId);
    ports.trackAutoContinueRoom?.(roomId, workspace?.autoContinue === true && plans.some(plan =>
      startedHere(plan, workspace) && ['proposed', 'running', 'waiting'].includes(plan.status)));
    for (const plan of plans) {
      const at = plan.current_step ?? 0;
      if (!startedHere(plan, workspace) || plan.status !== 'waiting'
        || plan.steps[at]?.status !== 'done' || at + 1 >= plan.steps.length) continue;
      const key = `${plan.id}:${at}`;
      const previous = autoContinued.get(key);
      if (previous === null) continue;
      const operationId = previous?.revision === plan.revision ? previous.operationId : randomUUID();
      autoContinued.set(key, null);
      if (autoContinued.size > 1000) autoContinued.delete(autoContinued.keys().next().value!);
      try {
        if (!workspaces().read(roomId)?.autoContinue) { autoContinued.delete(key); return; }
        await request(`/conversations/${roomId}/plans/${plan.id}`, 'POST', { operationId, expectedRevision: plan.revision, action: 'continue' });
        changed(roomId);
      } catch (error) {
        if (!(error instanceof ChatResponseError) || retryableResponse(error)) {
          if (workRequest) autoContinued.set(key, { revision: plan.revision, operationId });
          else autoContinued.delete(key);
        }
        throw error;
      }
    }
  }
  function autoContinuePlans(roomId: string) {
    if (!current()) return;
    if (autoContinueRuns.has(roomId)) { autoContinueRuns.set(roomId, true); return; }
    autoContinueRuns.set(roomId, false);
    void (async () => {
      do {
        autoContinueRuns.set(roomId, false);
        await checkAutoContinue(roomId);
      } while (current() && autoContinueRuns.get(roomId));
    })().catch(error => {
      if (error instanceof ChatResponseError && [403, 404, 410].includes(error.status)) ports.trackAutoContinueRoom?.(roomId, false);
      deps.log?.warn('Group 分工 auto-continue failed', { groupId: roomId, ...chatErrorDiagnostic(error) });
    })
      .finally(() => autoContinueRuns.delete(roomId));
  }
  const { stopRound, continueRound } = createGroupRoundControls(ports, isAssistant, mayStopWork, actPlan, cancelLocalRun);

  return { actPlan, autoContinuePlans, checkAutoContinue, continueRound, markStartedHere, mayStopWork, startedHere, stopRound };
}
