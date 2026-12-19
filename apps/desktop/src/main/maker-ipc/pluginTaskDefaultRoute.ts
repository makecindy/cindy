import type { AgentKind } from '@cindy/maker-core';
import { getUtilityModelProfile } from '../../shared/utilityModelProfiles.js';
import { parsedAuxiliaryModelRefs } from '../utility-model/resolveAuxiliaryModelChain.js';

import { decodeRemoteAuxiliaryModelRef, isRemoteAuxiliaryModelRef } from '../../shared/remoteAuxiliaryModelRef.js';
import { encodeCatalogModelPin } from '../../shared/catalogModelPin.js';

export interface PluginTaskDefaultCandidate {
  agentDeviceId?: string;
  agentKind: AgentKind;
  providerId: string;
  model: string;
}

function profileRoute(id: Parameters<typeof getUtilityModelProfile>[0]): PluginTaskDefaultCandidate {
  const profile = getUtilityModelProfile(id);
  return {
    agentKind: 'codex',
    providerId: profile.transport === 'codex-responses' ? 'openai' : 'xd',
    model: profile.model,
  };
}

export function auxiliaryChainSessionCandidates(refs: readonly string[]): PluginTaskDefaultCandidate[] {
  const out: PluginTaskDefaultCandidate[] = [];
  const seen = new Set<string>();
  for (const ref of parsedAuxiliaryModelRefs(refs)) {
    const pin = ref.kind === 'catalog' ? encodeCatalogModelPin(ref.route) : null;
    const remote = pin ? decodeRemoteAuxiliaryModelRef(pin) : null;
    if (pin && isRemoteAuxiliaryModelRef(pin) && !remote) continue;
    const candidate: PluginTaskDefaultCandidate = remote
      ? { agentDeviceId: remote.deviceId, agentKind: remote.agentKind, providerId: remote.providerId, model: remote.model }
      : ref.kind === 'catalog'
        ? { agentKind: ref.route.agentKind as AgentKind, providerId: ref.route.providerId, model: ref.route.model }
        : profileRoute(ref.id);
    const key = `${candidate.agentDeviceId ?? ''}\u0000${candidate.agentKind}\u0000${candidate.providerId}\u0000${candidate.model}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(candidate);
  }
  return out;
}

export const PLUGIN_TASK_LIGHT_EFFORTS = ['low', 'medium'] as const;

function harnessVariants<T extends { agentKind: AgentKind }>(candidate: T): T[] {
  return candidate.agentKind === 'pi' ? [candidate] : [{ ...candidate, agentKind: 'pi' }, candidate];
}

export function pluginTaskRouteAttempts<T extends { agentKind: AgentKind }>(
  candidates: readonly T[],
): Array<{ candidate: T; effort: (typeof PLUGIN_TASK_LIGHT_EFFORTS)[number] | undefined }> {
  const expanded = candidates.flatMap(harnessVariants);
  return [
    ...expanded.flatMap(candidate => PLUGIN_TASK_LIGHT_EFFORTS.map(effort => ({ candidate, effort }))),
    ...expanded.map(candidate => ({ candidate, effort: undefined })),
  ];
}

export function pluginTaskSelectionIsOpen(selection: { agentKind?: unknown; model?: unknown; providerId?: unknown; effort?: unknown; fastMode?: unknown }): boolean {
  return !selection.agentKind && !selection.model && !selection.providerId;
}

export async function resolveLightestPluginTaskFallback<
  S extends { effort?: string; fastMode?: boolean | 'ultrafast' },
  T extends { agentKind: string; model: string; providerId?: string | null; fastMode?: boolean | 'ultrafast' },
>(resolve: (selection: S) => Promise<T>, selection: S): Promise<T> {
  const fallback = await resolve(selection);
  for (const effort of PLUGIN_TASK_LIGHT_EFFORTS) {
    try {
      return await resolve({
        ...selection,
        agentKind: fallback.agentKind,
        model: fallback.model,
        providerId: fallback.providerId,
        fastMode: fallback.fastMode ?? selection.fastMode,
        effort,
      } as S);
    } catch {
    }
  }
  return fallback;
}
