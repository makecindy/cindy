import {
  answerKey as sharedAnswerKey,
  askQuestionOptions as sharedAskQuestionOptions,
  encodeMultiSelectAnswer as sharedEncodeMultiSelectAnswer,
  encodeSingleSelectAnswer as sharedEncodeSingleSelectAnswer,
  interactionKind as sharedInteractionKind,
  interactionPriority,
  normalizeAskQuestions as sharedNormalizeAskQuestions,
  permissionToolName as sharedPermissionToolName,
  planReviewFilePath as sharedPlanReviewFilePath,
  planReviewPlan as sharedPlanReviewPlan,
  readRequestId as sharedReadRequestId,
  remoteInteractionHandling as sharedRemoteInteractionHandling,
  selectActivePendingInteraction as sharedSelectActivePendingInteraction,
  selectionFromAnswer as sharedSelectionFromAnswer,
  type AskQuestion,
  type PendingInteractionLike,
  type PermissionReviewPresentation,
} from '@cindy/maker-shared/interaction';
import { i18n } from '@/i18n';
import { askQuestionsIdentity, readAskUserDraftFor, type AskUserDraft } from '@/session/interactionDraftStore';

export {
  answerKey,
  buildAskQuestionProgressSummary,
  buildAskQuestionReviewPresentation,
  buildAskUserQuestionDecision,
  buildInteractionResolveActionPresentation,
  buildPendingInteractionQueuePresentation,
  buildPermissionDecision,
  buildPermissionDecisionSummary,
  buildPermissionReviewPresentation,
  buildPlanReviewDecision,
  buildPlanReviewDecisionSummary,
  buildPlanReviewEvidencePresentation,
  buildPluginSetupCancelDecision,
  buildRemotePluginSetupPresentation,
  canStartInteractionResolve,
  encodeMultiSelectAnswer,
  extractPlanOutline,
  formatPermissionInput,
  interactionBlocksRemoteComposer,
  interactionKind,
  normalizeAskQuestions,
  pendingInteractionsBlockRemoteComposer,
  permissionRiskSummary,
  permissionTitle,
  planReviewFilePath,
  planReviewPlan,
  readRequestId,
  remoteInteractionHandling,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
  REMOTE_PLUGIN_SETUP_ACTION_KINDS,
  REMOTE_PLUGIN_SETUP_ERROR_CODES,
  REMOTE_PLUGIN_SETUP_PHASES,
  selectActivePendingInteraction,
  selectionFromAnswer,
  sessionScopedPermissionSuggestions,
  sharedProviderCredentialTrustInfo,
  sortPendingInteractions,
  visibleAskOptions,
  type AskQuestion,
  type AskQuestionReviewPresentation,
  type PermissionReviewPresentation,
  type PlanReviewEvidencePresentation,
  type RemotePluginSetupGroup,
  type RemotePluginSetupPhase,
  type RemotePluginSetupPresentation,
  type RemotePluginSetupStep,
  type SharedProviderCredentialTrustInfo,
} from '@cindy/maker-shared/interaction';

export type MobilePermissionDecisionAction = 'allow-once' | 'always-allow' | 'trust-share';

export function buildMobilePermissionCardState(input: {
  armedDecision: MobilePermissionDecisionAction | null;
  presentation: Pick<PermissionReviewPresentation, 'canAlwaysAllow' | 'riskSummary' | 'title'>;
}): {
  canShowAlwaysAllow: boolean;
  isHighRisk: boolean;
  riskWarningText: string | null;
  title: string;
} {
  const isHighRisk = !!input.presentation.riskSummary;
  const armedHighRisk = isHighRisk && (input.armedDecision === 'allow-once' || input.armedDecision === 'always-allow');
  return {
    canShowAlwaysAllow: input.presentation.canAlwaysAllow && !isHighRisk,
    isHighRisk,
    riskWarningText: input.presentation.riskSummary
      ? (armedHighRisk ? i18n.t('interaction.permission.armedRiskWarning') : input.presentation.riskSummary)
      : null,
    title: armedHighRisk ? i18n.t('interaction.permission.armedHighRiskTitle') : input.presentation.title,
  };
}

export function selectPendingInteractionByRequestId<T extends PendingInteractionLike>(
  interactions: readonly T[],
  requestId: string | null | undefined,
): T | null {
  const fallback = sharedSelectActivePendingInteraction(interactions) as T | null;
  if (!requestId) return fallback;
  const selected = interactions.find((item) => sharedReadRequestId(item) === requestId);
  if (!selected || (fallback && interactionPriority(fallback) < interactionPriority(selected))) return fallback;
  return selected;
}

