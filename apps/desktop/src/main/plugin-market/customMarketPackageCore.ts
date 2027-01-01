import { SOURCE_ID_KEY_ID_PATTERN } from './sources/sourceId.js';
import { isPluginMarketSourceId } from '../../shared/pluginMarket.js';
import type { MarketSourceManager } from './sources/index.js';
import type { PluginMarketInstallationRecord } from './ledger.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { getSystemErrorMap } from 'node:util';

import type { GhostManager } from '../cindy-brain/GhostManager.js';

import { authorDeclaredNamespaceReason } from '@cindy/plugin-protocol';
import {
  ghostNetworkAuthorizationWithinCap,
  ghostNodeSecretAuthorizationWithinCap,
  ghostSetupAuthorizationWithinCap,
  ghostSettingsUiWithinCap,
  ghostSubscribeAuthorizationWithinCap,
  ghostToolParametersWithinCap,
  ghostUnknownV3FieldsWithinCap,
  unreviewedGhostPermissionItems,
  validateGhostManifest,
  type GhostManifest,
  type InstalledGhost,
  ghostInstallApprovalToken,
} from '../../shared/ghost.js';
import { packGhostDirToFile } from '../cindy-brain/forge.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { redactAbsolutePaths } from './sources/git.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  BoundedFileReadUncertainError,
  GHOST_MANIFEST_MAX_BYTES,
  readBoundedFileNoFollow,
} from '../utils/readBoundedFile.js';

interface CustomMarketPacking {
  tempRoot(): string;
  inspect: GhostManager['inspect'];
  rejectReserved(id: string): void;
  warn(message: string, data: { code: string }): void;
}

function packageReadFailureCode(error: unknown): string | null {
  if (error instanceof SyntaxError) return 'INVALID_JSON';
  if (!(error instanceof Error)) return 'UNKNOWN';
  const { code, errno, name } = error as NodeJS.ErrnoException;
  if (code === 'ENOENT' || name === 'AbortError') return null;
  if (error instanceof BoundedFileReadUncertainError) return 'FILE_READ_UNCERTAIN';
  return typeof errno === 'number' ? getSystemErrorMap().get(errno)?.[0] ?? 'UNKNOWN' : 'UNKNOWN';
}

function sanitizeInstallDetail(message: string): string {
  return (
    redactAbsolutePaths(message)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .slice(0, 256)
  );
}

type CustomMarketInspectedPackage = Awaited<ReturnType<GhostManager['inspect']>>;

export interface PackedCustomMarketPlugin {
  tempPath: string;
  packedManifest: GhostManifest;
  validatedManifest: GhostManifest;
  inspected: CustomMarketInspectedPackage;
}

