import type { Maker } from '@cindy/maker-core';
import { notifyUserPromptMutation } from '../../../desktop/src/main/maker-host/user-prompt-runtime-invalidation.js';
import { bindHostReview } from './review/start.js';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { eq, or } from 'drizzle-orm';
import { sessions as sessionTable } from '../../../desktop/src/main/localDb/schema.js';
import { getDbClient, getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { expandLocalHomeWorkingDir } from '../../../desktop/src/main/device-link/remote-workdir-guard.js';
import { readNewTaskWorkspaceKind } from '../../../desktop/src/main/mcp-integrations/projectManagementCore.js';
import { normalizeWorkingDirForStorage } from '../../../desktop/src/shared/workingDir.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { createHostRuntimeSession, type HostRuntimeSessionCreatePorts } from '../agent/create-runtime-session.js';
import { captureHostTaskWriteAdmission } from '../agent/provisional-session-commit.js';
import type { HostFamilyAssembly } from './context.js';
import { captureReplyIdentity } from './reply-scope.js';

declare module './family-ports.js' {
  interface HostFamilySources {
    userPromptMaker(): Maker | undefined;
    runtimeCreatePorts(): HostRuntimeSessionCreatePorts;
    readHostErrorBinding(id: string, instance: unknown): string | undefined;
  }
}

export function hostSessionRowPorts(): Required<Pick<HostRuntimeSessionCreatePorts, 'readStoredSession' | 'isDirectoryUnclaimed'>> {
  const db = getDbClient().drizzle;
  return {
    readStoredSession: async id => {
      const [row] = await db.select({
        status: sessionTable.status, workingDir: sessionTable.workingDir, agentKind: sessionTable.agentKind,
        model: sessionTable.model, effort: sessionTable.effort, permissionMode: sessionTable.permissionMode,
        providerId: sessionTable.providerId, fastMode: sessionTable.fastMode,
        planModeEnabled: sessionTable.planModeEnabled, sdkSessionId: sessionTable.sdkSessionId,
        workspaceKind: sessionTable.workspaceKind, orcaRole: sessionTable.orcaRole, parentSessionId: sessionTable.parentSessionId,
        orcaRemoteLead: sessionTable.orcaRemoteLead, source: sessionTable.source,
        extraDirs: sessionTable.extraDirs, writableDirs: sessionTable.writableDirs,
        remoteHostId: sessionTable.remoteHostId, agentDeviceId: sessionTable.agentDeviceId,
      }).from(sessionTable).where(eq(sessionTable.id, id)).limit(1);
      return row ? { ...row, workingDir: row.workingDir || null,
        extraDirs: JSON.parse(row.extraDirs), writableDirs: JSON.parse(row.writableDirs) } : null;
    },
    async isDirectoryUnclaimed(id, directory) {
      const [row] = await db.select({ id: sessionTable.id }).from(sessionTable).where(or(
        eq(sessionTable.id, id), eq(sessionTable.workingDir, directory), eq(sessionTable.worktreePath, directory),
        eq(sessionTable.projectDir, directory))).limit(1);
      return !row;
    },
  };
}

export const makerSessionLifecycleFamily = {
  family: 'maker-session-lifecycle',
  ports: { userPromptMaker: 'lazy', reviewStart: 'lazy', runtimeCreatePorts: 'lazy', readHostErrorBinding: 'lazy' },
  replyChannels: ['user-prompt:mutated', 'maker:review:start', 'maker:create-session', 'maker:resolve-session-workspace-kind', 'maker:persist-turn-error-deferred'],
  replyScope: () => captureReplyIdentity(getCurrentDbClientSnapshot),
  resultFields: { 'user-prompt:mutated': { result: {
    requested: 'required', deferred: 'required', failed: 'required', coldSweepFailed: 'required',
  } }, 'maker:create-session': { result: {
    sessionId: 'required', workDir: 'required', agentKind: 'required', capabilities: 'optional',
    usedProjectContext: 'optional', session: 'optional',
  } } },
  bind: ctx => ({
    'user-prompt:mutated': ([], caller) => {
      const snapshot = getCurrentDbClientSnapshot();
      const check = captureHostTaskWriteAdmission(ctx.localDbAdmission, caller);
      const maker = ctx.userPromptMaker();
      if (!maker) throwIpcError('PRECONDITION_FAILED', 'The session runtime is unavailable');
      return notifyUserPromptMutation(maker, () => {
        caller.assertCallerAuthorized?.();
        check();
        if (!snapshot || snapshot.userId !== caller.owner.dataOwnerId || snapshot !== getCurrentDbClientSnapshot()
          || maker !== ctx.userPromptMaker()) throwIpcError('OWNER_CHANGED', 'The task owner changed');
      });
    },
    'maker:review:start': bindHostReview(ctx),
    'maker:create-session': ([input], caller) => {
      const snapshot = getCurrentDbClientSnapshot();
      const check = captureHostTaskWriteAdmission(ctx.localDbAdmission, { owner: caller.owner });
      const assertOwner = () => {
        caller.assertCallerAuthorized?.();
        if (ctx.localDbAdmission.isOwnerBoundaryPending() || !matchesHostIpcOwnerStamp(caller.owner, ctx.localDbAdmission.readOwnerStamp()) ||
            !snapshot || snapshot.userId !== caller.owner.dataOwnerId || snapshot !== getCurrentDbClientSnapshot())
          throwIpcError('OWNER_CHANGED', 'The task database changed');
      };
      check();
      assertOwner();
      return createHostRuntimeSession(ctx.runtimeCreatePorts(), input, {
        signal: caller.signal,
        assertCurrent() { caller.signal.throwIfAborted(); assertOwner(); check(); },
        assertReply() { caller.signal.throwIfAborted(); assertOwner(); },
        assertCleanup() { check(); assertOwner(); },
      });
    },
    'maker:resolve-session-workspace-kind': async ([directory]) => {
      const workingDir = normalizeWorkingDirForStorage(expandLocalHomeWorkingDir(directory as string));
      return readNewTaskWorkspaceKind(workingDir ?? '');
    },
    'maker:persist-turn-error-deferred': ([id, error]) =>
      ctx.readHostErrorBinding(id as string, (error as { errorInstanceId?: unknown } | null)?.errorInstanceId) ?? null,
  }),
} satisfies HostFamilyAssembly;
