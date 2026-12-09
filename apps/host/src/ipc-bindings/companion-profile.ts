import path from 'node:path';
import { eq } from 'drizzle-orm';
import { matchesHostIpcOwnerStamp, type HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createBotCanonicalSessionCore } from '../../../desktop/src/main/localDb/ipc/botCanonicalSessionCore.js';
import { reconcileBotProfileFolderCore } from '../../../desktop/src/main/localDb/ipc/botProfileFromFolderCore.js';
import { readText } from '../../../desktop/src/main/localDb/ipc/botProfileWriterCore.js';
import { readCompanionHistory, searchCompanionHistory } from '../../../desktop/src/main/localDb/ipc/botHistoryCore.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { ensureWorkspaceRepository, readWorkspaceRepositoryStatus } from '../../../desktop/src/main/maker-ipc/botProjectMode.js';
import { ownTeammateProjectState } from '../../../desktop/src/main/scheduler-host/ownTeammateProject.js';
import { requireObject, requireString, throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureReplyIdentity } from '../assembly/reply-scope.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
import { captureHostTaskWriteAdmission, type HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import type { HostCompanionProfilePorts } from '../agent/companion-local.js';
import type { HostIpcBinding } from './index.js';

export interface CompanionProfileIpcPorts extends HostTaskWriteAdmissionDeps {
  readonly readEffectiveBotModelChain: HostCompanionProfilePorts['readEffectiveBotModelChain'];
  readonly closeSession: HostCompanionProfilePorts['closeSession'];
  readonly onChanged: HostCompanionProfilePorts['onChanged'];
  readonly log: HostCompanionProfilePorts['log'];
}

export function captureCompanionProfileReplyScope(ports: CompanionProfileIpcPorts) {
  const stamp = ports.readOwnerStamp();
  const databaseIsCurrent = captureReplyIdentity(getCurrentDbClientSnapshot);
  return () => !ports.isOwnerBoundaryPending() && matchesHostIpcOwnerStamp(stamp, ports.readOwnerStamp())
    && databaseIsCurrent();
}

function acquireOwner(ports: CompanionProfileIpcPorts, ctx: HostIpcHandlerContext) {
  const snapshot = getCurrentDbClientSnapshot();
  const isCurrent = captureCompanionProfileReplyScope(ports);
  if (!snapshot || snapshot.userId !== ctx.owner.dataOwnerId) {
    throwIpcError('PRECONDITION_FAILED', 'Companion database is not ready');
  }
  const assertCurrent = () => {
    ctx.signal.throwIfAborted();
    if (!isCurrent() || !matchesHostIpcOwnerStamp(ctx.owner, ports.readOwnerStamp())) {
      throw new HostIpcOwnerScopeChangedError();
    }
  };
  assertCurrent();
  ctx.registerReplyCheck?.(isCurrent);
  return { client: snapshot.client, userDataDir: ownerScopedUserDataPath(), assertCurrent };
}

export function companionProfileIpcBindings(profileDir: string, ports: CompanionProfileIpcPorts): Record<string, HostIpcBinding> {
  return {
    async 'local-db:bots:create-canonical-session'([raw], ctx) {
      const body = requireObject(raw);
      const botId = readText(body.botId, 'botId', 128, true);
      const expectedCanonicalSessionId = body.expectedCanonicalSessionId === null
        ? null : readText(body.expectedCanonicalSessionId, 'expectedCanonicalSessionId', 128, true);
      const expectedProfileVersion = Number(body.expectedProfileVersion);
      if (!Number.isInteger(expectedProfileVersion) || expectedProfileVersion < 1) {
        throwIpcError('INVALID_PARAMS', 'expectedProfileVersion 必须是正整数');
      }
      const owner = acquireOwner(ports, ctx);
      const admit = captureHostTaskWriteAdmission(ports, ctx);
      const assertWritable = () => { owner.assertCurrent(); admit(); };
      assertWritable();
      const create = createBotCanonicalSessionCore({
        captureOwner: () => ({ ...owner, assertWritable }),
        async readPrimaryRoute(config) { return (await ports.readEffectiveBotModelChain(config))[0] ?? null; },
        reconcileProfileFolder: () => reconcileBotProfileFolderCore(botId, { ...owner, assertWritable }, profileDir, ports.log.warn),
        closeSession: ports.closeSession, onChanged: ports.onChanged, warn: ports.log.warn,
      });
      return create({ botId, expectedCanonicalSessionId, expectedProfileVersion, recoverMissingOnly: body.recoverMissingOnly === true });
    },
    async 'local-db:bots:history'([raw], ctx) {
      const owner = acquireOwner(ports, ctx);
      const botId = readText(raw, 'botId', 128, true);
      return readCompanionHistory(owner, botId);
    },
    async 'local-db:bots:search-history'([raw], ctx) {
      const owner = acquireOwner(ports, ctx);
      const body = requireObject(raw);
      const botId = readText(body.botId, 'botId', 128, true);
      const query = readText(body.query, 'query', 500, true);
      const limit = typeof body.limit === 'number' && Number.isFinite(body.limit)
        ? Math.max(1, Math.min(50, Math.floor(body.limit))) : 20;
      const result = await searchCompanionHistory(owner, botId, query, limit);
      owner.assertCurrent();
      return result;
    },
    async 'local-db:bots:owns-project'([raw], ctx) {
      const owner = acquireOwner(ports, ctx);
      const state = await ownTeammateProjectState(requireString(raw, 'workingDir'));
      owner.assertCurrent();
      return state === 'active' || state === 'stopped';
    },
    async 'local-db:bots:project-repository'([raw, retry], ctx) {
      const owner = acquireOwner(ports, ctx);
      const botId = requireString(raw, 'botId');
      const assertWritable = retry ? captureHostTaskWriteAdmission(ports, ctx) : undefined;
      const [profile] = await owner.client.drizzle.select({ id: botProfiles.id })
        .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
      owner.assertCurrent();
      if (!profile) throwIpcError('NOT_FOUND', 'Bot does not exist');
      const workspace = path.join(botProfileDir(owner.userDataDir, botId), 'workspace');
      if (assertWritable) {
        const beforeWrite = () => { owner.assertCurrent(); assertWritable(); };
        beforeWrite();
        await ensureWorkspaceRepository(workspace, beforeWrite).catch(error => {
          beforeWrite();
          ports.log.warn('buddy project repository retry failed', { botId, error: error instanceof Error ? error.name : typeof error });
        });
      }
      const status = await readWorkspaceRepositoryStatus(workspace);
      owner.assertCurrent();
      return status;
    },
  };
}
