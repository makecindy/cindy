export type BrowserProfileConfig = {
  cdpPort?: number;
  cdpUrl?: string;
  userDataDir?: string;
  mcpCommand?: string;
  mcpArgs?: string[];
  driver?: "openclaw" | "clawd" | "existing-session";
  headless?: boolean;
  executablePath?: string;
  attachOnly?: boolean;
  color: string;
  displayName?: string;
};
export type BrowserSnapshotDefaults = {
  mode?: "efficient";
};
export type BrowserTabCleanupConfig = {
  enabled?: boolean;
  idleMinutes?: number;
  maxTabsPerSession?: number;
  sweepMinutes?: number;
};
export type BrowserSsrFPolicyConfig = {
  dangerouslyAllowPrivateNetwork?: boolean;
  allowRfc2544BenchmarkRange?: boolean;
  allowIpv6UniqueLocalRange?: boolean;
  allowedHostnames?: string[];
  hostnameAllowlist?: string[];
};
export type BrowserConfig = {
  enabled?: boolean;
  evaluateEnabled?: boolean;
  cdpUrl?: string;
  remoteCdpTimeoutMs?: number;
  remoteCdpHandshakeTimeoutMs?: number;
  localLaunchTimeoutMs?: number;
  localCdpReadyTimeoutMs?: number;
  actionTimeoutMs?: number;
  color?: string;
  executablePath?: string;
  spawnWithoutShell?: boolean;
  headless?: boolean;
  noSandbox?: boolean;
  attachOnly?: boolean;
  cdpPortRangeStart?: number;
  defaultProfile?: string;
  profiles?: Record<string, BrowserProfileConfig>;
  snapshotDefaults?: BrowserSnapshotDefaults;
  tabCleanup?: BrowserTabCleanupConfig;
  ssrfPolicy?: BrowserSsrFPolicyConfig;
  extraArgs?: string[];
};
