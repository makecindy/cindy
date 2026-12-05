/**
 * deviceHardwareGlyphs —— 设备形态与发行版的单色图标库（Desktop SVG 渲染层）。
 * 路径定义单一事实源在 @cindy/maker-shared/device-icons，与移动端共用。
 */

import type { ReactNode } from 'react';
import {
  DEVICE_HARDWARE_GLYPHS,
  isDeviceHardwareGlyphId,
  type DeviceHardwareGlyphDef,
  type DeviceHardwareGlyphId,
} from '@cindy/maker-shared/device-icons';

export { isDeviceHardwareGlyphId, type DeviceHardwareGlyphId };

export function renderDeviceHardwareGlyph(
  id: DeviceHardwareGlyphId,
  size: number,
  className?: string,
): ReactNode {
  const glyph: DeviceHardwareGlyphDef = DEVICE_HARDWARE_GLYPHS[id];
  return (
    <svg
      width={size}
      height={size}
      viewBox={glyph.viewBox ?? '0 0 24 24'}
      className={className}
      aria-hidden
    >
      {glyph.line && (
        <path
          d={glyph.line}
          fill="none"
          stroke="currentColor"
          strokeWidth={1.75}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
      {glyph.solid && <path d={glyph.solid} fill="currentColor" fillRule="evenodd" />}
      {glyph.mark && (
        <path
          d={glyph.mark}
          fill="currentColor"
          stroke={glyph.embolden ? 'currentColor' : undefined}
          strokeWidth={glyph.embolden}
          strokeLinejoin="round"
        />
      )}
    </svg>
  );
}
