/**
 * automationAiResolve — 自动化运行异常的「让 AI 处理」预填入口。
 *
 * 沿用 Cindy 新建对话草稿预填约定（与 errorDiagnosisPrompt 同口径）：
 * 1. 构建结构化排查指令（先查明原因、重置时间与本机可用方案，待用户一步确认后再改动配置）。
 * 2. 写入 `/cc-agent/new` 草稿（若已有未发送内容则安全追加；重复点击同一问题不重复追加），
 *    随后跳转至 `/cc-agent/new` 停留在新建对话窗口，由用户自行选择模型、按需补充说明后发送。
 */
import type { TFunction } from 'i18next';
import type { JSONContent } from '@tiptap/core';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import {
  formatSubscriptionResetTime,
  type PrCheckDiagnosis,
  type ScheduleFailureReasonCategory,
  type ScheduleMissingPlugin,
} from '@cindy/maker-shared/schedule-model';

import { NEW_MAKER_DRAFT_KEY } from '@/features/cc-agent/newMakerDraftKeys';
import { getDraft, plainTextToTiptapDoc } from '@/lib/composerDraftStore';
import { buildSessionDeepLink } from '@/lib/deepLink';
import { prefillErrorDiagnosisDraft } from '@/lib/errorDiagnosisPrompt';
import {
  MAX_SESSION_REFERENCES,
  reconcileSessionRefsForText,
} from '../../../../shared/agentInputQueue';

export interface AutomationFailureContext {
  scheduleId?: string;
  scheduleName?: string;
  runId: string;
  firedAt?: number;
  finishedAt?: number;
  sessionId?: string;
  failureKind?: 'precheck' | 'rate-limit' | 'execution';
  preRunBlocked?: true;
  errorMsg?: string;
  missingPlugin?: ScheduleMissingPlugin;
  prCheckDiagnosis?: PrCheckDiagnosis;
  reasonCategory: ScheduleFailureReasonCategory;
  resetAtMs?: number;
}

export interface BuildAutomationResolvePromptOptions {
  /**
   * Whether to render each entry's session as a `cindy://session/...` deep link.
   * When omitted, deep links are included only if the resulting prompt fits within
   * `MAX_SESSION_REFERENCES`; otherwise entries fall back to plain `sessionId: <id>`
   * lines so composer send validation never rejects the generated prompt.
   */
  includeSessionLinks?: boolean;
}

function formatFailureEntry(
  item: AutomationFailureContext,
  locale: string | undefined,
  includeSessionLinks: boolean,
): string {
  const lines: string[] = [];
  const label = item.scheduleName?.trim() || item.scheduleId || item.runId;
  lines.push(`- ${label}`);
  if (item.scheduleId) lines.push(`  scheduleId: ${item.scheduleId}`);
  lines.push(`  runId: ${item.runId}`);
  if (item.firedAt && Number.isFinite(item.firedAt)) {
    lines.push(`  firedAt: ${new Date(item.firedAt).toISOString()}`);
  }
  const sessionId = item.sessionId?.trim();
  if (sessionId) {
    lines.push(
      includeSessionLinks
        ? `  session: ${buildSessionDeepLink(sessionId)}`
        : `  sessionId: ${sessionId}`,
    );
  }
  lines.push(`  category: ${item.reasonCategory}`);
  if (item.resetAtMs !== undefined) {
    lines.push(`  resetAt: ${formatSubscriptionResetTime(item.resetAtMs, locale)}`);
  }
  if (item.missingPlugin) {
    lines.push(
      `  missingPlugin: ${item.missingPlugin.name ?? item.missingPlugin.ghostId} (${item.missingPlugin.ghostId}, installed=${Boolean(item.missingPlugin.installed)})`,
    );
  }
  if (item.errorMsg?.trim()) {
    const cleanError = redactSensitiveText(item.errorMsg).trim();
    lines.push(`  error: ${cleanError}`);
  }
  return lines.join('\n');
}

function renderAutomationResolvePrompt(
  t: TFunction,
  failures: readonly AutomationFailureContext[],
  locale: string | undefined,
  includeSessionLinks: boolean,
): string {
  const details = failures
    .map((item) => formatFailureEntry(item, locale, includeSessionLinks))
    .join('\n\n');
  if (failures.length === 1) {
    const single = failures[0];
    return t('scheduler.aiResolve.singlePrompt', {
      name: single.scheduleName?.trim() || single.scheduleId || single.runId,
      details,
    });
  }
  return t('scheduler.aiResolve.multiPrompt', {
    count: failures.length,
    details,
  });
}

