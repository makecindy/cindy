import { clearManagedRequestDeltaGateway } from '@cindy/anthropic-compat-proxy';
import { effectiveGatewayModelCost } from '../../shared/modelPriceQuote.js';
import {
  isByokImageMode,
  BUNDLED_CATALOG,
  nativeModelAgents,
  catalogModelMetadata,
  pickModelMetadata,
  resolveCatalogModelNativeApi,
  resolveModelMetadata,
  applyModelMetadata,
  isOrganizationManagedProvider,
  type AgentKind,
  type CatalogModel,
  type CustomProviderConfig,
  type Provider,
} from '@cindy/model-providers';
import { readByokPluginInstallState } from './byokCredentials.js';
import type { ByokConnection, ByokDirectoryProvider } from './byokSync.js';

export const BYOK_ERROR_CODES = [
  'ORG_AI_GATEWAY_ERROR',
  'BYOK_UNAVAILABLE',
  'ORG_AI_MANAGEMENT_DISABLED',
  'ORG_AI_NOT_ENABLED',
  'ORG_AI_UNSUPPORTED',
  'ORG_NOT_SUPPORTED',
  'ORGANIZATION_BASELINE_NOT_READY',
  'ORGANIZATION_SEAT_REQUIRED',
  'MEMBERSHIP_INACTIVE',
  'INVALID_PARAMS',
  'UNAUTHORIZED',
  'TOKEN_EXPIRED',
  'INVALID_TOKEN',
  'ACCOUNT_UNAVAILABLE',
  'FORBIDDEN',
  'RATE_LIMITED',
  'INTERNAL_ERROR',
] as const;

export function byokDispatchState(
  entries: readonly import('@cindy/model-providers').ByokProvider[],
  ready: readonly ByokConnection[],
) {
  return entries
    .map((provider) => {
      const connection = ready.find((entry) => entry.provider.id === provider.id);
      const chatModels = provider.models
        .filter((model) => !isByokImageMode(model.mode))
        .map((model) => {
          const agents = [...(model.agents ?? [])].sort();
          return {
            id: model.id,
            agents,
            protocols: Object.fromEntries(agents.map((agent) => [agent, model.perAgent[agent]?.wireProtocol])),
          };
        })
        .sort((left, right) => left.id.localeCompare(right.id));
      const imageModels = provider.models
        .filter((model) => isByokImageMode(model.mode))
        .map((model) => model.id)
        .sort();
      return {
        providerId: provider.id,
        access: provider.upstreamAccess?.state ?? null,
        credential: connection
          ? {
              connectionRevision: connection.credential.connectionRevision,
              endpoint: connection.credential.endpoint.replace(/\/+$/, '').replace(/\/v1$/, ''),
              apiKey: connection.credential.apiKey,
            }
          : null,
        chatModels,
        imageModels,
        imageBinding: provider.imageBinding
          ? {
              wireModel: provider.imageBinding.wireModel,
              litellmModel: provider.imageBinding.litellmModel,
              supportsEdit: provider.imageBinding.supportsEdit,
            }
          : null,
      };
    })
    .sort((left, right) => left.providerId.localeCompare(right.providerId));
}

export function invalidateByokRequestDeltaGateways(
  previous: ReadonlyMap<string, ReturnType<typeof byokDispatchState>[number]>,
  changedProviders: readonly string[],
): void {
  for (const id of changedProviders) {
    const credential = previous.get(id)?.credential;
    if (credential) clearManagedRequestDeltaGateway(credential.endpoint, credential.apiKey, id);
  }
}

export function byokCredentialRevisionState(state: ReturnType<typeof byokDispatchState>[number] | undefined) {
  if (!state) return undefined;
  return {
    providerId: state.providerId,
    credential: state.credential,
    responseModels: state.chatModels.filter((model) => model.agents.includes('codex')).map((model) => model.id),
    imageBinding: state.imageBinding,
  };
}

export function byokCodexHostState(
  entries: readonly import('@cindy/model-providers').ByokProvider[],
  ready: readonly ByokConnection[],
) {
  return byokDispatchState(entries, ready).flatMap((provider) => {
    const responseModels = provider.chatModels
      .filter((model) => model.agents.includes('codex'))
      .map((model) => model.id);
    if (!provider.credential || !provider.imageBinding || responseModels.length === 0) return [];
    return [{
      providerId: provider.providerId,
      credential: provider.credential,
      responseModels,
      imageBinding: provider.imageBinding,
    }];
  });
}

export function projectByokProviders(
  entries: readonly ByokDirectoryProvider[],
  ready: readonly ByokConnection[],
  paused: ReadonlySet<string> = new Set(),
): Provider[] {
  return entries.map((provider) => {
    const connection = ready.find((entry) => entry.provider.id === provider.id);
    return connection
      ? buildByokProvider(connection, paused.has(provider.id))
      : {
          ...byokProviderPresentation(provider, paused.has(provider.id)),
          source: 'organization',
          auth: { method: 'managed' },
          access: { kind: 'managed' },
          agents: [],
          routing: {},
          models: {},
        };
  });
}

