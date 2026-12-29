import { isMediaProtocol, readDirectoryMediaModel, type DirectoryMediaModel } from './mediaDirectory.js';
import type { ModelCatalogEntry as ModelAccessGatewayModel } from "./modelAccessBean.js";
import { parseListModelsResponse } from "./modelAccessValidator.js";

export const BYOK_MEDIA_PASSTHROUGH_CAPABILITY = "byok_media_passthrough";
export const BYOK_PLUGIN_ENGINES_CAPABILITY = "byok_plugin_engines";
export const BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY = "byok_upstream_guide_copy";
export const BYOK_PROVIDERS_V3_PATH =
  "/api/model-access/byok/providers?schemaVersion=3";
export const BYOK_PROVIDERS_PATH =
  "/api/model-access/byok/providers?schemaVersion=2";
export const BYOK_PROVIDERS_V1_PATH =
  "/api/model-access/byok/providers?schemaVersion=1";
export const BYOK_PROVIDERS_PATHS = [
  BYOK_PROVIDERS_V3_PATH,
  BYOK_PROVIDERS_PATH,
  BYOK_PROVIDERS_V1_PATH,
] as const;
export const BYOK_CREDENTIALS_PATH =
  "/api/model-access/byok/credentials?schemaVersion=1";

export type ByokWireProtocol =
  "anthropic-messages" | "openai-responses" | "openai-completions";
export type ByokNativeApi = ByokWireProtocol | "openai-images";
export const BYOK_IMAGE_MODE = "image_generation";
export function isByokImageMode(mode: unknown): mode is typeof BYOK_IMAGE_MODE {
  return mode === BYOK_IMAGE_MODE;
}
export function isByokSupportedMode(mode: unknown): boolean {
  return mode === undefined || mode === "chat" || isByokImageMode(mode);
}
type ModelOverride = NonNullable<ModelAccessGatewayModel["perAgent"]>["pi"];
export type ByokModel = Omit<ModelAccessGatewayModel, "perAgent"> & {
  nativeApi?: ByokNativeApi;
  pluginEngine?: ByokPluginEngineModel;
  invalidPluginEngineModel?: true;
  perAgent: Partial<
    Record<
      "claude-code" | "codex" | "pi",
      Omit<NonNullable<ModelOverride>, "wireProtocol"> & {
        wireProtocol: ByokWireProtocol;
      }
    >
  >;
};

export interface ByokUpstreamAccess {
  state: "requires_application";
  reason: "not_listed" | "revoked";
  applyUrl?: string;
}

export interface ByokUpstreamGuide {
  hint?: string;
  description?: string;
}

export interface ByokPluginEngineModel {
  wireProtocol: "anthropic-messages";
}

export interface ByokPluginEngineBinding {
  market: "organization";
  pluginId: string;
  ghostId: string;
  name: string;
}

export interface ByokMediaModel extends DirectoryMediaModel {
  nativeApi: string;
  inputCostPerToken?: number;
  currency?: 'CNY' | 'USD';
  costDiscount?: number;
  paused?: true;
}

function readByokMediaModel(value: unknown, cached: boolean): ByokMediaModel | undefined {
  if (!record(value) || !isMediaProtocol(value.nativeApi) ||
      ['openai-images', 'anthropic-messages', 'openai-completions', 'openai-responses', 'openai-chat'].includes(value.nativeApi)) return;
  if (!cached && (!Array.isArray(value.agents) || value.agents.length ||
      (value.perAgent !== undefined && (!record(value.perAgent) || Object.keys(value.perAgent).length)))) return;
  const model = readDirectoryMediaModel(value);
  if (!model || model.id.length > 256) return;
  const slash = model.id.indexOf('/');
  if (slash < 0 || !isByokProviderId(model.id.slice(0, slash)) || slash === model.id.length - 1) return;
  const { inputCostPerToken: price, currency, costDiscount } = value;
  return {
    ...model, nativeApi: value.nativeApi,
    ...(typeof price === 'number' && Number.isFinite(price) && price > 0 ? { inputCostPerToken: price } : {}),
    ...(currency === 'CNY' || currency === 'USD' ? { currency } : {}),
    ...(typeof costDiscount === 'number' && costDiscount >= 0 && costDiscount <= 1 ? { costDiscount } : {}),
    ...(value.paused === true ? { paused: true as const } : {}),
  };
}