/**
 * Build the structured initial prompt for the "Resolve with AI" flow.
 * Instructs the agent to investigate full causes & available alternatives first, then
 * ask the user for one-step confirmation before mutating schedules or billing routes.
 */
export function buildAutomationResolvePrompt(
  t: TFunction,
  failures: readonly AutomationFailureContext[],
  locale?: string,
  options?: BuildAutomationResolvePromptOptions,
): string {
  if (options?.includeSessionLinks === false) {
    return renderAutomationResolvePrompt(t, failures, locale, false);
  }
  const withLinks = renderAutomationResolvePrompt(t, failures, locale, true);
  if (
    options?.includeSessionLinks === true ||
    reconcileSessionRefsForText(withLinks, undefined).length <= MAX_SESSION_REFERENCES
  ) {
    return withLinks;
  }
  return renderAutomationResolvePrompt(t, failures, locale, false);
}

function extractPlainTextFromDoc(doc: JSONContent | null | undefined): string {
  if (!doc) return '';
  if (doc.type === 'paragraph') {
    return (doc.content ?? []).map(extractPlainTextFromDoc).join('');
  }
  if (typeof doc.text === 'string') return doc.text;
  if (Array.isArray(doc.content)) {
    return doc.content.map(extractPlainTextFromDoc).join('\n');
  }
  return '';
}

function extractSessionRefTextFromDoc(doc: JSONContent | null | undefined): string {
  if (!doc) return '';
  if (doc.type === 'hardBreak') return '\n';
  if (doc.type === 'mentionChip') {
    const attrs = doc.attrs as { kind?: unknown; path?: unknown } | undefined;
    return attrs?.kind === 'session' && typeof attrs.path === 'string' ? ` ${attrs.path} ` : '';
  }
  if (doc.type === 'pastedTextChip' || doc.type === 'composerQuote') {
    const attrs = doc.attrs as { text?: unknown } | undefined;
    return typeof attrs?.text === 'string' ? `\n${attrs.text}\n` : '';
  }
  if (doc.type === 'paragraph') {
    return (doc.content ?? []).map(extractSessionRefTextFromDoc).join('');
  }
  if (typeof doc.text === 'string') return doc.text;
  if (Array.isArray(doc.content)) {
    return doc.content.map(extractSessionRefTextFromDoc).join('\n');
  }
  return '';
}

/**
 * Prefill the structured troubleshooting prompt into the New Task composer (`/cc-agent/new`)
 * without auto-sending, so the user can choose the model/provider and send when ready.
 */
export function openAutomationAiResolve(params: {
  failures: readonly AutomationFailureContext[];
  t: TFunction;
  locale?: string;
  navigate: (path: string) => void;
}): boolean {
  const { failures, t, locale, navigate } = params;
  if (failures.length === 0) return false;
  const existingDoc = getDraft(NEW_MAKER_DRAFT_KEY)?.text;
  const existingText = extractPlainTextFromDoc(existingDoc);

  const preferredPrompt = buildAutomationResolvePrompt(t, failures, locale);
  const normalizedPreferred = extractPlainTextFromDoc(
    plainTextToTiptapDoc(preferredPrompt),
  ).trim();
  if (normalizedPreferred && existingText.includes(normalizedPreferred)) {
    navigate('/cc-agent/new');
    return true;
  }

  const plainPrompt = buildAutomationResolvePrompt(t, failures, locale, {
    includeSessionLinks: false,
  });
  const normalizedPlain = extractPlainTextFromDoc(plainTextToTiptapDoc(plainPrompt)).trim();
  if (normalizedPlain && existingText.includes(normalizedPlain)) {
    navigate('/cc-agent/new');
    return true;
  }

  const existingRefText = extractSessionRefTextFromDoc(existingDoc);
  const combinedFits =
    reconcileSessionRefsForText(`${existingRefText}\n${preferredPrompt}`, undefined).length <=
    MAX_SESSION_REFERENCES;
  prefillErrorDiagnosisDraft(combinedFits ? preferredPrompt : plainPrompt);
  navigate('/cc-agent/new');
  return true;
}
