import { formatCommandArguments } from './commandDisplay.js';
import { findInlineCodeRanges } from './mathMarkdown.js';
import { presentationText, type PresentationLocalizer } from './presentationLocalization.js';
export { splitQuestionReferences } from './questionReferences.js';

export interface InteractionRequestLike {
  kind?: string;
  requestId?: string;
  [key: string]: unknown;
}

export interface PendingInteractionLike {
  /** Local presentation only: an answer already being edited keeps focus. */
  retainedDraft?: boolean;
  request: InteractionRequestLike;
  persistId?: string;
}

/** Only server-authored form fields carry these restrictions. */
export interface AskAnswerConstraints {
  required: boolean;
  choices?: string[];
  minLength?: number;
  maxLength?: number;
}

export interface AskQuestionOption {
  label: string;
  description?: string;
  preview?: string;
  recommended?: boolean;
}

const recommendationWord = /recommended|推荐|推薦/i;
const recommendationPrefix = /^(?:\s*(?:recommended|推荐|推薦)\s*(?:[:：—–]|-[ \t]))+\s*/i;
const recommendationSuffix = /(?:[ \t]-[ \t]+|[–—·]\s*)(?:recommended|推荐|推薦)\s*$/i;
const recommendationBrackets: Record<string, string> = { '(': ')', '（': '）', '[': ']', '【': '】', '{': '}' };
// A bare tag ends at its closing bracket. For a reason, remove just the word and
// its separator so nested punctuation, code and the original explanation survive.
const bracketedRecommendation = /([ \t]?)([([（【{])\s*(?:recommended|推荐|推薦)\s*(?:([)\]）】}])([ \t]?)|[,，、:：—–-][ \t]*)/gi;

/** Only paired brackets in prose can enclose a tag; a closing bracket inside code doesn't count. */
function optionBracketPairs(label: string): Set<number> {
  const pairs = new Set<number>();
  const stack: number[] = [];
  const codeRanges = findInlineCodeRanges(label);
  let rangeIndex = 0;
  for (const match of label.matchAll(/[()[\]{}（）【】]/g)) {
    const bracket = match[0];
    const index = match.index;
    while (rangeIndex < codeRanges.length && codeRanges[rangeIndex][1] <= index) rangeIndex++;
    if (codeRanges[rangeIndex]?.[0] <= index) continue;
    if (recommendationBrackets[bracket]) {
      stack.push(index);
    } else {
      const open = stack.at(-1);
      if (open !== undefined && recommendationBrackets[label[open]] === bracket) {
        pairs.add(open);
        stack.pop();
      }
    }
  }
  return pairs;
}

/** Display projection only. Selection, drafts and answers use the original option.label. */
export function parseRecommendedOptionLabel(label: string, explicitRecommended = false) {
  if (!recommendationWord.test(label)) return { displayLabel: label, recommended: explicitRecommended === true };

  const pairs = optionBracketPairs(label);
  const stripped = label.replace(bracketedRecommendation, (
    match, left: string, open: string, close: string | undefined, right: string | undefined, offset: number,
  ) => {
    if (!pairs.has(offset + left.length) || (close && close !== recommendationBrackets[open])) return match;
    if (!close) return left + open;
    const before = label[offset - 1] ?? '';
    const after = label[offset + match.length] ?? '';
    if (!before || !after || /^[：:，,.。;；!?！？)）]/.test(after)) return '';
    const joinsWords = /[a-z0-9]/i.test(before) && /[a-z0-9]/i.test(after);
    return left || right || joinsWords ? ' ' : '';
  });
  const cleaned = stripped.replace(recommendationPrefix, '').replace(recommendationSuffix, '');
  const detected = cleaned !== label;
  return { displayLabel: detected ? cleaned.trim() || label : label, recommended: detected || explicitRecommended === true };
}

/** Only a byte-for-byte match with an offered choice can mark an answer as recommended. */
export function presentAskAnswerItem(answer: string, options: readonly AskQuestionOption[]) {
  const option = options.find(({ label }) => label === answer);
  return option ? parseRecommendedOptionLabel(option.label, option.recommended) : { displayLabel: answer, recommended: false };
}

/** Prefer a spoken raw label, then its display alias. Callers handle ambiguous aliases explicitly. */
export function matchSpokenAskOptionIndices(value: string, labels: readonly string[], normalize: (label: string) => string): number[] {
  const exact = labels.flatMap((label, index) => normalize(label) === value ? [index] : []);
  return exact.length ? exact : labels.flatMap((label, index) =>
    normalize(parseRecommendedOptionLabel(label).displayLabel) === value ? [index] : []);
}

export interface AskQuestionResponder {
  kind: 'owner' | 'shared_member';
  memberId?: string;
  displayName?: string;
}

export interface AskQuestion {
  /** Stable provider identity; absent on legacy questions. */
  id?: string;
  question: string;
  header?: string;
  options?: AskQuestionOption[];
  multiSelect?: boolean;
  answerConstraints?: AskAnswerConstraints;
}

export type AskQuestionItemStatus = 'answered' | 'skipped' | 'unanswered' | 'withdrawn';

export interface ClassifiedAskQuestionItem {
  question: AskQuestion;
  key: string;
  status: AskQuestionItemStatus;
  answerItems: string[];
}

export interface AskUserCardClassification {
  kind: 'answered' | 'partial' | 'skipped' | 'unanswered' | 'withdrawn';
  items: ClassifiedAskQuestionItem[];
  answeredCount: number;
  skippedCount: number;
  unansweredCount: number;
  withdrawnCount: number;
  unansweredQuestions: AskQuestion[];
  withdrawalReason?: string;
  answeredBy?: AskQuestionResponder;
  canFollowUp: boolean;
}

export interface AskQuestionContextMessage {
  clientId?: string;
  id?: string;
  role: string;
  text?: string;
  toolUseId?: string;
  askUserRequestId?: string;
  /** True when the message renders one or more images (assistant inline image or tool media). */
  hasImage?: boolean;
  /** Optional image URLs/paths produced by this message (for explicit filename/URL matching). */
  imageRefs?: readonly string[];
}

export interface AskQuestionContextTarget {
  clientId: string;
  kind: 'image' | 'context';
}

export interface AskUserFollowUpEntry {
  status: 'sent' | 'sending';
  clientId: string;
}

const NATIVE_REPLY_OPEN = '<send_user_message_question_reply>\n';
const NATIVE_REPLY_CLOSE = '\n</send_user_message_question_reply>';
const LATE_ANSWER_CONTEXT = `\n\n<cindy_question_context>\nThis is a delayed answer to an earlier question. Check the current task state and whether the question still applies before acting; do not repeat work already completed. This context is added by Cindy, not part of the user's answer or new authorization.\n</cindy_question_context>`;

/** Every answer to an async question is delivered under this input identity. */
export const ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX = 'question-reply:';
/** The answer already shows on its question card, so the conversation does not repeat it. */
export const ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX = `${ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX}answered:`;
/** Follow-up replies to expired/partial history ask_user cards carry this deterministic prefix. */
export const ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX = `${ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX}followup:`;

export function isAsyncQuestionReplyClientId(clientId: unknown): boolean {
  return typeof clientId === 'string' && clientId.startsWith(ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX);
}

export function isAnsweredAsyncQuestionClientId(clientId: unknown): boolean {
  return typeof clientId === 'string' && clientId.startsWith(ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX);
}

/** Extract the original question requestId from a persisted answered-reply clientId. */
export function answeredAsyncQuestionRequestId(clientId: unknown): string | null {
  if (!isAnsweredAsyncQuestionClientId(clientId)) return null;
  const rest = (clientId as string).slice(ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX.length);
  if (!rest) return null;
  const sep = rest.lastIndexOf(':');
  return sep > 0 ? rest.slice(0, sep) : rest;
}

export type AsyncQuestionPlacementRole =
  | { kind: 'answered-ask'; requestId: string; optimisticTail?: boolean }
  | { kind: 'answer-reply'; requestId: string }
  | null;

/**
 * Async questions persist their `ask_user` row when asked (before any proposal prose or
 * concurrent work), while the user's answer lands later as a hidden `question-reply:answered:`
 * row. Move paired answered cards to immediately after their reply slot so the Q/A appears
 * where the user answered instead of jumping back toward the start of the turn.
 */
export function placeAnsweredAsyncQuestionsAtReplies<T>(
  rows: readonly T[],
  classify: (row: T) => AsyncQuestionPlacementRole,
  relocate?: (askRow: T, replyRow: T | null) => T,
): readonly T[] {
  const replyIndexByRequestId = new Map<string, number>();
  const roles = new Array<AsyncQuestionPlacementRole>(rows.length);
  let hasAnsweredAsk = false;
  for (let index = 0; index < rows.length; index += 1) {
    const role = classify(rows[index]);
    roles[index] = role;
    if (role?.kind === 'answer-reply' && role.requestId && !replyIndexByRequestId.has(role.requestId)) {
      replyIndexByRequestId.set(role.requestId, index);
    } else if (role?.kind === 'answered-ask' && role.requestId) {
      hasAnsweredAsk = true;
    }
  }
  if (!hasAnsweredAsk) return rows;

  const movedIndexes = new Set<number>();
  const afterReply = new Map<number, T[]>();
  const tail: T[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    const role = roles[index];
    if (role?.kind !== 'answered-ask' || !role.requestId) continue;
    const replyIndex = replyIndexByRequestId.get(role.requestId);
    if (replyIndex !== undefined && replyIndex > index) {
      movedIndexes.add(index);
      const bucket = afterReply.get(replyIndex);
      const placed = relocate ? relocate(rows[index], rows[replyIndex]) : rows[index];
      if (bucket) bucket.push(placed);
      else afterReply.set(replyIndex, [placed]);
    } else if (replyIndex === undefined && role.optimisticTail === true && index < rows.length - 1) {
      movedIndexes.add(index);
      tail.push(relocate ? relocate(rows[index], null) : rows[index]);
    }
  }
  if (movedIndexes.size === 0) return rows;

  const result: T[] = [];
  for (let index = 0; index < rows.length; index += 1) {
    if (!movedIndexes.has(index)) result.push(rows[index]);
    const inserted = afterReply.get(index);
    if (inserted) result.push(...inserted);
  }
  if (tail.length > 0) result.push(...tail);
  return result;
}

function asyncQuestionReplies(questions: readonly AskQuestion[], answers: Record<string, string>) {
  return questions.flatMap((q) => {
    const answer = answers[answerKey(q)] ?? answers[q.question] ?? (q.header ? answers[q.header] : undefined);
    if (typeof answer !== 'string' || !answer.trim()) return [];
    return [{
      ...(q.id ? { questionItemId: q.id } : {}),
      question: q.question,
      answer: q.options?.some(({ label }) => label === answer) ? answer : answer.trim(),
    }];
  });
}

function readableQuestionReplies(replies: readonly { question: string; answer: string }[]): string {
  return replies.map(({ question, answer }) => {
    const quoted = question.split('\n').map((line) => `> ${line}`).join('\n');
    return answer ? `${quoted}\n\n${answer}` : quoted;
  }).join('\n\n');
}

function asyncQuestionAttachmentReplies(questions: readonly AskQuestion[]) {
  return questions.map((q) => ({ ...(q.id ? { questionItemId: q.id } : {}), question: q.question, answer: '' }));
}

