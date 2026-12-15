import type { AgentIslandService } from './service.js';

let current: AgentIslandService | null = null;
const readyListeners = new Set<(service: AgentIslandService) => void>();

export function getAgentIslandService(): AgentIslandService | null {
  return current;
}

export function setAgentIslandService(service: AgentIslandService): void {
  current = service;
  const pending = [...readyListeners];
  readyListeners.clear();
  for (const listener of pending) listener(service);
}

export function onAgentIslandServiceReady(
  listener: (service: AgentIslandService) => void,
): () => void {
  if (current) {
    listener(current);
    return () => {};
  }
  readyListeners.add(listener);
  return () => {
    readyListeners.delete(listener);
  };
}
