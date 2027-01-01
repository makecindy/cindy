import type { TFunction } from 'i18next';
import type { JSONContent } from '@tiptap/core';
import { redactSensitiveText } from '@cindy/maker-shared/error-redaction';
import {
  formatSubscriptionResetTime,
  type PrCheckDiagnosis,
  type PrecheckContext,
  precheckDetails,
  type ScheduleFailureReasonCategory,
  type ScheduleMissingPlugin,
} from '@cindy/maker-shared/schedule-model';

import type { NewTaskNavigate } from '@/features/cc-agent/lib/newTaskEntry';
import { getDraft, plainTextToTiptapDoc } from '@/lib/composerDraftStore';
import { buildSessionDeepLink } from '@/lib/deepLink';
import {
  prefillErrorDiagnosisDraft,
  resolveErrorDiagnosisTarget,
  type ErrorDiagnosisTarget,
} from '@/lib/errorDiagnosisPrompt';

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
  precheckContext?: PrecheckContext;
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
  if (item.preRunBlocked) lines.push(...precheckDetails(item.precheckContext).map(line => '  ' + line));
  if (item.errorMsg?.trim()) {
    const cleanError = redactSensitiveText(item.errorMsg).trim();
    lines.push(`  error: ${cleanError}`);
  }
  return lines.join('\n');
}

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

function resolveAutomationFailuresTarget(
  failures: readonly AutomationFailureContext[],
): ErrorDiagnosisTarget | undefined {
  if (failures.length === 0) return undefined;
  let sharedDeviceId: string | null | undefined;
  let sharedDeviceName: string | null | undefined;
  for (const item of failures) {
    if (item.deviceId === undefined) return undefined;
    const normalizedId =
      typeof item.deviceId === 'string' && item.deviceId.trim().length > 0
        ? item.deviceId.trim()
        : null;
    if (sharedDeviceId === undefined) {
      sharedDeviceId = normalizedId;
      sharedDeviceName = normalizedId ? (item.deviceName ?? null) : null;
    } else if (sharedDeviceId !== normalizedId) {
      return undefined;
    } else if (normalizedId && !sharedDeviceName && item.deviceName) {
      sharedDeviceName = item.deviceName;
    }
  }
  if (sharedDeviceId === undefined) return undefined;
  return {
    deviceId: sharedDeviceId,
    ...(sharedDeviceId && sharedDeviceName ? { deviceName: sharedDeviceName } : {}),
  };
}

export function openAutomationAiResolve(params: {
  failures: readonly AutomationFailureContext[];
  t: TFunction;
  locale?: string;
  navigate: NewTaskNavigate;
}): boolean {
  const { failures, t, locale, navigate } = params;
  if (failures.length === 0) return false;
  const prompt = buildAutomationResolvePrompt(t, failures, locale);
  const target = resolveAutomationFailuresTarget(failures);
  const resolved = resolveErrorDiagnosisTarget(target);
  const normalizedPrompt = extractPlainTextFromDoc(plainTextToTiptapDoc(prompt)).trim();
  const existingText = extractPlainTextFromDoc(getDraft(resolved.draftKey)?.text);
  const state =
    !normalizedPrompt || !existingText.includes(normalizedPrompt)
      ? prefillErrorDiagnosisDraft(prompt, target)
      : resolved.routeState;
  navigate('/cc-agent/new', { state });
  return true;
}
