export const TEAMMATE_AVATAR = { strip: 36, stripTarget: 48, row: 44, dot: 10, border: 2, gap: 8 } as const;
export type TeammateStatus = 'awaiting' | 'error' | 'running' | 'done' | 'unread' | 'idle';
export interface TeammateActivity { phase: string }
export const TEAMMATE_STATUS_ORDER: readonly TeammateStatus[] = ['awaiting', 'error', 'running', 'done', 'unread', 'idle'];

export function isOwnBotGroupWork(
  member: { assistant?: boolean; isOwned?: boolean } | undefined,
  isSelfRequested: boolean,
): boolean {
  return !!member && (member.assistant === true ? isSelfRequested : member.isOwned === true);
}

export function isRelevantBotGroupFailure(
  execution: { bot_id?: string; requester_id?: string; mask_owner_id?: string; plan_id?: string | null },
  context: {
    selfId: string;
    member?: { assistant?: boolean; isOwned?: boolean };
    planCreatorId?: string;
  },
): boolean {
  if (!context.selfId) return false;
  if (execution.mask_owner_id) return execution.mask_owner_id === context.selfId;
  if (execution.requester_id === context.selfId) return true;
  if (execution.plan_id && context.planCreatorId === context.selfId) return true;
  return isOwnBotGroupWork(context.member, false);
}

export function isUnreadGroupMentionForSelf(
  message: { id: string; mentions?: readonly string[] },
  selfId: string,
  mentionReadIds?: readonly string[],
): boolean {
  return Boolean(selfId)
    && message.mentions?.includes(selfId) === true
    && !mentionReadIds?.includes(message.id);
}

export function isRelevantBotGroupInteraction(
  execution: { bot_id?: string; requester_id?: string; mask_owner_id?: string; plan_id?: string | null },
  context: {
    selfId: string;
    member?: { assistant?: boolean; isOwned?: boolean };
    planCreatorId?: string;
  },
): boolean {
  const hasAttribution = Boolean(
    execution.bot_id || execution.requester_id || execution.mask_owner_id || execution.plan_id,
  );
  if (!hasAttribution) return true;
  if (!context.selfId) return false;
  if (execution.mask_owner_id) return execution.mask_owner_id === context.selfId;
  if (context.member?.assistant === true) return execution.requester_id === context.selfId;
  if (execution.requester_id === context.selfId) return true;
  if (execution.plan_id && context.planCreatorId === context.selfId) return true;
  return context.member?.isOwned === true;
}

export function isOwnBotGroupSpeaker(
  group: { serverBacked?: boolean; members: readonly { botId: string; assistant?: boolean; isOwned?: boolean }[] },
  speaker: { botId: string; executionId?: string; isSelfRequested?: boolean; activity: string },
): boolean {
  if (!group.serverBacked) return true;
  if (speaker.activity === 'planning' && !speaker.executionId) return speaker.isSelfRequested === true;
  return isOwnBotGroupWork(group.members.find(member => member.botId === speaker.botId), speaker.isSelfRequested === true);
}

export function aggregateTeammateStatus(states: readonly TeammateStatus[]): TeammateStatus {
  return TEAMMATE_STATUS_ORDER.find(state => states.includes(state)) ?? 'idle';
}

export interface MergeTeammateTaskStatusOptions {
  taskDoneAck?: PartnerTaskDoneAck;
}

export interface PartnerTaskDoneAck {
  partnerKey: string;
  acknowledgements: Readonly<Record<string, number>>;
}

export function partnerTaskDoneAckKey(partnerKey: string, completionKey: string): string {
  return JSON.stringify([partnerKey, completionKey]);
}

export function partnerTaskRelayReadKey(deviceId: string, sessionId: string): string {
  return JSON.stringify(['relay-read', deviceId, sessionId]);
}

export function partnerTaskTurnSeenKey(deviceId: string, sessionId: string): string {
  return JSON.stringify(['turn-seen', deviceId, sessionId]);
}

function parsePartnerTaskCompletionKey(key: string): { deviceId: string; sessionId: string; endedAtMs: number } | null {
  try {
    const parsed: unknown = JSON.parse(key);
    if (!Array.isArray(parsed) || parsed.length !== 3) return null;
    const [deviceId, sessionId, endedAtMs] = parsed;
    return typeof deviceId === 'string' && typeof sessionId === 'string' && typeof endedAtMs === 'number'
      ? { deviceId, sessionId, endedAtMs }
      : null;
  } catch {
    return null;
  }
}

export function isPartnerTaskDoneReadInConversation(
  acknowledgements: Readonly<Record<string, number>>,
  completionKey: string,
): boolean {
  const completion = parsePartnerTaskCompletionKey(completionKey);
  if (!completion) return false;
  const relayTurn = acknowledgements[partnerTaskRelayReadKey(completion.deviceId, completion.sessionId)];
  if (!relayTurn || completion.endedAtMs < relayTurn) return false;
  return (acknowledgements[partnerTaskTurnSeenKey(completion.deviceId, completion.sessionId)] ?? 0) <= relayTurn;
}

