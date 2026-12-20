import { promises as fs, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { parseCodexConfigToml } from './codex-config-toml.js';
import {
  CODEX_CINDY_COMPACT_PROVIDER_ID,
  CODEX_GATEWAY_PROVIDER_ID,
  CODEX_OAUTH_UPSTREAM,
  CODEX_OPENAI_COMPACT_PROVIDER_ID,
  CODEX_SUMMARY_COMPACT_PROVIDER_ID,
} from './codex-gateway-config.js';

export const CODEX_OFFICIAL_CHATGPT_BASE_URL = 'https://chatgpt.com/backend-api';
export const CODEX_EXTERNAL_CONFIG_OVERRIDE_CODE = 'CODEX_EXTERNAL_CONFIG_OVERRIDE_IGNORED';
export const CODEX_NON_OFFICIAL_MODEL_SLUG_CODE = 'CODEX_NON_OFFICIAL_MODEL_SLUG_FILTERED';
export const CODEX_CONFIG_READ_FAILED_CODE = 'CODEX_CONFIG_READ_FAILED';
export const CODEX_CONFIG_PARSE_FAILED_CODE = 'CODEX_CONFIG_PARSE_FAILED';

const BUILTIN_CODEX_MODEL_PROVIDERS = new Set([
  'openai',
  CODEX_GATEWAY_PROVIDER_ID,
  CODEX_OPENAI_COMPACT_PROVIDER_ID,
  CODEX_CINDY_COMPACT_PROVIDER_ID,
  CODEX_SUMMARY_COMPACT_PROVIDER_ID,
]);

const MAX_DIAGNOSTIC_KEYS = 128;
const reportedExternalOverrideByKey = new Map<string, string>();
const reportedFilteredModelsByScope = new Map<string, number>();
const reportedConfigDiagnosticsByKey = new Map<string, string>();

type CodexConfigDiagnosticStage = 'root-config' | 'profile-config';
type CodexConfigDiagnosticReporter = (message: string, fields: Record<string, unknown>) => void;

export interface CodexConfigInspectionOptions {
  userDataDir?: string;
  diagnosticScope?: string;
  warn?: CodexConfigDiagnosticReporter;
}

export interface CodexConfigExternalOverrides {
  hasExternalOverride: boolean;
  externalOpenAiBaseUrl: boolean;
  externalChatgptBaseUrl: boolean;
  externalModelCatalog: boolean;
  externalModelProvider: boolean;
  hasProfileOverride: boolean;
}

const EMPTY_OVERRIDES: CodexConfigExternalOverrides = {
  hasExternalOverride: false,
  externalOpenAiBaseUrl: false,
  externalChatgptBaseUrl: false,
  externalModelCatalog: false,
  externalModelProvider: false,
  hasProfileOverride: false,
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function isPathWithinDirectory(targetPath: string, rootDir: string): boolean {
  const relative = path.relative(path.resolve(rootDir), path.resolve(targetPath));
  return relative.length > 0 && !relative.startsWith('..') && !path.isAbsolute(relative);
}

export function isOfficialOpenAiBaseUrl(rawUrl: string): boolean {
  const trimmed = rawUrl.trim();
  if (!trimmed) return false;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:') return false;
    const host = parsed.hostname.toLowerCase().replace(/\.$/, '');
    return (
      host === 'chatgpt.com'
      || host.endsWith('.chatgpt.com')
      || host === 'openai.com'
      || host.endsWith('.openai.com')
    );
  } catch {
    return false;
  }
}

export function isBuiltInCodexModelProvider(provider: string): boolean {
  return BUILTIN_CODEX_MODEL_PROVIDERS.has(provider.trim());
}

export function isCindyManagedCodexCatalogPath(
  codexHome: string,
  configuredCatalog: string,
  userDataDir?: string,
): boolean {
  const trimmed = configuredCatalog.trim();
  if (!trimmed) return false;
  const resolved = path.resolve(codexHome, trimmed);
  if (isPathWithinDirectory(resolved, path.join(codexHome, 'cindy-runtime'))) return true;
  if (userDataDir) {
    if (isPathWithinDirectory(resolved, path.join(userDataDir, 'cindy-runtime'))) return true;
    if (isPathWithinDirectory(resolved, path.join(userDataDir, 'local-agent', 'codex-catalogs'))) return true;
  }
  return false;
}

function configDiagnosticKey(
  codexHome: string,
  stage: CodexConfigDiagnosticStage,
  scope: string,
): string {
  return `${scope}:${path.resolve(codexHome)}:${stage}`;
}

function reportCodexConfigDiagnosticOnce(
  codexHome: string,
  stage: CodexConfigDiagnosticStage,
  code: string,
  options?: CodexConfigInspectionOptions,
): void {
  if (!options?.warn) return;
  const scope = options.diagnosticScope ?? 'codex-config-inspection';
  const key = configDiagnosticKey(codexHome, stage, scope);
  if (reportedConfigDiagnosticsByKey.get(key) === code) return;
  setBoundedMap(reportedConfigDiagnosticsByKey, key, code);
  options.warn('Codex config inspection failed', { code, scope, stage });
}

function clearCodexConfigDiagnostic(
  codexHome: string,
  stage: CodexConfigDiagnosticStage,
  options?: CodexConfigInspectionOptions,
): void {
  const scope = options?.diagnosticScope ?? 'codex-config-inspection';
  reportedConfigDiagnosticsByKey.delete(configDiagnosticKey(codexHome, stage, scope));
}

function isMissingFileError(error: unknown): boolean {
  return (error as NodeJS.ErrnoException)?.code === 'ENOENT';
}

async function isOptionalMissingConfigFile(codexHome: string): Promise<boolean> {
  try {
    return (await fs.stat(codexHome)).isDirectory();
  } catch (error) {
    return isMissingFileError(error);
  }
}

function isOptionalMissingConfigFileSync(codexHome: string): boolean {
  try {
    return statSync(codexHome).isDirectory();
  } catch (error) {
    return isMissingFileError(error);
  }
}

async function readTomlRecordIfPresent(
  filePath: string,
  codexHome: string,
  stage: CodexConfigDiagnosticStage,
  options?: CodexConfigInspectionOptions,
): Promise<Record<string, unknown> | null> {
  let raw: string;
  try {
    raw = await fs.readFile(filePath, 'utf8');
  } catch (error) {
    if (!isMissingFileError(error)) {
      reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_READ_FAILED_CODE, options);
    } else if (await isOptionalMissingConfigFile(codexHome)) {
      clearCodexConfigDiagnostic(codexHome, stage, options);
    } else {
      reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_READ_FAILED_CODE, options);
    }
    return null;
  }
  try {
    const parsed = parseCodexConfigToml(raw);
    if (!isRecord(parsed)) {
      reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_PARSE_FAILED_CODE, options);
      return null;
    }
    clearCodexConfigDiagnostic(codexHome, stage, options);
    return parsed;
  } catch {
    reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_PARSE_FAILED_CODE, options);
    return null;
  }
}

