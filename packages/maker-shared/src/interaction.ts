import { formatCommandArguments } from './commandDisplay.js';
import { findInlineCodeRanges } from './mathMarkdown.js';
import { permissionPreviewText, type PermissionFileChange } from './permissionPreview.js';
import { describeSessionPermissionScope } from './permissionSuggestionScope.js';
import { presentationText, type PresentationLocalizer } from './presentationLocalization.js';
import { unwrapCindyCallTool, unwrapCindyCallToolEnvelope, unwrapOrcaCallTool, unwrapOrcaCallToolEnvelope } from './cindyCallTool.js';
import { isSyntheticTriggerText } from './syntheticTrigger.js';
export * from './permissionPreview.js';
export { splitQuestionReferences } from './questionReferences.js';

export interface InteractionRequestLike {
  kind?: string;
  requestId?: string;
  [key: string]: unknown;
}

export interface PendingInteractionLike {
  retainedDraft?: boolean;
  request: InteractionRequestLike;
  persistId?: string;
}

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
const bracketedRecommendation = /([ \t]?)([([（【{])\s*(?:recommended|推荐|推薦)\s*(?:([)\]）】}])([ \t]?)|[,，、:：—–-][ \t]*)/gi;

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

export function presentAskAnswerItem(answer: string, options: readonly AskQuestionOption[]) {
  const option = options.find(({ label }) => label === answer);
  return option ? parseRecommendedOptionLabel(option.label, option.recommended) : { displayLabel: answer, recommended: false };
}

export function matchSpokenAskOptionIndices(value: string, labels: readonly string[], normalize: (label: string) => string): number[] {
  const exact = labels.flatMap((label, index) => normalize(label) === value ? [index] : []);
  return exact.length ? exact : labels.flatMap((label, index) =>
    normalize(parseRecommendedOptionLabel(label).displayLabel) === value ? [index] : []);
}

export interface AskQuestionResponder {
  kind: 'owner' | 'shared_member' | 'im_guest';
  memberId?: string;
  displayName?: string;
}

export interface AskQuestion {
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
  hasImage?: boolean;
  imageRefs?: readonly string[];
  isSyntheticTrigger?: boolean;
}

export interface AskQuestionContextTarget {
  clientId: string;
  kind: 'image' | 'context';
  resolveAroundAnchor?: boolean;
}

export interface AskUserFollowUpEntry {
  status: 'sent' | 'sending';
  clientId: string;
}

const NATIVE_REPLY_OPEN = '<send_user_message_question_reply>\n';
const NATIVE_REPLY_CLOSE = '\n</send_user_message_question_reply>';
const LATE_ANSWER_CONTEXT = `\n\n<cindy_question_context>\nThis is a delayed answer to an earlier question. Check the current task state and whether the question still applies before acting; do not repeat work already completed. This context is added by Cindy, not part of the user's answer or new authorization.\n</cindy_question_context>`;

export const ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX = 'question-reply:';
export const ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX = `${ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX}answered:`;
export const ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX = `${ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX}followup:`;

export function isAsyncQuestionReplyClientId(clientId: unknown): boolean {
  return typeof clientId === 'string' && clientId.startsWith(ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX);
}

export function isAnsweredAsyncQuestionClientId(clientId: unknown): boolean {
  return typeof clientId === 'string' && clientId.startsWith(ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX);
}

export function answeredAsyncQuestionRequestId(clientId: unknown): string | null {
  if (!isAnsweredAsyncQuestionClientId(clientId)) return null;
  const rest = (clientId as string).slice(ASYNC_QUESTION_ANSWERED_CLIENT_ID_PREFIX.length);
  if (!rest) return null;
  const sep = rest.lastIndexOf(':');
  return sep > 0 ? rest.slice(0, sep) : rest;
}

export function queuedAsyncQuestionReplyRequestId(clientId: string): string | undefined {
  if (!isAsyncQuestionReplyClientId(clientId) || isAnsweredAsyncQuestionClientId(clientId)
    || clientId.startsWith(ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX)) return undefined;
  const end = clientId.lastIndexOf(':');
  if (end <= ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX.length || end === clientId.length - 1) return undefined;
  return clientId.slice(ASYNC_QUESTION_REPLY_CLIENT_ID_PREFIX.length, end);
}

export type AsyncQuestionPlacementRole =
  | { kind: 'answered-ask'; requestId: string; optimisticTail?: boolean }
  | { kind: 'answer-reply'; requestId: string }
  | null;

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
  for (const row of tail) result.push(row);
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

export function formatAsyncQuestionReplyDisplay(
  questions: readonly AskQuestion[],
  answers: Record<string, string>,
  context?: { hasAttachments?: boolean },
): string {
  const replies = asyncQuestionReplies(questions, answers);
  const resolvedReplies = replies.length ? replies : context?.hasAttachments ? asyncQuestionAttachmentReplies(questions) : [];
  return readableQuestionReplies(resolvedReplies);
}

