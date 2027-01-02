import { formatLocalizedDuration, formatLocalizedSeconds } from './sessionDurationFormat';
import type { MobileSlashCommand } from '@/device-link/mobileMakerTransport';
import type { InputProjection, MobileHandoffCoverage, RemoteSession } from '@/session/types';
import {
  DEFAULT_LOCAL_SYSTEM_COMMANDS,
  buildSystemCardData,
  formatSystemCard,
  mergeLocalSlashCommands,
  parseLocalSystemCommand,
  type SystemCardPresentation,
  type SystemCardType,
} from '@cindy/maker-shared/system-card';
import { i18n } from '@/i18n';
import {
  mobileAgentLabelFromUnknown,
  readAgentSwitchLocationTarget,
} from '@/session/sessionAgentSwitch';
import { formatCompactTokens } from '@cindy/maker-shared/usage-format';

export type MobileSystemCardType =
  | SystemCardType
  | 'goal-complete'
  | 'goal-resumed'
  | 'plugin-model-route'
  | 'context-rebuild'
  | 'auto-resume'
  | 'learn'
  | 'agent-switch'
  | 'input-handoff'
  | 'task-move'
  | 'mcp-app';
export type MobileSystemCardPresentation = SystemCardPresentation & { handoffNotice?: string };

const handoffCoverageKeys = {
  complete: 'message.renderer.handoffCoverageComplete',
  condensed: 'message.renderer.handoffCoverageCondensed',
} as const satisfies Record<MobileHandoffCoverage, string>;

export function handoffCoverageKey(data?: Record<string, unknown>) {
  const coverage = data?.handoffCoverage;
  if (data?.resumed === true && data.nativeHistory !== 'fallback') {
    if (coverage === 'complete') return 'message.renderer.resumedComplete';
    if (coverage === 'condensed') return 'message.renderer.resumedCondensed';
  }
  return coverage === 'complete' || coverage === 'condensed' ? handoffCoverageKeys[coverage] : undefined;
}

function formatGoalCompleteCard(data: Record<string, unknown> | undefined): SystemCardPresentation {
  const turns = typeof data?.turnsUsed === 'number' ? data.turnsUsed : 0;
  const elapsedMs = typeof data?.elapsedMs === 'number' ? data.elapsedMs : 0;
  const reason = typeof data?.reason === 'string' ? data.reason : '';
  return {
    title: i18n.t('message.systemCard.goalComplete', { turns, duration: formatGoalDuration(elapsedMs) }),
    ...(reason ? { body: reason } : {}),
    rows: [],
  };
}

function formatGoalDuration(ms: number): string {
  return formatLocalizedSeconds(Math.max(0, Math.round(ms / 1000)));
}

export const MOBILE_LOCAL_SYSTEM_COMMANDS = DEFAULT_LOCAL_SYSTEM_COMMANDS as MobileSlashCommand[];

export function parseMobileLocalSystemCommand(text: string): MobileSystemCardType | null {
  return parseLocalSystemCommand(text, MOBILE_LOCAL_SYSTEM_COMMANDS);
}

export const MOBILE_REMOTE_BACKED_LOCAL_COMMANDS: ReadonlySet<MobileSystemCardType> = new Set(['context']);

export function commandNeedsRemoteSession(
  localCommand: MobileSystemCardType | null,
  desktopCommand: { name: string } | null,
): boolean {
  if (desktopCommand) return true;
  return localCommand !== null && MOBILE_REMOTE_BACKED_LOCAL_COMMANDS.has(localCommand);
}

export function mergeMobileLocalSlashCommands(
  remoteCommands: readonly MobileSlashCommand[],
): MobileSlashCommand[] {
  return mergeLocalSlashCommands(remoteCommands, MOBILE_LOCAL_SYSTEM_COMMANDS) as MobileSlashCommand[];
}

export function buildMobileSystemCardData(
  type: MobileSystemCardType,
  options: {
    contextUsage?: unknown;
    contextError?: string;
    projection?: InputProjection;
    remoteCommands?: readonly MobileSlashCommand[];
    session: RemoteSession | null;
  },
): Record<string, unknown> {
  if (type === 'goal-complete' || type === 'goal-resumed' || type === 'plugin-model-route' || type === 'context-rebuild' || type === 'auto-resume' || type === 'learn' || type === 'agent-switch' || type === 'input-handoff' || type === 'task-move' || type === 'mcp-app') return {};
  return buildSystemCardData(type, {
    ...options,
    localCommands: MOBILE_LOCAL_SYSTEM_COMMANDS,
    remoteCommands: options.remoteCommands,
  });
}

