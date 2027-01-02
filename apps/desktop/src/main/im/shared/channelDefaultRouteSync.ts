import { isSamePluginEngine } from '../../../shared/pluginEngineProviderId';
import { listImProviders, readImRuntimePorts } from './runtimePorts.js';
import { and, eq, inArray, isNull } from 'drizzle-orm';
import type { AgentKind } from '@cindy/maker-core';
import {
  effectiveSourceIdForModel,
  movedCindyAutoSourceId,
  type ProviderView,
} from '@cindy/model-providers';

import { dbToMakerEngineKind } from '../../../shared/agentKindConversion.js';
import type { ImDefaultSettingsChannel } from '../../../shared/imDefaultSettings.js';
import { getDbClient } from '../../localDb/client/current';
import { drizzleForWrite } from '../../localDb/client/drizzleProxy';
import { sessions } from '../../localDb/schema';
import { parseSessionModelChoice } from '../../localDb/sessionModelChoice.js';
import { createLogger } from '../../logger';
import { withSendToSessionLock } from '../../maker-ipc/sendToSessionLock';
import {
  readImDefaultSettingsFingerprint,
  readImRawDefaultRoute,
  resolveImSessionDefaults,
} from '../defaultSessionSettings';
import { readModelGroupBindingForDispatch, targetMatchesPickedKey, unbindModelGroupSession } from '../../model-groups/sessionBindings.js';
import { getModelGroupStartBridge } from '../../model-groups/startBridge.js';
import {
  buildImDefaultRouteRecord,
  decideImDefaultRoute,
  defaultFingerprintUsesModelGroup,
  imDefaultRouteMayNeedSync,
  parseImDefaultRouteRecord,
  preserveImWorkspaceOrigin,
  recordClaimsPendingIntent,
  sameImDefaultRoute,
  serializeImDefaultRouteRecord,
  type ImDefaultRoute,
  type ImDefaultRouteDecision,
  type ImDefaultRouteRecord,
} from './channelDefaultRoute';
import { resetSessionToDefaults, toCoreAgentKind, type ImSessionRow } from './sessionRepo';
import type { ImLaneProjectDefaults, ImLaneRouteOverride, ImOrchestratorConfig } from './types';

const log = createLogger('im:default-route');

