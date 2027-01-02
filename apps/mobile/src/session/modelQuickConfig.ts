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

const CODEX_TOP_EFFORT_TIERS = new Set(["max", "ultra", "persistent"]);

export function codexEffortDescription(
  t: (key: string, options?: { defaultValue?: string }) => string,
  agentKind: string | null | undefined,
  efforts: readonly string[],
  effort: string | null | undefined,
  options?: { topTiersOnly?: boolean },
): string | null {
  if (agentKind !== "codex" || !effort) return null;
  if (!efforts.includes("ultra") && !efforts.includes("persistent")) return null;
  if (options?.topTiersOnly && !CODEX_TOP_EFFORT_TIERS.has(effort)) return null;
  const text = t(`models.options.codexEffortDescriptions.${effort}`, { defaultValue: "" });
  return text ? text : null;
}
