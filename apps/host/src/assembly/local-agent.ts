import { captureDataOwnerBroadcastScope, isDataOwnerBroadcastScopeCurrent } from '../../../desktop/src/main/device-link/broadcast-tap.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { persistSessionFieldsWith } from '../../../desktop/src/main/localDb/sessionFieldPersistence.js';
import { getActiveCatalog } from '../../../desktop/src/main/maker-host/active-catalog.js';
import { resolveSessionContextWindow } from '../../../desktop/src/shared/sessionContextWindow.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { LocalAgentVisiblePorts } from '../agent/wave4/localAgentVisibleCore.js';
import type { PluginsServices } from './wiring/plugins.js';
import type { SharedWiringServices } from './wiring/services.js';
import { startHostLocalAgent, type LocalAgentHostPorts } from '../agent/wave4/localAgentHostCore.js';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { HostFamilyAssembly } from './context.js';
import type { LocalAgentPrompt } from '../../../desktop/src/main/local-agent/serviceCore.js';

export const localAgentLegacyPromptFields = {
  ticket: 'required', title: 'required', message: 'required', detail: 'required',
  confirmText: 'required', cancelText: 'required',
} satisfies ResultFields<Pick<LocalAgentPrompt, 'title' | 'message' | 'detail' | 'confirmText' | 'cancelText'> & { ticket: string }>;

export const localAgentPromptFields = {
  ticket: 'required', title: 'required', message: 'required', detail: 'required',
  confirmText: 'required', cancelText: 'required',
  tertiaryText: 'optional',
} satisfies ResultFields<LocalAgentPrompt & { ticket: string }>;

export async function assembleLocalAgent(ports: LocalAgentHostPorts) {
  const agent = await startHostLocalAgent(ports);
  const bindings = {
    'local-agent:connections': (_, ctx) => agent.connections(ctx),
    'local-agent:developer-connection': (_, ctx) => agent.developerConnection(ctx),
    'local-agent:revoke': ([id], ctx) => agent.revoke(ctx, id),
    'local-agent:set-create-visible-sessions': ([id, enabled], ctx) => agent.preference(ctx, id, enabled),
    'local-agent:confirmation:answer': ([body], ctx) => agent.confirmation(ctx, body, false),
    'local-agent:confirmation:answer:v2': ([body], ctx) => agent.confirmation(ctx, body, true),
  } satisfies Record<string, HostIpcBinding>;
  return { bindings, registered: agent.registered, close: agent.close, closing: agent.closing };
}

export interface LocalAgentServices extends Pick<SharedWiringServices,
  'hostWriteRefusal' | 'sessionControlAdmission' | 'readSessionOwnerStamp' | 'eventHub' | 'inputQueue' | 'insertSessionMessage' | 'captureWave4'
>, Pick<PluginsServices, 'pendingHandoff'> {
  readonly agentGraph: ReturnType<LocalAgentHostPorts['graph']>;
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'Local application writer retired');
}

export function captureLocalAgentServices(ports: LocalAgentServices) {
  const { agentGraph, inputQueue, pendingHandoff, insertSessionMessage, eventHub, sessionControlAdmission } = ports;
  const db = getCurrentDbClientSnapshot() ?? unavailable();
  const stamp = ports.readSessionOwnerStamp() ?? unavailable();
  const lease = sessionControlAdmission?.current() ?? unavailable();
  if (!agentGraph || stamp.dataOwnerId !== db.userId) unavailable();
  function current() {
    const owner = ports.readSessionOwnerStamp();
    return owner?.dataOwnerId === stamp.dataOwnerId && owner?.ownerGeneration === stamp.ownerGeneration &&
      ports.agentGraph === agentGraph && ports.inputQueue === inputQueue && ports.pendingHandoff === pendingHandoff &&
      ports.eventHub === eventHub && ports.insertSessionMessage === insertSessionMessage &&
      db === getCurrentDbClientSnapshot() && ports.sessionControlAdmission?.current() === lease;
  }
  const publish = (event: Record<string, unknown>) => {
    if (!current()) unavailable();
    eventHub.publish({ ...event, ownerStamp: stamp });
  };
  const visible: LocalAgentVisiblePorts = {
    persistFields(id, patch, options) {
      if (!current() || Object.keys(patch).some(field => field !== 'permissionMode' && field !== 'providerId')) unavailable();
      return persistSessionFieldsWith({
        captureOwnerScope: captureDataOwnerBroadcastScope,
        isOwnerScopeCurrent: scope => !!scope && isDataOwnerBroadcastScopeCurrent(scope) && current(),
        broadcastSessionPatched: (sessionId, fields) => publish({ type: 'session_changed', sessionId, patch: fields }),
        applyContextWindowBudget: unavailable,
      }, id, patch, options);
    },
    wire: session => inputQueue.wireHostSession(session),
    insert: insertSessionMessage,
    pending: pendingHandoff,
    publish,
    attempt: action => inputQueue.withInputAttempt(action),
    async reserve(id, check) {
      const admitted = inputQueue.captureNewInput();
      if (inputQueue.isTurnRunning(id) || inputQueue.hasPendingQueuedWork(id)) unavailable();
      const release = await inputQueue.beginImTurnUnderSendLock(id, () => { check(); admitted?.(); });
      return release ?? unavailable();
    },
    async drain(id) {
      await inputQueue.drainHistory(id);
      return current() && !inputQueue.isTurnRunning(id) && !inputQueue.isTurnSettling(id);
    },
    window: async (_, route) => resolveSessionContextWindow(getActiveCatalog(), route),
  };
  return {
    writeRefused: () => !!ports.hostWriteRefusal(),
    graph: () => current() ? agentGraph : null,
    admission: () => current() ? lease : null,
    holdGeneration: () => inputQueue.profileHoldGeneration(),
    captureDocument: ctx => current() ? ports.captureWave4(ctx)?.scope ?? null : null,
    visible,
  } satisfies Pick<LocalAgentHostPorts, 'graph' | 'writeRefused' | 'admission' | 'holdGeneration' | 'captureDocument' | 'visible'>;
}

type LocalAgentSource = ReturnType<typeof import('./wiring/local-agent.js').wireLocalAgent>;
declare module './family-ports.js' {
  interface HostFamilySources extends LocalAgentSource {}
}

export const localAgentFamily = {
  family: 'local-agent',
  ports: { localAgent: 'lazy' },
  resultFields: {
    'local-agent:connections': {
      'result[]': { id: 'required', name: 'required', clientId: 'optional', createVisibleSessions: 'optional' },
    },
    'local-agent:developer-connection': { result: { state: 'required', code: 'required' } },
    'local-agent:confirmation:answer': { 'result|1': localAgentLegacyPromptFields },
    'local-agent:confirmation:answer:v2': { 'result|1': localAgentPromptFields },
  },
  bind(ctx: LocalAgentSource) {
    const bindings = () => ctx.localAgent.bindings;
    return {
      'local-agent:connections': (args, caller) => bindings()['local-agent:connections'](args, caller),
      'local-agent:developer-connection': (args, caller) => bindings()['local-agent:developer-connection'](args, caller),
      'local-agent:revoke': (args, caller) => bindings()['local-agent:revoke'](args, caller),
      'local-agent:set-create-visible-sessions': (args, caller) => bindings()['local-agent:set-create-visible-sessions'](args, caller),
      'local-agent:confirmation:answer': (args, caller) => bindings()['local-agent:confirmation:answer'](args, caller),
      'local-agent:confirmation:answer:v2': (args, caller) => bindings()['local-agent:confirmation:answer:v2'](args, caller),
    };
  },
} satisfies HostFamilyAssembly;
