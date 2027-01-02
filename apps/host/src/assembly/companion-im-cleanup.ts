import { eq } from 'drizzle-orm';
import { getActiveAppSession, ownerScopedUserDataPath } from '../../../desktop/src/main/appSessionState.js';
import { createPersonalChannelCore } from '../../../desktop/src/main/im/shared/personalChannelCore.js';
import { HOOK_CONTROL_EVENT } from '../../../desktop/src/shared/hookControlIpc.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import {
  confirmCompanionDeleted, createCompanionImCleanup, hasOfficialCompanionAssignmentInState,
  hasOfficialCompanionAssignmentOnDisk, hasResidualCompanionIm,
  type CompanionImCleanupPorts, type HostLiveTeammateCleanup,
} from '../agent/companionImCleanupCore.js';
import { createHostPersonalChannelSource } from '../agent/im-personal-sources.js';
import {
  captureCompanionOfficialAssignments, type CompanionAssignmentSettings,
} from '../agent/m8/companionOfficialAssignmentsCore.js';
import type { createCredentialStore } from '../credentials/store.mjs';
import { OFFICIAL_SETTINGS_FILE, type ImWriterAdmission } from '../official-settings-file.js';
import { resolveHostDataDir } from '../profile-path.mjs';

export interface HostCompanionImCleanupAssemblyDeps {
  credentials: () => Awaited<ReturnType<typeof createCredentialStore>> | null;
  officialSettingsFile: () => string | undefined;
  officialAdmission: () => ImWriterAdmission | null;
  officialSettings: () => CompanionAssignmentSettings | null;
  liveTeammate: () => HostLiveTeammateCleanup | null;
  isCloudConfirmedDeleted: (botId: string) => Promise<boolean>;
  publishPluginPush: (channel: string, payload: unknown) => void;
  log: CompanionImCleanupPorts['log'];
}

export function assembleHostCompanionImCleanup(deps: HostCompanionImCleanupAssemblyDeps) {
  const hasOfficialAssignment = (botId: string) => {
    const live = deps.officialSettings();
    return live && deps.officialSettingsFile() === OFFICIAL_SETTINGS_FILE
      ? hasOfficialCompanionAssignmentInState(live.store.get().companionBotIds, botId)
      : hasOfficialCompanionAssignmentOnDisk(ownerScopedUserDataPath(), getActiveAppSession().dataOwnerId ?? '', botId);
  };
  const cleanup = () => {
    const credentials = deps.credentials();
    if (!credentials) throw new Error('IM_SECRET_STORE_UNAVAILABLE');
    const officialAdmission = () => deps.officialSettingsFile() === OFFICIAL_SETTINGS_FILE ? deps.officialAdmission() : null;
    return createCompanionImCleanup({
      profileDir: resolveHostDataDir(),
      ownerId: () => getActiveAppSession().dataOwnerId ?? '',
      ownerRoot: () => ownerScopedUserDataPath(),
      credentials,
      async archiveLanes(routeKeyPrefix, assertCurrent) {
        assertCurrent();
        const snapshot = getCurrentDbClientSnapshot();
        if (!snapshot) throw new Error('OWNER_CHANGED');
        const res = await snapshot.client.tx<{ archivedSessionIds: string[] }>('bots.archiveChannelLanes', { routeKey: null, routeKeyPrefix, now: Date.now() }, undefined, assertCurrent);
        assertCurrent();
        return res.archivedSessionIds;
      },
      liveTeammate: deps.liveTeammate,
      onWechatSettingsChanged: payload => deps.publishPluginPush('wechatBot:channel-settings-changed', payload),
      onPersonalChannelCleared: (channel, assertCurrent) => createPersonalChannelCore(createHostPersonalChannelSource(
        assertCurrent, assertCurrent, {
          switchReplyTarget: async () => undefined,
          emitChanged: state => { assertCurrent(); deps.publishPluginPush('imPersonalChannel:changed', state); },
        },
      )).broadcastState(channel),
      captureOfficialAssignments: () => officialAdmission() && deps.officialSettings()
        ? captureCompanionOfficialAssignments({
          admission: officialAdmission,
          settings: deps.officialSettings,
          broadcast: payload => deps.publishPluginPush(HOOK_CONTROL_EVENT.STATUS_CHANGED, payload),
        }, deps.log) : null,
      hasOfficialAssignment,
      log: deps.log,
    });
  };
  return {
    assertCleanable: (botId: string) => cleanup().assertCleanable(botId),
    cleanupForBot: (botId: string, assertCurrent: () => void) => cleanup().cleanupForBot(botId, assertCurrent),
    hasResidualIm: (botId: string) => hasResidualCompanionIm(botId, ownerScopedUserDataPath(), hasOfficialAssignment),
    sweepDeletedConnections: (assertCurrent: () => void) => cleanup().sweepConfirmedDeleted((botId, check) => confirmCompanionDeleted(botId, {
      readProfileStatus: async id => {
        const snapshot = getCurrentDbClientSnapshot();
        if (!snapshot) throw new Error('OWNER_CHANGED');
        return (await snapshot.client.drizzle.select({ status: botProfiles.status }).from(botProfiles).where(eq(botProfiles.id, id)).limit(1))[0]?.status ?? null;
      },
      isCloudConfirmedDeleted: deps.isCloudConfirmedDeleted,
    }, check), assertCurrent),
  };
}
