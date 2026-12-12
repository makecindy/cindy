const DESKTOP_PLATFORMS = new Set(['darwin', 'win32', 'linux']);
const MOBILE_PLATFORMS = new Set(['ios', 'android']);

export function isDesktopPlatform(platform: string | undefined | null): boolean {
  return typeof platform === 'string' && DESKTOP_PLATFORMS.has(platform);
}

export function isMobilePlatform(platform: string | undefined | null): boolean {
  return typeof platform === 'string' && MOBILE_PLATFORMS.has(platform);
}

export function supportsRemoteGhostGrantPlatform(platform: string | undefined | null): boolean {
  return isDesktopPlatform(platform) || platform === 'web';
}

export function isSupportedControllerPlatform(platform: string | undefined | null): boolean {
  return isDesktopPlatform(platform) || isMobilePlatform(platform);
}

const platformByDevice = new Map<string, string>();
const appByDevice = new Map<string, string>();

export function setControllerPlatform(deviceId: string, platform: string | null, app?: string): void {
  if (platform) platformByDevice.set(deviceId, platform);
  else platformByDevice.delete(deviceId);
  if (app) appByDevice.set(deviceId, app);
}

export function getControllerApp(deviceId: string): string | undefined {
  return appByDevice.get(deviceId);
}

export function getControllerPlatform(deviceId: string): string | undefined {
  return platformByDevice.get(deviceId);
}

export function clearControllerPlatforms(): void {
  platformByDevice.clear();
  appByDevice.clear();
}

export function clearControllerPlatformsExcept(keep?: (deviceId: string) => boolean): void {
  if (!keep) {
    clearControllerPlatforms();
    return;
  }
  for (const id of [...platformByDevice.keys()]) {
    if (!keep(id)) platformByDevice.delete(id);
  }
  for (const id of [...appByDevice.keys()]) {
    if (!keep(id)) appByDevice.delete(id);
  }
}

export function knownMobileDeviceIds(): string[] {
  return [...platformByDevice].filter(([, platform]) => isMobilePlatform(platform)).map(([deviceId]) => deviceId);
}
