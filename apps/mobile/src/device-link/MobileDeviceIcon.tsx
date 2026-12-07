/**
 * MobileDeviceIcon —— 移动端统一设备图标组件（对齐桌面 DeviceIcon）。
 * ---------------------------------------------------------------------------
 * 优先级：
 *   1. 用户本地自定义图标（48×48 PNG 图片，或 39 套精选预设图标）；
 *   2. 官方云主机（isCloudHost 或 isCloudDeviceId）→ Cindy 标志；
 *   3. 自动识别硬件形态与 Linux 发行版（Mac Studio / MacBook / Mac mini / iMac /
 *      Mac Pro / 迷你主机 / 掌机 / NAS / 树莓派 / Docker / Ubuntu / Arch 等）；
 *   4. 回退 OS 平台标志（Apple / Windows / Tux / Android / Monitor）。
 */

import type { ComponentType } from 'react';
import { Image, View } from 'react-native';
import Svg, { G, Path } from 'react-native-svg';
import {
  Bot,
  Briefcase,
  Building2,
  Cloud,
  Cpu,
  Gamepad2,
  Globe,
  Home,
  Laptop,
  Monitor,
  Rocket,
  Server,
  Shield,
  Smartphone,
  Sparkles,
  Tablet,
  Terminal,
  Wrench,
  type LucideIcon,
} from 'lucide-react-native';
import {
  CINDY_MARK_EARRING_COLOR,
  CINDY_MARK_EARRING_PATH,
  CINDY_MARK_PATH,
  CINDY_MARK_TRANSFORM,
} from '@cindy/model-providers/branding';
import {
  DEVICE_HARDWARE_GLYPHS,
  isDeviceCustomImage,
  isDeviceHardwareGlyphId,
  isDevicePresetIcon,
  resolveAutoDevicePreset,
  type DeviceCustomIcon,
  type DeviceHardwareGlyphDef,
  type DeviceHardwareGlyphId,
  type DevicePresetIcon,
} from '@cindy/maker-shared/device-icons';
import { isMobilePlatform } from '@cindy/maker-shared/device-list';
import { iconSize, iconStroke } from '@/theme/tokens';
import {
  getMobileDeviceCustomIcon,
  getMobileDeviceIconMetadata,
  isOfficialCloudDevice,
  useMobileDeviceCustomIcon,
  useMobileDeviceIconMetadata,
} from './mobileDeviceIconStore';

const APPLE_MARK =
  'M28.2226562,20.3846154 C29.0546875,20.3846154 30.0976562,19.8048315 30.71875,19.0317864 C31.28125,18.3312142 31.6914062,17.352829 31.6914062,16.3744437 C31.6914062,16.2415766 31.6796875,16.1087095 31.65625,16 C30.7304687,16.0362365 29.6171875,16.640178 28.9492187,17.4494596 C28.421875,18.06548 27.9414062,19.0317864 27.9414062,20.0222505 C27.9414062,20.1671964 27.9648438,20.3121424 27.9765625,20.3604577 C28.0351562,20.3725366 28.1289062,20.3846154 28.2226562,20.3846154 Z M25.2929688,35 C26.4296875,35 26.9335938,34.214876 28.3515625,34.214876 C29.7929688,34.214876 30.109375,34.9758423 31.375,34.9758423 C32.6171875,34.9758423 33.4492188,33.792117 34.234375,32.6325493 C35.1132812,31.3038779 35.4765625,29.9993643 35.5,29.9389701 C35.4179688,29.9148125 33.0390625,28.9122695 33.0390625,26.0979021 C33.0390625,23.6579784 34.9140625,22.5588048 35.0195312,22.474253 C33.7773438,20.6382708 31.890625,20.5899555 31.375,20.5899555 C29.9804688,20.5899555 28.84375,21.4596313 28.1289062,21.4596313 C27.3554688,21.4596313 26.3359375,20.6382708 25.1289062,20.6382708 C22.8320312,20.6382708 20.5,22.5950413 20.5,26.2911634 C20.5,28.5861411 21.3671875,31.013986 22.4335938,32.5842339 C23.3476562,33.9129053 24.1445312,35 25.2929688,35 Z';

