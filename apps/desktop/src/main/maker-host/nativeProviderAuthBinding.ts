import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import { platform as hostPlatform } from 'node:os';
import path from 'node:path';

import { activeDataOwnerId, isOwnerBoundaryPending } from '../ownerContext.js';
import { LOCAL_PROFILE_DATA_OWNER_ID as LOCAL_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';
import { userDataPath } from '../userDataPath.js';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import {
  isConnectionSourceKind,
  NATIVE_PROVIDER_CONNECTION_SOURCE,
  type ConnectionSourceKind,
  type NativeHarnessInheritedProviderId,
  type NativeProviderId,
} from './model-discovery/connection-source.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

const NATIVE_BINDING_HOST_PLATFORM = hostPlatform();
const rejectedCredentialFallback = new Map<string, string>();

const NATIVE_PROVIDER_IDS = [
  'anthropic',
  'openai',
  'xai',
] as const satisfies readonly NativeProviderId[];
type BindingFile = Partial<Record<NativeProviderId, string>> & {
  legacyClaimOwner?: string;
  legacyClaimToken?: string;
  revoked?: Partial<Record<NativeProviderId, string>>;
  rejectedCredentialDigests?: Partial<Record<NativeProviderId, string>>;
  selfAuthorized?: Partial<Record<NativeProviderId, string>>;
  sources?: Partial<Record<NativeProviderId, ConnectionSourceKind>>;
  sharedSystemCredential?: Partial<Record<NativeProviderId, string>>;
  instanceIsolatedCredential?: Partial<Record<NativeProviderId, string>>;
};

function sharedSystemCredentialOwners(
  bindings: BindingFile,
): Partial<Record<NativeProviderId, string>> {
  const value = bindings.sharedSystemCredential;
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function instanceIsolatedCredentialOwners(
  bindings: BindingFile,
): Partial<Record<NativeProviderId, string>> {
  const value = bindings.instanceIsolatedCredential;
  return value && typeof value === 'object' && !Array.isArray(value) ? { ...value } : {};
}

function bindingPath(): string {
  return userDataPath('native-provider-auth.json');
}

function hasInvalidProviderOwnerSlot(value: unknown): boolean {
  if (value === undefined) return false;
  if (!value || typeof value !== 'object' || Array.isArray(value)) return true;
  const owners = value as Record<string, unknown>;
  return NATIVE_PROVIDER_IDS.some(
    (provider) => provider in owners && typeof owners[provider] !== 'string',
  );
}

type BindingRead =
  | { ok: true; bindings: BindingFile }
  | { ok: false; reason: 'unreadable' }
  | { ok: false; reason: 'badDigests'; bindings: BindingFile }
  | { ok: false; reason: 'badRevoked'; bindings: Omit<BindingFile, 'revoked'> };

let nativeBindingMutationLockDepth = 0;

function readBindingsOrFail(repair = true): BindingRead {
  const file = bindingPath();
  let raw: string;
  try {
    if (!repair || nativeBindingMutationLockDepth > 0) {
      const restored = readAtomicFileSync(file, { repair });
      if (restored === null) return { ok: true, bindings: {} };
      raw = restored;
    } else {
      try {
        raw = fs.readFileSync(file, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException | null)?.code !== 'ENOENT') throw error;
        if (!fs.existsSync(`${file}.bak`)) return { ok: true, bindings: {} };
        return withNativeBindingMutationLock<BindingRead>(
          { ok: false, reason: 'unreadable' },
          () => readBindingsOrFail(),
        );
      }
    }
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
  return parseBindings(raw);
}

function parseBindings(raw: string): BindingRead {
  try {
    const value = JSON.parse(raw) as unknown;
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      return { ok: false, reason: 'unreadable' };
    }
    const ownerFields = value as {
      selfAuthorized?: unknown;
      sharedSystemCredential?: unknown;
      instanceIsolatedCredential?: unknown;
    };
    if (
      hasInvalidProviderOwnerSlot(value) ||
      hasInvalidProviderOwnerSlot(ownerFields.selfAuthorized) ||
      hasInvalidProviderOwnerSlot(ownerFields.sharedSystemCredential) ||
      hasInvalidProviderOwnerSlot(ownerFields.instanceIsolatedCredential)
    ) {
      return { ok: false, reason: 'unreadable' };
    }
    const revoked = (value as { revoked?: unknown }).revoked;
    const digests = (value as BindingFile).rejectedCredentialDigests;
    const badDigests = digests !== undefined && (
      !digests || typeof digests !== 'object' || Array.isArray(digests) ||
      Object.values(digests).some(digest => typeof digest !== 'string' || !/^[a-f0-9]{64}$/.test(digest))
    );
    if (badDigests) {
      (value as BindingFile).rejectedCredentialDigests = Object.fromEntries(
        Object.entries(digests && typeof digests === 'object' && !Array.isArray(digests) ? digests : {})
          .filter(([, digest]) => typeof digest === 'string' && /^[a-f0-9]{64}$/.test(digest)),
      );
    }
    if (
      revoked !== undefined &&
      (typeof revoked !== 'object' || revoked === null || Array.isArray(revoked))
    ) {
      const rest = { ...(value as BindingFile) };
      delete rest.revoked;
      return { ok: false, reason: 'badRevoked', bindings: rest };
    }
    return badDigests
      ? { ok: false, reason: 'badDigests', bindings: value as BindingFile }
      : { ok: true, bindings: value as BindingFile };
  } catch {
    return { ok: false, reason: 'unreadable' };
  }
}

function writeBindings(value: BindingFile): void {
  const file = bindingPath();
  atomicWriteFileSync(file, JSON.stringify(value, null, 2));
  const finalHandle = fs.openSync(file, 'r+');
  try {
    fs.fsyncSync(finalHandle);
  } finally {
    fs.closeSync(finalHandle);
  }
  syncParentDirectory(file);
}

const BINDING_MUTATION_LOCK_DB_SUFFIX = '.mutation-lock.db';

function syncParentDirectory(file: string): void {
  let dirHandle: number | undefined;
  try {
    dirHandle = fs.openSync(path.dirname(file), 'r');
    fs.fsyncSync(dirHandle);
  } catch (error) {
    if (NATIVE_BINDING_HOST_PLATFORM !== 'win32') throw error;
  } finally {
    if (dirHandle !== undefined) fs.closeSync(dirHandle);
  }
}

function withNativeBindingMutationLock<T>(
  fallback: T,
  operation: () => T,
  opts?: { throwOnLockFailure?: boolean },
): T {
  const lockDbPath = `${bindingPath()}${BINDING_MUTATION_LOCK_DB_SUFFIX}`;
  fs.mkdirSync(path.dirname(lockDbPath), { recursive: true });
  let lockDb: ReturnType<typeof createBetterSqliteDatabase> | null = null;
  try {
    lockDb = createBetterSqliteDatabase(lockDbPath);
    lockDb.pragma('busy_timeout = 30000');
    lockDb.exec(
      'CREATE TABLE IF NOT EXISTS binding_mutation_lock (id INTEGER PRIMARY KEY CHECK (id = 1))',
    );
    lockDb.exec('BEGIN IMMEDIATE');
  } catch (error) {
    try {
      lockDb?.close();
    } catch {
    }
    if (opts?.throwOnLockFailure) {
      throw new Error(
        `failed to acquire native provider binding mutation lock: ${
          error instanceof Error ? error.message : String(error)
        }`,
      );
    }
    return fallback;
  }
  try {
    nativeBindingMutationLockDepth += 1;
    return operation();
  } finally {
    nativeBindingMutationLockDepth -= 1;
    try {
      lockDb.exec('ROLLBACK');
    } catch {
    }
    lockDb.close();
  }
}

function withRequiredNativeBindingMutationLock<T>(operation: () => T): T {
  return withNativeBindingMutationLock<T>(undefined as T, operation, {
    throwOnLockFailure: true,
  });
}

export type LegacyNativeProviderAuthReservation =
  'claimed' | 'already-owned' | 'owned-by-other' | 'failed';

export interface LegacyNativeProviderAuthReservationDetails {
  status: LegacyNativeProviderAuthReservation;
  claimToken?: string;
}

export type PendingLegacyNativeProviderAuthRecovery =
  | 'none'
  | 'finalized'
  | 'released'
  | 'failed';

export type LegacyNativeProviderAuthOwnerRead =
  | { status: 'none' }
  | { status: 'owned'; ownerId: string }
  | { status: 'failed' };

export function readLegacyNativeProviderAuthOwner(): LegacyNativeProviderAuthOwnerRead {
  const read = readBindingsOrFail();
  if (!read.ok) return { status: 'failed' };
  const bindings = read.bindings;
  if (!('legacyClaimOwner' in bindings)) return { status: 'none' };
  if ('legacyClaimToken' in bindings) return { status: 'failed' };
  const ownerId =
    typeof bindings.legacyClaimOwner === 'string' ? bindings.legacyClaimOwner.trim() : '';
  if (!ownerId || ownerId === LOCAL_DATA_OWNER_ID) return { status: 'failed' };
  return { status: 'owned', ownerId };
}

function reserveLegacyNativeProviderAuthOwnerWithMode(
  ownerId: string,
  provisional: boolean,
): LegacyNativeProviderAuthReservationDetails {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_DATA_OWNER_ID) {
    return { status: 'failed' };
  }
  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return { status: 'failed' };
  const bindings = snapshot.bindings;
  if ('legacyClaimOwner' in bindings) {
    if (bindings.legacyClaimOwner !== normalizedOwnerId) {
      return { status: 'owned-by-other' };
    }
    if (!('legacyClaimToken' in bindings)) {
      return { status: 'already-owned' };
    }
  }
  return withNativeBindingMutationLock<LegacyNativeProviderAuthReservationDetails>(
    { status: 'failed' },
    () => {
      try {
        const read = readBindingsOrFail();
        if (!read.ok) return { status: 'failed' };
        const bindings = read.bindings;
        if ('legacyClaimOwner' in bindings) {
          if (bindings.legacyClaimOwner !== normalizedOwnerId) {
            return { status: 'owned-by-other' };
          }
          if (!provisional && bindings.legacyClaimToken) {
            const next = { ...bindings };
            delete next.legacyClaimToken;
            writeBindings(next);
          }
          return { status: 'already-owned' };
        }
        const claimToken = provisional ? randomUUID() : undefined;
        writeBindings({
          ...bindings,
          legacyClaimOwner: normalizedOwnerId,
          ...(claimToken ? { legacyClaimToken: claimToken } : {}),
        });
        return { status: 'claimed', ...(claimToken ? { claimToken } : {}) };
      } catch {
        return { status: 'failed' };
      }
    },
  );
}