/** A late answer is ordinary user input, with the original question attached. This is the text the model receives. */
export function formatAsyncQuestionSupplement(
  questions: readonly AskQuestion[],
  answers: Record<string, string>,
  context?: { late?: boolean; hasAttachments?: boolean },
): string {
  const replies = asyncQuestionReplies(questions, answers);
  const resolvedReplies = replies.length ? replies : context?.hasAttachments ? asyncQuestionAttachmentReplies(questions) : [];
  if (!resolvedReplies.length) return '';
  const message = questions.length && questions.every((q) => q.id?.startsWith('["request_user_input_async",'))
    ? `${NATIVE_REPLY_OPEN}${JSON.stringify(resolvedReplies)}${NATIVE_REPLY_CLOSE}`
    : readableQuestionReplies(resolvedReplies);
  return context?.late ? `${message}${LATE_ANSWER_CONTEXT}` : message;
}

/** The same answer as people read it in history and queues: the question, then the answer. */
export function formatAsyncQuestionReplyDisplay(
  questions: readonly AskQuestion[],
  answers: Record<string, string>,
  context?: { hasAttachments?: boolean },
): string {
  const replies = asyncQuestionReplies(questions, answers);
  const resolvedReplies = replies.length ? replies : context?.hasAttachments ? asyncQuestionAttachmentReplies(questions) : [];
  return readableQuestionReplies(resolvedReplies);
}

/**
 * Parse a Cindy-wrapped async question reply back to its exact display text and whether
 * any reply carried user-authored answer text (as opposed to a pure-image quote of only
 * the agent's question). Returns null when `text` is not a recognized Cindy reply wrapper.
 */
export function parseAsyncQuestionReplyWireText(
  text: string,
): { displayText: string; hasAuthoredAnswer: boolean; isNativeFormat: boolean } | null {
  const hasLateContext = text.endsWith(LATE_ANSWER_CONTEXT);
  const body = hasLateContext ? text.slice(0, -LATE_ANSWER_CONTEXT.length) : text;
  if (body.startsWith(NATIVE_REPLY_OPEN) && body.endsWith(NATIVE_REPLY_CLOSE)) {
    try {
      const replies: unknown = JSON.parse(body.slice(NATIVE_REPLY_OPEN.length, -NATIVE_REPLY_CLOSE.length));
      if (
        Array.isArray(replies) &&
        replies.length > 0 &&
        replies.every(
          (reply): reply is { question: string; answer: string } =>
            isRecord(reply) && typeof reply.question === 'string' && typeof reply.answer === 'string',
        )
      ) {
        return {
          displayText: readableQuestionReplies(replies),
          hasAuthoredAnswer: replies.some((reply) => reply.answer.trim().length > 0),
          isNativeFormat: true,
        };
      }
    } catch {
      return null;
    }
    return null;
  }
  if (!hasLateContext || !body) return null;
  // Non-native late reply: `> question\n\nanswer`, or `> question` for pure-image attachment.
  const hasAuthoredAnswer = body.split('\n').some((line) => line.length > 0 && !line.startsWith('> '));
  return { displayText: body, hasAuthoredAnswer, isNativeFormat: false };
}

/** Rows saved before the display text existed hold the model's copy; read them back as question and answer. */
export function asyncQuestionReplyDisplayText(text: string): string {
  const parsed = parseAsyncQuestionReplyWireText(text);
  if (parsed) return parsed.displayText;
  return text.endsWith(LATE_ANSWER_CONTEXT) ? text.slice(0, -LATE_ANSWER_CONTEXT.length) : text;
}

/** Keep selected choices and typed text editable when an obsolete card becomes a supplement. */
export function withdrawnQuestionDraftText(customInput: string, selectedLabels: Iterable<string>, savedAnswer?: string): string {
  const selected = [...selectedLabels];
  if (selected.length) return [...selected.filter((label) => label !== customInput.trim()), ...(customInput ? [customInput] : [])].join('\n');
  if (customInput) return customInput;
  if (!savedAnswer) return '';
  try {
    const decoded = JSON.parse(savedAnswer);
    if (Array.isArray(decoded) && decoded.every((value) => typeof value === 'string')) return decoded.join('\n');
  } catch { /* A plain single answer needs no decoding. */ }
  return savedAnswer;
}

/** Only a confirmed cancellation permits delivery as a new user message. A
 * missing pending request alone cannot distinguish expiry from an accepted
 * answer whose receipt was lost (including an answer on another device). */
export async function asyncQuestionNeedsSupplement(
  resolve: () => Promise<{ accepted: boolean } | void>,
  readMessage: () => Promise<unknown>,
  requestId: string,
): Promise<boolean> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const receipt = await Promise.race([
      resolve(),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Interaction receipt timeout')), 15_000);
      }),
    ]);
    if (receipt && receipt.accepted === true) return false;
  } catch {
    // Read the original Host row before deciding whether another delivery is safe.
  } finally {
    if (timer) clearTimeout(timer);
  }
  const raw = await readMessage();
  const content = typeof raw === 'string' ? JSON.parse(raw) : raw;
  if (content && typeof content === 'object' && 'requestId' in content && content.requestId === requestId && 'status' in content) {
    if (content.status === 'answered') return false;
    if (content.status === 'cancelled') return true;
  }
  throw new Error('Interaction decision was not confirmed');
}

export interface IssueDraft {
  title: string;
  body: string;
  type: 'bug' | 'feature';
}

export interface IssueEnv {
  appVersion: string;
  platform: string;
  arch: string;
  osVersion?: string;
  harness?: 'Claude Code' | 'Codex' | 'Pi' | 'ACP';
  modelId?: string;
}

export interface IssueConfirmPayload {
  draft: IssueDraft;
  env: IssueEnv;
}

export interface PermissionReviewPresentation {
  sourceDescription?: string;
  autoReviewUnavailable: boolean;
  autoReviewQuotaExhausted?: true;
  /** Why Auto-review asked; null for ordinary Ask-mode prompts. */
  autoReviewReason: string | null;
  canAlwaysAllow: boolean;
  code: string;
  description: string | null;
  riskSummary: string | null;
  summary: InteractionDecisionSummary;
  title: string;
  toolName: string;
}

export interface AskQuestionReviewPresentation {
  allowsCustomAnswer: boolean;
  current: AskQuestion | null;
  currentIndex: number;
  currentNumber: number;
  header: string | null;
  multiSelect: boolean;
  optionCount: number;
  pageLabel: string;
  summary: InteractionDecisionSummary;
  title: string;
  totalCount: number;
}

export interface IssueConfirmReviewPresentation {
  bodyCharCount: number;
  canSubmit: boolean;
  envLabel: string;
  issueTypeLabel: string;
  summary: InteractionDecisionSummary;
  titleCharCount: number;
}

export interface PlanOutlineItem {
  id: string;
  title: string;
  level: 1 | 2 | 3;
  line: number;
  preview: string;
}

export interface PlanReviewEvidencePresentation {
  compactPath: string | null;
  fileName: string | null;
  filePath: string | null;
  hasPlanText: boolean;
  outlineItems: PlanOutlineItem[];
  outlineOverflowCount: number;
  outlineTotalCount: number;
  summary: InteractionDecisionSummary;
}

export interface InteractionDecisionSummary {
  title: string;
  detail: string;
}

export interface InteractionResolveActionPresentation {
  disabled: boolean;
  disabledReason: string | null;
  label: string;
}

export interface PendingInteractionQueueItemPresentation {
  active: boolean;
  kind: string;
  label: string;
  positionLabel: string;
  requestId: string | null;
  title: string;
}

export interface PendingInteractionQueuePresentation {
  active: PendingInteractionQueueItemPresentation | null;
  countLabel: string;
  hint: string;
  items: PendingInteractionQueueItemPresentation[];
  overflowCount: number;
  readOnly: boolean;
  title: string;
  totalCount: number;
}

export function buildInteractionResolveActionPresentation(input: {
  armed?: boolean;
  busy?: boolean;
  busyLabel?: string;
  confirmLabel?: string;
  invalidReason?: string | null;
  label: string;
  readOnlyReason?: string | null;
  requestId?: string | null;
}, localizer?: PresentationLocalizer): InteractionResolveActionPresentation {
  if (input.readOnlyReason) {
    return {
      disabled: true,
      disabledReason: input.readOnlyReason,
      label: input.label,
    };
  }
  if (!input.requestId) {
    return {
      disabled: true,
      disabledReason: presentationText(localizer, 'interaction.panel.missingRequestId', '这个远程交互缺少 requestId，无法回传决定。'),
      label: input.label,
    };
  }
  if (input.busy) {
    return {
      disabled: true,
      disabledReason: presentationText(localizer, 'interaction.panel.submittingHint', '正在把决定回传到电脑端，请不要重复提交。'),
      label: input.busyLabel
        ?? presentationText(localizer, 'interaction.presentation.action.submitting', '提交中'),
    };
  }
  if (input.invalidReason) {
    return {
      disabled: true,
      disabledReason: input.invalidReason,
      label: input.label,
    };
  }
  return {
    disabled: false,
    disabledReason: null,
    label: input.armed && input.confirmLabel ? input.confirmLabel : input.label,
  };
}

export function canStartInteractionResolve(input: {
  requestId?: string | null;
  submittingRequestId?: string | null;
}): boolean {
  return !!input.requestId && input.submittingRequestId !== input.requestId;
}

export function buildPermissionDecisionSummary(input: {
  toolName: string;
  riskSummary: string | null;
  canAlwaysAllow: boolean;
}, localizer?: PresentationLocalizer): InteractionDecisionSummary {
  if (input.riskSummary) {
    return {
      title: presentationText(localizer, 'interaction.presentation.permission.highRiskTitle', '高风险授权需要二次确认'),
      detail: presentationText(localizer, 'interaction.presentation.permission.highRiskDetail', '先核对命令内容，再点一次确认允许；不确定就拒绝。'),
    };
  }
  if (input.canAlwaysAllow) {
    return {
      title: presentationText(localizer, 'interaction.presentation.permission.sessionAllowTitle', '可以只允许一次，也可以本任务总是允许'),
      detail: presentationText(localizer, 'interaction.presentation.permission.tool', `工具: ${input.toolName}`, { tool: input.toolName }),
    };
  }
  return {
    title: presentationText(localizer, 'interaction.presentation.permission.allowTitle', '允许后电脑端会继续执行'),
    detail: presentationText(localizer, 'interaction.presentation.permission.tool', `工具: ${input.toolName}`, { tool: input.toolName }),
  };
}

export function buildPermissionReviewPresentation(
  request: InteractionRequestLike,
  localizer?: PresentationLocalizer,
): PermissionReviewPresentation {
  const toolName = permissionToolName(request);
  const input = permissionInput(request);
  const riskSummary = permissionRiskSummary(request, localizer);
  const canAlwaysAllow = sessionScopedPermissionSuggestions(request.suggestions).length > 0;
  const sourceDescription = permissionSourceDescription(request);
  let description = permissionDescription(request);
  // IM retains its combined body; UI titles must describe the operation only.
  if (sourceDescription && description?.startsWith(sourceDescription)) {
    if (description === sourceDescription) description = null;
    else if (description.startsWith(`${sourceDescription}\n\n`)) {
      description = readString(description.slice(sourceDescription.length + 2));
    }
  }

  return {
    autoReviewUnavailable: permissionAutoReviewUnavailable(request),
    ...(permissionAutoReviewUnavailable(request) && isRecord(request.metadata) && request.metadata.autoReviewUnavailableReason === 'quota_exhausted'
      ? { autoReviewQuotaExhausted: true as const } : {}),
    autoReviewReason: permissionAutoReviewUnavailable(request) ? null : permissionAutoReviewReason(request),
    ...(sourceDescription ? { sourceDescription } : {}),
    canAlwaysAllow,
    code: formatPermissionInput(toolName, input),
    description,
    riskSummary,
    summary: buildPermissionDecisionSummary({ toolName, riskSummary, canAlwaysAllow }, localizer),
    title: permissionTitle(request, localizer),
    toolName,
  };
}

