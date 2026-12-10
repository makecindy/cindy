import type { FamilyPortRegistration } from './family-ports.js';

export interface HostProviderGroupReplyPorts {
  readonly replySources: readonly [() => unknown, ...(() => unknown)[]];
}

declare module './family-ports.js' {
  interface HostFamilySources { readonly providerGroup?: () => HostProviderGroupReplyPorts | null; }
  interface HostFamilyPorts { readonly providerGroup: () => HostProviderGroupReplyPorts | null; }
}

export const providerGroupPorts = {
  family: 'provider-group',
  ports: { providerGroup: s => () => s.providerGroup?.() ?? null },
} satisfies FamilyPortRegistration;