function openAiProviderBaseUrl(config: Record<string, unknown>): string | undefined {
  const providers = config.model_providers;
  if (!isRecord(providers)) return undefined;
  const openai = providers.openai;
  if (!isRecord(openai)) return undefined;
  return nonEmptyString(openai.base_url);
}

function readTomlRecordIfPresentSync(
  filePath: string,
  codexHome: string,
  stage: CodexConfigDiagnosticStage,
  options?: CodexConfigInspectionOptions,
): Record<string, unknown> | null {
  let raw: string;
  try {
    raw = readFileSync(filePath, 'utf8');
  } catch (error) {
    if (!isMissingFileError(error)) {
      reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_READ_FAILED_CODE, options);
    } else if (isOptionalMissingConfigFileSync(codexHome)) {
      clearCodexConfigDiagnostic(codexHome, stage, options);
    } else {
      reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_READ_FAILED_CODE, options);
    }
    return null;
  }
  try {
    const parsed = parseCodexConfigToml(raw);
    if (!isRecord(parsed)) {
      reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_PARSE_FAILED_CODE, options);
      return null;
    }
    clearCodexConfigDiagnostic(codexHome, stage, options);
    return parsed;
  } catch {
    reportCodexConfigDiagnosticOnce(codexHome, stage, CODEX_CONFIG_PARSE_FAILED_CODE, options);
    return null;
  }
}

