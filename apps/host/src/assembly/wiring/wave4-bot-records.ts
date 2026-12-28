import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { prepareCompanionImportDeletion } from '../../../../desktop/src/main/bot-import/companionImportCore.js';
import { removeRecentWorkdir } from '../../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { finishCompanionEnvironmentRemoval } from '../../agent/companion-connections.js';
import { publishRemovedTasks } from '../../agent/companion-removal.js';
import { restartHostCompanion } from '../../agent/m8/companionRestart.js';
import type { assembleHostCompanionImCleanup } from '../companion-im-cleanup.js';
import type { SharedWiringServices } from './services.js';

type Memory = NonNullable<SharedWiringServices['agentGraph']>['maker']['makerMemory'];
type Request = Parameters<SharedWiringServices['captureWave4']>[0];
type Check = () => void;

export type Wave4BotRecordsServices = Pick<SharedWiringServices,
  'admission' | 'hostLog' | 'captureWave4' | 'captureMaintenance' | 'eventHub'> & {
  readonly agentGraph: { maker: { makerMemory: Memory } } | null;
  readonly inputQueue: SharedWiringServices['inputQueue'];
  readonly servicePath: Promise<void>;
  readonly companionAssembly: { runtime(): { retire(id: string, options: { keepLocalProject: boolean }): Promise<void> } | null } | null;
  readonly hostCompanionImCleanup: Pick<ReturnType<typeof assembleHostCompanionImCleanup>, 'assertCleanable' | 'cleanupForBot'>;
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
      captureConnections(id: string) {
        const cleanup = ports.hostCompanionImCleanup;
        return {
          async preflight(check: Check) { check(); cleanup.assertCleanable(id); },
          cleanup: (check: Check) => cleanup.cleanupForBot(id, check),
        };
      },
      async prepareImportDeletion(id: string, check: Check) {
        await ports.servicePath;
        check();
        await prepareCompanionImportDeletion(id);
      },
      closeMemory: (directory: string) => ports.agentGraph?.maker.makerMemory?.closeStoresUnder(directory),
      tasksChanged: publishRemovedTasks(event => ports.eventHub.publish(event)),
      async finishRemovedTasks(request: Request, states: ReadonlyArray<{ id: string; status: string }>, recycleWorktrees: boolean, check: Check) {
        const finish = ports.captureWave4(request)?.operation('records', 'maker:bot-lifecycle:action');
        if (!finish) throwIpcError('PRECONDITION_FAILED', 'Task cleanup unavailable');
        await finish([states, recycleWorktrees, check]);
      },
      async retireCompanion(id: string, keepLocalProject: boolean) {
        void ports.companionAssembly?.runtime()?.retire(id, { keepLocalProject })
          .catch(error => ports.hostLog.warn('Companion cloud retire will retry', { error: error instanceof Error ? error.message.slice(0, 80) : 'UNKNOWN' }));
      },
      finishEnvironmentRemoval: finishCompanionEnvironmentRemoval,
      removeRecentProject: async (dir: string, check: Check) => (await removeRecentWorkdir(dir, process.platform, check)).deleted,
      async removeWallpaper(request: Request, id: string) {
        const remove = ports.captureWave4(request)?.operation('wallpaper', 'companion-wallpapers:delete-entry');
        if (!remove) throwIpcError('PRECONDITION_FAILED', 'Companion wallpaper unavailable');
        await remove([id]);
      },
    },
    operation: (request: Request, channel: string) =>
      ports.captureWave4(request)?.operation('records', channel) ?? null,
    get log() { return ports.hostLog; },
  } };
}