export interface ByokProvider {
  mediaModels?: ByokMediaModel[];
  pluginEngine?: ByokPluginEngineBinding;
  invalidPluginEngine?: { ghostId?: string; pluginId?: string; name?: string };
  id: string;
  name: string;
  connectionRevision: number;
  models: ByokModel[];
  icon?: string;
  imageBinding?: {
    enabled: true;
    modelId: string;
    name?: string;
    supportsEdit: boolean;
    wireModel: string;
    litellmModel: string;
  };
  upstreamAccess?: ByokUpstreamAccess;
  upstreamGuide?: ByokUpstreamGuide;
}
export interface ByokProvidersResponse {
  schemaVersion: 1 | 2 | 3;
  capabilities?: string[];
  organizationId: string;
  revision: string;
  providers: ByokProvider[];
}
export type ByokCredential =
  | {
      providerId: string;
      connectionRevision: number;
      status: "ready";
      endpoint: string;
      apiKey: string;
    }
  | { providerId: string; connectionRevision: number; status: "pending" }
  | {
      providerId: string;
      connectionRevision: number;
      status: "error";
      code: "UNAVAILABLE" | "REVOKED";
    };
export interface ByokCredentialsResponse {
  schemaVersion: 1;
  organizationId: string;
  credentials: ByokCredential[];
}
type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };
const fail = (error: string): Parsed<never> => ({ ok: false, error });
const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === "object" && !Array.isArray(value);
const text = (value: unknown, max = 191): value is string =>
  typeof value === "string" &&
  value.length > 0 &&
  value.length <= max &&
  value.trim() === value &&
  !/[\u0000-\u001f\u007f]/.test(value);
const revision = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value > 0;
export const isByokProviderId = (value: unknown): value is string =>
  typeof value === "string" && /^byok-[a-z0-9][a-z0-9-]{0,185}$/.test(value);
const fields = (value: Record<string, unknown>, allowed: string[]) =>
  Object.keys(value).every((key) => allowed.includes(key));

function validPluginModel(value: unknown): value is ByokPluginEngineModel {
  return record(value) && fields(value, ["wireProtocol"]) && value.wireProtocol === "anthropic-messages";
}

function upstreamAccess(value: unknown): value is ByokUpstreamAccess {
  if (
    !record(value) ||
    !fields(value, ["state", "reason", "applyUrl"]) ||
    value.state !== "requires_application" ||
    (value.reason !== "not_listed" && value.reason !== "revoked")
  )
    return false;
  if (!Object.hasOwn(value, "applyUrl")) return true;
  if (typeof value.applyUrl !== "string" || value.applyUrl.length > 1024)
    return false;
  try {
    return new URL(value.applyUrl).protocol === "https:";
  } catch {
    return false;
  }
}

const forbiddenGuideCharacters = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069\p{Surrogate}]/u;

function guideText(value: unknown, max: number, multiline: boolean): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = value.replace(/\r\n?/g, "\n");
  if (forbiddenGuideCharacters.test(normalized) || (!multiline && normalized.includes("\n"))) return undefined;
  const trimmed = normalized.trim();
  return trimmed && [...trimmed].length <= max ? trimmed : undefined;
}

function readUpstreamGuide(value: unknown): ByokUpstreamGuide | undefined {
  if (!record(value)) return undefined;
  const hint = guideText(value.hint, 100, false);
  const description = guideText(value.description, 500, true);
  return hint || description ? { ...(hint ? { hint } : {}), ...(description ? { description } : {}) } : undefined;
}

function envelope(
  value: unknown,
): value is Record<string, unknown> & { organizationId: string } {
  return (
    record(value) && value.schemaVersion === 1 && text(value.organizationId)
  );
}

