import type { DiscoveredModel, ProviderModelDiscoveryFailureView } from '@cindy/model-providers';
import type { HostIpcBinding, ResultFields } from '../ipc-bindings/index.js';
import type { ProviderModelsFetchResult } from '../../../desktop/src/main/maker-host/providerModelFetchCore.js';
import type { ModelAccessStatus } from '../../../desktop/src/shared/modelAccess.js';
import type { LocalProviderImportScan, LocalProviderImportItem } from '../../../desktop/src/shared/localProviderImport.js';
import type { ProviderImportPreview } from '../../../desktop/src/shared/providerImport.js';
import type { ProviderConnectionTestResult, ProtocolProbeAttempt } from '../../../desktop/src/shared/providerConnectionTest.js';
import type { ProviderErrorCode } from '../../../desktop/src/shared/providerErrors.js';
import type { DeploymentDetectionResult, DetectionCatalog } from '../../../desktop/src/shared/providerDetection.js';
import type { ProviderModelRefreshResult, ProviderModelAutoRefreshResult } from '../../../desktop/src/shared/providerModelRefresh.js';
import { PI_MODEL_APIS, isLoopbackProviderUrl, isProviderRequestPath } from '@cindy/model-providers';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostAssemblyContext, HostFamilyAssembly } from './context.js';
import type { wireWave4ModelProviders } from './wiring/wave4-model-providers.js';

type Source = ReturnType<typeof wireWave4ModelProviders>;
type Diagnostics = ReturnType<Source['providerDocument']>['diagnostics'];
type Catalog = Parameters<Diagnostics['modelsFetch']>[1];

declare module './family-ports.js' {
  interface HostFamilySources extends Source {}
}

function invalid(): never {
  throwIpcError('INVALID_PARAMS', 'Invalid provider request');
}

function checkId(id: string | undefined) {
  if (id !== undefined && !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) invalid();
}

function checkEndpoint(spec: Catalog) {
  for (const address of [spec.baseUrl, spec.modelsUrl]) {
    if (address == null) continue;
    if (!URL.canParse(address)) invalid();
    const url = new URL(address);
    if (!['https:', 'http:'].includes(url.protocol) || url.username || url.password ||
        (spec.authMethod === 'none' && !isLoopbackProviderUrl(address))) invalid();
  }
  if (spec.savedProviderId && !/^[a-z0-9_-]+$/.test(spec.savedProviderId)) invalid();
  if (spec.catalogPresetId && !/^[a-z0-9-]{1,80}$/.test(spec.catalogPresetId)) invalid();
  if (spec.refreshBatch && !/^[a-zA-Z0-9-]{1,64}$/.test(spec.refreshBatch)) invalid();
}

