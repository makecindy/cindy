import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createDbMaintenanceCommands, type LocalDbMaintenanceIpcDeps } from '../../../desktop/src/main/localDb/ipc/maintenance.js';
import { createWorkspaceMigrationCommands, type WorkspaceMigrationIpcDeps } from '../../../desktop/src/main/workspace-migration/ipc.js';
import { createSetupMigrationService, type SetupMigrationServiceDeps } from '../../../desktop/src/main/setup-migration/service.js';
import type { WorkspaceMaintenanceCheck } from '../../../desktop/src/main/workspace-migration/service.js';

interface MaintenanceImportPorts {
  database: LocalDbMaintenanceIpcDeps;
  workspace: WorkspaceMigrationIpcDeps & { bindMaintenance: WorkspaceMaintenanceCheck };
  setup: SetupMigrationServiceDeps;
}

export function createHostMaintenanceImportStage5(
  lease: { assertCurrent(): void },
  createPorts: (assertCurrent: () => void, retirement: AbortSignal) => MaintenanceImportPorts,
) {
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
  const ports = createPorts(check, retirement.signal);
  const db = createDbMaintenanceCommands({
    ...ports.database,
    isOwnerCurrent(owner) {
      check();
      return ports.database.isOwnerCurrent(owner);
    },
  });
  const workspace = createWorkspaceMigrationCommands({
    ...ports.workspace,
    bindMaintenance: current(ports.workspace.bindMaintenance),
    relaunch(botId) {
      check();
      ports.workspace.relaunch(botId);
    },
    isOwnerCurrent(owner) {
      check();
      return ports.workspace.isOwnerCurrent(owner);
    },
  });
  const setup = createSetupMigrationService({
    ...ports.setup,
    ownerKey: current(ports.setup.ownerKey),
    writeState: current(ports.setup.writeState),
    apply: {
      ...ports.setup.apply,
      installPlugin: current(ports.setup.apply.installPlugin),
      installSkill: current(ports.setup.apply.installSkill),
      setPluginEnabled: current(ports.setup.apply.setPluginEnabled),
      setSkillEnabled: current(ports.setup.apply.setSkillEnabled),
      addMarketSource: current(ports.setup.apply.addMarketSource),
    },
  });

  function admitted<A extends unknown[], R>(run: (...args: A) => R) {
    return async (...args: A): Promise<Awaited<R>> => {
      check();
      const result = Promise.resolve().then(() => {
        check();
        return run(...args);
      });
      pending.add(result);
      try {
        const value = await result;
        check();
        return value;
      } finally {
        pending.delete(result);
      }
    };
  }

  return {
    database: {
      scan: admitted(db.scan),
      chooseBackupDirectory: admitted(db.chooseBackupDirectory),
      schedule: admitted(db.schedule),
      lastResult: admitted(db.getLastResult),
      cancelStartup: admitted(db.cancelStartup),
    },
    workspace: {
      status: admitted(workspace.getStatus),
      chooseTarget: admitted(workspace.chooseTarget),
      schedule: admitted(workspace.schedule),
      cancel: admitted(workspace.cancel),
      restart: admitted(workspace.restartForPending),
      startupProgress: admitted(workspace.startupProgress),
    },
    setup: {
      preview: admitted(setup.preview),
      apply: admitted((...args: Parameters<typeof setup.applyWindowRequest>) => {
        const [raw, sender, confirm, report] = args;
        return setup.applyWindowRequest(raw, sender, current(confirm), current(report));
      }),
    },
    async drain() {
      retirement.abort();
      await Promise.allSettled(pending);
    },
  };
}
