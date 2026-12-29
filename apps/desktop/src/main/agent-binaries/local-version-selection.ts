import fs from 'node:fs';
import path from 'node:path';

import {
  isBinaryVersionNotOlder,
  isBinaryVersionProbeInconclusiveError,
  normalizeBinaryVersion,
} from './binary-version-probe.js';

export interface VerifiedBinaryCandidate {
  directoryVersion: string;
  binaryPath: string;
}

export interface LocalBinarySelection {
  version: string;
  binaryPath: string;
  inconclusive?: boolean;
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
): Promise<LocalBinarySelection | null> {
  const requiredVersion = manifestVersion === undefined ? null : normalizeBinaryVersion(manifestVersion);
  if (!resolveVersion || (manifestVersion !== undefined && !requiredVersion)) return null;

  const resolved = await Promise.all(
    listVerifiedBinaries(installRoot, binaryName).map(async (candidate) => {
      try {
        const reported = await resolveVersion(candidate.binaryPath, signal);
        const version = reported ? normalizeBinaryVersion(reported) : null;
        return version ? { version, binaryPath: candidate.binaryPath, inconclusive: false as const } : null;
      } catch (err) {
        if (isBinaryVersionProbeInconclusiveError(err)) {
          return {
            version: normalizeBinaryVersion(candidate.directoryVersion) ?? candidate.directoryVersion,
            binaryPath: candidate.binaryPath,
            inconclusive: true as const,
          };
        }
        return null;
      }
    }),
  );
  const verified = resolved.reduce<{ version: string; binaryPath: string } | null>((preferred, candidate) => {
    if (!candidate || candidate.inconclusive) return preferred;
    if (requiredVersion !== null && !isBinaryVersionNotOlder(candidate.version, requiredVersion))
      return preferred;
    return !preferred || isBinaryVersionNotOlder(candidate.version, preferred.version)
      ? { version: candidate.version, binaryPath: candidate.binaryPath }
      : preferred;
  }, null);
  if (verified) return verified;

  return resolved.reduce<LocalBinarySelection | null>((preferred, candidate) => {
    if (!candidate || !candidate.inconclusive) return preferred;
    if (!preferred) return { version: candidate.version, binaryPath: candidate.binaryPath, inconclusive: true };
    const candVer = normalizeBinaryVersion(candidate.version);
    const prefVer = normalizeBinaryVersion(preferred.version);
    const isNewer = candVer && prefVer
      ? isBinaryVersionNotOlder(candVer, prefVer)
      : candidate.version >= preferred.version;
    return isNewer ? { version: candidate.version, binaryPath: candidate.binaryPath, inconclusive: true } : preferred;
  }, null);
}
