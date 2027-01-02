import { eq } from 'drizzle-orm';
import { ownerScopedUserDataPath } from '../appSessionState.js';
import { saveAgentInputQueueSnapshot } from '../localDb/agentInputQueueSnapshots.js';
import { getDbClient } from '../localDb/client/current.js';
import { broadcastBotProfileChanged, createBotProfile, getBotMemoryService, setBotProfileAvatar, updateBotProfile } from '../localDb/ipc/bots.js';
import { decodeBotAvatarImage } from '../localDb/ipc/botAvatarSelection.js';
import { createMessage } from '../localDb/ipc/messages.js';
import { clearSessionContextInDb } from '../localDb/ipc/sessions.js';
import { sessions } from '../localDb/schema.js';
import { flushAssistantSamplingMetadata, getAssistantSamplingRuntimeId } from '../messagePersistBroadcaster.desktop.js';
import { parseBlobUrl, resolveSafe } from '../cindy-media/blobStore.desktop.js';
import { commitChatImageUrls } from '../cindy-media/chatAttachments.js';
import { readExplicitBotModelChain } from '../maker-host/bot-model-chain-settings-store.js';
import { listCustomMcpServers } from '../maker-host/custom-mcp-store.desktop.js';
import { companionProjectIo, upgradeArrivedTeammate } from './projectHost.js';
import { broadcastBotLinkedProjectsChanged } from '../maker-ipc/botLinkedProjectStore.js';
import { onBotRemoteResourceChanged } from '../maker-ipc/botRemoteResourceInvalidation.js';
import { runRegisteredBotLifecycleAction } from '../maker-ipc/botLifecycleService.js';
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
  'rebuildContext' | 'isTurnActive' | 'listDevices' | 'probeCompanionCloud' | 'homeLink' | 'selfDeviceId' | 'stopTurn' | 'log'> & {
  ensureCanonicalSession(botId: string, options?: { allowMissingModel?: boolean }): Promise<string | { sessionId: string; missingModel?: boolean }>;
  observeClearBoundary?: (sessionId: string, clearedAtMs: number) => void;
  clearSessionRuntime?: (
    sessionId: string,
    clearedAtMs: number,
    recheckBoundary: () => Promise<boolean>,
    persistClear: () => Promise<void>,
  ) => Promise<boolean>;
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
      if (image) await setBotProfileAvatar(id, image);
    },
    ensureCanonicalSession: (botId, _fence, options) => input.ensureCanonicalSession(botId, options),
    async applySessionClearedAt(sessionId, clearedAtMs, fence) {
      const readCurrentClearedAt = async (): Promise<number | null> => {
        fence.assertCurrent();
        const [row] = await getDbClient().drizzle
          .select({ clearedAt: sessions.clearedAt })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        fence.assertCurrent();
        return typeof row?.clearedAt === 'number' && Number.isFinite(row.clearedAt) ? row.clearedAt : null;
      };
      const current = await readCurrentClearedAt();
      if (current !== null && current >= clearedAtMs) {
        input.observeClearBoundary?.(sessionId, current);
        return false;
      }
      const recheckBoundary = async (): Promise<boolean> => {
        const latest = await readCurrentClearedAt();
        if (latest !== null && latest >= clearedAtMs) {
          input.observeClearBoundary?.(sessionId, latest);
          return false;
        }
        return true;
      };
      const persistClear = async () => {
        fence.assertCurrent();
        await clearSessionContextInDb(sessionId, clearedAtMs);
        fence.assertCurrent();
      };
      if (input.clearSessionRuntime) {
        return input.clearSessionRuntime(sessionId, clearedAtMs, recheckBoundary, persistClear);
      }
      input.observeClearBoundary?.(sessionId, clearedAtMs);
      fence.assertCurrent();
      await saveAgentInputQueueSnapshot(sessionId, [], false, false, fence.assertCurrent);
      await persistClear();
      return true;
    },
    restoreMemory: (botId, filename, raw) => getBotMemoryService().restoreRaw(botId, filename, raw),
    removeMemory: (botId, filename) => getBotMemoryService().removeRaw(botId, filename),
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
    commitImages: (sessionId, urls) => commitChatImageUrls({ sessionId, urls }),
    insertHistory: (sessionId, body, fence, expectedClearBoundaryMs) =>
      createMessage(sessionId, body, { expectedClearBoundaryMs, assertCommit: fence.assertCurrent }),
    onLocalChange: onBotRemoteResourceChanged, onWorkbenchChanged: broadcastBotLinkedProjectsChanged,
    onProfileChanged: botId => broadcastBotProfileChanged({ botId, change: 'updated' }),
    removeRetiredCompanion: async (botId, disposition, assertCurrent) => {
      await runRegisteredBotLifecycleAction(
        { botId, action: 'delete', keepLocalProject: disposition === 'keep_project' },
        async () => { assertCurrent(); },
        { skipCloudRetire: true },
      );
    },
    flushAssistantSamplingMetadata, getAssistantSamplingRuntimeId, resolveBlob: resolveSafe, parseBlobUrl,
    upgradeArrived: upgradeArrivedTeammate,
  });
}
