import type { ManagedMarketItem } from "./pluginManagementTypes";

export type PluginInstallEvidence = "confirmed" | "unconfirmed" | "legacy" | "none";
export function pluginInstallEvidence(
  record: Pick<ManagedMarketItem, "installState" | "installedOperationId" | "installedOperationAttribution" | "ghostId" | "namespace"> | null | undefined,
  attempt: { operationId: string; ghostId?: string; namespace?: string | null },
): PluginInstallEvidence {
  if (!record || (record.installState !== "installed" && record.installState !== "update-available")) return "none";
  const marker = record.installedOperationAttribution;
  if (marker === undefined && record.installedOperationId === undefined) return "legacy";
  const sameInstance = attempt.ghostId === undefined
    || (record.ghostId === attempt.ghostId && (record.namespace ?? null) === (attempt.namespace ?? null));
  return marker === "self" && record.installedOperationId === attempt.operationId && sameInstance ? "confirmed" : "unconfirmed";
}
