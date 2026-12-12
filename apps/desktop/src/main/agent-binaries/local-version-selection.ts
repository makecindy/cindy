import fs from 'node:fs';
import path from 'node:path';

import {
  isBinaryVersionNotOlder,
  normalizeBinaryVersion,
} from './binary-version-probe.js';

export interface VerifiedBinaryCandidate {
  directoryVersion: string;
  binaryPath: string;
}

export function listVerifiedBinaries(
  installRoot: () => string,
  binaryName: string,
): VerifiedBinaryCandidate[] {
  try {
    const root = installRoot();
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => ({
        directoryVersion: entry.name,
        binaryPath: path.join(root, entry.name, binaryName),
      }))
      .filter((candidate) => {
        try {
          fs.accessSync(path.join(root, candidate.directoryVersion, '.verified'));
          fs.accessSync(candidate.binaryPath, fs.constants.X_OK);
          return true;
        } catch {
          return false;
        }
      });
  } catch {
    return [];
  }
}

export async function findPreferredLocalBinary(
  installRoot: () => string,
  binaryName: string,
  manifestVersion: string | undefined,
  resolveVersion:
    ((binaryPath: string, signal?: AbortSignal) => Promise<string | null>) | undefined,
  signal?: AbortSignal,
): Promise<{ version: string; binaryPath: string } | null> {
  const requiredVersion = manifestVersion === undefined ? null : normalizeBinaryVersion(manifestVersion);
  if (!resolveVersion || (manifestVersion !== undefined && !requiredVersion)) return null;

  const resolved = await Promise.all(
    listVerifiedBinaries(installRoot, binaryName).map(async (candidate) => {
      try {
        const reported = await resolveVersion(candidate.binaryPath, signal);
        const version = reported ? normalizeBinaryVersion(reported) : null;
        return version ? { version, binaryPath: candidate.binaryPath } : null;
      } catch {
        return null;
      }
    }),
  );
  return resolved.reduce<{ version: string; binaryPath: string } | null>((preferred, candidate) => {
    if (!candidate || (requiredVersion !== null && !isBinaryVersionNotOlder(candidate.version, requiredVersion)))
      return preferred;
    return !preferred || isBinaryVersionNotOlder(candidate.version, preferred.version)
      ? candidate
      : preferred;
  }, null);
}
