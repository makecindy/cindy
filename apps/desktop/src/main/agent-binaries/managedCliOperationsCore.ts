import { throwIpcError } from '../utils/ipcValidate.js';
import type { ManagedCliCleanupFailure, ManagedCliKind } from './disabledEnginesCore.js';
import type { PrepareResult } from './types.js';

export type ManagedCliAction = 'install' | 'uninstall';

export interface ManagedCliOperationResult {
  disabled: boolean;
  lockedByEnv: boolean;
  cleanupIncomplete?: boolean;
  hasResidualFiles?: boolean;
}

export interface ManagedCliOperationPorts {
  isEnvDisabled(kind: ManagedCliKind): boolean;
  setDisabled(kind: ManagedCliKind, disabled: boolean): void;
  hasResidualFiles(kind: ManagedCliKind): boolean;
  install(kind: ManagedCliKind): Promise<PrepareResult>;
  uninstall(kind: ManagedCliKind): Promise<{ failures: ManagedCliCleanupFailure[] }>;
  abortBackgroundUpdate(kind: ManagedCliKind): Promise<void>;
  stopRuntime(kind: ManagedCliKind): Promise<unknown>;
  clearVersionCache(): void;
  notifyChanged(kind: ManagedCliKind): Promise<unknown>;
}

export function createManagedCliOperations(ports: ManagedCliOperationPorts) {
  const inFlight = new Map<ManagedCliKind, { action: ManagedCliAction; task: Promise<ManagedCliOperationResult> }>();

  async function uninstall(kind: ManagedCliKind): Promise<ManagedCliOperationResult> {
    ports.setDisabled(kind, true);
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

  async function install(kind: ManagedCliKind): Promise<ManagedCliOperationResult> {
    if (ports.isEnvDisabled(kind)) {
      throwIpcError('PRECONDITION_FAILED', 'engine disabled by environment');
    }
    const prepared = await ports.install(kind);
    if (!prepared.ready) {
      console.warn('Managed CLI install failed', { kind, error: prepared.error ?? 'unknown' });
      throwIpcError('INTERNAL', 'managed cli install failed');
    }
    ports.clearVersionCache();
    await ports.notifyChanged(kind);
    return { disabled: false, lockedByEnv: false, cleanupIncomplete: false, hasResidualFiles: false };
  }

  return {
    async run(kind: ManagedCliKind, action: ManagedCliAction): Promise<ManagedCliOperationResult> {
      const current = inFlight.get(kind);
      const interruptsInstall = action === 'uninstall' && current?.action === 'install';
      if (current && !interruptsInstall) {
        throwIpcError('PRECONDITION_FAILED', 'managed cli operation already in progress');
      }
      const task = (action === 'uninstall' ? uninstall(kind) : install(kind)).finally(() => {
        if (inFlight.get(kind)?.task === task) inFlight.delete(kind);
      });
      inFlight.set(kind, { action, task });
      return task;
    },
  };
}
