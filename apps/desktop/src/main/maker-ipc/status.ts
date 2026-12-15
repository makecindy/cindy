import type { Maker } from '@cindy/maker-core';
import { createLogger } from '../logger.js';

import { createElectronIpcHandlerRegistry } from './electronIpcRegistry.js';
import { registerMakerStatusHandlers } from './statusHandlers.js';

const log = createLogger('maker-ipc:status');

export function registerMakerStatusIpc(maker: Maker): void {
  log.info('registering maker:agent:status IPC handler');

  registerMakerStatusHandlers(createElectronIpcHandlerRegistry(), maker);

  log.info('maker:agent:status registered');
}
