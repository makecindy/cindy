import type { Manifest } from '../manifestService.js';

export interface VendorAsset {
  version: string;
  file: string;
  sha256: string;
  size: number;
}

function isSafeVersionDirectoryName(value: string): boolean {
  return (
    value.length > 0
    && value.length <= 128
    && value !== '.'
    && value !== '..'
    && /^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(value)
  );
}

export function getVendorAsset(manifest: Manifest, manifestField: string): VendorAsset | undefined {
  const raw = (manifest as unknown as Record<string, unknown>)[manifestField];
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (typeof obj.version !== 'string') return undefined;
  if (!isSafeVersionDirectoryName(obj.version)) return undefined;
  if (typeof obj.file !== 'string') return undefined;
  if (typeof obj.sha256 !== 'string') return undefined;
  if (typeof obj.size !== 'number') return undefined;
  return {
    version: obj.version,
    file: obj.file,
    sha256: obj.sha256,
    size: obj.size,
  };
}

const ASSET_PLATFORM_IN_PATH = /\/(linux-x64|linux-arm64|darwin-arm64|darwin-x64|win32-x64|win32-arm64)\//;

export function vendorAssetMatchesPlatform(asset: VendorAsset, platformKey: string): boolean {
  const assetPlatform = asset.file.match(ASSET_PLATFORM_IN_PATH)?.[1];
  return !assetPlatform || assetPlatform === platformKey;
}

export function resolveVendorAssetUrl(baseUrl: string, asset: VendorAsset): string {
  return `${baseUrl}/${asset.file}`;
}
