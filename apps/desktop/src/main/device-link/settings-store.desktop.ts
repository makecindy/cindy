import { withAvailabilityPolicyMutation } from './providerShareAvailabilityPolicy.js';

import { app } from 'electron';
import { resolveAttachedServiceProfile } from '../attachedClientDataCore.js';
import { createDeviceLinkSettingsStore } from "./settings-store.js";
export type * from "./settings-store.js";
export const { inspectDeviceLinkSettings, readDeviceLinkSettings, readQueuedPeerAttachmentPolicy, onDeviceLinkSettingChanged, updateDeviceLinkSetting, writeDeviceLinkSetting, readLastKnownDeviceNames, writeLastKnownDeviceNames, setDeviceControlEnabled, setPeerPathPreference, rememberLastKnownDeviceName, forgetLastKnownDeviceName, normalizeCachedDeviceName, isPlaceholderDeviceName, __testing } = createDeviceLinkSettingsStore({
getUserDataDir: () => resolveAttachedServiceProfile(app.getPath('userData')),
withAvailabilityPolicyMutation: (providerId, work) => withAvailabilityPolicyMutation(providerId, work),
preserveUnreadable: false,
});
