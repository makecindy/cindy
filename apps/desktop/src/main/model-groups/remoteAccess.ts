import type { IpcMainInvokeEvent } from 'electron';

import { isDeviceLinkInvoke, readDeviceLinkModelSelectionOrigin } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { assertModelGroupsCallerCore } from './remoteAccessCore.js';

export function assertModelGroupsCaller(
  event: IpcMainInvokeEvent,
  deps: { isDeviceLink: () => boolean; origin: () => 'owner' | 'scoped' | undefined; assertTrusted: (event: IpcMainInvokeEvent) => void } = {
    isDeviceLink: isDeviceLinkInvoke,
    origin: readDeviceLinkModelSelectionOrigin,
    assertTrusted: assertTrustedAppRendererEvent,
  },
): void {
  assertModelGroupsCallerCore({
    isDeviceLink: deps.isDeviceLink,
    origin: deps.origin,
    assertLocal: () => deps.assertTrusted(event),
  });
}
