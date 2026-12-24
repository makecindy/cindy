import { eq } from 'drizzle-orm';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { ghostControlPointActive, runtimePluginDefaultTargets, type GhostControlPointData, type GhostControlPointFailureAction,
  type GhostControlPointId, type GhostControlPointResult, type GhostOptimizingFailureAction,
  type GhostRuntimeControlPointResult, type InstalledGhost } from '../../shared/ghost.js';
import { hasDeliveryNamespace, installedGhostLogicalIdentity, installedGhostStoragePart, resolvePluginInstanceQuery } from '../../shared/pluginIdentity.js';
import type { PluginModelPickerRoute } from '../../shared/pluginModelPicker.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../appSessionState.js';
import { getDbClient } from '../localDb/client/current.js';
import * as localDbSchema from '../localDb/schema.js';
import type { Logger } from '../logger.js';
import type { GhostToolApprovalResolver } from '../maker-host/mcp-tool-approval-policy.js';
import { readRuntimePluginSettings, readTaskRuntimePluginSettings, setRuntimePluginDefaults } from '../maker-host/runtime-plugin-settings.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { isGhostCardModelRouteAvailable } from './ghostModelPicker.js';
import type { GhostOwnerScope } from './ghostOwnerScope.js';
import { createRuntimeContextProviders } from './runtimeContext.js';
import { createRuntimePluginControl, type RuntimePluginDispatchTarget } from './runtimeControl.js';
import { createStaticPromptProvider } from './staticPrompt.js';
import { GhostSubscriptionGateway, isGhostEligibleSessionRow, isGhostSessionSwitchEligibleRow,
  isPrPublishFallbackEligibleRow,
  type GhostScreenResult, type GhostSubscriptionGatewayDeps } from './subscriptionGateway.js';
import { createPluginToolLifecycle } from './toolLifecycleControl.js';
import { getToolResultRetention, withRetainedToolResults } from './toolResultRetention.js';
import { findStartupGhostToolTarget, startupGhostToolName } from './startupGhostTool.js';
import type { RemoteSessionSwitchRow } from './remoteSessionSwitchCore.js';

export const GHOST_HOOK_FUSED_CHANNEL = 'ghosts:hook-fused';

type DeliveryPorts = {
  availableGhosts(): InstalledGhost[];
  getGhostRuntime(): {
    stateOf(id: string): string;
    spawn(ghost: InstalledGhost): Promise<{ ok: true } | { ok: false; reason: string }>;
  };
  isRunningInstall?: GhostSubscriptionGatewayDeps['isRunningInstall'];
  listGhostNotificationCandidates: NonNullable<GhostSubscriptionGatewayDeps['listGhostsAsync']>;
  findGhostNotificationTarget: NonNullable<GhostSubscriptionGatewayDeps['findGhostForDelivery']>;
  sendToGhostLogic(id: string, event: Parameters<GhostSubscriptionGatewayDeps['sendToGhost']>[1]): boolean;
  broadcastGhostWindowPush(channel: string, payload: unknown, owner?: DataOwnerPushStamp): void;
  ghostOwnerScope?: GhostOwnerScope;
  hookDeliveryPauseSignal?: GhostSubscriptionGatewayDeps['hookDeliveryPauseSignal'];
  log: Pick<Logger, 'warn' | 'info'>;
};

