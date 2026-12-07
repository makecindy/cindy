import type { ProviderView } from '@cindy/model-providers';
import { extractIpcError } from '@/utils/ipcError';

export const sshCodexReadinessErrorKeys = {
  'codex-not-installed': 'settings.remote.startSession.codexNotInstalled',
  'codex-incompatible': 'settings.remote.startSession.codexIncompatible',
  'codex-not-signed-in': 'settings.remote.startSession.codexNotSignedIn',
  'codex-daemon-unavailable': 'settings.remote.startSession.codexDaemonUnavailable',
  'ssh-trust-required': 'settings.remote.startSession.sshTrustRequired',
  'ssh-passphrase-required': 'settings.remote.startSession.sshPassphraseRequired',
} as const;

export type SshCodexReadinessError = keyof typeof sshCodexReadinessErrorKeys;

export function classifySshCodexReadinessError(error: unknown): SshCodexReadinessError | undefined {
  switch (extractIpcError(error)?.code) {
    case 'REMOTE_CODEX_NOT_INSTALLED': return 'codex-not-installed';
    case 'REMOTE_CODEX_INCOMPATIBLE': return 'codex-incompatible';
    case 'REMOTE_CODEX_NOT_SIGNED_IN': return 'codex-not-signed-in';
    case 'REMOTE_CODEX_DAEMON_UNAVAILABLE': return 'codex-daemon-unavailable';
    case 'SSH_HOST_UNVERIFIED':
    case 'SSH_HOST_KEY_MISMATCH': return 'ssh-trust-required';
    case 'SSH_PASSPHRASE_REQUIRED': return 'ssh-passphrase-required';
  }
}

/** Host Codex catalog for an SSH project. `idle` means it has not been read yet. */
export interface SshCodexCatalog {
  providers: ProviderView[];
  status: 'idle' | 'loading' | 'error' | 'ready';
  readinessError?: SshCodexReadinessError;
  refresh: () => void;
}

/**
 * Model catalog for an SSH project. Codex runs on the host's native login, so its
 * models come only from the host; Claude Code and Pi keep the controller catalog.
 * Replacing only the Codex models keeps the other engines selectable from a Codex draft.
 */
export function mergeSshCodexCatalog(
  local: readonly ProviderView[],
  remoteCodex: readonly ProviderView[],
): ProviderView[] {
  const remoteById = new Map(remoteCodex.map((provider) => [provider.id, provider]));
  const merged: ProviderView[] = [];
  for (const provider of local) {
    const otherAgents = provider.agents.filter((agent) => agent !== 'codex');
    const remote = remoteById.get(provider.id);
    if (remote) {
      remoteById.delete(provider.id);
      // The host login must not enable disconnected or suspended local routes.
      merged.push(provider.connected && !provider.suspended && otherAgents.length > 0
        ? {
            ...remote,
            agents: [...otherAgents, 'codex'],
            routing: { ...provider.routing, codex: remote.routing.codex },
            models: { ...provider.models, codex: remote.models.codex ?? [] },
          }
        : remote);
      continue;
    }
    if (otherAgents.length === 0) continue;
    const models = { ...provider.models };
    const routing = { ...provider.routing };
    delete models.codex;
    delete routing.codex;
    merged.push({ ...provider, agents: otherAgents, models, routing });
  }
  merged.push(...remoteById.values());
  return merged;
}