export function shouldUseFullHeightPendingInteractionSurface(input: {
  activeKind: string | null;
  collapsed?: boolean;
  planViewerState: string;
}): boolean {
  if (input.collapsed) return false;
  if (input.activeKind === 'issue_confirm') return true;
  return input.activeKind === 'plan_review'
    && (input.planViewerState === 'expanded' || input.planViewerState === 'edit');
}

export function isPendingInteractionCollapsed(
  collapsedRequestIds: readonly string[],
  requestId: string | null | undefined,
): boolean {
  if (!requestId) return false;
  return collapsedRequestIds.includes(requestId);
}

export function togglePendingInteractionCollapsed(
  collapsedRequestIds: readonly string[],
  requestId: string,
): string[] {
  if (collapsedRequestIds.includes(requestId)) {
    return collapsedRequestIds.filter((id) => id !== requestId);
  }
  return [...collapsedRequestIds, requestId];
}

const COLLAPSED_REQUEST_ID_LIMIT = 8;

export function prunePendingInteractionCollapsed<T extends PendingInteractionLike>(
  collapsedRequestIds: readonly string[],
  pending: readonly T[],
  options: { authoritative: boolean },
): readonly string[] {
  if (collapsedRequestIds.length === 0) return collapsedRequestIds;
  const alive = new Set(
    pending.map((item) => sharedReadRequestId(item)).filter((id): id is string => !!id),
  );
  const next = options.authoritative
    ? collapsedRequestIds.filter((id) => alive.has(id))
    : collapsedRequestIds;
  const bounded = next.length > COLLAPSED_REQUEST_ID_LIMIT
    ? next.slice(next.length - COLLAPSED_REQUEST_ID_LIMIT)
    : next;
  return bounded.length === collapsedRequestIds.length ? collapsedRequestIds : bounded;
}

export function pendingInteractionSummaryText(
  item: PendingInteractionLike,
  questionIndex = 0,
): string | null {
  const kind = sharedInteractionKind(item);
  if (kind === 'ask_user_question') {
    const questions = sharedNormalizeAskQuestions(item.request.questions);
    if (questions.length === 0) return null;
    const index = Number.isInteger(questionIndex)
      ? Math.min(Math.max(questionIndex, 0), questions.length - 1)
      : 0;
    return firstLinePreview(questions[index]?.question);
  }
  if (kind === 'permission') {
    return firstLinePreview(sharedPermissionToolName(item.request));
  }
  if (kind === 'plan_review') {
    return firstLinePreview(sharedPlanReviewPlan(item.request))
      ?? firstLinePreview(sharedPlanReviewFilePath(item.request));
  }
  return null;
}

export function buildCollapsedPendingInteractionPresentation(input: {
  item: PendingInteractionLike;
  queueTitle: string;
  requestId: string | null | undefined;
}): { accessibilityLabel: string; summaryText: string | null } {
  const questionIndex = input.requestId
    ? readAskUserDraftFor(
      input.requestId,
      askQuestionsIdentity(sharedNormalizeAskQuestions(input.item.request.questions)),
    )?.currentIndex ?? 0
    : 0;
  const summaryText = pendingInteractionSummaryText(input.item, questionIndex);
  return {
    accessibilityLabel: i18n.t('interaction.panel.expandPendingCard', {
      title: summaryText ?? input.queueTitle,
    }),
    summaryText,
  };
}

function withoutAskKey(keys: string[] | undefined, key: string): string[] | undefined {
  if (!keys?.includes(key)) return keys;
  return keys.filter((entry) => entry !== key);
}

function commitAskDraftBuffer(question: AskQuestion, draft: AskUserDraft): AskUserDraft {
  const options = sharedAskQuestionOptions(question);
  const isMulti = question.multiSelect === true;
  const canCombineSingleAnswer = !isMulti && options.length > 0 && !question.answerConstraints;
  const key = sharedAnswerKey(question);
  const previous = draft.answers[key];
  const wasSkipped = draft.skippedKeys?.includes(key) === true;
  const hasSelection = options.some((option) => draft.selectedLabels.includes(option.label))
    || draft.customInput.trim().length > 0;
  const selectedOption = canCombineSingleAnswer
    ? options.find((option) => draft.selectedLabels.includes(option.label))?.label ?? ''
    : '';
  const buffer = isMulti
    ? (hasSelection ? sharedEncodeMultiSelectAnswer(options, new Set(draft.selectedLabels), draft.customInput) : '')
    : canCombineSingleAnswer
      ? sharedEncodeSingleSelectAnswer(selectedOption, draft.customInput.trim())
      : draft.showCustomInput || options.length === 0 ? draft.customInput.trim() : previous ?? '';
  const empty = buffer.trim().length === 0;
  if (empty ? wasSkipped && (previous ?? '') === '' : buffer === previous && !wasSkipped) return draft;
  const answers = { ...draft.answers };
  if (empty) delete answers[key];
  else answers[key] = buffer;
  return {
    ...draft,
    answers,
    confirmedKeys: withoutAskKey(draft.confirmedKeys, key),
    skippedKeys: withoutAskKey(draft.skippedKeys, key),
  };
}

