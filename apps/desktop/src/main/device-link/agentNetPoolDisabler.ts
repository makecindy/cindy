type AgentNetPoolDisabler = (shareId: string) => Promise<void>;

let disabler: AgentNetPoolDisabler | undefined;

export function setAgentNetPoolDisabler(next: AgentNetPoolDisabler | undefined): void {
  disabler = next;
}

export async function disableAgentNetPoolShare(shareId: string): Promise<void> {
  if (!disabler) throw new Error('Native pool revocation is unavailable');
  await disabler(shareId);
}
