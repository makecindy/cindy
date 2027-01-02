import { type AskQuestion } from '@cindy/maker-shared';
import {
  askQuestionOptions,
  describePermissionAction,
  normalizeAskQuestions,
} from '@cindy/maker-shared/interaction';
import { previewToolInput } from '@/components/new-chat/PermissionPrompt';
import type {
  InteractionOutcome,
  PendingAskUser,
  PendingPermission,
  PendingInteractionContent,
} from '@/lib/makerChatStore';
import { GHOST_INSTALL_CONSENT_TOOL_NAME } from '../../../shared/ghostInstallConsent';

export const DECISION_PERMISSION_MAX_CHARACTERS = 480;
export const DECISION_PERMISSION_MAX_LINES = 12;
const DECISION_EXCERPT_CHARACTERS = 200;
export const DECISION_QUESTION_MAX_CHARACTERS = 600;
export const DECISION_MAX_OPTIONS = 8;

const SPECIAL_PERMISSION_TOOLS = new Set([
  'mcp_url',
  'cindy.group.avatar',
  'cindy.media.download',
  GHOST_INSTALL_CONSENT_TOOL_NAME,
]);

export interface DecisionContentState extends PendingInteractionContent {
  pictureQuestions?: ReadonlySet<PendingAskUser>;
  unseenContextQuestions?: ReadonlySet<PendingAskUser>;
}

export interface DecisionWorkerLead {
  sessionId: string;
  deviceId: string | null;
}

export interface DecisionSource {
  sessionId: string;
  contentSessionId: string;
  deviceId: string | null;
  deviceName: string | null;
  title: string;
  waiting: boolean;
  lead?: DecisionWorkerLead;
  hostUncertain?: boolean;
  fallback?: 'lead' | 'roster';
}

export type DecisionProblemCause = 'attention' | 'blocked' | 'config' | 'signIn' | 'quota';

export type DecisionOpenReason = 'complex' | 'long' | 'unavailable';

interface CompanionDecisionBase {
  key: string;
  sessionId: string;
  contentSessionId: string;
  deviceId: string | null;
  deviceName: string | null;
  title: string;
  lead?: DecisionWorkerLead;
}

export type CompanionDecision = CompanionDecisionBase & (
  | { kind: 'question'; requestId: string; ask: PendingAskUser; question: AskQuestion }
  | { kind: 'permission'; requestId: string; permission: PendingPermission; preview: string }
  | { kind: 'visual'; requestId: string; text: string }
  | { kind: 'open'; requestId: string | null; reason: DecisionOpenReason; text: string | null }
  | {
      kind: 'problem';
      requestId: string;
      error: string | null;
      errorReason: string | null;
      cause: DecisionProblemCause | null;
      onThisComputer: boolean;
    }
);

export type CompanionProblem = Extract<CompanionDecision, { kind: 'problem' }>;

export function decisionSourceKey(source: Pick<DecisionSource, 'contentSessionId' | 'deviceId'>): string {
  return `${source.deviceId ?? ''}:${source.contentSessionId}`;
}

function questionShowsPicture(question: AskQuestion): boolean {
  const texts = [question.question, ...(question.options ?? []).flatMap((option) => [option.label, option.description])];
  return Boolean(question.options?.some((option) => option.preview?.trim()))
    || texts.some((text) => /!\[[^\]]*\]\([^)]+\)|<img\b/i.test(text ?? ''));
}

function pendingQuestions(content: DecisionContentState): PendingAskUser[] {
  const queue = content.pendingAskUserQueue ?? [];
  const current = content.pendingAskUser;
  if (!current || current.withdrawalReason || current.resumeOnSubmit
    || queue.some((item) => item.requestId === current.requestId)) return queue;
  return [current, ...queue];
}

export function hasDecisionContent(content: DecisionContentState | null | undefined): boolean {
  return Boolean(content) && contentRequests(content!).length > 0;
}

type ContentRequest =
  | { kind: 'question'; ask: PendingAskUser }
  | { kind: 'permission'; permission: PendingPermission }
  | { kind: 'other'; requestId: string };

