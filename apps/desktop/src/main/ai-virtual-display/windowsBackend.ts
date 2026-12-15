import type { AiVirtualDisplayBackend, AiVirtualDisplayProbe } from './types';
import { AiVirtualDisplayError } from './types';

export const WINDOWS_VIRTUAL_DISPLAY_UNSUPPORTED_REASON =
  'AI virtual display on Windows requires a signed Virtual Display Driver (IDD) and is not supported yet; it is planned for a separate release.';

export class WindowsAiVirtualDisplayBackend implements AiVirtualDisplayBackend {
  readonly platform = 'win32' as const;

  async probe(): Promise<AiVirtualDisplayProbe> {
    return {
      supported: false,
      platform: 'win32',
      backend: 'windows-unsupported',
      unsupportedCode: 'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
      unsupportedReason: WINDOWS_VIRTUAL_DISPLAY_UNSUPPORTED_REASON,
      capabilities: {
        create: false,
        routeWindow: false,
        routeBrowser: false,
        remoteDesktopView: false,
        nonFocusStealing: false,
      },
    };
  }

  async create(): Promise<never> {
    throw new AiVirtualDisplayError(
      'VIRTUAL_DISPLAY_UNSUPPORTED_PLATFORM',
      WINDOWS_VIRTUAL_DISPLAY_UNSUPPORTED_REASON,
    );
  }

  getActiveDisplay() {
    return null;
  }

  async destroy(): Promise<void> {
  }
}
