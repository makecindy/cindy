import type { GhostHostToolGroup } from '@cindy/plugin-protocol';
import { resolveHostToolGroupForTool } from './hostServiceCatalog.js';
import { GHOST_PROVIDER_INFO_SERVER, GHOST_PROVIDER_INFO_TOOL, parseGhostProviderInfoRequest,
  type GhostProviderInfoRequest } from '@cindy/plugin-protocol';
import { projectProviderInfo, type ProviderInfoReading } from './providerInfoSlot.js';
import type { ModelRegistry } from '@cindy/model-providers';
import { MODEL_PRICES_SERVER, resolvePluginModelPrices, type PluginModelPriceOverrideSource } from './modelPricesSlot.js';
import type { HostToolCaller, HostToolRuntime } from '@cindy/mcps';
import type { GhostPipeHostToolRequest, InstalledGhost } from '../../shared/ghost.js';
import type { GhostRuntimeState } from './runtime/GhostRuntime.js';
import { ghostControlPointActive, ghostInstallApprovalToken } from '../../shared/ghost.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { hasPluginHostToolGroupApproval } from './taskCapability.js';
import { getToolResultRetention, type RetainedPayloadPoint, type ToolResultRetention } from './toolResultRetention.js';
import { runPluginHostToolCall } from '../mcp-integrations/hostToolCaller.js';
import { readRuntimePluginSettings } from '../maker-host/runtime-plugin-settings.js';
import { activeOwnerScopeKey } from '../appSessionState.js';

export type PluginHostToolGhost = Pick<
  InstalledGhost,
  'dir' | 'enabled' | 'approval' | 'manifest' | 'approvedControlPoints' | 'approvedGroupHostTools'
>;

export interface PluginHostToolPorts {
  getGhost(id: string): PluginHostToolGhost | null;
  owner(): DataOwnerPushStamp;
  createRuntime(
    server: string,
    caller: Extract<HostToolCaller, { kind: 'plugin' }>,
    revision?: string,
  ): HostToolRuntime | null;
  unavailableRuntimeError?: { errorCode: string; message: string };
  recordCall?(pluginId: string, server: string, tool: string): void;
  paceIdlePoll?(input: {
    pluginId: string;
    server: string;
    tool: string;
    argsJson: string;
    current: () => boolean;
  }): Promise<{ suppressInfoLog?: boolean }>;
  retainedToolResults?(): ToolResultRetention;
  isControlPointSelected?(sessionId: string, point: RetainedPayloadPoint, pluginId: string): boolean;
  modelRegistry?(): ModelRegistry | null;
  modelPriceOverrides?: PluginModelPriceOverrideSource;
  providerInfo?(query: GhostProviderInfoRequest): Promise<ProviderInfoReading | null>;
  isSharedGuestCaller?(pluginId: string, callId: string | undefined): boolean;
  sharedGuestInflight?: SharedGuestInflightTracker;
}

const fail = (errorCode: string, message?: string) => ({ isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, errorCode, ...(message ? { message } : {}) }) }] });
const SERVICE_GROUPS: Readonly<Record<string, GhostHostToolGroup>> = {
  cindy_browser: 'browser', cindy_computer: 'computer', cindy_ssh: 'ssh', cindy_docs: 'docs',
};
const LIFECYCLE_SERVER = 'lifecycle';
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_:-]{0,127}$/;

