import { TASK_MIGRATION_LOCAL_CHANNEL, type TaskMigrationRequest, type TaskMigrationView } from '@cindy/device-link';

export function createTaskMigrationBridge(ipc: Pick<Electron.IpcRenderer, 'invoke'>) {
  return (deviceId: string | null, request: TaskMigrationRequest): Promise<TaskMigrationView> =>
    ipc.invoke(TASK_MIGRATION_LOCAL_CHANNEL, deviceId, request);
}
