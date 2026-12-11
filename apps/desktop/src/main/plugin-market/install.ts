import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

import { app } from 'electron';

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
} from '../../shared/ghost.js';
import {
  getGhostManager,
  installOrUpdateMarketGhostPackage,
  rejectReservedGhostIdForCustomMarket,
  type MarketGhostPackageCommitEvidence,
} from '../cindy-brain/index.js';
import type { PluginMarketInstallResult } from '../../shared/pluginMarket.js';
import type { GhostInstallConsentDecision } from '../cindy-brain/ghostInstallConsent.js';
import { packGhostDirToFile } from '../cindy-brain/forge.js';
import { createLogger } from '../logger.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { redactAbsolutePaths } from './sources/git.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  GHOST_MANIFEST_MAX_BYTES,
  readBoundedFileNoFollow,
} from '../utils/readBoundedFile.js';

const log = createLogger('plugin-market-install');

function sanitizeInstallDetail(message: string): string {
  return (
    redactAbsolutePaths(message)
      // eslint-disable-next-line no-control-regex
      .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/g, '')
      .slice(0, 256)
  );
}

type CustomMarketInspectedPackage = Awaited<ReturnType<ReturnType<typeof getGhostManager>['inspect']>>;

export interface PackedCustomMarketPlugin {
  tempPath: string;
  packedManifest: GhostManifest;
  validatedManifest: GhostManifest;
  inspected: CustomMarketInspectedPackage;
}

type CustomMarketCommitHooks = {
  assertCurrent?: () => void;
  sourceChanged?: boolean | (() => boolean);
  expectedInstalledApproval?: string;
  beforeCommit?: () => void | Promise<void>;
  beforePackagePlacement?: () => void;
  beforeRuntimeStopInLock?: () => void;
  onPackagePlaced?: () => void;
  withCommitLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  afterCommit?: (
    installed: InstalledGhost,
    packagedManifest: GhostManifest,
    evidence: MarketGhostPackageCommitEvidence,
  ) => Promise<void>;
};

export async function packCustomMarketPlugin(input: {
  pluginDir: string;
  expected?: GhostManifest;
  expectedGhostId: string;
  expectedVersion: string;
}): Promise<PackedCustomMarketPlugin> {
  let realPluginDir: string;
  try {
    realPluginDir = await fs.promises.realpath(input.pluginDir);
  } catch {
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
    if (bytes === null) throw new Error('not a bounded regular file');
    raw = JSON.parse(bytes.toString('utf8'));
  } catch (error) {
    if (isIpcError(error)) throw error;
    log.warn('custom market plugin manifest unreadable', {
      detail: sanitizeInstallDetail(error instanceof Error ? error.message : String(error)),
    });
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
  rejectReservedGhostIdForCustomMarket(validated.manifest.id);

  const tempPath = path.join(
    app.getPath('temp'),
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
    const inspected = await getGhostManager().inspect(tempPath);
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

export async function commitCustomMarketPlugin(
  packed: PackedCustomMarketPlugin,
  input: {
    expectedGhostId: string;
    expectedVersion: string;
    consent: GhostInstallConsentDecision;
  } & CustomMarketCommitHooks,
): Promise<PluginMarketInstallResult> {
  const run = async (): Promise<PluginMarketInstallResult> => {
    await input.beforeCommit?.();
    const installed = await installOrUpdateMarketGhostPackage(packed.tempPath, {
      ghostId: input.expectedGhostId,
      version: input.expectedVersion,
      consent: input.consent,
      assertCurrent: input.assertCurrent,
      ...((typeof input.sourceChanged === 'function' ? input.sourceChanged() : input.sourceChanged)
        ? { sourceChanged: true } : {}),
      manifestCap: packed.validatedManifest,
      ...(input.expectedInstalledApproval
        ? { expectedInstalledApproval: input.expectedInstalledApproval }
        : {}),
      ...(input.beforePackagePlacement
        ? { beforeCommitInLock: input.beforePackagePlacement }
        : {}),
      ...(input.beforeRuntimeStopInLock
        ? { beforeRuntimeStopInLock: input.beforeRuntimeStopInLock }
        : {}),
      ...(input.onPackagePlaced
        ? { onPackagePlacedInLock: input.onPackagePlaced }
        : {}),
      ...(input.afterCommit
        ? {
            afterCommitInLock: (committed, evidence) =>
              input.afterCommit!(committed, packed.packedManifest, evidence),
          }
        : {}),
    });
    return { ghost: installed };
  };
  return input.withCommitLock ? input.withCommitLock(run) : run();
}

export async function installCustomMarketPlugin(input: {
  sourceChanged?: boolean | (() => boolean);
  pluginDir: string;
  expected?: GhostManifest;
  expectedInstalledApproval?: string;
  expectedGhostId: string;
  expectedVersion: string;
  resolveConsent: (
    manifest: GhostManifest,
    packageSha256: string,
  ) => Promise<GhostInstallConsentDecision>;
  beforeCommit?: () => void | Promise<void>;
  beforePackagePlacement?: () => void;
  beforeRuntimeStopInLock?: () => void;
  onPackagePlaced?: () => void;
  withCommitLock?: <T>(fn: () => Promise<T>) => Promise<T>;
  afterCommit?: (
    installed: InstalledGhost,
    packagedManifest: GhostManifest,
    evidence: MarketGhostPackageCommitEvidence,
  ) => Promise<void>;
}): Promise<PluginMarketInstallResult> {
  const packed = await packCustomMarketPlugin({
    pluginDir: input.pluginDir,
    expected: input.expected,
    expectedGhostId: input.expectedGhostId,
    expectedVersion: input.expectedVersion,
  });
  try {
    const consent: GhostInstallConsentDecision =
      'rejection' in packed.inspected
        ? { mode: 'unprompted' }
        : await input.resolveConsent(packed.inspected.manifest, packed.inspected.packageSha256);
    return await commitCustomMarketPlugin(packed, {
      expectedGhostId: input.expectedGhostId,
      expectedVersion: input.expectedVersion,
      consent,
      sourceChanged: input.sourceChanged,
      expectedInstalledApproval: input.expectedInstalledApproval,
      beforeCommit: input.beforeCommit,
      beforePackagePlacement: input.beforePackagePlacement,
      beforeRuntimeStopInLock: input.beforeRuntimeStopInLock,
      onPackagePlaced: input.onPackagePlaced,
      withCommitLock: input.withCommitLock,
      afterCommit: input.afterCommit,
    });
  } finally {
    await fs.promises.rm(packed.tempPath, { force: true }).catch(() => undefined);
  }
}
