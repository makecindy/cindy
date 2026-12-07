import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

import { fetchJsonWithTimeout, downloadToFileWithTimeout, createDownloadProgressLogger } from '../tools/shared/fetch-with-timeout.mjs';
import { loadEndpointManifestBaseUrl } from './shared/client-endpoint-build-env.mjs';

function getCdnBase() {
  return (
    process.env.XDT_CDN_BASE_URL?.trim().replace(/\/+$/, '') ||
    loadEndpointManifestBaseUrl({ authRegion: process.env.CINDY_AUTH_REGION })
  );
}

const KIND_CDN = {
  claude: { pathPrefix: 'claude-code', base: 'claude', manifestField: 'claudeCode' },
  codex: { pathPrefix: 'codex', base: 'codex', manifestField: 'codex' },
  ripgrep: { pathPrefix: 'ripgrep', base: 'rg', manifestField: 'ripgrep' },
};

function binFileFor(base, platformKey) {
  return platformKey.startsWith('win32') ? `${base}.exe` : base;
}

function sha256File(filePath) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(filePath);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

async function tryGetManifestAsset(manifestField, platformKey, version) {
  const cdnBase = getCdnBase();
  for (const suffix of ['-canary', '']) {
    const url = `${cdnBase}/manifest-${platformKey}${suffix}.json?t=${encodeURIComponent(version)}`;
    try {
      const manifest = await fetchJsonWithTimeout(url, {}, { totalTimeoutMs: 10_000 });
      const asset = manifest?.[manifestField];
      if (asset && asset.version === version) return asset;
    } catch {
    }
  }
  return null;
}

export async function downloadFromCdn({ kind, version, platformKey, binPath }) {
  const cfg = KIND_CDN[kind];
  if (!cfg) throw new Error(`CDN fallback not supported for kind: ${kind} (only claude / codex / ripgrep)`);

  const binFile = binFileFor(cfg.base, platformKey);
  const gzUrl = `${getCdnBase()}/${cfg.pathPrefix}/${version}/${platformKey}/${binFile}.gz`;

  const asset = await tryGetManifestAsset(cfg.manifestField, platformKey, version);
  const expectedGzSha = typeof asset?.sha256 === 'string' ? asset.sha256.toLowerCase() : null;
  const expectedBinSha = typeof asset?.binarySha256 === 'string' ? asset.binarySha256.toLowerCase() : null;

  const gzTmp = `${binPath}.gz.tmp`;
  const binTmp = `${binPath}.tmp`;
  fs.mkdirSync(path.dirname(binPath), { recursive: true });

  try {
    const progress = createDownloadProgressLogger(`${kind} ${platformKey} CDN`);
    try {
      await downloadToFileWithTimeout(gzUrl, gzTmp, {}, {
        connectTimeoutMs: 15_000,
        stallTimeoutMs: 20_000,
        totalTimeoutMs: 1_800_000,
        minThroughputBytesPerSec: 0,
        onProgress: progress.onProgress,
      });
    } finally {
      progress.finish();
    }

    if (expectedGzSha) {
      const actual = await sha256File(gzTmp);
      if (actual !== expectedGzSha) {
        throw new Error(`CDN .gz sha256 mismatch for ${kind} ${platformKey}@${version}: expected ${expectedGzSha}, got ${actual}`);
      }
    }

    await pipeline(fs.createReadStream(gzTmp), createGunzip(), fs.createWriteStream(binTmp));

    if (expectedBinSha) {
      const actual = await sha256File(binTmp);
      if (actual !== expectedBinSha) {
        throw new Error(`CDN binary sha256 mismatch for ${kind} ${platformKey}@${version}: expected ${expectedBinSha}, got ${actual}`);
      }
    }

    fs.renameSync(binTmp, binPath);
    if (!binFile.endsWith('.exe')) {
      try { fs.chmodSync(binPath, 0o755); } catch { }
    }

    return { url: gzUrl, gzVerified: Boolean(expectedGzSha), binaryVerified: Boolean(expectedBinSha) };
  } finally {
    try { fs.rmSync(gzTmp, { force: true }); } catch { }
    try { fs.rmSync(binTmp, { force: true }); } catch { }
  }
}
