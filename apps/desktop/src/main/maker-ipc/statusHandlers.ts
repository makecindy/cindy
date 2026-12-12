import type { AgentKind, Maker } from '@cindy/maker-core';

import { requireString } from '../utils/ipcValidate.js';
import { MAKER_INVOKE } from './channels.js';
import type { IpcHandlerRegistry } from './ipcHandlerRegistry.js';

export function registerMakerStatusHandlers(registry: IpcHandlerRegistry, maker: Maker): void {
  registry.handle(MAKER_INVOKE.AGENT_STATUS, async (_e, agentKind: unknown, options?: unknown) => {
    const kind = requireString(agentKind, 'agentKind') as AgentKind;
    const binaryOnly =
      options !== null &&
      typeof options === 'object' &&
      !Array.isArray(options) &&
      (options as { binaryOnly?: unknown }).binaryOnly === true;
    return binaryOnly ? maker.getAgentStatus(kind, { binaryOnly: true }) : maker.getAgentStatus(kind);
  });
}
