import { PROVIDER_CATALOG_RESULT_FIELDS, providerCatalogIpcBindings, type ProviderCatalogIpcDeps } from '../ipc-bindings/provider-catalog.js';
import type { HostFamilyAssembly, HostOwnerIngressPorts } from './context.js';

export type HostProviderCatalogAssemblyPorts = Omit<ProviderCatalogIpcDeps['providerCatalog'], keyof HostOwnerIngressPorts>;

export const providerCatalogFamily: HostFamilyAssembly = {
  family: 'provider-catalog',
  resultFields: PROVIDER_CATALOG_RESULT_FIELDS,
  bind: ctx => providerCatalogIpcBindings({ providerCatalog: { ...ctx.providerCatalog, ...ctx.ownerIngress } }),
};