export function isPartnerTaskDoneAcknowledged(taskDoneAck: PartnerTaskDoneAck, completionKey: string): boolean {
  return Boolean(taskDoneAck.acknowledgements[partnerTaskDoneAckKey(taskDoneAck.partnerKey, completionKey)])
    || isPartnerTaskDoneReadInConversation(taskDoneAck.acknowledgements, completionKey);
}

export function hasUnacknowledgedPartnerTaskDone(
  summary: { unreadDoneCount: number; unreadDoneKeys?: readonly string[] } | null | undefined,
  taskDoneAck?: PartnerTaskDoneAck,
): boolean {
  if (!summary || summary.unreadDoneCount <= 0) return false;
  if (!taskDoneAck || !summary.unreadDoneKeys?.length) return true;
  return summary.unreadDoneKeys.some(key => !isPartnerTaskDoneAcknowledged(taskDoneAck, key));
}

export function mergeTeammateTaskStatus(
  base: TeammateStatus,
  summary?: {
    sidebarTasks: readonly unknown[];
    errorCount: number;
    awaitingCount: number;
    workingCount: number;
    unreadDoneCount: number;
    unreadDoneKeys?: readonly string[];
  },
  kind: 'bot' | 'group' = 'bot',
  options?: MergeTeammateTaskStatusOptions,
): TeammateStatus {
  if (!summary?.sidebarTasks.length) return base;
  if (kind === 'group') return base;
  const statuses: TeammateStatus[] = [base];
  if (summary.errorCount > 0) statuses.push('error');
  if (summary.awaitingCount > 0) statuses.push('awaiting');
  if (summary.workingCount > 0) statuses.push('running');
  if (hasUnacknowledgedPartnerTaskDone(summary, options?.taskDoneAck)) {
    statuses.push('done');
  }
  return aggregateTeammateStatus(statuses);
}

export function resolveTeammateStatus(input: {
  activities?: readonly (TeammateActivity | null | undefined)[];
  waiting?: boolean; failed?: boolean; working?: boolean; unread?: boolean;
  online?: boolean | null; quietOffline?: boolean;
}): TeammateStatus {
  const phases = input.activities?.map(activity => activity?.phase) ?? [];
  if (input.online !== false) {
    if (input.waiting || phases.includes('needs-interaction')) return 'awaiting';
    if (input.failed || phases.includes('error')) return 'error';
    if (input.working || phases.includes('running')) return 'running';
  } else if (!input.quietOffline) return 'error';
  if (input.unread && phases.includes('completed')) return 'done';
  return input.unread ? 'unread' : 'idle';
}

export function teammateGroupActivity(group: {
  teammateActivity?: TeammateActivity;
  archived?: boolean;
  serverBacked?: boolean;
  members?: readonly { botId: string; assistant?: boolean; isOwned?: boolean }[];
  round?: { speakers: readonly { botId: string; executionId?: string; isSelfRequested?: boolean; activity: string }[] };
  speakingBotIds: readonly string[];
  planningBotId?: string | null;
  openPlan?: { status: string; currentStepStatus?: string | null } | null;
  lastMessage?: { authorKind: string } | null;
}): TeammateActivity {
  if (group.archived) return { phase: 'idle' };
  if (group.teammateActivity) {
    return group.teammateActivity.phase === 'needs-interaction'
      ? { phase: 'needs-interaction' }
      : { phase: 'idle' };
  }
  const plan = group.openPlan;
  if (plan?.status === 'proposed' || plan?.status === 'waiting') return { phase: 'needs-interaction' };
  return { phase: 'idle' };
}

type ChatActivityExecution = {
  id?: string;
  epoch?: number;
  updated_at?: string;
  status: string;
  plan_id?: string | null;
  bot_id?: string;
  requester_id?: string;
  mask_owner_id?: string;
};

type ChatActivityInput = {
  executions: readonly ChatActivityExecution[];
  plans: readonly {
    id?: string;
    status: string;
    creator_id?: string;
    current_step?: number | null;
    steps?: readonly { position: number; botId: string; status: string }[];
  }[];
  lastMessageAt?: number;
  planning?: boolean;
  archived?: boolean;
  selfId?: string;
  isRelevantInteraction?: (row: ChatActivityExecution) => boolean;
};

export function teammateChatActivity(input: ChatActivityInput): TeammateActivity {
  if (input.archived) return { phase: 'idle' };
  const hasRelevantExecutionWait = input.executions.some(
    row => row.status === 'needs_input' && (!input.isRelevantInteraction || input.isRelevantInteraction(row)),
  );
  const hasRelevantPlanWait = input.plans.some(
    plan => (plan.status === 'proposed' || plan.status === 'waiting')
      && (!input.selfId || !plan.creator_id || plan.creator_id === input.selfId),
  );
  if (hasRelevantExecutionWait || hasRelevantPlanWait) return { phase: 'needs-interaction' };
  return { phase: 'idle' };
}