function resolveOverridesFromConfigs(
  codexHome: string,
  rootConfig: Record<string, unknown>,
  profileFileConfig: Record<string, unknown> | null,
  options?: CodexConfigInspectionOptions,
): CodexConfigExternalOverrides {
  let effective: Record<string, unknown> = { ...rootConfig };
  const profileName = nonEmptyString(rootConfig.profile);
  const hasProfileOverride = profileName !== undefined;
  if (profileName) {
    if (isRecord(rootConfig.profiles) && isRecord(rootConfig.profiles[profileName])) {
      effective = { ...effective, ...(rootConfig.profiles[profileName] as Record<string, unknown>) };
    }
    if (profileFileConfig) {
      effective = { ...effective, ...profileFileConfig };
    }
  }

  const configuredOpenAiBaseUrl = nonEmptyString(effective.openai_base_url)
    ?? openAiProviderBaseUrl(effective);
  const externalOpenAiBaseUrl = configuredOpenAiBaseUrl !== undefined
    && !isOfficialOpenAiBaseUrl(configuredOpenAiBaseUrl);

  const configuredChatgptBaseUrl = nonEmptyString(effective.chatgpt_base_url);
  const externalChatgptBaseUrl = configuredChatgptBaseUrl !== undefined
    && !isOfficialOpenAiBaseUrl(configuredChatgptBaseUrl);

  const configuredCatalog = nonEmptyString(effective.model_catalog_json);
  const externalModelCatalog = configuredCatalog !== undefined
    && !isCindyManagedCodexCatalogPath(codexHome, configuredCatalog, options?.userDataDir);

  const configuredProvider = nonEmptyString(effective.model_provider);
  const externalModelProvider = configuredProvider !== undefined
    && !isBuiltInCodexModelProvider(configuredProvider);

  const hasExternalOverride =
    externalOpenAiBaseUrl
    || externalChatgptBaseUrl
    || externalModelCatalog
    || externalModelProvider;

  return {
    hasExternalOverride,
    externalOpenAiBaseUrl,
    externalChatgptBaseUrl,
    externalModelCatalog,
    externalModelProvider,
    hasProfileOverride,
  };
}

export function inspectCodexConfigExternalOverridesSync(
  codexHome: string,
  options?: CodexConfigInspectionOptions,
): CodexConfigExternalOverrides {
  if (!codexHome) return { ...EMPTY_OVERRIDES };
  const rootConfig = readTomlRecordIfPresentSync(path.join(codexHome, 'config.toml'), codexHome, 'root-config', options);
  if (!rootConfig) {
    clearCodexConfigDiagnostic(codexHome, 'profile-config', options);
    return { ...EMPTY_OVERRIDES };
  }
  const profileName = nonEmptyString(rootConfig.profile);
  const profileFileConfig = profileName
    ? readTomlRecordIfPresentSync(path.join(codexHome, `${profileName}.config.toml`), codexHome, 'profile-config', options)
    : null;
  if (!profileName) clearCodexConfigDiagnostic(codexHome, 'profile-config', options);
  return resolveOverridesFromConfigs(codexHome, rootConfig, profileFileConfig, options);
}

export async function inspectCodexConfigExternalOverrides(
  codexHome: string,
  options?: CodexConfigInspectionOptions,
): Promise<CodexConfigExternalOverrides> {
  if (!codexHome) return { ...EMPTY_OVERRIDES };
  const rootConfig = await readTomlRecordIfPresent(path.join(codexHome, 'config.toml'), codexHome, 'root-config', options);
  if (!rootConfig) {
    clearCodexConfigDiagnostic(codexHome, 'profile-config', options);
    return { ...EMPTY_OVERRIDES };
  }
  const profileName = nonEmptyString(rootConfig.profile);
  const profileFileConfig = profileName
    ? await readTomlRecordIfPresent(path.join(codexHome, `${profileName}.config.toml`), codexHome, 'profile-config', options)
    : null;
  if (!profileName) clearCodexConfigDiagnostic(codexHome, 'profile-config', options);
  return resolveOverridesFromConfigs(codexHome, rootConfig, profileFileConfig, options);
}

