import type { ByokProvider } from "@cindy/model-providers";

let keyReader: (providerId: string, agent: string) => string | null = () => null;
let endpointReader: (providerId: string) => string | null = () => null;
let managedProviderReader: (providerId: string) => boolean = () => false;

let relayAuthorityReader: (providerId: string) => object | null = () => null;

export function setByokRelayAuthorityReader(next: typeof relayAuthorityReader): void {
  relayAuthorityReader = next;
}

export function readByokRelayAuthority(providerId: string): object | null {
  return relayAuthorityReader(providerId);
}

let readyOrganizationReader: (providerId: string) => string | null = () => null;

export function setReadyByokOrganizationReader(next: typeof readyOrganizationReader): void {
  readyOrganizationReader = next;
}

export function readReadyByokOrganization(providerId: string): string | null {
  return readyOrganizationReader(providerId);
}

export function setByokCredentialReader(next: typeof keyReader): void {
  keyReader = next;
}

export function setByokEndpointReader(next: typeof endpointReader): void {
  endpointReader = next;
}

export function setByokManagedProviderReader(next: typeof managedProviderReader): void {
  managedProviderReader = next;
}

export function readByokCredential(providerId: string, agent: string): string | null {
  return keyReader(providerId, agent);
}

export function isInstalledByokProvider(providerId: string): boolean {
  return managedProviderReader(providerId);
}

export function readByokInferenceBase(providerId: string): string | null {
  return normalizeByokInferenceBase(endpointReader(providerId));
}

export function normalizeByokInferenceBase(endpoint: string | null): string | null {
  return endpoint?.trim().replace(/\/+$/, '').replace(/\/v1$/, '') || null;
}

let pluginDirectoryReader: () => { organizationId: string | null; live: boolean; authoritative: boolean; providers: readonly ByokProvider[]; pausedPluginProviderIds?: ReadonlySet<string> } =
  () => ({ organizationId: null, live: false, authoritative: false, providers: [] });

export function setByokPluginDirectoryReader(next: typeof pluginDirectoryReader): void {
  pluginDirectoryReader = next;
}

export function readByokPluginDirectory() {
  return pluginDirectoryReader();
}

type PluginInstallState = NonNullable<import('@cindy/model-providers').Provider['byokPluginInstallState']> | 'identity-mismatch';
type ByokBindingRow = Pick<ByokProvider, 'id' | 'pluginEngine'>;
const pluginInstallStates = new Map<string, { pluginId: string; ghostId: string; state: PluginInstallState }>();
let pluginInstallChanged: (identityChanged: boolean) => void = () => {};

export function readByokPluginInstallState(provider: ByokBindingRow): PluginInstallState | undefined {
  const entry = pluginInstallStates.get(provider.id);
  return entry && entry.pluginId === provider.pluginEngine?.pluginId && entry.ghostId === provider.pluginEngine.ghostId
    ? entry.state : undefined;
}

export function setByokPluginInstallState(providers: readonly ByokBindingRow[], state: PluginInstallState): void {
  let changed = false;
  let identityChanged = false;
  for (const provider of providers) {
    const binding = provider.pluginEngine;
    const previous = readByokPluginInstallState(provider);
    if (!binding || previous === state) continue;
    identityChanged ||= previous === 'identity-mismatch' || state === 'identity-mismatch';
    pluginInstallStates.set(provider.id, { pluginId: binding.pluginId, ghostId: binding.ghostId, state });
    changed = true;
  }
  if (changed) pluginInstallChanged(identityChanged);
}

export function resetByokPluginInstallStates(providers: readonly ByokBindingRow[] = []): void {
  const valid = new Set(providers.filter(provider => readByokPluginInstallState(provider) !== undefined).map(provider => provider.id));
  for (const id of pluginInstallStates.keys()) if (!valid.has(id)) pluginInstallStates.delete(id);
}

export function setByokPluginInstallChanged(listener: typeof pluginInstallChanged): void {
  pluginInstallChanged = listener;
}

type ByokBindingIdentity = Pick<import('../plugin-market/ledger.js').PluginMarketInstallationRecord,
  'ghostId' | 'pluginId' | 'byokBindingId' | 'byokBindingProviderIds' | 'byokManaged'>;

export function matchesByokBindingId(record: Pick<ByokBindingIdentity, 'pluginId' | 'byokBindingId'>, pluginId?: string): boolean {
  return pluginId !== undefined && (pluginId === record.pluginId || pluginId === record.byokBindingId);
}

export function referencesByokBinding(providers: readonly ByokProvider[], record: ByokBindingIdentity): boolean {
  const hasVerifiedCanonicalId = record.byokBindingId !== undefined && record.byokBindingId !== record.pluginId;
  return providers.some(provider => {
    const invalid = provider.invalidPluginEngine;
    const pluginId = provider.pluginEngine?.pluginId ?? invalid?.pluginId;
    if (matchesByokBindingId(record, pluginId)) return true;
    if (hasVerifiedCanonicalId || (record.byokManaged && record.byokBindingId !== undefined)) {
      return !!invalid && pluginId === undefined && record.byokBindingProviderIds?.includes(provider.id) === true;
    }
    if (invalid) return record.byokBindingProviderIds?.includes(provider.id) === true || invalid.ghostId === record.ghostId;
    return provider.pluginEngine?.ghostId === record.ghostId
      && readByokPluginInstallState(provider) !== 'identity-mismatch';
  });
}

export function hasUnidentifiedByokPluginBinding(providers: readonly ByokProvider[]): boolean {
  return providers.some(p => p.invalidPluginEngine && !p.invalidPluginEngine.ghostId && !p.invalidPluginEngine.pluginId);
}

export function hasEligibleByokPluginBinding(provider: ByokProvider): boolean {
  return !!provider.pluginEngine && !provider.invalidPluginEngine
    && provider.upstreamAccess?.state !== 'requires_application';
}

export function boundByokModelsForRecord(
  record: ByokBindingIdentity,
  directory: ReturnType<typeof readByokPluginDirectory>,
): Record<string, string[]> | undefined {
  const bound = directory.providers.filter(provider => !provider.invalidPluginEngine
    && provider.pluginEngine?.ghostId === record.ghostId && matchesByokBindingId(record, provider.pluginEngine.pluginId));
  if (!bound.length) {
    return record.byokManaged || (!directory.authoritative && record.byokBindingProviderIds?.length)
      || referencesByokBinding(directory.providers, record) ? {} : undefined;
  }
  return Object.fromEntries(bound.map(provider => [
    provider.id, directory.live && !directory.pausedPluginProviderIds?.has(provider.id) && hasEligibleByokPluginBinding(provider)
      ? provider.models.filter(model => model.pluginEngine?.wireProtocol === 'anthropic-messages').map(model => model.id) : [],
  ]));
}