export function createSubscriptionGatewayReader(ports: DeliveryPorts) {
  const { getGhostRuntime, availableGhosts, listGhostNotificationCandidates, findGhostNotificationTarget,
    sendToGhostLogic, broadcastGhostWindowPush, ghostOwnerScope, log } = ports;
  let subscriptionGatewaySingleton: GhostSubscriptionGateway | null = null;
  function getGhostSubscriptionGateway(): GhostSubscriptionGateway {
    if (!subscriptionGatewaySingleton) {
      subscriptionGatewaySingleton = new GhostSubscriptionGateway({
        listGhosts: availableGhosts,
        listGhostsAsync: listGhostNotificationCandidates,
        findGhostForDelivery: findGhostNotificationTarget,
        isRunning: (id) => getGhostRuntime().stateOf(id) === 'running',
        isRunningInstall: ports.isRunningInstall,
        wake: async (ghost) => {
          const r = await getGhostRuntime().spawn(ghost);
          if (!r.ok) throw new Error(r.reason);
        },
        sendToGhost: (ghostId, payload, synchronousInstall) => {
          const ghost = synchronousInstall ?? findGhostNotificationTarget(ghostId);
          if (!ghost?.enabled || ('topic' in payload && !ghost.manifest.subscribe?.topics?.includes(payload.topic))
            || !sendToGhostLogic(installedGhostStoragePart(ghost), payload)) {
            throw new Error('ghost pipe send failed');
          }
        },
        now: () => Date.now(),
        onHookFused: (ghost, ownerStamp) => {
          broadcastGhostWindowPush(
            GHOST_HOOK_FUSED_CHANNEL,
            {
              ghostId: ghost.manifest.id,
              name: ghost.manifest.name,
            },
            isDataOwnerPushStamp(ownerStamp) ? ownerStamp : undefined,
          );
        },
        ownerScope: ghostOwnerScope,
        hookDeliveryPauseSignal: ports.hookDeliveryPauseSignal,
        log,
      });
    }
    return subscriptionGatewaySingleton;
  }
  return { getGhostSubscriptionGateway, dropGhost: (id: string) => subscriptionGatewaySingleton?.dropGhost(id) };
}

export interface RuntimePluginHostPorts extends DeliveryPorts {
  ghostOwnerScope: GhostOwnerScope;
  log: Pick<Logger, 'debug' | 'warn' | 'info'>;
  getGhostOwnerPushStamp(): DataOwnerPushStamp | undefined;
  isGhostOwnerStampCurrent(stamp: DataOwnerPushStamp | undefined): boolean;
  findGhostForInstanceId(id: string, namespace?: string | null): InstalledGhost | null;
  modelRouteSources(): Parameters<typeof isGhostCardModelRouteAvailable>[1];
  warmNodeWorker?(ghost: InstalledGhost): Promise<void>;
  onRuntimeControlApplied?(pluginId: string, sessionId: string): void;
  readRemoteSessionForSwitch: (sessionId: string, deviceId?: string) => Promise<RemoteSessionSwitchRow | null>;
}

export function setRuntimePluginDefaultsFrom(ghosts: readonly InstalledGhost[]): void {
  setRuntimePluginDefaults(runtimePluginDefaultTargets(ghosts, installedGhostStoragePart));
}

