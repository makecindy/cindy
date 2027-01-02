import { PI_SUBAGENT_THINKING_LEVELS } from '@cindy/maker-shared/agent-task';
import { formatSessionDuration } from '@/lib/sessionDurationFormat';

import {
  AlertCircle,
  CheckCircle2,
  CircleStop,
  LoaderCircle,
  type LucideIcon,
} from 'lucide-react';
import type { TFunction } from 'i18next';
import type {
  SubagentChildRun,
  SubagentProvider,
  SubagentRun,
  SubagentRunDetail,
  SubagentRunUsage,
} from '@cindy/maker-shared/subagent-workspace';

import { formatCompactTokens } from '@/lib/usageFormat';
import { CODEX_SUBAGENT_EFFORTS } from '../../../../../shared/subagentModelSettings';

const EFFORT_BADGE_LEVELS = new Set<string>(['minimal', ...CODEX_SUBAGENT_EFFORTS]);

export type SubagentDisplayStatus = SubagentChildRun['status'];

export function statusIcon(status: SubagentDisplayStatus): LucideIcon {
  if (status === 'completed') return CheckCircle2;
  if (status === 'failed') return AlertCircle;
  if (status === 'stopped') return CircleStop;
  return LoaderCircle;
}

export function formatDuration(ms: number | undefined, t?: TFunction): string | undefined {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return undefined;
  return formatSessionDuration(ms, t);
}

export function reportedActivityLabel(activity: SubagentRun['capabilities']['reportedActivity'], t: TFunction): string | undefined {
  if (activity === 'unknown') return t('issueTracker.mine.statusUnknown');
  if (activity === 'idle') return t('chat.systemCard.status.idle');
  if (activity === 'requires_action') return t('rightSidebar.subagents.awaitingApproval');
}

export function providerLabel(provider: SubagentProvider): string {
  if (provider === 'acp') return 'ACP';
  if (provider === 'claude-code') return 'Claude Code';
  if (provider === 'codex') return 'Codex';
  return 'Pi';
}

export function runTitle(run: SubagentRun, fallback: string): string {
  return run.title?.trim() || run.description?.trim() || fallback;
}

export function runMatchesSelection(
  run: SubagentRunDetail,
  provider: SubagentProvider | null,
  alias: string | null,
): boolean {
  if (!provider || !alias || run.provider !== provider) return false;
  return run.id === alias
    || run.logicalAgentId === alias
    || run.parentToolUseId === alias
    || run.identityAliases.includes(alias)
    || run.providerRunIds.includes(alias);
}

export function usageMetadata(
  usage: SubagentRunUsage | undefined,
  t: TFunction,
  options: { includeCost?: boolean } = {},
): string[] {
  const parts: string[] = [];
  const duration = formatDuration(usage?.durationMs, t);
  if (duration) parts.push(duration);
  if (typeof usage?.totalTokens === 'number' && usage.totalTokens > 0) {
    parts.push(
      t('rightSidebar.subagents.tokens', {
        value: formatCompactTokens(usage.totalTokens),
      }),
    );
  }
  if (typeof usage?.toolUses === 'number' && usage.toolUses > 0) {
    parts.push(t('rightSidebar.subagents.toolUses', { count: usage.toolUses }));
  }
  if (options.includeCost && typeof usage?.costUsd === 'number' && usage.costUsd > 0) {
    parts.push(usage.costUsd < 0.01 ? '<$0.01' : `$${usage.costUsd.toFixed(2)}`);
  }
  return parts;
}

export function piThinkingLabel(value: string | null | undefined, t: TFunction): string {
  const level = PI_SUBAGENT_THINKING_LEVELS.find(candidate => candidate === value);
  return t(`effortLevels.${level ?? 'unknown'}`);
}

export function subagentEffortLabel(value: string | undefined, t: TFunction): string | undefined {
  return value && EFFORT_BADGE_LEVELS.has(value) ? t(`effortLevels.${value}`) : undefined;
}

export function metadata(run: SubagentRun, t: TFunction, includeThinking = false): string[] {
  const acpEffort = includeThinking && run.provider === 'acp'
    ? subagentEffortLabel(run.reasoningEffort, t)
    : undefined;
  return [
    providerLabel(run.provider),
    ...(run.model ? [run.model] : []),
    ...(includeThinking && run.provider === 'pi' ? [piThinkingLabel(run.observedThinking, t)] : []),
    ...(acpEffort ? [acpEffort] : []),
    ...usageMetadata(run.usage, t, { includeCost: run.provider === 'pi' }),
  ];
}

