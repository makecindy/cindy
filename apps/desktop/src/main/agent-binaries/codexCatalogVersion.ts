import { readFileSync } from 'node:fs';
import path from 'node:path';
import codexPackage from '../../../../../tools/codex-package/latest.json';
import { normalizeBinaryVersion, parseBinaryVersionOutput } from './binary-version-probe.js';

type ResolveBinary = () => string | { binary: string; version: string } | undefined;
let selectedBinary: ResolveBinary = () => undefined;
let cached: { binary: string; version: string } | undefined;

export function configureCodexCatalogBinary(resolve: ResolveBinary): void {
  selectedBinary = resolve;
  cached = undefined;
}

export function codexCatalogVersion(): string {
  const binary = selectedBinary();
  if (typeof binary === 'object') {
    return parseBinaryVersionOutput(binary.version, '') ?? codexPackage.version;
  }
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
  }
  return codexPackage.version;
}
