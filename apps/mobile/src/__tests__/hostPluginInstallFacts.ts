import type { ManagedMarketItem, ManagedPlugin } from "@/plugins/pluginManagementTypes";

export const CONTRACT_SAMPLES = {
  own: JSON.parse("{\"pluginId\":\"custom:Acme%20Team%20Plugins/weather-chip\",\"ghostId\":\"weather-chip\",\"namespace\":null,\"releaseId\":\"custom:Acme%20Team%20Plugins:weather-chip:2.1.0\",\"version\":\"2.1.0\",\"installState\":\"update-available\",\"sourceType\":\"local-market\",\"installedOperationId\":\"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58\",\"installedOperationAttribution\":\"self\"}"),
  unattributed: JSON.parse("{\"pluginId\":\"custom:Acme%20Team%20Plugins/weather-chip\",\"ghostId\":\"weather-chip\",\"namespace\":null,\"releaseId\":\"custom:Acme%20Team%20Plugins:weather-chip:2.1.0\",\"version\":\"2.1.0\",\"installState\":\"update-available\",\"sourceType\":\"local-market\",\"installedOperationAttribution\":\"unattributed\"}"),
  olderHost: JSON.parse("{\"pluginId\":\"custom:Acme%20Team%20Plugins/weather-chip\",\"ghostId\":\"weather-chip\",\"namespace\":null,\"releaseId\":\"custom:Acme%20Team%20Plugins:weather-chip:2.1.0\",\"version\":\"2.1.0\",\"installState\":\"update-available\",\"sourceType\":\"local-market\"}"),
} as const;
export const CONTRACT_OFFICIAL_SAMPLES = {
  before: JSON.parse("{\"pluginId\":\"caaaaaaaaaaaaaaaaaaaaaaaa\",\"ghostId\":\"server-plugin\",\"releaseId\":\"release-1\",\"version\":\"1.0.0\",\"installState\":\"not-installed\",\"sourceType\":\"server\"}"),
  own: JSON.parse("{\"pluginId\":\"caaaaaaaaaaaaaaaaaaaaaaaa\",\"ghostId\":\"server-plugin\",\"namespace\":null,\"releaseId\":\"release-1\",\"version\":\"1.0.0\",\"installState\":\"installed\",\"sourceType\":\"server\",\"installedOperationId\":\"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58\",\"installedOperationAttribution\":\"self\"}"),
  other: JSON.parse("{\"pluginId\":\"caaaaaaaaaaaaaaaaaaaaaaaa\",\"ghostId\":\"server-plugin\",\"namespace\":null,\"releaseId\":\"release-1\",\"version\":\"1.0.0\",\"installState\":\"installed\",\"sourceType\":\"server\",\"installedOperationAttribution\":\"unattributed\"}"),
} as const;
export const CONTRACT_OFFICIAL_SAMPLE_TEXT = { before: "{\"pluginId\":\"caaaaaaaaaaaaaaaaaaaaaaaa\",\"ghostId\":\"server-plugin\",\"releaseId\":\"release-1\",\"version\":\"1.0.0\",\"installState\":\"not-installed\",\"sourceType\":\"server\"}", own: "{\"pluginId\":\"caaaaaaaaaaaaaaaaaaaaaaaa\",\"ghostId\":\"server-plugin\",\"namespace\":null,\"releaseId\":\"release-1\",\"version\":\"1.0.0\",\"installState\":\"installed\",\"sourceType\":\"server\",\"installedOperationId\":\"3f9c2a7e-5b1d-4c8e-9a6f-0d2b7e4c1a58\",\"installedOperationAttribution\":\"self\"}", other: "{\"pluginId\":\"caaaaaaaaaaaaaaaaaaaaaaaa\",\"ghostId\":\"server-plugin\",\"namespace\":null,\"releaseId\":\"release-1\",\"version\":\"1.0.0\",\"installState\":\"installed\",\"sourceType\":\"server\",\"installedOperationAttribution\":\"unattributed\"}" } as const;
export const CONTRACT_SAMPLE_OPERATION_ID: string = CONTRACT_SAMPLES.own.installedOperationId;

export type HostInstallSituation =
  | "own" | "localReinstall" | "otherControllerReinstall" | "otherControllerUpdate" | "uninstalled"
  | "catalogAdvanced" | "bindingLost" | "olderHost";
export const HOST_INSTALL_SITUATIONS: readonly HostInstallSituation[] = ["own", "localReinstall", "otherControllerReinstall",
  "otherControllerUpdate", "uninstalled", "catalogAdvanced", "bindingLost", "olderHost"];

export function hostInstallFacts<I extends ManagedMarketItem, G extends ManagedPlugin>(situation: HostInstallSituation,
  { operationId, target, instance, next }: { operationId: string; target: I; instance: G; next: { releaseId: string; version: string } }):
  { ghosts: G[]; record: I } {
  const at = (version: string): G => ({ ...instance, manifest: { ...instance.manifest, version } });
  const record = (fields: Partial<ManagedMarketItem>): I => {
    const { installedOperationId: _id, installedOperationAttribution: _marker, ...rest } = target;
    return { ...rest, ...fields } as I;
  };
  const own = { installedOperationId: operationId, installedOperationAttribution: "self" as const };
  const unattributed = { installedOperationAttribution: "unattributed" as const };
  switch (situation) {
    case "own": return { ghosts: [at(target.version)], record: record({ installState: "installed", ...own }) };
    case "localReinstall": case "otherControllerReinstall": case "bindingLost":
      return { ghosts: [at(target.version)], record: record({ installState: "installed", ...unattributed }) };
    case "olderHost": return { ghosts: [at(target.version)], record: record({ installState: "installed" }) };
    case "otherControllerUpdate":
      return { ghosts: [at(next.version)], record: record({ ...next, installState: "installed", ...unattributed }) };
    case "uninstalled": return { ghosts: [], record: record({ installState: "not-installed", enabled: null }) };
    case "catalogAdvanced":
      return { ghosts: [at(target.version)], record: record({ ...next, installState: "update-available", ...own }) };
  }
}

export function secondShapes(operationId: string): Array<[string, Record<string, unknown>]> {
  return [
    ["'unattributed'", { installedOperationAttribution: "unattributed" }],
    ["'self' with another operation id", { installedOperationAttribution: "self", installedOperationId: "4b1d2c3e-0000-4000-8000-000000000002" }],
    ["an unknown value", { installedOperationAttribution: "someone-else" }],
    ["'self' without an id", { installedOperationAttribution: "self" }],
    ["'self' with an id of another shape", { installedOperationAttribution: "self", installedOperationId: "bad id!" }],
    ["an id without a marker", { installedOperationId: operationId }],
  ];
}
