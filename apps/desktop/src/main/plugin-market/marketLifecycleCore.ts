import path from 'node:path';
import { MarketSourceManager } from './sources/index.js';
import { MarketSourceStore } from './sources/store.js';
import { createMarketSourceIdOf, SOURCE_ID_KEY_DIR } from './sources/sourceId.js';
import os from 'node:os';
import { isGhostInstallApprovalToken, type GhostManifest } from '../../shared/ghost.js';
import { isPluginMarketInstallEntry, type PluginMarketInstallOptions } from '../../shared/pluginMarket.js';
import { requireObject, requireString, throwIpcError } from '../utils/ipcValidate.js';
import { parseMarketSource } from './sources/parse.js';

export function marketInstallSelection(options: unknown): PluginMarketInstallOptions {
  const obj =
    typeof options === 'object' && options !== null
      ? (options as {
          expectedReleaseId?: unknown;
          expectedInstalledApproval?: unknown;
          expectedManifest?: unknown;
          allowSourceReplacement?: unknown;
          installSource?: unknown;
        })
      : null;
  const expectedReleaseId = requireString(obj?.expectedReleaseId, 'expectedReleaseId');
  const expectedInstalledApproval = obj?.expectedInstalledApproval;
  const expectedManifest =
    obj?.expectedManifest === undefined
      ? undefined
      : (requireObject(obj.expectedManifest) as unknown as GhostManifest);
  if (
    expectedInstalledApproval !== undefined &&
    !isGhostInstallApprovalToken(expectedInstalledApproval)
  ) {
    throwIpcError(
      'INVALID_PARAMS',
      'expectedInstalledApproval must come from ghosts:list',
    );
  }
  const allowSourceReplacement = obj?.allowSourceReplacement;
  if (typeof allowSourceReplacement !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'allowSourceReplacement must be a boolean');
  }
  return {
    expectedReleaseId,
    ...(expectedInstalledApproval !== undefined ? { expectedInstalledApproval } : {}),
    ...(expectedManifest !== undefined ? { expectedManifest } : {}),
    ...(isPluginMarketInstallEntry(obj?.installSource) ? { installSource: obj.installSource } : {}),
    allowSourceReplacement,
  };
}

export function marketSourceSelection(payload: unknown, homeDir = os.homedir()) {
  const obj = requireObject(payload);
  const source = requireString(obj.source, 'source');
  if (source.length > 512) throwIpcError('INVALID_PARAMS', 'source is too long');
  const ref =
    obj.ref === undefined || obj.ref === null
      ? undefined
      : requireString(obj.ref, 'ref');
  if (ref !== undefined && ref.length > 128) {
    throwIpcError('INVALID_PARAMS', 'ref is too long');
  }
  let sparsePaths: string[] | undefined;
  if (obj.sparsePaths !== undefined && obj.sparsePaths !== null) {
    if (!Array.isArray(obj.sparsePaths) || obj.sparsePaths.length > 32) {
      throwIpcError('INVALID_PARAMS', 'sparsePaths must be an array of at most 32 entries');
    }
    sparsePaths = obj.sparsePaths.map((entry) => {
      const value = requireString(entry, 'sparsePaths entry');
      if (value.length > 256) throwIpcError('INVALID_PARAMS', 'sparsePaths entry is too long');
      return value;
    });
  }
  const parsed = parseMarketSource(
    { source, ...(ref !== undefined ? { ref } : {}), ...(sparsePaths !== undefined ? { sparsePaths } : {}) },
    homeDir,
  );
  if (parsed.ok && parsed.source.type === 'local') {
    throwIpcError('INVALID_PARAMS', 'Local folders must be added via the directory picker');
  }
  return {
    source,
    ...(ref !== undefined ? { ref } : {}),
    ...(sparsePaths !== undefined ? { sparsePaths } : {}),
  };
}

export function ownerMarketSources(directory: string, store: MarketSourceStore, assertCurrent?: () => void) {
  return new MarketSourceManager({
    store, cloneRoot: path.join(directory, 'sources'),
    sourceIdOf: createMarketSourceIdOf(path.join(directory, SOURCE_ID_KEY_DIR), assertCurrent), assertCurrent,
  });
}