export interface MobilePluginModelRouteView {
  kind: 'model-group' | 'plugin' | 'kept';
  summaryPrefix: string;
  summaryHighlight: string;
  fullTitle: string;
  reason?: string;
}

export function formatMobilePluginModelRouteCard(
  data: Record<string, unknown> | undefined,
): MobilePluginModelRouteView | null {
  const plugin = typeof data?.pluginName === 'string' ? data.pluginName.trim() : '';
  const modelName = typeof data?.modelName === 'string' ? data.modelName.trim() : '';
  if (!plugin || !modelName) return null;
  const effort = typeof data?.effort === 'string' && data.effort.trim() ? data.effort.trim() : '';
  const model = effort
    ? `${modelName} · ${i18n.t(`models.options.effortLevels.${effort}`, { defaultValue: effort })}`
    : modelName;
  const routed = data?.outcome === 'routed';
  const why = data?.why === 'failed' || data?.why === 'unavailable-route' ? data.why : 'no-opinion';
  const fullTitle = routed
    ? i18n.t('message.systemCard.pluginModelRoute.routed', { plugin, model })
    : i18n.t(`message.systemCard.pluginModelRoute.kept.${why}`, { plugin, model });
  const reason = routed && typeof data?.reason === 'string' && data.reason.trim()
    ? data.reason.trim()
    : undefined;
  const kind: MobilePluginModelRouteView['kind'] = !routed
    ? 'kept'
    : data?.source === 'model-group'
      ? 'model-group'
      : 'plugin';
  const segments = model.split(' · ').map((part) => part.trim().toLowerCase());
  const pluginRedundant = routed && segments.includes(plugin.toLowerCase());
  const summaryPrefix = !routed || pluginRedundant ? '' : `${plugin} · `;
  const summaryHighlight = routed ? model : fullTitle;
  return {
    kind,
    summaryPrefix,
    summaryHighlight,
    fullTitle,
    ...(reason ? { reason } : {}),
  };
}

export function formatMobileSystemCard(
  type: MobileSystemCardType,
  data: Record<string, unknown> | undefined,
): MobileSystemCardPresentation {
  if (type === 'compact') return formatCompactCard(data);
  if (type === 'context-rebuild') return formatContextRebuildCard(data);
  if (type === 'task-move') return formatTaskMoveCard(data);
  if (type === 'goal-complete') return formatGoalCompleteCard(data);
  if (type === 'plugin-model-route') {
    const view = formatMobilePluginModelRouteCard(data);
    if (!view) return { title: '', rows: [] };
    return {
      title: view.fullTitle,
      ...(view.reason ? { body: view.reason } : {}),
      rows: [],
    };
  }
  if (type === 'goal-resumed') {
    const key =
      data?.kind === 'capacity-resumed'
        ? 'message.systemCard.goalCapacityRetry'
        : data?.kind === 'network-resumed'
          ? 'message.systemCard.goalNetworkResumed'
          : 'message.systemCard.goalResumed';
    return {
      title: i18n.t(key),
      rows: [],
    };
  }
  if (type === 'auto-resume') return formatAutoResumeCard(data);
  if (type === 'agent-switch') return formatAgentSwitchCard(data);
  if (type === 'learn') return formatLearnCard(data);
  if (type === 'input-handoff' || type === 'mcp-app') return { title: '', rows: [] };
  return formatSystemCard(type, data);
}

function formatCompactCard(data: Record<string, unknown> | undefined): SystemCardPresentation {
  const nonNegativeNumber = (value: unknown) =>
    typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
  const preTokens = nonNegativeNumber(data?.preTokens);
  const postTokens = nonNegativeNumber(data?.postTokens);
  const durationMs = nonNegativeNumber(data?.durationMs);
  const parts = [i18n.t(data?.trigger === 'manual'
    ? 'message.systemCard.compact.manual'
    : 'message.systemCard.compact.auto')];
  if (preTokens !== undefined && postTokens !== undefined && postTokens > 0 && preTokens > postTokens) {
    parts.push(i18n.t('message.systemCard.compact.tokensBeforeAfter', {
      before: formatCompactTokens(preTokens),
      after: formatCompactTokens(postTokens),
    }));
  }
  if (durationMs) {
    parts.push(durationMs >= 3_600_000
      ? formatLocalizedDuration(durationMs)
      : `${(durationMs / 1000).toFixed(1)}s`);
  }
  return { title: parts.join(' · '), rows: [] };
}

