import { imText } from './imText';
import {
  hasSessionPermissionUpdates,
  type AskUserQuestionItem,
  type InteractionDecision,
  type InteractionRequest,
} from '@cindy/maker-core';
import {
  hasPluginInstallAlwaysAllowForge,
  isPluginInstallAlwaysAllowForge,
  PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE,
} from '@cindy/maker-shared/interaction';
import {
  hasProviderShareCredentialSessionApproval,
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
} from '../../../shared/providerShareCredentialConsent';
import { GHOST_INSTALL_CONSENT_TOOL_NAME } from '../../../shared/ghostInstallConsent';

export type SessionPermissionRequest = Pick<
  Extract<InteractionRequest, { kind: 'permission' }>,
  'toolName' | 'metadata' | 'suggestions'
>;

export const MAX_OPTIONS = 6;
export const MAX_PLAN_LEN = 1500;
export const BTN_LABEL_MAX = 30;
export const HOOK_PERMISSION_INPUT_SUMMARY_MAX = 600;
export const IM_PERMISSION_INPUT_PREVIEW_MAX = 800;
export const IM_ASK_OPTION_PREVIEW_MAX_BYTES = 2400;
export const IM_ASK_TOTAL_PREVIEW_MAX_BYTES = 6000;
export function askContinueLabel(): string {
  return imText('imBot.text.shared.card.askContinue');
}
export function encodeAskOptionAnswers(
  multiSelect: boolean,
  labels: readonly string[],
): string {
  if (labels.length === 0) return '';
  return multiSelect ? JSON.stringify(labels) : labels[0]!;
}

export function formatAskAnswersForDisplay(answers: Record<string, string>): string {
  return Object.values(answers)
    .map((value) => {
      try {
        const parsed = JSON.parse(value) as unknown;
        if (Array.isArray(parsed) && parsed.every((item) => typeof item === 'string')) {
          return parsed.join(', ');
        }
      } catch {
      }
      return value;
    })
    .join('；');
}

