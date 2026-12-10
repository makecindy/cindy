import type { Manifest } from '../manifestService.js';
import type { AgentBinaryKind } from './binaryStatus.js';
import { isBinaryVersionNotOlder, normalizeBinaryVersion, parseBinaryVersionOutput } from './binary-version-probe.js';
import { getVendorAsset, vendorAssetMatchesPlatform } from './manifest.js';

export interface AgentBinaryVersionResult {
  kind: AgentBinaryKind;
  binaryPath: string | null;
  version: string | null;
  latestVersion: string | null;
  updateAvailable: boolean;
  latestCheckFailed: boolean;
  error?: string;
}

const MANIFEST_FIELD: Record<AgentBinaryKind, string> = {
  'claude-code': 'claudeCode',
  codex: 'codexPackage',
  pi: 'pi',
};

const DOWNLOAD_SHA256 = /^[0-9a-fA-F]{64}$/;

export function latestVersionFor(kind: AgentBinaryKind, manifest: Manifest | null, platformKey: string): string | null {
  if (!manifest) return null;
  const asset = getVendorAsset(manifest, MANIFEST_FIELD[kind]);
  if (!asset || !vendorAssetMatchesPlatform(asset, platformKey)) return null;
  if (!DOWNLOAD_SHA256.test(asset.sha256)) return null;
  if (!Number.isFinite(asset.size) || asset.size <= 0) return null;
  return asset.version;
}

export function isNewerBinaryVersion(version: string | null, latestVersion: string | null): boolean {
  if (!version || !latestVersion) return false;
  const current = parseBinaryVersionOutput(version, '');
  const latest = normalizeBinaryVersion(latestVersion);
  return !!current && !!latest && !isBinaryVersionNotOlder(current, latest);
}
