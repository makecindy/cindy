import fs from 'node:fs';

import {
  ghostInstallApprovalToken,
  normalizedOidcTokenHosts,
  type GhostInstallApproval,
} from '../../shared/ghost.js';
import { atomicWriteFileSync } from '../utils/atomicWriteFile.js';

const STORE_VERSION = 1 as const;
const SHA256_RE = /^[a-f0-9]{64}$/;
const MAX_ENTRIES = 256;
const MAX_HOSTS = 16;
const MAX_HOST_LENGTH = 253;
const MAX_REVISION_LENGTH = 128;

export const DEBUG_IDENTITY_CONFIRMATIONS_FILE = 'debug-confirmations.v1.json';

export interface DebugIdentityConfirmation {
  approvalRevision: string;
  packageSha256: string;
  rawManifestSha256: string;
  hosts: string[];
}

export interface DebugIdentityConfirmationStore {
  read(instanceKey: string): DebugIdentityConfirmation | null;
  record(instanceKey: string, confirmation: DebugIdentityConfirmation): void;
  clear(instanceKey: string): void;
}

export function debugIdentityConfirmationFor(input: {
  approval: GhostInstallApproval | undefined;
  packageSha256: string | null | undefined;
  rawManifestSha256: string | null | undefined;
  hosts: readonly string[];
}): DebugIdentityConfirmation | null {
  if (input.approval?.state !== 'approved') return null;
  if (!input.packageSha256 || !SHA256_RE.test(input.packageSha256)) return null;
  if (!input.rawManifestSha256 || !SHA256_RE.test(input.rawManifestSha256)) return null;
  const hosts = normalizedOidcTokenHosts(input.hosts);
  if (hosts.length === 0) return null;
  return {
    approvalRevision: ghostInstallApprovalToken(input.approval),
    packageSha256: input.packageSha256,
    rawManifestSha256: input.rawManifestSha256,
    hosts,
  };
}

export function matchesDebugIdentityConfirmation(
  recorded: DebugIdentityConfirmation | null,
  current: DebugIdentityConfirmation | null,
): boolean {
  if (!recorded || !current) return false;
  return recorded.approvalRevision === current.approvalRevision
    && recorded.packageSha256 === current.packageSha256
    && recorded.rawManifestSha256 === current.rawManifestSha256
    && recorded.hosts.length === current.hosts.length
    && recorded.hosts.every((host, index) => host === current.hosts[index]);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function parseConfirmation(value: unknown): DebugIdentityConfirmation | null {
  if (!isPlainObject(value)) return null;
  const { approvalRevision, packageSha256, rawManifestSha256, hosts } = value;
  if (typeof approvalRevision !== 'string' || approvalRevision.length === 0 || approvalRevision.length > MAX_REVISION_LENGTH) {
    return null;
  }
  if (typeof packageSha256 !== 'string' || !SHA256_RE.test(packageSha256)) return null;
  if (typeof rawManifestSha256 !== 'string' || !SHA256_RE.test(rawManifestSha256)) return null;
  if (!Array.isArray(hosts) || hosts.length === 0 || hosts.length > MAX_HOSTS) return null;
  if (!hosts.every((host) => typeof host === 'string' && host.length > 0 && host.length <= MAX_HOST_LENGTH)) return null;
  return { approvalRevision, packageSha256, rawManifestSha256, hosts: normalizedOidcTokenHosts(hosts) };
}

function readEntries(filePath: string): Record<string, unknown> {
  let text: string;
  try {
    text = fs.readFileSync(filePath, 'utf8');
  } catch {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isPlainObject(parsed) || parsed.version !== STORE_VERSION || !isPlainObject(parsed.entries)) return {};
    return { ...parsed.entries };
  } catch {
    return {};
  }
}

export function createDebugIdentityConfirmationStore(filePath: () => string): DebugIdentityConfirmationStore {
  const write = (entries: Record<string, unknown>) => {
    atomicWriteFileSync(filePath(), `${JSON.stringify({ version: STORE_VERSION, entries }, null, 2)}\n`);
  };
  return {
    read(instanceKey) {
      const entries = readEntries(filePath());
      return Object.hasOwn(entries, instanceKey) ? parseConfirmation(entries[instanceKey]) : null;
    },
    record(instanceKey, confirmation) {
      const entries = readEntries(filePath());
      delete entries[instanceKey];
      const kept = Object.entries(entries).slice(-(MAX_ENTRIES - 1));
      write({
        ...Object.fromEntries(kept),
        [instanceKey]: { ...confirmation, hosts: normalizedOidcTokenHosts(confirmation.hosts) },
      });
    },
    clear(instanceKey) {
      const entries = readEntries(filePath());
      if (!Object.hasOwn(entries, instanceKey)) return;
      delete entries[instanceKey];
      write(entries);
    },
  };
}
