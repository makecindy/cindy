import { APP_ICONS, APP_ICON_ARTWORK } from "./appIcons.generated.js";

export { APP_ICONS };
export type AppIcon = (typeof APP_ICONS)[number];

export function isAppIcon(value: unknown): value is AppIcon {
  return APP_ICONS.includes(value as AppIcon);
}

export function appIconArtwork(icon: AppIcon, dark: boolean): string | null {
  const artwork = APP_ICON_ARTWORK[icon];
  return artwork ? (dark ? artwork.dark : artwork.light) : null;
}

const IOS_ICON_PREFIX = "AppIcon-";

export function appIconAlternateName(icon: AppIcon): string | null {
  return APP_ICON_ARTWORK[icon] ? `${IOS_ICON_PREFIX}${icon}` : null;
}

export function appIconFromAlternateName(name: string | null | undefined): AppIcon {
  const icon = name?.startsWith(IOS_ICON_PREFIX) ? name.slice(IOS_ICON_PREFIX.length) : null;
  return isAppIcon(icon) && APP_ICON_ARTWORK[icon] ? icon : APP_ICONS[0];
}
