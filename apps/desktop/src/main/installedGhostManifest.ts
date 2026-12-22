import crypto from 'node:crypto';
import path from 'node:path';

import {
  ghostManifestToLegacyV2DigestFormat,
  validateInstalledGhostManifest,
  type GhostManifest,
} from '../shared/ghost.js';
import { readBoundedFileNoFollow, readBoundedFileNoFollowSync } from './utils/readBoundedFile.js';

export type InstalledGhostManifestParse =
  | { ok: true; manifest: GhostManifest; legacyManualIgnored: boolean }
  | { ok: false; reason: string };

export interface InstalledGhostManifestSnapshot {
  manifest: GhostManifest;
  legacyManualIgnored: boolean;
  rawManifestSha256: string;
  releasedLegacyDigestFormat: unknown;
  legacyDigestFormats: readonly unknown[];
}

export type InstalledGhostManifestSnapshotRead =
  { ok: true; snapshot: InstalledGhostManifestSnapshot } | { ok: false; reason: string };

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

export function parseInstalledGhostManifest(raw: unknown): InstalledGhostManifestParse {
  const strict = validateInstalledGhostManifest(raw);
  if (strict.ok) return { ok: true, manifest: strict.manifest, legacyManualIgnored: false };
  if (!isPlainObject(raw) || !Object.prototype.hasOwnProperty.call(raw, 'manual')) {
    return { ok: false, reason: strict.reason };
  }
  const withoutLegacyManual = { ...raw };
  delete withoutLegacyManual.manual;
  const compatible = validateInstalledGhostManifest(withoutLegacyManual);
  return compatible.ok
    ? { ok: true, manifest: compatible.manifest, legacyManualIgnored: true }
    : { ok: false, reason: compatible.reason };
}

export function readInstalledGhostManifest(
  dir: string,
  maxBytes: number,
): InstalledGhostManifestParse {
  const result = readInstalledGhostManifestSnapshot(dir, maxBytes);
  return result.ok
    ? {
        ok: true,
        manifest: result.snapshot.manifest,
        legacyManualIgnored: result.snapshot.legacyManualIgnored,
      }
    : result;
}

export function readInstalledGhostManifestSnapshot(
  dir: string,
  maxBytes: number,
): InstalledGhostManifestSnapshotRead {
  try {
    const bytes = readBoundedFileNoFollowSync(path.join(dir, 'ghost.json'), maxBytes);
    return parseInstalledGhostManifestSnapshot(bytes);
  } catch {
    return { ok: false, reason: 'manifest could not be read' };
  }
}

export async function readInstalledGhostManifestSnapshotAsync(
  dir: string,
  maxBytes: number,
): Promise<InstalledGhostManifestSnapshotRead> {
  try {
    return parseInstalledGhostManifestSnapshot(
      await readBoundedFileNoFollow(path.join(dir, 'ghost.json'), maxBytes, { nonBlocking: true }),
    );
  } catch {
    return { ok: false, reason: 'manifest could not be read' };
  }
}

function parseInstalledGhostManifestSnapshot(
  bytes: Buffer | null,
): InstalledGhostManifestSnapshotRead {
  if (bytes === null) return { ok: false, reason: 'manifest is not a bounded regular file' };
  const raw = JSON.parse(bytes.toString('utf8')) as unknown;
  const parsed = parseInstalledGhostManifest(raw);
  if (!parsed.ok) return parsed;
  const current = parsed.manifest;
  const legacy = ghostManifestToLegacyV2DigestFormat(current, raw);
  return {
    ok: true,
    snapshot: {
      manifest: current,
      legacyManualIgnored: parsed.legacyManualIgnored,
      rawManifestSha256: crypto.createHash('sha256').update(bytes).digest('hex'),
      releasedLegacyDigestFormat: legacy,
      legacyDigestFormats:
        JSON.stringify(current) === JSON.stringify(legacy) ? [current] : [current, legacy],
    },
  };
}

export function readInstalledGhostManifestDigestFormats(dir: string, maxBytes: number): unknown[] {
  const result = readInstalledGhostManifestSnapshot(dir, maxBytes);
  return result.ok ? [...result.snapshot.legacyDigestFormats] : [];
}
