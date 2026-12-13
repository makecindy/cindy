import type { AgentKind, EngineKind } from '@cindy/maker-core';

export const PLUGIN_ENGINE_UNSUPPORTED = 'PLUGIN_ENGINE_UNSUPPORTED';

export class PluginEngineUnsupportedError extends Error {
  readonly code = PLUGIN_ENGINE_UNSUPPORTED;

  constructor(readonly feature: string) {
    super(`${feature} is not available for tasks running on a plugin engine`);
    this.name = 'PluginEngineUnsupportedError';
  }
}

export function requireBuiltinAgentKind(kind: EngineKind, feature: string): AgentKind {
  if (kind === 'acp') throw new PluginEngineUnsupportedError(feature);
  return kind;
}

export function builtinAgentKindOrNull(kind: EngineKind | null | undefined): AgentKind | null {
  return kind === 'acp' || kind == null ? null : kind;
}

export function hasBuiltinAgentKind<T extends { agentKind: EngineKind }>(value: T): value is T & { agentKind: AgentKind } {
  return value.agentKind !== 'acp';
}

export function isPluginEngineTask(value: { agentKind: EngineKind } | null | undefined): boolean {
  return value?.agentKind === 'acp';
}
