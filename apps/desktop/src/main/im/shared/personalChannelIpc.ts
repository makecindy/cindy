import { assertDesktopImWritable } from '../clientImControl.js';
import { BrowserWindow, ipcMain } from 'electron';
import { eq } from 'drizzle-orm';

import { activeOwnerScopeKey } from '../../appSessionState.js';
import { getDbClient } from '../../localDb/client/current';
import { botProfiles } from '../../localDb/schema';
import { createLogger } from '../../logger';
import { withBotProfileLocks } from '../../maker-ipc/botProfileLock';
import { assertTrustedAppRendererEvent } from '../../security/trustedAppRenderer';
import { throwIpcError } from '../../utils/ipcValidate';
import { assertOwnerScopeSettledForWrite } from '../ownerScopedStorage.js';
import { switchPersonalBotReplyTarget } from './botImPersonalAdoption';
import { resolveImProjectRoute } from './chatOverrides';
import { listProjectsForControl } from './controlProjects';
import { imProjectAliasForDir, syncImProjectWorkspaces } from './imProjectPorts';
import { createPersonalChannelCore } from './personalChannelCore';
import {
  clearPersonalChannelChoice,
  clearPersonalChannelCompanion,
  isPersonalChannel,
  listPersonalChannelsForCompanion,
  readPersonalChannelChoice,
  writePersonalChannelChoice,
  type PersonalChannel,
} from './personalChannelStore';

const log = createLogger('im/personal-channel-ipc');
let registered = false;

function settledOwnerAdmission(): () => void {
  const ownerKey = activeOwnerScopeKey();
  return () => assertOwnerScopeSettledForWrite(ownerKey);
}

const core = createPersonalChannelCore({
  activeOwnerKey: () => activeOwnerScopeKey(),
  assertOwnerSettled: (ownerKey) => assertOwnerScopeSettledForWrite(ownerKey),
  assertWritable: (channel) => assertDesktopImWritable(channel),
  syncProjectWorkspaces: () => syncImProjectWorkspaces(),
  listProjects: () => listProjectsForControl({ projectsOnly: true, all: true }),
  projectAlias: (dir) => imProjectAliasForDir(dir),
  projectModel: async (alias) => (await resolveImProjectRoute(alias))?.model ?? null,
  readChoice: (channel) => readPersonalChannelChoice(channel),
  writeChoice: (channel, patch) => { writePersonalChannelChoice(channel, patch, undefined, settledOwnerAdmission()); },
  clearChoice: (channel) => clearPersonalChannelChoice(channel, undefined, settledOwnerAdmission()),
  clearCompanion: (channel, botId) => clearPersonalChannelCompanion(channel, botId, undefined, settledOwnerAdmission()),
  listChannelsForCompanion: (botId) => listPersonalChannelsForCompanion(botId),
  readBotStatus: async (botId) => {
    const [row] = await getDbClient().drizzle.select({ status: botProfiles.status })
      .from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
    return row?.status ?? null;
  },
  withBotLocks: (botIds, run) => withBotProfileLocks(botIds, run),
  switchReplyTarget: (channel, commit, options) => switchPersonalBotReplyTarget(channel, commit, options),
  emitChanged: (state) => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed()) window.webContents.send('imPersonalChannel:changed', state);
    }
  },
  log,
});

function channelOf(payload: unknown): PersonalChannel {
  const channel = (payload as { channel?: unknown } | null)?.channel;
  if (!isPersonalChannel(channel)) throwIpcError('INVALID_PARAMS', 'channel is invalid');
  return channel;
}

export function broadcastPersonalChannelState(channel: PersonalChannel): Promise<void> {
  return core.broadcastState(channel);
}

export function clearPersonalChannelState(channel: PersonalChannel, ownerKey: string): Promise<void> {
  return core.clearState(channel, ownerKey);
}

export function clearPersonalChannelsForCompanion(botId: string, ownerKey: string): Promise<void> {
  return core.clearForCompanion(botId, ownerKey);
}

export function registerPersonalChannelIpc(): void {
  if (registered) return;
  registered = true;
  ipcMain.handle('imPersonalChannel:get', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return core.readState(channelOf(payload));
  });
  ipcMain.handle('imPersonalChannel:set-project', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return core.setProject(channelOf(payload), (payload as { projectDir?: unknown }).projectDir ?? null);
  });
  ipcMain.handle('imPersonalChannel:set-companion', (event, payload) => {
    assertTrustedAppRendererEvent(event);
    return core.setCompanion(channelOf(payload), (payload as { companionBotId?: unknown }).companionBotId ?? null);
  });
}
