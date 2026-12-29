import type { createHostPiSubagentControl } from '../../agent/pi-subagent-control.js';
import { getDbClient } from '../../../../desktop/src/main/localDb/client/current.ts';
import { hostBackgroundTaskReadSources } from '../maker-background-task-control.js';
import os from 'node:os';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export interface AutomationServices extends Pick<SharedWiringServices, 'agentGraph' | 'captureMaintenance'> {
  readonly hostGoal: HostAssemblySources['goal'];
  readonly piSubagentControl: ReturnType<typeof createHostPiSubagentControl>;
}

export function wireAutomation(ports: AutomationServices) {
  return {
    goal: ports.hostGoal,
    backgroundTaskControl: {
      piSubagent: ports.piSubagentControl,
      readSources: hostBackgroundTaskReadSources({
        maker: () => ports.agentGraph?.maker, db: getDbClient, homeDir: os.homedir,
      }),
    },
    maintenanceScheduleMount: {
      capture: () => ports.captureMaintenance(),
      getMaker: () => ports.agentGraph?.maker ?? null,
    },
  } satisfies Partial<HostAssemblySources>;
}
