import { execFile, spawn } from 'node:child_process';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { trimTrailingSlashes } from '@cindy/anthropic-compat-proxy';
import { modelWithInterface, PI_REASONING_EFFORTS } from '@cindy/model-providers';
import type { Catalog, CustomProviderConfig, PiModelApi, PiReasoningEffort } from '@cindy/model-providers';
import { PiNativeProviderProxyNotReadyError, type ModelDescriptor } from '@cindy/maker-core';
import type { PiNativeApi, PiNativeModelSpec, PiNativeProviderSpec, PiNativeProvidersResult } from '@cindy/maker-core';

import { buildPiNativeProvidersFromConfigs, officialPiModels, PI_NATIVE_APIS, piSubscriptionHeaders, PI_PROVIDER_HEADER, catalogThinkingLevelMap, catalogCostForPiNative, type PiBundledModelCatalog, type PiBundledModelInfo } from './pi-native-catalog.js';
import { sessionModelInterface } from './session-model-interface.js';
import { matchManagedByokDeltaEndpoint, readManagedByokDeltaCredential } from './byokRequestDeltaCore.js';
import { guestProviderRouteForSession } from './guest-provider-route-store.js';
import { mergeByokNativeConfigs } from '../model-access/byokProvider.js';
import { isXaiSubscriptionProviderId } from './subscription-account-kind.js';
import { MANAGED_OLLAMA_PROVIDER_ID } from '../../shared/localModelRuntime.js';
import { MANAGED_LLAMACPP_PROVIDER_ID } from '../../shared/llamaCpp.js';
import { createLogger } from '../logger.js';
import {
  getLocalCatalogOverridesSnapshot,
  resolveXdPiGatewayHintApi,
  resolveXdPiGatewayServerApi,
} from './active-catalog.js';
import {
  resolveBundledPiGatewayCatalogIdentity,
  resolveBundledPiGatewayModelProfile,
} from './pi-gateway-model-catalog.js';
import { isExclusiveXaiModelId } from '../../shared/subscriptionModels.js';
import { PI_GOOGLE_AI_ULTRA_PROVIDER } from '../../shared/piGoogleAiUltra.js';
import type { PiBundledGoogleAiUltraModel } from './pi-google-ai-ultra-catalog.js';
import { resolvePiRuntimeModelDescriptor } from './catalog-to-descriptors.js';

const log = createLogger('pi-host');

const PI_API_KEY_ENV = 'CINDY_PI_API_KEY';
const PI_XAI_PROXY_API_KEY_ENV = 'CINDY_PI_XAI_PROXY_API_KEY';
const PI_SESSION_ID_ENV = 'CINDY_PI_SESSION_ID';
const PI_SESSION_TOKEN_ENV = 'CINDY_PI_SESSION_TOKEN';
const PI_PROVIDER_AUTH_PLACEHOLDER_KEY = 'cindy-pi-provider-auth-placeholder';
const PI_OPENAI_PROXY_KEY_ENV = 'CINDY_PI_OPENAI_PROXY_KEY';

export type PiListedModelIds = ReadonlyMap<string, ReadonlySet<string>>;

const piBundledModelsByBinary = new Map<string, Promise<PiBundledModelCatalog | null>>();
const resolvedPiBundledModelsByBinary = new Map<string, PiBundledModelCatalog>();
const listedIdsByCatalog = new WeakMap<PiBundledModelCatalog, PiListedModelIds>();
const googleAiUltraModelsByCatalog = new WeakMap<
  PiBundledModelCatalog,
  readonly PiBundledGoogleAiUltraModel[]
>();
let latestPiBundledModelCatalog: PiBundledModelCatalog | null = null;

export function listedPiModelIds(
  catalog: PiBundledModelCatalog | undefined,
): PiListedModelIds | undefined {
  return catalog ? listedIdsByCatalog.get(catalog) : undefined;
}

export function getCachedPiGoogleAiUltraModels(
  binaryPath: string | null | undefined,
): readonly PiBundledGoogleAiUltraModel[] | undefined {
  if (!binaryPath) return undefined;
  const catalog = resolvedPiBundledModelsByBinary.get(binaryPath);
  return catalog ? googleAiUltraModelsByCatalog.get(catalog) : undefined;
}

export async function readPiGoogleAiUltraModels(
  binaryPath: string,
  options: { cachedOnly?: boolean } = {},
): Promise<readonly PiBundledGoogleAiUltraModel[] | undefined> {
  const catalog = await readPiBundledModels(binaryPath, options);
  return catalog ? googleAiUltraModelsByCatalog.get(catalog) : undefined;
}


function piOpenaiProxyPlaceholderJwt(providerId = 'openai'): string {
  const encode = (value: unknown): string =>
    Buffer.from(JSON.stringify(value)).toString('base64url');
  return `${encode({ alg: 'none', typ: 'JWT' })}.${encode({
    'https://api.openai.com/auth': { chatgpt_account_id: providerId === 'openai' ? 'cindy-pi-proxy' : `cindy-pi-proxy:${providerId}` },
  })}.`;
}

function appendEndpointPath(endpoint: string, suffix: string): string {
  const url = new URL(endpoint);
  const normalizedSuffix = `/${suffix.replace(/^\/+/, '').replace(/\/+$/, '')}`;
  const pathname = url.pathname.replace(/\/+$/, '');
  if (!pathname.endsWith(normalizedSuffix)) {
    url.pathname = `${pathname}${normalizedSuffix}`;
  }
  return url.toString().replace(/\/$/, '');
}


