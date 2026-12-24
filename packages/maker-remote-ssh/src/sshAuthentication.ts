import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { loadSsh2 } from './loadSsh2.js';
import type { HostConfig, ProxyJumpHop } from './types.js';

const MAX_PUBLIC_KEY_BYTES = 64 * 1024;
const OPENSSH_PUBLIC_KEY_PATTERN = /^(?:ssh-|ecdsa-|sk-)[^\s]+\s+[A-Za-z0-9+/=]+(?:\s|$)/;
const RFC4716_BEGIN = '---- BEGIN SSH2 PUBLIC KEY ----';
const RFC4716_END = '---- END SSH2 PUBLIC KEY ----';

export const SSH_AGENT_UNAVAILABLE_CODE = 'SSH_AGENT_UNAVAILABLE';

export type AgentUnavailableReason = 'environment-unset' | 'endpoint-empty' | 'endpoint-unavailable';

export const CINDY_DEFAULT_IDENTITY_NAMES = [
  'id_rsa',
  'id_ecdsa',
  'id_ecdsa_sk',
  'id_ed25519',
  'id_ed25519_sk',
] as const;

export interface IdentityFingerprintResolution {
  fingerprints: string[];
  missing: boolean;
  invalid: boolean;
}

function normalizeRfc4716PublicKey(text: string): string | null {
  const lines = text.split(/\r?\n/);
  if (lines[0]?.trim() !== RFC4716_BEGIN) return null;
  const endIndex = lines.findIndex((line, index) => index > 0 && line.trim() === RFC4716_END);
  if (endIndex < 0) return null;
  const encoded: string[] = [];
  let headerContinuation = false;
  for (const rawLine of lines.slice(1, endIndex)) {
    const line = rawLine.trim();
    if (headerContinuation) {
      headerContinuation = line.endsWith('\\');
      continue;
    }
    if (/^[^:\s]{1,64}:(?:\s|$)/.test(line)) {
      headerContinuation = line.endsWith('\\');
      continue;
    }
    if (line) encoded.push(line);
  }
  const base64 = encoded.join('');
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(base64)) return null;
  const blob = Buffer.from(base64, 'base64');
  if (blob.length < 4) return null;
  const typeLength = blob.readUInt32BE(0);
  if (typeLength < 3 || typeLength > blob.length - 4) return null;
  const keyType = blob.subarray(4, 4 + typeLength).toString('latin1');
  if (!/^(?:ssh-|ecdsa-|sk-)[^\s]+$/.test(keyType)) return null;
  return `${keyType} ${base64}`;
}

function parsablePublicKeyText(text: string): string | null {
  if (OPENSSH_PUBLIC_KEY_PATTERN.test(text)) return text;
  return normalizeRfc4716PublicKey(text);
}