const req = 'required', opt = 'optional';
const okFields = { ok: req } satisfies ResultFields<ProviderModelAutoRefreshResult>;
const selectedFields = { baseUrl: req, wireProtocol: req } satisfies ResultFields<NonNullable<ProviderConnectionTestResult['selected']>>;
const catalogFields = { ok: req, models: opt, code: opt, status: opt } satisfies ResultFields<Omit<DetectionCatalog, 'complete'>>;
const extendedCatalogFields = { ...catalogFields, complete: opt } satisfies ResultFields<DetectionCatalog>;
const itemFields = {
  importId: req, source: req, name: req, issue: opt, disabled: opt, endpoints: req,
} satisfies ResultFields<LocalProviderImportItem>;
const endpointFields = {
  agent: req, protocol: opt, baseUrl: req, hasCredential: req,
} satisfies ResultFields<LocalProviderImportItem['endpoints'][number]>;
type Cost = NonNullable<DiscoveredModel['discoveredCost']>;
type Metadata = NonNullable<DiscoveredModel['discoveredMetadata']>;
function modelFields(path: string, imageCatalog: boolean) {
  const prices = { input: opt, output: opt, cacheRead: opt, cacheWrite: opt } satisfies ResultFields<Omit<Cost, 'tiers'>>;
  const model = {
    id: req, name: req, opaqueModelId: opt, discoverySnapshotId: opt, discoveredSource: opt,
    supportsUltrafastMode: opt, contextWindow: opt, discoveredCost: opt, discoveredMetadata: opt,
  } satisfies ResultFields<Omit<DiscoveredModel, 'openRouterTextOnly'>>;
  const extended = { ...model, openRouterTextOnly: opt } satisfies ResultFields<DiscoveredModel>;
  return {
    [path]: imageCatalog ? extended : model,
    [path + '.discoveredSource']: {
      kind: req, providerId: req, label: opt, discoveredName: opt, snapshotId: opt,
    } satisfies ResultFields<NonNullable<DiscoveredModel['discoveredSource']>>,
    [path + '.discoveredCost']: { ...prices, tiers: opt } satisfies ResultFields<Cost>,
    [path + '.discoveredCost.tiers[]']: { inputTokensAbove: req, ...prices } satisfies ResultFields<NonNullable<Cost['tiers']>[number]>,
    [path + '.discoveredMetadata']: {
      nativeApi: opt, mode: opt, modalities: opt, officialDocs: opt, name: opt, description: opt, group: opt,
      contextWindow: opt, contextWindowMax: opt, maxOutputTokens: opt, efforts: opt, defaultEffort: opt,
      supportsFastMode: opt, supportsImageInput: opt, supportsAudioInput: opt, supportsToolCalls: opt,
      supportsReasoning: opt, reasoningOffEffort: opt, reasoningRequired: opt,
    } satisfies ResultFields<Metadata>,
    [path + '.discoveredMetadata.modalities']: { input: req, output: req } satisfies ResultFields<NonNullable<Metadata['modalities']>>,
  };
}

function detectFields(imageCatalog: boolean) {
  return {
    result: { candidates: req, reason: req, catalog: opt } satisfies ResultFields<DeploymentDetectionResult>,
    'result.catalog': imageCatalog ? extendedCatalogFields : catalogFields,
    ...modelFields('result.catalog.models[]', imageCatalog),
  };
}
function fetchFields(imageCatalog: boolean) {
  return {
    result: { ...extendedCatalogFields, glmFlashProbe: opt, listingReceipt: opt, detail: opt } satisfies ResultFields<ProviderModelsFetchResult>,
    ...modelFields('result.models[]', imageCatalog),
  };
}

function legacyAdmissionCode(result: { code?: ProviderErrorCode; status?: number }): ProviderErrorCode | undefined {
  if (result.code !== 'PROVIDER_CLIENT_ADMISSION_REJECTED') return result.code;
  return result.status === 403 ? 'AUTH_FORBIDDEN' : 'UNKNOWN';
}

