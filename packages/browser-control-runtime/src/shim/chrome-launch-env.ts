export interface BrowserLaunchDisplayEnv {
  DISPLAY: string;
  XAUTHORITY: string;
  /** Optional host-bound live validator invoked immediately before spawning Chrome. */
  verify?: () => boolean | Promise<boolean>;
}

let launchDisplayEnvProvider: (() => BrowserLaunchDisplayEnv | null) | null = null;

/**
 * Host hook supplying Linux Xvfb `DISPLAY` + `XAUTHORITY` solely to managed
 * Chrome child-process spawns, without ever mutating the host `process.env`.
 */
export function setBrowserLaunchDisplayEnvProvider(
  provider: (() => BrowserLaunchDisplayEnv | null) | null,
): void {
  launchDisplayEnvProvider = provider;
}

export function getBrowserLaunchDisplayEnv(): BrowserLaunchDisplayEnv | null {
  return launchDisplayEnvProvider?.() ?? null;
}
