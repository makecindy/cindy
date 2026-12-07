/**
 * DeviceIcon —— 统一的设备图标渲染组件。
 * ---------------------------------------------------------------------------
 * 优先级：
 *   1. 用户自定义图标（上传的 48×48 图片，或选中的预设设备/角色/平台图标）；
 *   2. 官方云主机（isCloudHost 或已知云主机 / CIS deviceId）→ Cindy 图标；
 *   3. 自动识别硬件形态与 Linux 发行版（MacBook / Mac Studio / Mac mini / iMac /
 *      Mac Pro / 迷你主机 / 掌机 / NAS / 树莓派 / Docker / Ubuntu / Arch / Debian 等）；
 *   4. 其余设备默认 → OS 平台矢量图标（PlatformGlyph）。
 *
 * 硬件形态与发行版图标都出自 deviceHardwareGlyphs（线框机身 + 实心细节）；
 * 只有场景 / 角色类预设用 Lucide 线性图标。
 */

import type { ComponentType } from 'react';
import {
  Bot,
  Briefcase,
  Building2,
  Gamepad2,
  Globe,
  Home,
  Monitor,
  Rocket,
  Shield,
  Sparkles,
  Wrench,
} from 'lucide-react';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';

import {
  DEVICE_ROLE_GLYPH_SCALE,
  DEVICE_ROLE_GLYPH_STROKE_WIDTH,
} from '../../../shared/deviceIconGlyphs';
import { CindyMark } from '@/components/icons/CindyMark';
import { PlatformGlyph } from '@/features/remote-connection-v2/PlatformGlyph';
import { cn } from '@/lib/utils';

import { isDeviceHardwareGlyphId, renderDeviceHardwareGlyph } from './deviceHardwareGlyphs';
import { resolveAutoDevicePreset } from '../../../shared/deviceIconResolver';
import {
  isDeviceCustomImage,
  isDevicePresetIcon,
  useDeviceCustomIcon,
  useIsOfficialCloudDevice,
  type DeviceCustomIcon,
  type DevicePresetIcon,
} from './deviceIconStore';

type LucideGlyph = ComponentType<{
  size?: number;
  strokeWidth?: number;
  className?: string;
  'aria-hidden'?: boolean;
}>;

/** 场景 / 角色类预设不是硬件形态，沿用 Lucide 线性图标（菜单栏面板的副本见 DEVICE_ROLE_GLYPHS）。 */
const ROLE_PRESET_GLYPHS: Partial<Record<DevicePresetIcon, LucideGlyph>> = {
  home: Home,
  building: Building2,
  briefcase: Briefcase,
  globe: Globe,
  sparkles: Sparkles,
  rocket: Rocket,
  wrench: Wrench,
  shield: Shield,
  bot: Bot,
  gamepad: Gamepad2,
};

export function renderDevicePresetGlyph(
  preset: DevicePresetIcon,
  size: number,
  className?: string,
) {
  if (preset === 'cindy') {
    return <CindyMark size={Math.max(12, Math.round(size * 0.85))} className={className} />;
  }
  if (isDeviceHardwareGlyphId(preset)) {
    return renderDeviceHardwareGlyph(preset, size, className);
  }
  if (preset === 'apple') {
    return <PlatformGlyph platform="darwin" isMobile={false} size={size} />;
  }
  if (preset === 'windows') {
    return <PlatformGlyph platform="win32" isMobile={false} size={size} />;
  }
  if (preset === 'linux') {
    return <PlatformGlyph platform="linux" isMobile={false} size={size} />;
  }
  if (preset === 'android') {
    return <PlatformGlyph platform="android" isMobile size={size} />;
  }
  const Icon = ROLE_PRESET_GLYPHS[preset];
  if (Icon) {
    return (
      <Icon
        size={Math.max(12, Math.round(size * DEVICE_ROLE_GLYPH_SCALE))}
        strokeWidth={DEVICE_ROLE_GLYPH_STROKE_WIDTH}
        className={className}
        aria-hidden
      />
    );
  }
  return <Monitor size={size} strokeWidth={1.8} className={className} aria-hidden />;
}

export function DeviceIcon({
  deviceId,
  platform = null,
  isMobile,
  isCloudHost,
  modelLabel,
  osVersion,
  name,
  app,
  iconOverride,
  size = 16,
  className,
}: {
  deviceId?: string | null;
  platform?: string | null;
  isMobile?: boolean;
  /** 明确已知是官方云主机时传入；缺省时自动按 isCloudDeviceId + 已缓存官方云主机列表推导。 */
  isCloudHost?: boolean;
  /** 硬件型号或 Linux 发行版信息（来自 deviceInfo.modelLabel），用于精准自动识别形态图标。 */
  modelLabel?: string | null;
  /** 系统版本文本（来自 deviceInfo.osVersion），辅助识别发行版或 WSL。 */
  osVersion?: string | null;
  /** 设备名（旧版对端未上报 modelLabel 时的轻度关键词兜底）。 */
  name?: string | null;
  /** 客户端类型（如 cindy / cindy-host），辅助区分无头主机。 */
  app?: string | null;
  /** 供图标编辑器弹窗做未保存预览；传 undefined 读取当前持久化的自定义图标。 */
  iconOverride?: DeviceCustomIcon | null;
  size?: number;
  className?: string;
}) {
  const storedIcon = useDeviceCustomIcon(iconOverride === undefined ? deviceId : null);
  const knownCloud = useIsOfficialCloudDevice(isCloudHost === undefined ? deviceId : null);
  const customIcon = iconOverride !== undefined ? iconOverride : storedIcon;
  const mobile = isMobile ?? isMobilePlatform(platform);
  const cloudHost = isCloudHost ?? knownCloud;

  if (isDeviceCustomImage(customIcon)) {
    return (
      <img
        src={customIcon}
        alt=""
        aria-hidden
        width={size}
        height={size}
        style={{ width: size, height: size }}
        className={cn('shrink-0 rounded-[25%] object-cover', className)}
      />
    );
  }
  if (isDevicePresetIcon(customIcon)) {
    return renderDevicePresetGlyph(customIcon, size, className);
  }
  const autoPreset = resolveAutoDevicePreset({
    platform,
    isMobile: mobile,
    isCloudHost: cloudHost,
    modelLabel,
    osVersion,
    name,
    app,
  });
  if (autoPreset) {
    return renderDevicePresetGlyph(autoPreset, size, className);
  }
  return <PlatformGlyph platform={platform} isMobile={mobile} size={size} />;
}