function detect(ctx: HostAssemblyContext, imageCatalog: boolean, legacyCodes: boolean): HostIpcBinding {
  return async ([raw], caller) => {
    const input = raw as Parameters<Diagnostics['detect']>[1];
    checkId(input.requestId);
    if (!('cancel' in input)) checkEndpoint(input);
    const result = await ctx.providerDocument(caller).diagnostics.detect(caller, input, imageCatalog);
    if (!result.catalog) return result;
    const catalog = imageCatalog ? result.catalog : (({ complete, ...rest }) => rest)(result.catalog);
    const code = legacyCodes ? legacyAdmissionCode(catalog) : catalog.code;
    if (catalog === result.catalog && code === catalog.code) return result;
    return { ...result, catalog: code === catalog.code ? catalog : { ...catalog, code } };
  };
}
function fetchModels(ctx: HostAssemblyContext, imageCatalog: boolean, legacyCodes: boolean): HostIpcBinding {
  return async ([raw], caller) => {
    const input = raw as Catalog;
    checkEndpoint(input);
    const result = await ctx.providerDocument(caller).diagnostics.modelsFetch(caller, input, imageCatalog);
    if (!legacyCodes) return result;
    const code = legacyAdmissionCode(result);
    return code === result.code ? result : { ...result, code };
  };
}
function testConnection(ctx: HostAssemblyContext, legacyCodes: boolean): HostIpcBinding {
  return async ([raw], caller) => {
    const input = raw as Parameters<Diagnostics['testConnection']>[1];
    checkId(input.requestId);
    if (input.kind === 'adhoc') {
      const { spec } = input;
      checkEndpoint(spec);
      if (input.savedProviderId !== undefined
          && (typeof input.savedProviderId !== 'string' || !/^[a-z0-9_-]+$/.test(input.savedProviderId)))
        invalid();
      if ((spec.api !== undefined && !PI_MODEL_APIS.includes(spec.api)) ||
          (spec.requestPath !== undefined && !isProviderRequestPath(spec.requestPath))) invalid();
      if (input.strategy && (!input.requestId || spec.agent !== 'pi' || spec.catalogPresetId || spec.api ||
          spec.requestPath || spec.authMethod === 'oauth')) invalid();
      if (spec.agent === 'pi') delete spec.requestPath;
    }
    const result = await ctx.providerDocument(caller).diagnostics.testConnection(caller, input);
    if (!legacyCodes) return result;
    const code = legacyAdmissionCode(result);
    return {
      ...result,
      ...(code !== result.code && { code }),
      ...(result.attempts && { attempts: result.attempts.map(attempt => {
        const attemptCode = legacyAdmissionCode(attempt);
        return attemptCode === attempt.code ? attempt : { ...attempt, code: attemptCode };
      }) }),
    };
  };
}

const connectionFields = {
  result: {
    ok: req, code: opt, billingCode: opt, retryAt: opt, status: opt, latencyMs: req, detail: opt,
    modelId: opt, decision: opt, selected: opt, attempts: opt,
  } satisfies ResultFields<ProviderConnectionTestResult>,
  'result.selected': selectedFields,
  'result.attempts[]': { ...selectedFields, code: opt, status: opt, decision: req } satisfies ResultFields<ProtocolProbeAttempt>,
};

const quotaFields = { result: { kind: req, value: opt, ticket: opt, binding: opt, plan: opt, generation: opt } } as const;

