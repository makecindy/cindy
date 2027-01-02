import { registeredHostProviderGroupOwner } from '../provider-group/provider-group.js';

export function wireProviderGroup(host: object) {
  return {
    providerGroupCommand: () => registeredHostProviderGroupOwner(host)?.providerGroupCommand() ?? null,
    providerGroup: () => registeredHostProviderGroupOwner(host)?.providerGroup() ?? null,
  };
}
