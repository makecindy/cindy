import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding } from './index.js';

export interface SessionTaskSummaryIpcPorts {
  setPinnedSectionCardMode(enabled: boolean): void;
}

export function sessionTaskSummaryIpcBindings(ports: SessionTaskSummaryIpcPorts) {
  return {
    'local-db:sessions:set-pinned-card-summaries'([enabled]) {
      if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      ports.setPinnedSectionCardMode(enabled);
    },
  } satisfies Record<string, HostIpcBinding>;
}