async function readRetainedOriginal(
  pluginId: string,
  ghost: PluginHostToolGhost,
  tool: string,
  args: Record<string, unknown>,
  ports: PluginHostToolPorts,
  current: () => boolean,
) {
  if (tool !== 'original') return fail('UNKNOWN_TOOL');
  const canReadToolResult = ghostControlPointActive(ghost, 'did-tool-result');
  const canReadModelRequest = ghostControlPointActive(ghost, 'will-model-request');
  if (!canReadToolResult && !canReadModelRequest) return fail('PERMISSION_DENIED');
  const { token, offset, limit } = args;
  if (typeof token !== 'string' || !/^[0-9a-f]{16}$/.test(token)) return fail('INVALID_PARAMS');
  const store = ports.retainedToolResults?.() ?? getToolResultRetention();
  const companion = store.companionReader(token);
  const retainedToken = companion?.token ?? token;
  const meta = store.meta(retainedToken);
  const currentOwnerId = activeOwnerScopeKey();
  if (meta) {
    if (meta.ownerId !== undefined && meta.ownerId !== currentOwnerId) {
      return { isError: false, content: [{ type: 'text' as const,
        text: JSON.stringify({ ok: true, text: '', nextOffset: null, chars: 0 }) }] };
    }
    const point: RetainedPayloadPoint = meta.point ?? 'did-tool-result';
    if (!ghostControlPointActive(ghost, point)) return fail('PERMISSION_DENIED');
    const isSelected = ports.isControlPointSelected
      ?? ((sessionId: string, controlPoint: RetainedPayloadPoint, id: string) =>
        (readRuntimePluginSettings(sessionId)?.[controlPoint] ?? []).some((target) => target.pluginId === id));
    if (companion) {
      if (companion.pluginId !== pluginId || !await companion.isCurrent().catch(() => false) || !current()
        || store.meta(retainedToken) !== meta || store.companionReader(token) !== companion) {
        return fail('PERMISSION_DENIED');
      }
    } else if (!isSelected(meta.sessionId, point, pluginId)) return fail('PERMISSION_DENIED');
  }
  const page = store.read(
    retainedToken,
    typeof offset === 'number' ? offset : undefined,
    typeof limit === 'number' ? limit : undefined,
    meta?.ownerId !== undefined ? currentOwnerId : undefined,
  );
  return { isError: false, content: [{ type: 'text' as const,
    text: JSON.stringify({ ok: true, text: page.text, nextOffset: page.nextOffset, chars: page.chars }) }] };
}

const MAX_HOST_TOOL_CALL_ID_LEN = 128;

export interface PendingGhostCallInfo {
  sessionId: string | null;
  sharedGuest: boolean;
}

export interface PendingGhostCallLookup {
  pendingCallInfoFor(ghostId: string, callId: string): PendingGhostCallInfo | null;
  pendingCallSessionIdFor(ghostId: string, callId: string): string | null;
  pendingCallSessionIdsFor(ghostId: string): readonly string[];
  hasPendingSharedGuestCallFor(ghostId: string, isGuestSession?: (sessionId: string) => boolean): boolean;
}

export interface PendingGhostNodeRpcLookup {
  hasPendingSharedGuestRpcFor(ghostId: string): boolean;
}

export interface PendingGhostHookLookup {
  hasPendingSharedGuestHookFor(ghostId: string, isGuestSession?: (sessionId: string) => boolean): boolean;
}

export interface PendingGhostBackgroundLookup {
  hasPendingSharedGuestWorkFor(ghostId: string): boolean;
}

export class SharedGuestInflightTracker implements PendingGhostBackgroundLookup {
  private readonly inflight = new Map<string, Set<{ ownerScopeKey: string }>>();

  constructor(private readonly deps: {
    getOwnerScopeKey(): string;
    isOwnerBoundaryPending?: () => boolean;
  }) {}

  track<T>(ghostId: string, sharedGuest: boolean, run: () => Promise<T> | T): Promise<T> {
    const token = sharedGuest && this.deps.isOwnerBoundaryPending?.() !== true
      ? { ownerScopeKey: this.deps.getOwnerScopeKey() }
      : null;
    if (token) {
      const active = this.inflight.get(ghostId) ?? new Set<{ ownerScopeKey: string }>();
      active.add(token);
      this.inflight.set(ghostId, active);
    }
    const release = () => {
      if (!token) return;
      const active = this.inflight.get(ghostId);
      active?.delete(token);
      if (active?.size === 0) this.inflight.delete(ghostId);
    };
    try {
      return Promise.resolve(run()).finally(release);
    } catch (error) {
      release();
      return Promise.reject(error);
    }
  }