async function fingerprintPublicKeyFile(filePath: string): Promise<{
  fingerprint?: string;
  missing: boolean;
  invalid: boolean;
}> {
  let handle: Awaited<ReturnType<typeof fs.open>>;
  try {
    handle = await fs.open(filePath, 'r');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
      return { missing: true, invalid: false };
    }
    return { missing: false, invalid: true };
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_PUBLIC_KEY_BYTES) {
      return { missing: false, invalid: true };
    }
    const buffer = Buffer.alloc(stat.size);
    const { bytesRead } = await handle.read(buffer, 0, stat.size, 0);
    const text = buffer.subarray(0, bytesRead).toString('utf8').trim();
    const keyText = parsablePublicKeyText(text);
    if (keyText === null) {
      return { missing: false, invalid: true };
    }
    const { default: ssh2 } = await loadSsh2();
    const parsed = ssh2.utils.parseKey(keyText);
    if (parsed instanceof Error) return { missing: false, invalid: true };
    const key = Array.isArray(parsed) ? parsed[0] : parsed;
    if (!key) return { missing: false, invalid: true };
    const { sshFingerprint } = await import('./filteredAgent.js');
    return { fingerprint: sshFingerprint(key), missing: false, invalid: false };
  } catch {
    return { missing: false, invalid: true };
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export async function resolveIdentityFingerprints(
  identityPath: string,
): Promise<IdentityFingerprintResolution> {
  const candidates = identityPath.toLowerCase().endsWith('.pub')
    ? [identityPath]
    : [identityPath, `${identityPath}.pub`];
  let anyPresent = false;
  let anyInvalid = false;
  for (const candidate of candidates) {
    const result = await fingerprintPublicKeyFile(candidate);
    if (!result.missing) anyPresent = true;
    if (result.invalid) anyInvalid = true;
    if (result.fingerprint) {
      return { fingerprints: [result.fingerprint], missing: false, invalid: false };
    }
  }
  return {
    fingerprints: [],
    missing: !anyPresent,
    invalid: anyPresent && anyInvalid,
  };
}

export function defaultIdentityPaths(): string[] {
  return CINDY_DEFAULT_IDENTITY_NAMES.map((name) => path.join(os.homedir(), '.ssh', name));
}

export function defaultAgentEndpoint(): string | undefined {
  if (process.platform === 'win32') return '\\\\.\\pipe\\openssh-ssh-agent';
  return process.env.SSH_AUTH_SOCK;
}

function expandEnvironment(value: string): { value?: string; error?: string } {
  let missing = false;
  const expanded = value.replace(
    /\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/g,
    (_match, braced: string | undefined, plain: string | undefined) => {
      const name = braced ?? plain!;
      const replacement = process.env[name];
      if (replacement === undefined) {
        missing = true;
        return '';
      }
      return replacement;
    },
  );
  return missing
    ? { error: 'the configured IdentityAgent environment variable is not set' }
    : { value: expanded };
}

export function previewAgentEndpoint(identityAgent?: string): {
  endpoint?: string;
  unsupportedReason?: string;
  unavailableReason?: string;
  unavailableReasonCode?: AgentUnavailableReason;
  explicit: boolean;
} {
  if (identityAgent === undefined) {
    return { endpoint: defaultAgentEndpoint(), explicit: false };
  }
  if (identityAgent === 'none') {
    return {
      unsupportedReason: 'IdentityAgent none disables SSH Agent authentication',
      explicit: true,
    };
  }
  if (identityAgent.includes('%')) {
    return {
      unsupportedReason: 'Cindy does not support percent-token expansion in IdentityAgent',
      explicit: true,
    };
  }
  const source = identityAgent === 'SSH_AUTH_SOCK' ? '$SSH_AUTH_SOCK' : identityAgent;
  const expanded = expandEnvironment(source);
  if (expanded.error) {
    return { unavailableReason: expanded.error, unavailableReasonCode: 'environment-unset', explicit: true };
  }
  let endpoint = expanded.value!;
  if (endpoint === '~') endpoint = os.homedir();
  else if (endpoint.startsWith('~/') || endpoint.startsWith('~\\')) {
    endpoint = path.join(os.homedir(), endpoint.slice(2).replace(/\\/g, '/'));
  }
  if (!endpoint) {
    return {
      unavailableReason: 'the configured IdentityAgent endpoint is empty',
      unavailableReasonCode: 'endpoint-empty', explicit: true,
    };
  }
  return { endpoint, explicit: true };
}

function throwAgentUnavailable(reason: string, agentUnavailableReason?: AgentUnavailableReason): never {
  const error = new Error(reason);
  Object.assign(error, { code: SSH_AGENT_UNAVAILABLE_CODE, agentUnavailableReason });
  throw error;
}

export async function resolveAgentEndpoint(identityAgent?: string): Promise<string> {
  const preview = previewAgentEndpoint(identityAgent);
  if (preview.unsupportedReason) throw new Error(preview.unsupportedReason);
  if (preview.unavailableReason) {
    throwAgentUnavailable(preview.unavailableReason, preview.unavailableReasonCode);
  }
  if (!preview.endpoint) {
    throwAgentUnavailable(
      process.platform === 'win32'
        ? 'OpenSSH agent named pipe not available. Start the "OpenSSH Authentication Agent" service.'
        : '$SSH_AUTH_SOCK is not set. Start ssh-agent and `ssh-add` your key first.',
    );
  }
  if (preview.explicit && process.platform !== 'win32') {
    try {
      const stat = await fs.stat(preview.endpoint);
      if (!stat.isSocket()) throw new Error('not a socket');
    } catch {
      throwAgentUnavailable('the configured IdentityAgent endpoint is unavailable', 'endpoint-unavailable');
    }
  }
  return preview.endpoint;
}

export function effectiveAuthenticationFingerprint(host: HostConfig | ProxyJumpHop): string {
  if (host.authMethod === 'key') {
    return JSON.stringify({
      method: 'key',
      identityFile: host.identityFile ?? null,
      unsupportedReason: host.sshAuthentication?.unsupportedReason ?? null,
    });
  }
  const metadata = host.sshAuthentication;
  const endpoint = previewAgentEndpoint(metadata?.identityAgent);
  return JSON.stringify({
    method: 'agent',
    marker: metadata?.marker ?? null,
    explicitPin: host.identityFile ?? null,
    identitiesOnly: metadata?.identitiesOnly ?? false,
    endpoint: endpoint.endpoint ?? null,
    endpointUnsupported: endpoint.unsupportedReason ?? null,
    endpointUnavailable: endpoint.unavailableReason ?? null,
    configuredIdentityFiles: metadata?.configuredIdentityFiles ?? [],
    allowedAgentFingerprints: metadata?.allowedAgentFingerprints ?? null,
    unsupportedReason: metadata?.unsupportedReason ?? null,
  });
}
