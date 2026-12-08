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

export interface OwnGroupFailureExecution {
  status: string;
  updated_at?: string;
  plan_id?: string | null;
  source_message_id?: string;
  bot_id?: string;
  requester_id?: string;
  mask_owner_id?: string;
}

function buildSupersededAt(executions: readonly OwnGroupFailureExecution[]): Map<string, number> {
  const supersededAt = new Map<string, number>();
  for (const row of executions) {
    if (!row.source_message_id || !row.bot_id || !row.updated_at) continue;
    if (!['queued', 'running', 'needs_input', 'succeeded'].includes(row.status)) continue;
    const at = Date.parse(row.updated_at);
    if (!Number.isFinite(at)) continue;
    const pairKey = `${row.source_message_id}\0${row.bot_id}`;
    const prev = supersededAt.get(pairKey) ?? -Infinity;
    if (at > prev) supersededAt.set(pairKey, at);
  }
  return supersededAt;
}

/**
 * Select active failed executions belonging to this user (own request, own companion, or own mask),
 * skipping closed plans and older failures superseded by a newer retry/success for the same
 * `(source_message_id, bot_id)`. Sorted newest-first.
 */
export function selectActiveOwnGroupFailures<T extends OwnGroupFailureExecution>(input: {
  executions: readonly T[];
  plans: readonly { id?: string; status: string; creator_id?: string }[];
  archived?: boolean;
  isRelevantFailure?: (row: T) => boolean;
}): Array<{ execution: T; updatedAt: number }> {
  if (input.archived) return [];
  const closedPlans = new Set(input.plans.filter(plan => plan.id
    && ['done', 'stopped', 'dismissed', 'superseded'].includes(plan.status)).map(plan => plan.id));
  const supersededAt = buildSupersededAt(input.executions);
  const selected: Array<{ execution: T; updatedAt: number }> = [];
  for (const row of input.executions) {
    if (row.status !== 'failed' || !row.updated_at) continue;
    const at = Date.parse(row.updated_at);
    if (!Number.isFinite(at)) continue;
    if (row.plan_id && closedPlans.has(row.plan_id)) continue;
    if (row.source_message_id && row.bot_id) {
      const newer = supersededAt.get(`${row.source_message_id}\0${row.bot_id}`);
      if (newer !== undefined && newer >= at) continue;
    }
    if (input.isRelevantFailure && !input.isRelevantFailure(row)) continue;
    selected.push({ execution: row, updatedAt: at });
  }
  selected.sort((left, right) => right.updatedAt - left.updatedAt);
  return selected;
}

export const GROUP_FAILURE_READ_PREFIX = 'thread:failure.';

export function groupFailureReadKey(groupId: string, executionId: string, epoch: number): string {
  return GROUP_FAILURE_READ_PREFIX + [groupId, executionId, epoch].join('.');
}

export function groupFailureNoticeReadKey(groupId: string, noticeId: string): string | undefined {
  const match = /^execution-failure:([^:]+):(\d+)$/.exec(noticeId);
  return match ? groupFailureReadKey(groupId, match[1]!, Number(match[2])) : undefined;
}

type ChatFailureIdentity = { id?: string; epoch?: number; updated_at?: string };
type ChatActivityExecution = ChatFailureIdentity & {
  status: string;
  plan_id?: string | null;
  bot_id?: string;
  requester_id?: string;
  mask_owner_id?: string;
};

type IsAcknowledgedFailure = (row: ChatFailureIdentity, at: number) => boolean;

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
  isAcknowledgedFailure?: IsAcknowledgedFailure;
  isRelevantFailure?: (row: {
    bot_id?: string;
    requester_id?: string;
    mask_owner_id?: string;
    plan_id?: string | null;
  }) => boolean;
  planning?: boolean;
  archived?: boolean;
};

export type ChatActivityEvidence = { phase: 'idle' | 'completed' | 'needs-interaction' }
  | { phase: 'error'; failures: readonly ChatFailureIdentity[]; otherwise: 'idle' | 'completed' };

export function teammateChatActivityEvidence(input: ChatActivityInput): ChatActivityEvidence {
  if (input.archived) return { phase: 'idle' };
  if (input.executions.some(row => row.status === 'needs_input')
    || input.plans.some(plan => plan.status === 'proposed' || plan.status === 'waiting')) return { phase: 'needs-interaction' };
  const dated = input.executions.filter(row => row.updated_at && Number.isFinite(Date.parse(row.updated_at)));
  const closedPlans = new Set(input.plans.filter(plan => plan.id
    && ['done', 'stopped', 'dismissed', 'superseded'].includes(plan.status)).map(plan => plan.id));
  const failures = dated.filter(row => row.status === 'failed'
    && (!row.plan_id || !closedPlans.has(row.plan_id))
    && (!input.isRelevantFailure || input.isRelevantFailure(row)));
  const otherwise = dated.some(row => row.status === 'succeeded' && Date.parse(row.updated_at!) >= (input.lastMessageAt ?? 0)) ? 'completed' : 'idle';
  return failures.length ? { phase: 'error', failures: failures.map(({ id, epoch, updated_at }) => ({ id, epoch, updated_at })), otherwise }
    : { phase: otherwise };
}

export function projectChatActivity(evidence: ChatActivityEvidence, isAcknowledgedFailure?: IsAcknowledgedFailure): TeammateActivity {
  return { phase: evidence.phase === 'error' && isAcknowledgedFailure
    && evidence.failures.every(row => isAcknowledgedFailure(row, Date.parse(row.updated_at!)))
    ? evidence.otherwise : evidence.phase };
}

export function teammateChatActivity(input: ChatActivityInput): TeammateActivity {
  return projectChatActivity(teammateChatActivityEvidence(input), input.isAcknowledgedFailure);
}