export function childMetadata(child: SubagentChildRun, provider: SubagentProvider, t: TFunction): string[] {
  return [
    child.role,
    ...(child.model ? [child.model] : []),
    ...(provider === 'pi' ? [piThinkingLabel(child.observedThinking, t)]
      : child.reasoningEffort ? [child.reasoningEffort] : []),
    ...usageMetadata(child.usage, t, { includeCost: true }),
  ];
}

export function childStatusLabel(child: SubagentChildRun, t: TFunction): string {
  if (child.awaitingApproval) return t('rightSidebar.subagents.awaitingApproval');
  if (child.status === 'unknown') return t('issueTracker.mine.statusUnknown');
  if (child.status === 'queued') return t('rightSidebar.subagents.queued');
  return t(`chat.agentTask.status.${child.status}`);
}

export type SubagentErrorKind =
  | 'providerNotConnected'
  | 'credentialInvalid'
  | 'modelInvalid'
  | 'rateLimited'
  | 'serviceUnavailable'
  | 'requestInvalid'
  | 'unknown';

export function classifySubagentError(rawError: string): SubagentErrorKind {
  const value = rawError.toLowerCase();
  if (
    /invalid model|model[^\n]{0,80}(?:not found|unknown|unsupported|unavailable)|unknown[^\n]{0,40}model/.test(value)
  ) return 'modelInvalid';
  if (
    /(?:status(?:code)?\s*[:=]?\s*)?401\b|unauthori[sz]ed|invalid api[- ]?key|invalid[^\n]{0,40}token|token[^\n]{0,40}(?:expired|revoked)|credential[^\n]{0,40}(?:expired|invalid|revoked)/.test(value)
  ) return 'credentialInvalid';
  if (
    /provider[^\n]{0,60}(?:not connected|not configured|unavailable)|(?:missing|no)[^\n]{0,40}(?:credential|api[- ]?key|token)|authentication required|sign[- ]?in required|please[^\n]{0,40}(?:connect|sign in)/.test(value)
  ) return 'providerNotConnected';
  if (/(?:status(?:code)?\s*[:=]?\s*)?429\b|rate[- ]?limit|too many requests/.test(value)) {
    return 'rateLimited';
  }
  if (
    /(?:status(?:code)?\s*[:=]?\s*)?(?:500|502|503|504)\b|service unavailable|bad gateway|gateway timeout|temporarily unavailable/.test(value)
  ) return 'serviceUnavailable';
  if (/(?:status(?:code)?\s*[:=]?\s*)?400\b|bad request|invalid request/.test(value)) {
    return 'requestInvalid';
  }
  return 'unknown';
}

export function formatClockTime(occurredAt: number): string | undefined {
  if (!Number.isFinite(occurredAt) || occurredAt <= 0) return undefined;
  return new Date(occurredAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
}

const RELATIVE_UNITS: Array<{ limitMs: number; divisorMs: number; unit: Intl.RelativeTimeFormatUnit }> = [
  { limitMs: 60_000, divisorMs: 1_000, unit: 'second' },
  { limitMs: 3_600_000, divisorMs: 60_000, unit: 'minute' },
  { limitMs: 86_400_000, divisorMs: 3_600_000, unit: 'hour' },
  { limitMs: 604_800_000, divisorMs: 86_400_000, unit: 'day' },
];

export function formatRelativeTimestamp(
  occurredAt: number,
  language: string | undefined,
  now = Date.now(),
): string | undefined {
  if (!Number.isFinite(occurredAt) || occurredAt <= 0) return undefined;
  const elapsed = now - occurredAt;
  try {
    const formatter = new Intl.RelativeTimeFormat(language || undefined, { numeric: 'auto' });
    for (const { limitMs, divisorMs, unit } of RELATIVE_UNITS) {
      if (Math.abs(elapsed) < limitMs) {
        return formatter.format(-Math.round(elapsed / divisorMs), unit);
      }
    }
    return formatter.format(-Math.round(elapsed / 604_800_000), 'week');
  } catch {
    return formatClockTime(occurredAt);
  }
}
