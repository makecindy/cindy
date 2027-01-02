import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import {
  expandMergedSources, findModelGroupRoute, modelGroupCandidateAccountId, modelGroupCandidateKey, modelGroupCandidateRowKey,
  modelGroupSourceKey, modelGroupUsesAlignment, modelGroupWeight, promptCacheTtlMsForProvider,
  type ModelGroupAlignmentActivityWindow, type ModelGroupAlignmentDetails, type ModelGroupAlignmentStayReason, type ModelGroupAlignmentTaskView,
  type ModelGroupCandidate, type ModelGroupRoute, type ModelGroupsConfig,
} from '../../shared/modelGroups.js';
import { modelGroupAlignmentRevision } from '../../shared/modelGroupAlignmentRevision.js';
import { isNoopScheduledModelBaseline, parseScheduledModelBaseline } from '../../shared/scheduledModelBaseline.js';
import { dbToMakerEngineKind, normalizeDbEngineKind } from '../../shared/agentKindConversion.js';
import { modelGroupRouteFor } from '../../shared/modelGroupRouteFor.js';
import { disabledModelGroupNextTurn, modelGroupAlignmentTarget, modelGroupSourceMatches } from '../../shared/modelGroupNextTurn.js';
import { getDbClient } from '../localDb/client/current.js';
import { sessions } from '../localDb/schema.js';
import { parseSessionModelChoice } from '../localDb/sessionModelChoice.js';
import { isOwnerBoundaryPending } from '../ownerContext.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isRetiringAlignmentTask, modelGroupAlignmentExpired, modelGroupAlignmentFitsContext, MODEL_GROUP_ALIGNMENT_WINDOW_MS, MODEL_GROUP_RETIRING_ALIGNMENT_EXPIRY, planModelGroupAlignment, type AlignmentTask } from './alignmentCore.js';
import { modelGroupCandidateHasQuota, type ModelGroupCandidateFacts, type ModelGroupCandidateFactsOptions } from './pick.js';
import {
  clearModelGroupAlignments, expireModelGroupAlignments, readModelGroupAlignmentBindings, setModelGroupAlignment, targetMatchesPickedKey,
  type PendingModelGroupTarget,
} from './sessionBindings.js';
import { placeModelGroupRoute, runningSourceRow, type ModelGroupPlacementDeps } from './providerUseRoute.js';
import { isModelGroupRecoverySource } from './recoveryPick.js';
import { readModelGroupsConfigForSelected } from './store.js';

interface AlignmentRuntimePorts {
  scope(): string;
  profileHeld(): boolean;
  now(): number;
  refresh(): Promise<void>;
  candidateFacts(route: ModelGroupRoute, options: ModelGroupCandidateFactsOptions): Promise<ModelGroupCandidateFacts[]>;
  providerUseFor?: ModelGroupPlacementDeps['providerUseFor'];
  running(): ReadonlySet<string>;
  taskAccount?(sessionId: string, providerId: string): string | undefined;
  pendingTarget?(sessionId: string): PendingModelGroupTarget | null;
}

function routeScope(config: ModelGroupsConfig, routeId: string) {
  const parent = config.sourceRoutes?.find(route => route.id === routeId);
  const direct = config.routes.find(route => route.id === routeId);
  const strategy = parent?.strategy ?? direct?.strategy;
  if (!strategy) return null;
  const sourceKey = parent ? modelGroupSourceKey : modelGroupCandidateRowKey;
  const supportsAlignment = modelGroupUsesAlignment(strategy);
  const rawSources = parent
    ? parent.sources.filter(source => !source.off || supportsAlignment).map(source => ({
        key: modelGroupSourceKey(source), weight: modelGroupWeight(source.weight), ...(source.off ? { retiring: true as const } : {}),
      }))
    : expandMergedSources(direct!, config).candidates.filter(source => !source.off || supportsAlignment).map(source => ({
        key: modelGroupCandidateRowKey(source), weight: modelGroupWeight(source.via?.weight ?? source.weight),
        ...(source.off ? { retiring: true as const } : {}),
      }));
  const sources = new Map<string, typeof rawSources[number]>();
  for (const source of rawSources) {
    if (!sources.has(source.key) || !source.retiring) sources.set(source.key, source);
  }
  return { strategy, sourceKey, sources: [...sources.values()] };
}

