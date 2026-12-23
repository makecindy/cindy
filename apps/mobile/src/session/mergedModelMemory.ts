import type { HostExpandedCandidate, HostExpandedRoute } from './coldStartProjectionTypes';
import type {
  MobileModelMemoryAccessors,
  ModelMemoryAgent,
  ModelMemoryFast,
  ModelMemoryField,
} from './modelMemoryStore';

export interface ModelSource {
  agent: ModelMemoryAgent;
  providerId: string;
  modelId: string;
  agentDeviceId: string | null;
}

export interface MergedModel {
  current: ModelSource;
  route: HostExpandedRoute;
}

export interface ModelChoice {
  effort?: string;
  fast?: ModelMemoryFast;
}

export type ModelMemoryAt = (agentDeviceId: string | null) => MobileModelMemoryAccessors | undefined;

interface SourceMemory {
  source: ModelSource;
  memory: MobileModelMemoryAccessors;
  current: boolean;
}

export function routeContainsModel(
  route: HostExpandedRoute | null | undefined,
  model: { agent: ModelMemoryAgent; providerId: string; modelId: string; agentDeviceId?: string | null },
): boolean {
  const agentDeviceId = model.agentDeviceId ?? null;
  return !!route?.candidates.some((candidate) => {
    if (candidate.off) return false;
    const source = modelSourceOf(candidate);
    return source.agent === model.agent
      && source.providerId === model.providerId
      && source.modelId === model.modelId
      && source.agentDeviceId === agentDeviceId;
  });
}

export function modelSourceOf(candidate: HostExpandedCandidate): ModelSource {
  return {
    agent: candidate.agentKind === 'cc' ? 'claude-code' : candidate.agentKind,
    providerId: candidate.providerId,
    modelId: candidate.model,
    agentDeviceId: candidate.agentDeviceId ?? null,
  };
}

const sourceKey = ({ agentDeviceId, agent, providerId, modelId }: ModelSource) =>
  [agentDeviceId ?? '', agent, providerId, modelId].join('\0');

function memoriesOf({ current, route }: MergedModel, memoryAt: ModelMemoryAt): SourceMemory[] {
  const sources = new Map([[sourceKey(current), current]]);
  for (const candidate of route.candidates) {
    if (candidate.off || (candidate.agentKind === 'acp') !== (current.agent === 'acp')) continue;
    const source = modelSourceOf(candidate);
    if (!sources.has(sourceKey(source))) sources.set(sourceKey(source), source);
  }
  return [...sources.values()].flatMap((source) => {
    const memory = memoryAt(source.agentDeviceId);
    return memory ? [{ source, memory, current: source === current }] : [];
  });
}

function latest<T>(
  memories: readonly SourceMemory[],
  field: ModelMemoryField,
  read: (entry: SourceMemory) => T | undefined,
): T | undefined {
  let found: { value: T; at: number } | undefined;
  for (const entry of memories) {
    const value = read(entry);
    if (value === undefined) continue;
    const { agent, providerId, modelId } = entry.source;
    const at = entry.memory.changedAt?.(field, agent, providerId, modelId) ?? 0;
    if (!found || at > found.at) found = { value, at };
  }
  return found?.value;
}

export function mergedModelMemory(
  modelFor: (agent: ModelMemoryAgent) => MergedModel | null,
  memoryAt: ModelMemoryAt,
): MobileModelMemoryAccessors {
  const memoriesFor = (agent: ModelMemoryAgent) => {
    const model = modelFor(agent);
    return model ? memoriesOf(model, memoryAt) : [];
  };
  return {
    getEffort: (agent) =>
      latest(memoriesFor(agent), 'effort', ({ source, memory }) =>
        memory.getEffort(source.agent, source.providerId, source.modelId)),
    setEffort: (agent, _providerId, _modelId, effort) => {
      for (const { source, memory, current } of memoriesFor(agent)) {
        memory.setEffort(source.agent, source.providerId, source.modelId, effort, ...(current ? [] : [{ localOnly: true }]));
      }
    },
    clearEffort: (agent, _providerId, _modelId, recommended) => {
      for (const { source, memory, current } of memoriesFor(agent)) {
        memory.clearEffort(source.agent, source.providerId, source.modelId, current ? recommended : undefined);
      }
    },
    getFast: (agent) =>
      latest(memoriesFor(agent), 'fast', ({ source, memory }) =>
        memory.getFast(source.agent, source.providerId, source.modelId)),
    setFast: (agent, _providerId, _modelId, enabled) => {
      for (const { source, memory, current } of memoriesFor(agent)) {
        memory.setFast(source.agent, source.providerId, source.modelId, enabled, ...(current ? [] : [{ localOnly: true }]));
      }
    },
    clearFast: (agent, _providerId, _modelId, recommended) => {
      for (const { source, memory, current } of memoriesFor(agent)) {
        memory.clearFast(source.agent, source.providerId, source.modelId, current ? recommended : undefined);
      }
    },
  };
}

export function rememberModelChoice(
  source: ModelSource,
  route: HostExpandedRoute | null | undefined,
  memoryAt: ModelMemoryAt,
  { effort, fast }: ModelChoice,
): void {
  const key = sourceKey(source);
  const merged = route?.candidates.some((candidate) => !candidate.off && sourceKey(modelSourceOf(candidate)) === key);
  const memory = merged
    ? mergedModelMemory(() => ({ current: source, route: route! }), memoryAt)
    : memoryAt(source.agentDeviceId);
  if (effort) memory?.setEffort(source.agent, source.providerId, source.modelId, effort);
  if (fast !== undefined) memory?.setFast(source.agent, source.providerId, source.modelId, fast);
}
