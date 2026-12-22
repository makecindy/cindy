import type { AgentEvent } from '@cindy/maker-core';

export function isImSubagentEvent(event: AgentEvent): boolean {
  const parent = event.agentMeta?.parentUuid;
  return typeof parent === 'string' && parent.length > 0;
}