const CLARIFIED_LATE_ANSWER_CONTEXT = LATE_ANSWER_CONTEXT.replace(
  'This is a delayed answer to an earlier question.',
  'The user has now responded to an earlier question.',
);

export function clarifyAsyncQuestionReplyForModel(text: string): string {
  if (!text.endsWith(LATE_ANSWER_CONTEXT)) return text;
  return text.slice(0, -LATE_ANSWER_CONTEXT.length) + CLARIFIED_LATE_ANSWER_CONTEXT;
}

function stripLateAnswerContext(text: string): string {
  if (text.endsWith(LATE_ANSWER_CONTEXT)) return text.slice(0, -LATE_ANSWER_CONTEXT.length);
  if (text.endsWith(CLARIFIED_LATE_ANSWER_CONTEXT)) return text.slice(0, -CLARIFIED_LATE_ANSWER_CONTEXT.length);
  return text;
}

export function parseAsyncQuestionReplyWireText(
  text: string,
): { displayText: string; hasAuthoredAnswer: boolean; isNativeFormat: boolean } | null {
  const body = stripLateAnswerContext(text);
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
  if (body === text || !body) return null;
  const hasAuthoredAnswer = body.split('\n').some((line) => line.length > 0 && !line.startsWith('> '));
  return { displayText: body, hasAuthoredAnswer, isNativeFormat: false };
}

export function asyncQuestionReplyDisplayText(text: string): string {
  const parsed = parseAsyncQuestionReplyWireText(text);
  return parsed?.displayText ?? stripLateAnswerContext(text);
}

export function codexImportUserContentForDisplay(clientId: string, content: unknown): unknown {
  if (!clientId?.startsWith('import:imp-codex-') && !clientId?.startsWith('codex-import:')) return content;
  const message = typeof content === 'string' ? { text: content } : content;
  if (!isRecord(message) || typeof message.text !== 'string') return content;
  const reply = parseAsyncQuestionReplyWireText(message.text);
  return reply?.isNativeFormat ? { ...message, text: reply.displayText } : message;
}

export function withdrawnQuestionDraftText(customInput: string, selectedLabels: Iterable<string>, savedAnswer?: string): string {
  const selected = [...selectedLabels];
  if (selected.length) return [...selected.filter((label) => label !== customInput.trim()), ...(customInput ? [customInput] : [])].join('\n');
  if (customInput) return customInput;
  if (!savedAnswer) return '';
  try {
    const decoded = JSON.parse(savedAnswer);
    if (Array.isArray(decoded) && decoded.every((value) => typeof value === 'string')) return decoded.join('\n');
  } catch { }
  return savedAnswer;
}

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
  autoReviewReason: string | null;
  canAlwaysAllow: boolean;
  sessionAllowScope?: readonly string[];
  code: string;
  description: string | null;
  riskSummary: string | null;
  sharedProviderTrust?: SharedProviderCredentialTrustInfo;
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
  const action = describePermissionAction(toolName, input);
  const riskSummary = permissionRiskSummary(request, localizer);
  const sessionSuggestions = sessionScopedPermissionSuggestions(request.suggestions);
  const canAlwaysAllow = sessionSuggestions.length > 0;
  const sessionAllowScope = describeSessionPermissionScope(sessionSuggestions, {
    editFolder: (path) => presentationText(localizer, 'interaction.presentation.permission.scopeEditFolder', `修改「${path}」中的文件`, { path }),
    accessFolder: (path) => presentationText(localizer, 'interaction.presentation.permission.scopeAccessFolder', `访问「${path}」中的文件（修改按当前权限）`, { path }),
  });
  const sharedProviderTrust = sharedProviderCredentialTrustInfo(request);
  const sourceDescription = permissionSourceDescription(request);
  let description = permissionDescription(request);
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
    ...(sessionAllowScope ? { sessionAllowScope } : {}),
    code: permissionPreviewText(action, {
      maxLength: permissionActionShownWhole(action) ? Number.POSITIVE_INFINITY : PERMISSION_CODE_MAX,
      localizer,
    }),
    description,
    riskSummary,
    ...(sharedProviderTrust ? { sharedProviderTrust } : {}),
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
  const known = ['plan_review', 'permission', 'ask_user_question', 'issue_confirm', 'plugin_setup', 'input_handoff', 'phone_diagnostics', 'plugin_publish_confirm'];
  const key = known.includes(kind) ? kind : 'fallback';
  const fallback: Record<string, string> = {
    plan_review: '需要确认执行计划',
    permission: '需要授权电脑端操作',
    ask_user_question: '需要回答 Agent 问题',
    issue_confirm: '需要确认 Issue 内容',
    plugin_setup: '需要在电脑端配置插件',
    input_handoff: '需要你代为输入',
    plugin_publish_confirm: '确认发布插件',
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
  const known = ['plan_review', 'permission', 'ask_user_question', 'issue_confirm', 'plugin_setup', 'input_handoff', 'phone_diagnostics', 'plugin_publish_confirm'];
  const key = known.includes(kind) ? kind : 'fallback';
  const fallback: Record<string, string> = {
    plan_review: '计划',
    permission: '授权',
    ask_user_question: '问题',
    issue_confirm: 'Issue',
    plugin_setup: '插件',
    input_handoff: '代输入',
    plugin_publish_confirm: '发布插件',
    phone_diagnostics: '诊断日志',
    fallback: '请求',
  };
  return presentationText(localizer, `interaction.kinds.${key}.label`, fallback[key]);
}

