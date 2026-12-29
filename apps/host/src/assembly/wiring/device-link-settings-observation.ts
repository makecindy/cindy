import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import { createHostLinkSettingsObservations } from '../settings-observation-links.js';
import type { SharedWiringServices } from './services.js';

type HoldServices = Pick<SharedWiringServices, 'profileDir' | 'inputQueue' | 'profileHolds'>;

export interface HostSettingsObservationLinksPort {
  readonly enabled: boolean;
  binding(args: readonly unknown[], ctx: HostIpcHandlerContext): unknown;
}

export interface DeviceLinkSettingsObservationServices {
  readonly settingsObservationLinks?: HostSettingsObservationLinksPort | null;
}

export function createHostSettingsObservationLinksFor<Link extends object>(services: HoldServices,
  ports: { readonly instanceId: string; readonly enabled?: boolean }) {
  return createHostLinkSettingsObservations<Link>({
    instanceId: ports.instanceId, profileDir: services.profileDir, enabled: ports.enabled,
    holdGeneration: () => services.inputQueue.profileHoldGeneration(),
    held: () => services.inputQueue.isHeldForDesktop(),
    onProfileHold: listener => services.profileHolds.subscribe(listener),
  });
}

const registered = new WeakMap<object, HostSettingsObservationLinksPort>();

export function registerSettingsObservationLinks(services: object, links: HostSettingsObservationLinksPort) {
  registered.set(services, links);
  return () => { if (registered.get(services) === links) registered.delete(services); };
}

export function wireDeviceLinkSettingsObservation(services: DeviceLinkSettingsObservationServices) {
  return {
    deviceLinkSettingsObservation(args: readonly unknown[], ctx: HostIpcHandlerContext): unknown {
      const links = services.settingsObservationLinks ?? registered.get(services);
      if (!links?.enabled) return throwIpcError('PRECONDITION_FAILED', 'Desktop settings observation is not attached to a Device Link');
      return links.binding(args, ctx);
    },
  };
}
