import type { IpcMainInvokeEvent } from 'electron';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { captureProfileDirectory } from './product-token-usage/revocationCore.js';
import type { CredentialLease, createCredentialFiles } from './stage5CredentialsCore.js';

export interface VaultWindow {
  files: ReturnType<typeof createCredentialFiles>;
  serviceProfile(): string;
  capture(event: IpcMainInvokeEvent): CredentialLease & { id?: string };
}

export type VaultConnection = { owner: HostIpcOwnerStamp; current(): boolean };

function unavailable(): never {
  throw new Error('Credential intent unavailable');
}

export async function invokeVaultWindow(
  vault: VaultWindow | undefined,
  event: IpcMainInvokeEvent,
  document: { id: string; signal: AbortSignal },
  connection: VaultConnection | undefined,
  channel: 'safe-storage-store' | 'safe-storage-remove',
  args: readonly unknown[],
  invoke: (intent: { key: string; profile: string; ticket: string }) => Promise<unknown>,
) {
  const store = channel === 'safe-storage-store';
  try {
    if (!vault || !connection || args.length !== (store ? 2 : 1)) unavailable();
    const [key, value] = args;
    if (typeof key !== 'string') unavailable();
    const origin = vault.capture(event);
    if (origin.caller !== 'window' || origin.id !== document.id || !origin.ownerScope ||
        !matchesHostIpcOwnerStamp(origin.ownerScope, connection.owner)) unavailable();
    const profile = captureProfileDirectory(vault.serviceProfile()).identity;
    const current = () => {
      document.signal.throwIfAborted();
      origin.assertCurrent();
      if (!connection.current() || captureProfileDirectory(vault.serviceProfile()).identity !== profile) unavailable();
    };
    const lease: CredentialLease = {
      ...origin, assertCurrent: current, assertDelivery: current,
      async prepareIntent() {
        current();
        const issued = await invoke({ key, profile, ticket: '' }) as { ticket: unknown; granted: unknown };
        current();
        const ticket = issued?.ticket;
        if (issued?.granted !== false || typeof ticket !== 'string' || !/^[a-f0-9-]{36}$/.test(ticket)) unavailable();
        let consumed = false;
        return async () => {
          current();
          if (consumed) unavailable();
          consumed = true;
          const reply = await invoke({ key, profile, ticket }) as { ticket: unknown; granted: unknown };
          current();
          if (reply?.granted !== true || reply.ticket !== ticket) unavailable();
        };
      },
    };
    if (store) return typeof value === 'string' && await vault.files.store(lease, key, value);
    return await vault.files.remove(lease, key);
  } catch {
    return store ? false : { success: false, error: 'remove_failed' };
  }
}
