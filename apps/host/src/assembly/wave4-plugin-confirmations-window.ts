import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostTaskWriteAdmissionDeps } from '../agent/provisional-session-commit.js';
import {
  createHostPluginWindowPrompts,
  createPluginConfirmationWindowCapabilities,
  type HostPluginWindowPrompts,
} from '../agent/wave4/pluginConfirmationsCore.js';
import { createHostPluginWindowOpens, type HostPluginWindowOpens } from '../agent/wave4/pluginWindowOpensCore.js';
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
  now?: () => number;
  forgeConfirmTimeoutMs?: number;
  confirmTimeoutMs?: number;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface Wave4ConfirmationsWiring {
  confirmations: ReturnType<typeof createHostConfirmations>;
  pluginWindowPrompts: HostPluginWindowPrompts & { readonly windowOpens: HostPluginWindowOpens };
  close(): void;
}

export function withPluginWindowOpens<T extends HostPluginWindowPrompts>(
  prompts: T,
  confirmations: Pick<ReturnType<typeof createHostConfirmations>, 'selectMainPromptDocument'>,
  ports: Pick<Wave4ConfirmationsWiringPorts, 'readOwnerStamp' | 'now' | 'log'>,
): T & { readonly windowOpens: HostPluginWindowOpens } {
  const windowOpens = createHostPluginWindowOpens({
    selectMainDocument: () => confirmations.selectMainPromptDocument(),
    readOwnerStamp: ports.readOwnerStamp,
    ...(ports.now ? { now: ports.now } : {}),
    log: ports.log,
  });
  return Object.assign(prompts, { windowOpens });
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
    log: ports.log,
  });
  const pluginWindowPrompts = withPluginWindowOpens(prompts, confirmations, ports);
  return {
    confirmations,
    pluginWindowPrompts,
    close() {
      pluginWindowPrompts.close();
      confirmations.close();
    },
  };
}
