import { providerShareHostPeer } from '@cindy/device-link';
import {
  DeviceLinkRevocationError, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture,
} from '@cindy/maker-shared/device-link-revocation';
import { captureHostShareRevocation, type HostShareRevocationPorts } from './receivedCatalogTransportCore.js';

export function createHostShareRevocation(ports: Omit<HostShareRevocationPorts, 'committedSettings'>) {
  function capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture {
    if (target[0] !== 'share-peer') return { state: 'unknown', target, reason: 'evidence-unavailable' };
    const [, shareId, hostDeviceId] = target;
    const disabled = ports.readDisabledControlDeviceIds();
    if (disabled.includes(hostDeviceId)) return { state: 'closed', target, closedBy: ['device', hostDeviceId] };
    if (disabled.includes(`share:${shareId}`)) return { state: 'closed', target, closedBy: ['share', shareId] };
    const { stamp } = captureHostShareRevocation({ ...ports, committedSettings: null }, shareId, hostDeviceId,
      providerShareHostPeer(shareId, hostDeviceId));
    return { state: 'current', target, stamp };
  }
  return {
    capture,
    assertCurrent(captured: DeviceLinkRevocationCapture): void {
      if (captured.state !== 'current') throw new DeviceLinkRevocationError(captured);
      const now = capture(captured.target);
      if (now.state !== 'current' || now.stamp !== captured.stamp) throw new DeviceLinkRevocationError(now);
    },
  };
}
