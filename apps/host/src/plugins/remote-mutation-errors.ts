import type { InstallRejection, UninstallRejection } from '../../../desktop/src/main/cindy-brain/GhostManager.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export function throwHostPluginInstallError(rejection: InstallRejection): never {
  switch (rejection.code) {
    case 'source-not-found':
    case 'not-installed':
      throwIpcError('NOT_FOUND', 'Plugin package or installation is unavailable');
    case 'file-invalid':
      throwIpcError('GHOST_FILE_INVALID', 'Invalid plugin package');
    case 'host-unsupported':
      throwIpcError('GHOST_HOST_UNSUPPORTED', 'This computer cannot run the plugin');
    case 'already-installed':
      throwIpcError('ALREADY_EXISTS', 'Plugin is already installed');
    case 'command-conflict':
      throwIpcError('GHOST_COMMAND_CONFLICT', 'Plugin command is already in use');
    case 'uninstall-cleanup-pending':
      throwIpcError('GHOST_REINSTALL_CLEANUP_PENDING', rejection.reason);
    case 'uninstall-startup-cleanup-pending':
      throwIpcError('GHOST_REINSTALL_STARTUP_CLEANUP_PENDING', rejection.reason);
    case 'state-changed':
    case 'namespace-migration-pending':
      throwIpcError('PRECONDITION_FAILED', 'Plugin installation changed');
    default:
      throwIpcError('INTERNAL', 'Could not install the plugin');
  }
}

export function throwHostPluginMutationError(rejection: UninstallRejection): never {
  switch (rejection.code) {
    case 'not-installed':
      throwIpcError('NOT_FOUND', 'Plugin installation changed');
    case 'invalid-id':
      throwIpcError('INVALID_PARAMS', 'Invalid plugin instance');
    case 'feature-retired':
    case 'approval-required':
      throwIpcError('PRECONDITION_FAILED', 'Plugin is unavailable');
    default:
      throwIpcError('INTERNAL', 'Could not change the plugin installation');
  }
}
