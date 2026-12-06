import type { MobileModelConfiguration } from "./unifiedMobileModels";

/** 行尾强度按钮里的速度档，与模型配置里的 `fast` 互转(标准 = false，快速 = true，超快 = "ultrafast")。 */
export type QuickSpeed = "standard" | "fast" | "ultrafast";

export function quickSpeedOf(fast: MobileModelConfiguration["fast"]): QuickSpeed {
  return fast === "ultrafast" ? "ultrafast" : fast ? "fast" : "standard";
}

export function quickSpeedFast(speed: QuickSpeed): MobileModelConfiguration["fast"] {
  return speed === "ultrafast" ? "ultrafast" : speed === "fast";
}

/**
 * 行尾的强度按钮已经写着档位时，这一行的说明不再重复它(「2 个账号 · 中」→「2 个账号」；只有档位的说明整行不要)。
 * `effortLabel` 为空或说明里没有它时原样返回。
 */
export function subtitleWithoutEffort(subtitle: string, effortLabel: string): string {
  if (!effortLabel) return subtitle;
  if (subtitle === effortLabel) return "";
  const suffix = ` · ${effortLabel}`;
  return subtitle.endsWith(suffix) ? subtitle.slice(0, -suffix.length) : subtitle;
}
