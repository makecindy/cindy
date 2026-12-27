import { vi } from 'vitest';

export function mockSharingVaultState() {
  let emitRelay: ((state: unknown) => void) | undefined;
  const relayState = (sharingVault: boolean) => ({
    agentNetEnabled: true,
    agentNetOnlyEncrypted: false,
    ...(sharingVault ? { agentNetLocalCredentialsUnreadable: { identity: false, sharingVault: true } } : {}),
  });
  Object.assign(window.electronAPI, {
    selfHostedRelay: {
      command: vi.fn(async () => ({ state: relayState(false) })),
      onChanged: (callback: (state: unknown) => void) => {
        emitRelay = callback;
        return () => { emitRelay = undefined; };
      },
    },
  });
  return (unreadable: boolean) => emitRelay?.(relayState(unreadable));
}
