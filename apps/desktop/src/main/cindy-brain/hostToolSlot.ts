import { declaredGhostHostToolGroups, GHOST_HOST_TOOL_GROUPS, type GhostHostToolGroup } from '@cindy/plugin-protocol';
import { GHOST_PROVIDER_INFO_SERVER, GHOST_PROVIDER_INFO_TOOL, parseGhostProviderInfoRequest,
  type GhostProviderInfoRequest } from '@cindy/plugin-protocol';
import { projectProviderInfo, type ProviderInfoReading } from './providerInfoSlot.js';
import type { ModelRegistry } from '@cindy/model-providers';
import { MODEL_PRICES_SERVER, resolvePluginModelPrices, type PluginModelPriceOverrideSource } from './modelPricesSlot.js';
import type { HostToolCaller, HostToolRuntime, XdtHelperToolResult } from '@cindy/mcps';
import type { PollDecision } from './hostToolPollGuard.js';
import type { GhostPipeHostToolRequest, InstalledGhost } from '../../shared/ghost.js';
import { ghostControlPointActive, ghostInstallApprovalToken } from '../../shared/ghost.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { hasPluginHostToolGroupApproval } from './taskCapability.js';
import {
  getToolResultRetention,
  isCompanionGrantCurrent,
  RETAINED_VERIFY_MAX_CHECKS,
  RETAINED_VERIFY_MAX_UNCACHED_BYTES,
  type CompanionReader,
  type RetainedPayloadPoint,
  type RetainedToolResult,
  type RetainedVerifyResult,
  type ToolResultRetention,
} from './toolResultRetention.js';
import { runPluginHostToolCall } from '../mcp-integrations/hostToolCaller.js';
import { readRuntimePluginSettings } from '../maker-host/runtime-plugin-settings.js';
import { activeOwnerScopeKey } from '../appSessionState.js';

export type PluginHostToolGhost = Pick<
  InstalledGhost,
  'dir' | 'enabled' | 'approval' | 'manifest' | 'approvedControlPoints'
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
  onActionAdmitted?(id: string): void;
  recordCall?(pluginId: string, server: string, tool: string): void;
  paceIdlePoll?(input: {
    pluginId: string;
    server: string;
    tool: string;
    argsJson: string;
    current: () => boolean;
  }): Promise<Partial<PollDecision>>;
  retainedToolResults?(): ToolResultRetention;
  isControlPointSelected?(sessionId: string, point: RetainedPayloadPoint, pluginId: string): boolean;
  modelRegistry?(): ModelRegistry | null;
  modelPriceOverrides?: PluginModelPriceOverrideSource;
  providerInfo?(query: GhostProviderInfoRequest): Promise<ProviderInfoReading | null>;
}

const fail = (errorCode: string, message?: string) => ({ isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, errorCode, ...(message ? { message } : {}) }) }] });

function isSchemaValidationFailure(result: XdtHelperToolResult, tool: string): boolean {
  if (result.isError !== true) return false;
  const block = result.content[0];
  if (block?.type !== 'text') return false;
  try {
    const payload = JSON.parse(block.text);
    return payload?.ok === false && payload.errorCode === 'INVALID_ARGS' && payload.data?.tool === tool
      && Array.isArray(payload.data.validation_errors) && payload.data.validation_errors.length > 0;
  } catch {
    return false;
  }
}

const SERVICE_GROUPS: Readonly<Record<string, GhostHostToolGroup>> = {
  cindy_browser: 'browser', cindy_computer: 'computer', cindy_ssh: 'ssh', cindy_docs: 'docs',
};
const LIFECYCLE_SERVER = 'lifecycle';
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_:-]{0,127}$/;
const RETAINED_TOKEN_RE = /^[0-9a-f]{16}$/;
const RETAINED_SHA256_RE = /^[0-9a-f]{64}$/;
const EMPTY_PAGE = { ok: true as const, text: '', nextOffset: null, chars: 0 };

type RetainedAccess = {
  companion?: CompanionReader;
  current(): boolean;
  meta: RetainedToolResult;
  ownerId: string | undefined;
  ownerScope: string;
  point: RetainedPayloadPoint;
  retainedToken: string;
};

type RetainedAccessLookup = (token: string) => RetainedAccess | 'unavailable';

