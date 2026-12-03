/** Desktop assembly of the SQLite and Bot Home ports. */
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { broadcastBotProfileChanged, createBotProfile, getBotMemoryService, setBotProfileAvatar, updateBotProfile } from '../localDb/ipc/bots.js';
import { decodeBotAvatarImage } from '../localDb/ipc/botAvatarSelection.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { flushAssistantSamplingMetadata, getAssistantSamplingRuntimeId } from '../messagePersistBroadcaster.desktop.js';
import { parseBlobUrl, resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { commitChatImageUrls } from '../cindy-media/chatAttachments.js';
import { readExplicitBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { listCustomMcpServers } from '../maker-host/custom-mcp-store.desktop.js';
import { companionProjectIo, upgradeArrivedTeammate } from './projectHost.js';
import { broadcastBotLinkedProjectsChanged } from '../maker-ipc/botLinkedProjectStore.js';
import { onBotRemoteResourceChanged } from '../maker-ipc/botRemoteResourceInvalidation.js';
import { applyCompanionRoutines } from './routines.js';
import { restoreCloudAvatar } from './avatarRestore.js';
import { createCompanionCloudHostCore, createCompanionValuesReader, type CompanionCloudHostPorts } from './hostCore.js';

export { readMirrorRowsAfter, readMirrorRowsBefore, readLatestMirrorRows } from './hostCore.js';

const valuesPorts = {
  listMcpServers: listCustomMcpServers,
  readModelChain: readExplicitBotModelChain,
  projectIo: companionProjectIo(),
};
export const readCompanionValues = createCompanionValuesReader(valuesPorts);

type DesktopPorts = Pick<CompanionCloudHostPorts, 'deliverToCanonical' | 'discardInvitationWelcome' |
  'rebuildContext' | 'isTurnActive' | 'listDevices' | 'readDeviceDirectory' | 'probeCompanionCloud' | 'homeLink' | 'selfDeviceId' | 'stopTurn' | 'log'> & {
  ensureCanonicalSession(botId: string, options?: { allowMissingModel?: boolean; beforeRecovery?: () => Promise<void> }): Promise<string | { sessionId: string; missingModel?: boolean }>;
};

export function createCompanionCloudHost(input: DesktopPorts) {
  return createCompanionCloudHostCore({
    ...input,
    ...valuesPorts,
    createProfile: createBotProfile,
    updateProfile: updateBotProfile,
    restoreAvatar: restoreCloudAvatar,
    async setAvatar(id, base64, assertCurrent) {
      const image = decodeBotAvatarImage(base64);
      assertCurrent();
      if (image) await setBotProfileAvatar(id, image, undefined, undefined, assertCurrent);
    },
    ensureCanonicalSession: (botId, fence, options) => {
      fence.assertCurrent();
      return input.ensureCanonicalSession(botId, {
        ...options,
        beforeRecovery: async () => { fence.assertCurrent(); },
      });
    },
    restoreMemory: (botId, filename, raw, fence) => {
      fence.assertCurrent();
      return getBotMemoryService().restoreRaw(botId, filename, raw, { assertCurrent: fence.assertCurrent });
    },
    removeMemory: (botId, filename, fence) => {
      fence.assertCurrent();
      return getBotMemoryService().removeRaw(botId, filename, { assertCurrent: fence.assertCurrent });
    },
    applyRoutines: async (botId, routines, _remove, fence) => {
      fence.assertCurrent();
      await applyCompanionRoutines({ botId, ownerRoot: ownerScopedUserDataPath(), rows: routines,
        selfDeviceId: input.selfDeviceId?.() ?? null, assertCurrent: fence.assertCurrent, ...(input.log ? { log: input.log } : {}) });
    },
    applyLegacyTodos: async (botId, todos, fence) => {
      fence.assertCurrent();
      const { carryLegacyTodos } = await import('../maker-ipc/botV2Migration.js');
      await carryLegacyTodos(botId, ownerScopedUserDataPath(), todos, fence.assertCurrent);
    },
    commitImages: (sessionId, urls, fence) => commitChatImageUrls({
      sessionId,
      urls,
      assertStillValid: async () => { fence.assertCurrent(); },
    }),
    insertHistory: (sessionId, body, fence) => {
      fence.assertCurrent();
      return createMessage(sessionId, body, { beforePublish: async () => { fence.assertCurrent(); } });
    },
    onLocalChange: onBotRemoteResourceChanged, onWorkbenchChanged: broadcastBotLinkedProjectsChanged,
    onProfileChanged: botId => broadcastBotProfileChanged({ botId, change: 'updated' }),
    flushAssistantSamplingMetadata, getAssistantSamplingRuntimeId, resolveBlob: resolveSafe, parseBlobUrl,
    upgradeArrived: upgradeArrivedTeammate,
  });
}
