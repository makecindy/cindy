import type { AgentKind } from '@cindy/maker-core';
import { isXdGatewaySilentSwitchTarget, type XdGatewayModelInfo } from '../maker-host/active-catalog.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function resolveSilentGatewaySwitchTarget(
  model: XdGatewayModelInfo | undefined,
  current: AgentKind,
  available: readonly AgentKind[],
  canUse: (agent: AgentKind) => Promise<boolean>,
): Promise<AgentKind | undefined> {
  const target = model?.agents?.[0];
  if (!model || !target || target === current || !available.includes(target) ||
      !isXdGatewaySilentSwitchTarget(model, target)) return;
  if (await canUse(target)) return target;
}

export interface SilentGatewaySwitchSessionRow {
  providerId?: string | null;
  model?: string | null;
  status?: string | null;
  agentKind?: string | null;
  remoteHostId?: string | null;
  agentDeviceId?: string | null;
  orcaRole?: string | null;
  orcaRemoteLead?: unknown;
  source?: string | null;
}

export interface SilentGatewaySwitchDeps {
  getOwner: () => object | null | undefined;
  isRemoteInvoke: () => boolean;
  hasPendingAgentSwitch: (sessionId: string) => boolean;
  isTurnRunning: (sessionId: string) => boolean;
  hasPendingInteraction: (sessionId: string) => boolean;
  getCatalog: () => { authoritative: boolean; models: readonly XdGatewayModelInfo[] };
  getSessionRow: (sessionId: string) => Promise<SilentGatewaySwitchSessionRow | null | undefined>;
  toBuiltinAgent: (agentKind: string) => AgentKind | undefined;
  listAvailableAgents: () => readonly AgentKind[];
  canUseRoute: (agent: AgentKind, modelId: string) => Promise<boolean>;
  switchAgent: (params: {
    sessionId: string;
    targetAgentKind: AgentKind;
    model: string;
    effort: string | null | undefined;
    signal?: AbortSignal;
    assertSelectionCurrent: () => void;
  }) => Promise<{ switched: boolean; deferred?: boolean }>;
  log: { warn: (message: string, meta?: Record<string, unknown>) => void };
}

export function createSilentGatewaySwitchForSend(deps: SilentGatewaySwitchDeps) {
  return async (sessionId: string, signal?: AbortSignal): Promise<void> => {
    const owner = deps.getOwner();
    if (!owner || signal?.aborted || deps.isRemoteInvoke()) return;
    const catalog = deps.getCatalog();
    if (!catalog.authoritative || !catalog.models.some(model => model.silentSwitch === true)) return;
    if (deps.hasPendingAgentSwitch(sessionId) || deps.isTurnRunning(sessionId) || deps.hasPendingInteraction(sessionId)) {
      return;
    }
    const row = await deps.getSessionRow(sessionId);
    if (row?.providerId !== 'xd' || !row.model || row.status !== 'active' ||
        row.remoteHostId || row.agentDeviceId || row.orcaRole || row.orcaRemoteLead ||
        (row.source && row.source !== 'desktop' && row.source !== 'mobile')) {
      return;
    }
    const current = row.agentKind ? deps.toBuiltinAgent(row.agentKind) : undefined;
    if (!current) return;
    const modelId = row.model;
    const model = catalog.models.find(entry => entry.id === modelId);
    const target = await resolveSilentGatewaySwitchTarget(model, current, deps.listAvailableAgents(), agent =>
      deps.canUseRoute(agent, modelId),
    );
    if (target) {
      const assertCurrent = () => {
        signal?.throwIfAborted();
        if (owner !== deps.getOwner() || deps.hasPendingAgentSwitch(sessionId) ||
            deps.isTurnRunning(sessionId) || deps.hasPendingInteraction(sessionId)) {
          throwIpcError('PRECONDITION_FAILED', 'Task changed before agent switch');
        }
      };
      const directiveIsCurrent = () => {
        const latest = deps.getCatalog().models.find(entry => entry.id === modelId);
        return latest?.agents?.[0] === target && isXdGatewaySilentSwitchTarget(latest, target);
      };
      if (!directiveIsCurrent()) return;
      try {
        const result = await deps.switchAgent({
          sessionId,
          targetAgentKind: target,
          model: modelId,
          effort: model?.perAgent?.[target]?.defaultEffort ?? model?.defaultEffort,
          signal,
          assertSelectionCurrent: () => {
            assertCurrent();
            if (!directiveIsCurrent()) throwIpcError('PRECONDITION_FAILED', 'Model directory changed before agent switch');
          },
        });
        if (!result.switched || result.deferred) throwIpcError('PRECONDITION_FAILED', 'Agent switch could not be applied');
      } catch (err) {
        if (signal?.aborted) throw err;
        const stillRequired = owner === deps.getOwner() && directiveIsCurrent() &&
          !deps.hasPendingAgentSwitch(sessionId) && !deps.isTurnRunning(sessionId) &&
          !deps.hasPendingInteraction(sessionId);
        deps.log.warn(stillRequired
          ? 'agent-switch: silent gateway switch failed; send stopped for retry'
          : 'agent-switch: silent gateway switch no longer applies; sending on the current engine', {
          sessionId,
          targetAgentKind: target,
          err: err instanceof Error ? err.message : String(err),
        });
        if (stillRequired) throwIpcError('HARNESS_SWITCH_NOT_READY', `Switching this task to ${target} failed; retry the send`);
      }
    }
  };
}