export function parsePiListModels(stdout: string): ReadonlyMap<string, ReadonlySet<string>> {
  const byProvider = new Map<string, Set<string>>();
  for (const line of stdout.split(/\r?\n/)) {
    const [providerId, modelId] = line.trim().split(/\s+/);
    if (!providerId || !modelId || providerId === 'provider') continue;
    const models = byProvider.get(providerId) ?? new Set<string>();
    models.add(modelId);
    byProvider.set(providerId, models);
  }
  return byProvider;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function parsePiBundledModel(value: unknown): PiBundledModelInfo | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' ||
    typeof value.provider !== 'string' ||
    typeof value.api !== 'string' ||
    !PI_NATIVE_APIS.has(value.api as PiNativeApi)
  )
    return null;
  const thinkingLevelMap = isRecord(value.thinkingLevelMap)
    ? Object.fromEntries(
        Object.entries(value.thinkingLevelMap).filter(
          (entry): entry is [string, string | null] =>
            entry[1] === null || typeof entry[1] === 'string',
        ),
      )
    : undefined;
  const input = Array.isArray(value.input)
    ? value.input.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image')
    : [];
  const rawCost = isRecord(value.cost) ? value.cost : null;
  const cost =
    rawCost &&
    ['input', 'output', 'cacheRead', 'cacheWrite'].every((key) => typeof rawCost[key] === 'number')
      ? {
          input: rawCost.input as number,
          output: rawCost.output as number,
          cacheRead: rawCost.cacheRead as number,
          cacheWrite: rawCost.cacheWrite as number,
        }
      : undefined;
  const headers = isRecord(value.headers)
    ? Object.fromEntries(
        Object.entries(value.headers).filter(
          (entry): entry is [string, string] => typeof entry[1] === 'string',
        ),
      )
    : undefined;
  return {
    id: value.id,
    api: value.api as PiNativeApi,
    ...(typeof value.baseUrl === 'string' && value.baseUrl.length > 0
      ? { baseUrl: value.baseUrl }
      : {}),
    name: typeof value.name === 'string' ? value.name : value.id,
    reasoning: value.reasoning === true,
    ...(thinkingLevelMap && Object.keys(thinkingLevelMap).length > 0 ? { thinkingLevelMap } : {}),
    input: Array.isArray(value.input) ? input : ['text', 'image'],
    contextWindow:
      typeof value.contextWindow === 'number' && value.contextWindow > 0
        ? value.contextWindow
        : 128_000,
    maxTokens:
      typeof value.maxTokens === 'number' && value.maxTokens > 0 ? value.maxTokens : 16_000,
    ...(cost ? { cost } : {}),
    ...(headers && Object.keys(headers).length > 0 ? { headers } : {}),
    ...(isRecord(value.compat) ? { compat: structuredClone(value.compat) } : {}),
    ...(isRecord(value.samplingParams)
      ? { samplingParams: structuredClone(value.samplingParams) }
      : {}),
  };
}

export function parsePiBundledGoogleAiUltraModel(value: unknown): PiBundledGoogleAiUltraModel | null {
  if (!isRecord(value)) return null;
  if (
    typeof value.id !== 'string' ||
    value.id.length === 0 ||
    value.provider !== PI_GOOGLE_AI_ULTRA_PROVIDER ||
    value.api !== 'google-interactions'
  )
    return null;
  const thinkingLevelMap = isRecord(value.thinkingLevelMap)
    ? Object.fromEntries(
        Object.entries(value.thinkingLevelMap).filter(
          (entry): entry is [string, string | null] =>
            entry[1] === null || typeof entry[1] === 'string',
        ),
      )
    : undefined;
  const input = Array.isArray(value.input)
    ? value.input.filter((item): item is 'text' | 'image' => item === 'text' || item === 'image')
    : [];
  return {
    id: value.id,
    name: typeof value.name === 'string' && value.name.length > 0 ? value.name : value.id,
    reasoning: value.reasoning === true,
    ...(thinkingLevelMap && Object.keys(thinkingLevelMap).length > 0 ? { thinkingLevelMap } : {}),
    input: input.length > 0 ? input : ['text', 'image'],
    contextWindow:
      typeof value.contextWindow === 'number' && value.contextWindow > 0
        ? value.contextWindow
        : 1_048_576,
    maxTokens:
      typeof value.maxTokens === 'number' && value.maxTokens > 0 ? value.maxTokens : 65_536,
  };
}

async function readPiAvailableModels(
  binaryPath: string,
  configDir: string,
  childEnv: NodeJS.ProcessEnv,
  initialProvider: string,
  initialModel: string,
): Promise<PiBundledModelCatalog> {
  const child = spawn(
    binaryPath,
    [
      '--mode',
      'rpc',
      '--provider',
      initialProvider,
      '--model',
      initialModel,
      '--no-session',
      '--no-extensions',
      '--no-skills',
      '--no-prompt-templates',
      '--no-themes',
    ],
    {
      cwd: configDir,
      env: childEnv,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    },
  );
  return new Promise<PiBundledModelCatalog>((resolve, reject) => {
    let settled = false;
    let buffered = '';
    const timer = setTimeout(() => finish(new Error('PI catalog RPC timed out')), 5_000);
    const finish = (error: Error | null, catalog?: PiBundledModelCatalog): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.stdin.end();
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      if (error) reject(error);
      else resolve(catalog ?? new Map());
    };
    child.once('error', (error) => finish(error));
    child.once('exit', (code, signal) => {
      if (!settled)
        finish(new Error(`PI catalog RPC exited before response (${code ?? signal ?? 'unknown'})`));
    });
    child.stdout.on('data', (chunk: Buffer) => {
      buffered += chunk.toString('utf8');
      if (buffered.length > 8 * 1024 * 1024) {
        finish(new Error('PI catalog RPC output exceeded limit'));
        return;
      }
      let newline = buffered.indexOf('\n');
      while (newline >= 0) {
        const line = buffered.slice(0, newline).trim();
        buffered = buffered.slice(newline + 1);
        newline = buffered.indexOf('\n');
        if (!line) continue;
        let message: unknown;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          !isRecord(message) ||
          message.type !== 'response' ||
          message.command !== 'get_available_models' ||
          message.success !== true ||
          !isRecord(message.data) ||
          !Array.isArray(message.data.models)
        )
          continue;
        const catalog = new Map<string, Map<string, PiBundledModelInfo>>();
        const ultraModels: PiBundledGoogleAiUltraModel[] = [];
        const seenUltraIds = new Set<string>();
        for (const rawModel of message.data.models) {
          if (!isRecord(rawModel) || typeof rawModel.provider !== 'string') continue;
          if (rawModel.provider === PI_GOOGLE_AI_ULTRA_PROVIDER) {
            const ultraModel = parsePiBundledGoogleAiUltraModel(rawModel);
            if (ultraModel && !seenUltraIds.has(ultraModel.id)) {
              seenUltraIds.add(ultraModel.id);
              ultraModels.push(ultraModel);
            }
            continue;
          }
          const model = parsePiBundledModel(rawModel);
          if (!model) continue;
          const providerModels = catalog.get(rawModel.provider) ?? new Map();
          providerModels.set(model.id, model);
          catalog.set(rawModel.provider, providerModels);
        }
        if (ultraModels.length > 0) {
          googleAiUltraModelsByCatalog.set(catalog, ultraModels);
        }
        finish(null, catalog);
        return;
      }
    });
    child.stdin.write(`${JSON.stringify({ type: 'get_available_models' })}\n`, (error) => {
      if (error) finish(error);
    });
  });
}

async function readPiCatalogProbeEnv(binaryPath: string): Promise<Record<string, string>> {
  try {
    const providersDoc = await fsp.readFile(
      path.join(path.dirname(binaryPath), 'docs', 'providers.md'),
      'utf8',
    );
    const env: Record<string, string> = {};
    for (const line of providersDoc.split(/\r?\n/)) {
      const cells = line.split('|');
      if (cells.length < 4) continue;
      for (const match of cells[2]!.matchAll(/`([A-Z][A-Z0-9_]+)`/g)) {
        env[match[1]!] = 'cindy-pi-catalog-probe';
      }
    }
    return env;
  } catch {
    return {};
  }
}

