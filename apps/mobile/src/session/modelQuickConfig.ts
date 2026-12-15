import type { MobileModelConfiguration } from "./unifiedMobileModels";

export type QuickSpeed = "standard" | "fast" | "ultrafast";

export function quickSpeedOf(fast: MobileModelConfiguration["fast"]): QuickSpeed {
  return fast === "ultrafast" ? "ultrafast" : fast ? "fast" : "standard";
}

export function quickSpeedFast(speed: QuickSpeed): MobileModelConfiguration["fast"] {
  return speed === "ultrafast" ? "ultrafast" : speed === "fast";
}

export function subtitleWithoutEffort(subtitle: string, effortLabel: string): string {
  if (!effortLabel) return subtitle;
  if (subtitle === effortLabel) return "";
  const suffix = ` · ${effortLabel}`;
  return subtitle.endsWith(suffix) ? subtitle.slice(0, -suffix.length) : subtitle;
}
