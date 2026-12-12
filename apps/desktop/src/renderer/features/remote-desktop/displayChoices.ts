import type { RemoteDesktopCapabilities } from '@cindy/device-link';

export type Size = { width: number; height: number };

export function supportsWindowDisplay(caps?: RemoteDesktopCapabilities | null): boolean {
  return caps?.viewerDisplay === true && caps.viewerDisplayRestore === true;
}

export function windowDisplaySize(width: number, height: number): Size | null {
  if (![width, height].every((value) => Number.isFinite(value) && value > 0)) return null;
  const scale = Math.min(
    2560 / Math.max(width, height),
    Math.max(1, 320 / Math.min(width, height)),
  );
  const edge = (value: number) => Math.max(320, Math.round(value * scale));
  return { width: edge(width), height: edge(height) };
}
