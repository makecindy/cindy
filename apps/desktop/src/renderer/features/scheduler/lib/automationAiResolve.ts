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

export interface AutomationFailureContext {
  deviceId?: string | null;
  deviceName?: string | null;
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

function formatFailureEntry(
  item: AutomationFailureContext,
  locale?: string,
): string {
  const lines: string[] = [];
  const label = item.scheduleName?.trim() || item.scheduleId || item.runId;
  lines.push(`- ${label}`);
  if (item.deviceId) {
    lines.push(`  device: ${item.deviceName ? `${item.deviceName} (${item.deviceId})` : item.deviceId}`);
  }
  if (item.scheduleId) lines.push(`  scheduleId: ${item.scheduleId}`);
  lines.push(`  runId: ${item.runId}`);
  if (item.firedAt && Number.isFinite(item.firedAt)) {
    lines.push(`  firedAt: ${new Date(item.firedAt).toISOString()}`);
  }
  if (item.sessionId) {
    lines.push(
      `  session: ${buildSessionDeepLink(item.sessionId, item.deviceId ? { deviceId: item.deviceId } : undefined)}`,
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

/**
 * Build the structured initial prompt for the "Resolve with AI" flow.
 * Instructs the agent to investigate full causes & available alternatives first, then
 * ask the user for one-step confirmation before mutating schedules or billing routes.
 */
export function buildAutomationResolvePrompt(
  t: TFunction,
  failures: readonly AutomationFailureContext[],
  locale?: string,
): string {
  const details = failures.map((item) => formatFailureEntry(item, locale)).join('\n\n');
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
  const prompt = buildAutomationResolvePrompt(t, failures, locale);
  const normalizedPrompt = extractPlainTextFromDoc(plainTextToTiptapDoc(prompt)).trim();
  const existingText = extractPlainTextFromDoc(getDraft(NEW_MAKER_DRAFT_KEY)?.text);
  if (!normalizedPrompt || !existingText.includes(normalizedPrompt)) {
    prefillErrorDiagnosisDraft(prompt);
  }
  navigate('/cc-agent/new');
  return true;
}