function taskMoveLeftList(value: unknown): string {
  if (!value || typeof value !== 'object') return '';
  const left = value as Record<string, unknown>;
  const part = (key: string, count?: number) => i18n.t(`message.systemCard.taskMove.leftParts.${key}`, { count });
  const counted = (key: 'entries' | 'images' | 'queued') => {
    const count = left[key];
    return typeof count === 'number' && Number.isSafeInteger(count) && count > 0 ? part(key, count) : '';
  };
  return [
    left.files === 'all' ? part('files') : left.files === 'rebuildable' ? part('rebuildable') : '',
    left.history === true && left.files !== 'all' ? part('history') : '',
    counted('entries'),
    counted('images'),
    counted('queued'),
  ].filter(Boolean).join(part('separator'));
}

function formatTaskMoveCard(data: Record<string, unknown> | undefined): MobileSystemCardPresentation {
  const text = (value: unknown) => (typeof value === 'string' ? value.trim() : '');
  const other = i18n.t('message.systemCard.taskMove.anotherComputer');
  const model = data?.model && typeof data.model === 'object'
    ? data.model as { from?: unknown; to?: unknown }
    : null;
  const modelNote = model && text(model.from) && text(model.to)
    ? i18n.t('message.systemCard.taskMove.modelChanged', { from: text(model.from), to: text(model.to) })
    : typeof data?.modelHost === 'string'
      ? i18n.t('message.systemCard.taskMove.modelHost', { host: text(data.modelHost) || other })
      : data?.needsModel === true
        ? i18n.t('message.systemCard.taskMove.needsModel')
        : '';
  const left = taskMoveLeftList(data?.left);
  const handoffNotice = [
    modelNote,
    left ? i18n.t('message.systemCard.taskMove.left', { list: left }) : '',
  ].filter(Boolean).join('\n');
  return {
    title: i18n.t('message.systemCard.taskMove.moved', {
      from: text(data?.from) || other,
      to: text(data?.to) || other,
    }),
    rows: [],
    ...(handoffNotice ? { handoffNotice } : {}),
  };
}

function formatContextRebuildCard(data: Record<string, unknown> | undefined): MobileSystemCardPresentation {
  const handoff = typeof data?.handoff === 'string' ? data.handoff : '';
  const coverageKey = handoffCoverageKey(data);
  const titleKey = data?.reason === 'pi-prompt-timeout'
    ? 'labelTimeout'
    : data?.reason === 'codex-history-strip' ? 'labelStrip' : 'labelOverflow';
  const englishSource = handoff.trimEnd().endsWith("; the user's new message follows ==");
  return {
    title: i18n.t(`message.systemCard.contextRebuild.${titleKey}`),
    ...(coverageKey ? { handoffNotice: i18n.t(coverageKey) } : {}),
    ...(handoff.trim() ? {
      subtitle: i18n.t(coverageKey ? 'message.renderer.handoffContentTitle' : englishSource
        ? 'message.systemCard.contextRebuild.handoffTitleEnglishSource'
        : 'message.systemCard.contextRebuild.handoffTitle'),
      body: handoff,
    } : {}),
    rows: [],
  };
}

