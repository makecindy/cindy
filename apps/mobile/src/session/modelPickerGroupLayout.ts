import { subtitleWithoutEffort } from "./modelQuickConfig";
import { isMobileSourceRouteProviderId } from "./sourceRouteProviders";
import type {
  UnifiedMobileGroup,
  UnifiedMobilePickerViewProps,
  UnifiedMobilePluginEngineRow,
  UnifiedMobileQuota,
} from "./UnifiedModelPickerSheet";

/**
 * 模型选择器里一个分组怎么摆：哪些话提到分组标题上写一次，哪些话留在每一行里。
 * 纯函数，iOS 与 Android 两套视图共用，保证两边同一组数据摆出来是同一个样子。
 */
export interface ModelPickerGroupLayout {
  /** 收藏、推荐这类混着几个来源的分组：每一行的说明里写它来自哪个来源。 */
  mixed: boolean;
  /** 这一组各行都一样的账号身份，提到标题上写一次；标题里已经有、或没有共同身份时为空。 */
  identity: string;
  /** 标题右边画的额度：分组自己的账号池总览，没有时用来源格上的那一份。 */
  quota?: UnifiedMobileQuota;
  /** 标题右边写的那几个字(「62%」或一句总览)。 */
  summary: string;
  /** 各行的额度不一样(各算各的桶)或标题上没有额度时，才逐行写额度。 */
  showRowQuota: boolean;
  /** 点开标题上的额度后逐行列出的明细(不含已经画成进度条的成员)。 */
  detailLines: string[];
  /** 标题上的额度点得开。 */
  hasDetails: boolean;
}

/** 额度明细里的一行行字：第一行是总览(标题上已经写了)，其余逐行列出。 */
export function quotaDetailLines(quota: UnifiedMobileQuota | undefined): string[] {
  if (!quota?.label) return [];
  const lines = quota.label.split("\n").map((line) => line.trim()).filter(Boolean);
  return lines.length > 1 ? lines.slice(1) : [];
}

/**
 * 插件引擎模型行的说明。引擎自己的分组里只写模型的说明；收藏这类混着几个来源的分组(`mixed`)里要写清它是哪个引擎、
 * 在哪台电脑上——说明里已经写着的不重复。
 */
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
  // 标题里已经写着的(「Anthropic · 2 个账号」)、合并后的条目(标题写着几个来源)不再跟一遍。
  const identity = shared && !group.title.includes(shared) && !isMobileSourceRouteProviderId(group.key) ? shared : "";
  // 没有账号池总览的来源(只有一个账号)：标题上用来源格自己的那份额度。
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
