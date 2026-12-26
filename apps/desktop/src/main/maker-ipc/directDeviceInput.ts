import { isDeviceLinkInvoke, readDeviceLinkInvokeSourceDevice } from '../device-link/invoke-context.js';
import { stampDirectSendSourceDevice, stampLocalRendererInput } from './mobileClientPromptNote.js';

export function stampDirectDeviceInput(message: unknown, opts: unknown, desktopContext: (message: unknown, opts: unknown) => unknown): unknown {
  return isDeviceLinkInvoke()
    ? stampDirectSendSourceDevice(opts, readDeviceLinkInvokeSourceDevice())
    : stampLocalRendererInput(desktopContext(message, opts));
}
