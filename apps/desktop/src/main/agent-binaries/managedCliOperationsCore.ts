import { throwIpcError } from '../utils/ipcValidate.js';
import type { ManagedCliCleanupFailure, ManagedCliKind } from './disabledEnginesCore.js';
import type { PrepareResult } from './types.js';

export type ManagedCliAction = 'install' | 'uninstall' | 'cleanup';

export interface ManagedCliOperationResult {
  disabled: boolean;
  lockedByEnv: boolean;
  cleanupIncomplete?: boolean;
  hasResidualFiles?: boolean;
}

export interface ManagedCliOperationPorts {
  isEnvDisabled(kind: ManagedCliKind): boolean;
  isDisabled(kind: ManagedCliKind): boolean;
  setDisabled(kind: ManagedCliKind, disabled: boolean): void;
  hasResidualFiles(kind: ManagedCliKind): boolean;
  install(kind: ManagedCliKind): Promise<PrepareResult>;
  uninstall(kind: ManagedCliKind): Promise<{ failures: ManagedCliCleanupFailure[] }>;
  abortBackgroundUpdate(kind: ManagedCliKind): Promise<void>;
  stopRuntime(kind: ManagedCliKind): Promise<unknown>;
  clearVersionCache(): void;
  notifyChanged(kind: ManagedCliKind): Promise<unknown>;
}

interface ManagedCliOperation {
  action: ManagedCliAction;
  interrupted: boolean;
}

export function createManagedCliOperations(ports: ManagedCliOperationPorts) {
  const inFlight = new Map<ManagedCliKind, ManagedCliOperation>();

  function saveDisabled(kind: ManagedCliKind): void {
    try {
      ports.setDisabled(kind, true);
    } catch (error) {
      console.warn('Managed CLI state could not be saved', { kind, code: (error as NodeJS.ErrnoException)?.code ?? 'unknown' });
      throwIpcError('INTERNAL', 'managed cli state could not be saved');
    }
  }

  async function uninstall(kind: ManagedCliKind): Promise<ManagedCliOperationResult> {
    await ports.abortBackgroundUpdate(kind);
    await ports.stopRuntime(kind);
    ports.clearVersionCache();
    const result = await ports.uninstall(kind);
    const cleanupIncomplete = result.failures.length > 0;
    if (cleanupIncomplete) {
      console.warn('Managed CLI uninstall incomplete', {
        kind,
        failedCount: result.failures.length,
        reasons: result.failures.map(({ targetKind, stage, code }) => ({ targetKind, stage, code })),
      });
    }
    await ports.notifyChanged(kind);
    return {
      disabled: true,
      lockedByEnv: ports.isEnvDisabled(kind),
      cleanupIncomplete,
      hasResidualFiles: cleanupIncomplete || ports.hasResidualFiles(kind),
    };
  }

  async function install(kind: ManagedCliKind, operation: ManagedCliOperation): Promise<ManagedCliOperationResult> {
    if (ports.isEnvDisabled(kind)) {
      throwIpcError('PRECONDITION_FAILED', 'engine disabled by environment');
    }
    const prepared = await ports.install(kind);
    if (!prepared.ready) {
      console.warn('Managed CLI install failed', { kind, error: prepared.error ?? 'unknown' });
      throwIpcError('INTERNAL', 'managed cli install failed');
    }
    ports.clearVersionCache();
    if (!operation.interrupted) await ports.notifyChanged(kind);
    if (operation.interrupted) throwIpcError('PRECONDITION_FAILED', 'managed cli install interrupted by uninstall');
    return { disabled: false, lockedByEnv: false, cleanupIncomplete: false, hasResidualFiles: false };
  }

  return {
    async run(kind: ManagedCliKind, action: ManagedCliAction): Promise<ManagedCliOperationResult> {
      const current = inFlight.get(kind);
      if (current && (action !== 'uninstall' || current.action !== 'install')) {
        throwIpcError('PRECONDITION_FAILED', 'managed cli operation already in progress');
      }
      if (action === 'cleanup' && !ports.isDisabled(kind)) {
        throwIpcError('PRECONDITION_FAILED', 'managed cli is installed again');
      }
      if (action !== 'install') saveDisabled(kind);
      if (current) current.interrupted = true;
      const operation: ManagedCliOperation = { action, interrupted: false };
      inFlight.set(kind, operation);
      try {
        return await (action === 'install' ? install(kind, operation) : uninstall(kind));
      } finally {
        if (inFlight.get(kind) === operation) inFlight.delete(kind);
      }
    },
  };
}
