import { requireOptionalNativeModule } from 'expo-modules-core';

interface CindyHtmlPreviewModule {
  appHostAvailable?: boolean;
  retainsPreviewOnBackground?: boolean;
  startApp?(root: string, entry: string, token: string, csp: string, files: string[][]): Promise<string>;
  start(root: string, entry: string, token: string, csp: string, files: string[][]): Promise<string>;
  startOnDemand?(root: string, entry: string, token: string, csp: string): Promise<string>;
  resolveRequest?(token: string, id: string, filename: string, mime: string, status: number): Promise<boolean>;
  addListener(event: 'resourceRequest' | 'resourceClosed', listener: (event: { token: string; id: string; path?: string }) => void): { remove(): void };
  addListener(event: 'previewLost', listener: (event: { token: string }) => void): { remove(): void };
  stop(token: string): Promise<void>;
}
export default requireOptionalNativeModule<CindyHtmlPreviewModule>('CindyHtmlPreview');
