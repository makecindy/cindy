import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { getActiveCatalog } from '../maker-host/active-catalog.js';
import { getModelVisibilityOverride } from '../maker-host/model-visibility-mirror.js';
import { readCustomProviderKey } from '../secrets/providerSecretStore.js';
import { isProviderModelRouteDisabled } from '../utility-model/oneShotCandidates.js';
import type { SpeechCatalogDeps } from '../voice-conversation/models.js';
import { realtimeModels, resolveRealtimeConnection } from '../voice-conversation/realtimeModels.js';

const prefix = 'cindy-live:';
const supported = /^(?:models\/)?gemini-(?:4|3\.8)-live$/;

export function isLiveVisionRoute(route: CatalogModelPinRoute) {
  return route.model.startsWith(prefix);
}

function catalog(providerId?: string): SpeechCatalogDeps {
  if (isAppSessionBoundaryPending()) throw Error('SESSION_CHANGED');
  const source = getActiveCatalog();
  const providers = source.providers
    .filter((p) => p.source === 'user' && p.id !== 'xd' && (!providerId || p.id === providerId))
    .map((p) => ({ ...p, audioModels: p.audioModels?.filter((m) => supported.test(m.id)) }));
  return {
    catalog: { ...source, providers },
    gatewayAllowed: false,
    gatewayConnection() {
      throw Error('CINDY_TEST_VISION_UNAVAILABLE');
    },
    disabled: isProviderModelRouteDisabled,
    visibilityOverride: getModelVisibilityOverride,
    readKey: readCustomProviderKey,
  };
}

export function listLiveVisionModels(): Array<CatalogModelPinRoute & { name: string }> {
  return realtimeModels(catalog()).flatMap((model) =>
    model.protocol === 'gemini-live' &&
    model.protocolLocked &&
    model.agent &&
    model.pickerVisible !== false &&
    supported.test(model.id)
      ? [
          {
            model: prefix + model.id,
            providerId: model.providerId,
            agentKind: model.agent,
            name: model.name,
          },
        ]
      : [],
  );
}

export function resolveLiveVisionRoute(route: CatalogModelPinRoute) {
  const model = route.model.slice(prefix.length);
  if (
    !isLiveVisionRoute(route) ||
    route.agentDeviceId !== undefined ||
    !supported.test(model) ||
    !route.providerId ||
    route.providerId === 'xd'
  )
    throw Error('CINDY_TEST_VISION_UNAVAILABLE');
  const binding = resolveRealtimeConnection(catalog(route.providerId), {
    agent: route.agentKind,
    providerId: route.providerId,
    modelId: model,
    protocol: 'gemini-live',
  });
  const url = new URL(binding.url);
  if (
    binding.protocol !== 'gemini-live' ||
    binding.diagnostics?.provider !== 'google' ||
    binding.diagnostics.credentialSource !== 'byok' ||
    !binding.headers['x-goog-api-key'] ||
    url.origin !== 'wss://generativelanguage.googleapis.com' ||
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    !/^\/ws\/google\.ai\.generativelanguage\.v1(?:beta|alpha)\.GenerativeService\.BidiGenerateContent$/.test(
      url.pathname,
    )
  )
    throw Error('CINDY_TEST_VISION_UNAVAILABLE');
  return { binding, model: model.replace(/^models\//, '') };
}