type RouteAuthCheck = (route: Pick<ImDefaultRoute, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId'>) => Promise<boolean>;

export interface ImChannelDefaultRouteSync {
  previewSwitchTarget(sessionId: string): Promise<ImDefaultRoute | null>;
  syncUnderLock(sessionId: string): Promise<boolean>;
  syncBeforeWiring(sessionId: string): Promise<void>;
}

export interface SessionRouteRow {
  agentDeviceId?: string | null;
  source: string | null;
  status: string;
  remoteHostId: string | null;
  orcaRole: string | null;
  agentKind: string;
  model: string | null;
  providerId: string | null;
  effort: string | null;
  fastMode?: boolean | 'ultrafast' | null;
  imDefaultRoute: string | null;
  pendingModelChoice?: string | null;
  feishuBotAppId: string | null;
  feishuOpenId?: string | null;
  workingDir?: string | null;
  imBotContextId: string | null;
  imUserId?: string | null;
}

async function readSessionRouteRow(sessionId: string): Promise<SessionRouteRow | null> {
  const [row] = await getDbClient()
    .drizzle.select({
      source: sessions.source,
      status: sessions.status,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      effort: sessions.effort,
      fastMode: sessions.fastMode,
      imDefaultRoute: sessions.imDefaultRoute,
      pendingModelChoice: sessions.pendingModelChoice,
      feishuBotAppId: sessions.feishuBotAppId,
      feishuOpenId: sessions.feishuOpenId,
      workingDir: sessions.workingDir,
      imBotContextId: sessions.imBotContextId,
      imUserId: sessions.imUserId,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return row ?? null;
}

export function isChannelOwnedRow(
  row: Pick<SessionRouteRow, 'source' | 'status' | 'remoteHostId' | 'orcaRole' | 'model' | 'feishuBotAppId' | 'imBotContextId'>,
  source: string,
  opts?: { includeRevivable?: boolean },
): boolean {
  const statusOk =
    row.status === 'active' ||
    (opts?.includeRevivable === true && (row.status === 'archived' || row.status === 'deleted'));
  if (row.source !== source || !statusOk) return false;
  if (row.remoteHostId || row.orcaRole || !row.model) return false;
  return source === 'feishu' ? !!row.feishuBotAppId : !!row.imBotContextId;
}

export function currentRouteOf(
  row: Pick<SessionRouteRow, 'agentKind' | 'model' | 'providerId' | 'agentDeviceId' | 'effort'>,
): ImDefaultRoute {
  return {
    agentKind: dbToMakerEngineKind(row.agentKind),
    model: row.model ?? '',
    providerId: row.providerId?.trim() || null,
    ...(row.agentDeviceId ? { agentDeviceId: row.agentDeviceId } : {}),
    effort: row.effort || null,
  };
}

export function providerNormalizer(providers: ProviderView[]) {
  return (route: ImDefaultRoute): string | null => {
    if (route.agentDeviceId || route.agentKind === 'acp') return route.providerId;
    const agent = route.agentKind as AgentKind;
    return (
      movedCindyAutoSourceId(providers, {
        agent,
        model: route.model,
        providerId: route.providerId,
      }) ??
      route.providerId ??
      effectiveSourceIdForModel(providers, null, route.model, agent)
    );
  };
}

async function listProviders(): Promise<ProviderView[] | null> {
  try {
    return await listImProviders();
  } catch {
    return null;
  }
}

export function readSessionPendingRoute(
  sessionId: string,
  currentAgentDeviceId: string | null | undefined,
): { route: ImDefaultRoute; rev: number | undefined } | undefined {
  const pending = readImRuntimePorts().sessionControl.readPendingAgentSwitchRoute(sessionId);
  return pending && {
    route: {
      agentKind: pending.agentKind,
      model: pending.model,
      providerId: pending.providerId,
      agentDeviceId: pending.agentDeviceId === undefined ? currentAgentDeviceId : pending.agentDeviceId,
      effort: pending.effort ?? null,
    },
    rev: pending.rev,
  };
}

export async function movedByDefaultModelGroup(
  sessionId: string,
  record: ImDefaultRouteRecord,
  current: ImDefaultRoute,
): Promise<boolean> {
  const binding = await readModelGroupBindingForDispatch(sessionId);
  return !!binding && !binding.taskEffort && !binding.selection.deviceId
    && targetMatchesPickedKey(binding.pickedKey, current)
    && defaultFingerprintUsesModelGroup(record.fp, binding.selection.id);
}

interface Evaluation {
  decision: ImDefaultRouteDecision;
  record: ImDefaultRouteRecord;
  current: ImDefaultRoute;
  target: ImDefaultRoute;
  targetFingerprint: string;
  modelGroupStart?: string;
  providers: ProviderView[];
  currentFastMode: boolean | 'ultrafast';
}

export function createImChannelDefaultRouteSync(deps: {
  source: ImDefaultSettingsChannel;
  config: ImOrchestratorConfig;
  isRouteUsable: RouteAuthCheck;
  routeOverrideFor?: (botContextId: string, userId: string) => ImLaneRouteOverride | null;
  laneProjectDefaultsFor?: (botContextId: string, userId: string, workingDir: string) => ImLaneProjectDefaults | null;
  channelProjectDefaultsFor?: (workingDir: string) => ImLaneProjectDefaults | null;
}): ImChannelDefaultRouteSync {
  const { source, config } = deps;
  const laneOf = (row: SessionRouteRow): { botContextId: string; userId: string } | null => {
    const botContextId = source === 'feishu' ? row.feishuBotAppId : row.imBotContextId;
    const userId = source === 'feishu' ? row.feishuOpenId : row.imUserId;
    return botContextId && userId ? { botContextId, userId } : null;
  };
  const followOf = (row: SessionRouteRow):
    | { kind: 'channel'; override: ImLaneRouteOverride | null }
    | { kind: 'project'; project: ImLaneProjectDefaults } => {
    const lane = laneOf(row);
    if (lane) {
      const override = deps.routeOverrideFor?.(lane.botContextId, lane.userId) ?? null;
      if (override) return { kind: 'channel', override };
      const project = row.workingDir
        ? deps.laneProjectDefaultsFor?.(lane.botContextId, lane.userId, row.workingDir) ?? null
        : null;
      if (project) return { kind: 'project', project };
    }
    const channelProject = row.workingDir ? deps.channelProjectDefaultsFor?.(row.workingDir) ?? null : null;
    return channelProject ? { kind: 'project', project: channelProject } : { kind: 'channel', override: null };
  };
  return createDefaultRouteFollower({
    label: source,
    ownsRow: (row) => isChannelOwnedRow(row, source),
    fingerprint: (row) => {
      const follow = followOf(row);
      return follow.kind === 'project'
        ? follow.project.fingerprint
        : readImDefaultSettingsFingerprint(source, follow.override);
    },
    resolveTarget: (providers, row, options) => {
      const follow = followOf(row);
      return follow.kind === 'project'
        ? follow.project.resolve(providers, options)
        : resolveImSessionDefaults(config, providers, source, follow.override, options);
    },
    isRouteUsable: deps.isRouteUsable,
  });
}

export function createDefaultRouteFollower(deps: {
  label: string;
  ownsRow(row: SessionRouteRow): boolean;
  fingerprint(row: SessionRouteRow): string;
  resolveTarget(
    providers: ProviderView[],
    row: SessionRouteRow,
    options?: { dryRun?: boolean },
  ): Promise<ImDefaultRoute & { fingerprint: string; modelGroupStart?: string }>;
  isRouteUsable: RouteAuthCheck;
}): ImChannelDefaultRouteSync {
  const source = deps.label;

  async function evaluate(sessionId: string, options?: { dryRun?: boolean }): Promise<Evaluation | 'defer-unknown' | null> {
    const row = await readSessionRouteRow(sessionId);
    if (!row || !deps.ownsRow(row)) return null;
    if (parseSessionModelChoice(row.pendingModelChoice ?? null)) return null;
    const record = parseImDefaultRouteRecord(row.imDefaultRoute);
    if (record?.manual) return null;
    if (!imDefaultRouteMayNeedSync(record, deps.fingerprint(row))) return null;
    const providers = await listProviders();
    if (!providers) return 'defer-unknown';
    const defaults = await deps.resolveTarget(providers, row, options);
    if (defaults.fingerprint === record.fp && !record.pendingRoute) return null;
    const target: ImDefaultRoute = {
      agentKind: defaults.agentKind,
      model: defaults.model,
      providerId: defaults.providerId,
      ...(defaults.agentDeviceId ? { agentDeviceId: defaults.agentDeviceId } : {}),
      effort: defaults.effort,
    };
    const current = currentRouteOf(row);
    const pending = readSessionPendingRoute(sessionId, row.agentDeviceId);
    const decision = decideImDefaultRoute({
      record,
      current,
      target,
      targetFp: defaults.fingerprint,
      pendingIntent: pending?.route,
      pendingRev: pending?.rev,
      movedByModelGroup: await movedByDefaultModelGroup(sessionId, record, current),
      normalizeProvider: providerNormalizer(providers),
    });
    return {
      decision,
      record,
      current,
      target,
      targetFingerprint: defaults.fingerprint,
      ...(defaults.modelGroupStart ? { modelGroupStart: defaults.modelGroupStart } : {}),
      providers,
      currentFastMode: row.fastMode ?? false,
    };
  }

  async function writeRecord(sessionId: string, json: string): Promise<void> {
    await getDbClient()
      .drizzle.update(sessions)
      .set({ imDefaultRoute: json })
      .where(eq(sessions.id, sessionId));
  }

  async function switchRoute(sessionId: string, e: Evaluation): Promise<boolean> {
    if (!(await deps.isRouteUsable(e.target))) {
      log.warn(
        `default route sync skipped: new ${source} default unusable ` +
          `session=...${sessionId.slice(-8)} target=${e.target.agentKind}/${e.target.model}`,
      );
      return false;
    }
    const workspaceOpt = preserveImWorkspaceOrigin(e.record);
    const pendingFor = (route: ImDefaultRoute, rev?: number) => ({
      route,
      fp: e.targetFingerprint,
      ...(rev !== undefined ? { rev } : {}),
    });
    await writeRecord(
      sessionId,
      buildImDefaultRouteRecord(e.record.fp, e.record.route, pendingFor(e.target), workspaceOpt),
    );
    const leavesPluginSpeed = e.current.agentKind === 'acp' && !isSamePluginEngine(e.current.providerId, e.target.providerId);
    let outcome: 'applied' | 'staged';
    try {
      outcome = await readImRuntimePorts().sessionControl.applySessionRouteUnderSendLock(
        sessionId,
        {
          ...e.target,
          agentDeviceId: e.target.agentDeviceId ?? null,
          fastMode: leavesPluginSpeed ? false : e.currentFastMode,
          // The new group is attached only after the staged switch succeeds.
          ...(e.modelGroupStart ? { preserveModelGroupBinding: true } : {}),
        },
        e.current.agentKind,
        e.current.providerId,
      );
    } catch (err) {
      await writeRecord(sessionId, serializeImDefaultRouteRecord(e.record));
      throw err;
    }
    if (outcome === 'staged') {
      try {
        const intent = readImRuntimePorts().sessionControl.readPendingAgentSwitchRoute(sessionId);
        if (intent) {
          await writeRecord(
            sessionId,
            buildImDefaultRouteRecord(
              e.record.fp,
              e.record.route,
              pendingFor(
                {
                  agentKind: intent.agentKind,
                  model: intent.model,
                  providerId: intent.providerId,
                  agentDeviceId: intent.agentDeviceId === undefined ? e.target.agentDeviceId : intent.agentDeviceId,
                  effort: intent.effort ?? null,
                },
                intent.rev,
              ),
              workspaceOpt,
            ),
          );
        }
      } catch (err) {
        log.warn(
          `default route staged claim write failed; withdrawing intent session=...${sessionId.slice(-8)}: ` +
            (err instanceof Error ? err.message : String(err)),
        );
        readImRuntimePorts().sessionControl.cancelPendingAgentSwitchForSession(sessionId);
        try {
          await writeRecord(
            sessionId,
            buildImDefaultRouteRecord(e.record.fp, e.record.route, undefined, workspaceOpt),
          );
        } catch (restoreErr) {
          log.warn(
            `default route claim restore failed (non-fatal) session=...${sessionId.slice(-8)}: ` +
              (restoreErr instanceof Error ? restoreErr.message : String(restoreErr)),
          );
        }
      }
      log.info(`default route switch staged session=...${sessionId.slice(-8)} (runtime busy)`);
      return true;
    }
    await recordApplied(sessionId, e);
    return false;
  }

  async function applyStaged(sessionId: string, e: Evaluation): Promise<boolean> {
    let outcome: 'applied' | 'staged';
    try {
      outcome = await readImRuntimePorts().sessionControl.applySessionRouteUnderSendLock(sessionId, null, e.current.agentKind);
    } catch (err) {
      await writeRecord(
        sessionId,
        buildImDefaultRouteRecord(e.record.fp, e.record.route, undefined, preserveImWorkspaceOrigin(e.record)),
      );
      throw err;
    }
    if (outcome === 'applied') {
      await recordApplied(sessionId, e);
      return false;
    }
    return true;
  }

  async function settleModelGroup(sessionId: string, e: Evaluation): Promise<void> {
    if (e.modelGroupStart) {
      getModelGroupStartBridge()?.attach(sessionId, e.modelGroupStart);
      return;
    }
    const binding = await readModelGroupBindingForDispatch(sessionId);
    if (binding && !defaultFingerprintUsesModelGroup(e.targetFingerprint, binding.selection.id)) {
      unbindModelGroupSession(sessionId);
    }
  }

  async function recordApplied(sessionId: string, e: Evaluation): Promise<void> {
    const after = await readSessionRouteRow(sessionId);
    const applied = after ? currentRouteOf(after) : e.target;
    const normalize = providerNormalizer(e.providers);
    if (!sameImDefaultRoute(applied, e.target, normalize)) {
      log.warn(
        `default route switch landed on a different route session=...${sessionId.slice(-8)} ` +
          `target=${e.target.agentKind}/${e.target.model} actual=${applied.agentKind}/${applied.model}`,
      );
    }
    await writeRecord(
      sessionId,
      buildImDefaultRouteRecord(e.targetFingerprint, applied, undefined, preserveImWorkspaceOrigin(e.record)),
    );
    await settleModelGroup(sessionId, e);
    log.info(
      `default route followed session=...${sessionId.slice(-8)} ` +
        `${e.current.agentKind}/${e.current.model} -> ${applied.agentKind}/${applied.model}`,
    );
  }

  async function previewSwitchTarget(sessionId: string): Promise<ImDefaultRoute | null> {
    try {
      const e = await evaluate(sessionId, { dryRun: true });
      if (!e || e === 'defer-unknown') return null;
      if (e.decision.kind !== 'switch' && e.decision.kind !== 'staged') return null;
      return (await deps.isRouteUsable(e.target)) ? e.target : null;
    } catch (err) {
      log.warn(`default route preview failed (non-fatal): ${err instanceof Error ? err.message : String(err)}`);
      return null;
    }
  }

  async function followClaimStillPending(sessionId: string): Promise<boolean> {
    try {
      const row = await readSessionRouteRow(sessionId);
      if (!row || !deps.ownsRow(row)) return false;
      const pending = readSessionPendingRoute(sessionId, row.agentDeviceId);
      return recordClaimsPendingIntent(parseImDefaultRouteRecord(row.imDefaultRoute), pending?.route, pending?.rev);
    } catch (err) {
      log.warn(
        `default route pending-claim check failed (non-fatal) session=...${sessionId.slice(-8)}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return false;
    }
  }

  async function syncUnderLock(sessionId: string): Promise<boolean> {
    try {
      const e = await evaluate(sessionId);
      if (e === 'defer-unknown') return await followClaimStillPending(sessionId);
      if (!e) return false;
      const workspaceOpt = preserveImWorkspaceOrigin(e.record);
      switch (e.decision.kind) {
        case 'adopt':
          if (e.decision.cancelPendingIntent) readImRuntimePorts().sessionControl.cancelPendingAgentSwitchForSession(sessionId);
          await writeRecord(
            sessionId,
            buildImDefaultRouteRecord(e.targetFingerprint, e.current, undefined, workspaceOpt),
          );
          await settleModelGroup(sessionId, e);
          return false;
        case 'switch':
          return await switchRoute(sessionId, e);
        case 'staged':
          return await applyStaged(sessionId, e);
        case 'manual':
          if (e.decision.clearStalePending) {
            await writeRecord(
              sessionId,
              buildImDefaultRouteRecord(e.record.fp, e.record.route, undefined, workspaceOpt),
            );
          }
          return false;
      }
    } catch (err) {
      log.warn(
        `default route sync failed (non-fatal, keeping current route) session=...${sessionId.slice(-8)}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
      return false;
    }
  }

  async function syncBeforeWiring(sessionId: string): Promise<void> {
    try {
      const release = await readImRuntimePorts().sessionControl.acquirePendingAgentSwitchForImSend(sessionId, () => syncUnderLock(sessionId));
      release();
    } catch (err) {
      log.warn(
        `default route pre-wiring sync failed (non-fatal) session=...${sessionId.slice(-8)}: ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }

  return { previewSwitchTarget, syncUnderLock, syncBeforeWiring };
}

export async function backfillLegacyImDefaultRoutes(
  source: ImDefaultSettingsChannel,
  config: ImOrchestratorConfig,
  dbClient: ReturnType<typeof getDbClient> = getDbClient(),
  options: { assertWrite?: () => void } = {},
): Promise<number> {
  const assertWrite = options.assertWrite;
  const rows = await dbClient
    .drizzle.select({
      id: sessions.id,
      source: sessions.source,
      status: sessions.status,
      remoteHostId: sessions.remoteHostId,
      orcaRole: sessions.orcaRole,
      agentKind: sessions.agentKind,
      model: sessions.model,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      effort: sessions.effort,
      imDefaultRoute: sessions.imDefaultRoute,
      feishuBotAppId: sessions.feishuBotAppId,
      imBotContextId: sessions.imBotContextId,
    })
    .from(sessions)
    .where(
      and(
        eq(sessions.source, source),
        inArray(sessions.status, ['active', 'archived', 'deleted']),
        isNull(sessions.imDefaultRoute),
      ),
    );
  assertWrite?.();
  const legacyRows = rows.filter((row) => isChannelOwnedRow(row, source, { includeRevivable: true }));
  if (legacyRows.length === 0) return 0;
  const providers = await listProviders();
  assertWrite?.();
  if (!providers) {
    throw new Error(
      `provider catalog unavailable; cannot backfill ${source} default-route records`,
    );
  }
  const rawDefault = readImRawDefaultRoute(source);
  const fingerprint = readImDefaultSettingsFingerprint(source);
  let resolvedDefault: ImDefaultRoute | null = null;
  try {
    const defaults = await resolveImSessionDefaults(config, providers, source, undefined, { dryRun: true });
    resolvedDefault = {
      agentKind: defaults.agentKind,
      model: defaults.model,
      providerId: defaults.providerId,
      agentDeviceId: defaults.agentDeviceId ?? null,
      effort: defaults.effort,
    };
  } catch (err) {
    log.warn(
      `default route backfill: old ${source} default unresolvable; matching raw settings only: ` +
        (err instanceof Error ? err.message : String(err)),
    );
  }
  assertWrite?.();
  const normalize = providerNormalizer(providers);
  let count = 0;
  for (const row of legacyRows) {
    if (row.agentKind === 'acp') continue;
    const current = currentRouteOf(row);
    const matches =
      (!!resolvedDefault && sameImDefaultRoute(current, resolvedDefault, normalize)) ||
      sameImDefaultRoute(current, rawDefault, normalize);
    if (!matches) continue;
    const statement = drizzleForWrite(dbClient, assertWrite)
      .update(sessions)
      .set({ imDefaultRoute: buildImDefaultRouteRecord(fingerprint, current) })
      .where(and(eq(sessions.id, row.id), isNull(sessions.imDefaultRoute)));
    assertWrite?.();
    const runnable = statement as unknown as { run?: () => unknown };
    if (typeof runnable.run === 'function') await runnable.run();
    else await statement;
    count += 1;
  }
  if (count > 0) log.info(`backfilled default route records for ${count} legacy ${source} task(s)`);
  return count;
}

export async function backfillLegacyImDefaultRoutesAtStartup(
  entries: Array<{ source: ImDefaultSettingsChannel; config: ImOrchestratorConfig }>,
  dbClient: ReturnType<typeof getDbClient> = getDbClient(),
): Promise<void> {
  for (const { source, config } of entries) {
    try {
      await backfillLegacyImDefaultRoutes(source, config, dbClient);
    } catch (err) {
      log.warn(
        `default route startup backfill failed for ${source} (retries next boot): ` +
          (err instanceof Error ? err.message : String(err)),
      );
    }
  }
}

export async function resetImSessionToChannelDefaults(
  sessionId: string,
  config: ImOrchestratorConfig,
  prepared: ImSessionRow | undefined,
  channel: ImDefaultSettingsChannel,
): Promise<void> {
  await withSendToSessionLock(sessionId, async () => {
    await resetSessionToDefaults(sessionId, config, prepared, channel);
    if (readImRuntimePorts().sessionControl.readPendingAgentSwitchRoute(sessionId)) readImRuntimePorts().sessionControl.cancelPendingAgentSwitchForSession(sessionId);
  });
}
