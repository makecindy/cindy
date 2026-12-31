import { desktopAccountSwitchRuntime } from './desktopAccountSwitch.js';
import * as core from './prepareSendCore.js';

export const prepareSubscriptionAccountForSend = (sessionId: string, deps: core.PrepareAccountSendDeps): Promise<boolean> =>
  core.prepareSubscriptionAccountForSend(desktopAccountSwitchRuntime(), sessionId, deps);
