import fs from 'node:fs';
import { app } from 'electron';
import { getGhostManager, installOrUpdateMarketGhostPackage, rejectReservedGhostIdForCustomMarket,
  type MarketGhostPackageCommitEvidence } from '../cindy-brain/index.js';
import type { GhostManifest, InstalledGhost } from '../../shared/ghost.js';
import type { PluginMarketInstallResult } from '../../shared/pluginMarket.js';
import type { GhostInstallConsentDecision } from '../cindy-brain/ghostInstallConsent.js';
import { createLogger } from '../logger.js';
import { packReviewedMarketDirectory, type PackedCustomMarketPlugin } from './customMarketPackageCore.js';
export type { PackedCustomMarketPlugin } from './customMarketPackageCore.js';

const log = createLogger('plugin-market-install');

export function packCustomMarketPlugin(input: Parameters<typeof packReviewedMarketDirectory>[0]): Promise<PackedCustomMarketPlugin> {
  return packReviewedMarketDirectory(input, {
    tempRoot: () => app.getPath('temp'), inspect: file => getGhostManager().inspect(file),
    rejectReserved: rejectReservedGhostIdForCustomMarket, warn: (message, data) => log.warn(message, data),
  });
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