const LINUX_MARK =
  'M12.504 0c-.155 0-.315.008-.48.021-4.226.333-3.105 4.807-3.17 6.298-.076 1.092-.3 1.953-1.05 3.02-.885 1.051-2.127 2.75-2.716 4.521-.278.832-.41 1.684-.287 2.489a.424.424 0 00-.11.135c-.26.268-.45.6-.663.839-.199.199-.485.267-.797.4-.313.136-.658.269-.864.68-.09.189-.136.394-.132.602 0 .199.027.4.055.536.058.399.116.728.04.97-.249.68-.28 1.145-.106 1.484.174.334.535.47.94.601.81.2 1.91.135 2.774.6.926.466 1.866.67 2.616.47.526-.116.97-.464 1.208-.946.587-.003 1.23-.269 2.26-.334.699-.058 1.574.267 2.577.2.025.134.063.198.114.333l.003.003c.391.778 1.113 1.132 1.884 1.071.771-.06 1.592-.536 2.257-1.306.631-.765 1.683-1.084 2.378-1.503.348-.199.629-.469.649-.853.023-.4-.2-.811-.714-1.376v-.097l-.003-.003c-.17-.2-.25-.535-.338-.926-.085-.401-.182-.786-.492-1.046h-.003c-.059-.054-.123-.067-.188-.135a.357.357 0 00-.19-.064c.431-1.278.264-2.55-.173-3.694-.533-1.41-1.465-2.638-2.175-3.483-.796-1.005-1.576-1.957-1.56-3.368.026-2.152.236-6.133-3.544-6.139zm.529 3.405h.013c.213 0 .396.062.584.198.19.135.33.332.438.533.105.259.158.459.166.724 0-.02.006-.04.006-.06v.105a.086.086 0 01-.004-.021l-.004-.024a1.807 1.807 0 01-.15.706.953.953 0 01-.213.335.71.71 0 00-.088-.042c-.104-.045-.198-.064-.284-.133a1.312 1.312 0 00-.22-.066c.05-.06.146-.133.183-.198.053-.128.082-.264.088-.402v-.02a1.21 1.21 0 00-.061-.4c-.045-.134-.101-.2-.183-.333-.084-.066-.167-.132-.267-.132h-.016c-.093 0-.176.03-.262.132a.8.8 0 00-.205.334 1.18 1.18 0 00-.09.4v.019c.002.089.008.179.02.267-.193-.067-.438-.135-.607-.202a1.635 1.635 0 01-.018-.2v-.02a1.772 1.772 0 01.15-.768c.082-.22.232-.406.43-.533a.985.985 0 01.594-.2zm-2.962.059h.036c.142 0 .27.048.399.135.146.129.264.288.344.465.09.199.14.4.153.667v.004c.007.134.006.2-.002.266v.08c-.03.007-.056.018-.083.024-.152.055-.274.135-.393.2.012-.09.013-.18.003-.267v-.015c-.012-.133-.04-.2-.082-.333a.613.613 0 00-.166-.267.248.248 0 00-.183-.064h-.021c-.071.006-.13.04-.186.132a.552.552 0 00-.12.27.944.944 0 00-.023.33v.015c.012.135.037.2.08.334.046.134.098.2.166.268.01.009.02.018.034.024-.07.057-.117.07-.176.136a.304.304 0 01-.131.068 2.62 2.62 0 01-.275-.402 1.772 1.772 0 01-.155-.667 1.759 1.759 0 01.08-.668 1.43 1.43 0 01.283-.535c.128-.133.26-.2.418-.2zm1.37 1.706c.332 0 .733.065 1.216.399.293.2.523.269 1.052.468h.003c.255.136.405.266.478.399v-.131a.571.571 0 01.016.47c-.123.31-.516.643-1.063.842v.002c-.268.135-.501.333-.775.465-.276.135-.588.292-1.012.267a1.139 1.139 0 01-.448-.067 3.566 3.566 0 01-.322-.198c-.195-.135-.363-.332-.612-.465v-.005h-.005c-.4-.246-.616-.512-.686-.71-.07-.268-.005-.47.193-.6.224-.135.38-.271.483-.336.104-.074.143-.102.176-.131h.002v-.003c.169-.202.436-.47.839-.601.139-.036.294-.065.466-.065zm2.8 2.142c.358 1.417 1.196 3.475 1.735 4.473.286.534.855 1.659 1.102 3.024.156-.005.33.018.513.064.646-1.671-.546-3.467-1.089-3.966-.22-.2-.232-.335-.123-.335.59.534 1.365 1.572 1.646 2.757.13.535.16 1.104.021 1.67.067.028.135.06.205.067 1.032.534 1.413.938 1.23 1.537v-.043c-.06-.003-.12 0-.18 0h-.016c.151-.467-.182-.825-1.065-1.224-.915-.4-1.646-.336-1.77.465-.008.043-.013.066-.018.135-.068.023-.139.053-.209.064-.43.268-.662.669-.793 1.187-.13.533-.17 1.156-.205 1.869v.003c-.02.334-.17.838-.319 1.35-1.5 1.072-3.58 1.538-5.348.334a2.645 2.645 0 00-.402-.533 1.45 1.45 0 00-.275-.333c.182 0 .338-.03.465-.067a.615.615 0 00.314-.334c.108-.267 0-.697-.345-1.163-.345-.467-.931-.995-1.788-1.521-.63-.4-.986-.87-1.15-1.396-.165-.534-.143-1.085-.015-1.645.245-1.07.873-2.11 1.274-2.763.107-.065.037.135-.408.974-.396.751-1.14 2.497-.122 3.854a8.123 8.123 0 01.647-2.876c.564-1.278 1.743-3.504 1.836-5.268.048.036.217.135.289.202.218.133.38.333.59.465.21.201.477.335.876.335.039.003.075.006.11.006.412 0 .73-.134.997-.268.29-.134.52-.334.74-.4h.005c.467-.135.835-.402 1.044-.7zm2.185 8.958c.037.6.343 1.245.882 1.377.588.134 1.434-.333 1.791-.765l.211-.01c.315-.007.577.01.847.268l.003.003c.208.199.305.53.391.876.085.4.154.78.409 1.066.486.527.645.906.636 1.14l.003-.007v.018l-.003-.012c-.015.262-.185.396-.498.595-.63.401-1.746.712-2.457 1.57-.618.737-1.37 1.14-2.036 1.191-.664.053-1.237-.2-1.574-.898l-.005-.003c-.21-.4-.12-1.025.056-1.69.176-.668.428-1.344.463-1.897.037-.714.076-1.335.195-1.814.12-.465.308-.797.641-.984l.045-.022zm-10.814.049h.01c.053 0 .105.005.157.014.376.055.706.333 1.023.752l.91 1.664.003.003c.243.533.754 1.064 1.189 1.637.434.598.77 1.131.729 1.57v.006c-.057.744-.48 1.148-1.125 1.294-.645.135-1.52.002-2.395-.464-.968-.536-2.118-.469-2.857-.602-.369-.066-.61-.2-.723-.4-.11-.2-.113-.602.123-1.23v-.004l.002-.003c.117-.334.03-.752-.027-1.118-.055-.401-.083-.71.043-.94.16-.334.396-.4.69-.533.294-.135.64-.202.915-.47h.002v-.002c.256-.268.445-.601.668-.838.19-.201.38-.336.663-.336zm7.159-9.074c-.435.201-.945.535-1.488.535-.542 0-.97-.267-1.28-.466-.154-.134-.28-.268-.373-.335-.164-.134-.144-.333-.074-.333.109.016.129.134.199.2.096.066.215.2.36.333.292.2.68.467 1.167.467.485 0 1.053-.267 1.398-.466.195-.135.445-.334.648-.467.156-.136.149-.267.279-.267.128.016.034.134-.147.332a8.097 8.097 0 01-.69.468zm-1.082-1.583V5.64c-.006-.02.013-.042.029-.05.074-.043.18-.027.26.004.063 0 .16.067.15.135-.006.049-.085.066-.135.066-.055 0-.092-.043-.141-.068-.052-.018-.146-.008-.163-.065zm-.551 0c-.02.058-.113.049-.166.066-.047.025-.086.068-.14.068-.05 0-.13-.02-.136-.068-.01-.066.088-.133.15-.133.08-.031.184-.047.259-.005.019.009.036.03.03.05v.02h.003z';

