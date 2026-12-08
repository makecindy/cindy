export function scheduledCompanionModelWarning(target: {
  agentKind?: string | null;
  source?: string | null;
  status?: string | null;
} | null, selection: {
  executionMode?: 'agent' | 'script';
  modelAgentKind?: string;
  model?: string;
  providerId?: string;
  effort?: string;
}): string | undefined {
  if (selection.executionMode === 'script') return undefined;
  if (target?.status !== 'active' || target.agentKind !== 'acp' || target.source !== 'bot') return undefined;
  if (!(selection.modelAgentKind || selection.model?.trim() || selection.providerId?.trim() || selection.effort)) return undefined;
  return 'Plugin engine companions use their current model for automations. Clear the model override to use the companion model.';
}
