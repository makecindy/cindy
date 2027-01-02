import { providerShareHostPeer } from '@cindy/device-link';
import {
  DeviceLinkRevocationError, type DeviceLinkReadTarget, type DeviceLinkRevocationCapture,
} from '@cindy/maker-shared/device-link-revocation';
import { captureHostShareRevocation, type HostShareRevocationPorts } from './receivedCatalogTransportCore.js';

export const HOST_SHARE_REVOCATION_NOTES = {
  role: 'Host 自己保存链路设置时，确认本机没有关掉某台电脑或某份分享。桌面保存时用链路给出的已提交记录，不走这里。普通任务用分享、分组读分享和分组远控管理共用这一份。',
  unreadable: '设置文件读不出来时读取会退回默认值，看上去像什么都没关掉，所以每次确认前先看文件能否读出，读不出就按未确认拒绝。',
} as const;

export interface HostRevocationPorts extends Omit<HostShareRevocationPorts, 'committedSettings'> {
  settingsReadable(): boolean;
}

export interface HostRevocationSource {
  capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture;
  assertCurrent(captured: DeviceLinkRevocationCapture): void;
}

export function linkRevocation(link: {
  readonly settingsRevocation: HostRevocationSource | null;
  readonly shareRevocation?: HostRevocationSource;
}): HostRevocationSource | null {
  return link.shareRevocation ?? link.settingsRevocation;
}

export function createHostShareRevocation(ports: HostRevocationPorts): HostRevocationSource {
  function capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture {
    if (!ports.settingsReadable()) return { state: 'unknown', target, reason: 'settings-unavailable' };
    const disabled = ports.readDisabledControlDeviceIds();
    if (target[0] === 'device') {
      const deviceId = target[1];
      if (disabled.includes(deviceId)) return { state: 'closed', target, closedBy: target };
      return { state: 'current', target,
        stamp: JSON.stringify([ports.remoteControlAccessGeneration(), ports.deviceAccessGeneration(deviceId)]) };
    }
    const [, shareId, hostDeviceId] = target;
    if (disabled.includes(hostDeviceId)) return { state: 'closed', target, closedBy: ['device', hostDeviceId] };
    if (disabled.includes(`share:${shareId}`)) return { state: 'closed', target, closedBy: ['share', shareId] };
    const { stamp } = captureHostShareRevocation({ ...ports, committedSettings: null }, shareId, hostDeviceId,
      providerShareHostPeer(shareId, hostDeviceId));
    return { state: 'current', target, stamp };
  }
  return {
    capture,
    assertCurrent(captured) {
      if (captured.state !== 'current') throw new DeviceLinkRevocationError(captured);
      const now = capture(captured.target);
      if (now.state !== 'current' || now.stamp !== captured.stamp) throw new DeviceLinkRevocationError(now);
    },
  };
}