function contentRequests(content: DecisionContentState): ContentRequest[] {
  const others = [
    content.pendingPlanReview,
    ...[content.pendingPluginSetup, ...(content.pendingPluginSetupQueue ?? [])].filter((setup) => !setup?.terminal),
    content.pendingInputHandoff?.terminal ? null : content.pendingInputHandoff,
    content.pendingIssueConfirm,
    content.pendingRenameSessionsConfirm,
    content.pendingGhostGrantConfirm,
    ...(content.pendingGhostGrantConfirmQueue ?? []),
    content.pendingRemoteDesktopConfirmation,
    ...(content.pendingRemoteDesktopConfirmationQueue ?? []),
    ...(content.pendingAppPermissions ?? []),
  ];
  return [
    ...[content.pendingPermission, ...(content.pendingPermissionQueue ?? [])]
      .flatMap((permission) => permission ? [{ kind: 'permission' as const, permission }] : []),
    ...pendingQuestions(content).map((ask) => ({ kind: 'question' as const, ask })),
    ...others.flatMap((item) => item ? [{ kind: 'other' as const, requestId: item.requestId }] : []),
  ];
}

const ANSWERABLE_PERMISSION_KINDS = new Set(['command', 'file-read', 'file-write']);

const FILE_PATH_FIELDS = new Set(['file_path', 'path', 'notebook_path']);
const PREVIEWED_FIELDS = new Set([
  ...FILE_PATH_FIELDS, 'command', 'cmd', 'cwd', 'workdir', 'environmentId', 'networkApprovalContext', 'approvalKind',
  'pattern', 'query',
]);

function inputLines(input: Record<string, unknown>, skipped?: ReadonlySet<string>): string[] {
  return Object.entries(input).flatMap(([key, value]) => value === undefined || value === null || skipped?.has(key)
    ? [] : [`${key}: ${typeof value === 'string' ? value : JSON.stringify(value)}`]);
}

export function permissionDecisionPreview(
  permission: PendingPermission,
): { text: string } | { reason: DecisionOpenReason } {
  const { kind } = describePermissionAction(permission.toolName, permission.input);
  if (SPECIAL_PERMISSION_TOOLS.has(permission.toolName) || permission.sharedProviderTrust
    || !ANSWERABLE_PERMISSION_KINDS.has(kind)) return { reason: 'complex' };
  const preview = previewToolInput(permission.toolName, permission.input, { showAll: true });
  if (kind === 'file-write' && inputLines(permission.input, FILE_PATH_FIELDS).length === 0) return { reason: 'complex' };
  const text = (kind === 'file-write' ? inputLines(permission.input)
    : [preview.text, ...inputLines(permission.input, PREVIEWED_FIELDS)]).join('\n');
  if (!text.trim() || preview.hiddenCharacters > 0 || preview.hiddenFiles > 0) return { reason: 'long' };
  const shown = [permission.description, permission.autoReviewReason, permission.sourceDescription, text]
    .filter(Boolean).join('\n');
  if (shown.length > DECISION_PERMISSION_MAX_CHARACTERS || text.split('\n').length > DECISION_PERMISSION_MAX_LINES) {
    return { reason: 'long' };
  }
  return { text };
}

function permissionExcerpt(permission: PendingPermission): string | null {
  const described = permission.autoReviewUnavailable ? '' : permission.description?.trim();
  return described || previewToolInput(permission.toolName, permission.input).text.slice(0, DECISION_EXCERPT_CHARACTERS).trim() || null;
}

function projectQuestion(
  base: CompanionDecisionBase,
  ask: PendingAskUser,
  content: DecisionContentState,
): CompanionDecision {
  const { requestId } = ask;
  if (!content.historyLoaded) return { ...base, kind: 'open', requestId, reason: 'unavailable', text: null };
  const questions = normalizeAskQuestions(ask.questions);
  const [question] = questions;
  const text = question?.question.trim() || null;
  if (content.pictureQuestions?.has(ask) || questions.some(questionShowsPicture)) {
    return { ...base, kind: 'visual', requestId, text: text ?? '' };
  }
  if (content.unseenContextQuestions?.has(ask)) return { ...base, kind: 'open', requestId, reason: 'unavailable', text };
  const options = askQuestionOptions(question);
  const constraints = question?.answerConstraints;
  if (!question || !text || questions.length !== 1 || ask.questions.length !== 1 || question.multiSelect
    || (constraints && (!constraints.choices || options.length === 0))
    || content.startedAnswerIds.split('\n').includes(requestId)) {
    return { ...base, kind: 'open', requestId, reason: 'complex', text };
  }
  const length = [text, ...options.flatMap((option) => [option.label, option.description ?? ''])].join('').length;
  if (options.length > DECISION_MAX_OPTIONS || length > DECISION_QUESTION_MAX_CHARACTERS) {
    return { ...base, kind: 'open', requestId, reason: 'long', text };
  }
  return { ...base, kind: 'question', requestId, ask, question };
}