async function readRows(ids: string[]) {
  return getDbClient().drizzle.select({
    id: sessions.id, title: sessions.title, source: sessions.source, providerId: sessions.providerId,
    model: sessions.model, agentKind: sessions.agentKind, agentDeviceId: sessions.agentDeviceId, remoteHostId: sessions.remoteHostId,
    lastTurnEndedAt: sessions.lastTurnEndedAt, lastActivityAt: sessions.lastActivityAt,
    activeTurnStartedAt: sessions.activeTurnStartedAt, contextTokens: sessions.contextTokens, contextWindow: sessions.contextWindow,
    effort: sessions.effort, fastMode: sessions.fastMode, permissionMode: sessions.permissionMode,
    pendingChoice: sessions.pendingModelChoice, scheduledBaseline: sessions.scheduledModelBaseline,
  }).from(sessions).where(and(
    or(inArray(sessions.id, ids), isNotNull(sessions.pendingModelChoice)),
    eq(sessions.status, 'active'), isNull(sessions.archivedAt),
  ));
}

function lastUsedAt(row: { lastTurnEndedAt: number | null; lastActivityAt: number | null }) {
  return Math.max(row.lastTurnEndedAt ?? 0, row.lastActivityAt ?? 0);
}

function canMoveBetween(current: { agentKind: string; providerId: string | null }, next: ModelGroupCandidate) {
  return next.agentKind === normalizeDbEngineKind(current.agentKind)
    && (next.agentKind !== 'acp' || current.providerId === next.providerId);
}

function roundedRatio(values: number[]) {
  const gcd = (a: number, b: number): number => b ? gcd(b, a % b) : a;
  const divisor = values.reduce(gcd, 0) || 1;
  return values.map(value => value / divisor);
}

