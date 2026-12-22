import { subtitleWithoutEffort } from "./modelQuickConfig";
import { isMobileSourceRouteProviderId } from "./sourceRouteProviders";
import type {
  UnifiedMobileGroup,
  UnifiedMobilePickerViewProps,
  UnifiedMobilePluginEngineRow,
  UnifiedMobileQuota,
} from "./UnifiedModelPickerSheet";

export interface ModelPickerGroupLayout {
  mixed: boolean;
  identity: string;
  quota?: UnifiedMobileQuota;
  summary: string;
  showRowQuota: boolean;
  detailLines: string[];
  hasDetails: boolean;
}

export function quotaDetailLines(quota: UnifiedMobileQuota | undefined): string[] {
  if (!quota?.label) return [];
  const lines = quota.label.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length > 1 ? lines.slice(1) : [];
}

export function pluginEngineRowDetails(
  row: Pick<UnifiedMobilePluginEngineRow, "subtitle" | "engineName" | "remoteDevice">,
  mixed: boolean,
): string {
  const subtitle = row.subtitle ?? "";
  const origin = mixed
    ? [row.engineName, row.remoteDevice?.name].filter((part): part is string => !!part && !subtitle.includes(part))
    : [];
  return [...origin, subtitle].filter(Boolean).join(" · ");
}

export function modelPickerGroupLayout(
  group: UnifiedMobileGroup,
  filters: UnifiedMobilePickerViewProps["filters"],
): ModelPickerGroupLayout {
  const mixed = group.key === "favorites" || group.key === "recommended";
  const identities = new Set(group.rows.map((row) => subtitleWithoutEffort(row.subtitle, row.effortLabel)));
  const shared = !mixed && identities.size === 1 ? [...identities][0]! : "";
  const identity = shared && !group.title.includes(shared) && !isMobileSourceRouteProviderId(group.key) ? shared : "";
  const quota = group.quota ?? (mixed ? undefined : filters.find((item) => item.id === group.key)?.quota);
  const rowQuotas = new Set(group.rows.map((row) => row.quotaLabel ?? ""));
  const lines = quotaDetailLines(quota);
  const detailLines = quota?.members?.length
    ? lines.filter((line) => !quota.members!.some((member) => member.label === line))
    : lines;
  return {
    mixed,
    identity,
    quota,
    summary: quota
      ? typeof quota.remaining === "number"
        ? `${quota.remaining}%`
        : (quota.summary ?? quota.label.split("\n")[0] ?? "")
      : "",
    showRowQuota: mixed || !quota || rowQuotas.size > 1,
    detailLines,
    hasDetails: !!quota && (detailLines.length > 0 || !!quota.members?.length),
  };
}
