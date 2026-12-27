import {
  answerKey, describePermissionAction, encodeMultiSelectAnswer, normalizeAskQuestions, permissionPreviewTextWithin,
} from '@cindy/maker-shared/interaction';
import type { PluginCompanionAnswer, PluginCompanionInteractionDetail } from '../../shared/pluginCompanions.js';
import { permissionPreviewLocalizer } from '../im/shared/permissionPreviewLocalizer.js';
import { summarizeInteraction } from '../mcp-integrations/taskPhase.js';
import { companionInteractionKind } from './companionLiveLocalCore.js';

export const PLUGIN_COMPANION_PLAN_MAX = 20000;
export const PLUGIN_COMPANION_CONFIRM_MAX = 1200;
const PREVIEW_MAX = 4000;
const WHOLE_ARGUMENTS_MAX = 500;
const MAX_TEXT = 200;

const invalid = (): never => { throw Object.assign(new Error('INVALID_PARAMS'), { code: 'INVALID_PARAMS' }); };
const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : {};
const text = (value: unknown, max = MAX_TEXT) => typeof value === 'string' ? Array.from(value).slice(0, max).join('') : '';

function permissionShownWhole(action: string, input: unknown): boolean {
  if (action === 'command' || action === 'file-read') return true;
  if (action !== 'browser' && action !== 'plugin' && action !== 'mcp' && action !== 'tool') return false;
  if (input !== undefined && (typeof input !== 'object' || input === null || Array.isArray(input))) return false;
  return (JSON.stringify(input ?? {}, null, 2) ?? '').length <= WHOLE_ARGUMENTS_MAX;
}

export function companionInteractionDetail(raw: unknown, ref: string): PluginCompanionInteractionDetail {
  const request = record(raw);
  const kind = companionInteractionKind(raw);
  if (kind === 'question') {
    return {
      ref, kind,
      questions: normalizeAskQuestions(request.questions).slice(0, 20).map(question => ({
        question: text(question.question, 2000),
        header: question.header ? text(question.header) : null,
        options: (question.options ?? []).slice(0, 20).map(option => ({ label: text(option.label, 400), description: option.description ? text(option.description, 1000) : null })),
        multiSelect: question.multiSelect === true,
      })),
    };
  }
  if (kind === 'permission') {
    const toolName = text(request.toolName, 400);
    const action = describePermissionAction(toolName, record(request.input));
    return {
      ref, kind, action: action.kind === 'mcp' ? 'tool' : action.kind, tool: text(request.displayName, 400) || text(request.title, 400) || toolName,
      subject: action.subject ? text(action.subject, 400) : null,
      preview: permissionPreviewTextWithin(action, { maxLength: PREVIEW_MAX, localizer: permissionPreviewLocalizer }),
      allowHere: permissionShownWhole(action.kind, request.input) && Array.from(action.preview).length <= PLUGIN_COMPANION_CONFIRM_MAX,
    };
  }
  if (kind === 'plan') {
    const chars = Array.from(String(request.plan));
    return {
      ref, kind, plan: chars.slice(0, PLUGIN_COMPANION_PLAN_MAX).join(''), truncated: chars.length > PLUGIN_COMPANION_PLAN_MAX,
      allowHere: chars.length <= PLUGIN_COMPANION_CONFIRM_MAX,
    };
  }
  return { ref, kind, title: summarizeInteraction(raw)?.summary ?? null };
}

export function companionInteractionDecision(raw: unknown, answer: PluginCompanionAnswer): Record<string, unknown> {
  const request = record(raw);
  const kind = companionInteractionKind(raw);
  if (answer.kind !== kind) return invalid();
  if (answer.kind === 'permission') return { kind: 'permission', behavior: answer.decision };
  if (answer.kind === 'plan') {
    const feedback = answer.decision === 'deny' ? answer.feedback?.trim() : undefined;
    return { kind: 'plan_review', behavior: answer.decision, ...(feedback ? { reason: feedback } : {}) };
  }
  const questions = normalizeAskQuestions(request.questions);
  if (answer.answers.length !== questions.length) return invalid();
  const answers: Record<string, string> = {};
  questions.forEach((question, index) => {
    const { choices, text: own = '' } = answer.answers[index]!;
    const labels = new Set((question.options ?? []).map(option => option.label));
    if (choices.some(choice => !labels.has(choice)) || (!question.multiSelect && choices.length > 1)) invalid();
    const value = question.multiSelect ? encodeMultiSelectAnswer(question.options ?? [], new Set(choices), own) : own.trim() || choices[0] || '';
    if (!value || value === '[]') invalid();
    answers[answerKey(question)] = value;
  });
  return { kind: 'ask_user_question', answers };
}

export const needsCompanionOwnerConfirmation = (answer: PluginCompanionAnswer) => answer.kind !== 'question' && answer.decision === 'allow';

export interface PluginCompanionAllowPrompt {
  ghostId: string;
  companion: string;
  detail: Extract<PluginCompanionInteractionDetail, { kind: 'permission' | 'plan' }>;
}