function alignmentDetails(
  rows: Awaited<ReturnType<typeof readRows>>, tasks: readonly AlignmentTask[],
  plan: ReturnType<typeof planModelGroupAlignment>, selected: Awaited<ReturnType<typeof readModelGroupAlignmentBindings>>,
  config: ModelGroupsConfig, route: NonNullable<ReturnType<typeof routeScope>>, since: number, now: number, otherComputers: number,
): ModelGroupAlignmentDetails {
  const taskById = new Map(tasks.map(task => [task.id, task]));
  const rowById = new Map(rows.map(row => [row.id, row]));
  const proposedIds = new Set(plan.moves.map(move => move.sessionId));
  const countBySource = new Map(plan.sources.map(source => [source.key, source]));
  const before = new Map(plan.sources.map(source => [source.key, source.actual]));
  const openKeys = new Set(route.sources.filter(source => !source.retiring && source.weight > 0).map(source => source.key));
  const retiringKeys = new Set(route.sources.filter(source => source.retiring).map(source => source.key));
  const pending: ModelGroupAlignmentDetails['pending'] = [];
  const unchanged: ModelGroupAlignmentTaskView[] = [];
  const unchangedCounts = new Map<ModelGroupAlignmentStayReason, number>();
  const view = (row: typeof rows[number], task?: AlignmentTask, fallbackSource?: string): ModelGroupAlignmentTaskView => {
    const source = task?.currentSource ?? task?.source ?? fallbackSource;
    return {
      sessionId: row.id, title: row.title, model: row.model ?? '', agentKind: normalizeDbEngineKind(row.agentKind),
      ...(row.providerId ? { providerId: row.providerId } : {}),
      ...(source ? { source } : {}),
      ...((task && isRetiringAlignmentTask(task, retiringKeys)) || (source && retiringKeys.has(source))
        ? { fromDisabledSource: true as const } : {}),
      activeAt: lastUsedAt(row), running: task?.running ?? false,
    };
  };
  const destination = (sessionId: string, key: string, source?: string) => {
    const binding = selected.get(sessionId)!;
    const resolved = modelGroupRouteFor(config, binding.selection, now);
    const candidate = resolved.outcome === 'found' ? resolved.route.candidates.find(item => modelGroupCandidateKey(item) === key) : undefined;
    if (candidate) return {
      source: source ?? route.sourceKey(candidate), model: candidate.model, providerId: candidate.providerId,
      ...(candidate.agentDeviceId ? { agentDeviceId: candidate.agentDeviceId } : {}),
      ...(candidate.accountId ? { accountId: candidate.accountId } : {}),
    };
    const [, providerId, model] = key.split('\u0000');
    return { source: source ?? '', model: model ?? '', providerId };
  };
  for (const row of rows) {
    const task = taskById.get(row.id);
    const binding = selected.get(row.id);
    if (binding?.alignment && !modelGroupAlignmentExpired(binding.alignment, now, lastUsedAt(row))) {
      const target = destination(row.id, binding.alignment.targetKey);
      const fallback = row.providerId && row.model ? {
        providerId: row.providerId, model: row.model, agentKind: normalizeDbEngineKind(row.agentKind),
        agentDeviceId: row.agentDeviceId ?? undefined, accountId: modelGroupCandidateAccountId(binding.pickedKey),
      } : undefined;
      const current = fallback && route.sourceKey(fallback);
      const fallbackSource = current && route.sources.some(item => item.key === current)
        ? current : fallback && route.sourceKey({ ...fallback, accountId: undefined });
      pending.push({ ...view(row, task, fallbackSource), planId: binding.alignment.id, destination: target });
      if (task && !isRetiringAlignmentTask(task, retiringKeys) && task.activeAt > since && task.source === target.source && before.has(target.source)) {
        const from = task.currentSource;
        if (from !== target.source) {
          before.set(target.source, before.get(target.source)! - 1);
          if (from && before.has(from)) before.set(from, before.get(from)! + 1);
        }
      }
    }
    if (!task || proposedIds.has(row.id) || binding?.alignment) continue;
    const source = task.source ? countBySource.get(task.source) : undefined;
    const unmet = (key: string) => {
      const target = countBySource.get(key);
      return target?.target !== null && target?.target !== undefined && target.projected < target.target;
    };
    const constraint = source?.target !== null && source?.target !== undefined && source.actual > source.target
      && !task.targets.some(target => unmet(target.source))
      ? task.blocked.find(item => unmet(item.source))?.reason : undefined;
    const retiringConstraint = isRetiringAlignmentTask(task, retiringKeys)
      ? task.blocked.find(item => openKeys.has(item.source))?.reason ?? 'unavailable'
      : undefined;
    const stayReason: ModelGroupAlignmentStayReason = task.pending ? 'pending' : retiringConstraint ? retiringConstraint
      : !source ? 'unassigned' : source.target !== null && source.actual <= source.target ? 'at-target' : constraint || 'not-needed';
    unchangedCounts.set(stayReason, (unchangedCounts.get(stayReason) ?? 0) + 1);
    unchanged.push({ ...view(row, task), stayReason });
  }
  const proposed = plan.moves.map(move => {
    const task = taskById.get(move.sessionId)!;
    const retiring = isRetiringAlignmentTask(task, retiringKeys);
    const reasons: NonNullable<ModelGroupAlignmentTaskView['reasons']> = [];
    if (task.alignedAt !== undefined && now - task.alignedAt < MODEL_GROUP_ALIGNMENT_WINDOW_MS) reasons.push('recently-aligned');
    if (task.cacheExpired) reasons.push('cache-expired');
    if (tasks.some(other => isRetiringAlignmentTask(other, retiringKeys) === retiring
      && other.source === task.source && other.cacheExpired === task.cacheExpired
      && !other.running && !other.pending && other.targets.some(target => target.key === move.targetKey)
      && other.contextTokens > task.contextTokens)) reasons.push('shorter');
    if (task.targets.find(target => target.key === move.targetKey)?.accountOnly) reasons.push('account-only');
    return { ...view(rowById.get(move.sessionId)!, task), destination: destination(move.sessionId, move.targetKey, move.to), reasons };
  });
  return {
    older: rows.filter(row => lastUsedAt(row) <= since && !taskById.has(row.id)
      && !selected.get(row.id)?.alignment).length,
    otherComputers,
    actualRatio: roundedRatio(plan.sources.filter(source => !source.retiring).map(source => source.actual)),
    targetRatio: roundedRatio(route.sources.filter(source => !source.retiring)
      .map(source => route.strategy === 'rotate' ? 1 : source.weight)),
    retiringSources: plan.sources.flatMap(source => source.retiring && source.actual ? [{ key: source.key, count: source.actual }] : []),
    pending, proposed, unchanged, unchangedCounts: [...unchangedCounts].map(([reason, count]) => ({ reason, count })),
    sources: plan.sources.map(source => ({ ...source, actual: before.get(source.key)! })),
  };
}

