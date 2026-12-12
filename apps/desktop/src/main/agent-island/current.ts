import type { AgentIslandService } from './service.js';

let current: AgentIslandService | null = null;

export function getAgentIslandService(): AgentIslandService | null {
  return current;
}

export function setAgentIslandService(service: AgentIslandService): void {
  current = service;
}