const ANDROID_MARK =
  'M18.4395 5.5586c-.675 1.1664-1.352 2.3318-2.0274 3.498-.0366-.0155-.0742-.0286-.1113-.043-1.8249-.6957-3.484-.8-4.42-.787-1.8551.0185-3.3544.4643-4.2597.8203-.084-.1494-1.7526-3.021-2.0215-3.4864a1.1451 1.1451 0 0 0-.1406-.1914c-.3312-.364-.9054-.4859-1.379-.203-.475.282-.7136.9361-.3886 1.5019 1.9466 3.3696-.0966-.2158 1.9473 3.3593.0172.031-.4946.2642-1.3926 1.0177C2.8987 12.176.452 14.772 0 18.9902h24c-.119-1.1108-.3686-2.099-.7461-3.0683-.7438-1.9118-1.8435-3.2928-2.7402-4.1836a12.1048 12.1048 0 0 0-2.1309-1.6875c.6594-1.122 1.312-2.2559 1.9649-3.3848.2077-.3615.1886-.7956-.0079-1.1191a1.1001 1.1001 0 0 0-.8515-.5332c-.5225-.0536-.9392.3128-1.0488.5449zm-.0391 8.461c.3944.5926.324 1.3306-.1563 1.6503-.4799.3197-1.188.0985-1.582-.4941-.3944-.5927-.324-1.3307.1563-1.6504.4727-.315 1.1812-.1086 1.582.4941zM7.207 13.5273c.4803.3197.5506 1.0577.1563 1.6504-.394.5926-1.1038.8138-1.584.4941-.48-.3197-.5503-1.0577-.1563-1.6504.4008-.6021 1.1087-.8106 1.584-.4941z';