export async function readPiBundledModels(
  binaryPath: string,
  options: { cachedOnly?: boolean } = {},
): Promise<PiBundledModelCatalog | null> {
  const cached = piBundledModelsByBinary.get(binaryPath);
  if (cached) {
    const catalog = await cached;
    if (catalog) resolvedPiBundledModelsByBinary.set(binaryPath, catalog);
    latestPiBundledModelCatalog = catalog;
    if (catalog === null) {
      piBundledModelsByBinary.delete(binaryPath);
      resolvedPiBundledModelsByBinary.delete(binaryPath);
    }
    return catalog;
  }
  if (options.cachedOnly) return null;
  const pending = (async () => {
    let configDir: string | undefined;
    try {
      configDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-pi-catalog-'));
      await fsp.writeFile(
        path.join(configDir, 'models.json'),
        JSON.stringify({
          providers: {
            anthropic: {
              baseUrl: 'http://127.0.0.1:1',
              apiKey: 'cindy-pi-catalog-probe',
            },
            'openai-codex': {
              baseUrl: 'http://127.0.0.1:1',
              apiKey: piOpenaiProxyPlaceholderJwt(),
            },
            xai: {
              baseUrl: 'http://127.0.0.1:1/v1',
              apiKey: 'cindy-pi-catalog-probe',
            },
          },
        }),
      );
      await fsp.writeFile(
        path.join(configDir, 'auth.json'),
        JSON.stringify({
          [PI_GOOGLE_AI_ULTRA_PROVIDER]: {
            type: 'oauth',
            access: 'cindy-pi-catalog-probe',
            refresh: 'cindy-pi-catalog-probe',
            expires: 4_102_444_800_000,
          },
        }),
      );
      const childEnv: NodeJS.ProcessEnv = {
        ...(await readPiCatalogProbeEnv(binaryPath)),
        PI_CODING_AGENT_DIR: configDir,
        PI_OFFLINE: '1',
      };
      for (const name of ['PATH', 'TMPDIR', 'TEMP', 'TMP', 'SystemRoot', 'WINDIR', 'PATHEXT']) {
        if (process.env[name]) childEnv[name] = process.env[name];
      }
      const stdout = await new Promise<string>((resolve, reject) => {
        execFile(
          binaryPath,
          ['--list-models'],
          {
            encoding: 'utf8',
            env: childEnv,
            maxBuffer: 1024 * 1024,
            timeout: 5_000,
            windowsHide: true,
          },
          (error, output) => (error ? reject(error) : resolve(output)),
        );
      });
      const listed = parsePiListModels(stdout);
      const preferredProviders = ['openai-codex', 'xai', 'anthropic'];
      const initialProvider = preferredProviders.find((providerId) => listed.get(providerId)?.size);
      const initialModel = initialProvider ? [...listed.get(initialProvider)!][0] : undefined;
      if (!initialProvider || !initialModel) return null;
      const catalog = await readPiAvailableModels(
        binaryPath,
        configDir,
        childEnv,
        initialProvider,
        initialModel,
      );
      if (catalog.size === 0) return null;
      listedIdsByCatalog.set(catalog, listed);
      return catalog;
    } catch (err) {
      log.warn(
        'readPiBundledModels: PI catalog probe failed; using daily PI annotations without bundled baseline',
        {
          message: err instanceof Error ? err.message : String(err),
        },
      );
      return null;
    } finally {
      if (configDir) {
        await fsp.rm(configDir, { recursive: true, force: true }).catch(() => undefined);
      }
    }
  })();
  piBundledModelsByBinary.set(binaryPath, pending);
  const catalog = await pending;
  if (catalog) resolvedPiBundledModelsByBinary.set(binaryPath, catalog);
  latestPiBundledModelCatalog = catalog;
  if (catalog === null) {
    piBundledModelsByBinary.delete(binaryPath);
    resolvedPiBundledModelsByBinary.delete(binaryPath);
  }
  return catalog;
}


export interface PiSubscriptionConnectionPorts {
  getActiveCatalog: () => Catalog;
  hasGrokOAuthLogin: (providerId?: string) => boolean;
  codexAccountState: (providerId: string) => { authenticated: boolean };
  hasCodexOAuthLoginReadOnly: () => boolean;
  hasConnectedSubscriptionPool?: (
    providerId: string,
    options?: { includeBoundAccounts?: boolean },
  ) => boolean;
  onReadFailure?: (providerId: string, error: unknown) => void;
}

export function createPiSubscriptionConnectionReader(
  ports: PiSubscriptionConnectionPorts,
): (providerId: string) => boolean {
  const {
    getActiveCatalog,
    hasGrokOAuthLogin,
    codexAccountState,
    hasCodexOAuthLoginReadOnly,
    hasConnectedSubscriptionPool,
    onReadFailure,
  } = ports;
  return (providerId: string): boolean => {
    try {
      const account = getActiveCatalog().providers.find((provider) => provider.id === providerId);
      const native = account?.auth.native;
      if (native === 'xai' || providerId === 'xai') return hasGrokOAuthLogin(providerId);
      if (native === 'codex') return codexAccountState(providerId).authenticated;
      if (account?.subscriptionPool === 'openai') {
        return Boolean(hasConnectedSubscriptionPool?.(providerId, { includeBoundAccounts: true }));
      }
      if (providerId === 'openai') {
        return hasCodexOAuthLoginReadOnly()
          || Boolean(hasConnectedSubscriptionPool?.('openai', { includeBoundAccounts: true }));
      }
    } catch (error) {
      onReadFailure?.(providerId, error);
    }
    return true;
  };
}

