type ScheduledModelOverride = {
  model?: string;
  providerId?: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  modelAgentKind?: string;
  modelAgentDeviceId?: string;
  modelGroup?: string;
  executionMode?: 'agent' | 'script';
};

export function effectiveScheduledTargetModel<T extends ScheduledModelOverride>(selection: T, groupExists: boolean): T {
  if (selection.executionMode === 'script' || !selection.modelGroup?.trim() || !groupExists) return selection;
  return { ...selection, model: undefined, providerId: undefined, effort: undefined,
    fastMode: undefined, modelAgentKind: undefined, modelAgentDeviceId: undefined };
}

export function hasScheduledModelOverride(selection: ScheduledModelOverride, targetAgentKind?: string): boolean {
  return !!(selection.model?.trim() || selection.providerId?.trim() || selection.effort ||
    (selection.fastMode !== undefined && !(targetAgentKind === 'acp' && selection.fastMode === false)));
}

export function scheduledCompanionModelWarning(target: {
  agentKind?: string | null;
  source?: string | null;
  status?: string | null;
} | null, selection: ScheduledModelOverride, groupExists = false): string | undefined {
  if (selection.executionMode === 'script') return undefined;
  if (target?.status !== 'active' || target.agentKind !== 'acp' || target.source !== 'bot') return undefined;
  selection = effectiveScheduledTargetModel(selection, groupExists);
  if (!(selection.modelAgentKind || selection.modelAgentDeviceId !== undefined || hasScheduledModelOverride(selection, 'acp'))) return undefined;
  return 'Plugin engine companions use their current model for automations. Clear the model override to use the companion model.';
}
