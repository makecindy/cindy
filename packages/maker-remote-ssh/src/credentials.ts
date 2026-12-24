import { promises as fs } from 'node:fs';
import type { BaseAgent } from 'ssh2';

import { loadSsh2 } from './loadSsh2.js';
import {
  resolveAgentEndpoint,
  resolveIdentityFingerprints,
  SSH_AGENT_UNAVAILABLE_CODE,
} from './sshAuthentication.js';
import type { HostConfig, ProxyJumpHop } from './types.js';

export const KEY_FILE_NOT_FOUND_CODE = 'KEY_FILE_NOT_FOUND';
export const KEY_FILE_UNREADABLE_CODE = 'KEY_FILE_UNREADABLE';
export const PINNED_AGENT_FAILED_CODE = 'PINNED_AGENT_FAILED';
export const SSH_CONFIG_AUTH_UNSUPPORTED_CODE = 'SSH_CONFIG_AUTH_UNSUPPORTED';

export interface ResolvedAuth {
  agent?: string | BaseAgent;
  privateKey?: Buffer;
  passphrase?: string;
  label: string;
  pinnedIdentityFiles: string[];
  readAgentAuthOutcome?: () => AgentAuthOutcome;
}

export interface AgentAuthOutcome {
  offeredCount: number | null;
  signedCount: number;
  signFailureCount: number;
}

export async function resolveAuth(host: HostConfig | ProxyJumpHop, readPassphrase?: () => Promise<string | null>): Promise<ResolvedAuth> {
  if (host.sshAuthentication?.unsupportedReason) {
    throwUnsupported(host.sshAuthentication.unsupportedReason);
  }

  if (host.authMethod === 'agent') {
    let allowedFingerprints = host.sshAuthentication?.allowedAgentFingerprints;
    let pinnedIdentityFiles: string[] = [];
    if (allowedFingerprints && allowedFingerprints.length > 0) {
      const allowed = new Set(allowedFingerprints);
      for (const identityFile of host.sshAuthentication?.configuredIdentityFiles ?? []) {
        const resolved = await resolveIdentityFingerprints(identityFile);
        if (resolved.fingerprints.some((fingerprint) => allowed.has(fingerprint))) {
          pinnedIdentityFiles.push(identityFile);
        }
      }
    }

    if (!allowedFingerprints && host.identityFile) {
      const resolved = await resolveIdentityFingerprints(host.identityFile);
      allowedFingerprints = resolved.fingerprints;
      pinnedIdentityFiles = [host.identityFile];
      if (allowedFingerprints.length === 0) {
        const e = new Error(
          `agent + pinned key failed: ${host.identityFile} is not a readable public key `
          + `and its .pub sibling is unavailable or invalid`,
        );
        (e as { code?: string }).code = PINNED_AGENT_FAILED_CODE;
        throw e;
      }
    }

    if (host.sshAuthentication?.identitiesOnly
      && (!allowedFingerprints || allowedFingerprints.length === 0)) {
      throwUnsupported('IdentitiesOnly yes has no public key Cindy can use to pin the agent');
    }

    let endpoint: string;
    try {
      endpoint = await resolveAgentEndpoint(host.sshAuthentication?.identityAgent);
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === SSH_AGENT_UNAVAILABLE_CODE) throw err;
      throwUnsupported((err as Error).message);
    }

    if (allowedFingerprints && allowedFingerprints.length > 0) {
      try {
        await loadSsh2();
        const { createFilteredAgentFromFingerprints } = await import('./filteredAgent.js');
        const filtered = createFilteredAgentFromFingerprints(allowedFingerprints, endpoint);
        return {
          agent: filtered,
          label: allowedFingerprints.length === 1
            ? 'ssh-agent[filtered]'
            : `ssh-agent[filtered:${allowedFingerprints.length}]`,
          pinnedIdentityFiles,
          readAgentAuthOutcome: () => ({
            offeredCount: filtered.lastOfferedCount,
            signedCount: filtered.signedCount,
            signFailureCount: filtered.signFailureCount,
          }),
        };
      } catch (err) {
        throwUnsupported((err as Error).message);
      }
    }
    return { agent: endpoint, label: 'ssh-agent', pinnedIdentityFiles: [] };
  }

  if (host.authMethod === 'key') {
    if (!host.identityFile) {
      throw new Error('authMethod=key requires identityFile');
    }
    let privateKey: Buffer;
    try {
      privateKey = await fs.readFile(host.identityFile);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') {
        const e = new Error(`identity file not found: ${host.identityFile}`);
        (e as { code?: string }).code = KEY_FILE_NOT_FOUND_CODE;
        throw e;
      }
      const e = new Error(`failed to read identityFile ${host.identityFile}: ${(err as Error).message}`);
      (e as { code?: string }).code = KEY_FILE_UNREADABLE_CODE;
      throw e;
    }
    let passphrase: string | undefined;
    if (readPassphrase) {
      const { default: ssh2 } = await loadSsh2();
      const parsed = ssh2.utils.parseKey(privateKey);
      if (parsed instanceof Error && /encrypted.*passphrase/i.test(parsed.message)) {
        passphrase = await readPassphrase() ?? undefined;
        if (!passphrase) {
          throw Object.assign(new Error('SSH private key passphrase was not supplied'), { code: 'SSH_PASSPHRASE_REQUIRED' });
        }
      }
    }
    return {
      privateKey,
      ...(passphrase === undefined ? {} : { passphrase }),
      label: `key:${baseName(host.identityFile)}`,
      pinnedIdentityFiles: [host.identityFile],
    };
  }

  throw new Error(`unsupported authMethod: ${(host as { authMethod: string }).authMethod}`);
}

function throwUnsupported(reason: string): never {
  const error = new Error(
    `SSH config authentication is outside Cindy's supported subset: ${reason}. `
    + 'Terminal ssh may still work with this configuration.',
  );
  (error as { code?: string }).code = SSH_CONFIG_AUTH_UNSUPPORTED_CODE;
  throw error;
}

function baseName(p: string): string {
  const i = Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\'));
  return i >= 0 ? p.slice(i + 1) : p;
}
