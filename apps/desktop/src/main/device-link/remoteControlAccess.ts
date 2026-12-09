import { changeMemberAuthority } from './memberWriteFence.js';
import { readDeviceLinkSettings } from './settings-store.desktop.js';
import { createRemoteControlAccess } from "./remoteControlAccessCore.js";
export type * from "./remoteControlAccessCore.js";
export const { remoteControlAccessGeneration, syncRemoteControlAccessGeneration, deviceAccessGeneration, isControllerAccessAllowed, bumpDeviceAccessGeneration, noteControllerAccessDenied, noteControllerAccessAllowed, onRemoteControlAccessChanged } = createRemoteControlAccess({
readDeviceLinkSettings, orderDeviceChange: changeMemberAuthority,
});
