export interface BrowserLaunchDisplayEnv {
  DISPLAY: string;
  XAUTHORITY: string;
  verify?: () => boolean | Promise<boolean>;
}

let launchDisplayEnvProvider: (() => BrowserLaunchDisplayEnv | null) | null = null;

export function setBrowserLaunchDisplayEnvProvider(
  provider: (() => BrowserLaunchDisplayEnv | null) | null,
): void {
  launchDisplayEnvProvider = provider;
}

export function getBrowserLaunchDisplayEnv(): BrowserLaunchDisplayEnv | null {
  return launchDisplayEnvProvider?.() ?? null;
}
