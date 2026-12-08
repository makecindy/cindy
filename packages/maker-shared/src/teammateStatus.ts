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

export function isOwnBotGroupFailure(
  member: { assistant?: boolean; isOwned?: boolean } | undefined,
  input: { isSelfRequested?: boolean; maskOwnerId?: string; selfId?: string },
): boolean {
  if (input.maskOwnerId) return !!input.selfId && input.maskOwnerId === input.selfId;
  if (input.isSelfRequested === true) return true;
  return !!member && member.assistant !== true && member.isOwned === true;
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
    return group.teammateActivity.phase === 'running'
      ? { phase: group.lastMessage?.authorKind === 'bot' ? 'completed' : 'idle' }
      : group.teammateActivity;
  }
  const plan = group.openPlan;
  if (plan?.status === 'proposed' || plan?.status === 'waiting') return { phase: 'needs-interaction' };
  if (plan?.currentStepStatus === 'failed') return { phase: 'error' };
  return { phase: group.lastMessage?.authorKind === 'bot' ? 'completed' : 'idle' };
}

export const GROUP_FAILURE_READ_PREFIX = 'thread:failure.';
export const groupFailureReadKey = (groupId: string, executionId: string, epoch: number) =>
  GROUP_FAILURE_READ_PREFIX + [groupId, executionId, epoch].join('.');

type GroupFailureRead = { id?: string; epoch?: number; at: number };

type ChatFailureInput = {
  executions: readonly {
    id?: string;
    epoch?: number;
    status: string;
    updated_at?: string;
    plan_id?: string | null;
    bot_id?: string;
    requester_id?: string;
    mask_owner_id?: string;
  }[];
  plans: readonly {
    id?: string;
    status: string;
    creator_id?: string;
  }[];
  lastMessageAt?: number;
  isOwnFailure?: (failure: { botId?: string; requesterId?: string; maskOwnerId?: string }) => boolean;
  isAcknowledgedFailure?: (failure: GroupFailureRead) => boolean;
};

export function relevantBotGroupFailures(input: ChatFailureInput): GroupFailureRead[] {
  const lastMessageAt = input.lastMessageAt ?? 0;
  const closedPlans = new Set(input.plans.filter(plan => plan.id
    && ['done', 'stopped', 'dismissed', 'superseded'].includes(plan.status)).map(plan => plan.id));
  const planCreators = new Map(input.plans.flatMap(plan => plan.id && plan.creator_id ? [[plan.id, plan.creator_id] as const] : []));
  const failures: GroupFailureRead[] = [];
  for (const row of input.executions) {
    if (row.status !== 'failed' || !row.updated_at) continue;
    const at = Date.parse(row.updated_at);
    if (!Number.isFinite(at) || at < lastMessageAt) continue;
    if (row.plan_id && closedPlans.has(row.plan_id)) continue;
    if (input.isOwnFailure && !input.isOwnFailure({
      botId: row.bot_id,
      requesterId: row.requester_id ?? (row.plan_id ? planCreators.get(row.plan_id) : undefined),
      maskOwnerId: row.mask_owner_id,
    })) continue;
    const failure = { id: row.id, epoch: row.epoch, at };
    if (!input.isAcknowledgedFailure?.(failure)) failures.push(failure);
  }
  return failures;
}

export function latestRelevantBotGroupFailureAt(input: ChatFailureInput): number {
  return relevantBotGroupFailures(input).reduce((latest, failure) => Math.max(latest, failure.at), 0);
}

export function teammateChatActivity(input: ChatFailureInput & {
  lastReadAt?: number;
  planning?: boolean;
  archived?: boolean;
}): TeammateActivity {
  if (input.archived) return { phase: 'idle' };
  if (input.executions.some(row => row.status === 'needs_input')
    || input.plans.some(plan => plan.status === 'proposed' || plan.status === 'waiting')) return { phase: 'needs-interaction' };
  const readAt = typeof input.lastReadAt === 'number' && Number.isFinite(input.lastReadAt) && input.lastReadAt > 0
    ? input.lastReadAt : 0;
  const latestFailureAt = latestRelevantBotGroupFailureAt(input);
  if (latestFailureAt > 0 && latestFailureAt > readAt) return { phase: 'error' };
  const recent = input.executions.filter(row => row.updated_at && Number.isFinite(Date.parse(row.updated_at))
    && Date.parse(row.updated_at) >= (input.lastMessageAt ?? 0));
  if (recent.some(row => row.status === 'succeeded')) return { phase: 'completed' };
  return { phase: 'idle' };
}
