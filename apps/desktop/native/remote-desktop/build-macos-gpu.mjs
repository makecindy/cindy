import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { buildMacAddon } from '../build-mac-addon.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
export function buildMacGpuCapture(output, arch = process.arch) {
  buildMacAddon(path.join(here, 'macos-gpu.mm'), output, arch, [
    'Foundation', 'CoreGraphics', 'CoreMedia', 'CoreVideo', 'IOKit', 'IOSurface', 'ScreenCaptureKit',
  ]);
}
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  buildMacGpuCapture(
    process.argv[2] || path.join(here, '../../resources/tools/remote-desktop/cindy-macos-gpu.node'),
    process.argv[3],
  );
}
