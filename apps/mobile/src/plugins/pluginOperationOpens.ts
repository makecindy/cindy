import { marketItemMatchesPlugin, pluginApprovalToken, type ManagedMarketItem, type ManagedPlugin } from "./pluginManagementTypes";
import { pluginInstallEvidence } from "./pluginInstallEvidence";
import type { PluginSlotEntry, PluginSlotHolder } from "./pluginManagementSlot";

export interface FinishedPluginOperation {
  operationId: string;
  entry: PluginSlotEntry;
  who: Pick<PluginSlotHolder, "instanceKey">;
  detail?: Pick<ManagedMarketItem, "pluginId" | "ghostId" | "namespace" | "releaseId" | "version">;
  target?: string;
}

export type PluginOperationNotOpened = "gone" | "unconfirmed" | "legacy" | "unread";
export type PluginOperationOpens = { open: true; instanceKey: string } | { open: false; reason: PluginOperationNotOpened };
export const PLUGIN_NOT_OPENED_TEXT: Record<PluginOperationNotOpened, string> = {
  gone: "plugins.checks.result.goneSince",
  unconfirmed: "plugins.checks.result.unconfirmed",
  legacy: "plugins.checks.result.legacyHost",
  unread: "plugins.checks.result.succeededUnread",
};
type MarketRecord = Pick<ManagedMarketItem, "pluginId" | "ghostId" | "namespace" | "installState" | "installedOperationId" | "installedOperationAttribution">;

export function pluginOperationOpens(operation: FinishedPluginOperation, facts: {
  ghosts: readonly ManagedPlugin[];
  market?: readonly MarketRecord[] | MarketRecord | null;
  incomplete?: boolean;
}): PluginOperationOpens {
  if (operation.entry === "page-approval") {
    const instance = facts.ghosts.find((ghost) => ghost.instanceKey === operation.who.instanceKey);
    if (!instance) return { open: false, reason: "gone" };
    if (operation.target !== undefined && pluginApprovalToken(instance) !== operation.target) return { open: false, reason: "unconfirmed" };
    return instance.uiCapabilityApproved === true ? { open: true, instanceKey: instance.instanceKey } : { open: false, reason: "unconfirmed" };
  }
  const item = operation.detail;
  if ((operation.entry !== "market-install" && operation.entry !== "update") || !item) return { open: false, reason: "gone" };
  const records: readonly MarketRecord[] = !facts.market ? [] : Array.isArray(facts.market) ? facts.market : [facts.market as MarketRecord];
  const same = records.filter((entry) => entry.pluginId === item.pluginId);
  const record = same.find((entry) => (entry.namespace ?? null) === (item.namespace ?? null)) ?? same[0];
  const evidence = pluginInstallEvidence(record, { operationId: operation.operationId, ghostId: item.ghostId, namespace: item.namespace });
  const started = (ghost: ManagedPlugin) => operation.entry !== "update" || ghost.instanceKey === operation.who.instanceKey;
  if (evidence === "none") {
    if (record?.installState === "conflict") return { open: false, reason: "unconfirmed" };
    const there = (ghost: ManagedPlugin) => ghost.manifest.id === item.ghostId
      && (ghost.namespace === undefined || ghost.namespace === (item.namespace ?? null));
    if (!facts.ghosts.some((ghost) => there(ghost) && started(ghost))) return { open: false, reason: "gone" };
    return { open: false, reason: record || facts.incomplete === false ? "unconfirmed" : "unread" };
  }
  if (evidence !== "confirmed") return { open: false, reason: evidence };
  const identity = record && record.namespace !== undefined ? record : item;
  const instance = facts.ghosts.find((ghost) => ghost.manifest.id === identity.ghostId
      && ghost.namespace !== undefined && ghost.namespace === (identity.namespace ?? null) && started(ghost))
    ?? facts.ghosts.find((ghost) => marketItemMatchesPlugin(identity, ghost) && started(ghost));
  return instance ? { open: true, instanceKey: instance.instanceKey } : { open: false, reason: "gone" };
}

export function pluginMarketIncomplete(
  market: { unavailableReason: string | null; unavailableCustomSourceNames: readonly string[]; organizationAccessError?: string | null },
  item?: { sourceType?: string; sourceMarketName?: string | null },
): boolean {
  if (market.unavailableReason === "session-switching") return true;
  const server = market.unavailableReason !== null || !!market.organizationAccessError;
  if (item?.sourceType === "server") return server;
  if ((item?.sourceType === "git-market" || item?.sourceType === "local-market") && item.sourceMarketName)
    return market.unavailableCustomSourceNames.includes(item.sourceMarketName);
  return server || market.unavailableCustomSourceNames.length > 0;
}
