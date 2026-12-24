import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { SessionDraftPorts } from '../../../desktop/src/main/localDb/sessionDraftLifecycle.js';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import {
  createHostPluginWindowPrompts,
  createPluginConfirmationWindowCapabilities,
  type HostPluginWindowPrompts,
} from '../agent/wave4/pluginConfirmationsCore.js';
import { pluginPreviewAddresses } from '../../../desktop/src/main/loopback-tunnel/pluginPreviewAddresses.js';
import { createHostPluginWindowOpens, type HostPluginWindowOpens } from '../agent/wave4/pluginWindowOpensCore.js';
import { createHostPluginTaskFocus, type HostPluginTaskFocus } from '../agent/wave4/pluginTaskFocusCore.js';
import {
  createHostPluginPickDialogs,
  type HostPluginPickDialogs,
  type HostPluginPickPlatform,
} from '../agent/wave4/pluginPickDialogsCore.js';
import {
  createHostPluginWorkspaceRequests,
  type HostPluginWorkspacePlatform,
  type HostPluginWorkspaceRequests,
} from '../agent/wave4/pluginWorkspaceRequestsCore.js';
import {
  createWave4CaptureTrafficRegistrar,
  createWave4WindowRegistrar,
  type createWave4RuntimeOwners,
} from '../agent/wave4/runtimeOwners.js';
import { recordLocalAgentWindow } from '../agent/wave4/localAgentOwnerCore.js';
import { createHostConfirmations } from '../host-confirmations.js';
import type { DomainAdmissionLease } from './domain-admission.js';
import { createWave4GroupRoomWindowCapabilities } from './wave4-group-rooms-window.js';

type Wave4Owners = ReturnType<typeof createWave4RuntimeOwners>;

