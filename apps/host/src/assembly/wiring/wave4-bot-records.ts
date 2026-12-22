import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { captureCompanionOfficialAssignments, type CompanionAssignmentSource } from '../../agent/m8/companionOfficialAssignmentsCore.js';
import { restartHostCompanion } from '../../agent/m8/companionRestart.js';
import { OFFICIAL_SETTINGS_FILE } from '../../official-settings-file.js';
import type { ImServices } from './im.js';
import type { SharedWiringServices } from './services.js';

type Memory = NonNullable<SharedWiringServices['agentGraph']>['maker']['makerMemory'];

export type Wave4BotRecordsServices = Pick<SharedWiringServices,
  'admission' | 'hostLog' | 'captureWave4' | 'captureMaintenance' | 'captureOfficialIm' | 'sessionControlAdmission'> &
  Pick<ImServices, 'telegram'> & {
  readonly agentGraph: { maker: { makerMemory: Memory } } | null;
  readonly inputQueue: SharedWiringServices['inputQueue'];
};

export function wireWave4BotRecords(ports: Wave4BotRecordsServices) {
  return { botRecordsWriter: {
    lease: () => ports.admission,
    memory: () => ports.agentGraph?.maker.makerMemory,
    refresh: (session: string) => ports.inputQueue.refreshCompanionResources(session),
    lifecycle: {
      captureSchedules() {
        const current = ports.captureMaintenance();
        if (!current) throwIpcError('PRECONDITION_FAILED', 'Companion schedules unavailable');
        return current.companionSchedules();
      },
      stopTask: (id: string, check: () => void) => ports.inputQueue.stopCompanion(id, check),
      closeTask: (id: string) => ports.inputQueue.closeRuntime(id),
      restart: (id: string, check: () => void) => restartHostCompanion({
        isTurnRunning: session => ports.inputQueue.isTurnRunning(session),
        isTurnRecovering: session => ports.inputQueue.isTurnRecovering(session),
        hasPendingQueuedWork: session => ports.inputQueue.hasPendingQueuedWork(session),
        rebuildCompanionContext: (session, assertCurrent) => ports.inputQueue.rebuildCompanionContext(session, assertCurrent),
      }, id, check),
      withTaskInputSuspended: <T>(ids: string[], work: () => Promise<T>): Promise<T> =>
        ports.inputQueue.withTaskInputSuspended(ids, work),
      captureAssignments: (broadcast: CompanionAssignmentSource['broadcast']) => captureCompanionOfficialAssignments({
        admission() {
          const lease = ports.sessionControlAdmission?.current() ?? null;
          return lease && ports.telegram?.officialInboxScope()?.settingsFile === OFFICIAL_SETTINGS_FILE ? lease : null;
        },
        settings: () => ports.captureOfficialIm()?.officialSettings() ?? null,
        broadcast,
      }, ports.hostLog),
    },
    operation: (request: Parameters<SharedWiringServices['captureWave4']>[0], channel: string) =>
      ports.captureWave4(request)?.operation('records', channel) ?? null,
    get log() { return ports.hostLog; },
  } };
}