export function buildPiSubscriptionNativeProviders(
  catalog: Catalog,
  endpoint: string,
  bundledModelsByProvider?: PiBundledModelCatalog,
  listedModelIdsByProvider?: PiListedModelIds,
  retainedOpenAiModel?: ModelDescriptor | null,
  retainedProviderId = 'openai',
): PiNativeProvidersResult {
  const providers: PiNativeProviderSpec[] = [];
  const officialXaiById = new Map(
    (officialPiModels('xai') ?? []).map((model) => [model.id, model]),
  );
  const officialOpenAiById = new Map(
    (officialPiModels('openai-codex') ?? []).map((model) => [model.id, model]),
  );
  const env: Record<string, string> = {
    [PI_OPENAI_PROXY_KEY_ENV]: piOpenaiProxyPlaceholderJwt(),
    [PI_XAI_PROXY_API_KEY_ENV]: PI_PROVIDER_AUTH_PLACEHOLDER_KEY,
  };
  const add = (
    sourceProviderId: 'openai' | 'xai',
    piProviderId: string,
    name: string,
    baseUrl: string,
    stripPrefix?: string,
  ): void => {
    const source = catalog.providers.find((provider) => provider.id === sourceProviderId);
    const models = [...(source?.models.pi ?? [])];
    if (
      sourceProviderId === 'openai' &&
      retainedProviderId === 'openai' &&
      retainedOpenAiModel?.id.startsWith('chatgpt/') &&
      !models.some((model) => model.id === retainedOpenAiModel.id)
    ) {
      models.push({
        id: retainedOpenAiModel.id,
        name: retainedOpenAiModel.displayName,
        contextWindow: retainedOpenAiModel.contextWindow,
        ...(retainedOpenAiModel.maxOutputTokens !== undefined
          ? { maxOutput: retainedOpenAiModel.maxOutputTokens }
          : {}),
        efforts: [...retainedOpenAiModel.efforts],
        defaultEffort: retainedOpenAiModel.defaultEffort,
        ...(retainedOpenAiModel.supportsFastMode !== undefined
          ? { supportsFastMode: retainedOpenAiModel.supportsFastMode }
          : {}),
        status: 'retired',
        defaultEnabled: false,
      });
    }
    if (models.length === 0) return;
    const modelIdAliases = Object.fromEntries(
      models.flatMap((model) => {
        const wireId =
          stripPrefix && model.id.startsWith(stripPrefix)
            ? model.id.slice(stripPrefix.length)
            : model.id;
        const namespaced = sourceProviderId === 'xai' && !model.id.startsWith('xai/')
          ? `xai/${wireId}`
          : undefined;
        return [
          [model.id, model.id],
          ...(wireId !== model.id ? [[wireId, model.id] as const] : []),
          ...(namespaced && namespaced !== model.id
            ? [[namespaced, model.id] as const]
            : []),
        ];
      }),
    );
    if (sourceProviderId === 'openai') {
      for (const model of models) {
        if (!model.id.includes('/')) modelIdAliases[`chatgpt/${model.id}`] ??= model.id;
      }
    }
    providers.push({
      id: piProviderId,
      sourceProviderId,
      name,
      baseUrl,
      inheritModels: true,
      ...(sourceProviderId === 'openai' ? { apiKeyEnvVar: PI_OPENAI_PROXY_KEY_ENV } : {}),
      ...(sourceProviderId === 'xai' ? { apiKeyEnvVar: PI_XAI_PROXY_API_KEY_ENV } : {}),
      modelIdAliases,
      headers: piSubscriptionHeaders(sourceProviderId),
      models: models.map((model) => {
        const wireId =
          stripPrefix && model.id.startsWith(stripPrefix)
            ? model.id.slice(stripPrefix.length)
            : model.id;
        const bundledModels = bundledModelsByProvider?.get(piProviderId);
        const bundledModel = bundledModels?.get(wireId);
        const contextProfileTemplate =
          sourceProviderId === 'openai' && wireId.endsWith('[1m]')
            ? bundledModels?.get(wireId.slice(0, -'[1m]'.length))
            : undefined;
        const officialModel = sourceProviderId === 'openai'
          ? officialOpenAiById.get(wireId)
          : sourceProviderId === 'xai' ? officialXaiById.get(wireId) : undefined;
        const api = sourceProviderId === 'openai'
          ? 'openai-codex-responses' as const
          : model.piApi ?? bundledModel?.api ?? officialModel?.api;
        const template = [bundledModel, contextProfileTemplate, officialModel]
          .find((candidate) => candidate?.api === api);
        const correction = sourceProviderId === 'xai'
          ? xaiOfficialCapabilityCorrection(bundledModel, officialModel)
          : null;
        const officialThinking = sourceProviderId === 'xai' && officialModel?.api === api
          ? officialXaiThinkingSpec(officialModel) : null;
        const compatibleCorrection = correction?.api === api ? correction : null;
        const thinking = compatibleCorrection?.thinkingLevelMap
          ?? officialThinking?.thinkingLevelMap ?? template?.thinkingLevelMap;
        const compat = compatibleCorrection?.compat ?? officialThinking?.compat ?? template?.compat;
        const cost = catalogCostForPiNative(model.cost) ?? template?.cost;
        const listedIds = listedModelIdsByProvider?.get(piProviderId)
          ?? listedPiModelIds(bundledModelsByProvider)?.get(piProviderId);
        const catalogAddition = !bundledModel && (
          sourceProviderId === 'openai'
          || (sourceProviderId === 'xai' && listedIds != null && !listedIds.has(wireId)
            && wireId === 'grok-4.6')
        );
        return {
          id: model.id,
          wireId,
          ...(api ? { api } : {}),
          ...(catalogAddition && api ? { catalogAddition: true } : {}),
          name: model.name,
          contextWindow: model.contextWindow,
          ...(model.maxOutput !== undefined || template?.maxTokens !== undefined
            ? { maxTokens: model.maxOutput ?? template?.maxTokens } : {}),
          reasoning: model.efforts.length > 0,
          input: model.supportsImageInput === undefined
            ? [...(template?.input ?? ['text', 'image'])]
            : model.supportsImageInput ? ['text', 'image'] : ['text'],
          thinkingLevelMap: catalogThinkingLevelMap(model.efforts, thinking),
          ...(cost ? { cost: { ...cost } } : {}),
          ...(template?.headers ? { headers: { ...template.headers } } : {}),
          ...(compat ? { compat: structuredClone(compat) } : {}),
          ...(template?.samplingParams
            ? { samplingParams: structuredClone(template.samplingParams) } : {}),
        };

      }),
    });
  };
  add('openai', 'openai-codex', 'OpenAI (ChatGPT)', endpoint, 'chatgpt/');
  add('xai', 'xai', 'xAI (SuperGrok)', appendEndpointPath(endpoint, 'v1'), 'xai/');
  for (const account of catalog.providers.filter((provider) => provider.subscriptionPool === 'openai'
    || (provider.auth.native && provider.auth.native !== 'claude'))) {
    const brand = account.auth.native === 'xai' ? 'xai' : 'openai';
    const api = brand === 'xai' ? 'openai-responses' as const : 'openai-codex-responses' as const;
    const accountCatalog = {
      ...catalog,
      providers: [{ ...account, id: brand, subscriptionPool: undefined, auth: { method: 'oauth' as const } }],
    };
    const projected = buildPiSubscriptionNativeProviders(
      accountCatalog, endpoint, bundledModelsByProvider, listedModelIdsByProvider,
      retainedProviderId === account.id ? retainedOpenAiModel : null,
    ).providers.find((provider) => provider.sourceProviderId === brand);
    if (!projected) continue;
    const openaiKeyEnv = brand === 'openai'
      ? `CINDY_PI_KEY_OPENAI_PROXY_${Buffer.from(account.id).toString('hex').toUpperCase()}` : undefined;
    if (openaiKeyEnv) env[openaiKeyEnv] = piOpenaiProxyPlaceholderJwt(account.id);
    providers.push({
      ...projected,
      ...(openaiKeyEnv ? { apiKeyEnvVar: openaiKeyEnv } : {}),
      id: `${brand === 'openai' ? 'openai-codex' : brand}-${account.id}`,
      sourceProviderId: account.id,
      name: account.name,
      inheritModels: false,
      api,
      headers: piSubscriptionHeaders(account.id),
      models: projected.models.map((model) => ({
        ...model,
        api: model.api ?? api,
        input: model.input ?? ['text', 'image'],
      })),
    });
  }
  return { providers, env };
}
export const PI_XAI_COMPAT_FORWARD_PORT = 47989;