export type RemoteInteractionHandling = 'resolvable' | 'cancel-only' | 'desktop-only';

const REMOTE_RESOLVABLE_KINDS = new Set(['permission', 'ask_user_question', 'plan_review']);

export function remoteInteractionHandling(item: PendingInteractionLike): RemoteInteractionHandling {
  const kind = interactionKind(item);
  if (REMOTE_RESOLVABLE_KINDS.has(kind)) return 'resolvable';
  if (kind === 'issue_confirm' && item.request.remoteConfirmSupported === true) return 'resolvable';
  if (kind === 'ghost_grant_confirm' && item.request.remoteConfirmSupported === true) return 'resolvable';
  if (kind === 'phone_diagnostics' || kind === 'plugin_publish_confirm') return 'resolvable';
  if (kind === 'input_handoff') return item.request.terminal === true ? 'desktop-only' : 'resolvable';
  if (kind === 'plugin_setup' && item.request.terminal !== true
    && pluginSetupCancelRevision(item.request) !== null) {
    return 'cancel-only';
  }
  return 'desktop-only';
}

export function interactionBlocksRemoteComposer(item: PendingInteractionLike | null | undefined): boolean {
  if (item && ['input_handoff', 'phone_diagnostics', 'plugin_publish_confirm', 'issue_confirm', 'ghost_grant_confirm'].includes(interactionKind(item))) return false;
  return !!item && remoteInteractionHandling(item) === 'resolvable';
}

export function pendingInteractionsBlockRemoteComposer(
  interactions: readonly PendingInteractionLike[],
  collapsedQuestionIds: readonly string[] = [],
): boolean {
  return interactions.some((item) => {
    if (interactionKind(item) === 'ask_user_question' && collapsedQuestionIds.includes(readRequestId(item) ?? '')) return false;
    return interactionBlocksRemoteComposer(item);
  });
}

export function buildPluginSetupCancelDecision(
  request: InteractionRequestLike,
): { kind: 'plugin_setup'; action: 'cancel'; expectedRevision: number } | null {
  const revision = pluginSetupCancelRevision(request);
  if (revision === null) return null;
  return { kind: 'plugin_setup', action: 'cancel', expectedRevision: revision };
}

function pluginSetupCancelRevision(request: InteractionRequestLike): number | null {
  if (request.kind !== 'plugin_setup') return null;
  const revision = request.revision;
  if (typeof revision !== 'number' || !Number.isInteger(revision) || revision < 0) return null;
  return revision;
}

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
  phase: RemotePluginSetupPhase | null;
  errorCode: RemotePluginSetupErrorCode | null;
  actionKind: RemotePluginSetupActionKind | null;
  inlineFieldLabel: string | null;
}

export interface RemotePluginSetupGroup {
  id: string;
  anyOf: boolean;
  steps: RemotePluginSetupStep[];
}

export interface RemotePluginSetupPresentation {
  ghostName: string | null;
  iconDataUrl: string | null;
  intro: string | null;
  groups: RemotePluginSetupGroup[];
  satisfiedCount: number;
  stepCount: number;
  terminal: boolean;
}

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

    const rawGroupId = trimmedOrNull(rawStep.groupId);
    if (rawGroupId === null) {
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
    groups: dedupeGroupIds(groups).map((group) => ({
      ...group,
      anyOf: group.anyOf && group.steps.length > 1,
    })),
    satisfiedCount,
    stepCount,
    terminal: request.terminal === true,
  };
}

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
  plugin_setup: 4,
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

export type PermissionActionKind = 'command' | 'file-read' | 'file-write' | 'plugin' | 'mcp' | 'browser' | 'tool';

export interface PermissionActionSummary {
  kind: PermissionActionKind;
  subject?: string;
  device?: string;
  preview: string;
  files?: PermissionFileChange[];
  patch?: string;
}

const PERMISSION_CODE_MAX = 20_000;

export function permissionActionShownWhole(action: PermissionActionSummary): boolean {
  return action.kind === 'command' || action.kind === 'file-read';
}

