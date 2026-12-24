import { isScopedPeer } from '@cindy/device-link';
import { MAX_AUTO_REVIEW_ACTION_TEXT_CHARS, type AutoReviewDelegate, type AutoReviewRequest, type Session } from '@cindy/maker-core';
import type { OrcaMcpDeps } from '@cindy/mcps';
import type { BindOrcaCatalogTarget } from '../device-link/orcaCatalogAuthority.js';

type CatalogLookups = Pick<OrcaMcpDeps, 'getWorkspaceInfo' | 'listAvailableModels'>;
type ReviewResolver = NonNullable<AutoReviewDelegate['prepareRequest']>;
type ModelQuery = Parameters<CatalogLookups['listAvailableModels']>[0];
type ModelCatalog = Extract<Awaited<ReturnType<CatalogLookups['listAvailableModels']>>, { ok: true }>;
type AgentKind = Exclude<NonNullable<ModelQuery['agent']>, 'acp'>;
type IsCurrent = () => boolean;

const AGENTS: readonly AgentKind[] = ['codex', 'claude-code', 'pi'];
const MAX_CATALOGS_PER_INPUT = 32;
const MAX_ROUTES_PER_CATALOG = 512;
const CREATE_WORKER_ACTION_PREFIXES = [
  '{"toolName":"mcp__cindy_orca__create_worker",',
  '{"toolName":"mcp__cindy_orca__call_tool",',
  '{"toolName":"mcp:cindy_orca:call_tool",',
  '{"toolName":"mcp:cindy_orca",',
] as const;
const SEND_TO_WORKER_ACTION_PREFIXES = [
  '{"toolName":"mcp__cindy_orca__send_to_worker",',
  '{"toolName":"mcp:cindy_orca:send_to_worker",',
  '{"toolName":"mcp__cindy_orca__call_tool",',
  '{"toolName":"mcp:cindy_orca:call_tool",',
  '{"toolName":"mcp:cindy_orca",',
] as const;
const SEND_TO_WORKER_TOOL_NAMES: ReadonlySet<string> = new Set([
  'mcp__cindy_orca__send_to_worker',
  'mcp:cindy_orca:send_to_worker',
]);
const MAX_TARGET_REF_CHARS = 256;

export type VerifiedOrcaWorkerTarget = NonNullable<AutoReviewRequest['verifiedOrcaWorkerTarget']>;

export interface OrcaWorkerApprovalInput<TOwner extends object = object> {
  owner: TOwner;
  session: object;
  clientId: string;
  turnGeneration: number;
  permissionGeneration: number;
  planGeneration: number;
}

export function readOrcaWorkerApprovalInput<TOwner extends object>(
  owner: TOwner | null | undefined,
  session: Pick<Session, 'isTurnRunning' | 'getTurnGeneration' | 'stablePermissionModeState' | 'stablePlanModeState'> | null | undefined,
  accepted: { clientId: string } | null | undefined,
  activeIds: readonly string[],
): OrcaWorkerApprovalInput<TOwner> | null {
  const permission = session?.stablePermissionModeState;
  const plan = session?.stablePlanModeState;
  if (!owner || !accepted || activeIds.length !== 1 || activeIds[0] !== accepted.clientId ||
      permission?.mode !== 'auto' || plan?.enabled !== false || !session?.isTurnRunning()) return null;
  return { owner, session, clientId: accepted.clientId, turnGeneration: session.getTurnGeneration(),
    permissionGeneration: permission.generation, planGeneration: plan.generation };
}

interface CatalogObservation<Entries> {
  revision: number;
  entries: Entries;
}

interface InputCatalogs<TOwner extends object> {
  input: OrcaWorkerApprovalInput<TOwner>;
  directory?: CatalogObservation<Map<string, IsCurrent>>;
  models: Map<string, CatalogObservation<{ models: Set<string>; isCurrent: IsCurrent } | null>>;
}

function sameInput(a: OrcaWorkerApprovalInput, b: OrcaWorkerApprovalInput): boolean {
  return a.session === b.session && a.owner === b.owner && a.clientId === b.clientId &&
    a.turnGeneration === b.turnGeneration && a.permissionGeneration === b.permissionGeneration &&
    a.planGeneration === b.planGeneration;
}

function remoteDeviceId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 128 &&
    value === value.trim() && value !== 'local' && !value.startsWith('share:') && !isScopedPeer(value);
}

function routeKey(executionDevice: string, agent: AgentKind): string {
  return JSON.stringify([executionDevice, agent]);
}

function modelKey(model: string, provider: string): string {
  return JSON.stringify([model, provider]);
}

