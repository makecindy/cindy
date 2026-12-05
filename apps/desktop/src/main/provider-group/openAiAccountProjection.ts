import { isModelSelectableForNewRoute, providerModelRecord, type AgentKind, type CatalogModel, type Provider } from '@cindy/model-providers';
import { readProviderBillingCode, type ProviderBillingCode } from '@cindy/maker-shared/error-redaction';
import { isOpenAiApiEndpoint, openAiAccountGroupKind, type OpenAiGroupAccount, type OpenAiGroupApiAgent, type OpenAiGroupProbeResult } from '../../shared/openAiAccountGroup.js';
import { isProviderGroupProviderId } from '../../shared/providerGroup.js';
import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { desktopMakerLogger } from '../maker-host/logger-adapter.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import { providerRoutingForModel, routingServesWireModel } from '../maker-host/provider-route.js';

export const openAiGroupApiAgents: readonly OpenAiGroupApiAgent[] = ['codex', 'pi'];
export type OpenAiAccountHold = ({ code: 'AUTH_INVALID' } | { code: 'QUOTA_EXCEEDED'; billingCode: ProviderBillingCode })
  & { version?: string; credential?: string };
type Health = { blocked: Record<string, OpenAiAccountHold> };

export const openAiAccountHealthStore = createOverrideSettingsFile<Health>({
  label: 'openai-account-health',
  log: desktopMakerLogger.child('openai-account-health'),
  defaults: { blocked: {} },
  scopeKey: activeOwnerScopeKey,
  filePath: () => ownerScopedUserDataPath('openai-account-health.json'),
  maxBytes: 256 * 1024,
  logLoadedValue: false,
  preserveUnreadableFile: true,
  normalize(raw) {
    const source = (raw as Partial<Health> | null)?.blocked;
    const blocked: Record<string, OpenAiAccountHold> = {};
    if (!source || typeof source !== 'object') return { blocked };
    for (const [key, value] of Object.entries(source)) {
      const [id, agent, overflow] = key.split(':');
      if (overflow !== undefined || !isProviderGroupProviderId(id) || !openAiGroupApiAgents.some(item => item === agent)) continue;
      const metadata = {
        ...(typeof value?.version === 'string' && /^[a-f0-9-]{36}$/.test(value.version) ? { version: value.version } : {}),
        ...(typeof value?.credential === 'string' && /^[A-Za-z0-9+/=]{16,1024}$/.test(value.credential) ? { credential: value.credential } : {}),
      };
      if (value?.code === 'AUTH_INVALID') blocked[key] = { code: value.code, ...metadata };
      if (value?.code !== 'QUOTA_EXCEEDED') continue;
      const billingCode = readProviderBillingCode(value.billingCode === 'payment_required' ? 402 : 429,
        JSON.stringify({ error: { code: value.billingCode } }));
      if (billingCode) blocked[key] = { code: value.code, billingCode, ...metadata };
    }
    return { blocked };
  },
});

function openAiGroupApiRoute(provider: Provider, agent: AgentKind, model: CatalogModel) {
  if (!openAiGroupApiAgents.some(item => item === agent) || openAiAccountGroupKind(provider) !== 'apiKey'
    || model.capabilities?.toolCall === false || !isModelSelectableForNewRoute(model, { userProvider: true })) return;
  const route = providerRoutingForModel(provider, agent, model.id);
  if (route && routingServesWireModel(route, model.id) && route.authStrategy === 'api-key-header' && isOpenAiApiEndpoint(route.upstream)
    && (route.wireProtocol === undefined || route.wireProtocol === 'openai-responses')
    && (route.requestPath === undefined || route.requestPath === '/responses')) return route;
}

export function isOpenAiGroupApiModel(provider: Provider, agent: AgentKind, model: CatalogModel): boolean {
  return openAiGroupApiRoute(provider, agent, model) !== undefined;
}

export function selectOpenAiGroupProbe(provider: Provider, preferredAgent?: OpenAiGroupApiAgent,
  accept: (model: CatalogModel) => boolean = () => true): { agent: OpenAiGroupApiAgent; model: CatalogModel; disableReasoning: boolean } | undefined {
  // Settings tests the primary configured runtime. Use a model with known
  // no-reasoning behavior first, then verified prices within that set.
  for (const agent of preferredAgent ? [preferredAgent] : openAiGroupApiAgents) {
    const choices = (provider.models[agent] ?? []).flatMap(model => {
      if (!accept(model)) return [];
      const route = openAiGroupApiRoute(provider, agent, model);
      if (!route) return [];
      const record = providerModelRecord(model.id, route.upstream, 'openai-responses');
      const noReasoning = record?.reasoning === false || (record?.reasoning === undefined
        && (model.reasoning === false || model.capabilities?.reasoning === false));
      const off = record?.execution.pi.thinkingLevelMap?.off;
      const disableReasoning = !noReasoning && !model.reasoningRequired && (off === 'none'
        || (off === undefined && model.reasoningEfforts?.some(effort => String(effort) === 'none') === true));
      const input = model.cost?.input ?? record?.cost?.input;
      const output = model.cost?.output ?? record?.cost?.output;
      const cost = input !== undefined && output !== undefined ? input * 8 + output * 16 : Infinity;
      return [{ model, disableReasoning, avoidsReasoning: noReasoning || disableReasoning, cost }];
    });
    const choice = choices.sort((a, b) => Number(b.avoidsReasoning) - Number(a.avoidsReasoning) || a.cost - b.cost)[0];
    if (choice) return { agent, model: choice.model, disableReasoning: choice.disableReasoning };
  }
}

export function readOpenAiGroupAccountHealth(): Health {
  openAiAccountHealthStore.invalidateIfChanged();
  return openAiAccountHealthStore.read();
}

export function openAiAccountHoldResult(hold: OpenAiAccountHold): OpenAiGroupProbeResult {
  return hold.code === 'QUOTA_EXCEEDED' ? { ok: false, code: hold.code, billingCode: hold.billingCode } : { ok: false, code: hold.code };
}

export function readOpenAiGroupAccountSnapshot(row: Provider): NonNullable<OpenAiGroupAccount['checks']> {
  const { blocked } = readOpenAiGroupAccountHealth();
  return openAiGroupApiAgents.flatMap(agent => {
    if (!selectOpenAiGroupProbe(row, agent)) return [];
    const hold = blocked[`${row.id}:${agent}`];
    return [hold ? { agent, blocked: true as const, result: openAiAccountHoldResult(hold) } : { agent }];
  });
}
