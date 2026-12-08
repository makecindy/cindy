const ALLOWED_ROOT_SCOPES: readonly string[] = [
  'lifecycle',
  'startup-diagnostics',
  'logger',
  'process',
  'power-diagnostics',
  'power-blocker',
  'idleManager',
  'app-presence',
  'appSessionState',
  'renderer-guard',
  'csp',
  'secondary-windows',
  'windows-tray',
  'relaunch-activity',

  'log-upload',
  'log-support',

  'updateService',
  'update-presentation',
  'releaseNotesService',
  'agent-binaries',
  'managed-tools',

  'clientEndpoints',
  'manifestService',
  'serverApiClient',
  'heartbeat',
  'outbound-proxy',
  'outbound-fetch',

  'DbClient',
  'db-worker',
  'db-rpc',
  'migrate',
  'schema-drift-detector',
  'schema-drift-repair',

  'remote-daemon-bridge',

  'authManager',
  'auth-adapters',
  'auth-boundary',
  'safe-storage',

  'legacyUserDataMigration',
  'analytics-settings',
  'sidebar-settings',
  'canaryFlagStore',
];

const ALLOWED_EXACT_SCOPES: readonly string[] = [
  'diag-error',
  'renderer-error',
  'host-error',
  'workdir-diagnostics',
  'agent-net',
  'device-link',
  'device-link:direct',
  'device-link:compression',
  'device-link-ownership',
  'device-link:ipc-diagnostics',
  'device-link:execution-diagnostics',
  'device-link-transfer',
  'device-link:cross-process-lock',
  'localDb',
  'memory-usage',
  'remote-desktop:display-backend',
  'session-start-timing',
  'explicit-stop',
  'exec-file-diagnostic',
  'model-group-decisions',
  'main-window-maximize-recovery',
  'r:render-watchdog',
];

const DENIED_SUB_SCOPES: readonly string[] = [
  'localDb/messages',
  'auth-boundary:mirror-cache-purge',
  'auth-adapters:asset-prep',
  'auth-adapters:cred-path',
  'device-link:ipc',
  'device-link:mediaFetch',
  'device-link:mediaTransfer',
  'device-link:outboundMedia',
  'device-link:outboundImageCompress',
  'device-link:mirror-cache',
  'device-link:mirror-cache-purge',
  'device-link:remoteMediaProtocol',
  'device-link:session-reference',
  'device-link:telegram',
];

const NOTABLE_DENIED_ROOTS: readonly string[] = [
  'console',
  'renderer-console',
  'secrets',
  'providerSecretStore',
  'voice-input',
  'desktop-commands',
  'terminal',
  'file-browser',
  'session-search',
  'chat-history-search',
  'skillhub',
  'brain',
  'goal-host',
  'learn-host',
  'legacy-xdmaker-migration',
  'manifestIO',
  'ownerNamespaceMigration',
];

function isUnderRoot(scope: string, root: string): boolean {
  if (scope === root) return true;
  return scope.startsWith(`${root}/`) || scope.startsWith(`${root}:`);
}

function matchesDeniedSubScope(scope: string): boolean {
  const norm = scope.replace(/:/g, '/');
  for (const denied of DENIED_SUB_SCOPES) {
    if (isUnderRoot(norm, denied.replace(/:/g, '/'))) return true;
  }
  return false;
}

export function isAllowedScope(scope: string): boolean {
  if (!scope) return false;
  if (matchesDeniedSubScope(scope)) return false;
  if (ALLOWED_EXACT_SCOPES.includes(scope)) return true;
  for (const root of ALLOWED_ROOT_SCOPES) {
    if (isUnderRoot(scope, root)) return true;
  }
  return false;
}

export const __testing = {
  ALLOWED_ROOT_SCOPES,
  ALLOWED_EXACT_SCOPES,
  DENIED_SUB_SCOPES,
  NOTABLE_DENIED_ROOTS,
  matchesDeniedSubScope,
};
