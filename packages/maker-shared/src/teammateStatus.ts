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

export function mergeTeammateTaskStatus(
  base: TeammateStatus,
  summary?: {
    sidebarTasks: readonly unknown[];
    errorCount: number;
    awaitingCount: number;
    workingCount: number;
    unreadDoneCount: number;
  },
  kind: 'bot' | 'group' = 'bot',
): TeammateStatus {
  if (!summary?.sidebarTasks.length) return base;
  const statuses: TeammateStatus[] = [base];
  if (kind === 'bot' && summary.errorCount > 0) statuses.push('error');
  if (summary.awaitingCount > 0) statuses.push('awaiting');
  if (summary.workingCount > 0) statuses.push('running');
  if (summary.unreadDoneCount > 0) statuses.push('done');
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
    return group.teammateActivity.phase === 'running' || group.teammateActivity.phase === 'error'
      ? { phase: group.lastMessage?.authorKind === 'bot' ? 'completed' : 'idle' }
      : group.teammateActivity;
  }
  const plan = group.openPlan;
  if (plan?.status === 'proposed' || plan?.status === 'waiting') return { phase: 'needs-interaction' };
  return { phase: group.lastMessage?.authorKind === 'bot' ? 'completed' : 'idle' };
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
};

export function teammateChatActivity(input: ChatActivityInput): TeammateActivity {
  if (input.archived) return { phase: 'idle' };
  if (input.executions.some(row => row.status === 'needs_input')
    || input.plans.some(plan => plan.status === 'proposed' || plan.status === 'waiting')) return { phase: 'needs-interaction' };
  const completed = input.executions.some(row => row.status === 'succeeded'
    && row.updated_at !== undefined
    && Number.isFinite(Date.parse(row.updated_at))
    && Date.parse(row.updated_at) >= (input.lastMessageAt ?? 0));
  return { phase: completed ? 'completed' : 'idle' };
}
