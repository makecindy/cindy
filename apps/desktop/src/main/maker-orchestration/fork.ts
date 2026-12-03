/**
 * Desktop assembly for fork & side-chat orchestration (forkCore.ts).
 * Ports resolve at call time so tests mocking Desktop modules keep working identically.
 */
import { parseProviderSharePeer } from '@cindy/device-link';
import { remoteBackgroundInvoke } from '../device-link/index.js';
import { forkRemoteAgentSession } from '../remote-agent/controller/fork.js';
import { remoteAgentInvoker } from '../remote-agent/controller/runClient.js';
import {
  authorizeSharedTaskHistory,
  authorizeSharedTaskExecutor,
  releaseSharedTaskAuthorization,
} from '../remote-agent/controller/providerShareTaskLocation.js';
import { getMaker } from '../maker-host/index.js';
import { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import {
  createForkOrchestration,
  type ForkRemoteSdkSessionParams,
} from './forkCore.js';

export {
  type ForkErrorCode,
  type CodexNativeBoundaryRow,
  listSideChats,
  resolveCodexTurnAnchor,
  resolveCodexForkEventTimestamp,
  isCodexNativeThreadStart,
} from './forkCore.js';

const desktopFork = createForkOrchestration({
  forkLocalSdkSession: (agentKind, opts) => getMaker().forkSdkSession(agentKind, opts),
  forkRemoteSdkSession: async (params: ForkRemoteSdkSessionParams) => {
    const { ownerRoute, sourceSessionId, newSessionId, agentKind, model, providerId } = params;
    const location = await authorizeSharedTaskHistory(ownerRoute, sourceSessionId, agentKind, model);
    let childGeneration: string | undefined;
    if (location.direct) {
      const deviceId = parseProviderSharePeer(location.target)?.deviceId;
      if (!deviceId) throw new Error('[REMOTE_AGENT_INVALID] invalid shared history executor');
      const child = await authorizeSharedTaskExecutor(ownerRoute, newSessionId, agentKind, model, deviceId, true);
      childGeneration = child.generation;
    }
    try {
      return await forkRemoteAgentSession(remoteAgentInvoker(location.target, remoteBackgroundInvoke), {
        sourceSdkSessionId: params.sourceSdkSessionId,
        upToMessageId: params.upToMessageId,
        lastTurnId: params.lastTurnId,
        tailTurnsToDrop: params.tailTurnsToDrop,
        forkAtTimestampMs: params.forkAtTimestampMs,
        sourceSessionId,
        newSessionId,
        agentKind,
        model,
        providerId,
      }, params.beforeNativeWrite);
    } catch (error) {
      if (location.direct) await releaseSharedTaskAuthorization(ownerRoute, newSessionId, childGeneration).catch(() => undefined);
      throw error;
    }
  },
  resolveHandoffWindow: (sessionId, route) => resolveDesktopHandoffWindow(sessionId, route),
});

export const createSideChat = desktopFork.createSideChat;
export const forkSessionAtMessage = desktopFork.forkSessionAtMessage;
export const forkSessionStripEncrypted = desktopFork.forkSessionStripEncrypted;