const PI_OAUTH_SUBSCRIPTION_PROVIDERS = new Set(['openai']);
const PI_BUNDLED_RESERVED_PROVIDER_IDS = ['anthropic', 'openai-codex', 'xai'] as const;

export function resolvePiBundledApiByModelId(
  catalog: PiBundledModelCatalog | undefined,
  modelId: string,
): PiNativeApi | undefined {
  let resolved: PiNativeApi | undefined;
  for (const models of catalog?.values() ?? []) {
    const model = models.get(modelId);
    if (!model) continue;
    if (resolved !== undefined && resolved !== model.api) return undefined;
    resolved = model.api;
  }
  return resolved;
}






export function piNativeModelId(providerId: string, model: string): string {
  return providerId === 'xai' && model.startsWith('xai/') ? model.slice('xai/'.length) : model;
}

function reasoningCompatEnabled(compat: Record<string, unknown> | undefined): boolean {
  return compat?.supportsReasoningEffort !== false;
}

function thinkingMapsDiffer(
  left: PiNativeModelSpec['thinkingLevelMap'] | undefined,
  right: PiNativeModelSpec['thinkingLevelMap'] | undefined,
): boolean {
  return PI_REASONING_EFFORTS.some((level) => (left?.[level] ?? null) !== (right?.[level] ?? null));
}

function officialXaiThinkingSpec(
  official: PiNativeModelSpec | undefined,
): Pick<PiNativeModelSpec, 'reasoning' | 'thinkingLevelMap' | 'compat'> | null {
  if (!official?.thinkingLevelMap) return null;
  return {
    reasoning: official.reasoning !== false,
    thinkingLevelMap: Object.fromEntries(
      PI_REASONING_EFFORTS.map((level) => [level, official.thinkingLevelMap?.[level] ?? null]),
    ),
    compat: {
      ...(official.compat ?? {}),
      supportsReasoningEffort: reasoningCompatEnabled(official.compat),
    },
  };
}

function xaiOfficialCapabilityCorrection(
  bundled: PiBundledModelInfo | undefined,
  official: PiNativeModelSpec | undefined,
): Pick<PiNativeModelSpec, 'api' | 'reasoning' | 'thinkingLevelMap' | 'compat'> | null {
  if (!bundled || !official?.thinkingLevelMap) return null;
  const mapDiffers = thinkingMapsDiffer(bundled.thinkingLevelMap, official.thinkingLevelMap);
  const compatDiffers =
    reasoningCompatEnabled(bundled.compat) !== reasoningCompatEnabled(official.compat);
  if (!mapDiffers && !compatDiffers) return null;
  return {
    api: bundled.api,
    reasoning: official.reasoning !== false,
    thinkingLevelMap: Object.fromEntries(
      PI_REASONING_EFFORTS.map((level) => [level, official.thinkingLevelMap?.[level] ?? null]),
    ),
    compat: {
      ...(bundled.compat ?? {}),
      ...(official.compat ?? {}),
      supportsReasoningEffort: reasoningCompatEnabled(official.compat),
    },
  };
}

const GATEWAY_UNSUPPORTED_ANTHROPIC_COMPAT: readonly string[] = [
  'supportsStrictTools',
  'supportsMidConvoToolChanges',
  'supportsMidConvoEffort',
];

export function pruneAnthropicCompatForGateway(
  compat: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
  if (!compat) return compat;
  const unsupported = GATEWAY_UNSUPPORTED_ANTHROPIC_COMPAT;
  if (!unsupported.some((key) => key in compat)) return compat;
  const next = { ...compat };
  for (const key of unsupported) delete next[key];
  return next;
}




function configuredPiModel(model: {
  id: string;
  name?: string;
  contextWindow?: number;
  supportsImageInput?: boolean;
  reasoning?: boolean;
  reasoningEfforts?: PiReasoningEffort[];
}): PiNativeModelSpec {
  const supportedEfforts = new Set(model.reasoningEfforts ?? []);
  return {
    id: model.id,
    name: model.name,
    contextWindow: model.contextWindow,
    ...(model.supportsImageInput === true
      ? { input: ['text', 'image'] as Array<'text' | 'image'> }
      : {}),
    ...(model.reasoning === true
      ? {
          reasoning: true,
          thinkingLevelMap: Object.fromEntries(
            PI_REASONING_EFFORTS.map((effort) => [
              effort,
              supportedEfforts.has(effort) ? effort : null,
            ]),
          ),
        }
      : {}),
  };
}


export function mergePiNativeProviderResults(
  subscriptions: PiNativeProvidersResult,
  custom: PiNativeProvidersResult,
  onNamespace?: (sourceProviderId: string, runtimeProviderId: string) => void,
): PiNativeProvidersResult {
  const occupiedIds = new Set([
    ...subscriptions.providers.map((provider) => provider.id),
    ...custom.providers.map((provider) => provider.id),
  ]);
  const runtimeIds = new Set<string>([
    ...PI_BUNDLED_RESERVED_PROVIDER_IDS,
    ...subscriptions.providers.map((provider) => provider.id),
  ]);
  const customProviders = custom.providers.map((provider) => {
    if (!runtimeIds.has(provider.id)) {
      runtimeIds.add(provider.id);
      return provider;
    }

    const sourceProviderId = provider.sourceProviderId ?? provider.id;
    const baseRuntimeId = `cindy-byom-${sourceProviderId}`;
    let runtimeProviderId = baseRuntimeId;
    for (let suffix = 2; occupiedIds.has(runtimeProviderId); suffix += 1) {
      runtimeProviderId = `${baseRuntimeId}-${suffix}`;
    }
    occupiedIds.add(runtimeProviderId);
    runtimeIds.add(runtimeProviderId);
    onNamespace?.(sourceProviderId, runtimeProviderId);
    return {
      ...provider,
      id: runtimeProviderId,
      sourceProviderId,
    };
  });

  return {
    providers: [...subscriptions.providers, ...customProviders],
    env: { ...subscriptions.env, ...custom.env },
  };
}


