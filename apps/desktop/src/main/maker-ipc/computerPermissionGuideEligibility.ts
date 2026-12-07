import { usesMacProtectionOverride } from '../../shared/macControlPermission.js';

export function getComputerPermissionGuideMode(options: {
  platform: NodeJS.Platform;
  systemVersion?: string;
  showGuide: boolean;
  appBundlePath: string | null;
}): 'driver' | 'settings' | 'drag' {
  if (options.platform !== 'darwin' || !options.showGuide || !options.appBundlePath) return 'driver';
  return usesMacProtectionOverride(options.platform, options.systemVersion) ? 'settings' : 'drag';
}
