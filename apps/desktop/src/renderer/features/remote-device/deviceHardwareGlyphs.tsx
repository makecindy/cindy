/**
 * deviceHardwareGlyphs —— 设备形态与发行版图标的 React 渲染。
 * 几何与画法规矩见 shared/deviceIconGlyphs（菜单栏面板共用同一份）。
 */

import type { ReactNode } from 'react';

import {
  DEVICE_HARDWARE_GLYPHS,
  DEVICE_HARDWARE_LINE_WIDTH,
  isDeviceHardwareGlyphId,
  type DeviceHardwareGlyphDef,
  type DeviceHardwareGlyphId,
} from '../../../shared/deviceIconGlyphs';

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
          strokeWidth={DEVICE_HARDWARE_LINE_WIDTH}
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
