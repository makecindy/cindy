import { readFileSync } from 'node:fs';
import path from 'node:path';
import codexPackage from '../../../../../tools/codex-package/latest.json';
import { normalizeBinaryVersion } from './binary-version-probe.js';

let selectedBinary: () => string | undefined = () => undefined;
let cached: { binary: string; version: string } | undefined;

export function configureCodexCatalogBinary(resolve: () => string | undefined): void {
  selectedBinary = resolve;
  cached = undefined;
}

/** Managed packages install into versioned directories and can update ahead of Cindy. */
export function codexCatalogVersion(): string {
  const binary = selectedBinary();
  if (!binary || path.basename(path.dirname(binary)) !== 'bin') return codexPackage.version;
  if (cached?.binary === binary) return cached.version;
  try {
    const root = path.dirname(path.dirname(binary));
    const manifest = JSON.parse(readFileSync(path.join(root, 'codex-package.json'), 'utf8'));
    const version = typeof manifest.version === 'string' && normalizeBinaryVersion(manifest.version);
    if (version && path.resolve(root, manifest.entrypoint) === path.resolve(binary)) {
      cached = { binary, version };
      return version;
    }
  } catch {
    // A standalone binary or incomplete installation has no usable package manifest.
  }
  return codexPackage.version;
}
