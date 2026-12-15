import { PROVIDER_CATALOG_RESULT_FIELDS, providerCatalogIpcBindings, type ProviderCatalogIpcDeps } from '../ipc-bindings/provider-catalog.js';
import type { HostFamilyAssembly, HostOwnerIngressPorts } from './context.js';

export type HostProviderCatalogAssemblyPorts = Omit<ProviderCatalogIpcDeps['providerCatalog'], keyof HostOwnerIngressPorts>;

declare module './family-ports.js' {
  interface HostFamilySources { readonly providerCatalog: HostProviderCatalogAssemblyPorts; }
}

export const providerCatalogFamily = {
  ports: { providerCatalog: 'lazy' },
  family: 'provider-catalog',
  resultFields: PROVIDER_CATALOG_RESULT_FIELDS,
  bind: ctx => providerCatalogIpcBindings({ providerCatalog: { ...ctx.providerCatalog, ...ctx.ownerIngress } }),
} satisfies HostFamilyAssembly;