function projectRequest(
  source: DecisionSource,
  base: CompanionDecisionBase,
  request: ContentRequest,
  content: DecisionContentState,
): CompanionDecision {
  if (request.kind === 'question') return projectQuestion(base, request.ask, content);
  if (request.kind === 'other') {
    return { ...base, kind: 'open', requestId: request.requestId, reason: 'complex', text: null };
  }
  const { permission } = request;
  const hostKnown = !source.hostUncertain && !content.remoteHostId
    && (source.deviceId === null || Boolean(source.deviceName));
  const preview = hostKnown ? permissionDecisionPreview(permission) : { reason: 'complex' as const };
  return 'text' in preview
    ? { ...base, kind: 'permission', requestId: permission.requestId, permission, preview: preview.text }
    : {
        ...base,
        kind: 'open',
        requestId: permission.requestId,
        reason: preview.reason,
        text: permissionExcerpt(permission),
      };
}

export function decisionsForSource(
  source: DecisionSource,
  content: DecisionContentState | null | undefined,
  settling: boolean,
): CompanionDecision[] {
  const sourceKey = decisionSourceKey(source);
  const base = (requestId: string | null): CompanionDecisionBase => ({
    key: `${sourceKey}:${requestId ?? ''}`,
    sessionId: source.sessionId,
    contentSessionId: source.contentSessionId,
    deviceId: source.deviceId,
    deviceName: source.deviceName,
    title: source.title,
    ...(source.lead ? { lead: source.lead } : {}),
  });
  const requests = content ? contentRequests(content) : [];
  if (content && requests.length > 0) {
    return requests.map((request) => projectRequest(source, base(
      request.kind === 'question' ? request.ask.requestId
        : request.kind === 'permission' ? request.permission.requestId : request.requestId,
    ), request, content));
  }
  if (!source.waiting || settling) return [];
  return [{ ...base(null), kind: 'open', requestId: null, reason: 'unavailable', text: null }];
}

export interface CompanionDecisionState {
  decisions: readonly CompanionDecision[];
  problems: readonly CompanionProblem[];
}

export const EMPTY_DECISION_STATE: CompanionDecisionState = { decisions: [], problems: [] };

const PROBLEM_REQUEST_ID = 'problem';

function problemFor(
  source: Omit<DecisionSource, 'waiting'>,
  extra: Partial<Pick<CompanionProblem, 'error' | 'errorReason' | 'cause'>>,
): CompanionProblem {
  return {
    key: `${decisionSourceKey(source)}:${PROBLEM_REQUEST_ID}`,
    kind: 'problem',
    requestId: PROBLEM_REQUEST_ID,
    sessionId: source.sessionId,
    contentSessionId: source.contentSessionId,
    deviceId: source.deviceId,
    deviceName: source.deviceName,
    title: source.title,
    ...(source.lead ? { lead: source.lead } : {}),
    error: null,
    errorReason: null,
    cause: null,
    onThisComputer: source.deviceId === null && !source.hostUncertain,
    ...extra,
  };
}

export interface OwnCompanionProblem {
  sessionId: string;
  deviceId: string | null;
  deviceName: string | null;
  cause: DecisionProblemCause;
}

export function withOwnProblems(
  state: CompanionDecisionState,
  own: readonly OwnCompanionProblem[],
): CompanionDecisionState {
  if (own.length === 0) return state;
  const problems = new Map(state.problems.map((problem) => [problem.key, problem]));
  for (const { cause, ...place } of own) {
    const added = problemFor({ ...place, contentSessionId: place.sessionId, title: '' }, { cause });
    problems.set(added.key, { ...problems.get(added.key) ?? added, cause });
  }
  return { ...state, problems: [...problems.values()] };
}

type DecisionPlace = Pick<DecisionSource, 'deviceId' | 'lead'>;

function explainsFallback(place: DecisionPlace, source: DecisionSource): boolean {
  return source.fallback === 'lead'
    ? place.lead?.sessionId === source.sessionId && place.lead.deviceId === source.deviceId
    : (place.lead ? place.lead.deviceId : place.deviceId) === source.deviceId;
}