function resolveRetainedAccess(
  pluginId: string,
  ghost: PluginHostToolGhost,
  store: ToolResultRetention,
  isSelected: NonNullable<PluginHostToolPorts['isControlPointSelected']>,
  token: string,
): RetainedAccess | 'unavailable' {
  const companion = store.companionReader(token);
  const retainedToken = companion?.token ?? token;
  const meta = store.meta(retainedToken);
  const ownerScope = activeOwnerScopeKey();
  if (!meta || (meta.ownerId !== undefined && meta.ownerId !== ownerScope)) return 'unavailable';
  const point: RetainedPayloadPoint = meta.point ?? 'did-tool-result';
  if (!ghostControlPointActive(ghost, point)) throw new Error('PERMISSION_DENIED');
  if (companion) {
    if (companion.pluginId !== pluginId) throw new Error('PERMISSION_DENIED');
  } else if (!isSelected(meta.sessionId, point, pluginId)) {
    throw new Error('PERMISSION_DENIED');
  }
  return {
    companion,
    current: () => store.meta(retainedToken) === meta && store.companionReader(token) === companion,
    meta,
    ownerId: meta.ownerId !== undefined ? ownerScope : undefined,
    ownerScope,
    point,
    retainedToken,
  };
}

function createRetainedAccessLookup(
  pluginId: string,
  ghost: PluginHostToolGhost,
  store: ToolResultRetention,
  ports: PluginHostToolPorts,
): RetainedAccessLookup {
  const isSelected =
    ports.isControlPointSelected ??
    ((sessionId: string, controlPoint: RetainedPayloadPoint, id: string) =>
      (readRuntimePluginSettings(sessionId)?.[controlPoint] ?? []).some((target) => target.pluginId === id));
  return (token) => resolveRetainedAccess(pluginId, ghost, store, isSelected, token);
}

function sameRetainedAccess(before: RetainedAccess, after: RetainedAccess | 'unavailable'): boolean {
  return (
    after !== 'unavailable' &&
    after.companion === before.companion &&
    after.meta === before.meta &&
    after.ownerId === before.ownerId &&
    after.ownerScope === before.ownerScope &&
    after.point === before.point &&
    after.retainedToken === before.retainedToken &&
    after.current() &&
    isCompanionGrantCurrent(after.companion)
  );
}

async function confirmRetainedCompanion(isCurrent: CompanionReader['isCurrent']): Promise<boolean> {
  try {
    return await isCurrent();
  } catch {
    return false;
  }
}

function parseRetainedVerifyChecks(raw: unknown): Array<{ token: string; sha256: string }> | null {
  if (!Array.isArray(raw) || raw.length === 0 || raw.length > RETAINED_VERIFY_MAX_CHECKS) return null;
  const checks: Array<{ token: string; sha256: string }> = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
    const { token, sha256 } = item as { token?: unknown; sha256?: unknown };
    if (typeof token !== 'string' || !RETAINED_TOKEN_RE.test(token)) return null;
    if (typeof sha256 !== 'string' || !RETAINED_SHA256_RE.test(sha256)) return null;
    checks.push({ token, sha256 });
  }
  return checks;
}

async function verifyRetainedOriginals(
  pluginId: string,
  ghost: PluginHostToolGhost,
  args: Record<string, unknown>,
  ports: PluginHostToolPorts,
  current: () => boolean,
) {
  const canReadToolResult = ghostControlPointActive(ghost, 'did-tool-result');
  const canReadModelRequest = ghostControlPointActive(ghost, 'will-model-request');
  if (!canReadToolResult && !canReadModelRequest) return fail('PERMISSION_DENIED');
  const checks = parseRetainedVerifyChecks(args.checks);
  if (!checks) return fail('INVALID_PARAMS');
  const store = ports.retainedToolResults?.() ?? getToolResultRetention();
  const lookup = createRetainedAccessLookup(pluginId, ghost, store, ports);
  const resolved: Array<{ token: string; sha256: string; access: RetainedAccess | 'unavailable' }> = [];
  for (const check of checks) {
    try {
      resolved.push({ token: check.token, sha256: check.sha256, access: lookup(check.token) });
    } catch (error) {
      return fail(error instanceof Error ? error.message : 'PERMISSION_DENIED');
    }
  }
  const companions = new Set<CompanionReader['isCurrent']>();
  for (const item of resolved) {
    if (item.access !== 'unavailable' && item.access.companion) companions.add(item.access.companion.isCurrent);
  }
  if (companions.size > 1) return fail('PERMISSION_DENIED');
  const companionCheck = companions.values().next().value as CompanionReader['isCurrent'] | undefined;
  if (companionCheck && !(await confirmRetainedCompanion(companionCheck))) return fail('PERMISSION_DENIED');
  if (!current()) return fail('PERMISSION_DENIED');
  const budget = { uncachedBytes: 0, maxUncachedBytes: RETAINED_VERIFY_MAX_UNCACHED_BYTES };
  const results: Array<{ token: string } & RetainedVerifyResult> = [];
  for (const item of resolved) {
    if (item.access === 'unavailable') {
      results.push({ token: item.token, status: 'unavailable', chars: 0 });
      continue;
    }
    let after: RetainedAccess | 'unavailable';
    try {
      after = lookup(item.token);
    } catch {
      return fail('PERMISSION_DENIED');
    }
    if (after === 'unavailable' || !sameRetainedAccess(item.access, after)) return fail('PERMISSION_DENIED');
    results.push({ token: item.token, ...store.verify(after.retainedToken, item.sha256, after.ownerId, budget) });
  }
  return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify({ ok: true, results }) }] };
}

