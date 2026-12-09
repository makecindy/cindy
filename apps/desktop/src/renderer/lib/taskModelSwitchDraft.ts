import type { AgentKind } from '@cindy/model-providers';

export function resolveTaskModelSwitchDraftWrite(input: {
  requestedMarkModelChoice: boolean;
  agentKind: AgentKind;
  currentAgentKind: AgentKind | null | undefined;
  activeProviderId: string | null | undefined;
  memoryProviderId: string | null | undefined;
  effectiveSourceId: string | null | undefined;
  initialProviderId: string | null | undefined;
  requestedSelectDraftAgent?: boolean;
}): {
  markModelChoice: boolean;
  modelOnly: boolean;
  sourceUnknown: boolean;
  selectsDraftAgent: boolean;
  taskProviderId: string | null;
  draftProviderId: string | null;
} {
  const sameEngine = input.agentKind === input.currentAgentKind;
  const taskProviderId = input.memoryProviderId ?? input.activeProviderId ?? null;
  const taskSourceId = input.effectiveSourceId ?? input.initialProviderId ?? null;
  const sourceUnknown =
    input.requestedMarkModelChoice && sameEngine && !taskSourceId && !input.activeProviderId;
  const markModelChoice = input.requestedMarkModelChoice && !sourceUnknown;
  const modelOnly = markModelChoice && sameEngine && !!taskSourceId && taskProviderId === taskSourceId;
  const draftProviderId = modelOnly ? taskProviderId : (input.activeProviderId ?? null);
  const selectsDraftAgent = input.requestedSelectDraftAgent === true && markModelChoice;
  return { markModelChoice, modelOnly, sourceUnknown, selectsDraftAgent, taskProviderId, draftProviderId };
}
