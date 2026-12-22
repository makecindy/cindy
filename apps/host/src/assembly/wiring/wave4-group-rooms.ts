import type { HostAssemblySources } from '../context.js';
import type { SharedWiringServices } from './services.js';

export type Wave4GroupRoomsServices = Pick<SharedWiringServices, 'captureWave4'>;

export function wireWave4GroupRooms(ports: Wave4GroupRoomsServices) {
  return {
    captureGroupRoom: (request, channel) => ports.captureWave4(request)?.operation('chatRooms', channel),
  } satisfies Partial<HostAssemblySources>;
}