export function parseByokProvidersResponse(
  value: unknown,
  capabilities: readonly string[] = [],
  cached = false,
): Parsed<ByokProvidersResponse> {
  if (
    !record(value) ||
    (value.schemaVersion !== 1 &&
      value.schemaVersion !== 2 &&
      value.schemaVersion !== 3) ||
    !text(value.organizationId) ||
    !text(value.revision, 256) ||
    !Array.isArray(value.providers) ||
    value.providers.length > 100
  ) {
    return fail("Invalid BYOK provider directory");
  }
  const echoedCapabilities = value.schemaVersion === 3 && Array.isArray(value.capabilities) ? value.capabilities : [];
  const confirmedCapabilities = [BYOK_PLUGIN_ENGINES_CAPABILITY, BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY, BYOK_MEDIA_PASSTHROUGH_CAPABILITY].filter(capability =>
    capabilities.includes(capability) && echoedCapabilities.includes(capability));
  const mediaConfirmed = confirmedCapabilities.includes(BYOK_MEDIA_PASSTHROUGH_CAPABILITY);
  const guideCopyConfirmed = confirmedCapabilities.includes(BYOK_UPSTREAM_GUIDE_COPY_CAPABILITY);
  const ids = new Set<string>();
  const providers: ByokProvider[] = [];
  for (const item of value.providers) {
    if (
      !record(item) ||
      !isByokProviderId(item.id) ||
      ids.has(item.id) ||
      !text(item.name, 128) ||
      !revision(item.connectionRevision) ||
      !Array.isArray(item.models) ||
      (item.models.length === 0 && !(cached && (record(item.invalidPluginEngine) ||
        (mediaConfirmed && Array.isArray(item.mediaModels) && item.mediaModels.length > 0 && item.mediaModels.length <= 2000)))) ||
      item.models.length > 2000
    ) {
      return fail("Invalid or duplicate BYOK provider");
    }
    if (
      Object.hasOwn(item, "upstreamAccess") &&
      (value.schemaVersion !== 3 || !upstreamAccess(item.upstreamAccess))
    ) {
      return fail("Invalid BYOK upstream access");
    }
    const negotiated = value.schemaVersion === 3 && capabilities.includes(BYOK_PLUGIN_ENGINES_CAPABILITY);
    const binding = item.pluginEngine;
    const pluginEngine = negotiated && record(binding) && fields(binding, ["market", "pluginId", "ghostId", "name"])
      && binding.market === "organization" && typeof binding.pluginId === "string" && /^c[a-z0-9]{24}$/.test(binding.pluginId)
      && typeof binding.ghostId === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(binding.ghostId)
      && !/^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/.test(binding.ghostId)
      && text(binding.name, 128)
      ? { market: "organization" as const, pluginId: binding.pluginId, ghostId: binding.ghostId as string, name: binding.name }
      : undefined;
    const invalidModelBinding = (model: Record<string, unknown>) =>
      Object.hasOwn(model, "pluginEngine") && (!pluginEngine || !validPluginModel(model.pluginEngine)
        || isByokImageMode(model.mode) || (model.nativeApi !== undefined && model.nativeApi !== "anthropic-messages"));
    const invalid = negotiated && (
      (Object.hasOwn(item, "pluginEngine") && !pluginEngine)
      || item.models.some(model => record(model) && invalidModelBinding(model))
      || (cached && record(item.invalidPluginEngine))
    );
    const hints = record(binding) ? binding : cached && record(item.invalidPluginEngine) ? item.invalidPluginEngine : {};
    const invalidPluginEngine = invalid ? {
      ...(typeof hints.ghostId === "string" && /^[a-z0-9][a-z0-9-]{0,31}$/.test(hints.ghostId) ? { ghostId: hints.ghostId } : {}),
      ...(typeof hints.pluginId === "string" && /^c[a-z0-9]{24}$/.test(hints.pluginId) ? { pluginId: hints.pluginId } : {}),
      ...(text(hints.name, 128) ? { name: hints.name } : {}),
    } : undefined;
    const mediaModels: ByokMediaModel[] = [];
    const modelInputs: unknown[] = [];
    const mediaInputs: unknown[] = cached && mediaConfirmed && Array.isArray(item.mediaModels) ? item.mediaModels.slice(0, 2000) : [];
    for (const model of item.models) {
      if (!cached && mediaConfirmed && record(model) && model.mode !== undefined && model.mode !== 'chat' &&
          !(isByokImageMode(model.mode) && (model.nativeApi === undefined || model.nativeApi === 'openai-images'))) {
        mediaInputs.push(model);
      } else modelInputs.push(model);
    }
    const declaredPluginModel = (model: Record<string, unknown>) =>
      negotiated && (Object.hasOwn(model, "pluginEngine") || (cached && invalid && model.invalidPluginEngineModel === true));
    const pluginOnlyIds = new Set<string>();
    const transports = new Map<string, ByokWireProtocol>();
    const nativeApis = new Map<string, ByokNativeApi>();
    const modelIds = new Set<string>();
    for (const model of modelInputs) {
      if (!record(model) || !Array.isArray(model.agents)) {
        return fail("BYOK chat models require explicit engine protocols");
      }
      const modelIdLimit =
        typeof model.id === "string" && model.id.startsWith(`${item.id}/`)
          ? 448
          : 256;
      if (
        !text(model.id, modelIdLimit) ||
        modelIds.has(model.id) ||
        model.id.includes("*")
      )
        return fail("Invalid or duplicate BYOK model ID");
      modelIds.add(model.id);
      if (!isByokSupportedMode(model.mode))
        return fail("BYOK only supports chat and image_generation models");
      if (isByokImageMode(model.mode)) {
        if (model.agents.length !== 0)
          return fail("BYOK image models must not declare chat engines");
        if (
          model.perAgent !== undefined &&
          (!record(model.perAgent) || Object.keys(model.perAgent).length !== 0)
        ) {
          return fail("BYOK image models must not declare engine protocols");
        }
        if (model.nativeApi !== undefined) {
          if (model.nativeApi !== "openai-images")
            return fail("Invalid BYOK image native protocol");
          nativeApis.set(model.id, "openai-images");
        }
        continue;
      }
      const pluginOnly = model.agents.length === 0 && declaredPluginModel(model);
      if ((!model.agents.length && !pluginOnly) || (!pluginOnly && !record(model.perAgent)) || (pluginOnly && model.perAgent !== undefined && (!record(model.perAgent) || Object.keys(model.perAgent).length > 0))) {
        return fail("BYOK chat models require explicit engine protocols");
      }
      if (model.nativeApi !== undefined) {
        if (
          ![
            "anthropic-messages",
            "openai-responses",
            "openai-completions",
          ].includes(String(model.nativeApi))
        )
          return fail("Invalid BYOK native protocol");
        nativeApis.set(model.id, model.nativeApi as ByokWireProtocol);
      }
      for (const agent of model.agents) {
        if (!record(model.perAgent)) return fail("Invalid BYOK engine");
        if (typeof agent !== "string" || !record(model.perAgent[agent]))
          return fail("Invalid BYOK engine");
        const protocol = (model.perAgent[agent] as Record<string, unknown>)
          .wireProtocol;
        const supported =
          agent === "pi"
            ? ["anthropic-messages", "openai-responses", "openai-completions"]
            : agent === "claude-code"
              ? ["anthropic-messages"]
              : agent === "codex"
                ? ["openai-responses"]
                : [];
        if (typeof protocol !== "string" || !supported.includes(protocol))
          return fail("Unsupported BYOK engine protocol");
        if (typeof model.id === "string")
          transports.set(agent + ":" + model.id, protocol as ByokWireProtocol);
      }
    }
    for (const value of mediaInputs) {
      const media = readByokMediaModel(value, cached);
      if (!media || modelIds.has(media.id)) continue;
      modelIds.add(media.id);
      mediaModels.push(media);
    }
    const models = parseListModelsResponse({
      schemaVersion: 4,
      models: modelInputs.map((value, index) => {
        const model = value as Record<string, unknown>;
        const perAgent = record(model.perAgent) ? model.perAgent : {};
        const { nativeApi: _nativeApi, ...metadata } = model;
        if (negotiated) { delete metadata.pluginEngine; if (cached) delete metadata.invalidPluginEngineModel; }
        if (declaredPluginModel(model) && Array.isArray(model.agents) && !model.agents.length && !isByokImageMode(model.mode)) pluginOnlyIds.add(`byok-model-${index}`);
        return {
          ...metadata,
          id: `byok-model-${index}`,
          perAgent: {
            ...perAgent,
            ...(perAgent.pi
              ? {
                  pi: {
                    ...(perAgent.pi as Record<string, unknown>),
                    wireProtocol: "openai-responses",
                  },
                }
              : {}),
          },
        };
      }),
    }, pluginOnlyIds);
    if (!models.ok) return fail("Invalid BYOK model metadata");
    ids.add(item.id);
    const parsedModels: ByokModel[] = models.value.models.map(
      (model, index) => {
        const modelId = (modelInputs[index] as Record<string, unknown>)
          .id as string;
        const perAgent: ByokModel["perAgent"] = {};
        for (const agent of ["claude-code", "codex", "pi"] as const) {
          const override = model.perAgent?.[agent];
          const wireProtocol = transports.get(agent + ":" + modelId);
          if (override && wireProtocol)
            perAgent[agent] = { ...override, wireProtocol };
        }
        return {
          ...model,
          id: modelId,
          ...(nativeApis.has(modelId)
            ? { nativeApi: nativeApis.get(modelId)! }
            : {}),
          perAgent,
          ...(pluginEngine && !invalidModelBinding(modelInputs[index] as Record<string, unknown>) && validPluginModel((modelInputs[index] as Record<string, unknown>).pluginEngine)
            ? { pluginEngine: { wireProtocol: "anthropic-messages" as const } }
            : declaredPluginModel(modelInputs[index] as Record<string, unknown>) && !isByokImageMode(model.mode)
              ? { invalidPluginEngineModel: true as const } : {}),
        };
      },
    );
    let imageBinding: ByokProvider["imageBinding"];
    if (item.imageBinding !== undefined) {
      const binding = item.imageBinding as Record<string, unknown>;
      if (
        !record(binding) ||
        binding.enabled !== true ||
        !text(binding.modelId, 256) ||
        !text(binding.wireModel, 256) ||
        !text(binding.litellmModel, 448) ||
        typeof binding.supportsEdit !== "boolean" ||
        (binding.name !== undefined && !text(binding.name, 128))
      )
        return fail("Invalid BYOK image binding");
      imageBinding = {
        enabled: true,
        modelId: binding.modelId,
        ...(binding.name ? { name: binding.name } : {}),
        supportsEdit: binding.supportsEdit,
        wireModel: binding.wireModel,
        litellmModel: binding.litellmModel,
      };
    }
    const icon = value.schemaVersion !== 1 ? readByokIcon(item.icon) : undefined;
    const access = upstreamAccess(item.upstreamAccess)
      ? item.upstreamAccess
      : undefined;
    const guide = access && guideCopyConfirmed ? readUpstreamGuide(item.upstreamGuide) : undefined;
    if (!parsedModels.length && !mediaModels.length && !invalidPluginEngine) continue;
    providers.push({
      ...(icon ? { icon } : {}),
      id: item.id,
      name: item.name,
      connectionRevision: item.connectionRevision,
      ...(pluginEngine ? { pluginEngine } : {}),
      ...(invalidPluginEngine ? { invalidPluginEngine } : {}),
      models: parsedModels,
      ...(mediaModels.length ? { mediaModels } : {}),
      ...(imageBinding ? { imageBinding } : {}),
      ...(guide ? { upstreamGuide: guide } : {}),
      ...(access
        ? {
            upstreamAccess: {
              state: access.state,
              reason: access.reason,
              ...(access.applyUrl !== undefined
                ? { applyUrl: access.applyUrl }
                : {}),
            },
          }
        : {}),
    });
  }
  return {
    ok: true,
    value: {
      schemaVersion: value.schemaVersion,
      ...(confirmedCapabilities.length ? { capabilities: confirmedCapabilities } : {}),
      organizationId: value.organizationId,
      revision: value.revision,
      providers,
    },
  };
}