export const wave4ModelProvidersFamily = {
  family: 'wave4-model-providers',
  ports: { providerDocument: 'lazy', modelProviderCommand: 'lazy' },
  nativeOwnerPushChannels: ['maker:new-maker-draft:changed', 'provider-share:received-notes-changed'],
  resultFields: {
    'maker:provider:account-usage': quotaFields,
    'maker:provider:bailian-quota-connection': quotaFields,
    'maker:provider:qianfan-quota-connection': quotaFields,
    'maker:provider:detect': detectFields(false),
    'maker:provider:detect:v2': detectFields(true),
    'maker:provider:detect:v3': detectFields(true),
    'maker:provider:import:cancel': { result: okFields },
    'maker:provider:import:local-edit': { result: itemFields, 'result.endpoints[]': endpointFields },
    'maker:provider:import:local-scan': {
      result: { items: req, sources: req } satisfies ResultFields<LocalProviderImportScan>,
      'result.items[]': itemFields, 'result.items[].endpoints[]': endpointFields,
      'result.sources[]': { source: req, issue: opt } satisfies ResultFields<LocalProviderImportScan['sources'][number]>,
    },
    'maker:provider:import:preview': {
      result: {
        localSource: opt, importId: req, kind: req, name: req, authMethod: req, action: req, providerId: req,
        existingProviderName: opt, runtimes: req, updateTargets: req, oauth: opt,
      } satisfies ResultFields<ProviderImportPreview>,
      'result.runtimes[]': {
        agent: req, protocol: req, baseUrl: req, modelCount: req, willFetchModels: req, hasApiKey: req,
        headerNames: req, modelsUrl: opt,
      } satisfies ResultFields<ProviderImportPreview['runtimes'][number]>,
      'result.updateTargets[]': { id: req, name: req } satisfies ResultFields<ProviderImportPreview['updateTargets'][number]>,
      'result.oauth': { flow: req, authorizeHost: req, tokenHost: req } satisfies ResultFields<NonNullable<ProviderImportPreview['oauth']>>,
    },
    'maker:provider:models-auto-refresh': { result: okFields },
    'maker:provider:models-fetch': fetchFields(false),
    'maker:provider:models-fetch:v2': fetchFields(true),
    'maker:provider:models-fetch:v3': fetchFields(true),
    'maker:provider:models-rediscover': {
      'result|0': okFields,
      'result|1': { ok: req, failure: req } satisfies ResultFields<{ ok: false; failure: ProviderModelDiscoveryFailureView }>,
      'result|1.failure': { kind: req, at: req } satisfies ResultFields<ProviderModelDiscoveryFailureView>,
    },
    'maker:provider:models-refresh': { result: { ok: req, providerId: req } satisfies ResultFields<ProviderModelRefreshResult> },
    'maker:provider:test-connection': connectionFields,
    'maker:provider:test-connection:v2': connectionFields,
    'maker:provider:test-connection:v3': connectionFields,
    'model-access:rotate': {
      result: { state: req, errorCode: opt, source: req, endpoint: req, accountTier: req } satisfies ResultFields<ModelAccessStatus>,
    },
  },
  bind: ctx => ({
    'maker:provider:account-usage': (args, caller) => ctx.providerDocument(caller).quota(caller, 'usage', args),
    'maker:provider:bailian-quota-connection': (args, caller) => ctx.providerDocument(caller).quota(caller, 'bailian', args),
    'maker:provider:qianfan-quota-connection': (args, caller) => ctx.providerDocument(caller).quota(caller, 'qianfan', args),
    'maker:provider:detect': detect(ctx, false, true),
    'maker:provider:detect:v2': detect(ctx, true, true),
    'maker:provider:detect:v3': detect(ctx, true, false),
    'maker:provider:import:cancel': ([id], caller) => {
      ctx.providerDocument(caller).imports().cancel(caller, id as string);
      return { ok: true };
    },
    'maker:provider:import:local-edit': ([id, input], caller) =>
      ctx.providerDocument(caller).imports().edit(caller, id as string, input),
    'maker:provider:import:local-scan': (_, caller) => ctx.providerDocument(caller).imports().scan(caller),
    'maker:provider:import:preview': ([id, target], caller) =>
      ctx.providerDocument(caller).imports().preview(caller, id as string, target ?? undefined),
    'maker:provider:models-auto-refresh': (args, caller) => ctx.modelProviderCommand(caller, 'maker:provider:models-auto-refresh', args),
    'maker:provider:models-fetch': fetchModels(ctx, false, true),
    'maker:provider:models-fetch:v2': fetchModels(ctx, true, true),
    'maker:provider:models-fetch:v3': fetchModels(ctx, true, false),
    'maker:provider:models-rediscover': (args, caller) => ctx.modelProviderCommand(caller, 'maker:provider:models-rediscover', args),
    'maker:provider:models-refresh': (args, caller) => ctx.modelProviderCommand(caller, 'maker:provider:models-refresh', args),
    'maker:provider:test-connection': testConnection(ctx, true),
    'maker:provider:test-connection:v2': testConnection(ctx, true),
    'maker:provider:test-connection:v3': testConnection(ctx, false),
    'maker:sync-provider-model-memory': ([snapshot], caller) => ctx.providerDocument(caller).memory(caller, snapshot),
    'model-access:rotate': (args, caller) => ctx.modelProviderCommand(caller, 'model-access:rotate', args),
    'model-groups:apply-switch-offer': (args, caller) => ctx.modelProviderCommand(caller, 'model-groups:apply-switch-offer', args),
    'provider-share:set-received-note': (args, caller) => ctx.providerDocument(caller).setNote(args, caller),
  }),
} satisfies HostFamilyAssembly;
