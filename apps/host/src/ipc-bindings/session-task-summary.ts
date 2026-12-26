import { parseSessionRecapRequest, type SessionRecapRequest, type SessionRecapResult } from '../../../desktop/src/shared/sessionRecap.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding } from './index.js';

export interface SessionTaskSummaryIpcPorts {
  setPinnedSectionCardMode(enabled: boolean): void;
  requestRecap(request: SessionRecapRequest): Promise<SessionRecapResult>;
}

export function sessionTaskSummaryIpcBindings(ports: SessionTaskSummaryIpcPorts) {
  return {
    'local-db:sessions:set-pinned-card-summaries'([enabled]) {
      if (typeof enabled !== 'boolean') throwIpcError('INVALID_PARAMS', 'enabled must be a boolean');
      ports.setPinnedSectionCardMode(enabled);
    },
    'maker:session-recap'([body]) {
      const request = parseSessionRecapRequest(body);
      if (!request) throwIpcError('INVALID_PARAMS', 'invalid session recap request');
      return ports.requestRecap(request);
    },
  } satisfies Record<string, HostIpcBinding>;
}
