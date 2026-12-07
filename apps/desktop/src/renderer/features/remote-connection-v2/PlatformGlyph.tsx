/**
 * PlatformGlyph —— 远程连接拓扑里用系统标志表示「这是什么系统」(用户要求 2026-11-06:系统类型用图标)。
 * ---------------------------------------------------------------------------
 * 全部单色、填 currentColor,颜色由外层图块决定(拓扑不上色)。标志几何与来源见
 * shared/deviceIconGlyphs(菜单栏面板共用同一份)。未知系统退回 lucide 的显示器 / 手机线框图标。
 */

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
    // 四种标志外形差很多,各自按光学大小裁 viewBox,让它们在同一图块里看起来一样大(约占八成)。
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
