export interface LocalAnthropicPoolReadInput {
  hasConnectedLocalAnthropic: boolean;
  hasVisibleLocalAnthropicModel: boolean;
  localAnthropicGroupPresent: boolean;
  deviceId: string | null | undefined;
  taskStarted: boolean;
  mixedCatalog: boolean;
  sshProviderFilterActive: boolean;
}

/** Whether a local Anthropic account-pool read has a visible local consumer. */
export function shouldReadLocalAnthropicPool(input: LocalAnthropicPoolReadInput): boolean {
  return input.hasConnectedLocalAnthropic
    && input.hasVisibleLocalAnthropicModel
    && !input.localAnthropicGroupPresent
    && !input.deviceId
    && !input.taskStarted
    && !input.mixedCatalog
    && !input.sshProviderFilterActive;
}
