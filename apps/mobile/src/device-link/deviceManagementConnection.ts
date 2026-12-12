import { isCloudDeviceId, type DeviceLinkPeerLinkSnapshot } from '@cindy/device-link';

export type DevicePlatform = 'macos' | 'linux' | 'windows' | 'cloud' | 'unknown';
export type DeviceTransport = 'udp' | 'webrtc' | 'websocket';

export interface DeviceConnectionReading {
  path: 'direct' | 'relay' | 'deviceLink';
  transport?: DeviceTransport;
  rttMs: number | null;
}

export type DeviceConnectionReadings = ReadonlyMap<string, DeviceConnectionReading>;
export type ReadDeviceConnections = (deviceIds: readonly string[]) => DeviceConnectionReadings;
export const NO_DEVICE_CONNECTIONS: DeviceConnectionReadings = new Map();

export function devicePlatform(deviceId: string, platform: string | null): DevicePlatform {
  if (isCloudDeviceId(deviceId)) return 'cloud';
  switch (platform?.trim().toLowerCase()) {
    case 'darwin': case 'macos': case 'osx': return 'macos';
    case 'linux': return 'linux';
    case 'win32': case 'windows': return 'windows';
    case 'cloud': case 'cloud-computer': case 'cloud-host': return 'cloud';
    default: return 'unknown';
  }
}

interface AgentNetRoute {
  path: 'direct' | 'relay' | null;
  rttMs: number | null;
  directTransport?: 'udp' | 'webrtc';
  peerRelayVia?: DeviceTransport | null;
}

export function readDeviceConnections(
  deviceIds: readonly string[],
  routedLinks: readonly DeviceLinkPeerLinkSnapshot[],
  usesAgentNet: (deviceId: string) => boolean,
  agentRoute: (deviceId: string) => AgentNetRoute,
): DeviceConnectionReadings {
  const openLinks = new Map(routedLinks.filter(link => link.open).map(link => [link.deviceId, link]));
  const readings = new Map<string, DeviceConnectionReading>();
  for (const id of deviceIds) {
    if (usesAgentNet(id)) {
      const route = agentRoute(id);
      if (route.path) readings.set(id, {
        path: route.path,
        transport: route.path === 'direct' ? route.directTransport ?? 'udp' : route.peerRelayVia ?? undefined,
        rttMs: route.rttMs,
      });
    } else {
      const link = openLinks.get(id);
      if (link) readings.set(id, {
        path: 'deviceLink', transport: link.path === 'direct' ? 'webrtc' : 'websocket', rttMs: link.rttMs,
      });
    }
  }
  return readings;
}

export function deviceConnectionIsDirect(reading: DeviceConnectionReading | undefined): boolean {
  return reading?.path === 'direct' || (reading?.path === 'deviceLink' && reading.transport === 'webrtc');
}

export function signalBars(rttMs: number | null): 0 | 1 | 2 | 3 | 4 {
  if (rttMs === null) return 0;
  if (rttMs <= 40) return 4;
  if (rttMs <= 100) return 3;
  if (rttMs <= 220) return 2;
  return 1;
}