export function mergeAskFollowUpIntoDraft(
  questions: AskQuestion[],
  answers: Record<string, string>,
  existing: AskUserDraft | null,
  questionsIdentity: string,
): AskUserDraft {
  const existingIndex = Math.min(Math.max(existing?.currentIndex ?? 0, 0), Math.max(0, questions.length - 1));
  const answeredIndex = questions.findIndex((question) => Boolean(answers[sharedAnswerKey(question)]?.trim()));
  const kept = existing && answeredIndex >= 0 && answeredIndex !== existingIndex
    ? commitAskDraftBuffer(questions[existingIndex], existing)
    : existing;
  const merged = { ...kept?.answers, ...answers };
  const skippedKeys = (kept?.skippedKeys ?? []).filter((key) => !answers[key]?.trim());
  const selection = answeredIndex >= 0
    ? sharedSelectionFromAnswer(
      { ...questions[answeredIndex], options: sharedAskQuestionOptions(questions[answeredIndex]) },
      merged[sharedAnswerKey(questions[answeredIndex])],
    )
    : null;
  return {
    answers: merged,
    ...(kept?.confirmedKeys !== undefined ? { confirmedKeys: kept.confirmedKeys } : {}),
    ...(skippedKeys.length ? { skippedKeys } : {}),
    currentIndex: answeredIndex >= 0 ? answeredIndex : existingIndex,
    customInput: selection?.customInput ?? existing?.customInput ?? '',
    questionsIdentity,
    selectedLabels: selection ? [...selection.selectedLabels] : [...(existing?.selectedLabels ?? [])],
    showCustomInput: selection ? selection.showCustomInput : existing?.showCustomInput ?? false,
  };
}

export function canCollapsePendingInteraction(item: PendingInteractionLike | null | undefined): boolean {
  return !!item && sharedRemoteInteractionHandling(item) === 'resolvable';
}

const SUMMARY_PREVIEW_MAX_LENGTH = 80;

function firstLinePreview(value: string | null | undefined): string | null {
  if (typeof value !== 'string') return null;
  const line = value
    .split('\n')
    .map((entry) => entry.replace(/^\s*#{1,6}\s*/, '').trim())
    .find((entry) => entry.length > 0);
  if (!line) return null;
  return line.length > SUMMARY_PREVIEW_MAX_LENGTH
    ? `${line.slice(0, SUMMARY_PREVIEW_MAX_LENGTH - 1)}…`
    : line;
}

export function isPlanReviewResolveBusy(input: { busy: boolean }): boolean {
  return input.busy;
}

export interface InteractionResolveTransport {
  resolveInteraction(requestId: string, decision: Record<string, unknown>): Promise<{ accepted: boolean } | void>;
  getPendingInteractions(sessionId: string): Promise<readonly PendingInteractionLike[]>;
}

const RESOLVE_TRANSIENT_SEND_RETRIES = 3;
const RESOLVE_TRANSIENT_SEND_BACKOFF_MS = 300;

function isRetryableResolveTransportError(err: unknown): boolean {
  const code = (err as { code?: unknown } | null)?.code;
  const message = err instanceof Error ? err.message : String(err);
  return (
    code === 'NOT_CONNECTED' ||
    code === 'BACKPRESSURE' ||
    message.includes('NOT_CONNECTED') ||
    message.includes('BACKPRESSURE')
  );
}

export async function resolveInteractionResilient(
  transport: InteractionResolveTransport,
  sessionId: string,
  requestId: string,
  decision: Record<string, unknown>,
  opts: { sleep?: (ms: number) => Promise<void> } = {},
): Promise<void> {
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
  let lastErr: unknown;
  for (let attempt = 0; attempt <= RESOLVE_TRANSIENT_SEND_RETRIES; attempt++) {
    let receipt: { accepted: boolean } | void;
    try {
      receipt = await transport.resolveInteraction(requestId, decision);
    } catch (err) {
      lastErr = err;
      if (attempt < RESOLVE_TRANSIENT_SEND_RETRIES && isRetryableResolveTransportError(err)) {
        await sleep(RESOLVE_TRANSIENT_SEND_BACKOFF_MS * 2 ** attempt);
        continue;
      }
      break;
    }
    if (receipt?.accepted === false) throw new Error(i18n.t('interaction.panel.decisionNotAccepted'));
    return;
  }
  try {
    const pending = await transport.getPendingInteractions(sessionId);
    if (!pending.some((item) => sharedReadRequestId(item) === requestId)) return;
  } catch {
  }
  throw lastErr;
}
