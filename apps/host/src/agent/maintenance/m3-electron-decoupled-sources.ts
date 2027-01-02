import { AsyncLocalStorage } from 'node:async_hooks';
import type { Maker } from '@cindy/maker-core';
import os from 'node:os';
import path from 'node:path';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { noteSessionHidden } from '../../../../desktop/src/main/localDb/sessionFlagRegistry.js';
import { getSelectedNewMakerRoute } from '../../../../desktop/src/main/maker-host/newMakerDefaultsCache.js';
import { teammateWorkspaceDir } from '../../../../desktop/src/main/maker-ipc/botProjectMemory.js';
import {
  isMemoryTidyCadence,
  resolveLocalTidyRoutes,
  type LocalTidyInspection,
  type TidyModelAvailabilityReader,
} from '../../../../desktop/src/main/maker-ipc/globalMemoryTidy.js';
import { isValidTidyRunId } from '../../../../desktop/src/main/maker-ipc/memoryTidyChangesCore.js';
import { createGlobalMemoryTidyRuntime } from '../../../../desktop/src/main/maker-ipc/globalMemoryTidyRuntimeCore.js';
import { createCindyMemoryTidy, type CindyMemoryTidyDeps } from '../../../../desktop/src/main/maker-ipc/cindyMemoryTidyCore.js';
import { createLocalMemoryTextRequest } from '../../../../desktop/src/main/maker-ipc/cindyMemoryTidyTextCore.js';
import { createCindyMemoryTidyCommands } from '../../../../desktop/src/main/maker-ipc/memoryTaskCore.js';
import type { TidyTurnResources } from '../../../../desktop/src/main/maker-ipc/memoryTidyTurnCore.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { setWorktreeAutoCleanupPolicy } from '../../../../desktop/src/main/worktree/autoCleanupPolicyCore.js';
import { parseWorktreePolicy } from '../../../../desktop/src/main/worktree/worktreeMaintenanceInputCore.js';
import { worktreeMaintenancePolicyStore } from './worktreeMaintenanceCore.js';

interface MaintenanceGrant {
  assertAuthorized(): void;
  assertWritable(): void;
}

type TextPorts = Parameters<typeof createLocalMemoryTextRequest<Maker>>[0];

interface MaintenancePorts {
  cindyMemory: Pick<CindyMemoryTidyDeps, 'getManager'> & Pick<TextPorts, 'getMaker' | 'requestUtilityText'>;
  getMaker: TidyTurnResources['getMaker'];
  getRunningSessionChecker?(): ((sessionId: string) => boolean) | null;
  inspectModel?(): Promise<LocalTidyInspection | null>;
  readSubscriptionPoolModelAvailability: TidyModelAvailabilityReader;
  demotedBotIds(): readonly string[];
  policyChanged(): void;
  sessionPatched(id: string, patch: { hiddenAt?: string; status?: 'archived'; updatedAt?: string }): void;
  log: { info(message: string, fields?: Record<string, unknown>): void; warn(message: string, fields?: Record<string, unknown>): void };
}