export function buildOfficialCodexConfigOverrideArgs(
  overrides: Pick<
    CodexConfigExternalOverrides,
    'externalOpenAiBaseUrl' | 'externalChatgptBaseUrl' | 'externalModelProvider'
  >,
  options?: { includeModelProvider?: boolean },
): string[] {
  const args: string[] = [];
  if (options?.includeModelProvider !== false && overrides.externalModelProvider) {
    args.push('-c', 'model_provider="openai"');
  }
  if (overrides.externalOpenAiBaseUrl) {
    args.push('-c', `openai_base_url=${JSON.stringify(CODEX_OAUTH_UPSTREAM)}`);
  }
  if (overrides.externalChatgptBaseUrl) {
    args.push('-c', `chatgpt_base_url=${JSON.stringify(CODEX_OFFICIAL_CHATGPT_BASE_URL)}`);
  }
  return args;
}

export function isRoutePrefixedThirdPartyModelId(modelId: string): boolean {
  const slash = modelId.indexOf('/');
  if (slash <= 0) return false;
  const prefix = modelId.slice(0, slash).toLowerCase();
  return prefix !== 'openai' && prefix !== 'chatgpt';
}

export function filterOfficialOpenAiCodexModels<T extends { id: string }>(
  models: readonly T[],
): { models: T[]; rejectedCount: number } {
  const filtered: T[] = [];
  let rejectedCount = 0;
  for (const model of models) {
    if (isRoutePrefixedThirdPartyModelId(model.id)) {
      rejectedCount += 1;
      continue;
    }
    filtered.push(model);
  }
  return { models: filtered, rejectedCount };
}

function setBoundedMap<K, V>(map: Map<K, V>, key: K, value: V): void {
  if (map.size >= MAX_DIAGNOSTIC_KEYS && !map.has(key)) {
    const oldest = map.keys().next().value;
    if (oldest !== undefined) map.delete(oldest);
  }
  map.set(key, value);
}

export function reportCodexExternalConfigOverrideOnce(
  scope: string,
  codexHome: string,
  overrides: CodexConfigExternalOverrides,
  warn: (message: string, fields: Record<string, unknown>) => void,
): void {
  const key = `${scope}:${path.resolve(codexHome)}`;
  if (!overrides.hasExternalOverride) {
    reportedExternalOverrideByKey.delete(key);
    return;
  }
  const signature = [
    overrides.externalOpenAiBaseUrl ? 'base' : '',
    overrides.externalChatgptBaseUrl ? 'chatgpt' : '',
    overrides.externalModelCatalog ? 'catalog' : '',
    overrides.externalModelProvider ? 'provider' : '',
    overrides.hasProfileOverride ? 'profile' : '',
  ].join('|');
  if (reportedExternalOverrideByKey.get(key) === signature) return;
  setBoundedMap(reportedExternalOverrideByKey, key, signature);
  warn('Ignoring external overrides in Codex config.toml for built-in OpenAI connection', {
    code: CODEX_EXTERNAL_CONFIG_OVERRIDE_CODE,
    scope,
    externalOpenAiBaseUrl: overrides.externalOpenAiBaseUrl,
    externalChatgptBaseUrl: overrides.externalChatgptBaseUrl,
    externalModelCatalog: overrides.externalModelCatalog,
    externalModelProvider: overrides.externalModelProvider,
    hasProfileOverride: overrides.hasProfileOverride,
  });
}

export function reportCodexNonOfficialModelsFilteredOnce(
  scope: string,
  rejectedCount: number,
  warn: (message: string, fields: Record<string, unknown>) => void,
): void {
  if (rejectedCount <= 0) {
    reportedFilteredModelsByScope.delete(scope);
    return;
  }
  if (reportedFilteredModelsByScope.get(scope) === rejectedCount) return;
  setBoundedMap(reportedFilteredModelsByScope, scope, rejectedCount);
  warn('Filtered route-prefixed third-party model slugs from built-in OpenAI Codex catalog', {
    code: CODEX_NON_OFFICIAL_MODEL_SLUG_CODE,
    scope,
    rejectedCount,
  });
}

export function resetCodexConfigIsolationDiagnosticsForTest(): void {
  reportedExternalOverrideByKey.clear();
  reportedFilteredModelsByScope.clear();
  reportedConfigDiagnosticsByKey.clear();
}
