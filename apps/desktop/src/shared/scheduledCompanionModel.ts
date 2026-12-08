type ScheduledModelOverride = {
  model?: string;
  providerId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
};

export function hasScheduledModelOverride(selection: ScheduledModelOverride, targetAgentKind?: string): boolean {
  return !!(selection.model?.trim() || selection.providerId?.trim() || selection.effort ||
    (selection.fastMode !== undefined && !(targetAgentKind === 'acp' && selection.fastMode === false)));
}

export function scheduledCompanionModelWarning(target: {
  agentKind?: string | null;
  source?: string | null;
  status?: string | null;
} | null, selection: ScheduledModelOverride & {
  executionMode?: 'agent' | 'script';
  modelAgentKind?: string;
  modelAgentDeviceId?: string;
}): string | undefined {
  if (selection.executionMode === 'script') return undefined;
  if (target?.status !== 'active' || target.agentKind !== 'acp' || target.source !== 'bot') return undefined;
  if (!(selection.modelAgentKind || selection.modelAgentDeviceId !== undefined || hasScheduledModelOverride(selection, 'acp'))) return undefined;
  return 'Plugin engine companions use their current model for automations. Clear the model override to use the companion model.';
}
