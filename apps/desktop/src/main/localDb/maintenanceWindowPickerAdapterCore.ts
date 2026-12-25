import { createIpcError } from '../../shared/ipc-errors.js';
import {
  createMaintenanceWindowPickerRegistry,
  type MaintenanceDirectoryPickerPurpose,
  type MaintenancePickerOwnerStamp,
  type MaintenanceWindowRole,
} from './maintenanceDirectoryPickerCore.js';

const PICKER_CHANNEL_PURPOSES: Readonly<Record<string, MaintenanceDirectoryPickerPurpose>> = {
  'local-db:bots:workspace-migration:choose-target': 'workspace-migration',
  'local-db:maintenance:choose-backup-directory': 'database-backup',
};

export const MAINTENANCE_DIRECTORY_PICKER_CHANNELS = Object.keys(PICKER_CHANNEL_PURPOSES);

export function isMaintenanceDirectoryPickerChannel(channel: string): boolean {
  return Object.hasOwn(PICKER_CHANNEL_PURPOSES, channel);
}

export function maintenanceDirectoryPickerPurpose(channel: string): MaintenanceDirectoryPickerPurpose {
  const purpose = Object.hasOwn(PICKER_CHANNEL_PURPOSES, channel) ? PICKER_CHANNEL_PURPOSES[channel] : undefined;
  if (!purpose) throw createIpcError('PERMISSION_DENIED', 'Not a maintenance directory picker channel');
  return purpose;
}

export interface MaintenancePickerFrameLike {
  readonly parent: unknown;
  readonly detached?: boolean;
  readonly url: string;
  isDestroyed(): boolean;
}

export interface MaintenancePickerSenderLike {
  readonly mainFrame: MaintenancePickerFrameLike | null;
  isDestroyed(): boolean;
}

export interface MaintenancePickerWindowLike<TSender extends MaintenancePickerSenderLike = MaintenancePickerSenderLike> {
  readonly id: number;
  readonly webContents: TSender;
  isDestroyed(): boolean;
}

export interface MaintenancePickerEventLike<
  TSender extends MaintenancePickerSenderLike = MaintenancePickerSenderLike,
  TFrame extends MaintenancePickerFrameLike = MaintenancePickerFrameLike,
> {
  readonly sender: TSender;
  readonly senderFrame?: TFrame | null;
}

export interface MaintenancePickerDocumentLike {
  readonly id: string;
  readonly signal: AbortSignal;
}

export interface MaintenanceOpenDialogResult {
  readonly canceled: boolean;
  readonly filePaths: readonly string[];
}

export interface MaintenanceWindowPickerBridgePorts<
  TWindow extends MaintenancePickerWindowLike<MaintenancePickerSenderLike>,
> {
  readOwner(): MaintenancePickerOwnerStamp | null;
  isBoundaryPending(): boolean;
  resolveMainWindow(): TWindow | null;
  isSecondaryWindow(window: TWindow): boolean;
  isTrustedWindow(window: TWindow): boolean;
  isMainShellUrl(url: string): boolean;
  windowFromSender(sender: TWindow['webContents']): TWindow | null;
  showOpenDialog(
    window: TWindow,
    options: { title: string; properties: Array<'openDirectory' | 'createDirectory'> },
  ): Promise<MaintenanceOpenDialogResult>;
  resolveTitle(purpose: MaintenanceDirectoryPickerPurpose): string;
}

function sameOwner(
  left: MaintenancePickerOwnerStamp | null,
  right: MaintenancePickerOwnerStamp | null,
): boolean {
  return Boolean(
    left &&
      right &&
      left.ownerId === right.ownerId &&
      left.ownerGeneration === right.ownerGeneration,
  );
}

export function createMaintenanceWindowPickerBridge<
  TWindow extends MaintenancePickerWindowLike<MaintenancePickerSenderLike>,
