import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDbMaintenanceCommands, type LocalDbMaintenanceIpcDeps } from '../../../desktop/src/main/localDb/ipc/maintenance.js';
import { createWorkspaceMigrationCommands, type WorkspaceMigrationIpcDeps } from '../../../desktop/src/main/workspace-migration/ipc.js';
import { createSetupMigrationService, type SetupMigrationServiceDeps } from '../../../desktop/src/main/setup-migration/service.js';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import { workspaceMoveStatus, type WorkspaceMaintenanceCheck } from '../../../desktop/src/main/workspace-migration/service.js';

import type { DbSlimmingResult, DbSlimmingFailureReason } from '../../../desktop/src/shared/localDbMaintenance.js';
import { readAtomicFileSync } from '../../../desktop/src/main/utils/atomicWriteFile.js';
import { dbSlimmingResultPath } from '../../../desktop/src/main/localDb/maintenanceStore.js';
import { getWorkspaceMigrationStartupProgress } from '../../../desktop/src/main/workspace-migration/startupState.js';

interface MaintenanceImportPorts {
  database: LocalDbMaintenanceIpcDeps;
  workspace: WorkspaceMigrationIpcDeps & { bindMaintenance: WorkspaceMaintenanceCheck };
  setup: SetupMigrationServiceDeps;
}

type Lease = { assertCurrent(): void; assertDeliveryCurrent?(): void };

export function assertMaintenanceDelivery(lease: Lease) {
  if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
  else lease.assertCurrent();
}

export function createMaintenanceScope(lease: Lease, assertDelivery = () => assertMaintenanceDelivery(lease)) {
  const retirement = new AbortController();
  const pending = new Set<Promise<unknown>>();
  function check() {
    if (retirement.signal.aborted) throwIpcError('PRECONDITION_FAILED', 'Maintenance controller retired');
    lease.assertCurrent();
  }
  check();
  function current<A extends unknown[], R>(run: (...args: A) => R) {
    return (...args: A) => {
      check();
      return run(...args);
    };
  }
  function admitted<A extends unknown[], R>(run: (...args: A) => R, after = check) {
    return async (...args: A): Promise<Awaited<R>> => {
      check();
      const result = Promise.resolve().then(() => {
        check();
        return run(...args);
      });
      pending.add(result);
      try {
        const value = await result;
        after();
        return value;
      } finally {
        pending.delete(result);
      }
    };
  }

  function committed<A extends unknown[], R>(run: (...args: A) => R) {
    return admitted(run, () => {
      retirement.signal.throwIfAborted();
      assertDelivery();
    });
  }
  return { check, current, admitted, committed, signal: retirement.signal, async drain() {
    retirement.abort();
    await Promise.allSettled(pending);
  } };
}

type Scope = ReturnType<typeof createMaintenanceScope>;

export function createDatabaseMaintenance(scope: Scope, ports: MaintenanceImportPorts['database']) {
  const { check, admitted } = scope;
  const db = createDbMaintenanceCommands({
    ...ports,
    isOwnerCurrent(owner) {
      check();
      return ports.isOwnerCurrent(owner);
    },
  });
  return {
    scan: createMaintenanceScan(scope, db)!,
    chooseBackupDirectory: admitted(db.chooseBackupDirectory),
    schedule: admitted(db.schedule),
    lastResult: admitted(db.getLastResult),
    cancelStartup: scope.committed(db.cancelStartup),
  };
}

export function createWorkspaceMaintenance(scope: Scope, ports: MaintenanceImportPorts['workspace']) {
  const { check, current, admitted } = scope;
  const workspace = createWorkspaceMigrationCommands({
    ...ports,
    bindMaintenance: current(ports.bindMaintenance),
    relaunch(botId) {
      check();
      ports.relaunch(botId);
    },
    isOwnerCurrent(owner) {
      check();
      return ports.isOwnerCurrent(owner);
    },
  });
  return {
    status: admitted(workspace.getStatus),
    chooseTarget: admitted(workspace.chooseTarget),
    schedule: scope.committed(workspace.schedule),
    cancel: scope.committed(workspace.cancel),
    restart: scope.committed(workspace.restartForPending),
    startupProgress: admitted(workspace.startupProgress),
  };
}

export function createSetupMaintenance(scope: Scope, ports: MaintenanceImportPorts['setup']) {
  const { current, admitted } = scope;
  const setup = createSetupMigrationService({
    ...ports,
    ownerKey: current(ports.ownerKey),
    writeState: current(ports.writeState),
    apply: {
      ...ports.apply,
      installPlugin: current(ports.apply.installPlugin),
      installSkill: current(ports.apply.installSkill),
      setPluginEnabled: current(ports.apply.setPluginEnabled),
      setSkillEnabled: current(ports.apply.setSkillEnabled),
      addMarketSource: current(ports.apply.addMarketSource),
    },
  });

  return {
    preview: admitted(setup.preview),
    apply: admitted((...args: Parameters<typeof setup.applyWindowRequest>) => {
      const [raw, sender, confirm, report] = args;
      return setup.applyWindowRequest(raw, sender, current(confirm), current(report));
    }),
  };
}