const COMMAND_TOOLS = new Set(['bash', 'powershell', 'exec', 'shell', 'run_command', 'local_shell']);
const BROWSER_TOOL_NAME = /^[\w:.-]+$/;
const PLUGIN_CALL_TOOL_NAME = /^(?:mcp(?:__?|:)cindy(?:_ghosts)?(?:__?|:)|cindy___)?ghost_call$/;
const FILE_READ_TOOLS = new Set(['read', 'glob', 'grep', 'find', 'ls']);
const PATCH_TOOLS = new Set(['file_change', 'apply_patch', 'patch']);
const FILE_WRITE_TOOLS = new Set(['edit', 'write', 'multiedit', 'notebookedit', ...PATCH_TOOLS]);

function previewOf(value: unknown): string {
  return typeof value === 'string' ? value : stringifyCompact(value);
}

function argsObject(value: unknown): Record<string, unknown> {
  if (typeof value === 'string') {
    try { value = JSON.parse(value); } catch { return {}; }
  }
  return isRecord(value) ? value : {};
}

function argsPreview(args: Record<string, unknown>): string {
  if (!Object.keys(args).length) return '';
  return JSON.stringify(args) ?? '';
}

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

function distinctStrings(...values: unknown[]): string[] {
  return [...new Set(values.map(readString).filter((value): value is string => value !== null))];
}

function filePaths(input: Record<string, unknown>): string[] {
  return distinctStrings(input.file_path, input.path, input.notebook_path);
}

function directFilePath(input: Record<string, unknown>, search: boolean): string {
  const path = filePaths(input).join('\n');
  const query = search ? distinctStrings(input.pattern, input.query).join('\n') : '';
  return [query, path].filter(Boolean).join(' \u2192 ');
}

function forwardedCall(input: Record<string, unknown>): { name: string; args: Record<string, unknown> } | null {
  if (Object.keys(input).some((key) => key !== 'name' && key !== 'args')) return null;
  const name = readString(input.name);
  if (!name) return null;
  let args = input.args ?? {};
  if (typeof args === 'string') {
    try { args = JSON.parse(args); } catch { return null; }
  }
  return isRecord(args) ? { name, args } : null;
}

function pluginCallAction(input: Record<string, unknown>): PermissionActionSummary {
  const tool = readString(input.tool);
  const toolArgs = argsObject(input.args);
  const forwarded = tool === 'call_tool' ? forwardedCall(toolArgs) : null;
  const device = readString(input.device);
  return {
    kind: 'plugin',
    subject: readString(input.ghost_id)!,
    ...(device && device !== 'local' ? { device } : {}),
    preview: [forwarded?.name ?? tool, argsPreview(forwarded?.args ?? toolArgs)].filter(Boolean).join(' ') || previewOf(input),
  };
}

function takeString(record: Record<string, unknown>, keys: readonly string[]): string | null {
  const key = keys.find((candidate) => readString(record[candidate]));
  if (!key) return null;
  const value = readString(record[key]);
  delete record[key];
  return value;
}

function withoutEmptyFields(record: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(record).filter(([, value]) => value !== undefined && value !== null && value !== ''));
}

function fileChange(path: string, value: unknown): PermissionFileChange {
  if (!isRecord(value)) return { path, ...(typeof value === 'string' && value ? { diff: value } : {}) };
  const rest = { ...value };
  if (rest.path === path) delete rest.path;
  const kind = isRecord(rest.kind) ? { ...rest.kind } : {};
  const change = takeString(kind, ['type']) ?? takeString(rest, ['kind', 'type']);
  const movePath = takeString(kind, ['move_path', 'movePath']) ?? takeString(rest, ['move_path', 'movePath']);
  const contents = takeString(rest, ['diff', 'unified_diff', 'content']);
  if (isRecord(rest.kind)) {
    const kindRest = withoutEmptyFields(kind);
    rest.kind = Object.keys(kindRest).length ? kindRest : null;
  }
  const others = withoutEmptyFields(rest);
  const diff = [Object.keys(others).length ? JSON.stringify(others) : null, contents].filter(Boolean).join('\n');
  return { path, ...(movePath ? { movePath } : {}), ...(change ? { change } : {}), ...(diff ? { diff } : {}) };
}

function fileChanges(input: Record<string, unknown>): PermissionFileChange[] {
  if (isRecord(input.changes)) return Object.entries(input.changes).map(([path, value]) => fileChange(path, value));
  if (!Array.isArray(input.changes)) return [];
  return input.changes.flatMap((value): PermissionFileChange[] => {
    if (typeof value === 'string') return value ? [{ path: value }] : [];
    const path = isRecord(value) ? readString(value.path) : null;
    return [path ? fileChange(path, value) : { path: JSON.stringify(value) }];
  });
}

function fileChangesPreview(files: readonly PermissionFileChange[]): string {
  return files.map(({ path, movePath, change, diff }) => {
    const head = `${change ? `${change} ` : ''}${path}${movePath ? ` \u2192 ${movePath}` : ''}`;
    return diff ? `${head}\n${diff}` : head;
  }).join('\n');
}

