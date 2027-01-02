import { withAvailabilityPolicyMutation } from './providerShareAvailabilityPolicy.js';

import { app } from 'electron';
import { resolveAttachedServiceProfile } from '../attachedClientDataCore.js';
import { createDesktopDeviceLinkSettingsStore, getRemoteControlAccountForSession, observeDesktopControlSettings } from "./settings-store.js";
export type * from "./settings-store.js";
const desktopSettings = createDesktopDeviceLinkSettingsStore({
getUserDataDir: () => resolveAttachedServiceProfile(app.getPath('userData')),
withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
preserveUnreadable: false,
getRemoteControlAccount: () => getRemoteControlAccountForSession(),
});

export const { activateRemoteControlAccount, inspectDeviceLinkSettings, readDeviceLinkSettings, setRemoteDesktopStopGuard, onDeviceLinkSettingChanged, updateDeviceLinkSetting, writeDeviceLinkSetting, readLastKnownDeviceNames, writeLastKnownDeviceNames, setDeviceControlEnabled, setPeerPathPreference, rememberLastKnownDeviceName, forgetLastKnownDeviceName, normalizeCachedDeviceName, isPlaceholderDeviceName, __testing } = desktopSettings;

export function observeDesktopDeviceControl(profile: string) {
  return observeDesktopControlSettings(desktopSettings, profile);
}
