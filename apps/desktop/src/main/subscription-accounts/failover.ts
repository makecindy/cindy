import { desktopAccountSwitchRuntime } from './desktopAccountSwitch.js';
import * as core from './failoverCore.js';

export { captureLocalAccountSwitchGuard, isLocalSubscriptionMultiAccountTurn, type AccountFailoverDeps,
  type AccountFailoverSession } from './failoverCore.js';

type Rest<T> = T extends (runtime: never, ...args: infer Args) => unknown ? Args : never;

export const maySwitchOrphanedCodexAccount = (...args: Rest<typeof core.maySwitchOrphanedCodexAccount>) =>
  core.maySwitchOrphanedCodexAccount(desktopAccountSwitchRuntime(), ...args);

export const readSubscriptionAccountSwitch = (...args: Rest<typeof core.readSubscriptionAccountSwitch>) =>
  core.readSubscriptionAccountSwitch(desktopAccountSwitchRuntime(), ...args);

export const canSwitchSubscriptionAccount = (...args: Rest<typeof core.canSwitchSubscriptionAccount>) =>
  core.canSwitchSubscriptionAccount(desktopAccountSwitchRuntime(), ...args);

export const prepareSubscriptionAccountFailover = (...args: Rest<typeof core.prepareSubscriptionAccountFailover>) =>
  core.prepareSubscriptionAccountFailover(desktopAccountSwitchRuntime(), ...args);
