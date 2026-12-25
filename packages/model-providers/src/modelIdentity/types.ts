export const MODEL_IDENTITY_ENGINE_VERSION = 1;

export const UNKNOWN_FAMILY = 'unknown';
export const OTHER_FAMILY = 'other';

export interface ModelFamilyDefinition {
  id: string;
  label: string;
  vendors?: string[];
  groups?: string[];
  sources?: string[];
  ids?: string[];
  patterns?: string[];
}

export interface ModelIdentityExtraModel {
  id: string;
  name: string;
}

export interface ModelIdentityConfig {
  families: ModelFamilyDefinition[];
  publishers?: string[];
  channels?: string[];
  models?: ModelIdentityExtraModel[];
  nameMerges?: Record<string, string>;
}

export interface ModelIdentityCatalogModel {
  id: string;
  name?: string;
  group?: string;
}

export interface ModelIdentityCatalog {
  providers?: Array<{
    id: string;
    models?: Record<string, ModelIdentityCatalogModel[] | undefined>;
  }>;
  presets?: Array<{
    id: string;
    models?: ModelIdentityCatalogModel[];
    runtimes?: Record<string, { models?: ModelIdentityCatalogModel[] } | undefined>;
  }>;
  modelRegistry?: {
    baseModels?: Array<{
      id: string;
      aliases?: string[];
      defaults?: { name?: string; group?: string };
    }>;
    models?: Array<{
      id: string;
      name: string;
      modelRef?: string;
      routes?: Array<{ providerId: string; modelId: string }>;
    }>;
    localModels?: { models?: Array<{ id: string; name: string }> };
    modelIdentity?: ModelIdentityConfig;
  };
}

export interface ModelIdentityPublicModels {
  ids: readonly string[];
  names?: Readonly<Record<string, string>>;
}

export interface ModelIdentityInput {
  catalog: ModelIdentityCatalog;
  publicModels?: ModelIdentityPublicModels;
  config?: ModelIdentityConfig;
}

export type ModelIdentityKind = 'model' | 'unknown' | 'custom' | 'byok' | 'private';

export type ModelIdentityMatch = 'catalog' | 'public' | 'family' | 'none';

export interface ModelIdentity {
  raw: string;
  kind: ModelIdentityKind;
  id: string;
  name?: string;
  family: string;
  known: boolean;
  match: ModelIdentityMatch;
}

export interface ResolveModelOptions {
  source?: string;
  familyHint?: string;
}
