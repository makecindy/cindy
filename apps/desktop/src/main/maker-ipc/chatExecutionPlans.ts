import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { botGroupStopRunEpoch, canStopBotGroupPlan, canStopBotGroupWork } from '@cindy/maker-shared/botGroupChat';
import { chatGroupManagementActor } from '@cindy/maker-shared/botGroupPresentation';
import { readBotGroupThreadShareCard } from '../../shared/botGroupChat.js';
import type { ChatExecutionCorePorts, RoomExecution, ServerPlan } from './chatExecutionCore.js';
import { ordinaryExecution } from './chatExecutionRequests.js';
import { ChatResponseError, chatErrorDiagnostic, retryableResponse } from './chatServerErrors.js';
import { chatId as id, type ChatRequest, type Member, type Message } from './chatServerGroupCore.js';

type PlanPorts = Pick<ChatExecutionCorePorts, 'actors' | 'changed' | 'current' | 'groupRoom' | 'hasPlanning'
  | 'onManualContinue' | 'projection' | 'recentSnapshot' | 'replacePlanIntent' | 'request' | 'runtime' | 'selfId' | 'trackAutoContinueRoom' | 'workspaces'>;

export const discussionSource = (m: Message) => !m.deleted && m.origin !== 'system' && m.author.kind === 'human'
  && !m.content.some(b => b.namespace === 'cindy.plan') && !readBotGroupThreadShareCard(m);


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
  async function stopRound(roomId: unknown, scopeInput?: unknown) {
    if (scopeInput === 'all') throw new Error('ROLE_REQUIRED');
    const room = await ports.groupRoom(id.parse(roomId));
    const hadPlanning = ports.hasPlanning(room);
    await ports.replacePlanIntent(room);
    const s = await ports.recentSnapshot(room);
    const refused = (error: unknown) => error instanceof ChatResponseError && [403, 404, 409].includes(error.status);
    const plans = await api<ServerPlan[]>(`/conversations/${room}/plans`);
    const stoppedPlans = new Set<string>();
    const refusedPlans = new Map<string, unknown>();
    const refusedExecutions = new Map<string, unknown>();
    let stopped = hadPlanning;
    let unknownRequester = false;
    try {
      for (const plan of plans.filter(p => ['proposed','running','waiting'].includes(p.status) && canStopBotGroupPlan(p, ports.selfId, (bot, requester) => mayStopWork(s.members, bot, requester)))) {
        try { await actPlan({ groupId: room, planId: plan.id }, 'stop'); stoppedPlans.add(plan.id); stopped = true; }
        catch (error) {
          if (!refused(error) && !(error instanceof Error && ['PLAN_CLOSED', 'ROLE_REQUIRED'].includes(error.message))) throw error;
          refusedPlans.set(plan.id, error);
        }
      }
      const executions = await api<RoomExecution[]>(`/conversations/${room}/executions`);
      for (const e of executions.filter(e => ['queued', 'running', 'needs_input'].includes(e.status) && !(e.plan_id && stoppedPlans.has(e.plan_id)))) {
        if (!mayStopWork(s.members, e.bot_id, e.requester_id)) {
          const member = s.members.find(m => m.id === e.bot_id);
          if (!member || (isAssistant(member) ? !e.requester_id : !member.ownerActorId)) unknownRequester = true;
          continue;
        }
        const epoch = botGroupStopRunEpoch(e);
        const query = epoch === undefined ? '' : `?runEpoch=${epoch}`;
        try { await api(`/conversations/${room}/executions/${e.id}/control${query}`, 'POST', { operationId: randomUUID(), action: 'stop' }); }
        catch (error) { if (refused(error)) { refusedExecutions.set(e.id, error); continue; } throw error; }
        stopped = true;
        if (epoch !== undefined) {
          const cancellation = cancelLocalRun(e.id, epoch);
          if (cancellation) await cancellation;
        }
      }
      if (refusedPlans.size) {
        const latest = await api<ServerPlan[]>(`/conversations/${room}/plans`);
        for (const [planId, error] of refusedPlans) {
          if (!latest.some(p => p.id === planId && ['done', 'stopped', 'dismissed', 'superseded'].includes(p.status))) {
            if (error instanceof ChatResponseError && error.status === 409) throw new Error('REVISION_CONFLICT');
            throw error;
          }
          stopped = true;
        }
      }
      if (refusedExecutions.size) {
        const latest = await api<RoomExecution[]>(`/conversations/${room}/executions`);
        for (const [executionId, error] of refusedExecutions) {
          if (!latest.some(e => e.id === executionId && ['succeeded', 'failed', 'cancelled', 'stopping'].includes(e.status))) {
            if (error instanceof ChatResponseError && error.status === 409) throw new Error('REVISION_CONFLICT');
            throw error;
          }
          const cancellation = cancelLocalRun(executionId);
          if (cancellation) await cancellation;
          stopped = true;
        }
      }
      if (unknownRequester) throw new Error('STOP_OWNERSHIP_UNKNOWN');
      if (!stopped) throw new Error(executions.some(e => ['queued', 'running', 'needs_input'].includes(e.status))
        || plans.some(p => ['proposed', 'running', 'waiting'].includes(p.status)) ? 'ROLE_REQUIRED' : 'NOTHING_TO_STOP');
      return { ok: true as const };
    } finally { changed(room); }
  }
  async function continueRound(groupId: unknown, onSending?: (messageId: string, revision?: number) => void) {
    const room = await ports.groupRoom(id.parse(groupId));
    const history = await api<Message[]>(`/conversations/${room}/messages?limit=100`);
    const executions = await api<RoomExecution[]>(`/conversations/${room}/executions`);
    const sourceId = executions.find(e => !e.plan_id && ordinaryExecution(e))?.source_message_id ?? history.find(discussionSource)?.id;
    if (!sourceId) throw new Error('MESSAGE_NOT_FOUND');
    const sourceMessage = history.find(m => m.id === sourceId)
      ?? (ports.onManualContinue ? await api<Message>(`/conversations/${room}/messages/${sourceId}`).catch(() => undefined) : undefined);
    const sourceRevision = typeof sourceMessage?.revision === 'number'
      && Number.isSafeInteger(sourceMessage.revision)
      && sourceMessage.revision > 0
      ? sourceMessage.revision
      : undefined;
    onSending?.(sourceId, sourceRevision);
    await api(`/conversations/${room}/messages/${sourceId}/continue`, 'POST', { operationId: randomUUID() });
    ports.onManualContinue?.(room, sourceId, sourceRevision);
    changed(room); return { ok: true as const };
  }


  return { actPlan, autoContinuePlans, checkAutoContinue, continueRound, markStartedHere, mayStopWork, startedHere, stopRound };
}