export function createModelGroupAlignmentRuntime(ports: AlignmentRuntimePorts) {
  function assertScope(scope: string) {
    if (scope !== ports.scope() || isOwnerBoundaryPending() || ports.profileHeld()) {
      throwIpcError('PRECONDITION_FAILED', 'Profile ownership changed while reading model groups');
    }
  }

  async function compute(routeId: string, scope: string, activityWindow: ModelGroupAlignmentActivityWindow = '1') {
    assertScope(scope);
    await ports.refresh();
    assertScope(scope);
    const now = ports.now();
    const config = readModelGroupsConfigForSelected();
    const route = routeScope(config, routeId);
    if (!route) return null;
    const sourceKeys = new Set(route.sources.map(source => source.key));
    const retiringKeys = new Set(route.sources.filter(source => source.retiring).map(source => source.key));
    const bindings = await readModelGroupAlignmentBindings();
    assertScope(scope);
    const withinRoute = (selection: Parameters<typeof findModelGroupRoute>[1]) => {
      if (!selection || selection.deviceId) return false;
      const ownRoute = findModelGroupRoute(config, selection);
      return ownRoute?.id === routeId || ownRoute?.parent?.id === routeId;
    };
    const selected = new Map([...bindings].filter(([, entry]) => withinRoute(entry.selection)));
    const since = now - Number(activityWindow) * MODEL_GROUP_ALIGNMENT_WINDOW_MS;
    const rowsForSelection = await readRows([...selected.keys()]);
    assertScope(scope);
    const expired = new Map(rowsForSelection.flatMap(row => {
      const alignment = row.remoteHostId ? undefined : selected.get(row.id)?.alignment;
      return alignment && modelGroupAlignmentExpired(alignment, now, lastUsedAt(row)) ? [[row.id, alignment.id] as const] : [];
    }));
    for (const id of expireModelGroupAlignments(routeId, expired)) {
      const { alignment, ...entry } = selected.get(id)!;
      selected.set(id, { ...entry, undoneAlignmentId: alignment!.id });
    }
    const rowsForRoute = rowsForSelection.flatMap(row => {
      if (!isModelGroupRecoverySource(row.source)) return [];
      const binding = selected.get(row.id);
      const pendingTarget = ports.pendingTarget?.(row.id) ?? null;
      const choice = parseSessionModelChoice(row.pendingChoice)?.choice;
      if (choice?.kind === 'manual' || pendingTarget?.pickedKey === null) return [];
      const baseline = parseScheduledModelBaseline(row.scheduledBaseline);
      const baselineTarget = baseline && !baseline.pendingBotProfileVersion ? {
        ...baseline, agentDeviceId: baseline.agentDeviceId === undefined ? row.agentDeviceId : baseline.agentDeviceId,
      } : null;
      const boundToBaseline = !!binding && !!baselineTarget && targetMatchesPickedKey(binding.pickedKey, baselineTarget);
      if (choice?.kind === 'route') {
        if (!withinRoute(choice.selection)) return [];
      } else if (!binding || (!boundToBaseline && !targetMatchesPickedKey(binding.pickedKey, row) && !pendingTarget)) return [];
      const baselineRoute = boundToBaseline ? baselineTarget : null;
      const noopBaseline = baseline && isNoopScheduledModelBaseline(baseline, {
        ...row, agentKind: dbToMakerEngineKind(row.agentKind),
      });
      return [{ ...row, binding, pendingTarget, choice, baselineRoute, noopBaseline }];
    });
    const otherComputers = rowsForRoute.filter(row => !!row.remoteHostId && lastUsedAt(row) > since).length;
    const rows = rowsForRoute.filter(row => !row.remoteHostId);
    const live = ports.running();
    const effectiveRouteRevisions = new Map<string, string>();
    const factsByRoute = new Map<string, Promise<{ route: ModelGroupRoute; placed: ModelGroupRoute; facts: ModelGroupCandidateFacts[] }>>();
    const tasks = await Promise.all(rows.map(async (row): Promise<AlignmentTask | null> => {
      const { binding, pendingTarget, choice, baselineRoute, noopBaseline } = row;
      const activeAt = lastUsedAt(row);
      const running = live.has(row.id) || !!(row.activeTurnStartedAt && row.activeTurnStartedAt > (row.lastTurnEndedAt ?? 0));
      const contextTokens = Number.isFinite(row.contextTokens) ? row.contextTokens ?? 0 : 0;
      if (choice?.kind === 'route') {
        if (activeAt <= since) return null;
        return { id: row.id, source: null, activeAt, running, pending: true, contextTokens, cacheExpired: false, targets: [], blocked: [] };
      }
      if (!binding) return null;
      const source = baselineRoute ?? row;
      const accountId = modelGroupCandidateAccountId(binding.pickedKey);
      const current = { ...source, accountId: baselineRoute?.accountId ?? (source.providerId && !source.agentDeviceId
        ? ports.taskAccount?.(row.id, source.providerId) ?? accountId : accountId) };
      const resolved = modelGroupRouteFor(config, binding.selection, now);
      if (resolved.outcome !== 'found') return null;
      let reading = factsByRoute.get(resolved.route.id);
      if (!reading) {
        const route = resolved.route;
        effectiveRouteRevisions.set(route.id, modelGroupAlignmentRevision(route));
        const { route: placed, notUsedHere } = placeModelGroupRoute(ports, route, config, { table: true, backups: false });
        reading = ports.candidateFacts(placed, { cachedQuota: true, ...(notUsedHere.size ? { notUsedHere } : {}) })
          .then(facts => ({ route, placed, facts }));
        factsByRoute.set(resolved.route.id, reading);
      }
      const { route: effective, placed, facts } = await reading;
      const placedIndex = placed.candidates.findIndex(candidate => modelGroupSourceMatches(candidate, current));
      const exactIndex = placedIndex >= 0 ? placedIndex : placed.candidates.findIndex(candidate =>
        !candidate.accountId && modelGroupSourceMatches(candidate, { ...current, accountId: undefined }));
      const currentIndex = exactIndex >= 0 || !current.providerId || !current.model ? exactIndex : runningSourceRow(effective, {
        ...current, agentKind: normalizeDbEngineKind(current.agentKind), providerId: current.providerId, model: current.model,
      }, ports.providerUseFor);
      const currentCandidate = effective.candidates[currentIndex];
      const currentSource = currentCandidate && route.sourceKey(currentCandidate);
      const retiring = currentSource !== undefined && retiringKeys.has(currentSource);
      if (activeAt <= since && !retiring) return null;
      const pending = !!pendingTarget || !!row.pendingChoice
        || (!!row.scheduledBaseline && !noopBaseline && !retiring) || !!binding.alignment;
      const planned = binding.alignment && !pendingTarget && !row.pendingChoice
        ? modelGroupAlignmentTarget(config, binding.selection, binding.alignment.targetKey, now)
        : null;
      const keepingClosedSource = currentCandidate?.off && modelGroupUsesAlignment(effective.strategy);
      const currentDisabled = !keepingClosedSource && disabledModelGroupNextTurn(config, binding.selection, current, now);
      const nextCandidate = pendingTarget ? effective.candidates[placed.candidates.findIndex(candidate => modelGroupSourceMatches(candidate, pendingTarget))]
        : planned ?? (!currentDisabled && !row.pendingChoice && (!currentCandidate?.off || keepingClosedSource) ? currentCandidate : undefined);
      const nextKey = nextCandidate ? route.sourceKey(nextCandidate) : null;
      const currentWindow = Math.max(row.contextWindow, facts[currentIndex]?.contextWindow ?? 0);
      const targets: AlignmentTask['targets'][number][] = [];
      const blocked: AlignmentTask['blocked'][number][] = [];
      for (const [index, candidate] of effective.candidates.entries()) {
        const key = route.sourceKey(candidate);
        if (key === nextKey || !sourceKeys.has(key)) continue;
        const { agentDeviceId } = placed.candidates[index];
        if (!canMoveBetween(current, candidate)) blocked.push({ source: key, reason: 'engine' });
        else if (!modelGroupCandidateHasQuota(candidate, facts[index], now, effective)) blocked.push({ source: key, reason: 'unavailable' });
        else if (!modelGroupAlignmentFitsContext(contextTokens, currentWindow, facts[index]?.contextWindow, !!agentDeviceId || candidate.agentKind === 'acp')) blocked.push({ source: key, reason: 'context' });
        else targets.push({
          source: key, key: modelGroupCandidateKey(candidate),
          accountOnly: (agentDeviceId ?? null) === current.agentDeviceId && candidate.providerId === current.providerId && candidate.model === current.model
            && (candidate.accountId ?? null) !== (current.accountId ?? null),
        });
      }
      for (const source of sourceKeys) {
        if (source !== nextKey && !targets.some(target => target.source === source) && !blocked.some(item => item.source === source)) {
          blocked.push({ source, reason: 'unavailable' });
        }
      }
      return {
        id: row.id, source: nextKey, currentSource, activeAt, pending, retiring,
        running,
        alignedAt: binding.alignedAt, contextTokens,
        cacheExpired: now - (row.lastTurnEndedAt ?? activeAt) >= promptCacheTtlMsForProvider({
          id: row.providerId, model: row.model, type: facts[currentIndex]?.providerType,
        }),
        targets, blocked,
      };
    }));
    assertScope(scope);
    const recentTasks = tasks.filter(task => task !== null);
    const plan = planModelGroupAlignment(route.sources, recentTasks, route.strategy, now, activityWindow);
    const views = new Map(rows.map(row => [row.id, row.title]));
    const planId = createHash('sha256').update(JSON.stringify([
      scope, routeId, route.strategy, route.sources, [...effectiveRouteRevisions].sort(([a], [b]) => a.localeCompare(b)),
      plan, plan.moves.map(move => selected.get(move.sessionId)),
      ...(activityWindow === '1' ? [] : [activityWindow]),
    ])).digest('hex');
    const details = alignmentDetails(rows, recentTasks, plan, selected, config, route, since, now, otherComputers);
    return {
      plan: { ...plan, planId, details, moves: plan.moves.map(move => ({ ...move, title: views.get(move.sessionId) ?? '' })) },
      selected, retiringKeys,
    };
  }

  async function requirePlan(routeId: string, scope: string, activityWindow?: ModelGroupAlignmentActivityWindow) {
    const computed = await compute(routeId, scope, activityWindow);
    if (!computed) throwIpcError('PRECONDITION_FAILED', 'Model group no longer exists');
    return computed;
  }

  return {
    async plan(routeId: string, activityWindow?: ModelGroupAlignmentActivityWindow) {
      return (await requirePlan(routeId, ports.scope(), activityWindow)).plan;
    },
    async apply(routeId: string, planId: string, activityWindow: ModelGroupAlignmentActivityWindow = '1') {
      const scope = ports.scope();
      const { plan, selected, retiringKeys } = await requirePlan(routeId, scope, activityWindow);
      assertScope(scope);
      if (planId !== plan.planId) throwIpcError('PRECONDITION_FAILED', 'Alignment plan changed; read it again');
      const expiresAt = ports.now() + Number(activityWindow) * MODEL_GROUP_ALIGNMENT_WINDOW_MS;
      if (!setModelGroupAlignment(plan.moves.map(move => ({
        sessionId: move.sessionId, from: selected.get(move.sessionId)!,
        alignment: { id: planId, routeId, targetKey: move.targetKey,
          expiresAt: retiringKeys.has(move.from) ? MODEL_GROUP_RETIRING_ALIGNMENT_EXPIRY : expiresAt },
      })))) throwIpcError('PRECONDITION_FAILED', 'Alignment could not be saved; read the plan again');
      return { planId, pending: plan.moves.length };
    },
    undo(routeId: string, planId: string) {
      assertScope(ports.scope());
      return { undone: clearModelGroupAlignments(routeId, planId) };
    },
    async pending(routeId: string) {
      const computed = await compute(routeId, ports.scope());
      if (!computed) return [];
      const { plan, selected } = computed;
      return plan.details.pending.map(({ sessionId, planId }) => ({
        sessionId, planId, targetKey: selected.get(sessionId)!.alignment!.targetKey,
      }));
    },
  };
}
