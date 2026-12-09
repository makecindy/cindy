import { getMaker } from '../maker-host/index.js';
import { resolveDesktopHandoffWindow } from '../maker-host/model-context-settings.js';
import { setLastAssistantTranscriptUuid } from '../messagePersistBroadcaster.desktop.js';
import { createRewindOrchestration } from './rewind.js';

export type { RewindCommitOptions } from './rewind.js';

export const { previewRewindAtMessage, commitRewindAtMessage } = createRewindOrchestration({
  getMaker: () => getMaker(),
  resolveHandoffWindow: (sessionId, route) => resolveDesktopHandoffWindow(sessionId, route),
  setLastAssistantTranscriptUuid: (sessionId, uuid) => setLastAssistantTranscriptUuid(sessionId, uuid),
});
