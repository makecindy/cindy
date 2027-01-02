import {
  activeScheduleFailures,
  readPrecheckContext,
  classifyScheduleFailureReason,
  formatSubscriptionResetTime,
  isScheduleFailureSupersededBySession,
  isScheduleModelOverloaded,
  type ScheduleFailureReasonCategory,
  type ScheduleSessionProgress,
} from '@cindy/maker-shared/schedule-model';
import type { AutomationFailureContext } from '@/features/scheduler/lib/automationAiResolve';
import type { ScheduleSidebarIndexRun } from '@/features/scheduler/lib/scheduleSidebarIndexRuns';
import {
  AUXILIARY_MODEL_SETTINGS_PATH,
  auxiliaryModelHealthFingerprint,
  type AuxiliaryModelHealth,
} from '../../../../shared/auxiliaryModelHealth';
import {
  isSubmoduleDiscardReason,
  isSubmoduleRecycleReason,
  type WorktreeRecycleAction,
  type WorktreeRecycleStatus,
} from '../../../../shared/worktreeRecycle';

export type EnvironmentHealthAlertKind =
  | 'provider-auth'
  | 'github-auth'
  | 'gitlab-auth'
  | 'auxiliary-model'
  | 'automation-stalled'
  | 'worktree-recycle';

export type EnvironmentHealthSeverity = 'error' | 'warning';

export type EnvironmentHealthAction =
  | { type: 'open-github-connect' }
  | { type: 'navigate'; path: string }
  | {
      type: 'control-worktree-recycle';
      control: WorktreeRecycleAction['action'];
      targets: readonly Pick<WorktreeRecycleStatus, 'id' | 'generation' | 'name'>[];
    }
  | { type: 'resolve-automations-with-ai'; failures: readonly AutomationFailureContext[] };

export interface EnvironmentHealthReasonSegment {
  labelKey: string;
  count: number;
}

export interface EnvironmentHealthAlert {
  id: string;
  kind: EnvironmentHealthAlertKind;
  severity: EnvironmentHealthSeverity;
  fingerprint: string;
  titleKey: string;
  titleParams?: Record<string, string | number>;
  descriptionKey: string;
  descriptionParams?: Record<string, string | number>;
  reasonSegments?: readonly EnvironmentHealthReasonSegment[];
  actionLabelKey: string;
  action: EnvironmentHealthAction;
  secondaryActionLabelKey?: string;
  secondaryAction?: EnvironmentHealthAction;
}

export interface PrAuthAlertSummary {
  github?: {
    reason: 'gh-missing' | 'gh-not-logged-in';
    affectedPrCount: number;
  };
  gitlab?: {
    reason: 'glab-not-logged-in';
    affectedPrCount: number;
    host?: string;
    hosts?: readonly string[];
  };
}

export interface ProviderAuthHealthInput {
  id: string;
  name: string;
  connected?: boolean;
  removed?: boolean;
  suspended?: boolean;
  openAiAccount?: { reconnectRequired?: boolean };
  subscriptionAccount?: { reconnectRequired?: boolean };
  modelDiscoveryFailure?: { kind: string };
}

export interface AuxiliaryHealthInput {
  status: string;
  switchedToBackup?: boolean;
  model: string;
  providerId?: string;
  auxiliaryRef?: string;
}

export interface EnvironmentHealthSessionInput extends ScheduleSessionProgress {
  id: string;
}

export interface EnvironmentHealthInputs {
  providers?: readonly ProviderAuthHealthInput[];
  prAuth?: PrAuthAlertSummary;
  auxiliaryHealth?: AuxiliaryModelHealth | null;
  auxiliaryRoutes?: readonly AuxiliaryHealthInput[];
  scheduleRuns?: readonly ScheduleSidebarIndexRun[];
  scheduleSessions?: readonly EnvironmentHealthSessionInput[];
  scheduleFocusPath?: (scheduleId: string) => string;
  worktreeRecycles?: readonly WorktreeRecycleStatus[];
  locale?: string;
  now?: number;
}