export function projectCompanionDecisions(
  sources: readonly DecisionSource[],
  contentOf: (source: DecisionSource) => DecisionContentState | null | undefined,
  isSettling: (sourceKey: string, hasContent?: boolean) => boolean,
  problemSources: readonly DecisionSource[] = [],
): CompanionDecisionState {
  const decisions = new Map<string, CompanionDecision>();
  const settling: DecisionSource[] = [];
  for (const source of sources) {
    const content = contentOf(source);
    const hasContent = hasDecisionContent(content);
    if (source.fallback && !hasContent
      && [...decisions.values(), ...settling].some((place) => explainsFallback(place, source))) continue;
    const sourceSettling = source.waiting && isSettling(decisionSourceKey(source), hasContent);
    if (sourceSettling) settling.push(source);
    for (const decision of decisionsForSource(source, content, sourceSettling)) {
      if (!decisions.has(decision.key)) decisions.set(decision.key, decision);
    }
  }
  const waiting = new Set([...decisions.values()].map(decisionSourceKey));
  const failed = problemSources.filter((source) => !waiting.has(decisionSourceKey(source)));
  const problems = failed.filter((source) => source.fallback !== 'roster'
    || !failed.some((place) => place !== source && explainsFallback(place, source))).map((source) => {
    const content = contentOf(source);
    return problemFor(source, { error: content?.error ?? null, errorReason: content?.errorReason ?? null });
  });
  if (decisions.size === 0 && problems.length === 0) return EMPTY_DECISION_STATE;
  return { decisions: [...decisions.values()], problems };
}

export interface DecisionSubmission {
  status: 'submitting' | 'noLongerPending' | InteractionOutcome;
  answer: { kind: 'text'; text: string } | { kind: 'allow' } | { kind: 'deny' };
}

export type DecisionPanelItemState = 'waiting' | 'answered' | 'ended' | 'elsewhere' | 'offline' | 'noLongerPending' | 'pendingInTopic';

export interface DecisionPanelItem {
  id: string;
  decision: CompanionDecision;
  state: DecisionPanelItemState;
}

export type DecisionPanelGrowth = 'start' | 'end';

function receiptState(submission: DecisionSubmission | undefined): DecisionPanelItemState | undefined {
  if (submission?.status === 'accepted') return 'answered';
  if (submission?.status === 'ended' || submission?.status === 'noLongerPending') return submission.status;
  return undefined;
}

function missingDecisionState(submission: DecisionSubmission | undefined, offline: boolean): DecisionPanelItemState {
  if (offline) return 'offline';
  if (submission?.status === 'unconfirmed' || submission?.status === 'submitting') return 'waiting';
  if (submission?.status === 'retry') return 'pendingInTopic';
  return 'elsewhere';
}

export function reconcileDecisionPanel(
  previous: readonly DecisionPanelItem[],
  decisions: readonly CompanionDecision[],
  submissionOf: (key: string) => DecisionSubmission | undefined,
  growth: DecisionPanelGrowth,
  isConnected: (deviceId: string) => boolean = () => true,
): readonly DecisionPanelItem[] {
  const remaining = new Map(decisions.map((decision) => [decision.key, decision]));
  let changed = false;
  const next = previous.map((item): DecisionPanelItem => {
    let decision = remaining.get(item.decision.key);
    if (!decision && item.state === 'waiting' && item.decision.requestId === null) {
      decision = [...remaining.values()].find((candidate) =>
        candidate.contentSessionId === item.decision.contentSessionId
        && !previous.some((other) => other.decision.key === candidate.key));
    }
    if (decision) {
      remaining.delete(decision.key);
      const state = receiptState(submissionOf(decision.key)) ?? 'waiting';
      if (decision === item.decision && item.state === state) return item;
      changed = true;
      return { ...item, decision, state };
    }
    const submission = submissionOf(item.decision.key);
    const { deviceId } = item.decision;
    const state = receiptState(submission) ?? missingDecisionState(submission, deviceId !== null && !isConnected(deviceId));
    if (state === item.state) return item;
    changed = true;
    return { ...item, state };
  });
  const added = [...remaining.values()]
    .filter((decision) => decision.requestId !== null
      || !next.some((item) => (item.state === 'waiting' || item.state === 'pendingInTopic')
        && decisionSourceKey(item.decision) === decisionSourceKey(decision)))
    .map((decision): DecisionPanelItem => ({
      id: decision.key, decision, state: receiptState(submissionOf(decision.key)) ?? 'waiting',
    }));
  if (!changed && added.length === 0) return previous;
  return growth === 'start' ? [...added, ...next] : [...next, ...added];
}