>(ports: MaintenanceWindowPickerBridgePorts<TWindow>) {
  const registry = createMaintenanceWindowPickerRegistry({
    readOwner: () => ports.readOwner(),
    isBoundaryPending: () => ports.isBoundaryPending(),
  });

  function identifyWindow(
    sender: TWindow['webContents'],
    frame: MaintenancePickerFrameLike | null | undefined,
  ): { window: TWindow; role: MaintenanceWindowRole; frame: MaintenancePickerFrameLike } | null {
    try {
      if (
        !frame ||
        sender.isDestroyed() ||
        frame !== sender.mainFrame ||
        frame.parent !== null ||
        frame.detached === true ||
        frame.isDestroyed()
      ) {
        return null;
      }
      const window = ports.windowFromSender(sender);
      if (!window || window.isDestroyed() || window.webContents !== sender || !ports.isTrustedWindow(window)) {
        return null;
      }
      const role: MaintenanceWindowRole | undefined =
        window === ports.resolveMainWindow()
          ? 'main'
          : ports.isSecondaryWindow(window)
            ? 'secondary'
            : undefined;
      if (!role) return null;
      const parsed = new URL(frame.url);
      if (role === 'secondary') {
        if (parsed.searchParams.get('secondaryWindow') !== '1') return null;
        parsed.searchParams.delete('secondaryWindow');
      }
      if (!ports.isMainShellUrl(parsed.href)) return null;
      return { window, role, frame };
    } catch {
      return null;
    }
  }

  return {
    handlePlatformRequest(
      request: unknown,
      owner: MaintenancePickerOwnerStamp,
      signal: AbortSignal,
    ) {
      return registry.handlePlatformRequest(request, owner, signal);
    },

    async withDocumentWindow<T>(
      event: MaintenancePickerEventLike<TWindow['webContents']>,
      document: MaintenancePickerDocumentLike | undefined,
      run: () => Promise<T>,
      purpose: MaintenanceDirectoryPickerPurpose = 'workspace-migration',
    ): Promise<T> {
      if (!document || !document.id.trim()) {
        throw createIpcError('PERMISSION_DENIED', 'Original maintenance document required');
      }
      document.signal.throwIfAborted();
      if (ports.isBoundaryPending()) {
        throw createIpcError('OWNER_CHANGED', 'Maintenance picker owner boundary pending');
      }
      const initialOwner = ports.readOwner();
      if (!initialOwner || !initialOwner.ownerId) {
        throw createIpcError('OWNER_CHANGED', 'Maintenance picker owner unavailable');
      }
      const frame = event.senderFrame ?? event.sender.mainFrame;
      const original = identifyWindow(event.sender, frame);
      if (!original) {
        throw createIpcError('PERMISSION_DENIED', 'Original maintenance window unavailable');
      }
      const windowId = String(original.window.id);
      const isWindowCurrent = (): boolean => {
        if (document.signal.aborted) return false;
        const current = identifyWindow(event.sender, original.frame);
        return Boolean(
          current &&
            current.window === original.window &&
            String(current.window.id) === windowId &&
            current.role === original.role &&
            current.frame === original.frame,
        );
      };
      const assertOwnerCurrent = (): void => {
        if (ports.isBoundaryPending()) {
          throw createIpcError('OWNER_CHANGED', 'Maintenance picker owner boundary pending');
        }
        if (!sameOwner(ports.readOwner(), initialOwner)) {
          throw createIpcError('OWNER_CHANGED', 'Maintenance picker owner changed');
        }
      };
      const isCurrent = (): boolean => {
        if (ports.isBoundaryPending()) return false;
        if (!sameOwner(ports.readOwner(), initialOwner)) return false;
        return isWindowCurrent();
      };

      const release = registry.registerWindow(document.id, document.signal, {
        windowId,
        windowRole: original.role,
        purpose,
        isCurrent,
        async pickDirectory(purpose, signal) {
          signal.throwIfAborted();
          assertOwnerCurrent();
          if (!isWindowCurrent()) {
            throw createIpcError('PERMISSION_DENIED', 'Original maintenance window retired');
          }
          const result = await ports.showOpenDialog(original.window, {
            title: ports.resolveTitle(purpose),
            properties: ['openDirectory', 'createDirectory'],
          });
          signal.throwIfAborted();
          assertOwnerCurrent();
          if (!isWindowCurrent()) {
            throw createIpcError('PERMISSION_DENIED', 'Original maintenance window retired');
          }
          if (result.canceled) return null;
          const selected = result.filePaths[0];
          return typeof selected === 'string' && selected.length > 0 ? selected : null;
        },
      });
      try {
        return await run();
      } finally {
        release();
      }
    },
  };
}
