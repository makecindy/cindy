import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { ProviderShareOwned } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import type { ProviderGroupRemoteHandler } from '../../../desktop/src/main/device-link/dispatch.js';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.js';
import { createRemoteShareRouting, type RemoteShareAccess, type RemoteShareRoutes } from '../agent/wave4/providerShareRemoteRoutingCore.js';

type ShareRemotePrepared = { result: unknown } | { commit(check: () => void): Promise<unknown> };

interface ShareRemoteLocalPort {
  readonly registration: DocumentRegistration;
  assertCurrent(): void;
  prepare(raw: Readonly<Record<string, unknown>>, scope: RequestDocumentScope): Promise<ShareRemotePrepared>;
}

type ShareRemoteLocal = (registration: DocumentRegistration, action: string) => ShareRemoteLocalPort | undefined;

interface Management {
  local: ShareRemoteLocal;
  owner(): {
    running(): boolean;
    refresh(reason: string): Promise<void>;
    complete(): readonly ProviderShareOwned[] | null;
  } | null;
  ownerStamp(): HostIpcOwnerStamp | null;
  changed(owner: HostIpcOwnerStamp, action: string): void;
  peers: Pick<RemoteShareAccess, 'remoteControlEnabled' | 'controllerAllowed' | 'linkEpoch'>;
}

type RoutingCommand = Pick<RemoteShareAccess, 'authority' | 'ownerStamp'> & {
  writer?: RemoteShareAccess['writer'];
  local: ShareRemoteLocal;
  lifecycle: Pick<Management, 'owner'>;
  guestReceive: Pick<RemoteShareRoutes, 'receive'> | null;
};

export type HostShareRemoteRouting = Omit<RemoteShareAccess, 'authority' | 'writer' | 'ownerStamp'> & {
  group: ProviderGroupRemoteHandler;
  gate?: {
    inbound(sources: Management): { handle(controller: string, raw: unknown): Promise<unknown> | undefined };
  };
  command: RoutingCommand;
  changed: Management['changed'];
} & ({ writer: RemoteShareAccess['writer'] } | { command: RoutingCommand & { writer: RemoteShareAccess['writer'] } });

export function createHostShareRemoteRouting(deps: HostShareRemoteRouting): ProviderGroupRemoteHandler {
  const { command } = deps;
  const { authority, ownerStamp, guestReceive } = command;
  const writer = ('writer' in deps && deps.writer) || command.writer;
  if (!writer) throwIpcError('PRECONDITION_FAILED', 'Remote sharing writer is unavailable');
  const handle = createRemoteShareRouting({
    access: {
      authority, writer, ownerStamp, lifetime: deps.lifetime,
      localDeviceId: () => deps.localDeviceId(),
      sameAccount: id => deps.sameAccount(id),
      remoteControlEnabled: () => deps.remoteControlEnabled(),
      controllerAllowed: id => deps.controllerAllowed(id),
      linkEpoch: id => deps.linkEpoch(id),
      captureController: id => deps.captureController(id),
    },
    receive(controller, raw, check, delivery) {
      if (!guestReceive) throwIpcError('SHARE_UNAVAILABLE', 'Guest requests are unavailable');
      return guestReceive.receive(controller, raw, check, delivery);
    },
    group: (controller, raw) => deps.group.handle(controller, raw),
    manage({ controller, raw, check, delivery }) {
      if (!deps.gate) return undefined;
      const inbound = deps.gate.inbound({
        peers: {
          controllerAllowed(id) { delivery(); return id === controller && deps.controllerAllowed(id); },
          remoteControlEnabled: () => deps.remoteControlEnabled(),
          linkEpoch: id => deps.linkEpoch(id),
        },
        ownerStamp,
        owner: () => command.lifecycle.owner(),
        changed: (stamp, action) => deps.changed(stamp, action),
        local(registration, action) {
          check();
          const port = command.local(registration, action);
          if (!port) return undefined;
          return {
            registration: port.registration,
            assertCurrent() { check(); port.assertCurrent(); },
            prepare: (fields, scope) => port.prepare(fields, scope),
          };
        },
      });
      return inbound.handle(controller, raw);
    },
  });
  return {
    handle,
    decorateProviderList: result => deps.group.decorateProviderList(result),
    sharedGroupSize: providerId => deps.group.sharedGroupSize(providerId),
  };
}