export function reserveLegacyNativeProviderAuthOwnerDetailed(
  ownerId: string,
): LegacyNativeProviderAuthReservationDetails {
  return reserveLegacyNativeProviderAuthOwnerWithMode(ownerId, true);
}

export function reserveCommittedLegacyNativeProviderAuthOwner(
  ownerId: string,
): LegacyNativeProviderAuthReservation {
  return reserveLegacyNativeProviderAuthOwnerWithMode(ownerId, false).status;
}

export function reserveLegacyNativeProviderAuthOwner(
  ownerId: string,
): LegacyNativeProviderAuthReservation {
  return reserveLegacyNativeProviderAuthOwnerDetailed(ownerId).status;
}

export function releaseLegacyNativeProviderAuthOwner(ownerId: string, claimToken: string): boolean {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || !claimToken) return false;
  return withNativeBindingMutationLock(false, () => {
    try {
      const read = readBindingsOrFail();
      if (!read.ok) return false;
      const bindings = read.bindings;
      if (
        bindings.legacyClaimOwner !== normalizedOwnerId ||
        bindings.legacyClaimToken !== claimToken
      ) {
        return false;
      }
      const next = { ...bindings };
      delete next.legacyClaimOwner;
      delete next.legacyClaimToken;
      writeBindings(next);
      return true;
    } catch {
      return false;
    }
  });
}