export const PROVIDERS_SETTINGS_PATH = '/settings?tab=providers';
export const GITHUB_PLUGIN_SETTINGS_PATH = '/plugins?ghost=cindy-github';
export const GITLAB_PLUGIN_SETTINGS_PATH = '/plugins?ghost=cindy-gitlab';
export const AUTOMATIONS_PAGE_PATH = '/cc-agent/scheduled';
export const STORAGE_SETTINGS_PATH = '/settings?tab=storage';

function worktreeRecycleControl(
  control: WorktreeRecycleAction['action'],
  rows: readonly WorktreeRecycleStatus[],
): EnvironmentHealthAction {
  return {
    type: 'control-worktree-recycle',
    control,
    targets: rows.map(({ id, generation, name }) => ({ id, generation, name })),
  };
}

function singleWorktreeRecycleActions(
  target: WorktreeRecycleStatus,
): Pick<EnvironmentHealthAlert, 'actionLabelKey' | 'action' | 'secondaryActionLabelKey' | 'secondaryAction'> {
  const keep = { labelKey: 'settings.worktreeRecycle.keep', action: worktreeRecycleControl('keep', [target]) };
  const retry = { labelKey: 'settings.worktreeRecycle.retry', action: worktreeRecycleControl('retry', [target]) };
  const discard = { labelKey: 'settings.worktreeRecycle.delete', action: worktreeRecycleControl('discard', [target]) };
  const [primary, secondary] = isSubmoduleDiscardReason(target.reason)
    ? [keep, discard]
    : target.reason === 'missing' ? [keep, retry] : [retry, keep];
  return {
    actionLabelKey: primary.labelKey,
    action: primary.action,
    secondaryActionLabelKey: secondary.labelKey,
    secondaryAction: secondary.action,
  };
}

function worktreeRecycleDescriptionKey(reason: WorktreeRecycleStatus['reason']): string {
  switch (reason) {
    case 'conflict':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleConflictDesc';
    case 'submodule':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleSubmoduleDesc';
    case 'submodule-dirty':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleSubmoduleDirtyDesc';
    case 'submodule-unpushed':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleSubmoduleUnpushedDesc';
    case 'missing':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleMissingDesc';
    case 'locked':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleLockedDesc';
    case 'identity':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleIdentityDesc';
    case 'storage':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleStorageDesc';
    case 'integrity':
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleIntegrityDesc';
    default:
      return 'ccAgent.sidebar.inbox.health.worktreeRecycleFailedDesc';
  }
}

const DEFAULT_SCHEDULE_FOCUS_PATH = (scheduleId: string) =>
  `/cc-agent/scheduled?focus=${encodeURIComponent(scheduleId)}`;

function formatNamePreview(names: readonly string[], maxVisible = 2): string {
  if (names.length <= maxVisible) return names.join('、');
  return `${names.slice(0, maxVisible).join('、')} +${names.length - maxVisible}`;
}

const MULTI_REASON_TITLE_KEY: Partial<Record<ScheduleFailureReasonCategory, string>> = {
  'subscription-limited': 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionLimitedTitle',
  'subscription-auth': 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionAuthTitle',
  'missing-plugin': 'ccAgent.sidebar.inbox.health.automationMultiMissingPluginTitle',
  'pr-check-auth': 'ccAgent.sidebar.inbox.health.automationMultiPrCheckAuthTitle',
  precheck: 'ccAgent.sidebar.inbox.health.automationMultiPrecheckTitle',
  'session-rebuild': 'ccAgent.sidebar.inbox.health.automationMultiSessionRebuildTitle',
  'plugin-engine': 'ccAgent.sidebar.inbox.health.automationMultiPluginEngineTitle',
  'model-access-denied': 'ccAgent.sidebar.inbox.health.automationMultiModelAccessDeniedTitle',
  'model-unavailable': 'ccAgent.sidebar.inbox.health.automationMultiModelUnavailableTitle',
  'auth-expired': 'ccAgent.sidebar.inbox.health.automationMultiAuthExpiredTitle',
};