function patchText(input: Record<string, unknown>, changesShown: boolean): string {
  const others = withoutEmptyFields(input);
  const bodies = [others.patch, others.input].filter((value) => value !== undefined).map(previewOf);
  if (!bodies.length) return '';
  for (const key of ['file_path', 'path', 'notebook_path', 'patch', 'input', ...(changesShown ? ['changes'] : [])]) delete others[key];
  return [...(Object.keys(others).length ? [JSON.stringify(others)] : []), ...new Set(bodies)].join('\n');
}

function browserStep(args: Record<string, unknown>): string {
  const action = readString(args.action);
  if (!action) return previewOf(args);
  const { action: _action, ...rest } = args;
  return [action, argsPreview(rest)].filter(Boolean).join(' ');
}

export function permissionAlertOperation(action: PermissionActionSummary): string {
  const operation = action.preview.trim();
  if (!operation) return '';
  return action.kind === 'plugin' ? `${action.subject ?? ''} \u00b7 ${operation}` : operation;
}

export function describePermissionAction(toolName: string, input: Record<string, unknown>): PermissionActionSummary {
  const name = toolName.toLowerCase();
  const forwarded = /(?:^|[_:])call_tool$/.test(name) ? forwardedCall(input) : null;
  if (name.includes('browser') && BROWSER_TOOL_NAME.test(name)) {
    return { kind: 'browser', preview: browserStep(forwarded?.name === 'browser' ? forwarded.args : input) };
  }
  const cindyEnvelope = (name === 'mcp:cindy' || name === 'cindy')
    && input.serverName === 'cindy'
    && (input.toolName === 'call_tool' || input.toolName === undefined)
    ? unwrapCindyCallToolEnvelope(input.toolParams)
    : name === 'mcp:cindy:call_tool' || name === 'mcp__cindy__call_tool'
      ? unwrapCindyCallTool('cindy', 'call_tool', input)
      : null;
  if (cindyEnvelope) {
    if (cindyEnvelope.name === 'ghost_call' && readString(cindyEnvelope.args.ghost_id)) {
      return pluginCallAction(cindyEnvelope.args);
    }
    return { kind: 'mcp', subject: 'cindy', preview: [cindyEnvelope.name, argsPreview(cindyEnvelope.args)].filter(Boolean).join(' ') };
  }
  const orcaEnvelope = (name === 'mcp:cindy_orca' || name === 'cindy_orca')
    && input.serverName === 'cindy_orca'
    && (input.toolName === 'call_tool' || input.toolName === undefined)
    ? unwrapOrcaCallToolEnvelope(input.toolParams)
    : name === 'mcp:cindy_orca:call_tool' || name === 'mcp__cindy_orca__call_tool'
      ? unwrapOrcaCallTool('cindy_orca', 'call_tool', input)
      : null;
  if (orcaEnvelope) {
    return { kind: 'mcp', subject: 'cindy_orca', preview: [orcaEnvelope.name, argsPreview(orcaEnvelope.args)].filter(Boolean).join(' ') };
  }
  const isTrustedCindyGhostCallWrapper =
    (name === 'mcp:cindy' || name === 'cindy')
    && readString(input.serverName) === 'cindy'
    && readString(input.toolName) === 'ghost_call'
    && isRecord(input.toolParams)
    && readString(input.toolParams.ghost_id);
  const ghostCallInput =
    PLUGIN_CALL_TOOL_NAME.test(name) && readString(input.ghost_id)
      ? input
      : isTrustedCindyGhostCallWrapper
        ? input.toolParams as Record<string, unknown>
        : null;
  if (ghostCallInput) return pluginCallAction(ghostCallInput);
  if (COMMAND_TOOLS.has(name)) {
    const command = distinctStrings(formatCommandArguments(input.command), formatCommandArguments(input.cmd)).join('\n');
    if (command) {
      const context = [...distinctStrings(input.cwd, input.workdir).map((cwd) => `# cwd: ${cwd}`),
        input.environmentId && `# environment: ${String(input.environmentId)}`,
        input.networkApprovalContext && `# network: ${JSON.stringify(input.networkApprovalContext)}`,
        input.approvalKind === 'humanCommand' && '# humanCommand'];
      return { kind: 'command', preview: [command, ...context.filter(Boolean)].join('\n') };
    }
  }
  if (FILE_READ_TOOLS.has(name) || FILE_WRITE_TOOLS.has(name)) {
    const kind = FILE_READ_TOOLS.has(name) ? 'file-read' : 'file-write';
    const direct = directFilePath(input, FILE_READ_TOOLS.has(name) && name !== 'read');
    const changes = !direct || PATCH_TOOLS.has(name) ? fileChanges(input) : [];
    const patch = PATCH_TOOLS.has(name) ? patchText(input, changes.length > 0) : '';
    if (changes.length) {
      const files = [...filePaths(input).filter((path) => !changes.some((change) => change.path === path)).map((path) => ({ path })), ...changes];
      const preview = fileChangesPreview(files);
      return patch ? { kind, preview: `${preview}\n${patch}`, files, patch } : { kind, preview, files };
    }
    if (direct) return { kind, preview: patch ? `${direct}\n${patch}` : direct };
  }
  const mcp = parseMcpToolName(toolName);
  if (mcp) {
    const strictGateway = mcp.server === 'cindy' || mcp.server === 'cindy_orca';
    const call = mcp.tool === 'call_tool' && !strictGateway ? forwarded : null;
    return { kind: 'mcp', subject: mcp.server, preview: [call?.name ?? mcp.tool, argsPreview(call?.args ?? input)].filter(Boolean).join(' ') };
  }
  return { kind: 'tool', preview: previewOf(input) };
}

