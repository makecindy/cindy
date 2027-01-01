export function ghostReinstallCleanupErrorKey(code: string | undefined): string | undefined {
  switch (code) {
    case 'GHOST_REINSTALL_CLEANUP_PENDING':
      return 'settings.ghosts.errors.reinstallCleanupPending';
    case 'GHOST_REINSTALL_STARTUP_CLEANUP_PENDING':
      return 'settings.ghosts.errors.reinstallStartupCleanupPending';
  }
}

export function pluginRestartRequiredKey(): string {
  const api = (globalThis as { electronAPI?: { hostClientMode?: boolean; hostServiceRestart?: unknown } }).electronAPI;
  if (api?.hostClientMode !== true) return 'settings.ghosts.errors.restartRequired';
  return api.hostServiceRestart
    ? 'settings.ghosts.errors.restartRequiredHostService'
    : 'settings.ghosts.errors.restartRequiredHost';
}

export function ghostRecoveryErrorKey(code: string | undefined): string | undefined {
  return code === 'GHOST_RESTART_REQUIRED'
    ? pluginRestartRequiredKey()
    : ghostReinstallCleanupErrorKey(code);
}

export function ghostInstallErrorKey(code: string | undefined): string {
  const recovery = ghostRecoveryErrorKey(code);
  if (recovery) return recovery;
  switch (code) {
    case 'GHOST_FILE_INVALID':
      return 'settings.ghosts.errors.fileInvalid';
    case 'GHOST_HOST_UNSUPPORTED':
      return 'settings.ghosts.errors.hostUnsupported';
    case 'ALREADY_EXISTS':
      return 'settings.ghosts.errors.alreadyInstalled';
    case 'GHOST_COMMAND_CONFLICT':
      return 'settings.ghosts.errors.commandConflict';
    case 'GHOST_ID_RESERVED':
      return 'settings.ghosts.errors.idReserved';
    case 'GHOST_BROKER_MANUAL_INSTALL_NOT_AUTHORIZED':
      return 'settings.ghosts.errors.brokerManualInstallNotAuthorized';
    case 'GHOST_BROKER_REDIRECT_PORT_REQUIRED':
      return 'settings.ghosts.errors.brokerRedirectPortRequired';
    case 'NOT_FOUND':
      return 'settings.ghosts.errors.sourceMissing';
    default:
      return 'settings.ghosts.errors.generic';
  }
}
