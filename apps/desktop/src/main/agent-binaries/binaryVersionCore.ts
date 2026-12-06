import type { Manifest } from '../manifestService.js';
import type { AgentBinaryKind } from './binaryStatus.js';
import { isBinaryVersionNotOlder, normalizeBinaryVersion, parseBinaryVersionOutput } from './binary-version-probe.js';
import { getVendorAsset, vendorAssetMatchesPlatform } from './manifest.js';

export interface AgentBinaryVersionResult {
  kind: AgentBinaryKind;
  binaryPath: string | null;
  version: string | null;
  /** Latest version on the active update channel; only filled for `checkLatest`. */
  latestVersion: string | null;
  /** The channel version is strictly newer than the local one (Claude/Codex only). */
  updateAvailable: boolean;
  /** `checkLatest` could not read the channel manifest, so "no update" is unknown. */
  latestCheckFailed: boolean;
  error?: string;
}

// Same fields as agent-binaries CONFIG. Only an asset the installer can
// actually consume (complete metadata, this platform) may advertise an update.
const MANIFEST_FIELD: Record<AgentBinaryKind, string> = {
  'claude-code': 'claudeCode',
  codex: 'codexPackage',
  pi: 'pi',
};

// downloader/index.ts rejects anything that is not exactly 64 hex chars.
const DOWNLOAD_SHA256 = /^[0-9a-fA-F]{64}$/;

export function latestVersionFor(kind: AgentBinaryKind, manifest: Manifest | null, platformKey: string): string | null {
  if (!manifest) return null;
  const asset = getVendorAsset(manifest, MANIFEST_FIELD[kind]);
  if (!asset || !vendorAssetMatchesPlatform(asset, platformKey)) return null;
  // download() rejects a non-hex sha256; a non-positive expectedSize makes a
  // normal Content-Length fail the transport check and keep the old runtime.
  if (!DOWNLOAD_SHA256.test(asset.sha256)) return null;
  if (!Number.isFinite(asset.size) || asset.size <= 0) return null;
  return asset.version;
}

// Same ordering the startup installer uses to keep a local runtime that is not
// older than the manifest, so the About action never offers a no-op relaunch.
export function isNewerBinaryVersion(version: string | null, latestVersion: string | null): boolean {
  if (!version || !latestVersion) return false;
  const current = parseBinaryVersionOutput(version, '');
  const latest = normalizeBinaryVersion(latestVersion);
  return !!current && !!latest && !isBinaryVersionNotOlder(current, latest);
}
