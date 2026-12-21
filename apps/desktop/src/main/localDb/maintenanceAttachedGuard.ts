import { throwIpcError } from '../utils/ipcValidate.js';

export const WORKSPACE_MAINTENANCE_WRITE_CHANNELS = [
  'local-db:bots:workspace-migration:schedule',
  'local-db:bots:workspace-migration:restart',
] as const;

export const WORKSPACE_MAINTENANCE_PICKER_CHANNELS = [
  'local-db:bots:workspace-migration:choose-target',
] as const;

export type WorkspaceMaintenanceWriteChannel =
  (typeof WORKSPACE_MAINTENANCE_WRITE_CHANNELS)[number];

export type WorkspaceMaintenancePickerChannel =
  (typeof WORKSPACE_MAINTENANCE_PICKER_CHANNELS)[number];

export interface AttachedMaintenanceIpcTarget<TEvent = unknown> {
  handle(channel: string, listener: (event: TEvent, ...args: unknown[]) => unknown): void;
}

export interface AttachedMaintenanceWriteHandlers {
  scheduleWorkspaceMigration(input: unknown): unknown;
  restartWorkspaceMigration(botId: unknown): unknown;
}

export interface AttachedMaintenancePickerHandlers {
  chooseWorkspaceMigrationTarget(botId: unknown, useDefault: unknown): unknown;
}

export interface RegisterAttachedMaintenanceWriteGuardOptions<TEvent = unknown> {
  readonly hostAttached: boolean;
  readonly assertTrustedSender: (event: TEvent) => void;
  readonly handlers: AttachedMaintenanceWriteHandlers;
}

export interface RegisterAttachedMaintenancePickerGuardOptions<TEvent = unknown> {
  readonly hostAttached: boolean;
  readonly assertTrustedSender: (event: TEvent) => void;
  readonly handlers: AttachedMaintenancePickerHandlers;
}

function rejectAttachedDesktopChannel(
  channel: WorkspaceMaintenanceWriteChannel | WorkspaceMaintenancePickerChannel,
): never {
  throwIpcError(
    'PRECONDITION_FAILED',
    `Attached Desktop cannot execute ${channel}; Host is the sole maintenance writer`,
  );
}

export function registerAttachedMaintenanceWriteGuard<TEvent = unknown>(
  ipcMain: AttachedMaintenanceIpcTarget<TEvent>,
  options: RegisterAttachedMaintenanceWriteGuardOptions<TEvent>,
): void {
  const dispatch = (
    channel: WorkspaceMaintenanceWriteChannel,
    event: TEvent,
    run: () => unknown,
  ) => {
    options.assertTrustedSender(event);
    if (options.hostAttached) rejectAttachedDesktopChannel(channel);
    return run();
  };

  ipcMain.handle('local-db:bots:workspace-migration:schedule', (event, input) =>
    dispatch('local-db:bots:workspace-migration:schedule', event, () =>
      options.handlers.scheduleWorkspaceMigration(input),
    ),
  );
  ipcMain.handle('local-db:bots:workspace-migration:restart', (event, botId) =>
    dispatch('local-db:bots:workspace-migration:restart', event, () =>
      options.handlers.restartWorkspaceMigration(botId),
    ),
  );
}

export function registerAttachedMaintenancePickerGuard<TEvent = unknown>(
  ipcMain: AttachedMaintenanceIpcTarget<TEvent>,
  options: RegisterAttachedMaintenancePickerGuardOptions<TEvent>,
): void {
  const dispatch = (
    channel: WorkspaceMaintenancePickerChannel,
    event: TEvent,
    run: () => unknown,
  ) => {
    options.assertTrustedSender(event);
    if (options.hostAttached) rejectAttachedDesktopChannel(channel);
    return run();
  };

  ipcMain.handle('local-db:bots:workspace-migration:choose-target', (event, botId, useDefault) =>
    dispatch('local-db:bots:workspace-migration:choose-target', event, () =>
      options.handlers.chooseWorkspaceMigrationTarget(botId, useDefault),
    ),
  );
}
