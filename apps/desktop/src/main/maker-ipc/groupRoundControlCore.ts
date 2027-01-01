import { randomUUID } from 'node:crypto';
import { botGroupStopRunEpoch, canStopBotGroupPlan } from '@cindy/maker-shared/botGroupChat';
import { readBotGroupThreadShareCard } from '../../shared/botGroupChat.js';
import type { ChatExecutionCorePorts, RoomExecution, ServerPlan } from './chatExecutionCore.js';
import { noteUserTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import { ordinaryExecution } from './chatExecutionRequests.js';
import { ChatResponseError } from './chatServerErrors.js';
import { chatId as id, type Member, type Message } from './chatServerGroupCore.js';

export const discussionSource = (m: Message) => !m.deleted && m.origin !== 'system' && m.author.kind === 'human'
  && !m.content.some(b => b.namespace === 'cindy.plan') && !readBotGroupThreadShareCard(m);

type RoundPorts = Pick<ChatExecutionCorePorts, 'changed' | 'groupRoom' | 'hasPlanning' |
  'recentSnapshot' | 'replacePlanIntent' | 'request' | 'selfId'>;

export function createGroupRoundControls(ports: RoundPorts,
  isAssistant: ChatExecutionCorePorts['projection']['isAssistant'],
  mayStopWork: (members: Member[], botId: string, requesterId?: string) => boolean,
  actPlan: (input: unknown, action: string) => Promise<unknown>,
  cancelLocalRun: (executionId: string, epoch?: number) => Promise<void> | undefined,
) {
  const { request: api, changed } = ports;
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
  async function continueRound(groupId: unknown) {
    const room = await ports.groupRoom(id.parse(groupId));
    const history = await api<Message[]>(`/conversations/${room}/messages?limit=100`);
    const executions = await api<RoomExecution[]>(`/conversations/${room}/executions`);
    const sourceId = executions.find(e => !e.plan_id && ordinaryExecution(e))?.source_message_id ?? history.find(discussionSource)?.id;
    if (!sourceId) throw new Error('MESSAGE_NOT_FOUND');
    noteUserTokenRequest();
    await api(`/conversations/${room}/messages/${sourceId}/continue`, 'POST', { operationId: randomUUID() });
    changed(room); return { ok: true as const };
  }
  return { stopRound, continueRound };
}
