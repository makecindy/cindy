import { eq } from 'drizzle-orm';
import { activeOwnerScopeKey, getActiveAppSession, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { withBotProfileLocks } from '../../../desktop/src/main/maker-ipc/botProfileLock.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { resolveImProjectRoute } from '../../../desktop/src/main/im/shared/chatOverrides.js';
import { listProjectsForControl } from '../../../desktop/src/main/im/shared/controlProjects.js';
import { imProjectAliasForDir, syncImProjectWorkspaces } from '../../../desktop/src/main/im/shared/imProjectPorts.js';
import type { PersonalChannelCoreDeps } from '../../../desktop/src/main/im/shared/personalChannelCore.js';
import {
  clearPersonalChannelChoice, clearPersonalChannelCompanion, listPersonalChannelsForCompanion, readPersonalChannelChoice, writePersonalChannelChoice,
} from '../../../desktop/src/main/im/shared/personalChannelStore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export function captureImOwnerDatabase() {
  const db = getCurrentDbClientSnapshot();
  const ownerKey = activeOwnerScopeKey();
  if (!db || db.userId !== getActiveAppSession().dataOwnerId)
    throwIpcError('PRECONDITION_FAILED', 'IM account database unavailable');
  const assertOwner = () => {
    if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerKey || getCurrentDbClientSnapshot() !== db)
      throwIpcError('PRECONDITION_FAILED', 'IM account database changed');
  };
  assertOwner();
  return { ownerKey, client: db.client, assertOwner, async readBotStatus(botId: string) {
    assertOwner();
    const [row] = await db.client.drizzle.select({ status: botProfiles.status }).from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    assertOwner();
    return row?.status ?? null;
  } };
}

export function createHostPersonalChannelSource(
  assertWrite: () => void,
  assertWriter: () => void,
  runtime: Pick<PersonalChannelCoreDeps, 'switchReplyTarget' | 'emitChanged'>,
): PersonalChannelCoreDeps {
  const account = captureImOwnerDatabase();
  const root = ownerScopedUserDataPath();
  const check = () => { assertWriter(); account.assertOwner(); };
  const write = () => { check(); assertWrite(); };
  let committed = false;
  return {
    ...runtime, activeOwnerKey: () => account.ownerKey,
    assertOwnerSettled: () => committed ? check() : write(), assertWritable: write,
    async syncProjectWorkspaces() {
      try { write(); } catch (error) {
        if (!committed) throw error;
        check();
        return;
      }
      await syncImProjectWorkspaces();
    },
    listProjects: () => { check(); return listProjectsForControl({ projectsOnly: true, all: true }); },
    projectAlias: imProjectAliasForDir,
    projectModel: async alias => (await resolveImProjectRoute(alias))?.model ?? null,
    readChoice: channel => { check(); return readPersonalChannelChoice(channel, root); },
    writeChoice: (channel, patch) => { write(); writePersonalChannelChoice(channel, patch, root, write); committed = true; },
    clearChoice: channel => {
      write();
      committed = clearPersonalChannelChoice(channel, root, write);
      return committed;
    },
    clearCompanion: (channel, botId) => {
      write();
      const cleared = clearPersonalChannelCompanion(channel, botId, root, write);
      committed ||= cleared;
      return cleared;
    },
    listChannelsForCompanion: botId => { check(); return listPersonalChannelsForCompanion(botId, root); },
    readBotStatus: account.readBotStatus, withBotLocks: withBotProfileLocks,
    log: createLogger('host:personal-channel'),
  };
}

export function createHostFeishuRegistrationSource() {
  type Handler = Parameters<import('@cindy/im').IMHost['ipc']['handle']>[1];
  const handlers = new Map<string, Handler>();
  const begin = 'feishuBot:registration-begin';
  const cancel = 'feishuBot:registration-cancel';
  return {
    handle(channel: string, handler: Handler) {
      if (channel === begin || channel === cancel) handlers.set(channel, handler);
    },
    registration() {
      if (!handlers.has(begin) || !handlers.has(cancel)) return null;
      return async (channel: typeof begin | typeof cancel, payload: unknown) => handlers.get(channel)!(payload);
    },
  };
}