export function buildAskQuestionProgressSummary(input: {
  currentIndex: number;
  total: number;
  multiSelect: boolean;
}, localizer?: PresentationLocalizer): InteractionDecisionSummary {
  const total = Math.max(1, input.total);
  const current = Math.min(Math.max(0, input.currentIndex), total - 1) + 1;
  return {
    title: presentationText(localizer, 'interaction.presentation.ask.progress', `第 ${current}/${total} 个问题`, {
      current,
      total,
    }),
    detail: input.multiSelect
      ? presentationText(localizer, 'interaction.presentation.ask.multiSelect', '可多选，也可以输入其他回答。')
      : presentationText(localizer, 'interaction.presentation.ask.singleSelect', '选择一个回答，或输入其他回答。'),
  };
}

export function buildAskQuestionReviewPresentation(input: {
  currentIndex: number;
  questions: readonly AskQuestion[];
}, localizer?: PresentationLocalizer): AskQuestionReviewPresentation {
  const totalCount = input.questions.length;
  if (totalCount === 0) {
    return {
      allowsCustomAnswer: false,
      current: null,
      currentIndex: 0,
      currentNumber: 0,
      header: null,
      multiSelect: false,
      optionCount: 0,
      pageLabel: '0/0',
      summary: {
        title: presentationText(localizer, 'interaction.presentation.ask.emptyTitle', '没有具体问题'),
        detail: presentationText(localizer, 'interaction.presentation.ask.emptyDetail', '可以提交空回答让电脑端继续。'),
      },
      title: presentationText(localizer, 'interaction.presentation.ask.waiting', 'Agent 正在等待确认'),
      totalCount: 0,
    };
  }

  const currentIndex = Math.min(Math.max(0, input.currentIndex), totalCount - 1);
  const current = input.questions[currentIndex] ?? null;
  const multiSelect = current?.multiSelect === true;
  const optionCount = current?.options?.length ?? 0;
  const currentNumber = currentIndex + 1;

  return {
    allowsCustomAnswer: true,
    current,
    currentIndex,
    currentNumber,
    header: current?.header?.trim() || null,
    multiSelect,
    optionCount,
    pageLabel: `${currentNumber}/${totalCount}`,
    summary: buildAskQuestionProgressSummary({
      currentIndex,
      total: totalCount,
      multiSelect,
    }, localizer),
    title: current?.question
      || presentationText(localizer, 'interaction.presentation.ask.waiting', 'Agent 正在等待确认'),
    totalCount,
  };
}

export function buildPlanReviewDecisionSummary(input: {
  outlineCount: number;
  hasFilePath: boolean;
  edited: boolean;
}, localizer?: PresentationLocalizer): InteractionDecisionSummary {
  const outline = input.outlineCount > 0
    ? presentationText(localizer, 'interaction.presentation.plan.outlineCount', `${input.outlineCount} 个章节`, { count: input.outlineCount })
    : presentationText(localizer, 'interaction.presentation.plan.noOutline', '无章节目录');
  const file = input.hasFilePath
    ? presentationText(localizer, 'interaction.presentation.plan.hasFile', '有计划文件')
    : presentationText(localizer, 'interaction.presentation.plan.noFile', '无计划文件路径');
  return {
    title: input.edited
      ? presentationText(localizer, 'interaction.presentation.plan.editedTitle', '已编辑计划，批准后按当前版本执行')
      : presentationText(localizer, 'interaction.presentation.plan.approveTitle', '批准后电脑端会按计划继续执行'),
    detail: `${outline} · ${file}`,
  };
}

export function buildPlanReviewEvidencePresentation(input: {
  edited: boolean;
  filePath?: string | null;
  maxOutlineItems?: number;
  plan: string;
}, localizer?: PresentationLocalizer): PlanReviewEvidencePresentation {
  const outline = extractPlanOutline(input.plan);
  const maxOutlineItems = Math.max(0, Math.floor(input.maxOutlineItems ?? 3));
  const filePath = input.filePath?.trim() || null;
  const outlineItems = maxOutlineItems === 0 ? [] : outline.slice(0, maxOutlineItems);

  return {
    compactPath: filePath ? compactPlanReviewPath(filePath) : null,
    fileName: filePath ? basenameFromPath(filePath) : null,
    filePath,
    hasPlanText: input.plan.trim().length > 0,
    outlineItems,
    outlineOverflowCount: Math.max(0, outline.length - outlineItems.length),
    outlineTotalCount: outline.length,
    summary: buildPlanReviewDecisionSummary({
      edited: input.edited,
      hasFilePath: !!filePath,
      outlineCount: outline.length,
    }, localizer),
  };
}

export function buildIssueConfirmDecisionSummary(input: {
  type: IssueDraft['type'];
  canSubmit: boolean;
}): InteractionDecisionSummary {
  return {
    title: input.canSubmit ? '草稿完整，可以确认提交' : '补齐标题和正文后才能提交',
    detail: input.type === 'bug' ? '类型: Bug' : '类型: Feature',
  };
}

export function buildIssueConfirmReviewPresentation(input: {
  draft: IssueDraft;
  env: IssueEnv;
  uiLanguage?: string;
}): IssueConfirmReviewPresentation {
  const title = input.draft.title.trim();
  const body = input.draft.body.trim();
  const canSubmit = title.length > 0 && body.length > 0;
  const envParts = [
    input.env.appVersion,
    input.env.platform,
    input.env.arch,
    input.env.osVersion,
    input.env.harness,
    input.env.modelId,
    input.uiLanguage,
  ].filter((part): part is string => typeof part === 'string' && part.trim().length > 0);

  return {
    bodyCharCount: body.length,
    canSubmit,
    envLabel: envParts.join(' / '),
    issueTypeLabel: input.draft.type === 'bug' ? 'Bug' : 'Feature',
    summary: buildIssueConfirmDecisionSummary({
      type: input.draft.type,
      canSubmit,
    }),
    titleCharCount: title.length,
  };
}

export function interactionKind(item: PendingInteractionLike): string {
  return typeof item.request.kind === 'string' ? item.request.kind : 'interaction';
}

export function interactionDisplayTitle(kind: string, localizer?: PresentationLocalizer): string {
  const known = ['plan_review', 'permission', 'ask_user_question', 'issue_confirm', 'plugin_setup', 'input_handoff', 'phone_diagnostics'];
  const key = known.includes(kind) ? kind : 'fallback';
  const fallback: Record<string, string> = {
    plan_review: '需要确认执行计划',
    permission: '需要授权电脑端操作',
    ask_user_question: '需要回答 Agent 问题',
    issue_confirm: '需要确认 Issue 内容',
    plugin_setup: '需要在电脑端配置插件',
    input_handoff: '需要你代为输入',
    phone_diagnostics: '手机诊断日志',
    fallback: '需要处理远程请求',
  };
  return presentationText(localizer, `interaction.kinds.${key}.title`, fallback[key]);
}

export function interactionDisplayHint(
  kind: string,
  readOnly = false,
  localizer?: PresentationLocalizer,
): string {
  if (readOnly) {
    return presentationText(localizer, 'interaction.presentation.queue.readOnlyHint', '协同只读模式，仅展示电脑端请求。');
  }
  const fallback: Record<string, string> = {
    plan_review: '先看计划，必要时反馈修改，确认后电脑端才继续执行。',
    permission: '只把本次决定回传给当前电脑端任务。',
    ask_user_question: '回答会保存草稿，提交后电脑端继续。',
    issue_confirm: '确认标题和正文后再提交。',
    plugin_setup: '配置要在电脑端完成，这里可以取消这次请求。',
    fallback: '手机版会按桌面端的请求顺序处理。',
  };
  const key = Object.prototype.hasOwnProperty.call(fallback, kind) ? kind : 'fallback';
  return presentationText(localizer, `interaction.presentation.queue.hint.${key}`, fallback[key]);
}

export function interactionKindLabel(kind: string, localizer?: PresentationLocalizer): string {
  const known = ['plan_review', 'permission', 'ask_user_question', 'issue_confirm', 'plugin_setup', 'input_handoff', 'phone_diagnostics'];
  const key = known.includes(kind) ? kind : 'fallback';
  const fallback: Record<string, string> = {
    plan_review: '计划',
    permission: '授权',
    ask_user_question: '问题',
    issue_confirm: 'Issue',
    plugin_setup: '插件',
    input_handoff: '代输入',
    phone_diagnostics: '诊断日志',
    fallback: '请求',
  };
  return presentationText(localizer, `interaction.kinds.${key}.label`, fallback[key]);
}

/**
 * 控制端(手机 / 另一台桌面)对一张待处理交互卡实际能做什么。
 *
 * 被控桌面会把**所有** pending interaction 经 device-link 推给控制端,但控制端
 * 权限 / 提问 / 计划和显式声明支持远程确认的反馈可以在控制端完成:
 * plugin_setup 的 run_action 要开 OAuth 或写可信本地设置(被控端 IPC 边界只放
 * cancel 过来,见 desktop `interactionResolveOrigin`);旧宿主的 issue_confirm 仍须回电脑提交。
 *
 * - `resolvable`:控制端能终结这张卡。
 * - `cancel-only`:控制端做不完,但能取消,把会话从等待里放出来。
 * - `desktop-only`:控制端只能展示,等被控端处理。
 */
export type RemoteInteractionHandling = 'resolvable' | 'cancel-only' | 'desktop-only';

const REMOTE_RESOLVABLE_KINDS = new Set(['permission', 'ask_user_question', 'plan_review']);

export function remoteInteractionHandling(item: PendingInteractionLike): RemoteInteractionHandling {
  const kind = interactionKind(item);
  if (REMOTE_RESOLVABLE_KINDS.has(kind)) return 'resolvable';
  if (kind === 'issue_confirm' && item.request.remoteConfirmSupported === true) return 'resolvable';
  if (kind === 'ghost_grant_confirm' && item.request.remoteConfirmSupported === true) return 'resolvable';
  // 代输入: the controller fills each step through the signed per-step channel
  // and sends value-less decisions (done / cancel / stay / refresh) through resolve.
  if (kind === 'phone_diagnostics') return 'resolvable';
  if (kind === 'input_handoff') return item.request.terminal === true ? 'desktop-only' : 'resolvable';
  // `cancel-only` 必须与 buildPluginSetupCancelDecision 判定一致,否则调用方只看
  // handling 就以为「能取消」,而实际拿不到 decision(#530 review):
  // - terminal 快照是被控端收尾展示用的最后一帧,已经不 actionable;
  // - revision 缺失 / 非法时被控端无法裁决这条命令,也就没有取消入口。
  if (kind === 'plugin_setup' && item.request.terminal !== true
    && pluginSetupCancelRevision(item.request) !== null) {
    return 'cancel-only';
  }
  return 'desktop-only';
}

/**
 * 这张卡是否有资格独占控制端输入框。
 *
 * 只有控制端能终结的卡才可以——控制端做不完的卡若也替换输入框,用户既处理不了
 * 卡、又发不出消息,整个会话在手机上被锁死(只能回电脑端解),这是必须避免的
 * 死锁:任何被控端新增的 interaction kind 默认都落进「不阻塞」这一侧。
 */
export function interactionBlocksRemoteComposer(item: PendingInteractionLike | null | undefined): boolean {
  // Host-owned input, feedback review, and file-grant confirmations keep normal conversation available.
  // Sending a message does not resolve them, and older remote clients without a file-grant card stay unlocked.
  if (item && ['input_handoff', 'phone_diagnostics', 'issue_confirm', 'ghost_grant_confirm'].includes(interactionKind(item))) return false;
  return !!item && remoteInteractionHandling(item) === 'resolvable';
}

