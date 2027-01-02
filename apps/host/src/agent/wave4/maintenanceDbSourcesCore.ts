import { eq } from 'drizzle-orm';
import type { Maker } from '@cindy/maker-core';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { activeOwnerScopeKey, getActiveAppSession } from '../../../../desktop/src/main/appSessionState.js';
import { companionHomes, createCompanionHomeRegistry, type CompanionHomeRegistry } from '../../../../desktop/src/main/companion-cloud/homes.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../../desktop/src/main/localDb/schema.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import type { WorktreeRecycleMaintenance } from '../../../../desktop/src/main/worktree/recycleMaintenanceCore.js';
import type { createHostCompanionAssembly } from '../companion-assembly.js';
import type { createInputQueue } from '../input-queue.mjs';
import type { HostTaskWriteAdmissionDeps } from '../provisional-session-commit.js';

type RecycleCredentials = { decrypt(value: string): string };
type RecycleMaintenanceView = Pick<WorktreeRecycleMaintenance, 'isRetrySuspended'>;

export interface DbMaintenanceHomeCapture {
  homes: CompanionHomeRegistry;
  assertCurrent(): void;
  deliver(): void;
}

export interface DbMaintenanceSources {
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  getMaker(): Pick<Maker, 'listActiveSessions'> | null;
  queueBusy(sessionId: string): boolean;
  captureHome(raw: unknown, request: HostIpcHandlerContext): DbMaintenanceHomeCapture;
  canScheduleWorkspaceMaintenance?(): boolean;
  recycleCredentials?(): RecycleCredentials | null;
  recycleMaintenance?(): RecycleMaintenanceView | null;
  publishWorktreeChanged?(): void;
}

export interface DbMaintenanceSourceDeps {
  current(): boolean;
  realm(): string;
  taskWriteAdmission: HostTaskWriteAdmissionDeps;
  agentGraph(): { maker: Maker } | null | undefined;
  inputQueue(): ReturnType<typeof createInputQueue>;
  background(sessionId: string): boolean;
  companionAssembly(): ReturnType<typeof createHostCompanionAssembly> | null | undefined;
  canScheduleWorkspaceMaintenance?: () => boolean;
  credentials?: RecycleCredentials | null;
  recycleMaintenance?: () => RecycleMaintenanceView | null;
  publishWorktreeChanged?: () => void;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Host service unavailable');
}

export function createDbMaintenanceSources(deps: DbMaintenanceSourceDeps): DbMaintenanceSources {
  const graph = deps.agentGraph();
  const queue = deps.inputQueue();
  const database = getCurrentDbClientSnapshot();
  const originalMaker = graph?.maker;
  const activeDb = () => deps.current() && database !== null && database === getCurrentDbClientSnapshot();
  return {
    taskWriteAdmission: deps.taskWriteAdmission,
    getMaker: () =>
      activeDb() && graph === deps.agentGraph() && originalMaker === graph?.maker &&
      queue === deps.inputQueue() ? originalMaker ?? null : null,
    queueBusy: id =>
      Boolean(queue.isTurnRunning(id) || queue.isTurnRecovering(id) || queue.hasPendingQueuedWork(id) ||
      deps.background(id) || originalMaker?.getSession(id)?.isTurnRunning()),
    ...(deps.canScheduleWorkspaceMaintenance
      ? { canScheduleWorkspaceMaintenance: deps.canScheduleWorkspaceMaintenance }
      : {}),
    ...(deps.credentials ? { recycleCredentials: () => (activeDb() ? deps.credentials ?? null : null) } : {}),
    ...(deps.recycleMaintenance ? { recycleMaintenance: () => (activeDb() ? deps.recycleMaintenance!() : null) } : {}),
    ...(deps.publishWorktreeChanged ? { publishWorktreeChanged: () => { if (activeDb()) deps.publishWorktreeChanged!(); } } : {}),
    captureHome(raw, request) {
      if (typeof raw !== 'string' || !raw || raw.length > 200) throwIpcError('INVALID_PARAMS', 'Invalid buddy id');
      const id = raw;
      if (!database || database !== getCurrentDbClientSnapshot() || database.userId !== request.owner.dataOwnerId) unavailable();
      const readStatus = database.client.drizzle.select({ status: botProfiles.status }).from(botProfiles)
        .where(eq(botProfiles.id, id)).prepare();
      const local = getActiveAppSession().mode === 'local';
      const companion = local ? null : deps.companionAssembly() ?? unavailable();
      const binding = companion?.captureSyncBinding();
      const live = local ? companionHomes : companion?.local()?.host.homes ?? unavailable();
      const view = live.snapshot();
      if (binding && (!binding.runtime.ready() || binding.owner !== activeOwnerScopeKey() || binding.realm !== deps.realm() ||
          binding.snapshot !== database || !view.enabled || !view.selfDeviceId || live.homeOf(id) !== view.selfDeviceId))
        unavailable();
      const homes = createCompanionHomeRegistry();
      homes.update(view);
      const actor = companion?.readAuthority().actors.get(id);
      if (companion && !actor) unavailable();
      let changed = false;
      request.onReplyFinished!(live.onChange(next => {
        if (!local && queue.isHeldForDesktop() && !next.enabled) return;
        if (next.enabled !== view.enabled || next.selfDeviceId !== view.selfDeviceId ||
            homes.actorIdFor(id) !== live.actorIdFor(id) || homes.homeOf(id) !== live.homeOf(id) ||
            live.isShadowed(id)) changed = true;
      }));
      function deliver() {
        if (!deps.current() || !database || database !== getCurrentDbClientSnapshot() || changed ||
            database.userId !== request.owner.dataOwnerId || homes.isShadowed(id) || !homes.isHomeHere(id)) unavailable();
        if (companion) {
          binding!.assertDeliveryCurrent();
          if (deps.companionAssembly() !== companion || companion.readAuthority().actors.get(id) !== actor ||
              (companion.local()?.host.homes !== live && !queue.isHeldForDesktop())) unavailable();
        }
        const row = readStatus.get();
        if (!row || row.status === 'deleting') throwIpcError('NOT_FOUND', 'BUDDY_NOT_FOUND');
      }
      function assertCurrent() {
        binding?.assertCurrent();
        if (live.isShadowed(id) || !live.isHomeHere(id)) unavailable();
        deliver();
      }
      assertCurrent();
      return { homes, assertCurrent, deliver };
    },
  };
}