function isPiGatewayModelApi(api: PiBundledModelInfo['api']): api is PiModelApi {
  return (
    api === 'anthropic-messages' ||
    api === 'openai-responses' ||
    api === 'openai-completions' ||
    api === 'google-generative-ai'
  );
}

function resolveProbedPiGatewayModel(
  modelId: string,
  runtimeBinaryPath?: string,
): PiBundledModelInfo | undefined {
  const catalog = runtimeBinaryPath
    ? resolvedPiBundledModelsByBinary.get(runtimeBinaryPath)
    : latestPiBundledModelCatalog;
  const normalized = modelId.replace(/\[1m\]$/, '');
  const identity = resolveBundledPiGatewayCatalogIdentity(normalized);
  if (identity) {
    const matched = catalog?.get(identity.provider)?.get(identity.modelId);
    if (matched) return matched;
  }
  const slash = normalized.indexOf('/');
  if (slash <= 0) return undefined;
  return catalog
    ?.get(normalized.slice(0, slash))
    ?.get(normalized.slice(slash + 1));
}

export function resolvePiCindyGatewayModelApi(
  _selectedProviderId: string | null | undefined,
  modelId: string,
  context?: { remote: boolean; runtimeBinaryPath?: string },
): PiModelApi | null | undefined {
  const gatewayApi = resolveXdPiGatewayHintApi(modelId);
  if (gatewayApi === undefined) return undefined;
  const serverApi = resolveXdPiGatewayServerApi(modelId);
  if (serverApi !== undefined) return serverApi;
  if (context?.remote) return resolveBundledPiGatewayModelProfile(modelId)?.api ?? gatewayApi;
  const probed = resolveProbedPiGatewayModel(modelId, context?.runtimeBinaryPath);
  if (probed) return isPiGatewayModelApi(probed.api) ? probed.api : null;
  return resolveBundledPiGatewayModelProfile(modelId)?.api ?? gatewayApi;
}

const PI_GATEWAY_DEEPSEEK_REASONING_REPLAY_MODELS = new Set([
  'deepseek/deepseek-v4.1-flash',
  'deepseek/deepseek-flash',
  'deepseek/deepseek-v4-pro',
  'deepseek/deepseek-v4-flash-vision-exp',
  'deepseek/deepseek-v4-flash',
]);

export function resolvePiCindyGatewayModelSpec(
  _selectedProviderId: string | null | undefined,
  modelId: string,
  context?: { remote: boolean; runtimeBinaryPath?: string },
): Pick<
  PiNativeModelSpec,
  'api' | 'compat' | 'samplingParams' | 'thinkingLevelMap'
> | null | undefined {
  const api = resolvePiCindyGatewayModelApi(_selectedProviderId, modelId, context);
  if (api === undefined || api === null) return api;
  const bundled = resolveBundledPiGatewayModelProfile(modelId);
  const probed = context?.remote
    ? undefined
    : resolveProbedPiGatewayModel(modelId, context?.runtimeBinaryPath);
  const compatibleBundled = bundled?.api === api ? bundled : undefined;
  const compatibleProbed = probed?.api === api ? probed : undefined;
  let compat = compatibleProbed?.compat ?? compatibleBundled?.compat;
  if (
    api === 'openai-completions' &&
    PI_GATEWAY_DEEPSEEK_REASONING_REPLAY_MODELS.has(modelId) &&
    compat?.requiresReasoningContentOnAssistantMessages === undefined
  ) {
    compat = { ...compat, requiresReasoningContentOnAssistantMessages: true };
  }
  if (api === 'anthropic-messages') compat = pruneAnthropicCompatForGateway(compat);
  if (api === 'openai-completions' || api === 'anthropic-messages') {
    compat = { ...compat, sendSessionAffinityHeaders: true };
  }
  if (context?.remote) {
    return {
      api,
      ...(compat ? { compat: structuredClone(compat) } : {}),
      ...(bundled?.api === api && bundled.samplingParams
        ? { samplingParams: structuredClone(bundled.samplingParams) }
        : {}),
      ...(bundled?.api === api && bundled.thinkingLevelMap
        ? { thinkingLevelMap: { ...bundled.thinkingLevelMap } }
        : {}),
    };
  }
  return {
    api,
    ...(compat ? { compat: structuredClone(compat) } : {}),
    ...(compatibleProbed?.samplingParams ?? compatibleBundled?.samplingParams
      ? {
          samplingParams: structuredClone(
            compatibleProbed?.samplingParams ?? compatibleBundled?.samplingParams,
          ),
        }
      : {}),
    ...(compatibleProbed?.thinkingLevelMap ?? compatibleBundled?.thinkingLevelMap
      ? {
          thinkingLevelMap: {
            ...(compatibleProbed?.thinkingLevelMap ?? compatibleBundled?.thinkingLevelMap),
          },
        }
      : {}),
  };
}

function isLoopbackUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return (
      host === 'localhost' ||
      /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host) ||
      host === '::1' ||
      host === '[::1]'
    );
  } catch {
    return false;
  }
}

function routePiByokThroughProxy(result: PiNativeProvidersResult, proxyEndpoint: string): PiNativeProvidersResult {
  if (!isLoopbackUrl(proxyEndpoint)) return result;
  const base = trimTrailingSlashes(proxyEndpoint);
  const localBase = (api?: PiNativeApi) => {
    if (api === 'anthropic-messages') return base;
    if (api === 'openai-responses' || api === 'openai-completions') return `${base}/v1`;
  };
  const env = { ...result.env };
  const providers = result.providers.map(provider => {
    const id = provider.sourceProviderId ?? provider.id;
    const managed = readManagedByokDeltaCredential(id, 'pi');
    const keyVar = provider.apiKeyEnvVar;
    if (!managed || !keyVar || env[keyVar] !== managed.credential) return provider;
    const auth = { authorization: `Bearer ${managed.credential}` };
    const providerBase = localBase(provider.api);
    if (!providerBase || !matchManagedByokDeltaEndpoint(provider.baseUrl, auth, managed)) return provider;
    if (provider.models.some(model =>
      !localBase(model.api ?? provider.api) || !matchManagedByokDeltaEndpoint(model.baseUrl ?? provider.baseUrl, auth, managed))) return provider;
    env[keyVar] = PI_PROVIDER_AUTH_PLACEHOLDER_KEY;
    return {
      ...provider, baseUrl: providerBase, headers: { ...provider.headers, ...piSubscriptionHeaders(id) },
      models: provider.models.map(model => ({
        ...model, baseUrl: localBase(model.api ?? provider.api),
        cacheIdentityBaseUrl: model.cacheIdentityBaseUrl ?? model.baseUrl ?? provider.baseUrl,
      })),
    };
  });
  return { providers, env };
}

