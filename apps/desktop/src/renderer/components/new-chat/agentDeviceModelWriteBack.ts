import type { AgentKind } from '@/hooks/useAgentCapabilities';
import type { Effort } from '@/lib/userPreferences.types';
import { applyAgentDeviceModelChoice } from '@/state/newMakerDraft';

export interface DeviceLinkInvoke {
  (deviceId: string, channel: string, args: unknown[]): Promise<unknown>;
}

export interface AgentDeviceModelPreferenceWrite {
  agentDeviceId: string;
  agentDeviceName: string | null;
  agent: AgentKind;
  providerId: string | null | undefined;
  modelId: string;
  patch: { effort?: Effort; fast?: boolean | 'ultrafast' };
  remoteDeviceId: string | null | undefined;
  remoteAccepts: boolean;
  markModelChoice: boolean;
}

export function writeAgentDeviceModelPrefs(
  input: AgentDeviceModelPreferenceWrite,
  deps: { invoke: DeviceLinkInvoke; warn: (message: string, error: unknown) => void },
): void {
  const providerId = input.providerId;
  if (!providerId) return;
  if (input.remoteDeviceId) {
    if (!input.remoteAccepts) return;
    deps.invoke(input.remoteDeviceId, 'maker:apply-new-maker-draft-pref', [
      {
        agent: input.agent,
        providerId,
        modelId: input.modelId,
        active: true,
        markModelChoice: input.markModelChoice,
        agentDeviceId: input.agentDeviceId,
        ...(input.agentDeviceName ? { agentDeviceName: input.agentDeviceName } : {}),
        ...(input.patch.effort !== undefined ? { effort: input.patch.effort } : {}),
        ...(input.patch.fast !== undefined ? { fast: input.patch.fast } : {}),
      },
    ]).catch((error: unknown) => {
      deps.warn('agent device draft model preference sync failed:', error);
    });
    return;
  }
  if (!input.markModelChoice) return;
  applyAgentDeviceModelChoice({
    agentDeviceId: input.agentDeviceId,
    agentDeviceName: input.agentDeviceName,
    agent: input.agent,
    providerId,
    model: input.modelId,
    effort: input.patch.effort ?? '',
    fastMode: input.patch.fast ?? false,
  });
}

export function relocatedDraftPrefSyncOptions(input: {
  relocateTo: string | null;
  agentKind: AgentKind;
  providerId: string | null | undefined;
  remoteDeviceId: string | undefined;
  agentDeviceName: string | null;
}) {
  return {
    activeProviderId: input.providerId,
    memoryProviderId: input.providerId,
    remoteDeviceId: input.remoteDeviceId,
    agentKind: input.agentKind,
    markModelChoice: true,
    catalogAgentDeviceId: input.relocateTo,
    agentDeviceName: input.agentDeviceName,
    ...(input.relocateTo === null ? { selectDraftAgent: true } : {}),
  };
}
