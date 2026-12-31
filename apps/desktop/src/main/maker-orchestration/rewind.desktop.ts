import { getMaker } from '../maker-host/index.js';
import { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import { setLastAssistantTranscriptUuid } from '../messagePersistBroadcaster.desktop.js';
import { scheduleBotRemoteResourceChangedForSession } from '../maker-ipc/botRemoteResourceInvalidation.js';
import { captureDataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import { sendBotProfileChangedToWindows } from '../localDb/ipc/bots.js';
import { createRewindOrchestration, type RewindOrchestration } from './rewind.js';

export type { RewindCommitOptions } from './rewind.js';

const orchestration = createRewindOrchestration({
  getMaker: () => getMaker(),
  resolveHandoffWindow: (sessionId, route) => resolveDesktopHandoffWindow(sessionId, route),
  setLastAssistantTranscriptUuid: (sessionId, uuid) => setLastAssistantTranscriptUuid(sessionId, uuid),
});

export const { previewRewindAtMessage } = orchestration;

export const commitRewindAtMessage: RewindOrchestration['commitRewindAtMessage'] = async (...args) => {
  const { ownerScopeKey } = captureDataOwnerBroadcastScope();
  const session = await orchestration.commitRewindAtMessage(...args);
  scheduleBotRemoteResourceChangedForSession(session.id, ownerScopeKey,
    botId => sendBotProfileChangedToWindows({ botId, change: 'updated' }));
  return session;
};