  hasPendingSharedGuestWorkFor(ghostId: string): boolean {
    if (this.deps.isOwnerBoundaryPending?.() === true) return false;
    const ownerScopeKey = this.deps.getOwnerScopeKey();
    const active = this.inflight.get(ghostId);
    if (!active) return false;
    for (const token of [...active]) {
      if (token.ownerScopeKey === ownerScopeKey) return true;
      active.delete(token);
    }
    if (active.size === 0) this.inflight.delete(ghostId);
    return false;
  }
}

export class RuntimeGuestTaintTracker<Scope> {
  private readonly states = new Map<string, GhostRuntimeState>();
  private readonly generations = new Map<string, number>();
  private readonly accepted = new Map<string, { scope: Scope; runtimeGen: number }>();
  private readonly pending = new Map<string, Map<symbol, { scope: Scope; runtimeGen: number }>>();

  constructor(private readonly isScopeUsable: (scope: Scope) => boolean) {}

  onRuntimeState(ghostId: string, state: GhostRuntimeState): void {
    const prev = this.states.get(ghostId);
    this.states.set(ghostId, state);
    if (state === 'off' || state === 'crashed' || state === 'fused') {
      this.accepted.delete(ghostId);
      this.pending.delete(ghostId);
      if (prev !== state) {
        this.generations.set(ghostId, (this.generations.get(ghostId) ?? 0) + 1);
      }
    } else if (state === 'starting' && (prev === undefined || prev === 'off' || prev === 'crashed' || prev === 'fused')) {
      this.accepted.delete(ghostId);
      this.pending.delete(ghostId);
      this.generations.set(ghostId, (this.generations.get(ghostId) ?? 0) + 1);
    }
  }

  generationOf(ghostId: string): number {
    return this.generations.get(ghostId) ?? 0;
  }

  hasTaint(ghostId: string): boolean {
    const currentGen = this.generations.get(ghostId) ?? 0;
    const accepted = this.accepted.get(ghostId);
    if (accepted) {
      if (accepted.runtimeGen === currentGen && this.isScopeUsable(accepted.scope)) return true;
      this.accepted.delete(ghostId);
    }
    const inflight = this.pending.get(ghostId);
    if (inflight) {
      for (const [token, info] of inflight) {
        if (info.runtimeGen === currentGen && this.isScopeUsable(info.scope)) return true;
        inflight.delete(token);
      }
      if (inflight.size === 0) this.pending.delete(ghostId);
    }
    return false;
  }

  dispatch<T extends boolean | Promise<boolean> | void>(
    ghostId: string,
    guestScope: { scope: Scope } | null,
    send: () => T,
  ): void {
    const state = this.states.get(ghostId);
    const runtimeStopped = state === 'off' || state === 'crashed' || state === 'fused';
    const runtimeGen = this.generations.get(ghostId) ?? 0;
    const existing = this.accepted.get(ghostId);
    const alreadyAccepted = existing !== undefined
      && existing.runtimeGen === runtimeGen
      && this.isScopeUsable(existing.scope);
    let token: symbol | null = null;
    if (guestScope && !runtimeStopped && !alreadyAccepted && this.isScopeUsable(guestScope.scope)) {
      token = Symbol('guest-event');
      const inflight = this.pending.get(ghostId) ?? new Map<symbol, { scope: Scope; runtimeGen: number }>();
      inflight.set(token, { scope: guestScope.scope, runtimeGen });
      this.pending.set(ghostId, inflight);
    }
    const dropPending = () => {
      if (!token) return;
      const inflight = this.pending.get(ghostId);
      if (inflight?.delete(token) && inflight.size === 0) {
        this.pending.delete(ghostId);
      }
    };
    const promoteAccepted = () => {
      if (!token || !guestScope) return;
      dropPending();
      const latestState = this.states.get(ghostId);
      if (latestState === 'off' || latestState === 'crashed' || latestState === 'fused') return;
      if ((this.generations.get(ghostId) ?? 0) !== runtimeGen) return;
      if (!this.isScopeUsable(guestScope.scope)) return;
      this.accepted.set(ghostId, { scope: guestScope.scope, runtimeGen });
    };
    let delivery: T;
    try {
      delivery = send();
    } catch (error) {
      dropPending();
      throw error;
    }
    if (delivery === false) {
      dropPending();
    } else if (delivery && typeof (delivery as Promise<boolean>).then === 'function') {
      void (delivery as Promise<boolean>).then(
        (accepted) => {
          if (accepted === false) dropPending();
          else promoteAccepted();
        },
        () => {
          promoteAccepted();
        },
      );
    } else {
      promoteAccepted();
    }
  }