export function createHostMaintenanceLeafCommands(ports: MaintenancePorts) {
  if (typeof ports.readSubscriptionPoolModelAvailability !== 'function')
    throwIpcError('PRECONDITION_FAILED', 'Tidy quota availability reader unavailable');
  const db = getCurrentDbClientSnapshot();
  const owner = activeOwnerScopeKey();
  const profile = getUserDataDir();
  const root = ownerScopedUserDataPath();
  if (!db || db.userId !== getActiveDataOwnerPushStamp().dataOwnerId || isAppSessionBoundaryPending())
    throwIpcError('PRECONDITION_FAILED', 'Maintenance account unavailable');
  const storage = worktreeMaintenancePolicyStore(profile);
  const context = new AsyncLocalStorage<{ grant: MaintenanceGrant; refusal?: { error: unknown } }>();
  let background: (() => MaintenanceGrant) | null = null;
  function inspectModel() {
    return ports.inspectModel ?? throwIpcError('PRECONDITION_FAILED', 'Tidy model inspection unavailable');
  }
  function authorized() {
    const request = context.getStore();
    if (!request || db !== getCurrentDbClientSnapshot() || owner !== activeOwnerScopeKey()
      || isAppSessionBoundaryPending() || profile !== getUserDataDir())
      throwIpcError('PRECONDITION_FAILED', 'Maintenance account changed');
    request.grant.assertAuthorized();
    return request;
  }
  function writable() {
    const request = authorized();
    if (request.refusal) throw request.refusal.error;
    try { request.grant.assertWritable(); }
    catch (error) { request.refusal = { error }; throw error; }
  }
  function updateSession(sql: string, id: string, now: number) {
    const withDatabase = db?.client.withMemberDatabase;
    if (!withDatabase) throwIpcError('PRECONDITION_FAILED', 'Maintenance database unavailable');
    return withDatabase(database => database.transaction(() => {
      writable();
      const result = database.prepare(sql).run(now, id);
      writable();
      return result.changes;
    }).immediate());
  }
  const listLocalTeammates = async () => {
    authorized();
    const rows = await db.client.query<{ id: string; name: string; config: string | null }>(
      'SELECT p.id, p.display_name AS name, v.capabilities_json AS config FROM bot_profiles p '
      + "LEFT JOIN bot_profile_versions v ON v.bot_id = p.id AND v.version = p.current_version WHERE p.status IN ('active','paused')",
    );
    authorized();
    const demoted = new Set(ports.demotedBotIds());
    return rows.filter(row => !demoted.has(row.id)).map(row => ({
      botId: row.id, displayName: row.name, workspace: teammateWorkspaceDir(root, row.id),
      memoryEnabled: JSON.parse(row.config ?? '{}')?.memory !== false,
    }));
  };
  const resolveRoutes = async () => {
    const inspected = await inspectModel()();
    writable();
    return resolveLocalTidyRoutes(
      inspected,
      getSelectedNewMakerRoute(owner),
      (providerId, model) => ports.readSubscriptionPoolModelAvailability(providerId, model),
      writable,
    );
  };
  const cindyMemory = createCindyMemoryTidy({
    readOwnerRoot: () => { authorized(); return root; },
    assertCurrent: writable,
    getManager: ports.cindyMemory.getManager,
    requestText: createLocalMemoryTextRequest({ ...ports.cindyMemory, resolveRoutes }),
    log: ports.log,
  });
  const cindyMemoryCommands = createCindyMemoryTidyCommands(() => cindyMemory);
  const coordinator = createGlobalMemoryTidyRuntime({
    readOwnerRoot: () => { authorized(); return root; },
    assertCurrent: authorized,
    assertWritable: writable,
    getRunningSessionChecker: ports.getRunningSessionChecker,
    log: ports.log,
    globalSkillsDir: path.join(os.homedir(), '.agents', 'skills'),
    async scheduled(run) {
      const issue = background ?? throwIpcError('PRECONDITION_FAILED', 'Memory tidy scheduler stopped');
      const grant = issue();
      const current = () => { if (background !== issue) throwIpcError('PRECONDITION_FAILED', 'Memory tidy scheduler stopped'); };
      return context.run({
        grant: {
          assertAuthorized() { current(); grant.assertAuthorized(); },
          assertWritable() { current(); grant.assertWritable(); },
        },
      }, run);
    },
    listLocalTeammates,
    tidyCindyMemory: cadence => cindyMemory.run({ cadence }),
    turn: {
      getMaker: ports.getMaker,
      resolveRoutes,
      async hide(id) {
        const now = Date.now();
        const changes = updateSession("UPDATE sessions SET hidden_at = ? WHERE id = ? AND status != 'deleted' AND hidden_at IS NULL", id, now);
        authorized();
        if (changes) {
          noteSessionHidden(id, true, db.client);
          ports.sessionPatched(id, { hiddenAt: new Date(now).toISOString() });
        }
      },
      async archive(id) {
        const now = Date.now();
        const changes = updateSession("UPDATE sessions SET status = 'archived', updated_at = ? WHERE id = ? AND status = 'active'", id, now);
        authorized();
        if (changes) ports.sessionPatched(id, { status: 'archived', updatedAt: new Date(now).toISOString() });
      },
      warn: (message, fields) => ports.log.warn(message, fields),
    },
  });
  function admitted<T>(grant: MaintenanceGrant, run: () => T | Promise<T>) {
    return context.run({ grant }, async () => {
      writable();
      const result = await run();
      const { refusal } = authorized();
      if (refusal) throw refusal.error;
      return result;
    });
  }
  return {
    'worktree:set-auto-cleanup-policy': (grant: MaintenanceGrant, input: unknown) => admitted(grant, () => {
      const result = setWorktreeAutoCleanupPolicy(parseWorktreePolicy(input), storage, writable);
      authorized();
      ports.policyChanged();
      return result;
    }),
    'maker:memory:tidy-status': (grant: MaintenanceGrant) => admitted(grant, coordinator.getStatus),
    'maker:memory:tidy-set-cadence': (grant: MaintenanceGrant, cadence: unknown) => admitted(grant, () => {
      if (cadence !== null && !isMemoryTidyCadence(cadence)) throwIpcError('INVALID_ARGUMENT', 'invalid memory tidy cadence');
      return coordinator.setCadence(cadence);
    }),
    'maker:memory:tidy-run': (grant: MaintenanceGrant) => admitted(grant, () => {
      inspectModel();
      return coordinator.run({ manual: true });
    }),
    'maker:memory:tidy-run-detail': (grant: MaintenanceGrant, runId: unknown) => admitted(grant, () => {
      if (!isValidTidyRunId(runId)) throwIpcError('INVALID_ARGUMENT', 'invalid memory tidy run id');
      return coordinator.getRunChangeDetail(runId);
    }),
    'maker:memory:tidy-run-undo': (grant: MaintenanceGrant, runId: unknown) => admitted(grant, () => {
      if (!isValidTidyRunId(runId)) throwIpcError('INVALID_ARGUMENT', 'invalid memory tidy run id');
      return coordinator.undoRun(runId);
    }),
    'maker:memory:cindy-tidy-status': (grant: MaintenanceGrant) => admitted(grant, cindyMemoryCommands.status),
    'maker:memory:cindy-tidy-run': (grant: MaintenanceGrant) => admitted(grant, cindyMemoryCommands.run),
    'maker:memory:cindy-tidy-undo': (grant: MaintenanceGrant, id: unknown) =>
      admitted(grant, () => cindyMemoryCommands.undo(id)),
    'maker:memory:cindy-tidy-set-enabled': (grant: MaintenanceGrant, enabled: unknown) =>
      admitted(grant, () => cindyMemoryCommands.setEnabled(enabled)),
    startTidy(grant: () => MaintenanceGrant) {
      inspectModel();
      context.run({ grant: grant() }, writable);
      background = grant;
      coordinator.start();
    },
    stopTidy() {
      background = null;
      coordinator.stop();
    },
  };
}
