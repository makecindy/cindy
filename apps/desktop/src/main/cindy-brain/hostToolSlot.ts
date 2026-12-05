import { declaredGhostHostToolGroups, GHOST_HOST_TOOL_GROUPS, type GhostHostToolGroup } from '@cindy/plugin-protocol';
import type { ModelRegistry } from '@cindy/model-providers';
import { MODEL_PRICES_SERVER, resolvePluginModelPrices } from './modelPricesSlot.js';
import type { HostToolCaller, HostToolRuntime } from '@cindy/mcps';
import type { GhostPipeHostToolRequest, InstalledGhost } from '../../shared/ghost.js';
import { ghostControlPointActive, ghostInstallApprovalToken } from '../../shared/ghost.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { hasPluginHostToolGroupApproval } from './taskCapability.js';
import { getToolResultRetention, type RetainedPayloadPoint, type ToolResultRetention } from './toolResultRetention.js';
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
  /** A headless host may lack the service entirely rather than be starting it. */
  unavailableRuntimeError?: { errorCode: string; message: string };
  recordCall?(pluginId: string, server: string, tool: string): void;
  /** Optional host-side pacing for repetitive background idle polling of read-only tools. */
  paceIdlePoll?(input: {
    pluginId: string;
    server: string;
    tool: string;
    argsJson: string;
    current: () => boolean;
  }): Promise<{ suppressInfoLog?: boolean }>;
  /** Oversized payloads in Host custody; defaults to the process-local store. */
  retainedToolResults?(): ToolResultRetention;
  /** Check whether `pluginId` is still selected for `point` on `sessionId`; defaults to task runtime settings. */
  isControlPointSelected?(sessionId: string, point: RetainedPayloadPoint, pluginId: string): boolean;
  /** Injection point for `model-prices` tests; defaults to the live public model registry. */
  modelRegistry?(): ModelRegistry | null;
}

const fail = (errorCode: string, message?: string) => ({ isError: true, content: [{ type: 'text' as const, text: JSON.stringify({ ok: false, errorCode, ...(message ? { message } : {}) }) }] });
const SERVICE_GROUPS: Readonly<Record<string, GhostHostToolGroup>> = {
  cindy_browser: 'browser', cindy_computer: 'computer', cindy_ssh: 'ssh', cindy_docs: 'docs',
};
const LIFECYCLE_SERVER = 'lifecycle';
const TOOL_NAME_PATTERN = /^[a-z][a-z0-9_:-]{0,127}$/;

/**
 * Paged readback of an oversized control-point payload (`did-tool-result` or
 * `will-model-request`) held in Host custody.
 *
 * Authorization requires all three:
 * 1. The plugin holds an active install approval for the producing control point;
 * 2. The retained entry belongs to the current account owner scope;
 * 3. The task currently has this plugin selected for that control point.
 *
 * Unknown, evicted, cross-owner, or out-of-range handles return an empty page with
 * `nextOffset: null` without leaking handle existence across accounts.
 */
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

/**
 * Resolve the host-verified session ID(s) that may be exempted from abort when a
 * plugin invokes `cindy_scheduler:schedule_delete` / `schedule_pause`.
 *
 * - When `callId` is present on the request, bind strictly to that single live
 *   in-flight tool call for `pluginId` (no fallback if unknown/settled/foreign).
 * - When `callId` is omitted (existing installed plugins such as `xd-feishu` and
 *   `cindy-github`), refuse exemption during a fresh host-observed panel gesture
 *   and exclude any session currently executing a manual `card-action`.
 */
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

/** Both logic pages and Node workers enter here with a Host-verified installation identity. */
export async function handlePluginHostToolRequest(id: string, payload: unknown, pageCurrent: () => boolean, ports: PluginHostToolPorts) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return fail('INVALID_PARAMS');
  const raw = payload as Partial<GhostPipeHostToolRequest>;
  // Two built-in shapes: host.call('lifecycle', 'original', { token, offset, limit }) and
  // host.call('model-prices', 'quote', { models }).
  const lifecycleCall = raw.server === LIFECYCLE_SERVER;
  const modelPricesCall = raw.server === MODEL_PRICES_SERVER;
  if (raw.type !== 'host-tool-request' || typeof raw.server !== 'string' || typeof raw.tool !== 'string'
    || ((!lifecycleCall && !modelPricesCall) && !TOOL_NAME_PATTERN.test(raw.tool))
    || !raw.args || typeof raw.args !== 'object' || Array.isArray(raw.args)
    || (raw.callId !== undefined && (typeof raw.callId !== 'string' || raw.callId.length === 0 || raw.callId.length > MAX_HOST_TOOL_CALL_ID_LEN))) return fail('INVALID_PARAMS');
  const callId = raw.callId;
  // Plugin management, owner input, app updates and feedback are outside this entry.
  if (raw.server !== 'cindy_helper' && raw.server !== 'cindy_scheduler' && !lifecycleCall && !modelPricesCall && !Object.hasOwn(SERVICE_GROUPS, raw.server ?? '')) return fail('PERMISSION_DENIED');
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
  // Pure in-memory liveness check for sleep cancellation (zero getGhost disk I/O during 250ms ticks).
  const sleepCurrent = () => pageCurrent() && isOwnerCurrent();
  if (!ghost || !isMatchingGhost(ghost) || !pageCurrent() || !isOwnerCurrent()) return fail('PERMISSION_DENIED');
  if (server === LIFECYCLE_SERVER) return readRetainedOriginal(id, ghost, tool, args, ports, current);
  if (server === MODEL_PRICES_SERVER) {
    if (tool !== 'quote') return fail('UNKNOWN_TOOL');
    const at = new Date().toISOString();
    const snapshot = resolvePluginModelPrices(args.models, ports.modelRegistry?.() ?? null, at);
    if (!snapshot.ok) return fail('INVALID_PARAMS', snapshot.error);
    return { content: [{ type: 'text' as const, text: JSON.stringify(snapshot.snapshot) }] };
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
      // `paceIdlePoll` is an async boundary; re-verify from disk before entering `runPluginHostToolCall`.
      assertCurrent();
    }
    const result = await runPluginHostToolCall({
      caller, server, tool: definition.name, argsJson,
      ...(callId !== undefined ? { callId } : {}),
      assertCurrent, assertDeliveryCurrent,
    }, () => runtime.call(definition.name, args), { preVerified: true, skipPostCheck: true });
    closeStarted = true;
    await runtime.close();
    // Cleanup is an async boundary too; old-owner data must not escape it.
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
}
