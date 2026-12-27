import {
  assertRevocationCurrent, captureRevocation, type DeviceLinkCloseEpochs, type DeviceLinkCommittedSettings, type DeviceLinkReadTarget,
  type DeviceLinkRevocationCapture, type DeviceLinkRevocationEvidence, type DeviceLinkRevocationScope,
} from '@cindy/maker-shared/device-link-revocation';
import type { createDeviceLinkSettingsStore } from '../../../desktop/src/main/device-link/settings-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureDirIdentity } from './fsDomainKey.ts';

type DeviceLinkSettingsStore = ReturnType<typeof createDeviceLinkSettingsStore>;
const UNBOUND: DeviceLinkRevocationScope = { ownerId: '', profileKey: '' };

export type HostDeviceLinkSettingsAuthority = 'host' | 'desktop';

export function refuseDesktopOwnedSetting(): never {
  return throwIpcError('PRECONDITION_FAILED', '请在 Desktop 处理此设置');
}

export function desktopProfileKey(profileDir: string): string | null {
  const identity = captureDirIdentity(profileDir, { followSymlink: true });
  if (identity.kind !== 'directory') return null;
  const { dev, ino, birthtimeNs } = identity.identity;
  return `${identity.physicalPath}\0${dev}:${ino}:${birthtimeNs}`;
}

export function createDesktopOwnedSettings(store: DeviceLinkSettingsStore, ports: {
  profileDir: string;
  ownerId: () => string | null;
  evidence?: () => DeviceLinkRevocationEvidence | undefined;
  closeEpochs?: () => DeviceLinkCloseEpochs;
  profileKey?: () => string | null;
}) {
  const profileKey = ports.profileKey ?? (() => desktopProfileKey(ports.profileDir));
  const scope: DeviceLinkRevocationScope | null = (() => {
    const ownerId = ports.ownerId();
    const key = profileKey();
    return ownerId && key ? { ownerId, profileKey: key } : null;
  })();
  function committed(): DeviceLinkCommittedSettings {
    const ownerId = ports.ownerId();
    const key = profileKey();
    const inspected = store.inspectDeviceLinkSettings();
    if (!ownerId || !key || inspected.status !== 'ready' || Object.values(inspected.sources).every(source => source === 'default')) {
      return { status: 'unavailable' };
    }
    const evidence = ports.evidence?.();
    return { status: 'ready', ownerId, profileKey: key, disabledControlDeviceIds: inspected.value.disabledControlDeviceIds, ...(evidence ? { evidence } : {}) };
  }
  return {
    store: {
      ...store,
      activateRemoteControlAccount: refuseDesktopOwnedSetting,
      updateDeviceLinkSetting: refuseDesktopOwnedSetting,
      writeDeviceLinkSetting: refuseDesktopOwnedSetting,
      writeLastKnownDeviceNames: refuseDesktopOwnedSetting,
      setDeviceControlEnabled: refuseDesktopOwnedSetting,
      setPeerPathPreference: refuseDesktopOwnedSetting,
      rememberLastKnownDeviceName: refuseDesktopOwnedSetting,
      forgetLastKnownDeviceName: refuseDesktopOwnedSetting,
    } satisfies DeviceLinkSettingsStore,
    capture(target: DeviceLinkReadTarget): DeviceLinkRevocationCapture {
      return captureRevocation(target, scope ? committed() : { status: 'unavailable' }, scope ?? UNBOUND, ports.closeEpochs?.());
    },
    assertCurrent(capture: DeviceLinkRevocationCapture): void {
      assertRevocationCurrent(capture, scope ? committed() : { status: 'unavailable' }, scope ?? UNBOUND, ports.closeEpochs?.());
    },
  };
}