/**
 * 输入框是否该被这一批待处理卡接管。
 *
 * 判据必须是**整个 pending 集合**,不能是「当前正在看的那张卡」:队列里同时有
 * 权限卡和 plugin_setup 时,用户切到 plugin_setup 只是换了查看对象,那张权限卡
 * 仍在等回答 —— 若按当前卡放开 composer,用户就绕过了仍待处理的阻塞交互
 * (#530 review P1)。只有整批都是不独占输入的卡（含反馈审阅）时,输入框才回来。
 */
export function pendingInteractionsBlockRemoteComposer(
  interactions: readonly PendingInteractionLike[],
  collapsedQuestionIds: readonly string[] = [],
): boolean {
  return interactions.some((item) => {
    if (interactionKind(item) === 'ask_user_question' && collapsedQuestionIds.includes(readRequestId(item) ?? '')) return false;
    return interactionBlocksRemoteComposer(item);
  });
}

/**
 * plugin_setup 的远端取消决定。
 *
 * 被控端只接受 `expectedRevision` 与当前快照一致的命令(不一致 = 控制端看到的是
 * 旧快照,被控端会改为重新体检并推新快照),因此 revision 缺失时不构造决定——
 * 调用方据此不给取消入口,而不是发一条注定被丢弃的命令。
 */
export function buildPluginSetupCancelDecision(
  request: InteractionRequestLike,
): { kind: 'plugin_setup'; action: 'cancel'; expectedRevision: number } | null {
  const revision = pluginSetupCancelRevision(request);
  if (revision === null) return null;
  return { kind: 'plugin_setup', action: 'cancel', expectedRevision: revision };
}

/**
 * 可用于取消命令的 revision;不是 plugin_setup、或 revision 缺失 / 非法时为 null。
 * 被控端要求 `expectedRevision` 是非负整数(见 parseGhostSetupInteractionCommand)。
 */
function pluginSetupCancelRevision(request: InteractionRequestLike): number | null {
  if (request.kind !== 'plugin_setup') return null;
  const revision = request.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return null;
  return revision;
}

/**
 * 被控端 setup 步骤的稳定枚举。
 *
 * 这里是**副本**,不是从 Desktop import 的(packages 不得依赖 apps)。正本在
 * `apps/desktop/src/shared/ghost.ts`(`GhostSetupStepPhase` /
 * `GHOST_SETUP_ERROR_CODES` / `GhostSetupActionKind`),两端由跨端契约绑定:
 * 正本增删值时必须同步这里,否则控制端会把新值当未知丢弃(降级展示,不会崩)。
 */
export const REMOTE_PLUGIN_SETUP_PHASES = [
  'pending',
  'action_running',
  'waiting_external',
  'verifying',
  'satisfied',
  'failed',
  'cancelled',
] as const;
export type RemotePluginSetupPhase = (typeof REMOTE_PLUGIN_SETUP_PHASES)[number];

export const REMOTE_PLUGIN_SETUP_ERROR_CODES = [
  'ACTION_FAILED',
  'ACTION_STALE',
  'AUTH_CANCELLED',
  'AUTH_FAILED',
  'AUTH_NETWORK',
  'AUTH_SERVICE_UNAVAILABLE',
  'INLINE_INVALID',
  'INLINE_UNAVAILABLE',
  'SAVE_FAILED',
  'WINDOW_CLOSED',
  'TARGET_UNAVAILABLE',
  'ASSESSMENT_FAILED',
  'TIMEOUT',
] as const;
export type RemotePluginSetupErrorCode = (typeof REMOTE_PLUGIN_SETUP_ERROR_CODES)[number];

export const REMOTE_PLUGIN_SETUP_ACTION_KINDS = [
  'oauth_connect',
  'open_plugin_settings',
  'manage_connection',
  'open_client_settings',
  'inline_form',
] as const;
export type RemotePluginSetupActionKind = (typeof REMOTE_PLUGIN_SETUP_ACTION_KINDS)[number];

export interface RemotePluginSetupStep {
  id: string;
  title: string;
  description: string | null;
  /** 非白名单值(被控端更新引入的新 phase)降级为 null,只是少显示一个徽标。 */
  phase: RemotePluginSetupPhase | null;
  errorCode: RemotePluginSetupErrorCode | null;
  actionKind: RemotePluginSetupActionKind | null;
  /**
   * inline_form 字段的**标签**,用于说明「电脑端要填什么」。
   * 只有 label,永远没有值:Secret 不进 interaction snapshot(见
   * `docs/dev-rules/plugin-security-and-authoring.md` §4)。
   */
  inlineFieldLabel: string | null;
}

export interface RemotePluginSetupGroup {
  id: string;
  /** any_of 且组内不止一项 → UI 要提示「选择一种配置方式」,别让用户以为要全做。 */
  anyOf: boolean;
  steps: RemotePluginSetupStep[];
}

export interface RemotePluginSetupPresentation {
  ghostName: string | null;
  /** 只接受 data:image/ 的内联图标;其它形态(远程 URL 等)一律丢弃。 */
  iconDataUrl: string | null;
  intro: string | null;
  groups: RemotePluginSetupGroup[];
  satisfiedCount: number;
  stepCount: number;
  /** 被控端已 settle 的收尾帧:不再 actionable,UI 不给可点动作。 */
  terminal: boolean;
}

/**
 * plugin_setup 卡在控制端的**只读**投影。
 *
 * 控制端不渲染表单、也不触发动作(Secret 输入与 OAuth 都必须留在被控端,见
 * plugin-security-and-authoring.md §4 与 desktop 的 interactionResolveOrigin),
 * 但被控端下发的状态信息足以让用户看懂「哪个插件、卡在哪一步、为什么失败、
 * 回电脑端要做什么」,再决定是去电脑端处理还是取消。
 *
 * 入参来自远端 payload,一律按白名单收敛:未知 phase / errorCode / action kind
 * 降级为 null 而不是原样透传,避免把被控端新版本的值直接喂给文案查表。
 */
export function buildRemotePluginSetupPresentation(
  request: InteractionRequestLike,
): RemotePluginSetupPresentation {
  const empty: RemotePluginSetupPresentation = {
    ghostName: null,
    iconDataUrl: null,
    intro: null,
    groups: [],
    satisfiedCount: 0,
    stepCount: 0,
    terminal: false,
  };
  // 作为导出的 shared API 显式挡住误用:换个 kind 传进来时返回空投影,而不是
  // 从任意 request 上刮字段、让调用错误看起来「正常返回」。
  if (request.kind !== 'plugin_setup') return empty;

  const ghost = isPlainRecord(request.ghost) ? request.ghost : null;
  const rawSteps = Array.isArray(request.steps) ? request.steps : [];
  const groups: RemotePluginSetupGroup[] = [];
  const groupsById = new Map<string, RemotePluginSetupGroup>();
  let satisfiedCount = 0;
  let stepCount = 0;

  rawSteps.forEach((rawStep, index) => {
    if (!isPlainRecord(rawStep)) return;
    const title = trimmedOrNull(rawStep.title);
    if (!title) return;
    const phase = pickFromAllowlist(rawStep.phase, REMOTE_PLUGIN_SETUP_PHASES);
    const action = isPlainRecord(rawStep.action) ? rawStep.action : null;
    const actionKind = pickFromAllowlist(action?.kind, REMOTE_PLUGIN_SETUP_ACTION_KINDS);
    const step: RemotePluginSetupStep = {
      id: trimmedOrNull(rawStep.id) ?? `step-${index}`,
      title,
      description: trimmedOrNull(rawStep.description),
      phase,
      errorCode: pickFromAllowlist(rawStep.errorCode, REMOTE_PLUGIN_SETUP_ERROR_CODES),
      actionKind,
      inlineFieldLabel: actionKind === 'inline_form' ? inlineSecretFieldLabel(action) : null,
    };
    stepCount += 1;
    if (phase === 'satisfied') satisfiedCount += 1;

    // 分组按首次出现顺序保留。
    const rawGroupId = trimmedOrNull(rawStep.groupId);
    if (rawGroupId === null) {
      // 缺 groupId 的步骤各自成组,并且**不进 groupsById**:合成的 id 与被控端真实
      // groupId 共用一个命名空间,一旦撞名(远端某组恰好就叫合成出来的那个名字),
      // 两批互不相关的配置要求会被并成一组、还套上 any_of 语义,让用户以为「二选
      // 一」而漏做另一半(#657 review)。生成身份只用于本地展示,不参与查表。
      groups.push({ id: `ungrouped-${index}`, anyOf: false, steps: [step] });
      return;
    }
    const existing = groupsById.get(rawGroupId);
    if (existing) {
      existing.steps.push(step);
      if (rawStep.groupMode === 'any_of') existing.anyOf = true;
      return;
    }
    const group: RemotePluginSetupGroup = {
      id: rawGroupId,
      anyOf: rawStep.groupMode === 'any_of',
      steps: [step],
    };
    groupsById.set(rawGroupId, group);
    groups.push(group);
  });

  return {
    ghostName: trimmedOrNull(ghost?.name),
    iconDataUrl: inlineImageDataUrl(ghost?.iconDataUrl),
    intro: trimmedOrNull(request.intro),
    // 单项组没有「任选其一」的语义,提示只会让用户困惑。
    groups: dedupeGroupIds(groups).map((group) => ({
      ...group,
      anyOf: group.anyOf && group.steps.length > 1,
    })),
    satisfiedCount,
    stepCount,
    terminal: request.terminal === true,
  };
}

/**
 * 保证组 id 在本次投影内唯一(渲染层拿它当 list key)。
 *
 * 合成的 `ungrouped-*` 已经不参与合并,但仍可能与被控端某个真实 groupId 撞名;
 * 那只是展示身份重复,不该退化成重复 key。id 不回传被控端,改写是安全的。
 */
function dedupeGroupIds(groups: RemotePluginSetupGroup[]): RemotePluginSetupGroup[] {
  const used = new Set<string>();
  return groups.map((group) => {
    let id = group.id;
    for (let suffix = 2; used.has(id); suffix += 1) id = `${group.id}-${suffix}`;
    used.add(id);
    return id === group.id ? group : { ...group, id };
  });
}