export interface PiNativeProviderPorts {
  getCatalog(): Catalog;
  getClaudeEndpoint(): string;
  isAnthropicCompatProxyHandleReady(): boolean;
  isRequestDeltaEnabled(): boolean;
  ensureAnthropicCompatProxyReady?(): Promise<void>;
  resolvePiBinaryPath(): string | null;
  isOpenAiSubscriptionProviderId(providerId?: string | null): boolean;
  hasGrokOAuthLogin(providerId?: string): boolean;
  listCustomProvidersWithSecureHeaders(): Promise<CustomProviderConfig[]>;
  readCustomProviderKey: Parameters<typeof buildPiNativeProvidersFromConfigs>[1];
  ensureSharedGlobalSkills(): Promise<void>;
  ensureManagedOllamaReadyForSession(input: { providerId: string; remoteHostId: string | null; userDataDir: string }): Promise<unknown>;
  readPiBundledModels: typeof readPiBundledModels;
  getUserDataDir(): string;
}

export function createPiNativeProviderResolver(ports: PiNativeProviderPorts) {
const {
  getCatalog,
  getClaudeEndpoint, isAnthropicCompatProxyHandleReady, resolvePiBinaryPath, isOpenAiSubscriptionProviderId,
  hasGrokOAuthLogin, listCustomProvidersWithSecureHeaders, readCustomProviderKey, ensureSharedGlobalSkills,
  ensureManagedOllamaReadyForSession, readPiBundledModels: readBundledModels, getUserDataDir,
} = ports;


async function buildXaiPiNativeProvider(
  model?: string,
  allowHistoricalResume = false,
  remote = false,
  providerId = 'xai',
): Promise<PiNativeProvidersResult> {
  const catalog = getCatalog();
  const catalogModels =
    catalog.providers.find((provider) => provider.id === providerId)?.models.pi ?? [];
  const projected = buildPiSubscriptionNativeProviders(catalog, getClaudeEndpoint())
    .providers.find(provider => provider.sourceProviderId === providerId);
  const models: PiNativeModelSpec[] = (projected?.models ?? []).map(model => ({
    ...model,
    id: `xai/${model.wireId ?? model.id}`,
    wireId: model.wireId ?? model.id,
  }));
  const aliases = Object.fromEntries(
    catalogModels.flatMap((candidate) => [
      [candidate.id, `xai/${candidate.id}`],
      [`xai/${candidate.id}`, `xai/${candidate.id}`],
    ]),
  );
  if (model) {
    const namespacedModel = model.startsWith('xai/') ? model : `xai/${model}`;
    if (!models.some((candidate) => candidate.id === namespacedModel)) {
      if (!allowHistoricalResume) {
        throw new Error(`Pi official xAI catalog does not contain model '${model}'`);
      }
      models.push({
        id: namespacedModel,
        wireId: piNativeModelId('xai', namespacedModel),
        name: namespacedModel,
        api: 'openai-responses',
      });
      aliases[model] = namespacedModel;
      aliases[piNativeModelId('xai', model)] = namespacedModel;
    }
  }
  return {
    providers: [
      {
        id: providerId === 'xai' ? 'xai' : `xai-${providerId}`,
        ...(providerId === 'xai' ? {} : { sourceProviderId: providerId }),
        name: 'xAI',
        baseUrl: remote
          ? (() => {
              const endpoint = new URL(getClaudeEndpoint());
              endpoint.hostname = '127.0.0.1';
              endpoint.port = String(PI_XAI_COMPAT_FORWARD_PORT);
              return appendEndpointPath(endpoint.toString(), 'v1');
            })()
          : appendEndpointPath(getClaudeEndpoint(), 'v1'),
        api: 'openai-responses',
        apiKeyEnvVar: PI_XAI_PROXY_API_KEY_ENV,
        headers: {
          'x-cindy-pi-session-id': `$${PI_SESSION_ID_ENV}`,
          'x-cindy-pi-session-token': `$${PI_SESSION_TOKEN_ENV}`,
          [PI_PROVIDER_HEADER]: providerId,
        },
        models,
        modelIdAliases: aliases,
        ...(remote
          ? {
              hostProxyForward: {
                localUrl: getClaudeEndpoint(),
                remotePort: PI_XAI_COMPAT_FORWARD_PORT,
              },
            }
          : {}),
      },
    ],
    env: { [PI_XAI_PROXY_API_KEY_ENV]: PI_PROVIDER_AUTH_PLACEHOLDER_KEY },
  };
}

async function resolvePiNativeProviders(ctx: {
  sessionId?: string;
  workingDir: string;
  remoteHostId?: string | null;
  providerId?: string | null;
  model: string;
  runtimeBinaryPath?: string;
  resumeSessionId?: string;
  purpose?: 'startup' | 'preview' | 'live-refresh';
}): Promise<PiNativeProvidersResult> {
  if (!ctx.remoteHostId && (ctx.purpose === undefined || ctx.purpose === 'startup')) {
    await ensureSharedGlobalSkills();
  }
  const selectedOfficialXai =
    isXaiSubscriptionProviderId(ctx.providerId) || (ctx.providerId == null && isExclusiveXaiModelId(ctx.model));
  if (selectedOfficialXai && !ctx.remoteHostId && ctx.purpose !== 'preview') {
    await ports.ensureAnthropicCompatProxyReady?.();
  }
  let compatProxyReady = isAnthropicCompatProxyHandleReady();
  if (selectedOfficialXai && !compatProxyReady) {
    log.error('resolvePiNativeProviders: SuperGrok requires the local compat proxy', {
      providerId: ctx.providerId ?? null,
      model: ctx.model,
      remoteHostId: ctx.remoteHostId ?? null,
    });
    throw new PiNativeProviderProxyNotReadyError();
  }
  const useByokProxy = () => !ctx.remoteHostId && !!ctx.sessionId
    && !guestProviderRouteForSession(ctx.sessionId) && ports.isRequestDeltaEnabled();
  if (!compatProxyReady && ctx.purpose !== 'preview' && useByokProxy()
    && getCatalog().providers.some(provider => (ctx.providerId ? provider.id === ctx.providerId
      : ctx.providerId === undefined && provider.models.pi?.some(model => model.id === ctx.model))
      && readManagedByokDeltaCredential(provider.id, 'pi'))) {
    try { await ports.ensureAnthropicCompatProxyReady?.(); }
    catch { log.warn('resolvePiNativeProviders: BYOK compat proxy could not start'); }
    compatProxyReady = isAnthropicCompatProxyHandleReady();
  }
  const piBinaryPath = ctx.runtimeBinaryPath ?? resolvePiBinaryPath();
  const bundledModels = !ctx.remoteHostId && piBinaryPath
    ? await readBundledModels(piBinaryPath, { cachedOnly: ctx.purpose === 'preview' })
    : null;
  let subscriptions: PiNativeProvidersResult = { providers: [], env: {} };
  let configs: CustomProviderConfig[] = [];
  try {
    configs = await listCustomProvidersWithSecureHeaders();
  } catch (err) {
    log.warn(
      'resolvePiNativeProviders: listCustomProviders failed, continuing with subscriptions only',
      {
        message: err instanceof Error ? err.message : String(err),
      },
    );
  }
  const isRemote = Boolean(ctx.remoteHostId);
  if (
    !isRemote &&
    ctx.purpose !== 'preview' &&
    (ctx.providerId === MANAGED_OLLAMA_PROVIDER_ID || ctx.providerId === MANAGED_LLAMACPP_PROVIDER_ID)
  ) {
    await ensureManagedOllamaReadyForSession({
      providerId: ctx.providerId,
      remoteHostId: ctx.remoteHostId ?? null,
      userDataDir: getUserDataDir(),
    });
  }
  if (isRemote) {
    for (const c of configs) {
      const baseUrl = c.runtimes.pi?.baseUrl;
      if (baseUrl && isLoopbackUrl(baseUrl)) {
        log.debug(
          'resolvePiNativeProviders: remote session has loopback BYOM provider (core guard will reject)',
          {
            id: c.id,
            baseUrl,
          },
        );
      }
    }
  }
  const sessionCatalog = getCatalog();
  const pinnedCatalog = ctx.sessionId && ctx.purpose !== 'preview' ? { ...sessionCatalog,
    providers: sessionCatalog.providers.map(provider => provider.id !== ctx.providerId ? provider : {
      ...provider, models: { ...provider.models, pi: provider.models.pi?.map(model => {
        if (model.id !== ctx.model) return model;
        const selected = sessionModelInterface(ctx.sessionId!, provider.id, 'pi', model, sessionCatalog.modelRegistry,
          ctx.resumeSessionId ? provider.routing.pi?.wireProtocol : undefined);
        return modelWithInterface(model, selected);
      }) },
    }),
  } : sessionCatalog;
  const buildCustom = () => {
    const result = buildPiNativeProvidersFromConfigs(
      mergeByokNativeConfigs(configs, sessionCatalog.providers),
      readCustomProviderKey,
      (id, reason) => log.warn('resolvePiNativeProviders: skipped custom provider', { id, reason }),
      bundledModels ?? undefined,
      pinnedCatalog,
      !isRemote && compatProxyReady ? getClaudeEndpoint() : undefined,
      getLocalCatalogOverridesSnapshot().patches,
    );
    return compatProxyReady && useByokProxy() ? routePiByokThroughProxy(result, getClaudeEndpoint()) : result;
  };
  let custom = buildCustom();
  const hasSelectedNativeProvider = (providers: PiNativeProviderSpec[]) => providers.some(provider => {
    if (ctx.providerId === null) return false;
    if (ctx.providerId && ctx.providerId !== (provider.sourceProviderId ?? provider.id)) return false;
    if (!ctx.providerId && provider.sourceProviderId !== undefined && !(
      (provider.sourceProviderId === 'openai' && ctx.model.startsWith('chatgpt/')) ||
      (provider.sourceProviderId === 'xai' && ctx.model.startsWith('xai/')) ||
      (provider.sourceProviderId === 'anthropic' && ctx.model.startsWith('claude-'))
    )) return false;
    const model = provider.modelIdAliases?.[ctx.model] ?? ctx.model;
    return provider.models.some(candidate => candidate.id === model);
  });
  if (!isRemote && !compatProxyReady && ctx.purpose !== 'preview'
    && !hasSelectedNativeProvider(mergePiNativeProviderResults(subscriptions, custom).providers)) {
    await ports.ensureAnthropicCompatProxyReady?.();
    compatProxyReady = isAnthropicCompatProxyHandleReady();
    if (compatProxyReady) custom = buildCustom();
  }
  if (!isRemote && compatProxyReady) {
    const retainedOpenAiModel =
      ctx.resumeSessionId && ctx.providerId && isOpenAiSubscriptionProviderId(ctx.providerId)
        ? resolvePiRuntimeModelDescriptor(sessionCatalog, ctx.providerId, ctx.model, {
            localOverrides: getLocalCatalogOverridesSnapshot(),
          })
        : null;
    subscriptions = buildPiSubscriptionNativeProviders(
      sessionCatalog,
      getClaudeEndpoint(),
      bundledModels ?? undefined,
      undefined,
      retainedOpenAiModel,
      ctx.providerId ?? 'openai',
    );
  }
  const xaiProviderId = isXaiSubscriptionProviderId(ctx.providerId) ? ctx.providerId! : 'xai';
  if (
    compatProxyReady &&
    !subscriptions.providers.some((provider) => (provider.sourceProviderId ?? provider.id) === xaiProviderId) &&
    (selectedOfficialXai || hasGrokOAuthLogin(xaiProviderId))
  ) {
    const selectedXaiModel =
      selectedOfficialXai
        ? ctx.model
        : undefined;
    const xai = await buildXaiPiNativeProvider(selectedXaiModel, !!ctx.resumeSessionId, isRemote, xaiProviderId);
    custom.providers.push(...xai.providers);
    Object.assign(custom.env, xai.env);
  }
  const result = mergePiNativeProviderResults(
    subscriptions,
    {
      providers: custom.providers,
      env: {
        ...custom.env,
        [PI_XAI_PROXY_API_KEY_ENV]:
          custom.env[PI_XAI_PROXY_API_KEY_ENV] ?? PI_PROVIDER_AUTH_PLACEHOLDER_KEY,
      },
    },
    (sourceProviderId, runtimeProviderId) => {
      log.info('resolvePiNativeProviders: namespaced custom provider runtime id', {
        sourceProviderId,
        runtimeProviderId,
      });
    },
  );
  if (!isRemote && !compatProxyReady && ctx.purpose !== 'preview') {
    if (!hasSelectedNativeProvider(result.providers)) {
      throw new PiNativeProviderProxyNotReadyError('Pi model route requires the local compatibility proxy, but it is not ready');
    }
  }
  return result;
}

return { buildXaiPiNativeProvider, resolvePiNativeProviders };
}