export interface Wave4ConfirmationsWiringPorts {
  current(): boolean;
  bindConfirmations: Wave4Owners['bindConfirmations'];
  registerSessionWindow: Wave4Owners['registerSessionWindow'];
  groupRooms: Parameters<typeof createWave4GroupRoomWindowCapabilities>[0];
  admission: HostTaskWriteAdmissionDeps;
  lease(): (DomainAdmissionLease & { assertDeliveryCurrent?(): void }) | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  platform?(): (HostPluginPickPlatform & Partial<HostPluginWorkspacePlatform>) | null | undefined;
  drafts?: Pick<SessionDraftPorts, 'emitSessionCreated' | 'notifyPluginSessionCreated'>;
  now?: () => number;
  forgeConfirmTimeoutMs?: number;
  confirmTimeoutMs?: number;
  isRemoteCallActive?: (id: string, callId?: string) => boolean;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface Wave4ConfirmationsWiring {
  confirmations: ReturnType<typeof createHostConfirmations>;
  pluginWindowPrompts: HostPluginWindowPrompts & {
    readonly windowOpens: HostPluginWindowOpens;
    readonly pickDialogs: HostPluginPickDialogs;
    readonly workspaceRequests?: HostPluginWorkspaceRequests;
    readonly taskFocus: HostPluginTaskFocus;
  };
  close(): void;
}

function workspacePlatform(
  platform: (HostPluginPickPlatform & Partial<HostPluginWorkspacePlatform>) | null | undefined,
): HostPluginWorkspacePlatform | null {
  return platform?.canOpenPluginWorkspace && platform.focusPluginTask ? platform as HostPluginWorkspacePlatform : null;
}

export function withPluginWindowOpens<T extends HostPluginWindowPrompts>(
  prompts: T,
  confirmations: Pick<ReturnType<typeof createHostConfirmations>, 'selectMainPromptDocument'>,
  ports: Pick<Wave4ConfirmationsWiringPorts, 'readOwnerStamp' | 'platform' | 'now' | 'log'>
    & Partial<Pick<Wave4ConfirmationsWiringPorts, 'admission' | 'drafts' | 'isRemoteCallActive'>>,
): T & {
  readonly windowOpens: HostPluginWindowOpens;
  readonly pickDialogs: HostPluginPickDialogs;
  readonly workspaceRequests?: HostPluginWorkspaceRequests;
  readonly taskFocus: HostPluginTaskFocus;
} {
  const windowOpens = createHostPluginWindowOpens({
    selectMainDocument: () => confirmations.selectMainPromptDocument(),
    readOwnerStamp: ports.readOwnerStamp,
    rememberPreview: pluginPreviewAddresses.note,
    ...(ports.now ? { now: ports.now } : {}),
    log: ports.log,
  });
  const pickDialogs = createHostPluginPickDialogs({
    selectMainDocument: () => confirmations.selectMainPromptDocument(),
    readOwnerStamp: ports.readOwnerStamp,
    platform: () => ports.platform?.(),
    ...(ports.isRemoteCallActive ? { isRemoteCallActive: ports.isRemoteCallActive } : {}),
    ...(ports.now ? { now: ports.now } : {}),
    log: ports.log,
  });
  const taskFocus = createHostPluginTaskFocus({
    selectMainDocument: () => confirmations.selectMainPromptDocument(),
    readOwnerStamp: ports.readOwnerStamp,
    platform: () => workspacePlatform(ports.platform?.()),
    log: ports.log,
  });
  const drafts = ports.drafts;
  const workspaceRequests = ports.admission && drafts ? createHostPluginWorkspaceRequests({
    selectMainDocument: () => confirmations.selectMainPromptDocument(),
    readOwnerStamp: ports.readOwnerStamp,
    platform: () => workspacePlatform(ports.platform?.()),
    admission: ports.admission,
    sessionCreated: (sessionId, workdir) => {
      drafts.emitSessionCreated(sessionId);
      drafts.notifyPluginSessionCreated({ sessionId, ...(workdir ? { workdir } : {}) });
    },
    ...(ports.now ? { now: ports.now } : {}),
    log: ports.log,
  }) : undefined;
  const { invalidatePlugin, invalidateAll } = prompts;
  return Object.assign(prompts, {
    windowOpens,
    pickDialogs,
    taskFocus,
    ...(workspaceRequests ? { workspaceRequests } : {}),
    invalidatePlugin(id: string) {
      workspaceRequests?.invalidatePlugin(id);
      pickDialogs.invalidatePlugin(id);
      invalidatePlugin(id);
    },
    invalidateAll() {
      workspaceRequests?.invalidateAll();
      pickDialogs.invalidateAll();
      invalidateAll();
    },
  });
}

export function createWave4ConfirmationsWiring(ports: Wave4ConfirmationsWiringPorts): Wave4ConfirmationsWiring {
  let activeConfirmations: ReturnType<typeof createHostConfirmations> | null = null;
  const groupRoomCapabilities = createWave4GroupRoomWindowCapabilities(ports.groupRooms);
  const pluginConfirmationCapabilities = createPluginConfirmationWindowCapabilities(() => activeConfirmations);
  const registerWindow = createWave4WindowRegistrar(ports.registerSessionWindow, registration => ({
    ...groupRoomCapabilities(registration),
    ...pluginConfirmationCapabilities(registration),
  }));
  const confirmations = ports.bindConfirmations(createHostConfirmations({
    current: ports.current,
    onRegistered: (registration, endorsement) => {
      if (!ports.lease()) return;
      registerWindow(registration, endorsement);
      recordLocalAgentWindow(registration, endorsement);
    },
    onCaptureTrafficRegistered: createWave4CaptureTrafficRegistrar(ports.bindConfirmations),
  }));
  activeConfirmations = confirmations;
  const prompts = createHostPluginWindowPrompts({
    confirmations,
    admission: ports.admission,
    lease: ports.lease,
    readOwnerStamp: ports.readOwnerStamp,
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.forgeConfirmTimeoutMs !== undefined ? { forgeConfirmTimeoutMs: ports.forgeConfirmTimeoutMs } : {}),
    ...(ports.confirmTimeoutMs !== undefined ? { confirmTimeoutMs: ports.confirmTimeoutMs } : {}),
    ...(ports.isRemoteCallActive ? { isRemoteCallActive: ports.isRemoteCallActive } : {}),
    log: ports.log,
  });
  const pluginWindowPrompts = withPluginWindowOpens(prompts, confirmations, ports);
  return {
    confirmations,
    pluginWindowPrompts,
    close() {
      pluginWindowPrompts.workspaceRequests?.close();
      pluginWindowPrompts.taskFocus.close();
      pluginWindowPrompts.pickDialogs.close();
      pluginWindowPrompts.close();
      confirmations.close();
    },
  };
}
