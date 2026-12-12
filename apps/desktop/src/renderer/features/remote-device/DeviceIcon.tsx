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
  isCloudHost?: boolean;
  modelLabel?: string | null;
  osVersion?: string | null;
  name?: string | null;
  app?: string | null;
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