function readByokIcon(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 6144) return undefined;
  const icon = value.trim();
  if (icon.startsWith("<svg") && new TextEncoder().encode(value).length <= 6144) {
    return icon;
  }
  return undefined;
}

function validEndpoint(value: unknown): value is string {
  if (!text(value, 2048)) return false;
  try {
    const url = new URL(value);
    const loopbackHttp =
      url.protocol === "http:" &&
      (url.hostname === "localhost" ||
        url.hostname === "127.0.0.1" ||
        url.hostname === "[::1]");
    return (
      (url.protocol === "https:" || loopbackHttp) &&
      !url.username &&
      !url.password &&
      !url.search &&
      !url.hash
    );
  } catch {
    return false;
  }
}

export function parseByokCredentialsResponse(
  value: unknown,
): Parsed<ByokCredentialsResponse> {
  if (
    !envelope(value) ||
    !fields(value, ["schemaVersion", "organizationId", "credentials"]) ||
    !Array.isArray(value.credentials) ||
    value.credentials.length > 100
  ) {
    return fail("Invalid BYOK credentials response");
  }
  const ids = new Set<string>();
  const credentials: ByokCredential[] = [];
  for (const item of value.credentials) {
    if (
      !record(item) ||
      !isByokProviderId(item.providerId) ||
      ids.has(item.providerId) ||
      !revision(item.connectionRevision)
    )
      return fail("Invalid or duplicate BYOK credential");
    const common = {
      providerId: item.providerId,
      connectionRevision: item.connectionRevision,
    };
    const allowed = ["providerId", "connectionRevision", "status"];
    if (
      item.status === "ready" &&
      fields(item, [...allowed, "endpoint", "apiKey"]) &&
      validEndpoint(item.endpoint) &&
      text(item.apiKey, 8192)
    ) {
      credentials.push({
        ...common,
        status: "ready",
        endpoint: item.endpoint,
        apiKey: item.apiKey,
      });
    } else if (item.status === "pending" && fields(item, allowed)) {
      credentials.push({ ...common, status: "pending" });
    } else if (
      item.status === "error" &&
      fields(item, [...allowed, "code"]) &&
      (item.code === "UNAVAILABLE" || item.code === "REVOKED")
    ) {
      credentials.push({ ...common, status: "error", code: item.code });
    } else return fail("Invalid BYOK credential state");
    ids.add(item.providerId);
  }
  return {
    ok: true,
    value: {
      schemaVersion: 1,
      organizationId: value.organizationId,
      credentials,
    },
  };
}