function trimmedOrNull(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function pickFromAllowlist<T extends string>(value: unknown, allowed: readonly T[]): T | null {
  return typeof value === 'string' && (allowed as readonly string[]).includes(value)
    ? (value as T)
    : null;
}

function inlineSecretFieldLabel(action: Record<string, unknown> | null): string | null {
  const form = isPlainRecord(action?.form) ? action.form : null;
  const fields = Array.isArray(form?.fields) ? form.fields : [];
  const first = fields.length > 0 && isPlainRecord(fields[0]) ? fields[0] : null;
  return trimmedOrNull(first?.label);
}

function inlineImageDataUrl(value: unknown): string | null {
  return typeof value === 'string' && value.startsWith('data:image/') ? value : null;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function buildPendingInteractionQueuePresentation(
  interactions: readonly PendingInteractionLike[],
  options: {
    maxVisible?: number;
    readOnly?: boolean;
  } = {},
  localizer?: PresentationLocalizer,
): PendingInteractionQueuePresentation {
  const sorted = sortPendingInteractions(interactions);
  const totalCount = sorted.length;
  const maxVisible = Math.max(1, options.maxVisible ?? 4);
  const readOnly = options.readOnly === true;
  const items = sorted.slice(0, maxVisible).map((item, index) => {
    const kind = interactionKind(item);
    return {
      active: index === 0,
      kind,
      label: interactionKindLabel(kind, localizer),
      positionLabel: interactionPositionLabel(index, localizer),
      requestId: readRequestId(item),
      title: interactionDisplayTitle(kind, localizer),
    };
  });
  const active = items[0] ?? null;
  const activeKind = active?.kind ?? 'interaction';

  return {
    active,
    countLabel: totalCount > 1
      ? presentationText(localizer, 'interaction.presentation.queue.count', `${totalCount} 个`, { count: totalCount })
      : presentationText(localizer, 'interaction.panel.queuePositionCurrent', '当前'),
    hint: interactionDisplayHint(activeKind, readOnly, localizer),
    items,
    overflowCount: Math.max(0, totalCount - items.length),
    readOnly,
    title: active
      ? active.title
      : presentationText(localizer, 'interaction.presentation.queue.empty', '没有待处理请求'),
    totalCount,
  };
}

const INTERACTION_PRIORITY: Record<string, number> = {
  plan_review: 0,
  permission: 1,
  ask_user_question: 2,
  issue_confirm: 3,
  // 控制端做不完的卡排在能处理的卡之后,免得它抢走 active 位、把用户按在一张
  // 只能回电脑端处理的卡上(手机侧另有不阻塞输入框的兜底,见
  // interactionBlocksRemoteComposer)。
  plugin_setup: 4,
  // Answerable on the controller, but never ahead of a question the turn is blocked on.
  input_handoff: 3,
};

export function interactionPriority(item: PendingInteractionLike): number {
  if (interactionKind(item) === 'ask_user_question' && item.request.delivery === 'async') return 2.5;
  return INTERACTION_PRIORITY[interactionKind(item)] ?? 100;
}

export function sortPendingInteractions(
  interactions: readonly PendingInteractionLike[],
): PendingInteractionLike[] {
  return interactions
    .map((item, index) => ({ item, index }))
    .sort((a, b) => interactionPriority(a.item) - interactionPriority(b.item)
      || Number(b.item.retainedDraft === true) - Number(a.item.retainedDraft === true) || a.index - b.index)
    .map(({ item }) => item);
}

export function selectActivePendingInteraction(
  interactions: readonly PendingInteractionLike[],
): PendingInteractionLike | null {
  return sortPendingInteractions(interactions)[0] ?? null;
}

export function readRequestId(item: PendingInteractionLike): string | null {
  const requestId = item.request.requestId;
  return typeof requestId === 'string' && requestId.length > 0 ? requestId : null;
}

function interactionPositionLabel(index: number, localizer?: PresentationLocalizer): string {
  if (index === 0) return presentationText(localizer, 'interaction.panel.queuePositionCurrent', '当前');
  if (index === 1) return presentationText(localizer, 'interaction.panel.queuePositionNext', '接着');
  return presentationText(localizer, 'interaction.panel.queuePositionNth', `第 ${index + 1}`, {
    index: index + 1,
  });
}

/** What a permission card asks about, independent of harness tool naming. */
export type PermissionActionKind = 'command' | 'file-read' | 'file-write' | 'plugin' | 'mcp' | 'browser' | 'tool';

export interface PermissionActionSummary {
  kind: PermissionActionKind;
  /** Plugin or MCP server the call goes to, when known. */
  subject?: string;
  /** The exact operation in readable form: command line, paths, or arguments. */
  preview: string;
}

const COMMAND_TOOLS = new Set(['bash', 'powershell', 'exec', 'shell', 'run_command', 'local_shell']);
const FILE_READ_TOOLS = new Set(['read', 'glob', 'grep', 'find', 'ls']);
const FILE_WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', 'file_change', 'apply_patch', 'patch']);

function previewOf(value: unknown): string {
  const text = typeof value === 'string' ? value : stringifyCompact(value);
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

/** Progressive `call_tool.args` may arrive as a JSON string (issue #350); approval parses it the same way. */
function argsObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return isRecord(value) ? value : {};
}

/** One-line arguments after the tool name; empty when there are none. */
function argsPreview(args: Record<string, unknown>): string {
  if (!Object.keys(args).length) return '';
  const text = JSON.stringify(args) ?? '';
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

/** `mcp__server__tool` or `mcp:server:tool`; plain string scan, no backtracking on model-controlled names. */
export function parseMcpToolName(toolName: string): { server: string; tool: string } | null {
  const rest = toolName.startsWith('mcp__') ? toolName.slice(5) : toolName.startsWith('mcp:') ? toolName.slice(4) : null;
  if (!rest) return null;
  const underscore = rest.indexOf('__');
  const colon = rest.indexOf(':');
  const cut = underscore < 0 ? colon : colon < 0 ? underscore : Math.min(underscore, colon);
  if (cut <= 0) return null;
  const sepLength = rest.startsWith('__', cut) ? 2 : 1;
  const server = rest.slice(0, cut);
  const tool = rest.slice(cut + sepLength);
  return tool ? { server, tool } : null;
}

function filePaths(input: Record<string, unknown>, search: boolean): string | null {
  const path = readString(input.file_path) ?? readString(input.path) ?? readString(input.notebook_path);
  // A search reads everything under its path: show the query and where it looks.
  const query = search ? readString(input.pattern) ?? readString(input.query) : null;
  const direct = query ? (path ? `${query} \u2192 ${path}` : query) : path;
  if (direct) return direct;
  const changes = Array.isArray(input.changes) ? input.changes : isRecord(input.changes) ? Object.keys(input.changes) : [];
  const lines = changes.map((change) => {
    if (typeof change === 'string') return change;
    if (!isRecord(change) || !readString(change.path)) return null;
    // Keep what distinguishes delete / update / move and the patch itself.
    const kind = isRecord(change.kind) ? readString(change.kind.type) : readString(change.kind);
    const move = isRecord(change.kind) ? readString(change.kind.move_path) : null;
    const head = `${kind ? `${kind} ` : ''}${change.path}${move ? ` \u2192 ${move}` : ''}`;
    const diff = readString(change.diff);
    return diff ? `${head}\n${diff}` : head;
  }).filter((line): line is string => !!line);
  if (!lines.length) return null;
  const text = lines.join('\n');
  return text.length > 500 ? `${text.slice(0, 500)}...` : text;
}

/** Browser step: the action plus every other argument, so recipes, typed text and sites stay visible. */
function browserStep(args: Record<string, unknown>): string {
  const action = readString(args.action);
  if (!action) return previewOf(args);
  const { action: _action, ...rest } = args;
  return [action, argsPreview(rest)].filter(Boolean).join(' ');
}

/**
 * The line of a phone alert that says exactly what would be allowed. The computer writes it into
 * the alert and the phone rebuilds it from the request it reads back before allowing anything, so
 * it must name everything that tells one request from another: for a plugin call that includes
 * the plugin, since two plugins can offer the same tool with the same arguments.
 */
export function permissionAlertOperation(action: PermissionActionSummary): string {
  const operation = action.preview.trim();
  if (!operation) return '';
  return action.kind === 'plugin' ? `${action.subject ?? ''} \u00b7 ${operation}` : operation;
}

/**
 * Classify a permission request so every surface can say in plain words what is
 * being confirmed. Unknown tools keep their name and compact JSON arguments.
 */
export function describePermissionAction(toolName: string, input: Record<string, unknown>): PermissionActionSummary {
  const name = toolName.toLowerCase();
  // Progressive MCP dispatchers: mcp__server__call_tool / mcp:server:call_tool → inner tool.
  const innerName = readString(input.name);
  const innerArgs = argsObject(input.args);
  if (name.includes('browser') || innerName === 'browser') {
    return { kind: 'browser', preview: browserStep(innerName === 'browser' ? innerArgs : input) };
  }
  if (/(^|[_:])ghost_call$/.test(name) && readString(input.ghost_id)) {
    // ghost_call { tool: 'call_tool', args: { name, args } } dispatches one level deeper.
    const tool = readString(input.tool);
    const dispatched = tool === 'call_tool' && readString(innerArgs.name);
    const call = dispatched || tool;
    const args = dispatched ? argsObject(innerArgs.args) : innerArgs;
    return { kind: 'plugin', subject: readString(input.ghost_id)!, preview: [call, argsPreview(args)].filter(Boolean).join(' ') || previewOf(input) };
  }
  if (COMMAND_TOOLS.has(name)) {
    const command = formatCommandArguments(input.command ?? input.cmd);
    // The same relative command in two repositories is not the same operation: keep the cwd.
    const cwd = readString(input.cwd) ?? readString(input.workdir);
    if (command) {
      const context = [cwd && `# cwd: ${cwd}`,
        input.environmentId && `# environment: ${String(input.environmentId)}`,
        input.networkApprovalContext && `# network: ${JSON.stringify(input.networkApprovalContext)}`,
        input.approvalKind === 'humanCommand' && '# humanCommand'];
      return { kind: 'command', preview: [command, ...context.filter(Boolean)].join('\n') };
    }
  }
  if (FILE_READ_TOOLS.has(name) || FILE_WRITE_TOOLS.has(name)) {
    const paths = filePaths(input, FILE_READ_TOOLS.has(name) && name !== 'read');
    if (paths) return { kind: FILE_READ_TOOLS.has(name) ? 'file-read' : 'file-write', preview: paths };
  }
  const mcp = parseMcpToolName(toolName);
  if (mcp) {
    const dispatched = mcp.tool === 'call_tool' && innerName;
    const args = dispatched ? innerArgs : input;
    return { kind: 'mcp', subject: mcp.server, preview: [dispatched || mcp.tool, argsPreview(args)].filter(Boolean).join(' ') };
  }
  return { kind: 'tool', preview: previewOf(input) };
}

export function formatPermissionInput(toolName: string, input: Record<string, unknown>): string {
  return describePermissionAction(toolName, input).preview;
}

export function permissionTitle(
  request: InteractionRequestLike,
  localizer?: PresentationLocalizer,
): string {
  if (permissionToolName(request) === 'write_stdin') {
    return presentationText(localizer, 'interaction.presentation.permission.titleStdin', '允许向终端发送输入？');
  }
  if (permissionToolName(request) === 'mcp_url') {
    return presentationText(localizer, 'interaction.presentation.permission.titleMcpUrl', '完成 {{server}} 的请求', { server: String(permissionInput(request).serverName ?? 'MCP') });
  }
  // Harness titles are often English or name an internal tool ("exec"); say what happens instead.
  const action = describePermissionAction(permissionToolName(request), permissionInput(request));
  if (action.kind === 'plugin' && action.subject) {
    return presentationText(localizer, 'interaction.presentation.permission.titlePlugin', `允许使用插件「${action.subject}」？`, { plugin: action.subject });
  }
  if (action.kind !== 'tool' && action.kind !== 'plugin' && action.kind !== 'mcp') {
    const key = { command: 'titleCommand', 'file-read': 'titleFileRead', 'file-write': 'titleFileWrite', browser: 'titleBrowser' }[action.kind];
    const fallback = { command: '允许运行这条命令？', 'file-read': '允许读取文件？', 'file-write': '允许修改文件？', browser: '允许浏览器执行这一步？' }[action.kind];
    return presentationText(localizer, `interaction.presentation.permission.${key}`, fallback);
  }
  const explicit = readString(request.title);
  if (explicit) return explicit;
  const displayName = readString(request.displayName);
  const toolName = readString(request.toolName) || 'tool';
  const tool = displayName || action.subject || toolName;
  return presentationText(localizer, 'interaction.presentation.permission.title', `允许使用 ${tool}?`, { tool });
}

export function permissionSourceDescription(request: InteractionRequestLike): string | null {
  const metadata = request.metadata;
  if (!metadata || typeof metadata !== 'object' || Array.isArray(metadata)) return null;
  const source = (metadata as Record<string, unknown>).imSourceDescription;
  return typeof source === 'string' ? source : null;
}

export function permissionDescription(request: InteractionRequestLike): string | null {
  return readString(request.description);
}

/** Auto-review's own explanation for asking (metadata.autoReviewReason), shown as the card's "why". */
export function permissionAutoReviewReason(request: InteractionRequestLike): string | null {
  return isRecord(request.metadata) ? readString(request.metadata.autoReviewReason) : null;
}

export function permissionAutoReviewUnavailable(request: InteractionRequestLike): boolean {
  return isRecord(request.metadata) && request.metadata.autoReviewUnavailable === true;
}

export function permissionToolName(request: InteractionRequestLike): string {
  return readString(request.toolName) || 'Tool';
}

export function permissionInput(request: InteractionRequestLike): Record<string, unknown> {
  return isRecord(request.input) ? request.input : {};
}

export function permissionRiskSummary(
  request: InteractionRequestLike,
  localizer?: PresentationLocalizer,
): string | null {
  const action = describePermissionAction(permissionToolName(request), permissionInput(request));
  if (action.kind !== 'command') return null;
  const command = action.preview.trim();
  if (!command) return null;
  if (!isHighRiskShellCommand(command)) return null;
  return presentationText(localizer, 'interaction.presentation.permission.risk', '这个命令可能修改系统、仓库或外部服务状态。允许前请确认你信任当前任务和命令内容。');
}

export function sessionScopedPermissionSuggestions(suggestions: unknown): unknown[] {
  if (!Array.isArray(suggestions)) return [];
  return suggestions.filter((suggestion) =>
    isRecord(suggestion) && suggestion.destination === 'session'
  );
}

export function buildPermissionDecision(
  behavior: 'allow' | 'deny',
  opts: {
    reason?: string;
    updatedInput?: Record<string, unknown>;
    permissionUpdates?: unknown[];
  } = {},
): Record<string, unknown> {
  return {
    kind: 'permission',
    behavior,
    updatedInput: opts.updatedInput,
    reason: opts.reason,
    permissionUpdates: opts.permissionUpdates && opts.permissionUpdates.length > 0
      ? opts.permissionUpdates
      : undefined,
  };
}

function isHighRiskShellCommand(command: string): boolean {
  return /(^|[;&|]\s*)(sudo|rm\s+-[^\n;|&]*r|git\s+reset\s+--hard|git\s+push|curl\b[^\n|]*\|\s*(sh|bash)|wget\b[^\n|]*\|\s*(sh|bash)|chmod\s+-R|chown\s+-R|pkill|killall)\b/i
    .test(command);
}

export function normalizeAskQuestionResponder(value: unknown): AskQuestionResponder | undefined {
  if (!isRecord(value)) return undefined;
  const kind = value.kind;
  if (kind !== 'owner' && kind !== 'shared_member') return undefined;
  const memberId = readString(value.memberId) ?? undefined;
  const displayName = readString(value.displayName) ?? undefined;
  return {
    kind,
    ...(memberId ? { memberId } : {}),
    ...(displayName ? { displayName } : {}),
  };
}

export function normalizeAskSkippedKeys(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const keys: string[] = [];
  for (const item of value) {
    if (typeof item !== 'string') continue;
    const trimmed = item.trim();
    if (!trimmed || seen.has(trimmed)) continue;
    seen.add(trimmed);
    keys.push(trimmed);
  }
  return keys.length > 0 ? keys : undefined;
}

export function normalizeAskQuestions(value: unknown): AskQuestion[] {
  if (!Array.isArray(value)) return [];
  return value.flatMap((item) => {
    if (!isRecord(item)) return [];
    const question = readString(item.question);
    if (!question) return [];
    const answerConstraints = normalizeAskAnswerConstraints(item.answerConstraints);
    const options = Array.isArray(item.options)
      ? item.options.flatMap((option) => {
        if (!isRecord(option)) return [];
        const label = option.label;
        if (typeof label !== 'string' || !label || (!answerConstraints?.choices && !label.trim())) return [];
        const description = readString(option.description);
        const preview = typeof option.preview === 'string' && option.preview.trim().length > 0
          ? option.preview
          : null;
        return [{
          label,
          ...(description ? { description } : {}),
          ...(preview ? { preview } : {}),
          ...(option.recommended === true ? { recommended: true } : {}),
        }];
      })
      : undefined;
    return [{
      ...(readString(item.id) ? { id: readString(item.id)! } : {}),
      question,
      header: readString(item.header) ?? undefined,
      options,
      multiSelect: item.multiSelect === true,
      ...(answerConstraints ? { answerConstraints } : {}),
    }];
  });
}

function normalizeAskAnswerConstraints(value: unknown): AskAnswerConstraints | undefined {
  if (!isRecord(value) || typeof value.required !== 'boolean') return undefined;
  return {
    required: value.required,
    ...(Array.isArray(value.choices) && value.choices.every((v) => typeof v === 'string')
      ? { choices: value.choices as string[] } : {}),
    ...(Number.isSafeInteger(value.minLength) && Number(value.minLength) >= 0 ? { minLength: Number(value.minLength) } : {}),
    ...(Number.isSafeInteger(value.maxLength) && Number(value.maxLength) >= 0 ? { maxLength: Number(value.maxLength) } : {}),
  };
}

export function askQuestionOptions(question: AskQuestion | undefined): AskQuestionOption[] {
  return question?.answerConstraints?.choices ? [...(question.options ?? [])] : visibleAskOptions(question?.options);
}

export function askAnswerError(question: AskQuestion, answer: string): { key: 'required' | 'choice' | 'tooShort' | 'tooLong'; count?: number } | undefined {
  const rules = question.answerConstraints;
  if (!rules) return undefined;
  if (!answer.trim()) return rules.required ? { key: 'required' } : undefined;
  if (rules.choices && !rules.choices.includes(answer)) return { key: 'choice' };
  const length = Array.from(answer).length;
  if (rules.minLength !== undefined && length < rules.minLength) return { key: 'tooShort', count: rules.minLength };
  if (rules.maxLength !== undefined && length > rules.maxLength) return { key: 'tooLong', count: rules.maxLength };
  return undefined;
}

export function answerKey(question: AskQuestion): string {
  return question.id || question.question;
}

export function encodeMultiSelectAnswer(
  options: readonly { label: string }[],
  selectedLabels: ReadonlySet<string>,
  customInput: string,
): string {
  const parts = options
    .filter((option) => selectedLabels.has(option.label))
    .map((option) => option.label);
  const custom = customInput.trim();
  if (custom) parts.push(custom);
  return JSON.stringify(parts);
}

export function selectionFromAnswer(question: AskQuestion, answer: string | undefined): {
  selectedLabels: Set<string>;
  customInput: string;
  showCustomInput: boolean;
} {
  const options = question.options ?? [];
  const optionLabels = new Set(options.map((option) => option.label));
  if (!answer) {
    return { selectedLabels: new Set(), customInput: '', showCustomInput: false };
  }
  if (question.multiSelect) {
    try {
      const parsed = JSON.parse(answer);
      if (Array.isArray(parsed)) {
        const labels = parsed.filter((item): item is string => typeof item === 'string');
        const custom = labels.find((label) => !optionLabels.has(label)) ?? '';
        return {
          selectedLabels: new Set(labels.filter((label) => optionLabels.has(label))),
          customInput: custom,
          showCustomInput: custom.length > 0,
        };
      }
    } catch {
      return { selectedLabels: new Set(), customInput: '', showCustomInput: false };
    }
  }
  if (!optionLabels.has(answer)) {
    return { selectedLabels: new Set(), customInput: answer, showCustomInput: true };
  }
  return { selectedLabels: new Set([answer]), customInput: '', showCustomInput: false };
}

/**
 * Option labels that are really the model's own "none of these fit" escape
 * hatch. Claude Code's native AskUserQuestion prompt tells the model not to add
 * an "Other" option (the host UI provides a free-text entry automatically), but
 * harnesses whose tool schema carries no such note still produce labels like
 * "其他（回复说明）" or "Other (please specify)".
 *
 * A host question card must replace such an option with its own free-text
 * entry instead of rendering (and submitting) the literal label: the model wrote
 * the option expecting the user's explanation, so receiving only the label back
 * reads as an empty answer. See `visibleAskOptions`.
 *
 * Only a leading "other"-style token is recognized, so labels that merely
 * mention an explanation inside a substantive choice (e.g. "sensor_height 要改
 * （回复说明数值）" or "其他任务") are not escape hatches and stay selectable.
 */
export function isFreeTextAskOptionLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase();
  if (!normalized) return false;
  // "Other" / "Other (please specify)" / "其他（回复说明）" are escape hatches;
  // "Other tasks" / "その他の質問" are substantive options. A bare space must not
  // count as the boundary — only end-of-label or a separator/parenthesis does.
  return /^(?:其他(?:答案|选项)?|其它(?:答案|选项)?|other|others|something else|その他|기타)(?=$|\s*[（(【[：:，,、.。\-—－…])/.test(normalized);
}

/**
 * Options one host question card should render.
 *
 * Model-authored free-text entries are dropped: they mean the same thing as the
 * host's own "type your own answer" row, so rendering both would show duplicate
 * escape hatches and let a click submit the placeholder label as an answer. The
 * host row is the single entry that remains (it also covers the case where the
 * filtered list becomes empty — callers fall back to free-form input).
 */
export function visibleAskOptions<T extends { label: string }>(options: readonly T[] | undefined): T[] {
  return (options ?? []).filter((option) => !isFreeTextAskOptionLabel(option.label));
}

export function buildAskUserQuestionDecision(
  answers: Record<string, string>,
  options?: { dismissed?: boolean; skippedKeys?: readonly string[] },
): Record<string, unknown> {
  const skippedKeys = normalizeAskSkippedKeys(options?.skippedKeys);
  return {
    kind: 'ask_user_question',
    answers,
    ...(options?.dismissed === true ? { dismissed: true } : {}),
    ...(skippedKeys ? { skippedKeys } : {}),
  };
}

/**
 * Whether an ask_user_question decision closes the card rather than answering it: an
 * explicit dismissal, or a submission with no answer keys, skipped questions or attachments
 * (the Close button sends `{}`). The Host persists this verdict, so optimistic client copies
 * must use the same rule or a closed card first shows as answered and then jumps back.
 */
export function isAskUserDecisionCancelled(decision: Record<string, unknown>): boolean {
  if (decision.dismissed === true) return true;
  const hasAnswerKeys = Object.keys((decision.answers ?? {}) as object).length > 0;
  const hasAttachments = Array.isArray(decision.attachments) && decision.attachments.length > 0;
  return !hasAnswerKeys && !normalizeAskSkippedKeys(decision.skippedKeys)?.length && !hasAttachments;
}

export function parseAskAnswerItems(answer: string, question?: AskQuestion): string[] {
  const trimmed = answer.trim();
  if (!trimmed) return [];
  // A free-input question stores literal text, even when it looks like a list.
  if (question && !question.multiSelect && !question.options?.length) return [answer];
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      const options = question?.options;
      if (!question?.multiSelect && options?.length) {
        // A single choice (or a typed answer) can itself be JSON. Only the
        // structured [selected option, additional text] form represents two items.
        const offered = (value: unknown) => options.some(({ label }) => label === value);
        if (offered(answer) || parsed.length !== 2 || !offered(parsed[0])) return [answer];
      }
      return parsed.map(String).filter((s) => s.trim() !== '');
    }
  } catch {
    // Plain single-select label or custom answer string.
  }
  return [answer];
}

/**
 * Classify each question in a settled ask_user card and summarize the card's
 * status so Desktop and Mobile distinguish answered, collaborator-answered,
 * explicitly skipped, genuinely withdrawn (with reason), and unanswered/expired
 * questions identically — including partially answered multi-question cards.
 */
export function classifyAskUserCard(input: {
  status?: string;
  questions?: readonly AskQuestion[];
  legacyQuestion?: string;
  legacyReply?: string | null;
  answers?: Record<string, string> | null;
  skippedKeys?: readonly string[];
  withdrawalReason?: string;
  answeredBy?: AskQuestionResponder;
}): AskUserCardClassification {
  const answers = input.answers ?? {};
  const explicitSkipped = input.skippedKeys ? new Set(normalizeAskSkippedKeys(input.skippedKeys) ?? []) : null;
  const withdrawalReason = typeof input.withdrawalReason === 'string' && input.withdrawalReason.trim()
    ? input.withdrawalReason.trim()
    : undefined;
  const answeredBy = normalizeAskQuestionResponder(input.answeredBy);

  const questions: AskQuestion[] = input.questions && input.questions.length > 0
    ? [...input.questions]
    : input.legacyQuestion?.trim()
      ? [{ question: input.legacyQuestion.trim() }]
      : [];

  const items: ClassifiedAskQuestionItem[] = questions.map((question) => {
    const key = answerKey(question);
    const hasIdKey = Boolean(question.id && Object.prototype.hasOwnProperty.call(answers, question.id));
    const hasTextKey = Object.prototype.hasOwnProperty.call(answers, question.question);
    const raw = hasIdKey
      ? answers[question.id!]
      : hasTextKey
        ? answers[question.question]
        : (questions.length === 1 && input.questions?.length !== 1 && typeof input.legacyReply === 'string'
          ? input.legacyReply
          : undefined);
    const answerItems = typeof raw === 'string' ? parseAskAnswerItems(raw, question) : [];

    let status: AskQuestionItemStatus;
    if (answerItems.length > 0) {
      status = 'answered';
    } else if (withdrawalReason) {
      status = 'withdrawn';
    } else if (
      input.status === 'answered' &&
      (
        (explicitSkipped !== null && (
          explicitSkipped.has(key) ||
          explicitSkipped.has(question.question) ||
          (question.id ? explicitSkipped.has(question.id) : false)
        )) ||
        // Legacy rows without skippedKeys: Desktop/Mobile Skip wrote an explicit empty string
        // under the question's key, whereas partial IM submits and empty {} closes omitted keys.
        (explicitSkipped === null && (hasIdKey || hasTextKey))
      )
    ) {
      status = 'skipped';
    } else {
      status = 'unanswered';
    }

    return { question, key, status, answerItems };
  });

  let answeredCount = 0;
  let skippedCount = 0;
  let unansweredCount = 0;
  let withdrawnCount = 0;
  const unansweredQuestions: AskQuestion[] = [];
  for (const item of items) {
    if (item.status === 'answered') answeredCount += 1;
    else if (item.status === 'skipped') skippedCount += 1;
    else if (item.status === 'withdrawn') withdrawnCount += 1;
    else {
      unansweredCount += 1;
      unansweredQuestions.push(item.question);
    }
  }

  let kind: AskUserCardClassification['kind'];
  if (items.length > 0 && answeredCount === items.length) {
    kind = 'answered';
  } else if (answeredCount > 0 && unansweredCount === 0) {
    kind = 'answered';
  } else if ((answeredCount > 0 || skippedCount > 0) && unansweredCount > 0) {
    kind = 'partial';
  } else if (withdrawnCount > 0) {
    kind = 'withdrawn';
  } else if (skippedCount > 0 && unansweredCount === 0) {
    kind = 'skipped';
  } else {
    kind = 'unanswered';
  }

  return {
    kind,
    items,
    answeredCount,
    skippedCount,
    unansweredCount,
    withdrawnCount,
    unansweredQuestions,
    ...(withdrawalReason ? { withdrawalReason } : {}),
    ...(answeredBy ? { answeredBy } : {}),
    canFollowUp: unansweredQuestions.length > 0 && kind !== 'withdrawn',
  };
}

/**
 * Server-side ask_user_question decision sanitizer:
 * - Always strips any client-supplied `answeredBy` (prevents spoofing).
 * - Normalizes `skippedKeys`.
 * - Marks empty `{}` closes (no answers and no skippedKeys) as `dismissed: true` so
 *   history never misclassifies them as answered.
 * - Stamps verified responder attribution (`shared_member` or `owner`) from host auth context.
 */
export function normalizeAndStampAskUserDecision<
  T extends {
    kind: string;
    inProgress?: boolean;
    answers?: Record<string, string>;
    skippedKeys?: string[];
    answeredBy?: AskQuestionResponder;
    attachments?: readonly unknown[];
    dismissed?: boolean;
  },
>(
  decision: T,
  context?: {
    sharedTaskAuthor?: { memberId?: string; displayName?: string };
    isSharedTaskActive?: boolean;
  },
): T & { dismissed?: boolean; answeredBy?: AskQuestionResponder } {
  if (decision.kind !== 'ask_user_question') return decision;
  // Always discard any client-provided answeredBy.
  const { answeredBy: _ignoredClientResponder, ...rest } = decision;
  if (decision.inProgress === true) return rest as T & { dismissed?: boolean; answeredBy?: AskQuestionResponder };

  const answers = rest.answers ?? {};
  const skippedKeys = normalizeAskSkippedKeys(rest.skippedKeys);
  const hasAnswerEntries = Object.keys(answers).length > 0;
  const hasAttachments = Array.isArray(rest.attachments) && rest.attachments.length > 0;
  const dismissed = rest.dismissed === true || (!hasAnswerEntries && !skippedKeys?.length && !hasAttachments);

  let answeredBy: AskQuestionResponder | undefined;
  if (!dismissed) {
    if (context?.sharedTaskAuthor) {
      const displayName = context.sharedTaskAuthor.displayName?.trim();
      const memberId = context.sharedTaskAuthor.memberId?.trim();
      answeredBy = {
        kind: 'shared_member',
        ...(memberId ? { memberId } : {}),
        ...(displayName ? { displayName } : {}),
      };
    } else if (context?.isSharedTaskActive) {
      answeredBy = { kind: 'owner' };
    }
  }

  return {
    ...rest,
    answers,
    ...(skippedKeys ? { skippedKeys } : { skippedKeys: undefined }),
    ...(dismissed ? { dismissed: true } : {}),
    ...(answeredBy ? { answeredBy } : {}),
  } as T & { dismissed?: boolean; answeredBy?: AskQuestionResponder };
}

/**
 * Parse `question-reply:followup:<requestId>:<sha256>` back to its original `requestId`.
 * Returns null for non-followup clientIds and strictly excludes the keyless `'history'`
 * fallback so legacy cards without requestIds never cross-match each other.
 */
export function parseAskUserFollowUpClientId(clientId: unknown): string | null {
  if (typeof clientId !== 'string' || !clientId.startsWith(ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX)) {
    return null;
  }
  const rest = clientId.slice(ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX.length);
  // requestId itself may contain colons (e.g. `async-question:<uuid>:0`); split off trailing `:<hash>`.
  const sep = rest.lastIndexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  const requestId = rest.slice(0, sep).trim();
  if (!requestId || requestId === 'history') return null;
  return requestId;
}

/**
 * Pure read-time index mapping `requestId -> latest follow-up status & clientId` across
 * loaded session messages and pending queued inputs. Zero DB writes or wire changes.
 */
export function buildAskUserFollowUpIndex(
  messages: readonly { clientId?: string | null; role?: string }[],
  pendingClientIds: readonly (string | null | undefined)[] = [],
): Map<string, AskUserFollowUpEntry> {
  const index = new Map<string, AskUserFollowUpEntry>();
  for (const msg of messages) {
    if (msg.role && msg.role !== 'user') continue;
    const reqId = parseAskUserFollowUpClientId(msg.clientId);
    if (reqId && typeof msg.clientId === 'string') {
      index.set(reqId, { status: 'sent', clientId: msg.clientId });
    }
  }
  // A newly queued follow-up is more recent than an already persisted one.
  // Keep its sending state visible until it receives a persisted message.
  for (const pendingId of pendingClientIds) {
    const reqId = parseAskUserFollowUpClientId(pendingId);
    if (reqId && typeof pendingId === 'string') {
      index.set(reqId, { status: 'sending', clientId: pendingId });
    }
  }
  return index;
}

const CONTEXT_IMAGE_URL_RE = /(?:cindy-media:\/\/blobs\/[^\s"'<>`)\]}]+|xdt-image:\/\/[^\s"'<>`)\]}]+)/gi;
const CONTEXT_IMAGE_FILENAME_RE = /\b([a-zA-Z0-9._-]{2,120}\.(?:png|jpe?g|webp|gif|bmp|avif|svg))\b/gi;

function skipPlainImageDestinationRun(text: string, start: number): number {
  let end = start;
  while (end < text.length && text[end] !== '(' && text[end] !== ')' && !/\s/.test(text[end]!)) {
    end += 1;
  }
  return end;
}

function plainImageDestinationEnd(text: string, start: number): number {
  let end = skipPlainImageDestinationRun(text, start);
  if (end === start) return -1;
  if (text[end] === '(') {
    // The plain form accepts a single parenthesized group. Each run stops at
    // an opening parenthesis, so even failed candidates can overlap only a
    // bounded number of later candidates.
    end += 1;
    while (end < text.length && text[end] !== '(' && text[end] !== ')' && text[end] !== '\n') {
      end += 1;
    }
    if (text[end] !== ')') return -1;
    end = skipPlainImageDestinationRun(text, end + 1);
  }
  return text[end] === ')' ? end : -1;
}

function* markdownImageDestinations(text: string): Generator<string, void> {
  let from = 0;
  let angleEnd = 0;
  while (from < text.length) {
    const labelStart = text.indexOf('![', from);
    if (labelStart === -1) return;
    const labelEnd = text.indexOf(']', labelStart + 2);
    if (labelEnd === -1) return;

    // Every opener before this closing bracket would use the same destination.
    from = labelEnd + 1;
    if (text[from] !== '(') continue;
    const start = from + 1;

    if (text[start] === '<') {
      // A failed angle-bracket destination can overlap a later candidate.
      // Reuse its delimiter so that each character is scanned at most once here.
      angleEnd = Math.max(angleEnd, start + 1);
      while (angleEnd < text.length && text[angleEnd] !== '>' && text[angleEnd] !== '\n') {
        angleEnd += 1;
      }
      if (angleEnd > start + 1 && text[angleEnd] === '>' && text[angleEnd + 1] === ')') {
        from = angleEnd + 2;
        yield text.slice(start + 1, angleEnd);
        continue;
      }
    }

    const end = plainImageDestinationEnd(text, start);
    if (end !== -1) {
      from = end + 1;
      yield text.slice(start, end);
    }
  }
}

function extractContextImageTokens(text: string | undefined): string[] {
  if (!text) return [];
  const tokens = new Set<string>();
  for (const m of text.matchAll(CONTEXT_IMAGE_URL_RE)) {
    tokens.add(m[0].toLowerCase());
  }
  for (const destination of markdownImageDestinations(text)) {
    const target = destination.trim();
    if (target) {
      tokens.add(target.toLowerCase());
      const base = target.split(/[?#]/)[0]?.split(/[\\/]/).pop()?.toLowerCase();
      if (base && /\.(?:png|jpe?g|webp|gif|bmp|avif|svg)$/i.test(base)) tokens.add(base);
    }
  }
  for (const m of text.matchAll(CONTEXT_IMAGE_FILENAME_RE)) {
    tokens.add(m[1].toLowerCase());
  }
  return [...tokens];
}

function messageHasInlineImage(text: string | undefined): boolean {
  if (!text) return false;
  if (CONTEXT_IMAGE_URL_RE.test(text)) {
    CONTEXT_IMAGE_URL_RE.lastIndex = 0;
    return true;
  }
  CONTEXT_IMAGE_URL_RE.lastIndex = 0;
  return markdownImageDestinations(text).next().done === false;
}

/**
 * Resolve a lightweight in-session jump target ("soft link") for an ask_user question
 * without copying images or rendering thumbnails:
 * 1. If the question/options explicitly mention an image URL or filename emitted earlier
 *    in the session, link straight to that source message.
 * 2. Otherwise, if the same assistant turn (never crossing a `role === 'user'` boundary)
 *    contains an image-bearing assistant/tool message, link to it (`kind: 'image'`).
 * 3. For pending questions that newer messages have scrolled past, link back to the
 *    question's original place in the timeline (`kind: 'context'`).
 */
export function findAskQuestionContextTarget(
  messages: readonly AskQuestionContextMessage[],
  anchor: {
    messageClientId?: string | null;
    persistId?: string | null;
    requestId?: string | null;
    questions?: readonly AskQuestion[];
    isPending?: boolean;
  },
): AskQuestionContextTarget | null {
  if (!messages.length) return null;

  const toolUseClientIdByToolUseId = new Map<string, string>();
  for (const msg of messages) {
    if (msg.role === 'tool_use' && msg.toolUseId && msg.clientId) {
      toolUseClientIdByToolUseId.set(msg.toolUseId, msg.clientId);
    }
  }

  const jumpClientIdFor = (msg: AskQuestionContextMessage): string | null => {
    if (msg.role === 'tool_result') {
      if (msg.toolUseId) {
        const paired = toolUseClientIdByToolUseId.get(msg.toolUseId);
        if (paired) return paired;
      }
      return null;
    }
    return msg.clientId || null;
  };

  let anchorIndex = -1;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (
      (anchor.messageClientId && msg.clientId === anchor.messageClientId) ||
      (anchor.persistId && (msg.id === anchor.persistId || msg.clientId === anchor.persistId)) ||
      (anchor.requestId && msg.role === 'ask_user' && msg.askUserRequestId === anchor.requestId)
    ) {
      anchorIndex = i;
      break;
    }
  }

  const scanStart = anchorIndex >= 0 ? anchorIndex - 1 : messages.length - 1;

  // 1) Explicit image URL / filename reference anywhere earlier in the session.
  const explicitTokens = new Set<string>();
  for (const q of anchor.questions ?? []) {
    for (const tok of extractContextImageTokens(q.question)) explicitTokens.add(tok);
    for (const opt of q.options ?? []) {
      for (const tok of extractContextImageTokens(opt.label)) explicitTokens.add(tok);
      for (const tok of extractContextImageTokens(opt.description)) explicitTokens.add(tok);
      for (const tok of extractContextImageTokens(opt.preview)) explicitTokens.add(tok);
    }
  }
  if (explicitTokens.size > 0) {
    for (let i = scanStart; i >= 0; i -= 1) {
      const msg = messages[i]!;
      if (msg.role !== 'assistant' && msg.role !== 'tool_result') continue;
      const targetId = jumpClientIdFor(msg);
      if (!targetId) continue;
      const candidates = new Set<string>();
      for (const ref of msg.imageRefs ?? []) {
        const lower = ref.trim().toLowerCase();
        if (!lower) continue;
        candidates.add(lower);
        const base = lower.split(/[?#]/)[0]?.split(/[\\/]/).pop();
        if (base) candidates.add(base);
      }
      for (const tok of extractContextImageTokens(msg.text)) candidates.add(tok);
      for (const wanted of explicitTokens) {
        if (candidates.has(wanted)) {
          return { clientId: targetId, kind: 'image' };
        }
      }
    }
  }

  // 2) Same-turn image message (stop immediately at the first `role === 'user'` boundary).
  let nearestAssistantInTurn: string | null = null;
  for (let i = scanStart; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === 'user') break;
    if (msg.role !== 'assistant' && msg.role !== 'tool_result') continue;
    const targetId = jumpClientIdFor(msg);
    if (!targetId) continue;
    if (msg.role === 'assistant' && !nearestAssistantInTurn) {
      nearestAssistantInTurn = targetId;
    }
    const hasImg = msg.hasImage === true || (msg.imageRefs && msg.imageRefs.length > 0) || (msg.role === 'assistant' && messageHasInlineImage(msg.text));
    if (hasImg) {
      return { clientId: targetId, kind: 'image' };
    }
  }

  // 3) Pending card scrolled away by newer messages: offer jump back to its original turn context.
  if (anchor.isPending && anchorIndex >= 0) {
    let hasNewerConversationMessage = false;
    for (let i = anchorIndex + 1; i < messages.length; i += 1) {
      const role = messages[i]!.role;
      if (role === 'user' || role === 'assistant') {
        hasNewerConversationMessage = true;
        break;
      }
    }
    if (hasNewerConversationMessage) {
      const fallbackId = nearestAssistantInTurn || messages[anchorIndex]!.clientId || null;
      if (fallbackId) {
        return { clientId: fallbackId, kind: 'context' };
      }
    }
  }

  return null;
}

export function planReviewPlan(request: InteractionRequestLike): string {
  return readString(request.plan) ?? '';
}

export function planReviewFilePath(request: InteractionRequestLike): string {
  return readString(request.planFilePath) ?? '';
}

export function buildPlanReviewDecision(
  approved: boolean,
  plan: string,
  feedback?: string,
): Record<string, unknown> {
  const trimmedFeedback = feedback?.trim() ?? '';
  return {
    kind: 'plan_review',
    behavior: approved ? 'allow' : 'deny',
    editedPlan: approved ? plan : undefined,
    reason: approved ? undefined : trimmedFeedback || undefined,
  };
}

/**
 * Strip an optional ATX closing sequence from a heading title ("## Title ##" → "Title"):
 * trailing whitespace, then a '#' run, then the whitespace separating it from the title.
 *
 * Linear replacement for `value.replace(/\s+#+\s*$/, '')` — that regex backtracks
 * polynomially on uncontrolled heading text with long whitespace runs (CodeQL ReDoS). Like
 * the original, the '#' run is only stripped when it is whitespace-separated from the title,
 * so text such as "Title##" is preserved.
 */
function stripAtxHeadingClosing(value: string): string {
  const isWs = (ch: string) => /\s/.test(ch);
  let end = value.length;
  while (end > 0 && isWs(value[end - 1])) end -= 1;
  const afterTrailingWs = end;
  while (end > 0 && value[end - 1] === '#') end -= 1;
  if (end === afterTrailingWs) return value; // no '#' run → leave for the caller's trim()
  if (end === 0 || !isWs(value[end - 1])) return value; // '#'s not whitespace-separated → keep
  while (end > 0 && isWs(value[end - 1])) end -= 1;
  return value.slice(0, end);
}

export function extractPlanOutline(markdown: string): PlanOutlineItem[] {
  const lines = markdown.split(/\r?\n/);
  const items: PlanOutlineItem[] = [];
  let fenceMarker: '```' | '~~~' | null = null;

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index];
    const fence = readFenceMarker(line);
    if (fenceMarker) {
      if (fence === fenceMarker) fenceMarker = null;
      continue;
    }
    if (fence) {
      fenceMarker = fence;
      continue;
    }

    // `\s+(\S.*)` (not `\s+(.+)`) keeps the separator and title char-classes disjoint so the
    // match stays linear — `\s+` vs `.+` overlap on whitespace and CodeQL flags it as a
    // polynomial ReDoS. The title is trimmed below, so requiring a non-space first char is fine.
    const match = /^(#{1,3})\s+(\S.*)$/.exec(line);
    if (!match) continue;
    const title = stripAtxHeadingClosing(match[2]).trim();
    if (!title) continue;
    const lineNumber = index + 1;
    items.push({
      id: `plan-heading-${lineNumber}`,
      title,
      level: match[1].length as 1 | 2 | 3,
      line: lineNumber,
      preview: readHeadingPreview(lines, index + 1),
    });
  }

  return items;
}

export function normalizeIssueConfirm(request: InteractionRequestLike): IssueConfirmPayload | null {
  if (!isRecord(request.draft)) return null;
  const title = readString(request.draft.title);
  const body = readString(request.draft.body);
  const type = request.draft.type === 'feature' ? 'feature' : request.draft.type === 'bug' ? 'bug' : null;
  if (!title || !body || !type) return null;
  const env = isRecord(request.env) ? request.env : {};
  return {
    draft: { title, body, type },
    env: {
      appVersion: readString(env.appVersion) ?? 'unknown',
      platform: readString(env.platform) ?? 'unknown',
      arch: readString(env.arch) ?? 'unknown',
      osVersion: readString(env.osVersion) ?? undefined,
      harness: readIssueHarness(env.harness),
      modelId: normalizeIssueModelId(env.modelId),
    },
  };
}

function readIssueHarness(value: unknown): IssueEnv['harness'] {
  return value === 'Claude Code' || value === 'Codex' || value === 'Pi' || value === 'ACP' ? value : undefined;
}

function normalizeIssueModelId(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const normalized = value.trim().replace(/\s+/g, ' ').slice(0, 200).trim();
  return normalized || undefined;
}

export function buildIssueConfirmDecision(
  confirmed: true,
  draft: IssueDraft,
  uiLanguage?: string,
): Record<string, unknown>;
export function buildIssueConfirmDecision(
  confirmed: false,
): Record<string, unknown>;
export function buildIssueConfirmDecision(
  confirmed: boolean,
  draft?: IssueDraft,
  uiLanguage = currentUiLanguage(),
): Record<string, unknown> {
  if (!confirmed || !draft) return { confirmed: false };
  return {
    confirmed: true,
    title: draft.title.trim(),
    body: draft.body.trim(),
    type: draft.type,
    uiLanguage,
  };
}

export function currentUiLanguage(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().locale || 'zh-CN';
  } catch {
    return 'zh-CN';
  }
}

function stringifyCompact(value: unknown): string {
  return JSON.stringify(value, null, 2);
}

function readHeadingPreview(lines: string[], startIndex: number): string {
  let fenceMarker: '```' | '~~~' | null = null;
  for (let index = startIndex; index < lines.length; index += 1) {
    const line = lines[index];
    const fence = readFenceMarker(line);
    if (fenceMarker) {
      if (fence === fenceMarker) fenceMarker = null;
      continue;
    }
    if (fence) {
      fenceMarker = fence;
      continue;
    }
    if (/^#{1,6}\s+/.test(line)) return '';
    const trimmed = line.trim();
    if (!trimmed) continue;
    return trimmed.length > 80 ? `${trimmed.slice(0, 80)}...` : trimmed;
  }
  return '';
}

function compactPlanReviewPath(filePath: string): string {
  const normalized = filePath.trim();
  if (normalized.length <= 42) return normalized;
  const name = basenameFromPath(normalized);
  if (name.length >= 36) return `...${name.slice(-36)}`;
  return `.../${name}`;
}

function basenameFromPath(filePath: string): string {
  const parts = filePath.split(/[\\/]+/).filter(Boolean);
  return parts[parts.length - 1] ?? filePath;
}

function readFenceMarker(line: string): '```' | '~~~' | null {
  const match = /^\s{0,3}(```|~~~)/.exec(line);
  return match ? match[1] as '```' | '~~~' : null;
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