const WINDOWS_MARK =
  'M3 3h8.25v8.25H3z M12.75 3H21v8.25h-8.25z M3 12.75h8.25V21H3z M12.75 12.75H21V21h-8.25z';

type LucideGlyph = ComponentType<{
  size?: number;
  strokeWidth?: number;
  color?: string;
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

function renderPlatformFallback(
  platform: string | null | undefined,
  isMobile: boolean,
  size: number,
  color: string,
) {
  const normalized = platform?.toLowerCase() ?? '';
  if (normalized === 'darwin' || normalized === 'ios') {
    return (
      <Svg width={size} height={size} viewBox="16.4 13.9 23.2 23.2">
        <Path d={APPLE_MARK} fill={color} />
      </Svg>
    );
  }
  if (normalized === 'win32') {
    return (
      <Svg width={size} height={size} viewBox="0 0 24 24">
        <Path d={WINDOWS_MARK} fill={color} />
      </Svg>
    );
  }
  if (normalized === 'linux') {
    return (
      <Svg width={size} height={size} viewBox="-2.6 -2.6 29.2 29.2">
        <Path d={LINUX_MARK} fill={color} />
      </Svg>
    );
  }
  if (normalized === 'android') {
    return (
      <Svg width={size} height={size} viewBox="-2 -2 28 28">
        <Path d={ANDROID_MARK} fill={color} />
      </Svg>
    );
  }
  const Fallback = isMobile ? Smartphone : Monitor;
  return <Fallback size={size} strokeWidth={iconStroke.thin} color={color} />;
}

function renderHardwareGlyph(
  id: DeviceHardwareGlyphId,
  size: number,
  color: string,
) {
  const glyph: DeviceHardwareGlyphDef = DEVICE_HARDWARE_GLYPHS[id];
  return (
    <Svg width={size} height={size} viewBox={glyph.viewBox ?? '0 0 24 24'}>
      {glyph.line ? (
        <Path
          d={glyph.line}
          fill="none"
          stroke={color}
          strokeWidth={iconStroke.thin}
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      ) : null}
      {glyph.solid ? <Path d={glyph.solid} fill={color} fillRule="evenodd" /> : null}
      {glyph.mark ? (
        <Path
          d={glyph.mark}
          fill={color}
          stroke={glyph.embolden ? color : undefined}
          strokeWidth={glyph.embolden}
          strokeLinejoin="round"
        />
      ) : null}
    </Svg>
  );
}

export function renderMobileDevicePresetGlyph(
  preset: DevicePresetIcon,
  size: number,
  color: string,
) {
  if (preset === 'cindy') {
    const markSize = Math.max(iconSize.xs, Math.round(size * 0.88));
    return (
      <Svg width={markSize} height={markSize} viewBox="0 0 24 24">
        <G transform={CINDY_MARK_TRANSFORM}>
          <Path d={CINDY_MARK_PATH} fill={color} />
          <Path d={CINDY_MARK_EARRING_PATH} fill={CINDY_MARK_EARRING_COLOR} />
        </G>
      </Svg>
    );
  }
  if (isDeviceHardwareGlyphId(preset)) {
    return renderHardwareGlyph(preset, size, color);
  }
  if (preset === 'apple') return renderPlatformFallback('darwin', false, size, color);
  if (preset === 'windows') return renderPlatformFallback('win32', false, size, color);
  if (preset === 'linux') return renderPlatformFallback('linux', false, size, color);
  if (preset === 'android') return renderPlatformFallback('android', true, size, color);

  const RoleIcon = ROLE_PRESET_GLYPHS[preset];
  if (RoleIcon) {
    const roleSize = Math.max(iconSize.xs, Math.round(size * 0.92));
    return <RoleIcon size={roleSize} strokeWidth={iconStroke.thin} color={color} />;
  }
  return <Monitor size={size} strokeWidth={iconStroke.thin} color={color} />;
}

/** 供 Android 下拉菜单使用的 LucideIcon 映射。 */
export function resolveMobileDeviceLucideIcon(input: {
  deviceId?: string | null;
  platform?: string | null;
  modelLabel?: string | null;
  osVersion?: string | null;
  name?: string | null;
  app?: string | null;
  isCloudHost?: boolean;
}): LucideIcon {
  const custom = getMobileDeviceCustomIcon(input.deviceId);
  const meta = getMobileDeviceIconMetadata(input.deviceId);
  const platform = input.platform ?? meta?.platform ?? null;
  const isCloudHost = input.isCloudHost ?? isOfficialCloudDevice(input.deviceId);
  const preset: DevicePresetIcon | null =
    custom && !custom.startsWith('data:')
      ? (custom as DevicePresetIcon)
      : resolveAutoDevicePreset({
          platform,
          isCloudHost,
          modelLabel: input.modelLabel ?? meta?.modelLabel,
          osVersion: input.osVersion ?? meta?.osVersion,
          name: input.name ?? meta?.name,
          app: input.app ?? meta?.app,
        });

  switch (preset) {
    case 'cindy':
    case 'cloud':
      return Cloud;
    case 'macbook':
    case 'laptop':
      return Laptop;
    case 'server':
    case 'nas':
    case 'mac-pro':
    case 'pc-case':
      return Server;
    case 'handheld':
    case 'gamepad':
      return Gamepad2;
    case 'smartphone':
    case 'android':
      return Smartphone;
    case 'tablet':
      return Tablet;
    case 'terminal':
    case 'ubuntu':
    case 'debian':
    case 'arch':
    case 'fedora':
    case 'nixos':
    case 'alpine':
    case 'linux':
      return Terminal;
    case 'raspberry-pi':
    case 'docker':
      return Cpu;
    case 'home':
      return Home;
    case 'building':
      return Building2;
    case 'briefcase':
      return Briefcase;
    case 'globe':
      return Globe;
    case 'sparkles':
      return Sparkles;
    case 'rocket':
      return Rocket;
    case 'wrench':
      return Wrench;
    case 'shield':
      return Shield;
    case 'bot':
      return Bot;
    default:
      break;
  }

  const normalized = platform?.toLowerCase() ?? '';
  if (normalized === 'linux') return Server;
  if (normalized === 'ios' || normalized === 'android') return Smartphone;
  return Monitor;
}

export function MobileDeviceIcon({
  deviceId,
  platform = null,
  isMobile,
  isCloudHost,
  modelLabel,
  osVersion,
  name,
  app,
  iconOverride,
  size = iconSize.md,
  color,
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
  color: string;
}) {
  const storedIcon = useMobileDeviceCustomIcon(iconOverride === undefined ? deviceId : null);
  const customIcon = iconOverride !== undefined ? iconOverride : storedIcon;
  const mobile = isMobile ?? isMobilePlatform(platform);
  const cloudHost = isCloudHost ?? isOfficialCloudDevice(deviceId);

  if (isDeviceCustomImage(customIcon)) {
    const cornerRadius = Math.round(size * 0.25);
    return (
      <Image
        source={{ uri: customIcon }}
        style={{ width: size, height: size, borderRadius: cornerRadius }}
        resizeMode="cover"
      />
    );
  }
  if (isDevicePresetIcon(customIcon)) {
    return renderMobileDevicePresetGlyph(customIcon, size, color);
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
    return renderMobileDevicePresetGlyph(autoPreset, size, color);
  }
  return renderPlatformFallback(platform, mobile, size, color);
}

/** 按 deviceId 从实时设备元数据缓存读取图标参数并渲染，确保同一台电脑在全 App 处处同款图标。 */
export function LinkedMobileDeviceIcon({
  deviceId,
  platform,
  modelLabel,
  osVersion,
  name,
  app,
  size = iconSize.md,
  color,
}: {
  deviceId?: string | null;
  platform?: string | null;
  modelLabel?: string | null;
  osVersion?: string | null;
  name?: string | null;
  app?: string | null;
  size?: number;
  color: string;
}) {
  const meta = useMobileDeviceIconMetadata(deviceId);
  return (
    <View style={{ width: size, height: size, alignItems: 'center', justifyContent: 'center', flexShrink: 0 }}>
      <MobileDeviceIcon
        deviceId={deviceId}
        platform={platform ?? meta?.platform ?? null}
        modelLabel={modelLabel ?? meta?.modelLabel ?? null}
        osVersion={osVersion ?? meta?.osVersion ?? null}
        name={name ?? meta?.name ?? null}
        app={app ?? meta?.app ?? null}
        size={size}
        color={color}
      />
    </View>
  );
}