export async function packReviewedMarketDirectory(input: {
  pluginDir: string;
  expected?: GhostManifest;
  expectedGhostId: string;
  expectedVersion: string;
}, ports: CustomMarketPacking): Promise<PackedCustomMarketPlugin> {
  let realPluginDir: string;
  try {
    realPluginDir = await fs.promises.realpath(input.pluginDir);
  } catch (error) {
    const code = packageReadFailureCode(error);
    if (code) ports.warn('custom market plugin directory unreadable', { code });
    throwIpcError('GHOST_FILE_INVALID', 'The Plugin directory is unreadable');
  }
  if (realPluginDir !== input.pluginDir) {
    throwIpcError('GHOST_FILE_INVALID', 'The Plugin directory changed after discovery');
  }
  let raw: unknown;
  try {
    const bytes = await readBoundedFileNoFollow(
      path.join(realPluginDir, 'ghost.json'),
      GHOST_MANIFEST_MAX_BYTES,
      { containWithin: realPluginDir },
    );
    if (bytes === null) throw new BoundedFileReadUncertainError();
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (isIpcError(error)) throw error;
    const code = packageReadFailureCode(error);
    if (code) ports.warn('custom market plugin manifest unreadable', { code });
    throwIpcError('GHOST_FILE_INVALID', 'The Plugin manifest is missing or unreadable');
  }
  const reservedNamespace = authorDeclaredNamespaceReason(raw);
  if (reservedNamespace) {
    throwIpcError('GHOST_FILE_INVALID', sanitizeInstallDetail(reservedNamespace));
  }
  const validated = validateGhostManifest(raw);
  if (!validated.ok) {
    throwIpcError('GHOST_FILE_INVALID', sanitizeInstallDetail(validated.reason));
  }
  if (
    validated.manifest.id !== input.expectedGhostId ||
    validated.manifest.version !== input.expectedVersion
  ) {
    throwIpcError('PRECONDITION_FAILED', 'The Plugin identity changed after selection');
  }
  ports.rejectReserved(validated.manifest.id);

  const tempPath = path.join(
    ports.tempRoot(),
    `cindy-custom-market-${validated.manifest.id}-${crypto.randomUUID()}.cindy`,
  );
  try {
    const packed = await packGhostDirToFile(realPluginDir, tempPath, realPluginDir);
    if (!packed.ok) {
      throwIpcError(
        packed.errorCode === 'TOO_LARGE' || packed.errorCode === 'MANIFEST_INVALID'
          ? 'GHOST_FILE_INVALID'
          : packed.errorCode === 'DIR_NOT_FOUND'
            ? 'NOT_FOUND'
            : 'INTERNAL',
        sanitizeInstallDetail(packed.message),
      );
    }
    if (
      input.expected !== undefined &&
      JSON.stringify(packed.manifest) !== JSON.stringify(input.expected)
    ) {
      throwIpcError(
        'PRECONDITION_FAILED',
        'Plugin changed after selection',
      );
    }
    const inspected = await ports.inspect(tempPath);
    if (!('rejection' in inspected)) {
      if (
        inspected.canonicalManifest.id !== input.expectedGhostId ||
        inspected.canonicalManifest.version !== input.expectedVersion
      ) {
        throwIpcError('GHOST_FILE_INVALID', 'The packaged Plugin identity changed');
      }
      const extraCapabilities = unreviewedGhostPermissionItems(
        validated.manifest,
        undefined,
        inspected.canonicalManifest,
      );
      if (
        extraCapabilities.length > 0 ||
        !ghostNetworkAuthorizationWithinCap(validated.manifest, inspected.canonicalManifest) ||
        !ghostNodeSecretAuthorizationWithinCap(validated.manifest, inspected.canonicalManifest) ||
        !ghostSetupAuthorizationWithinCap(validated.manifest, inspected.canonicalManifest) ||
        !ghostSettingsUiWithinCap(validated.manifest, inspected.canonicalManifest) ||
        !ghostSubscribeAuthorizationWithinCap(validated.manifest, inspected.canonicalManifest) ||
        !ghostToolParametersWithinCap(validated.manifest, inspected.canonicalManifest) ||
        !ghostUnknownV3FieldsWithinCap(validated.manifest, inspected.canonicalManifest)
      ) {
        throwIpcError(
          'GHOST_FILE_INVALID',
          'The packaged Plugin capabilities exceed the selected market manifest',
        );
      }
    }
    return {
      tempPath,
      packedManifest: packed.manifest,
      validatedManifest: validated.manifest,
      inspected,
    };
  } catch (error) {
    await fs.promises.rm(tempPath, { force: true }).catch(() => undefined);
    throw error;
  }
}

export interface CustomSourceIds {
  keyId: string | null;
  localSourceIdOf: (sourceKey: string) => string | null;
}

export function customSourceIdsOf(manager: MarketSourceManager): CustomSourceIds {
  return { keyId: manager.sourceKeyId(), localSourceIdOf: (sourceKey) => manager.localSourceIdOf(sourceKey) };
}

type InstalledCustomSourceProof =
  | { kind: 'verified'; sourceId: string }
  | { kind: 'unverified'; localSourceId: string | null }
  | { kind: 'receipt-mismatch' };

export function installedSourceIdFromProof(proof: InstalledCustomSourceProof): string | null {
  if (proof.kind === 'verified') return proof.sourceId;
  if (proof.kind === 'unverified') return proof.localSourceId;
  return null;
}

export function installedSourceProofOf(
  record: PluginMarketInstallationRecord,
  sourceIds: CustomSourceIds,
  installed: Pick<InstalledGhost, 'approval'>,
): InstalledCustomSourceProof {
  const localFallback = (): string | null =>
    record.source === 'local-market' && typeof record.sourceKey === 'string' && record.sourceKey
      ? sourceIds.localSourceIdOf(record.sourceKey)
      : null;
  const binding: unknown = record.sourceIdBinding;
  if (binding !== undefined) {
    if (!binding || typeof binding !== 'object' || Array.isArray(binding)) {
      return { kind: 'receipt-mismatch' };
    }
    const value = binding as Record<string, unknown>;
    const currentApproval =
      installed.approval?.state === 'approved' && installed.approval.revision
        ? ghostInstallApprovalToken(installed.approval)
        : null;
    const bound = isPluginMarketSourceId(value.sourceId) &&
      typeof value.keyId === 'string' && SOURCE_ID_KEY_ID_PATTERN.test(value.keyId) &&
      typeof record.sourceKey === 'string' && value.sourceKey === record.sourceKey &&
      typeof record.rawManifestSha256 === 'string' && value.rawManifestSha256 === record.rawManifestSha256 &&
      typeof value.approval === 'string' && currentApproval !== null && value.approval === currentApproval;
    if (!bound) return { kind: 'receipt-mismatch' };
    if (sourceIds.keyId && value.keyId === sourceIds.keyId) {
      return { kind: 'verified', sourceId: value.sourceId as string };
    }
    return { kind: 'unverified', localSourceId: localFallback() };
  }
  return { kind: 'unverified', localSourceId: localFallback() };
}