export function createRuntimePluginHost(ports: RuntimePluginHostPorts) {
  const { availableGhosts, findGhostNotificationTarget, getGhostOwnerPushStamp,
    isGhostOwnerStampCurrent, findGhostForInstanceId, log } = ports;
  try {
    setRuntimePluginDefaultsFrom(availableGhosts());
  } catch (error) {
    log.warn('runtime plugin defaults unavailable at startup', error);
  }
  const { getGhostSubscriptionGateway, dropGhost } = createSubscriptionGatewayReader(ports);
  async function isGhostEligibleSession(
    sessionId: string,
    scope: 'default' | 'session-switch' = 'default',
    expectedDeviceId?: string,
  ): Promise<
    | { outcome: 'eligible'; agentKind?: string; workdir?: string; deviceId?: string }
    | { outcome: 'ineligible'; prPublishFallbackEligible?: boolean; agentKind?: string }
    | { outcome: 'retry' }
  > {
    try {
      const rows = scope === 'session-switch' && expectedDeviceId ? [] : await getDbClient()
        .drizzle.select({
          source: localDbSchema.sessions.source,
          orcaRole: localDbSchema.sessions.orcaRole,
          orcaRemoteLead: localDbSchema.sessions.orcaRemoteLead,
          agentKind: localDbSchema.sessions.agentKind,
          workingDir: localDbSchema.sessions.workingDir,
        })
        .from(localDbSchema.sessions)
        .where(eq(localDbSchema.sessions.id, sessionId))
        .limit(1);
      const row = rows[0];
      if (!row) {
        if (scope === 'session-switch') {
          const remoteRow = await ports.readRemoteSessionForSwitch(sessionId, expectedDeviceId);
          if (remoteRow && (!expectedDeviceId || remoteRow.deviceId === expectedDeviceId)) {
            if (isGhostSessionSwitchEligibleRow(remoteRow)) {
              return {
                outcome: 'eligible',
                agentKind: remoteRow.agentKind,
                deviceId: remoteRow.deviceId,
              };
            }
            log.debug('ghost eligibility: rejected remote session', {
              sessionId,
              deviceId: remoteRow.deviceId,
              source: String(remoteRow.source),
              orcaRole: String(remoteRow.orcaRole),
            });
            return { outcome: 'ineligible' };
          }
        }
        return { outcome: 'retry' };
      }
      const isEligible =
        scope === 'session-switch'
          ? isGhostSessionSwitchEligibleRow(row)
          : isGhostEligibleSessionRow(row);
      if (isEligible) {
        return {
          outcome: 'eligible',
          agentKind: row.agentKind ?? undefined,
          workdir: row.workingDir ?? undefined,
        };
      }
      const prPublishFallbackEligible =
        scope === 'default' ? isPrPublishFallbackEligibleRow(row) : false;
      log.debug('ghost eligibility: rejected', {
        sessionId,
        source: String(row.source),
        orcaRole: String(row.orcaRole),
      });
      return {
        outcome: 'ineligible',
        ...(prPublishFallbackEligible
          ? { prPublishFallbackEligible: true, agentKind: row.agentKind ?? undefined }
          : {}),
      };
    } catch (err) {
      log.debug('ghost eligibility: transient failure, will retry', {
        sessionId,
        error: err instanceof Error ? err.message : String(err),
      });
      return { outcome: 'retry' };
    }
  }

  function hasEnabledUserMessageHookGhost(): boolean {
    try {
      return availableGhosts().some(
        (g) => g.enabled && g.manifest.subscribe?.hooks?.includes('will-user-message'),
      );
    } catch {
      return true;
    }
  }

  async function screenGhostUserMessage(
    sessionId: string,
    text: string,
  ): Promise<GhostScreenResult> {
    const ownerStamp = getGhostOwnerPushStamp();
    try {
      const hasHookGhost = availableGhosts().some(
        (g) => g.enabled && g.manifest.subscribe?.hooks?.includes('will-user-message'),
      );
      if (!hasHookGhost) return { action: 'allow' };
      if ((await isGhostEligibleSession(sessionId)).outcome !== 'eligible')
        return { action: 'allow' };
      const result = await getGhostSubscriptionGateway().screenUserMessage(
        { sessionId, text },
        ownerStamp,
      );
      return isGhostOwnerStampCurrent(ownerStamp) ? result : { action: 'allow' };
    } catch (err) {
      log.warn('ghost screen failed (fail-open)', {
        error: err instanceof Error ? err.message : String(err),
      });
      return { action: 'allow' };
    }
  }

  function warmSessionPlugins(sessionId: string): void {
    const settings = readRuntimePluginSettings(sessionId);
    if (!settings) return;
    if (ports.hookDeliveryPauseSignal?.()?.aborted || isAppSessionBoundaryPending()) return;
    const ownerStamp = getGhostOwnerPushStamp();
    if (!isGhostOwnerStampCurrent(ownerStamp)) return;
    const seen = new Set<string>();
    const points = ['will-model-request', 'did-tool-result', 'will-tool-call'] as const;
    for (const point of points) {
      const targets = settings[point];
      if (!targets?.length) continue;
      for (const target of targets) {
        if (!isGhostOwnerStampCurrent(ownerStamp)) return;
        const ghost = findGhostNotificationTarget(target.pluginId);
        if (!ghost || !ghostControlPointActive(ghost, point)) continue;
        const storagePart = installedGhostStoragePart(ghost);
        if (seen.has(storagePart)) continue;
        seen.add(storagePart);
        const runtime = ports.getGhostRuntime();
        if (runtime.stateOf(storagePart) !== 'running') {
          void runtime.spawn(ghost).catch((err) => {
            log.debug('runtime plugin logic pre-warm skipped', {
              ghostId: storagePart,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
        if (ghost.manifest.node && ports.warmNodeWorker) {
          void ports.warmNodeWorker(ghost).catch((err) => {
            log.debug('runtime plugin node pre-warm skipped', {
              ghostId: storagePart,
              error: err instanceof Error ? err.message : String(err),
            });
          });
        }
      }
    }
  }

  function getGhostRuntimePluginControl(): ReturnType<typeof createRuntimePluginControl> {
    if (!ghostRuntimeControl) {
      const base = createRuntimePluginControl({
        readSettings: readRuntimePluginSettings,
        readTaskSettings: readTaskRuntimePluginSettings,
        captureOwner: () => {
          const owner = getGhostOwnerPushStamp();
          return () => isGhostOwnerStampCurrent(owner) && !isAppSessionBoundaryPending();
        },
        screen: (point, data, target, timeoutMs) => screenGhostControlPoint(point, data, target, timeoutMs),
        onApplied: ports.onRuntimeControlApplied,
        warmSession: warmSessionPlugins,
      });
      ghostRuntimeControl = {
        ...base,
        forgetSession: (sessionId: string) => {
          base.forgetSession(sessionId);
          getToolResultRetention().dropSession(sessionId);
        },
      };
    }
    return ghostRuntimeControl;
  }
  let ghostRuntimeControl: ReturnType<typeof createRuntimePluginControl> | undefined;
  const ghostToolLifecycleControl = withRetainedToolResults(
    createPluginToolLifecycle({ readSettings: readRuntimePluginSettings, control: getGhostRuntimePluginControl }));
  let ghostRuntimeContexts: ReturnType<typeof createRuntimeContextProviders> | undefined;
  function runtimeContextProviders() {
    return ghostRuntimeContexts ??= createRuntimeContextProviders(getGhostRuntimePluginControl());
  }
  function composeGhostRuntimeContext(sessionId: string, text: string | (() => string), signal?: AbortSignal): Promise<string> | undefined {
    return runtimeContextProviders().compose(sessionId, text, signal);
  }
  const ghostTaskSystemPrompt = createStaticPromptProvider({ readSettings: readRuntimePluginSettings,
    find: id => findGhostNotificationTarget(id) ?? undefined });
  function searchGhostRuntimeMemories(query: string,
    opts: { type?: 'user' | 'feedback' | 'project' | 'reference'; limit?: number },
    context?: { sessionId?: string }) {
    if (!context?.sessionId) return undefined;
    return runtimeContextProviders().search({ sessionId: context.sessionId, query, limit: opts.limit ?? 10,
      ...(opts.type ? { type: opts.type } : {}) });
  }

  function screenGhostControlPoint(
    point: 'will-start-turn' | 'will-model-request' | 'will-compose-context' | 'will-search-memory' | 'will-tool-call' | 'did-tool-result',
    data: GhostControlPointData,
    target: RuntimePluginDispatchTarget,
    timeoutMs?: number,
  ): Promise<GhostRuntimeControlPointResult>;
  function screenGhostControlPoint(
    point: Exclude<GhostControlPointId, 'will-start-turn' | 'will-model-request' | 'will-compose-context' | 'will-search-memory' | 'will-tool-call' | 'did-tool-result'>,
    data: GhostControlPointData,
    target: { pluginId: string; onFailure: GhostControlPointFailureAction | GhostOptimizingFailureAction },
  ): Promise<GhostControlPointResult>;
  async function screenGhostControlPoint(
    point: GhostControlPointId,
    data: GhostControlPointData,
    target: RuntimePluginDispatchTarget,
    timeoutMs?: number,
  ): Promise<GhostRuntimeControlPointResult> {
    const ownerStamp = getGhostOwnerPushStamp();
    try {
      const result = await getGhostSubscriptionGateway().screenControlPoint(point, data, target, timeoutMs);
      return isGhostOwnerStampCurrent(ownerStamp) ? result : { action: 'allow' };
    } catch (err) {
      log.warn('ghost control point screen failed', {
        point,
        error: err instanceof Error ? err.message : String(err),
      });
      if (target.onFailure === 'allow') return { action: 'allow' };
      return { action: target.onFailure, ghostId: target.pluginId, ghostName: target.pluginId, reason: '', failure: true };
    }
  }

  function resolveGhostControlPointPlugin(point: GhostControlPointId, pluginId: string): string {
    const resolved = resolvePluginInstanceQuery(availableGhosts(), pluginId);
    if (resolved.status === 'ambiguous') throwIpcError('INVALID_PARAMS', 'Several installed plugins share this id; use the instance id');
    if (resolved.status !== 'unique') throwIpcError('NOT_FOUND', 'The pre-run check plugin is not installed');
    if (!ghostControlPointActive(resolved.ghost, point)) {
      throwIpcError('INVALID_PARAMS', 'This plugin is not enabled for pre-run checks; enable it and allow the check in its install or update prompt');
    }
    return installedGhostStoragePart(resolved.ghost);
  }

  async function isPluginModelRouteAvailableNow(route: PluginModelPickerRoute): Promise<boolean> {
    const owner = activeOwnerScopeKey();
    const available = await isGhostCardModelRouteAvailable(route, ports.modelRouteSources());
    return owner === activeOwnerScopeKey() && available;
  }

  function toolApproval(ghost: InstalledGhost | null, tool: string) {
    if (!ghost || ghost.approval.state !== 'approved') return null;
    const decl = ghost.manifest.tools?.find((candidate) => candidate.name === tool);
    if (!decl) return null;
    const declared = decl.approval === 'each-call'
      ? 'each-call' as const
      : decl.approval === 'auto' && ghost.approvedAutoTools?.includes(tool) === true ? 'auto' as const : null;
    return { declared };
  }

  function isConfirmedPublicRootGhost(ghost: InstalledGhost): boolean {
    return ghost.approval.state === 'approved'
      && ghost.namespaceState === 'confirmed'
      && hasDeliveryNamespace(ghost)
      && ghost.namespace === null;
  }

  const resolveToolApproval: GhostToolApprovalResolver = ({
    ghostId,
    namespace,
    tool,
    requireConfirmedPublicRoot,
  }) => {
    const ghost = findGhostForInstanceId(ghostId, namespace);
    const facts = toolApproval(ghost, tool);
    if (!facts || !ghost) return null;
    if (!requireConfirmedPublicRoot) return facts;
    const confirmedPublicRoot = namespace === null
      ? isConfirmedPublicRootGhost(ghost)
      : namespace === undefined
        ? isConfirmedPublicRootGhost(ghost)
          && availableGhosts().filter((candidate) => candidate.manifest.id === ghostId).length === 1
        : false;
    return { ...facts, confirmedPublicRoot };
  };
  function resolveStartupToolApproval(name: string) {
    const target = findStartupGhostToolTarget(name);
    if (!target) return null;
    const ghost = findGhostForInstanceId(target.instance);
    const tool = ghost?.manifest.tools?.find(candidate => candidate.name === target.tool);
    if (!ghost || !tool || startupGhostToolName(ghost, tool) !== name) return null;
    const facts = toolApproval(ghost, tool.name);
    return facts ? { ...facts, ...installedGhostLogicalIdentity(ghost), tool: tool.name } : null;
  }

  return { getGhostSubscriptionGateway, dropGhost, isGhostEligibleSession, hasEnabledUserMessageHookGhost,
    screenGhostUserMessage, getGhostRuntimePluginControl, ghostToolLifecycleControl, composeGhostRuntimeContext,
    ghostTaskSystemPrompt, searchGhostRuntimeMemories, screenGhostControlPoint, resolveGhostControlPointPlugin,
    isPluginModelRouteAvailableNow, resolveToolApproval, resolveStartupToolApproval };
}