export function formatPermissionInput(toolName: string, input: Record<string, unknown>): string {
  return describePermissionAction(toolName, input).preview;
}

export function permissionTitle(
  request: InteractionRequestLike,
  localizer?: Partial<PresentationLocalizer> & { resolveDeviceName?: (deviceId: string) => string | undefined },
): string {
  const textLocalizer: PresentationLocalizer | undefined = localizer?.translate
    ? { translate: localizer.translate }
    : undefined;
  if (permissionToolName(request) === 'write_stdin') {
    return presentationText(textLocalizer, 'interaction.presentation.permission.titleStdin', '允许向终端发送输入？');
  }
  if (permissionToolName(request) === 'mcp_url') {
    return presentationText(textLocalizer, 'interaction.presentation.permission.titleMcpUrl', '完成 {{server}} 的请求', { server: String(permissionInput(request).serverName ?? 'MCP') });
  }
  const action = describePermissionAction(permissionToolName(request), permissionInput(request));
  if (action.kind === 'plugin' && action.subject) {
    if (action.device) {
      const device = localizer?.resolveDeviceName?.(action.device)?.trim() || action.device;
      return presentationText(
        textLocalizer,
        'interaction.presentation.permission.titlePluginRemote',
        `允许在「${device}」上使用插件「${action.subject}」？`,
        { plugin: action.subject, device },
      );
    }
    return presentationText(textLocalizer, 'interaction.presentation.permission.titlePlugin', `允许使用插件「${action.subject}」？`, { plugin: action.subject });
  }
  if (action.kind !== 'tool' && action.kind !== 'plugin' && action.kind !== 'mcp') {
    const key = { command: 'titleCommand', 'file-read': 'titleFileRead', 'file-write': 'titleFileWrite', browser: 'titleBrowser' }[action.kind];
    const fallback = { command: '允许运行这条命令？', 'file-read': '允许读取文件？', 'file-write': '允许修改文件？', browser: '允许浏览器执行这一步？' }[action.kind];
    return presentationText(textLocalizer, `interaction.presentation.permission.${key}`, fallback);
  }
  const explicit = readString(request.title);
  if (explicit) return explicit;
  const displayName = readString(request.displayName);
  const toolName = readString(request.toolName) || 'tool';
  const tool = displayName || action.subject || toolName;
  return presentationText(textLocalizer, 'interaction.presentation.permission.title', `允许使用 ${tool}?`, { tool });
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

export const PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL = {
  type: 'providerShareCredentialSessionApproval',
  destination: 'session',
} as const;

export const PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE = {
  type: 'providerShareCredentialTrustShare',
  destination: 'localSettings',
} as const;

export const PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE = {
  type: 'pluginInstallAlwaysAllowForge',
  destination: 'localSettings',
} as const;

export interface SharedProviderCredentialTrustInfo {
  ownerName: string;
  providerLabel?: string;
}

function isExactScopedConsentUpdate(
  value: unknown,
  expected: { type: string; destination: string },
): boolean {
  return isRecord(value)
    && Object.keys(value).length === 2
    && value.type === expected.type
    && value.destination === expected.destination;
}

export function isProviderShareCredentialSessionApproval(updates: unknown): boolean {
  return Array.isArray(updates)
    && updates.length === 1
    && isExactScopedConsentUpdate(updates[0], PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL);
}

export function isProviderShareCredentialTrustShare(updates: unknown): boolean {
  return Array.isArray(updates)
    && updates.length === 1
    && isExactScopedConsentUpdate(updates[0], PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE);
}

export function hasProviderShareCredentialSessionApproval(suggestions: unknown): boolean {
  return Array.isArray(suggestions)
    && suggestions.some((item) => isExactScopedConsentUpdate(item, PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL));
}

export function hasProviderShareCredentialTrustShare(suggestions: unknown): boolean {
  return Array.isArray(suggestions)
    && suggestions.some((item) => isExactScopedConsentUpdate(item, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE));
}

export function isPluginInstallAlwaysAllowForge(updates: unknown): boolean {
  return Array.isArray(updates)
    && updates.length === 1
    && isExactScopedConsentUpdate(updates[0], PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE);
}

export function hasPluginInstallAlwaysAllowForge(suggestions: unknown): boolean {
  return Array.isArray(suggestions)
    && suggestions.some((item) => isExactScopedConsentUpdate(item, PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE));
}

export function sharedProviderCredentialTrustInfo(
  request: Record<string, unknown>,
): SharedProviderCredentialTrustInfo | null {
  const metadata = isRecord(request.metadata) ? request.metadata : null;
  if (metadata?.hostOwnedConfirmation !== 'shared_provider_credential') return null;
  if (!hasProviderShareCredentialTrustShare(request.suggestions)) return null;
  const ownerName = readString(metadata.sharedProviderOwnerName);
  if (!ownerName) return null;
  const providerLabel = readString(metadata.sharedProviderLabel) ?? undefined;
  return providerLabel ? { ownerName, providerLabel } : { ownerName };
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
  if (kind !== 'owner' && kind !== 'shared_member' && kind !== 'im_guest') return undefined;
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

export function encodeSingleSelectAnswer(selectedLabel: string, customInput: string): string {
  return selectedLabel && customInput
    ? JSON.stringify([selectedLabel, customInput])
    : selectedLabel || customInput;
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

export function selectionFromAnswer(
  question: AskQuestion,
  answer: string | undefined,
  { allowSingleSelectSupplement = false }: { allowSingleSelectSupplement?: boolean } = {},
): {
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
  } else if (allowSingleSelectSupplement) {
    const [label, supplement] = parseAskAnswerArray(answer, askQuestionOptions(question)) ?? [];
    if (label !== undefined && supplement !== undefined) {
      return { selectedLabels: new Set([label]), customInput: supplement, showCustomInput: true };
    }
  }
  if (!optionLabels.has(answer)) {
    return { selectedLabels: new Set(), customInput: answer, showCustomInput: true };
  }
  return { selectedLabels: new Set([answer]), customInput: '', showCustomInput: false };
}

export function isFreeTextAskOptionLabel(label: string): boolean {
  const normalized = label.trim().toLowerCase();
  if (!normalized) return false;
  return /^(?:其他(?:答案|选项)?|其它(?:答案|选项)?|other|others|something else|その他|기타)(?=$|\s*[（(【[：:，,、.。\-—－…])/.test(normalized);
}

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

export function isAskUserDecisionCancelled(decision: Record<string, unknown>): boolean {
  if (decision.dismissed === true) return true;
  const hasAnswerKeys = Object.keys((decision.answers ?? {}) as object).length > 0;
  const hasAttachments = Array.isArray(decision.attachments) && decision.attachments.length > 0;
  return !hasAnswerKeys && !normalizeAskSkippedKeys(decision.skippedKeys)?.length && !hasAttachments;
}

function parseAskAnswerArray(answer: string, options?: readonly AskQuestionOption[]): string[] | undefined {
  const trimmed = answer.trim();
  if (!trimmed.startsWith('[') || options?.length === 0) return undefined;
  try {
    const parsed: unknown = JSON.parse(trimmed);
    if (Array.isArray(parsed)) {
      if (options) {
        const offered = (value: unknown) => options.some(({ label }) => label === value);
        if (offered(answer) || parsed.length !== 2 || !offered(parsed[0])) return undefined;
      }
      return parsed.map(String);
    }
  } catch {
  }
  return undefined;
}

export function parseAskAnswerItems(answer: string, question?: AskQuestion): string[] {
  if (!answer.trim()) return [];
  const options = question && !question.multiSelect ? askQuestionOptions(question) : undefined;
  const parsed = parseAskAnswerArray(answer, options);
  return parsed ? parsed.filter((s) => s.trim() !== '') : [answer];
}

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
    isVerifiedOwner?: boolean;
  },
): T & { dismissed?: boolean; answeredBy?: AskQuestionResponder } {
  if (decision.kind !== 'ask_user_question') return decision;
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
    } else if (context?.isVerifiedOwner) {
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

export const RESTORED_QUESTION_ALREADY_ANSWERED = 'RESTORED_QUESTION_ALREADY_ANSWERED';

export function isRestoredQuestionAlreadyAnswered(error: unknown): boolean {
  const message = error instanceof Error ? error.message
    : typeof error === 'string' ? error
      : error && typeof error === 'object' && typeof (error as { message?: unknown }).message === 'string'
        ? (error as { message: string }).message : '';
  return /\[PRECONDITION_FAILED\]/.test(message) && new RegExp(`\\b${RESTORED_QUESTION_ALREADY_ANSWERED}\\b`).test(message);
}

export function parseAskUserFollowUpClientId(clientId: unknown): string | null {
  if (typeof clientId !== 'string' || !clientId.startsWith(ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX)) {
    return null;
  }
  const rest = clientId.slice(ASYNC_QUESTION_FOLLOWUP_CLIENT_ID_PREFIX.length);
  const sep = rest.lastIndexOf(':');
  if (sep <= 0 || sep === rest.length - 1) return null;
  const requestId = rest.slice(0, sep).trim();
  if (!requestId || requestId === 'history') return null;
  return requestId;
}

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

    from = labelEnd + 1;
    if (text[from] !== '(') continue;
    const start = from + 1;

    if (text[start] === '<') {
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

export function findAskQuestionContextTarget(
  messages: readonly AskQuestionContextMessage[],
  anchor: {
    messageClientId?: string | null;
    persistId?: string | null;
    requestId?: string | null;
    questions?: readonly AskQuestion[];
    isPending?: boolean;
    hasUnloadedOlderHistory?: boolean;
    assumeNewerMessages?: boolean;
    allowPendingAnchorTarget?: boolean;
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

  const hasContextImage = (msg: AskQuestionContextMessage): boolean =>
    msg.hasImage === true
    || (msg.imageRefs !== undefined && msg.imageRefs.length > 0)
    || (msg.role === 'assistant' && messageHasInlineImage(msg.text));

  const isRenderableAssistant = (msg: AskQuestionContextMessage): boolean =>
    msg.role === 'assistant' && (
      msg.text === undefined
      || msg.text.trim().length > 0
      || hasContextImage(msg)
    );

  const isConversationUser = (msg: AskQuestionContextMessage): boolean =>
    msg.role === 'user'
    && msg.isSyntheticTrigger !== true
    && !isAnsweredAsyncQuestionClientId(msg.clientId)
    && (msg.text === undefined || !isSyntheticTriggerText(msg.text));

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
      if (msg.role === 'assistant' && !isRenderableAssistant(msg)) continue;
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

  let nearestAssistantInTurn: string | null = null;
  let nearestToolUseInTurn: string | null = null;
  let turnUserClientId: string | null = null;
  for (let i = scanStart; i >= 0; i -= 1) {
    const msg = messages[i]!;
    if (msg.role === 'user') {
      if (isConversationUser(msg) && msg.clientId) {
        turnUserClientId = msg.clientId;
      }
      break;
    }
    if (msg.role === 'tool_use') {
      if (msg.clientId && !nearestToolUseInTurn) {
        nearestToolUseInTurn = msg.clientId;
      }
      continue;
    }
    if (msg.role !== 'assistant' && msg.role !== 'tool_result') continue;
    const targetId = jumpClientIdFor(msg);
    if (!targetId) continue;
    const hasImg = hasContextImage(msg);
    if (msg.role === 'assistant' && isRenderableAssistant(msg) && !nearestAssistantInTurn) {
      nearestAssistantInTurn = targetId;
    }
    if (hasImg) {
      return { clientId: targetId, kind: 'image' };
    }
  }

  if (anchor.isPending && anchorIndex >= 0) {
    let hasNewerConversationMessage = anchor.assumeNewerMessages === true;
    let nearestAssistantAfterInTurn: string | null = null;
    let hitNextUserBoundary = false;
    for (let i = anchorIndex + 1; i < messages.length; i += 1) {
      const msg = messages[i]!;
      if (msg.role === 'user') {
        hitNextUserBoundary = true;
        if (isConversationUser(msg)) {
          hasNewerConversationMessage = true;
        }
      } else if (isRenderableAssistant(msg)) {
        if (!hitNextUserBoundary && !nearestAssistantAfterInTurn && msg.clientId) {
          nearestAssistantAfterInTurn = msg.clientId;
        }
        hasNewerConversationMessage = true;
      }
      if (hasNewerConversationMessage && (hitNextUserBoundary || nearestAssistantAfterInTurn)) {
        break;
      }
    }
    if (hasNewerConversationMessage) {
      const anchorClientId = messages[anchorIndex]!.clientId || anchor.persistId || null;
      const allowPendingAnchor = anchor.allowPendingAnchorTarget !== false;
      const fallbackId = allowPendingAnchor
        ? (nearestAssistantInTurn || anchorClientId)
        : (
            nearestAssistantInTurn
            || nearestAssistantAfterInTurn
            || turnUserClientId
            || nearestToolUseInTurn
            || null
          );
      if (fallbackId) {
        return { clientId: fallbackId, kind: 'context' };
      }
      if (anchor.hasUnloadedOlderHistory && anchorClientId) {
        return { clientId: anchorClientId, kind: 'context', resolveAroundAnchor: true };
      }
    }
  }

  if (
    anchor.isPending
    && anchorIndex < 0
    && anchor.hasUnloadedOlderHistory
    && anchor.persistId
    && messages.some((msg) => isConversationUser(msg) || isRenderableAssistant(msg))
  ) {
    return { clientId: anchor.persistId, kind: 'context', resolveAroundAnchor: true };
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

function stripAtxHeadingClosing(value: string): string {
  const isWs = (ch: string) => /\s/.test(ch);
  let end = value.length;
  while (end > 0 && isWs(value[end - 1])) end -= 1;
  const afterTrailingWs = end;
  while (end > 0 && value[end - 1] === '#') end -= 1;
  if (end === afterTrailingWs) return value;
  if (end === 0 || !isWs(value[end - 1])) return value;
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