export function byokProviderPresentation(provider: ByokConnection['provider'], pluginPaused = false) {
  const invalid = provider.invalidPluginEngine;
  const installState = readByokPluginInstallState(provider);
  const displayBinding = provider.pluginEngine ?? (invalid ? { market: 'organization' as const, pluginId: invalid.pluginId ?? '', ghostId: invalid.ghostId ?? '', name: invalid.name ?? '' } : undefined);
  return {
    id: provider.id,
    name: provider.name,
    ...(provider.mediaModels?.length ? { byokMediaModels: provider.mediaModels } : {}),
    ...(displayBinding ? {
      byokPluginEngine: displayBinding,
      ...(invalid || installState === 'identity-mismatch' ? { byokPluginBindingInvalid: true as const } : {}),
      byokPluginInstallState: installState === 'identity-mismatch' ? undefined : installState,
      byokPluginModels: provider.models.flatMap((model): CatalogModel[] => (model.pluginEngine || model.invalidPluginEngineModel) ? [{
        id: model.id,
        name: model.name ?? model.id,
        byokPluginEngine: model.pluginEngine,
        byokPluginOnly: model.retainedBuiltInRoute ? false : model.agents && model.agents.length === 0,
        mode: 'chat',
        description: model.description,
        group: model.group,
        icon: model.icon,
        sortOrder: model.sortOrder,
        contextWindow: model.contextWindow ?? 200_000,
        contextWindowVerified: model.contextWindow !== undefined,
        maxOutput: model.maxOutputTokens,
        efforts: [...(model.efforts ?? [])],
        defaultEffort: model.defaultEffort ?? null,
        defaultEnabled: model.defaultEnabled ?? true,
        modalities: model.modalities,
        currency: model.currency,
        cost: effectiveGatewayModelCost(model),
        costDiscount: model.costDiscount,
        ...(provider.upstreamAccess ? { availability: 'requires_payment', upstreamAccess: provider.upstreamAccess,
          ...(provider.upstreamGuide ? { upstreamGuide: provider.upstreamGuide } : {}),
        } : pluginPaused ? { disabled: true } : {}),
      }] : []),
    } : {}),
    ...(provider.icon ? { customIcon: provider.icon } : {}),
  };
}

