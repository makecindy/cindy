import type { createHostSessionReader } from '../../agent/companion-assembly.js';
import type { createHostGeneratedImages } from '../../agent/generated-images.ts';
import type { createInteractionBroker } from '../../agent/interactions.mjs';
import type { createStartupResumeCore } from '../../agent/startupResumeCore.js';
import type { createHostTaskSummary } from '../../agent/task-summary.ts';
import { wireDeviceSessionControls } from '../device-session-controls.js';
import type { createHostSessionStop } from '../maker-session-stop.js';
import { getActiveCatalog } from '../../../../desktop/src/main/maker-host/active-catalog.js';
import { resolveSessionContextWindow } from '../../../../desktop/src/shared/sessionContextWindow.js';
import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';
import type { HostGoalRuntime } from '../../agent/goal-runtime.js';

export interface SessionsServices extends Pick<SharedWiringServices, 'agentGraph' | 'inputQueue' | 'admission' | 'sessionControlAdmission'> {
  readonly applySessionModelPreference: HostAssemblySources['applySessionModelPreference'];
  readonly generatedImages: ReturnType<typeof createHostGeneratedImages>;
  readonly hostGoal: HostGoalRuntime;
  readonly hostAutoTitle: HostAssemblySources['titlePrompt'];
  readonly hostSessionStop: ReturnType<typeof createHostSessionStop>;
  readonly hostTaskSummary: ReturnType<typeof createHostTaskSummary>;
  readonly interactionBroker: ReturnType<typeof createInteractionBroker>;
  readonly messageTurn: HostAssemblySources['messageTurn'];
  readonly peerInbox: HostAssemblySources['peerInbox'];
  readonly readSessionForRun: ReturnType<typeof createHostSessionReader>;
  readonly runtimeCreatePorts: HostAssemblySources['runtimeCreatePorts'];
  readonly startupResume: ReturnType<typeof createStartupResumeCore>;
}

export function sessionControlPorts(ports: Pick<SessionsServices, 'sessionControlAdmission' | 'hostGoal' | 'admission'>): NonNullable<HostAssemblySources['sessionMount']> {
  return {
    admission: () => ports.sessionControlAdmission,
    writer: () => ports.admission,
    goal: owner => ports.hostGoal.controls(owner),
  };
}

export function wireSessions(ports: SessionsServices) {
  wireDeviceSessionControls(ports);
  return {
    sessionMount: sessionControlPorts(ports),
    titlePrompt: ports.hostAutoTitle,
    peerInbox: ports.peerInbox,
    applySessionModelPreference: ports.applySessionModelPreference,
    userPromptMaker: () => ports.agentGraph?.maker,
    runtimeCreatePorts: ports.runtimeCreatePorts,
    readHostErrorBinding: (id, instance) => ports.inputQueue.readErrorBinding(id, instance),
    waitForSessionError: (sid, cid) => ports.inputQueue.whenTurnErrorPersisted(sid, cid),
    atContext: {
      readSession: ports.readSessionForRun,
      liveSession: id => ports.agentGraph?.maker.getSession(id),
      restoreSession: (id, check) => ports.inputQueue.restoreSession(id, check),
    },
    mediaPlan: {
      recover: ports.generatedImages.retry, pending: ports.interactionBroker.pending,
      readSession: ports.readSessionForRun, control: ports.inputQueue.assertRemoteInputControlBoundary,
    },
    sessionReads: {
      startupResumeSummary: () => ports.startupResume.summary(),
      resolveContextWindow: session => resolveSessionContextWindow(getActiveCatalog(), session),
    },
    mergeQueuedInputs: (id, ids, opts, check) => ports.inputQueue.mergeLocal(id, ids, opts, check),
    moveQueuedInput: (id, clientId, index, opts, check) => ports.inputQueue.moveLocal(id, clientId, index, opts, check),
    sessionTaskSummary: {
      setPinnedSectionCardMode: enabled => ports.hostTaskSummary.setPinnedSectionCardMode(enabled),
      requestRecap: request => ports.hostTaskSummary.requestRecap(request),
    },
    sessionStop: ports.hostSessionStop.ipc,
    messageTurn: ports.messageTurn,
  } satisfies Partial<HostAssemblySources>;
}