function modelEntries(result: ModelCatalog, agent: AgentKind): Set<string> {
  const entries = new Set<string>();
  const models = result[agent === 'claude-code' ? 'claude_code' : agent];
  if (!Array.isArray(models)) return entries;
  for (const model of models) {
    if (typeof model?.id !== 'string' || !model.id || model.id.length > 512 || !Array.isArray(model.providers)) continue;
    for (const provider of model.providers) {
      if (typeof provider?.id !== 'string' || !provider.id || provider.id.length > 128) continue;
      entries.add(modelKey(model.id, provider.id));
      if (entries.size >= MAX_ROUTES_PER_CATALOG) return entries;
    }
  }
  return entries;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function unwrapOrcaCallToolArgs(envelope: unknown, expectedName: string): Record<string, unknown> | null {
  if (!isPlainObject(envelope)) return null;
  if (!Object.keys(envelope).every((key) => key === 'name' || key === 'args')) return null;
  if (envelope.name !== expectedName) return null;
  return isPlainObject(envelope.args) ? envelope.args : null;
}

function extractCreateWorkerArgs(toolName: unknown, input: unknown): Record<string, unknown> | null {
  if (toolName === 'mcp__cindy_orca__create_worker') {
    return isPlainObject(input) ? input : null;
  }
  if (toolName === 'mcp__cindy_orca__call_tool' || toolName === 'mcp:cindy_orca:call_tool') {
    return unwrapOrcaCallToolArgs(input, 'create_worker');
  }
  if (toolName === 'mcp:cindy_orca') {
    if (!isPlainObject(input)) return null;
    if ('serverName' in input && input.serverName !== 'cindy_orca') return null;
    if (input.toolName !== undefined && input.toolName !== 'call_tool') return null;
    return unwrapOrcaCallToolArgs(input.toolParams, 'create_worker');
  }
  return null;
}

function extractSendToWorkerArgs(toolName: unknown, input: unknown): Record<string, unknown> | null {
  if (typeof toolName === 'string' && SEND_TO_WORKER_TOOL_NAMES.has(toolName)) {
    return isPlainObject(input) ? input : null;
  }
  if (toolName === 'mcp__cindy_orca__call_tool' || toolName === 'mcp:cindy_orca:call_tool') {
    return unwrapOrcaCallToolArgs(input, 'send_to_worker');
  }
  if (toolName === 'mcp:cindy_orca') {
    if (!isPlainObject(input)) return null;
    if ('serverName' in input && input.serverName !== 'cindy_orca') return null;
    if (input.toolName === 'send_to_worker') {
      return isPlainObject(input.toolParams) ? input.toolParams : null;
    }
    if (input.toolName === undefined || input.toolName === 'call_tool') {
      return unwrapOrcaCallToolArgs(input.toolParams, 'send_to_worker');
    }
  }
  return null;
}

function readCreateWorkerRoute(action: AutoReviewRequest['action']) {
  if (action.kind !== 'other' || typeof action.description !== 'string' ||
      action.description.length > MAX_AUTO_REVIEW_ACTION_TEXT_CHARS ||
      !CREATE_WORKER_ACTION_PREFIXES.some((prefix) => action.description!.startsWith(prefix))) return null;
  let value: unknown;
  try { value = JSON.parse(action.description); } catch { return null; }
  if (!value || typeof value !== 'object' || !('toolName' in value) || !('input' in value)) return null;
  const args = extractCreateWorkerArgs(value.toolName, value.input);
  if (!args) return null;
  const { execution_device_id: target, agent_device_id: source, agent, model, provider_id: provider } = args;
  if (!remoteDeviceId(target) || (source !== 'local' && source !== target) ||
      !AGENTS.some(kind => kind === agent) || typeof model !== 'string' || !model ||
      typeof provider !== 'string' || !provider) return null;
  return { target, agent: agent as AgentKind, model, provider };
}

function readSendToWorkerTargetRef(action: AutoReviewRequest['action']): string | null {
  if (action.kind !== 'other' || typeof action.description !== 'string' ||
      action.description.length > MAX_AUTO_REVIEW_ACTION_TEXT_CHARS ||
      !SEND_TO_WORKER_ACTION_PREFIXES.some((prefix) => action.description!.startsWith(prefix))) return null;
  let value: unknown;
  try { value = JSON.parse(action.description); } catch { return null; }
  if (!value || typeof value !== 'object' || !('toolName' in value) || !('input' in value)) return null;
  const params = extractSendToWorkerArgs(value.toolName, value.input);
  if (!params) return null;
  const targetRef = params.target_session_id;
  if (typeof targetRef !== 'string' || !targetRef || targetRef.length > MAX_TARGET_REF_CHARS ||
      targetRef !== targetRef.trim()) return null;
  return targetRef;
}

export function createOrcaWorkerApprovalContext<TOwner extends object = object>(ports: {
  readInput(sessionId: string): OrcaWorkerApprovalInput<TOwner> | null;
  captureTargetScope(): BindOrcaCatalogTarget;
  readTargetWorker?(leadSessionId: string, targetRef: string, owner: TOwner): Promise<VerifiedOrcaWorkerTarget | null>;
}) {
  const bySession = new WeakMap<object, InputCatalogs<TOwner>>();
  let nextRevision = 0;

  function capture(sessionId: string | undefined) {
    if (!sessionId) return null;
    const input = ports.readInput(sessionId);
    if (!input) return null;
    let state = bySession.get(input.session);
    if (!state || !sameInput(state.input, input)) {
      state = { input, models: new Map() };
      bySession.set(input.session, state);
    }
    const snapshot = state;
    return {
      state: snapshot,
      isCurrent: () => {
        const current = ports.readInput(sessionId);
        return !!current && sameInput(input, current) && bySession.get(input.session) === snapshot;
      },
    };
  }

  function catalogLookups(deps: CatalogLookups): CatalogLookups {
    return {
      async getWorkspaceInfo(query) {
        const scope = capture(query.leadSessionId);
        const bindTarget = scope && ports.captureTargetScope();
        const directory = scope && { revision: ++nextRevision, entries: new Map<string, IsCurrent>() };
        if (scope && directory) scope.state.directory = directory;
        const result = await deps.getWorkspaceInfo(query);
        if (scope?.isCurrent() && bindTarget && directory && scope.state.directory === directory &&
            result.ok && result.executionDirectoryAuthoritative === true &&
            result.workflow?.status === 'active' && result.workflow.lead_session_id === query.leadSessionId) {
          for (const device of result.execution_devices ?? []) {
            if (device.supported !== true || !remoteDeviceId(device.device_id)) continue;
            const isCurrent = bindTarget(device.device_id);
            if (isCurrent) directory.entries.set(device.device_id, isCurrent);
            if (directory.entries.size >= MAX_ROUTES_PER_CATALOG) break;
          }
        }
        return result;
      },
      async listAvailableModels(query) {
        const scope = capture(query.callerSessionId);
        const target = query.executionDeviceId;
        if (!scope || !remoteDeviceId(target) || query.agent === 'acp' ||
            (query.agentDeviceId != null && query.agentDeviceId !== target)) {
          return deps.listAvailableModels(query);
        }
        const bindTarget = ports.captureTargetScope();
        const lookup = { revision: ++nextRevision, entries: null };
        const agents = query.agent ? [query.agent] : AGENTS;
        for (const agent of agents) {
          const key = routeKey(target, agent);
          scope.state.models.delete(key);
          if (scope.state.models.size >= MAX_CATALOGS_PER_INPUT) {
            const oldest = scope.state.models.keys().next().value;
            if (oldest !== undefined) scope.state.models.delete(oldest);
          }
          scope.state.models.set(key, lookup);
        }
        const result = await deps.listAvailableModels(query);
        const isCurrent = scope.isCurrent() && result.ok && result.modelCatalogInvalidations === true &&
          result.backgroundCatalogInvalidations === true &&
          (result.agentDeviceId === null || result.agentDeviceId === target) && bindTarget(target);
        if (isCurrent && result.ok) {
          for (const agent of agents) {
            const key = routeKey(target, agent);
            if (scope.state.models.get(key) !== lookup) continue;
            scope.state.models.set(key, { ...lookup, entries: { models: modelEntries(result, agent), isCurrent } });
          }
        }
        return result;
      },
    };
  }

  function reviewContext(resolve: ReviewResolver): ReviewResolver {
    return async request => {
      const route = request.subagentCall ? null : readCreateWorkerRoute(request.action);
      const targetRef = request.subagentCall || route || !ports.readTargetWorker
        ? null
        : readSendToWorkerTargetRef(request.action);
      const scope = (route || targetRef) ? capture(request.sessionId) : null;
      const prepared = { ...(await resolve(request)) };
      delete prepared.verifiedOrcaWorkerRoute;
      delete prepared.verifiedOrcaWorkerTarget;
      if (!scope?.isCurrent() || !request.sessionId || prepared.sessionId !== request.sessionId ||
          prepared.action !== request.action) return prepared;
      if (prepared.authorizationError || prepared.delegatedTask ||
          (prepared.authorizationContext && prepared.authorizationContext.requesterAuthority !== 'owner')) return prepared;
      if (route) {
        const { directory, models } = scope.state;
        const directoryCurrent = directory?.entries.get(route.target);
        const catalog = models.get(routeKey(route.target, route.agent));
        if (!directory || !directoryCurrent || !catalog?.entries?.models.has(modelKey(route.model, route.provider)) ||
            !directoryCurrent() || !catalog.entries.isCurrent()) return prepared;
        return { ...prepared, verifiedOrcaWorkerRoute: {
          executionDeviceConfirmed: true,
          modelSourceConfirmed: true,
          revision: `${directory.revision}:${catalog.revision}`,
        } };
      }
      if (targetRef && ports.readTargetWorker) {
        let target: VerifiedOrcaWorkerTarget | null;
        try {
          target = await ports.readTargetWorker(request.sessionId, targetRef, scope.state.input.owner);
        } catch {
          return prepared;
        }
        if (!target || !scope.isCurrent()) return prepared;
        return { ...prepared, verifiedOrcaWorkerTarget: target };
      }
      return prepared;
    };
  }

  return { catalogLookups, reviewContext };
}

export type OrcaWorkerApprovalContext = ReturnType<typeof createOrcaWorkerApprovalContext>;
