import {
  PROVIDER_MODEL_CATALOG,
  providerCatalogForPi,
} from "./providerModelCatalog.js";

import { defaultEffortForCapabilities } from "./effortResolution.js";
import { piSupportedEfforts } from "./piThinkingLevels.mjs";
import { previousModelGenerations } from "./modelGeneration.js";
import type { ModelMetadata } from "./modelMetadataLayers.js";
import type {
  CatalogModel,
  ModelCost,
  PiModelApi,
  ProviderWireProtocol,
} from "./types.js";

interface PiCatalogRow {
  id: string;
  name?: string;
  api?: string;
  provider: string;
  baseUrl?: string;
  contextWindow?: number;
  maxTokens?: number;
  input?: string[];
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<string, string | null>> | null;
  cost?: ModelCost;
}

const PI_CATALOG = providerCatalogForPi() as unknown as {
  generatedAt: string;
  providers: Record<string, PiCatalogRow[]>;
};

function nativeDefaultEffort(
  providerId: string,
  row: PiCatalogRow,
  efforts: CatalogModel["efforts"],
) {
  const declared = PROVIDER_MODEL_CATALOG.providers[providerId]?.find(
    (model) => model.id === row.id,
  )?.defaultEffort;
  return declared === null ||
    (declared !== undefined && efforts.includes(declared))
    ? declared
    : defaultEffortForCapabilities(efforts);
}

function portablePiApi(api: string | undefined): PiModelApi | undefined {
  switch (api) {
    case "openai-codex-responses":
      return "openai-responses";
    case "anthropic-messages":
    case "openai-responses":
    case "openai-completions":
    case "google-generative-ai":
      return api;
    default:
      return undefined;
  }
}

export function piNativeCatalogModels(
  piProviderId: string,
  options: { idPrefix?: string; group?: string } = {},
): CatalogModel[] {
  const rows = PI_CATALOG.providers[piProviderId];
  if (!rows) {
    throw new Error(
      `[model-providers] Pi catalog missing provider '${piProviderId}'`,
    );
  }
  return rows.map((row, index) => {
    if (row.provider !== piProviderId) {
      throw new Error(
        `[model-providers] invalid Pi catalog row '${piProviderId}/${row.id}'`,
      );
    }
    const efforts = piSupportedEfforts(row);
    const piApi = portablePiApi(row.api);
    const declaredWindow = Number.isSafeInteger(row.contextWindow) && row.contextWindow! > 0
      ? row.contextWindow : undefined;
    const previousWindow = declaredWindow === undefined
      ? previousModelGenerations(row.id, rows.filter(candidate =>
          candidate.baseUrl === row.baseUrl && candidate.api === row.api &&
          Number.isSafeInteger(candidate.contextWindow) && candidate.contextWindow! > 0), candidate => candidate.id)
        .at(-1)?.contextWindow
      : undefined;
    return {
      id: `${options.idPrefix ?? ""}${row.id}`,
      name: row.name ?? row.id,
      ...(options.group ? { group: options.group } : {}),
      sortOrder: index,
      contextWindow: declaredWindow ?? previousWindow ?? 200_000,
      contextWindowVerified: declaredWindow !== undefined,
      ...(Number.isFinite(row.maxTokens) && row.maxTokens! > 0
        ? { maxOutput: row.maxTokens }
        : {}),
      efforts,
      discoveredMetadata: {
        ...(row.name ? { name: row.name } : {}),
        ...(declaredWindow !== undefined ? { contextWindow: declaredWindow } : {}),
        ...(row.maxTokens ? { maxOutputTokens: row.maxTokens } : {}),
        ...(row.input
          ? { supportsImageInput: row.input.includes("image") }
          : {}),
      },
      defaultEffort: nativeDefaultEffort(piProviderId, row, efforts),
      status: "active",
      ...(row.input?.includes("image") ? { supportsImageInput: true } : {}),
      ...(row.cost ? { cost: row.cost } : {}),
      ...(piApi ? { piApi } : {}),
    };
  });
}

function wireProtocolToPiCatalogApi(protocol: ProviderWireProtocol): string {
  switch (protocol) {
    case "google-generative-ai":
      return "google-generative-ai";
    case "anthropic-messages":
      return "anthropic-messages";
    case "openai-responses":
      return "openai-responses";
    case "openai-chat":
      return "openai-completions";
  }
}

export function piNativeCatalogRouteMatches(
  piProviderId: string,
  baseUrl: string,
  wireProtocol: ProviderWireProtocol | undefined,
): boolean {
  const rows = PI_CATALOG.providers[piProviderId];
  if (!rows?.length) return false;
  const baseUrls = new Set(
    rows.map((row) => (row.baseUrl ?? "").trim().replace(/\/+$/, "")),
  );
  const apis = new Set(rows.map((row) => row.api));
  return (
    baseUrls.size === 1 &&
    baseUrls.has(baseUrl.trim().replace(/\/+$/, "")) &&
    apis.size === 1 &&
    (wireProtocol === undefined ||
      apis.has(wireProtocolToPiCatalogApi(wireProtocol)))
  );
}

export function piNativeCatalogModelDefaults(
  piProviderId: string,
  modelId: string,
): ModelMetadata | undefined {
  const row = PI_CATALOG.providers[piProviderId]?.find(
    (candidate) => candidate.id === modelId,
  );
  if (!row) return undefined;
  const declared = PROVIDER_MODEL_CATALOG.providers[piProviderId]?.find(model => model.id === modelId);
  const efforts = declared?.thinkingToggle ? [] : piSupportedEfforts(row);
  return {
    contextWindow: row.contextWindow,
    ...(Number.isFinite(row.maxTokens) && row.maxTokens! > 0
      ? { maxOutputTokens: row.maxTokens }
      : {}),
    efforts,
    defaultEffort: nativeDefaultEffort(piProviderId, row, efforts),
    ...(row.input ? { supportsImageInput: row.input.includes("image") } : {}),
  };
}
