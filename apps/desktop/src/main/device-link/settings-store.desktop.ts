import { withAvailabilityPolicyMutation } from './providerShareAvailabilityPolicy.js';

import { app } from 'electron';
import { createDeviceLinkSettingsStore } from "./settings-store.js";
export type * from "./settings-store.js";
export const { inspectDeviceLinkSettings, readDeviceLinkSettings, onDeviceLinkSettingChanged, updateDeviceLinkSetting, writeDeviceLinkSetting, readLastKnownDeviceNames, writeLastKnownDeviceNames, setDeviceControlEnabled, setPeerPathPreference, rememberLastKnownDeviceName, forgetLastKnownDeviceName, normalizeCachedDeviceName, isPlaceholderDeviceName, __testing } = createDeviceLinkSettingsStore({
getUserDataDir: () => app.getPath('userData'),
withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
preserveUnreadable: false,
});
