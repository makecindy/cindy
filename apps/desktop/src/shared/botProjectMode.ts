export function readBotProjectMode(config: Record<string, unknown> | { projectMode?: unknown }): boolean {
  if (!('projectMode' in config)) return false;
  return config.projectMode === true;
}

export type BotProjectRepositoryStatus = 'ready' | 'needs-identity' | 'not-ready' | 'unavailable' | 'failed';
