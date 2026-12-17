import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { HostTaskWriteAdmissionDeps } from '../../agent/provisional-session-commit.js';
import {
  createHostPluginWindowPrompts,
  createPluginConfirmationWindowCapabilities,
  createWave4PluginConfirmationsCore,
  type HostPluginWindowPrompts,
} from '../../agent/wave4/pluginConfirmationsCore.js';
import { createWave4WindowRegistrar, type createWave4RuntimeOwners } from '../../agent/wave4/runtimeOwners.js';
import { createHostConfirmations } from '../../host-confirmations.js';
import type { DomainAdmissionLease } from '../domain-admission.js';
import { createWave4GroupRoomWindowCapabilities } from '../wave4-group-rooms-window.js';
import type { SharedWiringServices } from './services.js';
import type { WorktreesServices } from './worktrees.js';

export type Wave4PluginConfirmationsServices = Pick<
  SharedWiringServices,
  | 'admission'
  | 'eventHub'
  | 'pluginWindowPrompts'
  | 'readSessionOwnerStamp'
  | 'sessionControlAdmission'
  | 'targetedConfirmations'
  | 'taskWriteAdmission'
> & Pick<WorktreesServices, 'plugins'>;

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
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface Wave4ConfirmationsWiring {
  confirmations: ReturnType<typeof createHostConfirmations>;
  pluginWindowPrompts: HostPluginWindowPrompts;
  close(): void;
}

export function createWave4ConfirmationsWiring(ports: Wave4ConfirmationsWiringPorts): Wave4ConfirmationsWiring {
  let activeConfirmations: ReturnType<typeof createHostConfirmations> | null = null;
  const groupRoomCapabilities = createWave4GroupRoomWindowCapabilities(ports.groupRooms);
  const pluginConfirmationCapabilities = createPluginConfirmationWindowCapabilities(() => activeConfirmations);
  const confirmations = ports.bindConfirmations(createHostConfirmations({
    current: ports.current,
    onRegistered: createWave4WindowRegistrar(ports.registerSessionWindow, registration => ({
      ...groupRoomCapabilities(registration),
      ...pluginConfirmationCapabilities(registration),
    })),
  }));
  activeConfirmations = confirmations;
  const pluginWindowPrompts = createHostPluginWindowPrompts({
    confirmations,
    admission: ports.admission,
    lease: ports.lease,
    readOwnerStamp: ports.readOwnerStamp,
    ...(ports.now ? { now: ports.now } : {}),
    log: ports.log,
  });
  return {
    confirmations,
    pluginWindowPrompts,
    close() {
      pluginWindowPrompts.close();
      confirmations.close();
    },
  };
}

export function wireWave4PluginConfirmations(ports: Wave4PluginConfirmationsServices) {
  let core: ReturnType<typeof createWave4PluginConfirmationsCore> | undefined;
  return {
    wave4PluginConfirmations() {
      return core ??= createWave4PluginConfirmationsCore({
        admission: ports.taskWriteAdmission,
        lease: () => ports.sessionControlAdmission?.current() ?? ports.admission,
        plugins: () => ports.plugins,
        confirmations: () => ports.targetedConfirmations,
        windowPrompts: () => ports.pluginWindowPrompts ?? null,
        readOwnerStamp: () => ports.readSessionOwnerStamp(),
        publishPush: (channel, payload, ownerStamp) => {
          ports.eventHub.publish({ type: 'plugin_push', channel, payload, ownerStamp });
        },
      });
    },
  };
}
