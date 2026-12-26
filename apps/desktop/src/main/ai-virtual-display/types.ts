import type {
  AiVirtualDisplayBackendKind,
  AiVirtualDisplayCapabilities,
  AiVirtualDisplayErrorCode,
  AiVirtualDisplayInfo,
  AiVirtualDisplayPlatform,
  AiVirtualDisplayRouteResult,
} from '@cindy/device-link';

export class AiVirtualDisplayError extends Error {
  constructor(
    public readonly errorCode: AiVirtualDisplayErrorCode,
    message: string,
  ) {
    super(message);
    this.name = 'AiVirtualDisplayError';
  }
}

export interface AiVirtualDisplayProbe {
  supported: boolean;
  platform: AiVirtualDisplayPlatform;
  backend: AiVirtualDisplayBackendKind;
  unsupportedCode?: AiVirtualDisplayErrorCode;
  unsupportedReason?: string;
  capabilities: AiVirtualDisplayCapabilities;
}

export interface AiVirtualDisplayCreateOptions {
  width: number;
  height: number;
  label: string;
}

export interface AiVirtualDisplayRouteWindowOptions {
  pid?: number;
  windowId?: string;
  title?: string;
}

export interface AiVirtualDisplayLaunchEnv {
  DISPLAY: string;
  XAUTHORITY: string;
  serverPid?: number;
  peerCredPythonPath?: string;
  verify?: () => boolean | Promise<boolean>;
}

export interface AiVirtualDisplayBackend {
  readonly platform: AiVirtualDisplayPlatform;
  probe(): Promise<AiVirtualDisplayProbe>;
  create(
    options: AiVirtualDisplayCreateOptions,
    onUnexpectedExit: () => void,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayInfo>;
  getActiveDisplay(): AiVirtualDisplayInfo | null;
  getLaunchDisplayEnv?(): AiVirtualDisplayLaunchEnv | null;
  routeWindow?(
    options: AiVirtualDisplayRouteWindowOptions,
    assertAuthorized?: () => void,
  ): Promise<AiVirtualDisplayRouteResult>;
  destroy(): Promise<void>;
}
