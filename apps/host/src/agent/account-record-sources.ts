import { lstatSync, statSync } from 'node:fs';
import path from 'node:path';
import { eq } from 'drizzle-orm';
import { isAppSessionBoundaryPending, peekCommittedAppSession } from '../../../desktop/src/main/appSessionState.js';
import { isCompanionShadowed } from '../../../desktop/src/main/companion-cloud/homes.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { AccountRecordPorts } from '../../../desktop/src/main/localDb/ipc/accountRecordActionsCore.js';
import { isBotVisibleRemotely } from '../../../desktop/src/main/localDb/ipc/botRemoteVisibility.js';
import { listProjectAliases } from '../../../desktop/src/main/localDb/ipc/projectAliasesCore.js';
import { listRecentWorkdirs } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import { botProfiles, recentWorkdirs } from '../../../desktop/src/main/localDb/schema.js';
import { readBotLinkedProjects, setBotLinkedProject } from '../../../desktop/src/main/maker-ipc/botLinkedProjectStoreCore.js';
import { botProfileDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { listBotProjectOptions } from '../../../desktop/src/main/maker-ipc/botProjectOptionsCore.js';
import { captureBotResourceRoot } from '../../../desktop/src/main/maker-ipc/botReadStateCore.js';
import { MAKER_PUSH } from '../../../desktop/src/main/maker-ipc/channels.js';
import { inspectSidebarHiddenProjectKeys } from '../../../desktop/src/main/sidebarSettingsStoreCore.js';
import { getUserDataDir } from '../../../desktop/src/main/userDataPath.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { projectKeyComparisonKey } from '../../../desktop/src/shared/projectKeys.js';
import type { RecordOwner } from '../assembly/account-record-operations-stage5.js';

interface Sources {
  profileDir: string;
  lease(): RecordOwner['lease'];
  profileHoldGeneration(): number;
  assertWritable(): void;
  publish(event: Record<string, unknown>): void;
}

function workbenchVersion(file: string) {
  const stat = lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!stat) return null;
  if (!stat.isFile() || stat.nlink !== 1n || stat.size > 8n * 1024n * 1024n)
    throwIpcError('PRECONDITION_FAILED', 'Unsafe workbench file');
  return [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join('/');
}

function directoryIdentity(directory: string) {
  const stat = statSync(directory, { bigint: true, throwIfNoEntry: false });
  if (!stat?.isDirectory() || !stat.ino) throwIpcError('PRECONDITION_FAILED', 'Project directory unavailable');
  return [stat.dev, stat.ino, stat.birthtimeNs].join('/');
}

export function createAccountRecordSources(ports: Sources) {
  const profile = ports.profileDir;
  const current = (): RecordOwner | null => {
    const session = peekCommittedAppSession();
    const snapshot = getCurrentDbClientSnapshot();
    if (isAppSessionBoundaryPending() || !session?.dataOwnerId || snapshot?.userId !== session.dataOwnerId ||
        getUserDataDir() !== profile) return null;
    return {
      profile, ownerId: snapshot.userId, generation: session.generation, clientEpoch: snapshot.clientEpoch,
      db: snapshot.client, accountDirectory: ownerScopedPath(profile, snapshot.userId),
      holdGeneration: ports.profileHoldGeneration(), lease: ports.lease(),
    };
  };

  const projectAccess: AccountRecordPorts['projectAccess'] = async botId => {
    const owner = current();
    if (!owner?.db.withMemberDatabase) throwIpcError('PRECONDITION_FAILED', 'Active account database required');
    const { accountDirectory, db, ownerId, generation } = owner;
    const file = path.join(botProfileDir(accountDirectory, botId), 'workbench.json');
    const checkPath = captureBotResourceRoot(profile);
    checkPath(file, true);
    function activeBot() {
      const bot = db.drizzle.select({ status: botProfiles.status, hiddenAt: botProfiles.hiddenAt })
        .from(botProfiles).where(eq(botProfiles.id, botId)).get();
      if (!bot || !isBotVisibleRemotely(bot) || isCompanionShadowed(botId))
        throwIpcError('NOT_FOUND', 'Buddy unavailable');
      if (bot.status !== 'active') throwIpcError('PRECONDITION_FAILED', 'Buddy is not active');
    }
    function hiddenKeys() {
      const keys = inspectSidebarHiddenProjectKeys(profile);
      if (!keys) throwIpcError('PRECONDITION_FAILED', 'Sidebar settings unavailable');
      return keys;
    }
    async function options(check: () => void) {
      check();
      const hidden = hiddenKeys();
      const [linked, registered, aliases] = await Promise.all([
        readBotLinkedProjects(accountDirectory, botId), listRecentWorkdirs(db, hidden), listProjectAliases(db),
      ]);
      check();
      return listBotProjectOptions(linked, registered, aliases, () => hidden, check);
    }
    return {
      async set(id, linked, guard: (() => void) & { assertDelivery?: () => void }) {
        const deliver = guard.assertDelivery;
        if (!deliver) throwIpcError('PRECONDITION_FAILED', 'Missing account delivery scope');
        return withBotProfileLocks([botId], async () => {
          const check = () => {
            deliver();
            checkPath(file, true);
            activeBot();
          };
          check();
          const prior = workbenchVersion(file);
          const admit = () => {
            guard();
            ports.assertWritable();
            check();
            if (workbenchVersion(file) !== prior) throwIpcError('PRECONDITION_FAILED', 'Workbench changed');
          };
          const choices = await options(admit);
          admit();
          const selected = choices.find(option => option.id === id);
          if (!selected) throwIpcError('NOT_FOUND', 'Project unavailable');
          if (linked === selected.linked) return choices;
          const target = selected.path;
          const identity = linked ? directoryIdentity(target) : null;
          const beforeWrite = () => {
            admit();
            if (!linked) return;
            const key = projectKeyComparisonKey('local:' + target, process.platform);
            const registered = db.drizzle.select({ path: recentWorkdirs.path }).from(recentWorkdirs)
              .where(eq(recentWorkdirs.path, target)).get();
            if (!registered || hiddenKeys().some(k => projectKeyComparisonKey(k, process.platform) === key)
                || directoryIdentity(target) !== identity) throwIpcError('PRECONDITION_FAILED', 'Project changed');
          };
          let committed = false;
          try {
            const project = { path: target, ...(selected.deviceId ? { deviceId: selected.deviceId } : {}) };
            await setBotLinkedProject(accountDirectory, botId, project, linked, beforeWrite, check);
            committed = true;
            check();
            const ownerStamp = { dataOwnerId: ownerId, ownerGeneration: generation };
            ports.publish({ type: 'plugin_push', channel: MAKER_PUSH.BOT_WORKBENCH_CHANGED, payload: { botId }, ownerStamp });
            check();
            ports.publish({ type: 'companion_roster_changed', ownerStamp });
            const result = await options(check);
            check();
            return result;
          } catch (error) {
            check();
            if (committed || workbenchVersion(file) !== prior)
              throwIpcError('RESULT_UNKNOWN', 'Project link outcome unknown. Refresh the workbench.');
            throw error;
          }
        });
      },
    };
  };
  return { current, projectAccess };
}