  delete(ghostId: string): void {
    this.accepted.delete(ghostId);
    this.pending.delete(ghostId);
  }

  clear(): void {
    this.accepted.clear();
    this.pending.clear();
    this.states.clear();
    this.generations.clear();
  }
}

export function composePendingGhostCallLookup(
  dispatcher: PendingGhostCallLookup | null | undefined,
  nodeBroker: PendingGhostNodeRpcLookup | null | undefined,
  hookGateway?: PendingGhostHookLookup | null | undefined,
  backgroundLookups?: readonly (PendingGhostBackgroundLookup | null | undefined)[],
): PendingGhostCallLookup | null {
  const activeBackground = backgroundLookups?.filter((item): item is PendingGhostBackgroundLookup => Boolean(item)) ?? [];
  if (!dispatcher && !nodeBroker && !hookGateway && activeBackground.length === 0) return null;
  return {
    pendingCallInfoFor: (id, cid) => dispatcher?.pendingCallInfoFor(id, cid) ?? null,
    pendingCallSessionIdFor: (id, cid) => dispatcher?.pendingCallSessionIdFor(id, cid) ?? null,
    pendingCallSessionIdsFor: (id) => dispatcher?.pendingCallSessionIdsFor(id) ?? [],
    hasPendingSharedGuestCallFor: (id, isGuestSession) =>
      (dispatcher?.hasPendingSharedGuestCallFor(id, isGuestSession) ?? false)
      || (nodeBroker?.hasPendingSharedGuestRpcFor(id) ?? false)
      || (hookGateway?.hasPendingSharedGuestHookFor(id, isGuestSession) ?? false)
      || activeBackground.some(
        lookup => typeof lookup.hasPendingSharedGuestWorkFor === 'function' && lookup.hasPendingSharedGuestWorkFor(id) === true,
      ),
  };
}

export function resolvePendingGhostCallSessionIds(
  pluginId: string,
  callId: string | undefined,
  ports: Pick<PendingGhostCallLookup, 'pendingCallSessionIdFor' | 'pendingCallSessionIdsFor'> & {
    hasActiveUserGesture?(ghostId: string): boolean;
    isSessionCardActionBusy?(sessionId: string): boolean;
  },
): string[] {
  if (callId !== undefined) {
    const sessionId = ports.pendingCallSessionIdFor(pluginId, callId);
    return sessionId ? [sessionId] : [];
  }
  if (ports.hasActiveUserGesture?.(pluginId)) return [];
  return ports.pendingCallSessionIdsFor(pluginId).filter(
    (sessionId) => !ports.isSessionCardActionBusy?.(sessionId),
  );
}

export function isPluginHostToolSharedGuestCaller(
  pluginId: string,
  callId: string | undefined,
  lookup: PendingGhostCallLookup | null | undefined,
  isGuestSession: (sessionId: string) => boolean,
): boolean {
  if (callId !== undefined) {
    const info = lookup?.pendingCallInfoFor(pluginId, callId) ?? null;
    if (!info) return true;
    if (info.sharedGuest) return true;
    return info.sessionId ? isGuestSession(info.sessionId) : false;
  }
  if (!lookup) return false;
  if (lookup.hasPendingSharedGuestCallFor(pluginId, isGuestSession)) return true;
  return lookup.pendingCallSessionIdsFor(pluginId).some(sessionId => isGuestSession(sessionId));
}