export function recoverPendingLegacyNativeProviderAuthOwner(
  committedOwnerId: string | null,
): PendingLegacyNativeProviderAuthRecovery {
  const normalizedCommittedOwnerId = committedOwnerId?.trim() || null;
  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return 'failed';
  if (!snapshot.bindings.legacyClaimToken) return 'none';
  return withNativeBindingMutationLock<PendingLegacyNativeProviderAuthRecovery>('failed', () => {
    try {
      const read = readBindingsOrFail();
      if (!read.ok) return 'failed';
      const bindings = read.bindings;
      if (!bindings.legacyClaimToken) return 'none';
      const next = { ...bindings };
      if (bindings.legacyClaimOwner === normalizedCommittedOwnerId) {
        delete next.legacyClaimToken;
        writeBindings(next);
        return 'finalized';
      }
      delete next.legacyClaimOwner;
      delete next.legacyClaimToken;
      writeBindings(next);
      return 'released';
    } catch {
      return 'failed';
    }
  });
}

export function isNativeProviderAuthBound(provider: NativeProviderId, { repair = true } = {}): boolean {
  const read = readBindingsOrFail(repair);
  if (!read.ok) return false;
  const bindings = read.bindings;
  if (bindings.revoked && provider in bindings.revoked) return false;
  const owner = activeDataOwnerId();
  if (!owner) return true;
  return bindings[provider] === owner;
}