export function createMaintenanceScan(scope: Scope, scanner: Pick<ReturnType<typeof createDbMaintenanceCommands>, 'scan'> | null) {
  return scanner ? scope.admitted(scanner.scan) : null;
}

export function createMaintenanceResultReader(scope: Scope, ownerId: string, profileDir: string) {
  return scope.admitted((): DbSlimmingResult | null => {
    const raw = readAtomicFileSync(dbSlimmingResultPath(profileDir), { repair: false });
    if (raw === null) return null;
    const row = JSON.parse(raw);
    if (row?.ownerId !== ownerId) return null;
    const invalid = () => throwIpcError('PRECONDITION_FAILED', 'Invalid maintenance result');
    const { id, status, finishedAt, archiveAgeMonths } = row;
    if (typeof id !== 'string' || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id) ||
        !Number.isFinite(finishedAt) || !['7-days', 1, 3, 6].includes(archiveAgeMonths)) return invalid();
    if (status === 'failed') {
      const reasons: DbSlimmingFailureReason[] = ['backup-failed', 'cleanup-failed', 'database-in-use', 'insufficient-space',
        'integrity-check-failed', 'replacement-failed', 'recovery-failed'];
      if (!reasons.includes(row.reason) || typeof row.originalDatabaseRestored !== 'boolean') return invalid();
      return { id, status, finishedAt, archiveAgeMonths, reason: row.reason, originalDatabaseRestored: row.originalDatabaseRestored };
    }
    const { activeTaskCount, deletedTaskCount, archivedTaskCount, messageCount, beforeBytes, afterBytes,
      reclaimedBytes, backupCreated, backupLocation } = row;
    if (status !== 'completed' || ![deletedTaskCount, archivedTaskCount, messageCount].every(Number.isInteger) ||
        ![beforeBytes, afterBytes, reclaimedBytes].every(Number.isFinite) || typeof backupCreated !== 'boolean' ||
        (activeTaskCount !== undefined && !Number.isInteger(activeTaskCount)) ||
        (backupLocation !== undefined && !['database-directory', 'custom-directory'].includes(backupLocation))) return invalid();
    return { id, status, finishedAt, archiveAgeMonths, activeTaskCount, deletedTaskCount, archivedTaskCount, messageCount,
      beforeBytes, afterBytes, reclaimedBytes, backupCreated, backupLocation };
  });
}

export function createWorkspaceProgressReader(scope: Scope, ownerRoot: string) {
  return scope.admitted(() => getWorkspaceMigrationStartupProgress(ownerRoot));
}

export function createWorkspaceStatusReader(scope: Scope,
  ports: Pick<WorkspaceMigrationIpcDeps, 'captureOwner' | 'isOwnerCurrent' | 'assertLocalBuddy' | 'canSchedule'>) {
  const owner = ports.captureOwner();
  if (!owner) return null;
  const check = () => {
    scope.check();
    if (!ports.isOwnerCurrent(owner)) throwIpcError('PRECONDITION_FAILED', 'Maintenance owner changed');
  };
  return scope.admitted(async (botId: unknown) => {
    check();
    if (typeof botId !== 'string' || !botId || botId.length > 200 || !teammateFolderName(botId))
      throwIpcError('INVALID_PARAMS', 'Invalid buddy id');
    await ports.assertLocalBuddy(botId);
    check();
    const { source, currentTarget, workspaceAvailable, startupWarning, phase, target, error, backupRemaining, backup } =
      await workspaceMoveStatus(owner.ownerRoot, botId);
    check();
    return { botId, source, currentTarget, workspaceAvailable, startupWarning, phase, target, error, backupRemaining,
      backup, canSchedule: ports.canSchedule() };
  });
}

export function createHostMaintenanceImportStage5(
  lease: Lease,
  createPorts: (assertCurrent: () => void, retirement: AbortSignal) => MaintenanceImportPorts,
) {
  const scope = createMaintenanceScope(lease);
  const ports = createPorts(scope.check, scope.signal);
  return {
    database: createDatabaseMaintenance(scope, ports.database),
    workspace: createWorkspaceMaintenance(scope, ports.workspace),
    setup: createSetupMaintenance(scope, ports.setup),
    drain: scope.drain,
  };
}
