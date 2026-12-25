import { realpathSync } from 'node:fs';
import { and, eq, isNull, ne } from 'drizzle-orm';
import { sessionProjectDirectory } from '@cindy/maker-shared/worktree-paths';
import { findSshDraftProjectRows } from '../../../../desktop/src/main/git-context/sshDraftProjectLookup.js';
import { readSshDraftGitHead, type RemoteGitHost } from '../../../../desktop/src/main/git-context/remoteSessionDirResolver.js';
import { sessions } from '../../../../desktop/src/main/localDb/schema.js';
import { requireObject, requireString, throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { normalizeWorkingDirForGrouping } from '../../../../desktop/src/shared/workingDir.js';
import type { HostIpcHandlerContext } from '../../ipc-bindings/index.js';
import { captureSshActionTarget } from '../../ssh/explicit-action.js';
import type { createHostSshPool } from '../../ssh/pool.js';
import { getActiveDataOwnerPushStamp, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { getUserDataDir } from '../../../../desktop/src/main/userDataPath.js';
import { getDeviceLinkInvokeContext } from '../../../../desktop/src/main/device-link/invoke-context.js';
import { getHostDocumentLifetime } from '../../ipc/document-lifetime.js';
import type { SessionRequestPorts, SessionRequestScope } from './helpAskRuntime.js';

type DraftPool = ReturnType<typeof createHostSshPool>;
type DraftDatabase = Parameters<typeof findSshDraftProjectRows>[0];

interface DraftPorts extends SessionRequestPorts {
  pool(): DraftPool | null;
}

function deny(): never {
  throwIpcError('PERMISSION_DENIED', 'Original SSH draft project unavailable');
}

function disconnected(): never {
  throwIpcError('SSH_NOT_CONNECTED', 'Original SSH draft connection unavailable');
}

function parseDraft(payload: unknown) {
  const args = requireObject(payload);
  const remoteHostId = requireString(args.remoteHostId, 'remoteHostId');
  const workingDir = requireString(args.workingDir, 'workingDir');
  if (remoteHostId.length > 512 || !workingDir.startsWith('/') || workingDir.length > 4096 ||
      /[\r\n\0]/.test(workingDir) || /[\r\n\0]/.test(remoteHostId))
    throwIpcError('INVALID_PARAMS', 'Invalid SSH draft target');
  return { remoteHostId, workingDir };
}

async function captureProjects(db: DraftDatabase, hostId: string, directory: string, check: () => void) {
  const candidates = await findSshDraftProjectRows(db, hostId, directory);
  check();
  const projects = candidates.filter(row =>
    row.remoteHostId === hostId && row.workingDir?.startsWith('/') && row.workingDir.length <= 4096 &&
    !/[\r\n\0]/.test(row.workingDir) && (row.workingDir === directory ||
      normalizeWorkingDirForGrouping(sessionProjectDirectory(row)) === directory));
  if (!projects.length) deny();
  const checks = projects.map(project => {
    const match = and(
      eq(sessions.remoteHostId, hostId), eq(sessions.workingDir, project.workingDir!),
      project.projectDir === null ? isNull(sessions.projectDir) : eq(sessions.projectDir, project.projectDir),
      eq(sessions.workspaceKind, 'project'), ne(sessions.status, 'deleted'), isNull(sessions.hiddenAt),
    );
    const row = db.select({ id: sessions.id, status: sessions.status, created: sessions.createdAt, updated: sessions.updatedAt })
      .from(sessions).where(match).limit(1).get();
    if (!row) deny();
    const query = db.select({ id: sessions.id }).from(sessions).where(and(match,
      eq(sessions.id, row.id), eq(sessions.status, row.status),
      eq(sessions.createdAt, row.created), eq(sessions.updatedAt, row.updated))).prepare();
    return () => { if (!query.get()) deny(); };
  });
  return { projects, assertCurrent() { for (const verify of checks) verify(); } };
}

export function createSshDraftGrant(ports: DraftPorts) {
  return (operation: string, ctx: HostIpcHandlerContext, scope: SessionRequestScope) => {
    if (operation !== 'git-context:get-for-ssh-draft') return null;
    const registration = scope.registration;
    const { owner, document, connection } = registration;
    const signal = AbortSignal.any([getHostDocumentLifetime(ctx), ctx.signal, scope.signal, registration.signal]);
    const { registerReplyCheck, assertCallerAuthorized } = ctx;
    const lease = ports.admission();
    const db = getCurrentDbClientSnapshot();
    const pool = ports.pool();
    const generation = ports.holdGeneration();
    if (!pool) disconnected();
    if (!lease || lease.profile !== realpathSync.native(getUserDataDir()) || !db || db.userId !== owner.dataOwnerId ||
        !owner.dataOwnerId || !connection || !registerReplyCheck || !assertCallerAuthorized) deny();
    const deliver = () => {
      signal.throwIfAborted();
      const now = getActiveDataOwnerPushStamp();
      if (ctx.caller !== 'local' || getDeviceLinkInvokeContext() || !document || ctx.callerDocument !== document ||
          registration !== scope.registration || registration.connection !== connection || isAppSessionBoundaryPending() ||
          now.dataOwnerId !== owner.dataOwnerId || now.ownerGeneration !== owner.ownerGeneration ||
          ctx.owner.dataOwnerId !== now.dataOwnerId || ctx.owner.ownerGeneration !== now.ownerGeneration ||
          getCurrentDbClientSnapshot() !== db || ports.admission() !== lease) deny();
      assertCallerAuthorized();
      scope.assertCurrent();
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
      if (pool !== ports.pool()) disconnected();
      pool.assertReplyIdentity();
    };
    const admit = () => {
      deliver();
      scope.assertBeforeCommit();
      lease.assertCurrent();
      if (generation !== ports.holdGeneration()) deny();
    };
    admit();

    let used = false;
    return async (payload: unknown) => {
      if (used) deny();
      used = true;
      const draft = parseDraft(payload);
      const { remoteHostId, workingDir } = draft;
      admit();
      const host = pool.get(remoteHostId);
      if (!host || host.getStatus() !== 'ready') disconnected();
      const grant = await captureProjects(db.client.drizzle, remoteHostId, workingDir, admit);
      const key = await host.captureReadyHostKey();
      admit();
      grant.assertCurrent();
      const original = await captureSshActionTarget(pool, host);
      const verify = (check = deliver) => {
        check();
        if (host.getStatus() !== 'ready') disconnected();
        key.assertCurrent();
        original.assertTarget();
        grant.assertCurrent();
      };
      verify();

      let dispatched = false;
      let completed = false;
      const remote: RemoteGitHost = {
        getStatus: () => host.getStatus(),
        async exec(command, options) {
          const result = await host.exec(command, {
            ...options, signal,
            beforeDispatch() {
              if (dispatched) deny();
              verify(admit);
              dispatched = true;
            },
          });
          if (!dispatched || result.exitCode !== 0) throwIpcError('SSH_EXEC_FAILED', 'SSH draft probe failed');
          completed = true;
          return result;
        },
      };
      const head = await readSshDraftGitHead(draft, {
        async findProjects(id, dir) {
          if (id !== remoteHostId || dir !== workingDir) deny();
          return grant.projects;
        },
        isCurrentOwner() { deliver(); return true; },
        getHost: id => id === remoteHostId ? remote : undefined,
      });
      verify();
      if (!completed) {
        admit();
        throwIpcError('SSH_EXEC_FAILED', 'SSH draft probe did not complete');
      }
      registerReplyCheck(() => {
        try { verify(); return true; } catch { return false; }
      });
      return head;
    };
  };
}
