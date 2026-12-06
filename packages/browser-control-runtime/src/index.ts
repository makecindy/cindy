export type {
  BrowserActKind,
  BrowserActRequest,
  BrowserControlAction,
  BrowserControlCallOptions,
  BrowserControlErrorCode,
  BrowserControlRequest,
  BrowserControlResult,
  BrowserControlRuntime,
  BrowserControlRuntimeFactoryOptions,
  BrowserControlTarget,
  BrowserElementQuery,
  BrowserImageType,
  BrowserSnapshotFormat,
  BrowserSnapshotMode,
  BrowserSnapshotRefs,
} from './types.js';
export {
  browserProxyRouteKey,
  isBrowserProxyRequestUrlAllowed,
  isBrowserProxyRequestUrlAllowedAsync,
  resetBrowserProxyDnsVerdictCache,
  parseBrowserProxyServer,
  redactBrowserProxyRoute,
  redactBrowserProxyText,
  type BrowserProxyRoute,
  type LookupFn,
} from './proxy.js';
export { createUnavailableBrowserRuntime } from './unavailable.js';
export {
  createBrowserControlRuntime,
  type CreateBrowserControlRuntimeOptions,
} from './runtime.js';
// Host-settable runtime config (profiles / driver / ssrf policy). Lets the
// desktop host swap the effective browser config at runtime (e.g. switch the
// default profile between managed and real-Chrome takeover) WITHOUT recreating
// the runtime — config reads hot-reload per request inside the dispatcher.
export { setBrowserRuntimeConfig as setBrowserControlRuntimeConfig } from './shim/runtime-config-snapshot.js';
export {
  setBrowserLaunchDisplayEnvProvider,
  type BrowserLaunchDisplayEnv,
} from './shim/chrome-launch-env.js';
export { refreshBrowserRuntimeConfigDir } from './shim/_local/text-utils.js';
export { isPublicHttpResourceUrl } from './resource-url-policy.js';
export { assertRecipeCommand } from './recipe-command.js';
export { RecipeBrowserSessions, type RecipeTransport } from './recipe-sessions.js';
export { DEFAULT_UPLOAD_DIR as browserUploadDirectory } from './_generated/extension/src/browser/paths.js';
export {
  managedCommandHasExactArg,
  managedProfilePidOwnsCdpPort,
  parseLinuxProcCmdline,
  pidIsManagedChromeForProfile,
  readManagedProfileOwnerPid,
} from './_generated/extension/src/browser/chrome.js';
// Re-export the effective-config type under a neutral name so host code stays
// free of the vendored type's product-specific identifier.
export type {
  OpenClawConfig as BrowserRuntimeConfig,
  BrowserConfig,
  BrowserProfileConfig,
} from './shim/config-contracts.js';
