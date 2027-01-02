import { lstatSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { teammateFolderName } from '@cindy/maker-shared/teammate-project';
import type { WorkspaceMigrationScheduleInput, WorkspaceMigrationStartupProgress } from '../../../../desktop/src/shared/workspaceMigration.js';
import { activeOwnerScopeKey, getActiveDataOwnerPushStamp, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../../desktop/src/main/appSessionState.js';
import { isDeviceLinkInvoke } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createWorkspaceMigrationCommands } from '../../../../desktop/src/main/workspace-migration/ipc.js';
import { requestWorkspaceMove, withWorkspaceMaintenanceLaunch, workspaceMoveStatus, type WorkspaceMaintenanceCheck } from '../../../../desktop/src/main/workspace-migration/service.js';
import { workspaceEntryIdentity } from '../../../../desktop/src/main/workspace-migration/tree.js';
import { assertMaintenanceDelivery } from '../../assembly/maintenance-import-stage5.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import { captureHostTaskWriteAdmission } from '../provisional-session-commit.js';
import type { DbWorkspaceMaintenancePorts } from './maintenanceRuntime.js';

type Receipt = Parameters<WorkspaceMaintenanceCheck>[0];
type Startup = { profile: string; ownerId: string; scopeKey: string; generation: string };
type Producer = Startup & {
  signal: AbortSignal;
  observe(signal: AbortSignal): Promise<Startup & { progress: WorkspaceMigrationStartupProgress | null }>;
};
type Action = { registration: DocumentRegistration; signal: AbortSignal; assertCurrent(): void };
export interface WorkspaceJobPorts extends Omit<DbWorkspaceMaintenancePorts, 'queueBusy' | 'getMaker'> {
  canSchedule(): boolean;
  selectTargetParentDirectory(action: Action): Promise<{ registration: DocumentRegistration; parent: string } | null>;
  bindMaintenance(receipt: Receipt, action: Action): Promise<void>;
  relaunchDesktop?(botId: string, receipt: Receipt, action: Action): void | Promise<void>;
  startup?(): Producer | null;
}

function deny(): never {
  throwIpcError('PRECONDITION_FAILED', 'Workspace maintenance context changed or unavailable');
}

function physical(dir: string) {
  const stat = lstatSync(dir, { bigint: true });
  if (!stat.isDirectory() || !stat.ino || realpathSync.native(dir) !== dir) deny();
  return workspaceEntryIdentity(stat);
}

function progressOf(progress: WorkspaceMigrationStartupProgress | null) {
  if (progress === null) return null;
  if (!progress) deny();
  const { requestId, phase, progress: value, copiedBytes, totalBytes, currentIndex, totalCount, startedAt, updatedAt } = progress;
  if (typeof requestId !== 'string' || !requestId || !['preparing', 'copying', 'verifying', 'switching', 'cleaning'].includes(phase) ||
      !Number.isFinite(value) || value < 0 || value > 100 || currentIndex < 1 || currentIndex > totalCount || updatedAt < startedAt ||
      ![copiedBytes, totalBytes, currentIndex, totalCount, startedAt, updatedAt].every(n => Number.isSafeInteger(n) && n >= 0)) deny();
  return { requestId, phase, progress: value, copiedBytes, totalBytes, currentIndex, totalCount, startedAt, updatedAt };
}

export function createWorkspaceJobOwner(ports: WorkspaceJobPorts) {
  const profile = realpathSync.native(ports.profileDir);
  const lease = ports.lease() ?? deny();
  const db = getCurrentDbClientSnapshot() ?? deny();
  const { dataOwnerId, ownerGeneration } = getActiveDataOwnerPushStamp();
  const ownerId = dataOwnerId ?? deny();
  const scopeKey = activeOwnerScopeKey(), ownerRoot = ownerScopedUserDataPath();
  const identity = physical(profile);
  const lifetime = new AbortController();
  const grants = new Map<string, {
    registration: DocumentRegistration; life: AbortSignal; botId: string; target: string; parentId: string; expires: number;
  }>();

  function forCall(ctx: HostIpcHandlerContext, document: RequestDocumentScope) {
    const { registration } = document;
    const life = getHostDocumentLifetime(ctx);
    const signal = AbortSignal.any([life, lifetime.signal, document.signal, registration.signal, ctx.signal]);
    const role = ports.documentRole(registration.document);
    const authority = ports.taskWriteAdmission;
    const admitted = captureHostTaskWriteAdmission(authority, { owner: ctx.owner, signal });
    const homes = ports.homes();
    let used = false;
    function deliver() {
      if (signal.aborted || ctx.caller !== 'local' || isDeviceLinkInvoke() || !ctx.assertCallerAuthorized ||
          (role !== 'main' && role !== 'secondary') || ports.documentRole(registration.document) !== role ||
          ctx.callerDocument !== registration.document || document.registration !== registration || getHostDocumentLifetime(ctx) !== life ||
          isAppSessionBoundaryPending() || activeOwnerScopeKey() !== scopeKey || ownerScopedUserDataPath() !== ownerRoot ||
          [registration.owner, ctx.owner].some(s => s.dataOwnerId !== ownerId || s.ownerGeneration !== ownerGeneration) ||
          lease.profile !== profile || ports.lease() !== lease || realpathSync.native(getUserDataDir()) !== profile ||
          physical(profile) !== identity || db.userId !== ownerId || getCurrentDbClientSnapshot() !== db) deny();
      document.assertCurrent();
      ctx.assertCallerAuthorized();
      assertMaintenanceDelivery(lease);
    }
    function begin() {
      if (used) deny();
      used = true;
      deliver();
    }
    function guard(check: () => void) {
      if (!ctx.registerReplyCheck) deny();
      ctx.registerReplyCheck(() => { try { check(); return true; } catch { return false; } });
    }
    guard(deliver);
    function local(botId: string) {
      if (!homes || ports.homes() !== homes || homes.isShadowed(botId) || !homes.isHomeHere(botId)) deny();
    }
    function writable(botId: string) {
      deliver();
      local(botId);
      lease.assertCurrent();
      admitted();
    }
    function write(botId: string) {
      writable(botId);
      if (!ports.canSchedule()) deny();
    }
    async function assertLocalBuddy(
      botId: string,
      after = () => write(botId),
      before = () => write(botId),
    ) {
      if (typeof botId !== 'string' || !botId || botId.length > 200 || !teammateFolderName(botId)) deny();
      before();
      const row = await db.client.queryOne<{ status: string }>('SELECT status FROM bot_profiles WHERE id = ?', [botId]);
      if (!row || row.status === 'deleting') deny();
      after();
    }
    function action(assertCurrent: () => void): Action {
      return { registration, signal, assertCurrent };
    }
    async function restart(botId: string, committed: boolean, expected?: string): Promise<boolean | 'refused'> {
      const relaunch = ports.relaunchDesktop ?? deny();
      const ready = () => {
        deliver();
        try { write(botId); } catch (error) {
          if (!committed) throw error;
          deliver();
          return false;
        }
        return true;
      };
      if (!ready()) return false;
      const receipt = await withWorkspaceMaintenanceLaunch(ownerRoot, async receipts => {
        const status = await workspaceMoveStatus(ownerRoot, botId);
        if (!ready() || status.phase !== 'pending') return null;
        const pending = receipts.find(r => r.botId === botId) ?? deny();
        if (expected && pending.id !== expected) deny();
        await assertLocalBuddy(botId, deliver);
        return ready() ? pending : null;
      });
      if (!receipt || !ready()) return false;
      try {
        await relaunch(botId, receipt, action(() => write(botId)));
      } catch (error) {
        if (!committed) throw error;
        deliver();
        return 'refused';
      }
      deliver();
      return true;
    }
    return {
      async chooseTarget(botId: string, useDefault = false) {
        begin();
        const owner = { ownerId, ownerRoot, scopeKey };
        let parent = '', parentId = '';
        const commands = createWorkspaceMigrationCommands({
          captureOwner: () => owner, isOwnerCurrent: o => { writable(botId); return o === owner; },
          canSchedule: ports.canSchedule,
          assertLocalBuddy: id => assertLocalBuddy(id, () => writable(id), () => writable(id)),
          relaunch: deny,
          async selectTargetParentDirectory() {
            writable(botId);
            const selected = await ports.selectTargetParentDirectory(action(() => writable(botId)));
            writable(botId);
            if (!selected) return null;
            if (selected.registration !== registration || !path.isAbsolute(selected.parent)) deny();
            parent = realpathSync.native(selected.parent);
            parentId = physical(parent);
            return parent;
          },
        });
        const result = await commands.chooseTarget(botId, useDefault);
        writable(botId);
        if (!('preview' in result)) return result;
        const { target, grantId } = result.preview;
        const dir = path.dirname(target);
        if (!useDefault && (dir !== parent || physical(dir) !== parentId)) deny();
        for (const [id, g] of grants) if (g.expires <= Date.now() || g.life.aborted || g.registration.signal.aborted) grants.delete(id);
        if (grants.size >= 256) deny();
        grants.set(grantId, { registration, life, botId, target, parentId: physical(dir), expires: Date.now() + 900_000 });
        return result;
      },
      async schedule(input: WorkspaceMigrationScheduleInput) {
        begin();
        const { botId, grantId, restartNow } = input ?? deny();
        if (typeof restartNow !== 'boolean' || (restartNow && !ports.relaunchDesktop) || !ports.bindMaintenance) deny();
        const grant = grants.get(grantId);
        if (!grant || grant.registration !== registration || grant.life !== life || grant.botId !== botId) deny();
        grants.delete(grantId);
        const check = () => {
          write(botId);
          if (grant.expires <= Date.now() || physical(path.dirname(grant.target)) !== grant.parentId) deny();
        };
        check();
        await assertLocalBuddy(botId);
        let bound: string | undefined;
        const raw = await requestWorkspaceMove(ownerRoot, botId, grant.target, check, signal, async receipt => {
          check();
          await ports.bindMaintenance(receipt, action(check));
          check();
          await assertLocalBuddy(botId);
          bound = receipt.id;
        });
        deliver();
        const { source, currentTarget, workspaceAvailable, startupWarning, phase, target, error, backupRemaining, backup } = raw;
        const status = { botId, source, currentTarget, workspaceAvailable, startupWarning, phase, target, error, backupRemaining, backup, canSchedule: ports.canSchedule() };
        const launched = restartNow && phase === 'pending' && !!bound ? await restart(botId, true, bound) : false;
        deliver();
        return launched === 'refused' ? { status, relaunching: true, restartRefused: true as const } : { status, relaunching: launched };
      },
      async restart(botId: string) {
        begin();
        await assertLocalBuddy(botId, () => writable(botId), () => writable(botId));
        if (!ports.relaunchDesktop) deny();
        const status = await workspaceMoveStatus(ownerRoot, botId);
        if (status.phase !== 'pending') {
          writable(botId);
          return { relaunching: false };
        }
        write(botId);
        return { relaunching: (await restart(botId, false)) === true };
      },
      async startupProgress() {
        begin();
        const producer = ports.startup?.() ?? deny();
        const { generation, signal: online } = producer;
        const matches = (s: Startup) => s.profile === profile && s.ownerId === ownerId && s.scopeKey === scopeKey && s.generation === generation;
        const current = () => {
          deliver();
          if (typeof generation !== 'string' || !generation || online.aborted || producer.signal !== online || ports.startup?.() !== producer || !matches(producer)) deny();
        };
        current();
        guard(current);
        const snapshot = await producer.observe(AbortSignal.any([signal, online]));
        current();
        if (!snapshot || !matches(snapshot)) deny();
        return progressOf(snapshot.progress);
      },
    };
  }
  return { forCall, close() { lifetime.abort(); grants.clear(); } };
}