function formatAutoResumeCard(data: Record<string, unknown> | undefined): SystemCardPresentation {
  const number = (value: unknown) => typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : undefined;
  const error = typeof data?.error === 'string' && data.error.trim() ? data.error : undefined;
  const attempt = number(data?.attempt);
  const maxAttempts = number(data?.maxAttempts);
  const sessionTotal = number(data?.sessionTotal);
  const outcome = data?.outcome === 'succeeded' || data?.outcome === 'failed' ? data.outcome : undefined;
  const hasInterruptionContext = !!(data?.live === true || error || attempt || maxAttempts || sessionTotal || outcome);
  if (!hasInterruptionContext) return { title: i18n.t('message.systemCard.autoResume.separator'), rows: [] };
  const groupSwitchPending = data?.live === true && !!data.groupSwitchPending && typeof data.groupSwitchPending === 'object';
  const title = data?.live === true
    ? groupSwitchPending
      ? i18n.t('message.systemCard.autoResume.groupSwitchPending')
      : attempt && maxAttempts
      ? i18n.t('message.systemCard.autoResume.pendingWithProgress', { attempt, total: maxAttempts })
      : i18n.t('message.systemCard.autoResume.pending')
    : i18n.t(`message.systemCard.autoResume.${outcome ?? 'neutral'}`);
  const subtitle = attempt && maxAttempts && sessionTotal
    ? i18n.t('message.systemCard.autoResume.details', { attempt, total: maxAttempts, count: sessionTotal }) : undefined;
  return { title, ...(error && !groupSwitchPending ? { body: error } : {}), subtitle, rows: [] };
}

type AgentSwitchTranslate = (key: string, options?: Record<string, unknown>) => string;

export function formatAgentSwitchLocationLabel(
  data: Record<string, unknown> | undefined,
  translate: AgentSwitchTranslate,
): string | null {
  const location = readAgentSwitchLocationTarget(data);
  if (!location) return null;
  const place = location.kind === 'named'
    ? translate('message.systemCard.agentSwitchLocation', { device: location.name })
    : translate(location.kind === 'thisComputer'
      ? 'message.systemCard.agentSwitchLocationThisComputer'
      : 'message.systemCard.agentSwitchLocationOtherComputer');
  const fallback = translate('models.pluginEngines.genericName');
  const from = mobileAgentLabelFromUnknown(data?.fromAgentKind, data?.fromEngineName, fallback);
  const to = mobileAgentLabelFromUnknown(data?.toAgentKind, data?.toEngineName, fallback);
  const label = from === to ? place : `${place} · ${to}`;
  return data?.switchReason === 'quota-rebalance'
    ? `${label} · ${translate('message.systemCard.agentSwitchLocationQuotaRebalance')}`
    : label;
}

function formatAgentSwitchCard(data: Record<string, unknown> | undefined): SystemCardPresentation {
  const fallback = i18n.t('models.pluginEngines.genericName');
  const from = mobileAgentLabelFromUnknown(data?.fromAgentKind, data?.fromEngineName, fallback);
  const to = mobileAgentLabelFromUnknown(data?.toAgentKind, data?.toEngineName, fallback);
  const toModel = typeof data?.toModel === 'string' ? data.toModel : '';
  const rows = toModel ? [{ label: i18n.t('message.systemCard.modelLabel'), value: toModel }] : [];
  const coverageKey = handoffCoverageKey(data);
  if (coverageKey) rows.push({ label: i18n.t('message.systemCard.sessionLabel'), value: i18n.t(coverageKey) });
  else if (data?.nativeHistory === 'fallback') rows.push({ label: i18n.t('message.systemCard.sessionLabel'), value: i18n.t('message.renderer.sessionFallbackPill') });
  else if (data?.resumed === true) rows.push({ label: i18n.t('message.systemCard.sessionLabel'), value: i18n.t('message.systemCard.sessionResumed') });
  return {
    title: formatAgentSwitchLocationLabel(data, (key, options) => i18n.t(key, options))
      ?? i18n.t('message.systemCard.agentSwitch', { from, to }),
    rows,
  };
}

function formatLearnCard(data: Record<string, unknown> | undefined): SystemCardPresentation {
  const runId = typeof data?.runId === 'string' ? data.runId : '';
  if (runId) {
    return {
      title: i18n.t('message.systemCard.learnStarted'),
      rows: [{ label: 'run', value: runId.slice(0, 8) }],
      body: i18n.t('message.systemCard.learnStartedBody'),
    };
  }
  const error = typeof data?.error === 'string' ? data.error : 'learn-failed';
  return {
    title: i18n.t('message.systemCard.learnFailed'),
    rows: [],
    body: error === 'learn-busy'
      ? i18n.t('message.systemCard.learnBusyBody')
      : i18n.t('message.systemCard.learnFailedBody', { detail: typeof data?.detail === 'string' && data.detail ? data.detail : i18n.t('message.systemCard.unknownError') }),
  };
}
