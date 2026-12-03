import { canStopBotGroupPlan, type BotGroupPlanView } from '../../shared/botGroupChat.js';
import type { ServerPlan } from './chatExecutionCore.js';
import type { createChatExecutionPlans } from './chatExecutionPlans.js';
import type { Member } from './chatServerGroupCore.js';
import type { chatServerWorkspaces } from './chatServerWorkspaces.js';

export function projectChatServerPlan(ports: {
  selfId: string;
  localBot: (actorId: string) => { id: string } | undefined;
  mayStopWork: ReturnType<typeof createChatExecutionPlans>['mayStopWork'];
  startedHere: ReturnType<typeof createChatExecutionPlans>['startedHere'];
}, plan: ServerPlan, members: Member[], workspace: ReturnType<ReturnType<typeof chatServerWorkspaces>['read']>, readOnly = false): BotGroupPlanView {
  const { localBot, selfId, mayStopWork, startedHere } = ports;
  return { id: plan.id, status: plan.status, organizerBotId: localBot(plan.organizer_id)?.id ?? plan.organizer_id,
    organizerName: members.find(m => m.id === plan.organizer_id)?.name ?? '',
    supportsPendingSkip: plan.supportsPendingSkip === true,
    canStop: !readOnly && canStopBotGroupPlan(plan, selfId, (bot, requester) => mayStopWork(members, bot, requester)),
    steps: plan.steps.map(s => ({ ...s, botId: localBot(s.botId)?.id ?? s.botId,
      canStop: !readOnly && mayStopWork(members, s.botId, plan.creator_id),
      ...(s.position === plan.current_step && plan.activeExecution ? { executionId: plan.activeExecution.id, executionStatus: plan.activeExecution.status } : {}) })), currentStep: plan.current_step,
    workDir: workspace?.plans[plan.id]?.workDir ?? null, branch: workspace?.plans[plan.id]?.branch ?? null,
    ...(plan.kind ? { kind: plan.kind,
      canManage: !readOnly && (plan.creator_id === selfId || members.some(m => m.ownerActorId === selfId && m.state === 'joined' && ['owner', 'admin'].includes(m.role))),
      // Same rule as sendMessage's commentPlan: additions are written as the human, so a teammate's role does not count.
      canAdd: plan.creator_id === selfId || members.some(m => m.id === selfId && ['owner', 'admin'].includes(m.role)) } : {}),
    // Only a 分工 started here follows this computer's choice; its 继续 is pressed from here.
    ...(startedHere(plan, workspace) ? { autoContinue: workspace?.autoContinue === true } : {}),
    createdAt: Date.parse(plan.created_at), updatedAt: Date.parse(plan.updated_at) };
}