export function truncateBlock(s: string, max: number): string {
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}\n\n${imText('imBot.text.shared.card.truncated')}` : s;
}

export function truncateInline(s: string, max: number): string {
  if (!s) return '';
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

function sliceUtf8Bytes(text: string, maxBytes: number): { text: string; truncated: boolean } {
  if (maxBytes <= 0) return { text: '', truncated: text.length > 0 };
  if (Buffer.byteLength(text, 'utf8') <= maxBytes) return { text, truncated: false };
  let bytes = 0;
  let end = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, 'utf8');
    if (bytes + chBytes > maxBytes) break;
    bytes += chBytes;
    end += ch.length;
  }
  return { text: text.slice(0, end), truncated: true };
}

export function formatAskOptionPreviewLines(
  preview: string | undefined,
  budget: { remainingBytes: number },
): string[] {
  if (!preview || !preview.trim()) return [];
  const raw = preview.trimEnd();
  const truncatedLine = `> ${imText('imBot.text.shared.card.truncated')}`;
  const markerBytes = Buffer.byteLength(truncatedLine, 'utf8') + 1;
  const optionBudget = Math.min(IM_ASK_OPTION_PREVIEW_MAX_BYTES, Math.max(0, budget.remainingBytes));
  if (optionBudget <= markerBytes) {
    budget.remainingBytes = 0;
    return [truncatedLine];
  }
  const quotedAll = raw.split('\n').map((line) => (line.length > 0 ? `> ${line}` : '>')).join('\n');
  const fullBytes = Buffer.byteLength(quotedAll, 'utf8');
  if (fullBytes <= optionBudget) {
    budget.remainingBytes = Math.max(0, budget.remainingBytes - fullBytes);
    return quotedAll.split('\n');
  }
  const sliced = sliceUtf8Bytes(quotedAll, optionBudget - markerBytes);
  const lines = sliced.text.length > 0 ? sliced.text.split('\n') : [];
  lines.push(truncatedLine);
  const usedBytes = Buffer.byteLength(lines.join('\n'), 'utf8');
  budget.remainingBytes = Math.max(0, budget.remainingBytes - usedBytes);
  return lines;
}

export function buildAskAnswerDecision(
  questionText: string,
  answerText: string,
): InteractionDecision {
  return { kind: 'ask_user_question', answers: { [questionText]: answerText } };
}

export function resolveQuestionTextAnswer(
  question: Pick<AskUserQuestionItem, 'options'>,
  rawText: string,
): string {
  const text = rawText.trim();
  if (!/^\d+$/.test(text)) return text;
  const index = Number(text);
  const option = Number.isSafeInteger(index) && index >= 1 ? question.options?.[index - 1] : undefined;
  return option?.label ?? text;
}

type ImQuestionDecision = Extract<InteractionDecision, { kind: 'ask_user_question' }>;

export function attributeImQuestion(decision: ImQuestionDecision, isOwner?: boolean): ImQuestionDecision;
export function attributeImQuestion(decision: InteractionDecision, isOwner?: boolean): InteractionDecision;
export function attributeImQuestion(decision: InteractionDecision, isOwner?: boolean): InteractionDecision {
  return decision.kind === 'ask_user_question' && isOwner !== undefined && Object.keys(decision.answers).length
    ? { ...decision, answeredBy: { kind: isOwner ? 'owner' : 'im_guest' } } : decision;
}

export function buildAskNoAnswerDecision(): InteractionDecision {
  return { kind: 'ask_user_question', answers: {}, dismissed: true };
}

export function buildAskAnswersDecision(answers: Record<string, string>): InteractionDecision {
  return { kind: 'ask_user_question', answers };
}

export function isOneTimePermission(request: Pick<SessionPermissionRequest, 'metadata' | 'suggestions'>): boolean {
  if (request.metadata?.permissionScope === 'once') return true;
  if (request.metadata?.hostOwnedConfirmation === 'plugin_install') {
    return !hasPluginInstallAlwaysAllowForge(request.suggestions);
  }
  return false;
}

export function isAlwaysAllowPermissionDecision(decision: InteractionDecision): boolean {
  return decision.kind === 'permission'
    && decision.behavior === 'allow'
    && (hasSessionPermissionUpdates(decision) || isPluginInstallAlwaysAllowForge(decision.permissionUpdates));
}

export function buildPermissionAllowOnceDecision(): InteractionDecision {
  return { kind: 'permission', behavior: 'allow' };
}

export function buildPermissionAllowAlwaysDecision(request: SessionPermissionRequest): InteractionDecision {
  if (isOneTimePermission(request)) return buildPermissionAllowOnceDecision();
  if (request.metadata?.hostOwnedConfirmation === 'plugin_install'
    && hasPluginInstallAlwaysAllowForge(request.suggestions)) {
    return { kind: 'permission', behavior: 'allow', permissionUpdates: [PLUGIN_INSTALL_ALWAYS_ALLOW_FORGE] };
  }
  if (request.metadata?.hostOwnedConfirmation === 'shared_provider_credential'
    && hasProviderShareCredentialSessionApproval(request.suggestions)) {
    return { kind: 'permission', behavior: 'allow', permissionUpdates: [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL] };
  }
  const acpSessionSuggestion = request.suggestions?.find(
    (entry): entry is Record<string, unknown> =>
      !!entry
      && typeof entry === 'object'
      && !Array.isArray(entry)
      && (entry as Record<string, unknown>).type === 'acpSessionApproval'
      && (entry as Record<string, unknown>).destination === 'session',
  );
  if (acpSessionSuggestion) {
    return {
      kind: 'permission',
      behavior: 'allow',
      permissionUpdates: [{ type: 'acpSessionApproval', destination: 'session' }],
    };
  }
  return {
    kind: 'permission',
    behavior: 'allow',
    permissionUpdates: [
      { type: 'addRules', rules: [{ toolName: request.toolName }], behavior: 'allow', destination: 'session' },
    ],
  };
}

export function buildPermissionDenyDecision(reason: string): InteractionDecision {
  return { kind: 'permission', behavior: 'deny', reason };
}

export function buildPlanApproveDecision(): InteractionDecision {
  return { kind: 'plan_review', behavior: 'allow' };
}

export function buildPlanDenyDecision(reason: string): InteractionDecision {
  return { kind: 'plan_review', behavior: 'deny', reason, dismissed: true };
}

export const PLAN_USER_REJECTED_REASON = 'user_rejected';
export const PERMISSION_USER_DENIED_REASON = 'user_denied';

export type InteractionChoiceStyle = 'primary' | 'default' | 'danger';

export interface InteractionChoice {
  choiceId: string;
  index: number;
  label: string | null;
  answerText?: string;
  style: InteractionChoiceStyle;
  decision: InteractionDecision;
}

interface BaseInteractionModel {
  choices: InteractionChoice[];
  buildDefaultDecision(reason: string): InteractionDecision;
}

export interface AskQuestionModel {
  question: AskUserQuestionItem;
  headerText: string;
  questionBody: string;
  multiSelect: boolean;
  degraded: boolean;
  choices: InteractionChoice[];
}

export interface AskInteractionModel extends BaseInteractionModel {
  kind: 'ask_user_question';
  question: AskUserQuestionItem;
  headerText: string;
  questionBody: string;
  degraded: boolean;
  questions: AskQuestionModel[];
}

export interface PlanInteractionModel extends BaseInteractionModel {
  kind: 'plan_review';
  plan: string;
}

export interface PermissionInteractionModel extends BaseInteractionModel {
  kind: 'permission';
  toolName: string;
  displayTitle: string;
  description: string;
  input: Record<string, unknown>;
}

export type InteractionModel =
  AskInteractionModel | PlanInteractionModel | PermissionInteractionModel;

function displayPermissionInput(toolName: string, input: Record<string, unknown>): Record<string, unknown> {
  if (toolName !== GHOST_INSTALL_CONSENT_TOOL_NAME) return input;
  const source = input.source;
  if (!source || typeof source !== 'object' || Array.isArray(source)) return input;
  const shown: Record<string, unknown> = { ...(source as Record<string, unknown>) };
  delete shown.sourceId;
  return { ...input, source: shown };
}

export function composeInteractionModel(
  req: Extract<InteractionRequest, { kind: 'ask_user_question' }>,
): AskInteractionModel | null;
export function composeInteractionModel(
  req: Extract<InteractionRequest, { kind: 'plan_review' }>,
): PlanInteractionModel;
export function composeInteractionModel(
  req: Extract<InteractionRequest, { kind: 'permission' }>,
): PermissionInteractionModel;
export function composeInteractionModel(req: InteractionRequest): InteractionModel | null;
export function composeInteractionModel(req: InteractionRequest): InteractionModel | null {
  if (req.kind === 'ask_user_question') {
    if (req.questions.length === 0) return null;
    const questions: AskQuestionModel[] = req.questions.map((question) => {
      const headerText = question.header || question.question;
      const options = (question.options ?? []).slice(0, MAX_OPTIONS);
      const questionBody =
        question.header && question.header !== question.question ? question.question : '';
      const choices: InteractionChoice[] =
        options.length === 0
          ? [
              {
                choiceId: 'ask:continue',
                index: 0,
                label: askContinueLabel(),
                answerText: '',
                style: 'default',
                decision: buildAskAnswerDecision(question.question, ''),
              },
            ]
          : options.map((opt, index) => ({
              choiceId: `ask:option:${index}`,
              index,
              label: opt.label,
              answerText: opt.label,
              style: 'default' as const,
              decision: buildAskAnswerDecision(question.question, opt.label),
            }));
      return {
        question,
        headerText,
        questionBody,
        multiSelect: question.multiSelect === true,
        degraded: options.length === 0,
        choices,
      };
    });
    const primary = questions[0];
    return {
      kind: 'ask_user_question',
      question: primary.question,
      headerText: primary.headerText,
      questionBody: primary.questionBody,
      degraded: primary.degraded,
      choices: primary.choices,
      questions,
      buildDefaultDecision: () => buildAskNoAnswerDecision(),
    };
  }

  if (req.kind === 'plan_review') {
    return {
      kind: 'plan_review',
      plan: req.plan,
      choices: [
        {
          choiceId: 'plan:approve',
          index: 0,
          label: null,
          style: 'primary',
          decision: buildPlanApproveDecision(),
        },
        {
          choiceId: 'plan:reject',
          index: 1,
          label: null,
          style: 'danger',
          decision: buildPlanDenyDecision(PLAN_USER_REJECTED_REASON),
        },
      ],
      buildDefaultDecision: (reason) => buildPlanDenyDecision(reason),
    };
  }

  if (req.kind === 'permission') {
    return {
      kind: 'permission',
      toolName: req.toolName,
      displayTitle: req.displayName ?? req.title ?? req.toolName,
      description: req.description ?? '',
      input: displayPermissionInput(req.toolName, req.input),
      choices: [
        {
          choiceId: 'permission:allow-once',
          index: 0,
          label: null,
          style: 'primary',
          decision: buildPermissionAllowOnceDecision(),
        },
        {
          choiceId: 'permission:allow-always',
          index: 1,
          label: null,
          style: 'default',
          decision: buildPermissionAllowAlwaysDecision(req),
        },
        {
          choiceId: 'permission:deny',
          index: 2,
          label: null,
          style: 'danger',
          decision: buildPermissionDenyDecision(PERMISSION_USER_DENIED_REASON),
        },
      ],
      buildDefaultDecision: (reason) => buildPermissionDenyDecision(reason),
    };
  }

  return null;
}

export function needsAskMultiCard(
  req: Extract<InteractionRequest, { kind: 'ask_user_question' }>,
): boolean {
  const hasAnyOptions = req.questions.some((q) => (q.options?.length ?? 0) > 0);
  if (!hasAnyOptions) return false;
  return req.questions.length > 1 || req.questions.some((q) => q.multiSelect === true);
}