export function buildByokProvider({ provider, credential }: ByokConnection, pluginPaused = false): Provider {
  const inferenceBase = credential.endpoint.replace(/\/+$/, '').replace(/\/v1$/, '');
  const models: Provider['models'] = {};
  const routing: Provider['routing'] = {};
  const agents: AgentKind[] = [];
  for (const agent of ['claude-code', 'codex', 'pi'] as const) {
    const entries = provider.models.filter(
      (model) => !isByokImageMode(model.mode) && model.agents?.includes(agent),
    );
    if (!entries.length) continue;
    agents.push(agent);
    routing[agent] = {
      upstream: agent === 'codex' ? `${inferenceBase}/v1` : inferenceBase,
      authStrategy: 'api-key-header',
      ...(agent === 'codex' ? { forceCindyCodexOriginator: true } : {}),
      wireProtocol: agent === 'claude-code' ? 'anthropic-messages' : 'openai-responses',
      ...(agent === 'codex' && provider.imageBinding
        ? {
            supportsImageGeneration: true,
            imageModel: {
              wireModel: provider.imageBinding.wireModel,
              litellmModel: provider.imageBinding.litellmModel,
              supportsEdit: provider.imageBinding.supportsEdit,
            },
          }
        : {}),
    };
    models[agent] = entries.map((model): CatalogModel => {
      const defaults = model.perAgent[agent]!;
      const declaredEfforts = defaults.efforts ?? model.efforts ?? [];
      const efforts =
        agent === 'pi' ? declaredEfforts.filter((effort) => effort !== 'ultra' && effort !== 'persistent') : declaredEfforts;
      const defaultEffort =
        defaults.defaultEffort !== undefined ? defaults.defaultEffort : model.defaultEffort;
      const projected: CatalogModel = {
        id: model.id,
        name: model.name ?? model.id,
        mode: model.mode ?? 'chat',
        ...pickModelMetadata({ nativeApi: model.nativeApi !== undefined ? model.nativeApi
          : resolveCatalogModelNativeApi(BUNDLED_CATALOG.modelRegistry, model.id) }),
        description: model.description,
        group: model.group,
        icon: model.icon,
        sortOrder: model.sortOrder,
        modalities: model.modalities,
        newSessionDefault: model.newSessionDefault,
        contextWindow: defaults.contextWindow ?? model.contextWindow ?? 200_000,
        contextWindowMax: model.contextWindow,
        contextWindowVerified:
          defaults.contextWindow !== undefined || model.contextWindow !== undefined,
        maxOutput: model.maxOutputTokens,
        efforts: [...efforts],
        defaultEffort: defaultEffort && efforts.includes(defaultEffort) ? defaultEffort : null,
        supportsFastMode: defaults.supportsFastMode ?? model.supportsFastMode ?? false,
        defaultEnabled: defaults.defaultEnabled ?? model.defaultEnabled ?? true,
        supportsImageInput: model.modalities?.input.includes('image') ?? false,
        ...(agent === 'pi'
          ? {
              piApi: defaults.wireProtocol,
              route: {
                baseUrl:
                  defaults.wireProtocol === 'anthropic-messages'
                    ? inferenceBase
                    : `${inferenceBase}/v1`,
                wireProtocol:
                  defaults.wireProtocol === 'openai-completions'
                    ? ('openai-chat' as const)
                    : defaults.wireProtocol,
              },
            }
          : {}),
        currency: model.currency,
        costDiscount: model.costDiscount,
        cost: effectiveGatewayModelCost(model),
      };
      const resolved = applyModelMetadata(projected, resolveModelMetadata(
        BUNDLED_CATALOG.modelRegistry, provider.id, model.id,
        { contextWindow: defaults.contextWindow ?? model.contextWindow,
          maxOutputTokens: model.maxOutputTokens, efforts: defaults.efforts ?? model.efforts,
          defaultEffort,
          supportsFastMode: defaults.supportsFastMode ?? model.supportsFastMode,
          modalities: model.modalities,
          supportsImageInput: model.modalities ? model.modalities.input.includes('image') : undefined }, undefined, agent,
        undefined, defaults.defaultEffort,
      ));
      if (agent === 'pi') {
        resolved.efforts = resolved.efforts.filter(effort => effort !== 'ultra' && effort !== 'persistent');
        if (resolved.defaultEffort && !resolved.efforts.includes(resolved.defaultEffort)) resolved.defaultEffort = null;
      }
      resolved.defaultEnabled = (defaults.defaultEnabled ?? model.defaultEnabled ?? true) &&
        nativeModelAgents({ id: provider.id, routing }, { [agent]: resolved }).includes(agent);
      if (provider.upstreamAccess) {
        resolved.availability = 'requires_payment';
        resolved.upstreamAccess = { ...provider.upstreamAccess };
        if (provider.upstreamGuide) resolved.upstreamGuide = provider.upstreamGuide;
      }
      return resolved;
    });
  }
  const imageModels = provider.models
    .filter((model) => isByokImageMode(model.mode))
    .map((model) => ({
      id: model.id,
      name: model.name ?? model.id,
      mode: 'image_generation' as const,
      nativeApi: model.nativeApi,
      description: model.description,
      modalities: model.modalities ?? { input: ['text'], output: ['image'] },
      defaultEnabled: model.defaultEnabled ?? true,
    }));
  return {
    ...byokProviderPresentation(provider, pluginPaused),
    source: 'organization',
    auth: { method: 'managed' },
    access: { kind: 'managed' },
    agents,
    routing,
    models,
    ...(imageModels.length ? { imageModels, imageDefaults: { standard: imageModels[0]!.id } } : {}),
  };
}

export function byokNativeConfigs(providers: readonly Provider[]): CustomProviderConfig[] {
  return providers
    .filter((provider) => isOrganizationManagedProvider(provider) && provider.agents.includes('pi'))
    .map((provider) => ({
      id: provider.id,
      name: provider.name,
      auth: { method: 'apiKey' },
      runtimes: {
        pi: {
          baseUrl: provider.routing.pi!.upstream,
          wireProtocol: provider.routing.pi!.wireProtocol,
          models: (provider.models.pi ?? []).map((model) => ({
            id: model.id,
            name: model.name,
            ...catalogModelMetadata(model),
            defaultEnabled: model.defaultEnabled,
            ...(model.cost ? { discoveredCost: model.cost } : {}),
            piApi: model.piApi,
            ...(model.route ? { route: model.route } : {}),
            supportsImageInput: model.supportsImageInput,
            reasoning: model.efforts.length > 0,
            reasoningEfforts: model.efforts.filter((effort) => effort !== 'ultra' && effort !== 'persistent'),
            reasoningDefaultEffort:
              model.defaultEffort === 'ultra' || model.defaultEffort === 'persistent'
                ? undefined
                : (model.defaultEffort ?? undefined),
          })),
        },
      },
    }));
}

export function mergeByokNativeConfigs(
  personal: readonly CustomProviderConfig[],
  providers: readonly Provider[],
): CustomProviderConfig[] {
  const managed = byokNativeConfigs(providers);
  const managedIds = new Set(
    providers.filter(isOrganizationManagedProvider).map((provider) => provider.id),
  );
  return [...personal.filter((provider) => !managedIds.has(provider.id)), ...managed];
}