type AutomationSummaryCategory = Exclude<ScheduleFailureReasonCategory, 'subscription-ambiguous'>;

const MIXED_REASON_SEGMENT_KEY: Record<AutomationSummaryCategory, string> = {
  'subscription-limited': 'ccAgent.sidebar.inbox.health.automationReasonSegment.subscriptionLimited',
  'subscription-auth': 'ccAgent.sidebar.inbox.health.automationReasonSegment.subscriptionAuth',
  'missing-plugin': 'ccAgent.sidebar.inbox.health.automationReasonSegment.missingPlugin',
  'pr-check-auth': 'ccAgent.sidebar.inbox.health.automationReasonSegment.prCheckAuth',
  precheck: 'ccAgent.sidebar.inbox.health.automationReasonSegment.precheck',
  'session-rebuild': 'ccAgent.sidebar.inbox.health.automationReasonSegment.sessionRebuild',
  'plugin-engine': 'ccAgent.sidebar.inbox.health.automationReasonSegment.pluginEngine',
  'model-access-denied': 'ccAgent.sidebar.inbox.health.automationReasonSegment.modelAccessDenied',
  'model-unavailable': 'ccAgent.sidebar.inbox.health.automationReasonSegment.modelUnavailable',
  'auth-expired': 'ccAgent.sidebar.inbox.health.automationReasonSegment.authExpired',
  execution: 'ccAgent.sidebar.inbox.health.automationReasonSegment.execution',
};

function singleAutomationDescription(
  target: ScheduleSidebarIndexRun,
  category: ScheduleFailureReasonCategory,
  resetAtMs: number | undefined,
  locale?: string,
): { descriptionKey: string; descriptionParams?: Record<string, string | number> } {
  switch (category) {
    case 'missing-plugin':
      return {
        descriptionKey: 'ccAgent.sidebar.inbox.health.automationMissingPluginDesc',
        descriptionParams: {
          plugin: target.missingPlugin?.name ?? target.missingPlugin?.ghostId ?? '',
        },
      };
    case 'subscription-limited':
      if (resetAtMs !== undefined) {
        return {
          descriptionKey: 'ccAgent.sidebar.inbox.health.automationSubscriptionLimitedUntilDesc',
          descriptionParams: { resetAt: formatSubscriptionResetTime(resetAtMs, locale) },
        };
      }
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationSubscriptionLimitedDesc' };
    case 'subscription-auth':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationSubscriptionAuthDesc' };
    case 'subscription-ambiguous':
      return { descriptionKey: 'chat.subscriptionAccountError.legacy' };
    case 'pr-check-auth':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationPrCheckAuthDesc' };
    case 'precheck':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationPrecheckDesc' };
    case 'session-rebuild':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationSessionRebuildDesc' };
    case 'plugin-engine':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationPluginEngineDesc' };
    case 'model-access-denied':
      return { descriptionKey: 'chat.errorBanner.modelAccessDenied' };
    case 'model-unavailable':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationModelUnavailableDesc' };
    case 'auth-expired':
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationAuthExpiredDesc' };
    default:
      return { descriptionKey: 'ccAgent.sidebar.inbox.health.automationFailedDesc' };
  }
}