async function handleLifecycleTool(
  pluginId: string,
  ghost: PluginHostToolGhost,
  tool: string,
  args: Record<string, unknown>,
  ports: PluginHostToolPorts,
  current: () => boolean,
) {
  if (tool === 'verify') return verifyRetainedOriginals(pluginId, ghost, args, ports, current);
  if (tool !== 'original') return fail('UNKNOWN_TOOL');
  const canReadToolResult = ghostControlPointActive(ghost, 'did-tool-result');
  const canReadModelRequest = ghostControlPointActive(ghost, 'will-model-request');
  if (!canReadToolResult && !canReadModelRequest) return fail('PERMISSION_DENIED');
  const { token, offset, limit } = args;
  if (typeof token !== 'string' || !RETAINED_TOKEN_RE.test(token)) return fail('INVALID_PARAMS');
  const store = ports.retainedToolResults?.() ?? getToolResultRetention();
  const lookup = createRetainedAccessLookup(pluginId, ghost, store, ports);
  let before: RetainedAccess | 'unavailable';
  try {
    before = lookup(token);
  } catch (error) {
    return fail(error instanceof Error ? error.message : 'PERMISSION_DENIED');
  }
  if (before !== 'unavailable' && before.companion) {
    if (!(await confirmRetainedCompanion(before.companion.isCurrent)) || !current()) return fail('PERMISSION_DENIED');
    let after: RetainedAccess | 'unavailable';
    try {
      after = lookup(token);
    } catch {
      return fail('PERMISSION_DENIED');
    }
    if (!sameRetainedAccess(before, after)) return fail('PERMISSION_DENIED');
  }
  if (before === 'unavailable') return { isError: false, content: [{ type: 'text' as const, text: JSON.stringify(EMPTY_PAGE) }] };
  const page = store.read(
    before.retainedToken,
    typeof offset === 'number' ? offset : undefined,
    typeof limit === 'number' ? limit : undefined,
    before.ownerId,
  );
  return { isError: false, content: [{ type: 'text' as const,
    text: JSON.stringify({ ok: true, text: page.text, nextOffset: page.nextOffset, chars: page.chars }) }] };
}

const MAX_HOST_TOOL_CALL_ID_LEN = 128;

export function resolvePendingGhostCallSessionIds(
  pluginId: string,
  callId: string | undefined,
  ports: {
    pendingCallSessionIdFor(ghostId: string, callId: string): string | null;
    pendingCallSessionIdsFor(ghostId: string): readonly string[];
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
  if (server === LIFECYCLE_SERVER) return handleLifecycleTool(id, ghost, tool, args, ports, current);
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
  if (serviceGroup && !declaredGhostHostToolGroups(ghost.manifest).includes(serviceGroup)) return fail('PERMISSION_DENIED');
  const caller = { kind: 'plugin' as const, pluginId: id, ...owner };
  const runtime = ports.createRuntime(server, caller, revision);
  if (!runtime) return fail(ports.unavailableRuntimeError?.errorCode ?? 'HOST_NOT_READY', ports.unavailableRuntimeError?.message);
  let closeStarted = false;
  try {
    const definition = runtime.describe(tool);
    const group = SERVICE_GROUPS[server] ?? GHOST_HOST_TOOL_GROUPS.find(item => item === definition?.category);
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
    const result = pollControl?.rejectInvalidArgs ? fail('INVALID_ARGS') : await runPluginHostToolCall({
      caller, server, tool: definition.name, argsJson,
      ...(callId !== undefined ? { callId } : {}),
      assertCurrent, assertDeliveryCurrent, onActionAdmitted: ports.onActionAdmitted,
    }, () => runtime.call(definition.name, args), { preVerified: true, skipPostCheck: true });
    closeStarted = true;
    await runtime.close();
    assertCurrent();
    pollControl?.recordResult?.(isSchemaValidationFailure(result, definition.name));
    if (!pollControl?.suppressInfoLog) ports.recordCall?.(id, server, definition.name);
    return result;
  } catch (error) {
    return fail((error instanceof Error && error.message === 'PERMISSION_DENIED') || !current()
      ? 'PERMISSION_DENIED' : error instanceof Error && error.message === 'UNSUPPORTED_CAPABILITY'
        ? 'UNSUPPORTED_CAPABILITY' : 'HOST_TOOL_FAILED');
  } finally {
    if (!closeStarted) await runtime.close();
  }
}
