export interface ActiveSelfHostedRelay {
  relayId: string;
  scopeKey?: string;
  name: string;
  baseUrl: string;
  role: 'owner' | 'member';
  credential: string;
  deviceId: string;
  signingSeed: string;
  ownerPublicKey: string;
}

let source: (() => ActiveSelfHostedRelay | null) | null = null;

export function setSelfHostedRelaySource(next: (() => ActiveSelfHostedRelay | null) | null): void {
  source = next;
}

export function activeSelfHostedRelay(): ActiveSelfHostedRelay | null {
  return source ? source() : null;
}

export function isAgentNetOnlyRelay(relay: Pick<ActiveSelfHostedRelay, 'credential'> | null): boolean {
  return relay !== null && relay.credential === '';
}
