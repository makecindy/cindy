import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DeviceCertificate } from '@cindy/agent-net-protocol';
import type {
  AgentNetNodeIdentityStore,
  AgentNetStoredIdentity,
} from '../../../desktop/src/main/device-link/agentNetNode.js';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import {
  parseRelaySecrets,
  RELAY_CONFIG_DIR,
  type RelaySecrets,
} from '../../../desktop/src/main/device-link/selfHostedRelayConfigCore.js';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';

interface LegacyStoredIdentity {
  version: 1;
  seed: string;
  agentNet?: {
    certificate: DeviceCertificate;
    rootPublicKey: string;
    signingPrivateKey: string;
    transportPrivateKey: string;
  };
}

export interface HostAgentNetCredentialStore {
  read(key: string): string | null;
  write(key: string, value: string, assertCommit?: () => void): void;
  encrypt(value: string): string;
  decrypt(value: string): string;
}

export function officialAgentNetSlot(realm: 'cn' | 'global', base: string): string {
  const normalized = base.replace(/\/+$/, '');
  const bytes = createHash('sha256')
    .update(JSON.stringify(['cindy-agent-net/official-vault/2', realm, normalized]))
    .digest()
    .subarray(0, 16);
  bytes[6] = (bytes[6]! & 15) | 0x40;
  bytes[8] = (bytes[8]! & 63) | 0x80;
  const hex = bytes.toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export function legacyHostAgentNetKey(base: string, subject: string): string {
  const hex = createHash('sha256')
    .update(JSON.stringify(['cindy-agent-net/node-identity/1', base, subject]))
    .digest('hex')
    .slice(0, 32);
  return `agent-net-${hex}`;
}

export function officialAgentNetSecretsPath(
  profileDir: string,
  subject: string,
  realm: 'cn' | 'global',
  base: string,
): string {
  return ownerScopedPath(profileDir, subject, RELAY_CONFIG_DIR, 'secrets', `${officialAgentNetSlot(realm, base)}.enc`);
}

export function officialAgentNetLockPath(
  profileDir: string,
  subject: string,
  realm: 'cn' | 'global',
  base: string,
): string {
  return ownerScopedPath(
    profileDir,
    subject,
    RELAY_CONFIG_DIR,
    'secrets',
    `${officialAgentNetSlot(realm, base)}.initialize.lock`,
  );
}

export function officialAgentNetDirectoryCachePath(
  profileDir: string,
  subject: string,
  realm: 'cn' | 'global',
  base: string,
): string {
  return ownerScopedPath(profileDir, subject, RELAY_CONFIG_DIR, 'agent-net', officialAgentNetSlot(realm, base), 'directory.json');
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0;
}

function isValidStoredAgentNet(
  value: unknown,
  requireVersion2: boolean,
): value is NonNullable<AgentNetStoredIdentity['agentNet']> {
  if (!value || typeof value !== 'object') return false;
  const record = value as Record<string, unknown>;
  if (requireVersion2 && record.version !== 2) return false;
  if (
    !isNonEmptyString(record.rootPublicKey)
    || !isNonEmptyString(record.signingPrivateKey)
    || !isNonEmptyString(record.transportPrivateKey)
  ) {
    return false;
  }
  const cert = record.certificate as Record<string, unknown> | null | undefined;
  if (!cert || typeof cert !== 'object') return false;
  return (
    isNonEmptyString(cert.deviceId)
    && isNonEmptyString(cert.networkId)
    && isNonEmptyString(cert.subject)
    && isNonEmptyString(cert.signingKey)
    && isNonEmptyString(cert.transportKey)
    && isNonEmptyString(cert.signature)
    && typeof cert.issuedAt === 'number'
    && Number.isFinite(cert.issuedAt)
    && typeof cert.expiresAt === 'number'
    && Number.isFinite(cert.expiresAt)
  );
}

function readOfficialSecretsFile(file: string, store: Pick<HostAgentNetCredentialStore, 'decrypt'>): RelaySecrets | null {
  let ciphertext: string;
  try {
    ciphertext = fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  let parsed: RelaySecrets | null;
  try {
    parsed = parseRelaySecrets(store.decrypt(ciphertext));
  } catch {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  if (!parsed) throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  if (parsed.agentNet !== undefined && !isValidStoredAgentNet(parsed.agentNet, true)) {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  return parsed;
}

function readLegacyHostIdentity(
  key: string,
  store: Pick<HostAgentNetCredentialStore, 'read'>,
): LegacyStoredIdentity | null {
  let raw: string | null;
  try {
    raw = store.read(key);
  } catch {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  if (!raw) return null;
  let value: LegacyStoredIdentity;
  try {
    value = JSON.parse(raw) as LegacyStoredIdentity;
  } catch {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  if (value?.version !== 1 || typeof value.seed !== 'string' || !value.seed) {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  if (value.agentNet !== undefined && !isValidStoredAgentNet(value.agentNet, false)) {
    throw new Error('AGENT_NET_IDENTITY_UNREADABLE');
  }
  return value;
}

function legacyMatchesDevice(legacy: LegacyStoredIdentity, subject: string, deviceId: string): boolean {
  return Boolean(
    legacy.agentNet
    && legacy.agentNet.certificate.deviceId === deviceId
    && legacy.agentNet.certificate.subject === subject,
  );
}

function toOfficialStoredIdentity(
  slot: string,
  deviceId: string,
  secrets: RelaySecrets,
  retiredDeviceIds: readonly string[],
): AgentNetStoredIdentity {
  const enrolled = secrets.agentNet && retiredDeviceIds.includes(secrets.agentNet.certificate.deviceId)
    ? undefined
    : secrets.agentNet;
  if (enrolled && !enrolled.certificate.networkId.startsWith('account:')) {
    throw new Error('AGENT_NET_IDENTITY_MISMATCH');
  }
  const seedContext = retiredDeviceIds.length > 0 ? `${slot}/replacement/${deviceId}` : slot;
  return {
    seed: secrets.seed,
    seedContext,
    ...(enrolled ? {
      agentNet: {
        certificate: enrolled.certificate,
        rootPublicKey: enrolled.rootPublicKey,
        signingPrivateKey: enrolled.signingPrivateKey,
        transportPrivateKey: enrolled.transportPrivateKey,
      },
    } : {}),
  };
}

function writeOfficialSecretsAtomically(
  file: string,
  store: Pick<HostAgentNetCredentialStore, 'encrypt'>,
  secrets: RelaySecrets,
  assertWritable: () => void,
): void {
  assertWritable();
  const encrypted = store.encrypt(JSON.stringify(secrets));
  assertWritable();
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const temp = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(temp, encrypted, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    assertWritable();
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function createHostOfficialAgentNetIdentityStore(deps: {
  profileDir: () => string;
  realm: () => 'cn' | 'global';
  credentials: () => Promise<HostAgentNetCredentialStore>;
  retiredDeviceIds: () => readonly string[];
  assertWritable: (subject: string) => void;
}): AgentNetNodeIdentityStore {
  const withLock = async <T>(
    subject: string,
    realm: 'cn' | 'global',
    base: string,
    operation: (store: HostAgentNetCredentialStore) => Promise<T> | T,
  ): Promise<T> => {
    const assertCurrent = () => deps.assertWritable(subject);
    assertCurrent();
    const store = await deps.credentials();
    assertCurrent();
    const lockFile = officialAgentNetLockPath(deps.profileDir(), subject, realm, base);
    fs.mkdirSync(path.dirname(lockFile), { recursive: true, mode: 0o700 });
    assertCurrent();
    return withCrossProcessLock(
      lockFile,
      { label: 'agent-net-identity', waitMs: 3000, beforeAttempt: assertCurrent },
      async (status) => {
        assertCurrent();
        if (!status.held) throw new Error('AGENT_NET_IDENTITY_BUSY');
        return operation(store);
      },
    );
  };

  return {
    async read({ base, subject, deviceId }) {
      const store = await deps.credentials();
      const realm = deps.realm();
      const slot = officialAgentNetSlot(realm, base);
      const officialFile = officialAgentNetSecretsPath(deps.profileDir(), subject, realm, base);
      const official = readOfficialSecretsFile(officialFile, store);
      if (official) {
        return toOfficialStoredIdentity(slot, deviceId, official, deps.retiredDeviceIds());
      }
      const legacyKey = legacyHostAgentNetKey(base, subject);
      const legacy = readLegacyHostIdentity(legacyKey, store);
      if (!legacy || !legacyMatchesDevice(legacy, subject, deviceId)) return null;
      return {
        seed: legacy.seed,
        seedContext: legacyKey,
        ...(legacy.agentNet ? { agentNet: legacy.agentNet } : {}),
      };
    },

    async ensureSeed({ base, subject, deviceId }) {
      const store = await deps.credentials();
      const realm = deps.realm();
      const slot = officialAgentNetSlot(realm, base);
      const officialFile = officialAgentNetSecretsPath(deps.profileDir(), subject, realm, base);
      const official = readOfficialSecretsFile(officialFile, store);
      if (official) {
        return toOfficialStoredIdentity(slot, deviceId, official, deps.retiredDeviceIds());
      }
      const legacyKey = legacyHostAgentNetKey(base, subject);
      const legacy = readLegacyHostIdentity(legacyKey, store);
      if (legacy && legacyMatchesDevice(legacy, subject, deviceId)) {
        return {
          seed: legacy.seed,
          seedContext: legacyKey,
          ...(legacy.agentNet ? { agentNet: legacy.agentNet } : {}),
        };
      }
      return withLock(subject, realm, base, (lockedStore) => {
        const latestOfficial = readOfficialSecretsFile(officialFile, lockedStore);
        if (latestOfficial) {
          return toOfficialStoredIdentity(slot, deviceId, latestOfficial, deps.retiredDeviceIds());
        }
        const latestLegacy = readLegacyHostIdentity(legacyKey, lockedStore);
        if (latestLegacy && legacyMatchesDevice(latestLegacy, subject, deviceId)) {
          return {
            seed: latestLegacy.seed,
            seedContext: legacyKey,
            ...(latestLegacy.agentNet ? { agentNet: latestLegacy.agentNet } : {}),
          };
        }
        const created: RelaySecrets = {
          credential: 'agent-net-only',
          seed: randomBytes(32).toString('base64url'),
        };
        writeOfficialSecretsAtomically(officialFile, lockedStore, created, () => deps.assertWritable(subject));
        return toOfficialStoredIdentity(slot, deviceId, created, deps.retiredDeviceIds());
      });
    },

    async saveEnrollment({ base, subject, deviceId, expectedSeed, agentNet }) {
      const realm = deps.realm();
      const slot = officialAgentNetSlot(realm, base);
      const officialFile = officialAgentNetSecretsPath(deps.profileDir(), subject, realm, base);
      const legacyKey = legacyHostAgentNetKey(base, subject);
      return withLock(subject, realm, base, (lockedStore) => {
        const latestOfficial = readOfficialSecretsFile(officialFile, lockedStore);
        if (latestOfficial) {
          if (latestOfficial.seed !== expectedSeed) throw new Error('AGENT_NET_IDENTITY_CHANGED');
          const next: RelaySecrets = {
            ...latestOfficial,
            agentNet: {
              version: 2,
              certificate: agentNet.certificate,
              rootPublicKey: agentNet.rootPublicKey,
              signingPrivateKey: agentNet.signingPrivateKey,
              transportPrivateKey: agentNet.transportPrivateKey,
            },
          };
          writeOfficialSecretsAtomically(officialFile, lockedStore, next, () => deps.assertWritable(subject));
          return toOfficialStoredIdentity(slot, deviceId, next, deps.retiredDeviceIds());
        }
        const latestLegacy = readLegacyHostIdentity(legacyKey, lockedStore);
        if (latestLegacy && legacyMatchesDevice(latestLegacy, subject, deviceId) && latestLegacy.seed === expectedSeed) {
          const next: LegacyStoredIdentity = {
            ...latestLegacy,
            agentNet,
          };
          lockedStore.write(legacyKey, JSON.stringify(next), () => deps.assertWritable(subject));
          return {
            seed: next.seed,
            seedContext: legacyKey,
            agentNet,
          };
        }
        throw new Error('AGENT_NET_IDENTITY_CHANGED');
      });
    },
  };
}