export function captureNativeProviderAuthorizationGeneration(provider: NativeProviderId): string | null {
  if (!isNativeProviderAuthBound(provider)) return null;
  let fd: number | undefined;
  try {
    fd = fs.openSync(bindingPath(), 'r');
    const stat = fs.fstatSync(fd, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.mtimeNs}:${createHash('sha256').update(fs.readFileSync(fd)).digest('hex')}`;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

export function isNativeProviderAuthRevoked(provider: NativeProviderId, { repair = true } = {}): boolean {
  const read = readBindingsOrFail(repair);
  return Boolean(read.ok && read.bindings.revoked && provider in read.bindings.revoked);
}

export function isNativeProviderCredentialRejected(provider: NativeProviderId, digest: string, opts?: { explicitReconnect: true }): boolean {
  if (rejectedCredentialFallback.get(`${bindingPath()}:${provider}`) === digest) return true;
  const read = readBindingsOrFail();
  if (!read.ok && !opts?.explicitReconnect) return true;
  return read.ok || read.reason !== 'unreadable'
    ? read.bindings.rejectedCredentialDigests?.[provider] === digest
    : false;
}

export function bindNativeProviderAuth(
  provider: NativeProviderId,
  opts?: { instanceIsolated?: boolean; sharedSystem?: boolean },
): void {
  const owner = activeDataOwnerId();
  if (!owner) throw new Error('cannot bind native provider auth without an active data owner');
  const written = withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (read.ok || read.reason === 'badDigests') {
      const bindings = read.bindings;
      const sharedSystemCredential = sharedSystemCredentialOwners(bindings);
      if (opts?.sharedSystem) sharedSystemCredential[provider] = owner;
      else delete sharedSystemCredential[provider];
      const instanceIsolatedCredential = instanceIsolatedCredentialOwners(bindings);
      if (opts?.instanceIsolated) instanceIsolatedCredential[provider] = owner;
      else delete instanceIsolatedCredential[provider];
      if (bindings.revoked && provider in bindings.revoked) {
        const revoked = { ...bindings.revoked };
        delete revoked[provider];
        bindings.revoked = revoked;
      }
      writeBindings({
        ...bindings,
        selfAuthorized: { ...bindings.selfAuthorized, [provider]: opts?.sharedSystem ? undefined : owner },
        sources: {
          ...bindings.sources,
          [provider]: opts?.sharedSystem ? 'native-harness-inherited' : 'explicit-provider-oauth',
        },
        sharedSystemCredential,
        instanceIsolatedCredential,
        [provider]: owner,
      });
      return true;
    }
    const salvaged = read.reason === 'badRevoked' ? read.bindings : {};
    const sharedSystemCredential = sharedSystemCredentialOwners(salvaged);
    if (opts?.sharedSystem) sharedSystemCredential[provider] = owner;
      else delete sharedSystemCredential[provider];
    const instanceIsolatedCredential = instanceIsolatedCredentialOwners(salvaged);
    if (opts?.instanceIsolated) instanceIsolatedCredential[provider] = owner;
    else delete instanceIsolatedCredential[provider];
    const suppressed: Partial<Record<NativeProviderId, string>> = {};
    for (const other of NATIVE_PROVIDER_IDS) {
      if (other !== provider) suppressed[other] = owner;
    }
    writeBindings({
      ...salvaged,
      revoked: suppressed,
      selfAuthorized: { ...salvaged.selfAuthorized, [provider]: opts?.sharedSystem ? undefined : owner },
      sources: {
        ...salvaged.sources,
        [provider]: opts?.sharedSystem ? 'native-harness-inherited' : 'explicit-provider-oauth',
      },
      sharedSystemCredential,
      instanceIsolatedCredential,
      [provider]: owner,
    });
    return true;
  });
  if (!written) throw new Error('cannot acquire native provider binding lease');
}

export function isNativeProviderAuthSelfAuthorized(provider: NativeProviderId, { repair = true } = {}): boolean {
  const read = readBindingsOrFail(repair);
  if (!read.ok && read.reason === 'unreadable') return true;
  return (
    read.bindings.sources?.[provider] === 'explicit-provider-oauth' ||
    read.bindings.selfAuthorized?.[provider] !== undefined
  );
}

function explicitNativeProviderAuthOwner(
  bindings: BindingFile,
  provider: NativeProviderId,
): string | null {
  const boundOwner = bindings[provider]?.trim();
  if (!boundOwner) return null;
  const source = bindings.sources?.[provider];
  const selfAuthorizedOwner = bindings.selfAuthorized?.[provider]?.trim();
  if (source !== undefined && source !== 'explicit-provider-oauth') return null;
  if (selfAuthorizedOwner !== undefined && selfAuthorizedOwner !== boundOwner) return null;
  return source === 'explicit-provider-oauth' || selfAuthorizedOwner === boundOwner
    ? boundOwner
    : null;
}

function hasSharedSystemCredential(bindings: BindingFile, providerId: NativeProviderId): boolean {
  const owner = bindings[providerId]?.trim();
  return Boolean(owner && bindings.sharedSystemCredential?.[providerId]?.trim() === owner);
}

type NativeProviderCredentialProvenance =
  | { kind: 'system-shared' }
  | { kind: 'instance-isolated'; owner: string }
  | { kind: 'legacy-explicit'; owner: string }
  | { kind: 'unproven' };

export function readNativeProviderCredentialProvenance(
  providerId: NativeProviderId,
): NativeProviderCredentialProvenance {
  const shared = readBindingsOrFail();
  if (shared.ok && hasSharedSystemCredential(shared.bindings, providerId)) {
    return { kind: 'system-shared' };
  }

  const isolated = shared.ok ? shared : readBindingsOrFail();
  if (isolated.ok) {
    const owner = explicitNativeProviderAuthOwner(isolated.bindings, providerId);
    if (owner && isolated.bindings.instanceIsolatedCredential?.[providerId]?.trim() === owner) {
      return { kind: 'instance-isolated', owner };
    }
  }

  const legacy = isolated.ok ? isolated : readBindingsOrFail();
  if (legacy.ok && legacy.bindings.sharedSystemCredential?.[providerId] === undefined &&
      legacy.bindings.instanceIsolatedCredential?.[providerId] === undefined) {
    const owner = explicitNativeProviderAuthOwner(legacy.bindings, providerId);
    if (owner) return { kind: 'legacy-explicit', owner };
  }
  return { kind: 'unproven' };
}

export function migrateLegacyExplicitNativeProviderAuthToInstanceIsolated(
  provider: NativeProviderId,
  expectedOwner: string,
): boolean {
  return withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (!read.ok) return false;
    if (explicitNativeProviderAuthOwner(read.bindings, provider) !== expectedOwner) return false;
    if (sharedSystemCredentialOwners(read.bindings)[provider] !== undefined) return false;
    const isolated = instanceIsolatedCredentialOwners(read.bindings);
    if (isolated[provider] !== undefined && isolated[provider] !== expectedOwner) return false;
    if (isolated[provider] === expectedOwner) return true;
    writeBindings({
      ...read.bindings,
      instanceIsolatedCredential: { ...isolated, [provider]: expectedOwner },
    });
    return true;
  });
}

export function markNativeProviderAuthSharedSystemCredential(
  provider: NativeProviderId,
): boolean {
  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return false;
  const snapshotOwner = snapshot.bindings[provider]?.trim();
  if (!snapshotOwner) return false;
  if (
    sharedSystemCredentialOwners(snapshot.bindings)[provider]?.trim() === snapshotOwner &&
    instanceIsolatedCredentialOwners(snapshot.bindings)[provider] === undefined
  ) {
    return true;
  }
  return withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (!read.ok) return false;
    const owner = read.bindings[provider]?.trim();
    if (!owner) return false;
    const sharedSystemCredential = sharedSystemCredentialOwners(read.bindings);
    const instanceIsolatedCredential = instanceIsolatedCredentialOwners(read.bindings);
    if (
      sharedSystemCredential[provider]?.trim() === owner &&
      instanceIsolatedCredential[provider] === undefined
    )
      return true;
    delete instanceIsolatedCredential[provider];
    writeBindings({
      ...read.bindings,
      sharedSystemCredential: { ...sharedSystemCredential, [provider]: owner },
      instanceIsolatedCredential,
    });
    return true;
  });
}

export function isNativeProviderAuthSharedSystemCredential(provider: NativeProviderId, { repair = true } = {}): boolean {
  const read = readBindingsOrFail(repair);
  return read.ok && hasSharedSystemCredential(read.bindings, provider);
}

export async function isNativeProviderAuthBoundToSharedSystemCredential(provider: NativeProviderId): Promise<boolean> {
  const owner = activeDataOwnerId();
  if (!owner || isOwnerBoundaryPending()) return false;
  let raw: string;
  try {
    raw = await fs.promises.readFile(bindingPath(), 'utf8');
  } catch {
    return false;
  }
  if (activeDataOwnerId() !== owner || isOwnerBoundaryPending()) return false;
  const read = parseBindings(raw);
  if (!read.ok) return false;
  const { bindings } = read;
  return !(bindings.revoked && provider in bindings.revoked)
    && bindings[provider] === owner
    && sharedSystemCredentialOwners(bindings)[provider]?.trim() === owner;
}

export function getNativeProviderAuthSource(
  provider: NativeProviderId,
): ConnectionSourceKind | null {
  if (!isNativeProviderAuthBound(provider)) return null;
  const read = readBindingsOrFail();
  if (!read.ok) return null;
  const explicit = read.bindings.sources?.[provider];
  if (isConnectionSourceKind(explicit)) return explicit;
  if (read.bindings.selfAuthorized?.[provider] !== undefined) return 'explicit-provider-oauth';
  return NATIVE_PROVIDER_CONNECTION_SOURCE[provider];
}

export function unbindNativeProviderAuth(
  provider: NativeProviderId,
  opts?: { revoked?: boolean; rejectedCredentialDigest?: string },
): void {
  if (opts?.rejectedCredentialDigest !== undefined && (
    !opts.revoked || !/^[a-f0-9]{64}$/.test(opts.rejectedCredentialDigest)
  )) throw new Error('Invalid rejected credential digest');
  if (opts?.rejectedCredentialDigest) {
    rejectedCredentialFallback.set(`${bindingPath()}:${provider}`, opts.rejectedCredentialDigest);
  }
  if (opts?.revoked !== true) {
    const snapshot = readBindingsOrFail();
    if (snapshot.ok) {
      const bindings = snapshot.bindings;
      const hasSelfAuthorized = bindings.selfAuthorized?.[provider] !== undefined;
      const hasSource = bindings.sources?.[provider] !== undefined;
      const hasSharedSystemCredential =
        sharedSystemCredentialOwners(bindings)[provider] !== undefined;
      const hasInstanceIsolatedCredential =
        instanceIsolatedCredentialOwners(bindings)[provider] !== undefined;
      if (
        !(provider in bindings) &&
        !hasSelfAuthorized &&
        !hasSource &&
        !hasSharedSystemCredential &&
        !hasInstanceIsolatedCredential
      )
        return;
    }
  }
  withRequiredNativeBindingMutationLock(() => {
    const read = readBindingsOrFail();
    if (!read.ok) return;
    const bindings = read.bindings;
    const owner = activeDataOwnerId();
    const marking = opts?.revoked === true && !!owner;
    const hadSelfAuthorized = bindings.selfAuthorized?.[provider] !== undefined;
    const hadSource = bindings.sources?.[provider] !== undefined;
    const sharedSystemCredential = sharedSystemCredentialOwners(bindings);
    const hadSharedSystemCredential = sharedSystemCredential[provider] !== undefined;
    const instanceIsolatedCredential = instanceIsolatedCredentialOwners(bindings);
    const hadInstanceIsolatedCredential = instanceIsolatedCredential[provider] !== undefined;
    if (
      !(provider in bindings) &&
      !marking &&
      !hadSelfAuthorized &&
      !hadSource &&
      !hadSharedSystemCredential &&
      !hadInstanceIsolatedCredential
    )
      return;
    delete bindings[provider];
    if (hadSelfAuthorized) {
      const selfAuthorized = { ...bindings.selfAuthorized };
      delete selfAuthorized[provider];
      bindings.selfAuthorized = selfAuthorized;
    }
    if (hadSource) {
      const sources = { ...bindings.sources };
      delete sources[provider];
      bindings.sources = sources;
    }
    if (hadSharedSystemCredential) {
      delete sharedSystemCredential[provider];
      bindings.sharedSystemCredential = sharedSystemCredential;
    }
    if (hadInstanceIsolatedCredential) {
      delete instanceIsolatedCredential[provider];
      bindings.instanceIsolatedCredential = instanceIsolatedCredential;
    }
    if (marking) bindings.revoked = { ...(bindings.revoked ?? {}), [provider]: owner as string };
    if (marking && opts?.rejectedCredentialDigest) {
      bindings.rejectedCredentialDigests = {
        ...bindings.rejectedCredentialDigests,
        [provider]: opts.rejectedCredentialDigest,
      };
    }
    writeBindings(bindings);
  });
}

export function migrateLegacyNativeProviderAuthBindings(
  ownerId: string,
  available: Partial<Record<NativeProviderId, boolean>>,
): void {
  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return;
  if (!needsLegacyNativeProviderAuthMigration(snapshot.bindings, ownerId, available)) return;

  withNativeBindingMutationLock(undefined, () => {
    const read = readBindingsOrFail();
    if (!read.ok) return;
    const bindings = read.bindings;
    if ('legacyClaimOwner' in bindings && bindings.legacyClaimOwner !== ownerId) return;

    const next: BindingFile = { ...bindings };
    let changed = false;
    if (!('legacyClaimOwner' in bindings)) {
      next.legacyClaimOwner = ownerId;
      changed = true;
    }
    for (const provider of NATIVE_PROVIDER_IDS) {
      if (bindings.revoked && provider in bindings.revoked) continue;
      if (available[provider] && !(provider in bindings)) {
        next[provider] = ownerId;
        changed = true;
        next.sources = {
          ...next.sources,
          [provider]: NATIVE_PROVIDER_CONNECTION_SOURCE[provider],
        };
        if (provider === 'xai') {
          next.selfAuthorized = { ...next.selfAuthorized, xai: ownerId };
        }
      }
    }
    if (changed) writeBindings(next);
  });
}

function needsLegacyNativeProviderAuthMigration(
  bindings: BindingFile,
  ownerId: string,
  available: Partial<Record<NativeProviderId, boolean>>,
): boolean {
  if ('legacyClaimOwner' in bindings) {
    if (bindings.legacyClaimOwner !== ownerId) return false;
  } else {
    return true;
  }
  return NATIVE_PROVIDER_IDS.some(
    (provider) =>
      !(bindings.revoked && provider in bindings.revoked) &&
      available[provider] === true &&
      !(provider in bindings),
  );
}

export function migrateLocalNativeProviderAuthBindings(ownerId: string): boolean {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_DATA_OWNER_ID) return false;
  if (activeDataOwnerId() !== normalizedOwnerId) return false;
  if (isOwnerBoundaryPending()) return false;

  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return false;
  const snapshotBindings = snapshot.bindings;
  if (
    snapshotBindings.legacyClaimOwner === normalizedOwnerId &&
    !(['anthropic', 'openai'] as const).some(
      (provider) =>
        !(snapshotBindings.revoked && provider in snapshotBindings.revoked) &&
        snapshotBindings[provider] === LOCAL_DATA_OWNER_ID,
    )
  ) {
    return false;
  }

  return withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (!read.ok) return false;
    const bindings = read.bindings;

    if ('legacyClaimOwner' in bindings && bindings.legacyClaimOwner !== normalizedOwnerId) {
      return false;
    }

    const next: BindingFile = { ...bindings };
    let migrated = false;
    for (const provider of ['anthropic', 'openai'] as const) {
      if (bindings.revoked && provider in bindings.revoked) continue;
      if (bindings[provider] !== LOCAL_DATA_OWNER_ID) continue;
      next[provider] = normalizedOwnerId;
      migrated = true;
    }

    if (!('legacyClaimOwner' in next)) next.legacyClaimOwner = normalizedOwnerId;
    if (!migrated && 'legacyClaimOwner' in bindings) return false;
    writeBindings(next);
    return migrated;
  });
}

export function inspectLocalNativeProviderAuthTransfer(ownerId: string): ('anthropic' | 'openai')[] | null {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_DATA_OWNER_ID) return [];
  const snapshot = readBindingsOrFail(false);
  if (!snapshot.ok) return null;
  const bindings = snapshot.bindings;
  if ('legacyClaimOwner' in bindings && bindings.legacyClaimOwner !== normalizedOwnerId) return [];
  return (['anthropic', 'openai'] as const).filter(
    (provider) =>
      !(bindings.revoked && provider in bindings.revoked) &&
      bindings[provider] === LOCAL_DATA_OWNER_ID,
  );
}

export function claimLocalNativeProviderAuthWithoutTransfer(ownerId: string): boolean {
  const normalizedOwnerId = ownerId.trim();
  if (!normalizedOwnerId || normalizedOwnerId === LOCAL_DATA_OWNER_ID) return false;
  if (activeDataOwnerId() !== normalizedOwnerId) return false;
  if (isOwnerBoundaryPending()) return false;
  return withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (!read.ok || 'legacyClaimOwner' in read.bindings) return false;
    writeBindings({ ...read.bindings, legacyClaimOwner: normalizedOwnerId });
    return true;
  });
}

export function claimDetectedNativeProviderAuth(
  provider: NativeHarnessInheritedProviderId,
  hasCredential: () => boolean,
): boolean {
  const owner = activeDataOwnerId();
  if (!owner) return false;
  if (isOwnerBoundaryPending()) return false;
  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return false;
  if (provider in snapshot.bindings) return false;
  if (
    ('legacyClaimOwner' in snapshot.bindings && snapshot.bindings.legacyClaimOwner !== owner) ||
    (snapshot.bindings.revoked && provider in snapshot.bindings.revoked)
  ) {
    return false;
  }
  if (!hasCredential()) return false;

  return withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (!read.ok) return false;
    const bindings = read.bindings;
    if (provider in bindings) return false;
    if ('legacyClaimOwner' in bindings && bindings.legacyClaimOwner !== owner) return false;
    if (bindings.revoked && provider in bindings.revoked) return false;
    if (!hasCredential()) return false;
    writeBindings({
      ...bindings,
      sources: { ...bindings.sources, [provider]: 'native-harness-inherited' },
      [provider]: owner,
    });
    return true;
  });
}

export function restoreNativeProviderAuthForRecovery(
  provider: NativeHarnessInheritedProviderId,
  expectedOwner: string,
  hasCredential: () => boolean,
): boolean {
  const owner = activeDataOwnerId();
  if (!owner || owner !== expectedOwner || isOwnerBoundaryPending()) return false;
  const snapshot = readBindingsOrFail();
  if (!snapshot.ok) return false;
  const snapshotBindings = snapshot.bindings;
  if (snapshotBindings.revoked && provider in snapshotBindings.revoked) return false;
  if (!hasCredential()) return false;
  if (provider in snapshotBindings) return snapshotBindings[provider] === expectedOwner;

  return withNativeBindingMutationLock(false, () => {
    const read = readBindingsOrFail();
    if (!read.ok) return false;
    const bindings = read.bindings;
    if (bindings.revoked && provider in bindings.revoked) return false;
    if (!hasCredential()) return false;
    if (provider in bindings) return bindings[provider] === expectedOwner;
    writeBindings({
      ...bindings,
      sources: { ...bindings.sources, [provider]: 'native-harness-inherited' },
      [provider]: expectedOwner,
    });
    return true;
  });
}
