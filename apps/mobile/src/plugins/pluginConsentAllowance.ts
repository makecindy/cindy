import { isPluginMarketSourceIdentity, samePluginMarketSourceIdentity, type ManagedMarketItem, type PluginManagementReceipt,
  type PluginMarketSourceIdentity } from "./pluginManagementTypes";

export type PluginConsentExpectation =
  | { kind: "install" | "update"; deviceId: string; pluginId: string; ghostId: string; version: string; releaseId: string;
      sourceType: ManagedMarketItem["sourceType"]; source: PluginMarketSourceIdentity | null }
  | { kind: "ui-capability"; deviceId: string; ghostId: string; version: string };

export interface DeclaredPluginConsent {
  deviceId: string;
  ghostId?: string;
  version?: string;
  kind?: "install" | "update";
  purpose?: "task-capability" | "ui-capability";
  origin?: "market" | "custom-market" | "local-file" | "forge";
  source?: PluginMarketSourceIdentity;
  sourceMalformed?: boolean;
  originSourceChanged?: boolean;
}

export type PluginConsentAllowance =
  | { allow: true; sourceSwitch: boolean }
  | { allow: false; reason: "source-unverified" | "source-changed" | "changed"; field?: keyof DeclaredPluginConsent | "sourceType" };

const ORIGIN_OF: Record<ManagedMarketItem["sourceType"], DeclaredPluginConsent["origin"]> = {
  server: "market", "git-market": "custom-market", "local-market": "custom-market",
};
const SOURCE_KIND_OF: Partial<Record<ManagedMarketItem["sourceType"], PluginMarketSourceIdentity["kind"]>> = {
  "git-market": "git", "local-market": "local",
};

export function pluginConsentAllowance(expected: PluginConsentExpectation | null, declared: DeclaredPluginConsent): PluginConsentAllowance {
  const custom = declared.origin === "custom-market";
  if (custom && (!declared.source || declared.sourceMalformed)) return { allow: false, reason: "source-unverified", field: "source" };
  if (!expected) {
    if (declared.kind === "install" && declared.origin === undefined && declared.purpose === undefined)
      return { allow: false, reason: "source-unverified", field: "origin" };
    return { allow: true, sourceSwitch: declared.originSourceChanged === true };
  }
  if (declared.deviceId !== expected.deviceId) return { allow: false, reason: "changed", field: "deviceId" };
  if (declared.ghostId !== expected.ghostId) return { allow: false, reason: "changed", field: "ghostId" };
  if (declared.version !== expected.version) return { allow: false, reason: "changed", field: "version" };
  if (expected.kind === "ui-capability") {
    return declared.purpose === "ui-capability" ? { allow: true, sourceSwitch: false } : { allow: false, reason: "changed", field: "purpose" };
  }
  if (declared.purpose === "ui-capability") return { allow: false, reason: "changed", field: "purpose" };
  const switching = declared.originSourceChanged === true;
  const kindMatches = expected.kind === "install" ? declared.kind === "install" && !switching
    : declared.kind === "update" ? !switching : declared.kind === "install" && switching;
  if (!kindMatches) return { allow: false, reason: "changed", field: "kind" };
  if (declared.origin !== ORIGIN_OF[expected.sourceType]) return { allow: false, reason: "source-changed", field: "sourceType" };
  const sourceKind = SOURCE_KIND_OF[expected.sourceType];
  if (sourceKind) {
    if (!expected.source || expected.source.kind !== sourceKind) return { allow: false, reason: "source-unverified", field: "source" };
    if (declared.source?.kind !== sourceKind) return { allow: false, reason: "source-changed", field: "sourceType" };
    if (!samePluginMarketSourceIdentity(declared.source, expected.source)) return { allow: false, reason: "source-changed", field: "source" };
  }
  return { allow: true, sourceSwitch: switching };
}

export function declaredPluginConsent(consent: NonNullable<PluginManagementReceipt["consent"]>, deviceId: string): DeclaredPluginConsent {
  return { deviceId, ghostId: consent.facts.ghostId, version: consent.facts.version, kind: consent.facts.kind,
    purpose: consent.purpose, origin: consent.origin, source: consent.originSource,
    originSourceChanged: consent.originSourceChanged === true };
}

export function declaredTaskCardConsent(input: unknown, deviceId: string): DeclaredPluginConsent {
  const raw = input && typeof input === "object" && !Array.isArray(input) ? input as Record<string, unknown> : {};
  const origin = raw.origin === "market" || raw.origin === "custom-market" || raw.origin === "local-file" || raw.origin === "forge"
    ? raw.origin : undefined;
  return { deviceId,
    ghostId: typeof raw.ghost_id === "string" ? raw.ghost_id : undefined,
    version: typeof raw.version === "string" ? raw.version : undefined,
    kind: raw.operation === "install" || raw.operation === "update" ? raw.operation : undefined,
    origin,
    ...(isPluginMarketSourceIdentity(raw.source) ? { source: raw.source } : raw.source !== undefined ? { sourceMalformed: true } : {}),
    originSourceChanged: raw.originSourceChanged === true };
}