export function buildEnvironmentHealthAlerts(
  inputs: EnvironmentHealthInputs,
): EnvironmentHealthAlert[] {
  const alerts: EnvironmentHealthAlert[] = [];

  const authBrokenProviders = (inputs.providers ?? [])
    .filter(
      (provider) =>
        !provider.removed &&
        !provider.suspended &&
        (provider.openAiAccount?.reconnectRequired === true ||
          provider.subscriptionAccount?.reconnectRequired === true ||
          (provider.connected === true && provider.modelDiscoveryFailure?.kind === 'unauthorized')),
    )
    .sort((a, b) => a.id.localeCompare(b.id));

  if (authBrokenProviders.length === 1) {
    const provider = authBrokenProviders[0];
    alerts.push({
      id: 'provider-auth',
      kind: 'provider-auth',
      severity: 'error',
      fingerprint: `provider-auth:${provider.id}`,
      titleKey: 'ccAgent.sidebar.inbox.health.providerAuthSingleTitle',
      titleParams: { name: provider.name },
      descriptionKey: 'ccAgent.sidebar.inbox.health.providerAuthSingleDesc',
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.reconnect',
      action: {
        type: 'navigate',
        path: `${PROVIDERS_SETTINGS_PATH}&connect=${encodeURIComponent(provider.id)}`,
      },
    });
  } else if (authBrokenProviders.length > 1) {
    alerts.push({
      id: 'provider-auth',
      kind: 'provider-auth',
      severity: 'error',
      fingerprint: `provider-auth:${authBrokenProviders.map((p) => p.id).join(',')}`,
      titleKey: 'ccAgent.sidebar.inbox.health.providerAuthMultiTitle',
      titleParams: { count: authBrokenProviders.length },
      descriptionKey: 'ccAgent.sidebar.inbox.health.providerAuthMultiDesc',
      descriptionParams: { names: formatNamePreview(authBrokenProviders.map((p) => p.name)) },
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.openProviders',
      action: { type: 'navigate', path: PROVIDERS_SETTINGS_PATH },
    });
  }

  const ghAuth = inputs.prAuth?.github;
  if (ghAuth && ghAuth.affectedPrCount > 0) {
    const isMissing = ghAuth.reason === 'gh-missing';
    alerts.push({
      id: 'github-auth',
      kind: 'github-auth',
      severity: 'warning',
      fingerprint: `github-auth:${ghAuth.reason}:${ghAuth.affectedPrCount}`,
      titleKey: isMissing
        ? 'ccAgent.sidebar.inbox.health.githubMissingTitle'
        : 'ccAgent.sidebar.inbox.health.githubNotLoggedInTitle',
      descriptionKey: 'ccAgent.sidebar.inbox.health.prAffectedDesc',
      descriptionParams: { count: ghAuth.affectedPrCount },
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.connectGithub',
      action: { type: 'open-github-connect' },
    });
  }

  const glAuth = inputs.prAuth?.gitlab;
  if (glAuth && glAuth.affectedPrCount > 0) {
    const rawHosts = glAuth.hosts?.length ? glAuth.hosts : glAuth.host ? [glAuth.host] : [];
    const expiredHosts = [
      ...new Set(rawHosts.map((host) => host.trim().toLowerCase()).filter(Boolean)),
    ].sort();
    alerts.push({
      id: 'gitlab-auth',
      kind: 'gitlab-auth',
      severity: 'warning',
      fingerprint: `gitlab-auth:${glAuth.reason}:${expiredHosts.join(',')}`,
      titleKey: 'ccAgent.sidebar.inbox.health.gitlabNotLoggedInTitle',
      descriptionKey: 'ccAgent.sidebar.inbox.health.prAffectedDesc',
      descriptionParams: { count: glAuth.affectedPrCount },
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.configureGitlab',
      action: { type: 'navigate', path: GITLAB_PLUGIN_SETTINGS_PATH },
    });
  }

  const degradedAuxMap = new Map<string, AuxiliaryHealthInput>();
  for (const route of inputs.auxiliaryRoutes ?? []) {
    if (route.switchedToBackup) continue;
    if (route.status !== 'isolated' && route.status !== 'warning') continue;
    const key = route.auxiliaryRef ?? `${route.providerId ?? ''}:${route.model}`;
    if (!degradedAuxMap.has(key)) degradedAuxMap.set(key, route);
  }
  const degradedAux = [...degradedAuxMap.values()];
  const auxHealthUnavailable = inputs.auxiliaryHealth?.status === 'unavailable' ? inputs.auxiliaryHealth : null;
  if (degradedAux.length > 0 || auxHealthUnavailable) {
    const routeKeys = [...degradedAuxMap.keys()].sort().join(',');
    const chainFp = auxHealthUnavailable
      ? auxiliaryModelHealthFingerprint(auxHealthUnavailable) ?? auxHealthUnavailable.kind
      : '';
    alerts.push({
      id: 'auxiliary-model',
      kind: 'auxiliary-model',
      severity: 'warning',
      fingerprint: `auxiliary-model:${chainFp}|${routeKeys}`,
      titleKey: 'ccAgent.sidebar.inbox.health.auxiliaryTitle',
      descriptionKey:
        degradedAux.length === 1
          ? 'ccAgent.sidebar.inbox.health.auxiliarySingleDesc'
          : degradedAux.length > 1
            ? 'ccAgent.sidebar.inbox.health.auxiliaryMultiDesc'
            : 'ccAgent.sidebar.inbox.health.auxiliaryUnavailableDesc',
      descriptionParams:
        degradedAux.length > 0
          ? {
              count: degradedAux.length,
              model: degradedAux[0].model,
            }
          : undefined,
      actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.openSettings',
      action: { type: 'navigate', path: AUXILIARY_MODEL_SETTINGS_PATH },
    });
  }

  const scheduleRuns = inputs.scheduleRuns ?? [];
  if (scheduleRuns.length > 0) {
    const activeFailureIds = activeScheduleFailures(
      scheduleRuns.map((run) => ({ ...run, id: run.runId })),
    );
    const scheduleSessionById =
      inputs.scheduleSessions && inputs.scheduleSessions.length > 0
        ? new Map(inputs.scheduleSessions.map((session) => [session.id, session]))
        : null;
    const brokenBySchedule = new Map<string, ScheduleSidebarIndexRun>();
    for (const run of scheduleRuns) {
      if (run.scheduleStatus !== 'active') continue;
      if (run.failureRecovered) continue;
      if (!activeFailureIds.has(run.runId)) continue;
      if (run.status === 'interrupted') continue;
      if (run.failureKind === 'rate-limit') continue;
      if (run.preRunTransientQuiet === true) continue;
      if (
        (!run.failureKind || run.failureKind === 'execution') &&
        !run.preRunBlocked &&
        isScheduleModelOverloaded(run.errorMsg)
      ) {
        continue;
      }
      if (
        run.sessionId &&
        scheduleSessionById &&
        isScheduleFailureSupersededBySession(run, scheduleSessionById.get(run.sessionId))
      ) {
        continue;
      }
      const existing = brokenBySchedule.get(run.scheduleId);
      const firedAt = run.firedAt ?? 0;
      const existingFiredAt = existing?.firedAt ?? -1;
      if (!existing || firedAt > existingFiredAt) {
        brokenBySchedule.set(run.scheduleId, run);
      }
    }
    const brokenSchedules = [...brokenBySchedule.values()]
      .filter((run) => run.readAt == null)
      .sort((a, b) => a.scheduleId.localeCompare(b.scheduleId));
    const now = inputs.now ?? Date.now();
    const classifiedFailures: AutomationFailureContext[] = brokenSchedules.map((run) => {
      const reason = classifyScheduleFailureReason(
        {
          failureKind: run.failureKind,
          preRunBlocked: run.preRunBlocked,
          errorMsg: run.errorMsg,
          missingPlugin: run.missingPlugin,
          prCheckDiagnosis: run.prCheckDiagnosis,
        },
        now,
      );
      return {
        scheduleId: run.scheduleId,
        scheduleName: run.scheduleName,
        runId: run.runId,
        firedAt: run.firedAt,
        finishedAt: run.finishedAt,
        sessionId: run.sessionId,
        failureKind: run.failureKind,
        preRunBlocked: run.preRunBlocked,
        errorMsg: run.errorMsg,
        missingPlugin: run.missingPlugin,
        prCheckDiagnosis: run.prCheckDiagnosis,
        precheckContext: readPrecheckContext(run.precheckContext),
        reasonCategory: reason.category,
        ...(reason.resetAtMs !== undefined ? { resetAtMs: reason.resetAtMs } : {}),
      };
    });

    if (brokenSchedules.length === 1) {
      const target = brokenSchedules[0];
      const failure = classifiedFailures[0];
      const focusPath = (inputs.scheduleFocusPath ?? DEFAULT_SCHEDULE_FOCUS_PATH)(
        target.scheduleId,
      );
      const { descriptionKey, descriptionParams } = singleAutomationDescription(
        target,
        failure.reasonCategory,
        failure.resetAtMs,
        inputs.locale,
      );
      alerts.push({
        id: 'automation-stalled',
        kind: 'automation-stalled',
        severity: 'warning',
        fingerprint: `automation-stalled:${target.scheduleId}:${target.runId}`,
        titleKey: 'ccAgent.sidebar.inbox.health.automationSingleTitle',
        titleParams: { name: target.scheduleName },
        descriptionKey,
        ...(descriptionParams ? { descriptionParams } : {}),
        actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi',
        action: { type: 'resolve-automations-with-ai', failures: classifiedFailures },
        secondaryActionLabelKey: 'ccAgent.sidebar.inbox.health.actions.inspectAutomation',
        secondaryAction: { type: 'navigate', path: focusPath },
      });
    } else if (brokenSchedules.length > 1) {
      const names = formatNamePreview(brokenSchedules.map((s) => s.scheduleName));
      const counts = new Map<AutomationSummaryCategory, number>();
      let earliestResetAtMs: number | undefined;
      for (const failure of classifiedFailures) {
        const category = failure.reasonCategory === 'subscription-ambiguous'
          ? 'execution'
          : failure.reasonCategory;
        counts.set(category, (counts.get(category) ?? 0) + 1);
        if (
          failure.reasonCategory === 'subscription-limited' &&
          failure.resetAtMs !== undefined &&
          (earliestResetAtMs === undefined || failure.resetAtMs < earliestResetAtMs)
        ) {
          earliestResetAtMs = failure.resetAtMs;
        }
      }

      const uniqueCategories = [...counts.keys()];
      const uniformCategory = uniqueCategories.length === 1 ? uniqueCategories[0] : null;
      const uniformTitleKey = uniformCategory ? MULTI_REASON_TITLE_KEY[uniformCategory] : undefined;

      let titleKey = 'ccAgent.sidebar.inbox.health.automationMultiTitle';
      let descriptionKey = 'ccAgent.sidebar.inbox.health.automationMultiDesc';
      let descriptionParams: Record<string, string | number> = { names };
      let reasonSegments: EnvironmentHealthReasonSegment[] | undefined;

      if (uniformTitleKey) {
        titleKey = uniformTitleKey;
        if (uniformCategory === 'subscription-limited' && earliestResetAtMs !== undefined) {
          descriptionKey = 'ccAgent.sidebar.inbox.health.automationMultiSubscriptionLimitedUntilDesc';
          descriptionParams = {
            names,
            resetAt: formatSubscriptionResetTime(earliestResetAtMs, inputs.locale),
          };
        }
      } else if (uniqueCategories.some((cat) => cat !== 'execution')) {
        reasonSegments = [...counts.entries()]
          .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
          .map(([category, count]) => ({
            labelKey: MIXED_REASON_SEGMENT_KEY[category],
            count,
          }));
        descriptionKey = 'ccAgent.sidebar.inbox.health.automationMultiMixedDesc';
      }

      alerts.push({
        id: 'automation-stalled',
        kind: 'automation-stalled',
        severity: 'warning',
        fingerprint: `automation-stalled:${brokenSchedules.map((s) => `${s.scheduleId}:${s.runId}`).join(',')}`,
        titleKey,
        titleParams: { count: brokenSchedules.length },
        descriptionKey,
        descriptionParams,
        ...(reasonSegments ? { reasonSegments } : {}),
        actionLabelKey: 'ccAgent.sidebar.inbox.health.actions.resolveWithAi',
        action: { type: 'resolve-automations-with-ai', failures: classifiedFailures },
        secondaryActionLabelKey: 'ccAgent.sidebar.inbox.health.actions.viewAutomations',
        secondaryAction: { type: 'navigate', path: AUTOMATIONS_PAGE_PATH },
      });
    }
  }

  const pausedRecycles = (inputs.worktreeRecycles ?? [])
    .filter((item) => item.state === 'paused')
    .sort((a, b) => a.id.localeCompare(b.id));
  if (pausedRecycles.length === 1) {
    const target = pausedRecycles[0];
    alerts.push({
      id: 'worktree-recycle',
      kind: 'worktree-recycle',
      severity: 'warning',
      fingerprint: `worktree-recycle:${target.id}:${target.generation}:${target.reason}`,
      titleKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleSingleTitle',
      titleParams: { name: target.name },
      descriptionKey: worktreeRecycleDescriptionKey(target.reason),
      ...singleWorktreeRecycleActions(target),
    });
  } else if (pausedRecycles.length > 1) {
    const needsDecision = pausedRecycles.some((item) => isSubmoduleRecycleReason(item.reason));
    const reasonCounts = new Map<WorktreeRecycleStatus['reason'], number>();
    for (const item of pausedRecycles) reasonCounts.set(item.reason, (reasonCounts.get(item.reason) ?? 0) + 1);
    alerts.push({
      id: 'worktree-recycle',
      kind: 'worktree-recycle',
      severity: 'warning',
      fingerprint: `worktree-recycle:${pausedRecycles.map((item) => `${item.id}:${item.generation}:${item.reason}`).join(',')}`,
      titleKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleMultiTitle',
      titleParams: { count: pausedRecycles.length },
      descriptionKey: 'ccAgent.sidebar.inbox.health.worktreeRecycleMultiDesc',
      descriptionParams: { names: formatNamePreview(pausedRecycles.map((item) => item.name)) },
      reasonSegments: [...reasonCounts].map(([reason, count]) => ({
        labelKey: `settings.worktreeRecycle.reason.${reason}`,
        count,
      })),
      actionLabelKey: needsDecision
        ? 'ccAgent.sidebar.inbox.health.actions.keepAllWorktrees'
        : 'settings.worktreeRecycle.retryAll',
      action: worktreeRecycleControl(needsDecision ? 'keep' : 'retry', pausedRecycles),
      secondaryActionLabelKey: 'ccAgent.sidebar.inbox.health.actions.openWorktreeCleanup',
      secondaryAction: { type: 'navigate', path: STORAGE_SETTINGS_PATH },
    });
  }

  return alerts.sort((a, b) => {
    if (a.severity !== b.severity) return a.severity === 'error' ? -1 : 1;
    return 0;
  });
}

export function filterDismissedEnvironmentHealthAlerts(
  alerts: readonly EnvironmentHealthAlert[],
  dismissedFingerprints: ReadonlySet<string>,
): EnvironmentHealthAlert[] {
  if (dismissedFingerprints.size === 0) return [...alerts];
  return alerts.filter((alert) => !dismissedFingerprints.has(alert.fingerprint));
}

export function shouldDismissEnvironmentHealthAlertOnAction(
  alert: Pick<EnvironmentHealthAlert, 'kind'>,
): boolean {
  return alert.kind === 'automation-stalled';
}
