import { Monitor, Smartphone } from 'lucide-react';

import { DEVICE_PLATFORM_GLYPHS, platformGlyphKind } from '../../../shared/deviceIconGlyphs';

export { platformGlyphKind };

export function PlatformGlyph({
  platform,
  isMobile,
  size = 16,
}: {
  platform: string | null;
  isMobile: boolean;
  size?: number;
}) {
  const kind = platformGlyphKind(platform);
  if (kind) {
    const glyph = DEVICE_PLATFORM_GLYPHS[kind];
    return (
      <svg width={size} height={size} viewBox={glyph.viewBox} fill="currentColor" aria-hidden>
        <path d={glyph.path} />
      </svg>
    );
  }
  const Fallback = isMobile ? Smartphone : Monitor;
  return <Fallback size={size} strokeWidth={1.75} aria-hidden />;
}