export async function handlePluginHostToolRequest(id: string, payload: unknown, pageCurrent: () => boolean, ports: PluginHostToolPorts) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('INVALID_PARAMS');
  const raw = payload as Partial<GhostPipeHostToolRequest>;
  const lifecycleCall = raw.server === LIFECYCLE_SERVER;
  const modelPricesCall = raw.server === MODEL_PRICES_SERVER;
  const providerInfoCall = raw.server === GHOST_PROVIDER_INFO_SERVER;
  if (raw.type !== 'host-tool-request' || typeof raw.server !== 'string' || typeof raw.tool !== 'string'
    || ((!lifecycleCall && !modelPricesCall) && !TOOL_NAME_PATTERN.test(raw.tool))
    || !raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args)
    || (raw.callId !== undefined && (typeof raw.callId !== 'string' || raw.callId.length === 0 || raw.callId.length > MAX_HOST_TOOL_CALL_ID_LEN))) return fail('INVALID_PARAMS');
  const callId = raw.callId;
  if (raw.server !== 'cindy_helper' && raw.server !== 'cindy_scheduler' && !lifecycleCall && !modelPricesCall && !providerInfoCall && !Object.hasOwn(SERVICE_GROUPS, raw.server ?? '')) return fail('PERMISSION_DENIED');
  const server = raw.server, tool = raw.tool;
  let args: Record<string, unknown>;
  try { args = JSON.parse(JSON.stringify(raw.args)); } catch { return fail('INVALID_PARAMS'); }
  const argsJson = JSON.stringify(args);
  const owner = ports.owner();
  if (!pageCurrent()) return fail('PERMISSION_DENIED');
  const ghost = ports.getGhost(id);
  const installDir = ghost?.dir;
  const revision = ghostInstallApprovalToken(ghost?.approval);
  const isOwnerCurrent = () => {
    const activeOwner = ports.owner();
    return activeOwner.dataOwnerId === owner.dataOwnerId && activeOwner.ownerGeneration === owner.ownerGeneration;
  };
  const isMatchingGhost = (latest: PluginHostToolGhost | null | undefined, requiredGroup?: GhostHostToolGroup) =>
    latest?.enabled === true && latest.approval.state === 'approved' &&
    latest.dir === installDir && ghostInstallApprovalToken(latest.approval) === revision &&
    (requiredGroup === undefined || hasPluginHostToolGroupApproval(latest, requiredGroup));
  const installationCurrent = (requiredGroup?: GhostHostToolGroup) => {
    if (!isOwnerCurrent()) return false;
    const latest = ports.getGhost(id);
    return isMatchingGhost(latest, requiredGroup) && isOwnerCurrent();
  };
  const current = () => pageCurrent() && installationCurrent();
  const sleepCurrent = () => pageCurrent() && isOwnerCurrent();
  if (!ghost || !isMatchingGhost(ghost) || !pageCurrent() || !isOwnerCurrent()) return fail('PERMISSION_DENIED');
  const initialSharedGuest = ports.isSharedGuestCaller?.(id, callId) === true;
  const execute = async () => {
    if (server === LIFECYCLE_SERVER) return readRetainedOriginal(id, ghost, tool, args, ports, current);
    if (server === MODEL_PRICES_SERVER) {
      if (tool !== 'quote') return fail('UNKNOWN_TOOL');
      const at = new Date().toISOString();
      const overrideSource = hasPluginHostToolGroupApproval(ghost, 'usage') ? ports.modelPriceOverrides : undefined;
      const snapshot = resolvePluginModelPrices(args.models, ports.modelRegistry?.() ?? null, at, overrideSource);
      if (!snapshot.ok) return fail('INVALID_PARAMS', snapshot.error);
      return { content: [{ type: 'text' as const, text: JSON.stringify(snapshot.snapshot) }] };
    }
    if (providerInfoCall) {
      const authorized = () => pageCurrent() && installationCurrent('usage');
      if (!authorized()) return fail('PERMISSION_DENIED');
      if (tool !== GHOST_PROVIDER_INFO_TOOL) return fail('UNKNOWN_TOOL');
      const query = parseGhostProviderInfoRequest(args);
      if (!query) return fail('INVALID_PARAMS');
      if (!ports.providerInfo) return fail('HOST_NOT_READY');
      try {
        const reading = await ports.providerInfo(query);
        if (!authorized()) return fail('PERMISSION_DENIED');
        if (!reading) return fail('NOT_FOUND');
        const snapshot = projectProviderInfo(query, reading, new Date().toISOString());
        return { content: [{ type: 'text' as const, text: JSON.stringify(snapshot) }] };
      } catch (error) {
        return fail(!authorized() || (error instanceof Error && error.message === 'PERMISSION_DENIED')
          ? 'PERMISSION_DENIED' : 'HOST_TOOL_FAILED');
      }
    }
    const serviceGroup = SERVICE_GROUPS[server];
    if (serviceGroup && !hasPluginHostToolGroupApproval(ghost, serviceGroup)) return fail('PERMISSION_DENIED');
    const caller = { kind: 'plugin' as const, pluginId: id, ...owner };
    const runtime = ports.createRuntime(server, caller, revision);
    if (!runtime) return fail(ports.unavailableRuntimeError?.errorCode ?? 'HOST_NOT_READY', ports.unavailableRuntimeError?.message);
    let closeStarted = false;
    try {
      const definition = runtime.describe(tool);
      const group = SERVICE_GROUPS[server] ?? resolveHostToolGroupForTool(server, definition);
      if (!definition || !group) return fail('PERMISSION_DENIED');
      const authorized = () => pageCurrent() && installationCurrent(group);
      if (!hasPluginHostToolGroupApproval(ghost, group) || !pageCurrent() || !isOwnerCurrent()) return fail('PERMISSION_DENIED');
      const assertCurrent = () => { if (!authorized()) throw new Error('PERMISSION_DENIED'); };
      const assertDeliveryCurrent = () => {
        if (!installationCurrent(group)) throw new Error('PERMISSION_DENIED');
      };
      let pollControl: Awaited<ReturnType<NonNullable<PluginHostToolPorts['paceIdlePoll']>>> | undefined;
      if (ports.paceIdlePoll) {
        pollControl = await ports.paceIdlePoll({ pluginId: id, server, tool: definition.name, argsJson, current: sleepCurrent });
        assertCurrent();
      }
      const result = await runPluginHostToolCall({
        caller, server, tool: definition.name, argsJson,
        ...(callId !== undefined ? { callId } : {}),
        ...(initialSharedGuest ? { sharedGuest: true as const } : {}),
        assertCurrent, assertDeliveryCurrent,
      }, () => runtime.call(definition.name, args), { preVerified: true, skipPostCheck: true });
      closeStarted = true;
      await runtime.close();
      assertCurrent();
      if (!pollControl?.suppressInfoLog) ports.recordCall?.(id, server, definition.name);
      return result;
    } catch (error) {
      return fail((error instanceof Error && error.message === 'PERMISSION_DENIED') || !current()
        ? 'PERMISSION_DENIED' : error instanceof Error && error.message === 'UNSUPPORTED_CAPABILITY'
          ? 'UNSUPPORTED_CAPABILITY' : 'HOST_TOOL_FAILED');
    } finally {
      if (!closeStarted) await runtime.close();
    }
  };
  return ports.sharedGuestInflight
    ? ports.sharedGuestInflight.track(id, initialSharedGuest, execute)
    : execute();
}
