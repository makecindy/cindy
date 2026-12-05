/**
 * deviceIconPresets —— 自定义设备图标的取值：预设图标 ID 与上传缩略图的校验。
 * ---------------------------------------------------------------------------
 * Renderer 的图标偏好（deviceIconStore）与 main 的菜单栏设备页共用这一份口径：
 * 偏好从 Renderer 同步到 main 时按同样的规则再校验一次。
 */

export const DEVICE_PRESET_ICON_IDS = [
  'cindy',
  'macbook',
  'mac-studio',
  'mac-mini',
  'imac',
  'mac-pro',
  'laptop',
  'desktop',
  'pc-case',
  'mini-pc',
  'server',
  'nas',
  'cloud',
  'handheld',
  'smartphone',
  'tablet',
  'terminal',
  'apple',
  'windows',
  'linux',
  'android',
  'ubuntu',
  'debian',
  'arch',
  'fedora',
  'nixos',
  'alpine',
  'raspberry-pi',
  'docker',
  'home',
  'building',
  'briefcase',
  'globe',
  'sparkles',
  'rocket',
  'wrench',
  'shield',
  'bot',
  'gamepad',
] as const;

export type DevicePresetIcon = (typeof DEVICE_PRESET_ICON_IDS)[number];
export type DeviceCustomImage = `data:image/png;base64,${string}`;
export type DeviceCustomIcon = DevicePresetIcon | DeviceCustomImage;

const PRESET_SET: ReadonlySet<string> = new Set(DEVICE_PRESET_ICON_IDS);

export function isDevicePresetIcon(value: unknown): value is DevicePresetIcon {
  return typeof value === 'string' && PRESET_SET.has(value);
}

/** 每个账号最多保留多少台设备的自定义图标。 */
export const DEVICE_CUSTOM_ICON_MAX_DEVICES = 200;

/** 上传图片的最大长度：48×48 PNG 的 data URL。 */
export const DEVICE_CUSTOM_IMAGE_MAX_LENGTH = 16_384;

/** 仅接受由前端 canvas 规整过的 48×48 PNG 缩略图（与 ProviderAppearanceDialog 同口径）。 */
export function isDeviceCustomImage(value: unknown): value is DeviceCustomImage {
  return (
    typeof value === 'string' &&
    value.length <= DEVICE_CUSTOM_IMAGE_MAX_LENGTH &&
    (value.length - 22) % 4 === 0 &&
    /^data:image\/png;base64,iVBORw0KGgoAAAANSUhEUgAAADAAAAAw[A-Za-z0-9+/]+={0,2}$/.test(value)
  );
}

export function isValidDeviceCustomIcon(value: unknown): value is DeviceCustomIcon {
  return isDevicePresetIcon(value) || isDeviceCustomImage(value);
}
