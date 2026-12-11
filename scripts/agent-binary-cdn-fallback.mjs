import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createGunzip } from 'node:zlib';
import { pipeline } from 'node:stream/promises';

import { fetchJsonWithTimeout, downloadToFileWithTimeout, createDownloadProgressLogger } from '../tools/shared/fetch-with-timeout.mjs';
import { normalizeExpectedSha256 } from '../tools/shared/verify-sha256.mjs';
import { writeDirDistManifest } from '../tools/shared/dir-dist-manifest.mjs';
import { loadEndpointManifestBaseUrl } from './shared/client-endpoint-build-env.mjs';

function getCdnBase() {
  return (
    process.env.XDT_CDN_BASE_URL?.trim().replace(/\/+$/, '') ||
    loadEndpointManifestBaseUrl({ authRegion: process.env.CINDY_AUTH_REGION })
  );
}

const CDN_DOWNLOAD_TIMEOUTS = Object.freeze({
  connectTimeoutMs: 15_000,
  stallTimeoutMs: 20_000,
  totalTimeoutMs: 1_800_000,
  minThroughputBytesPerSec: 0,
});

const KIND_CDN = {
  claude: { pathPrefix: 'claude-code', base: 'claude', manifestField: 'claudeCode' },
  codex: { pathPrefix: 'codex', base: 'codex', manifestField: 'codex' },
  ripgrep: { pathPrefix: 'ripgrep', base: 'rg', manifestField: 'ripgrep' },
};

const DIR_DIST_CDN = {
  codex: { manifestField: 'codexPackage' },
  pi: { manifestField: 'pi' },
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

async function tryGetManifestAsset(manifestField, platformKey, version, acceptAsset = () => true) {
  const cdnBase = getCdnBase();
  for (const suffix of ['-canary', '']) {
    const url = `${cdnBase}/manifest-${platformKey}${suffix}.json?t=${encodeURIComponent(version)}`;
    try {
      const manifest = await fetchJsonWithTimeout(url, {}, { totalTimeoutMs: 10_000 });
      const asset = manifest?.[manifestField];
      if (asset && asset.version === version && acceptAsset(asset)) return asset;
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
        ...CDN_DOWNLOAD_TIMEOUTS,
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

export async function downloadDirDistFromCdn({ kind, version, platformKey, destDir, unpack, validate }) {
  const cfg = DIR_DIST_CDN[kind];
  if (!cfg) throw new Error(`Directory CDN fallback not supported for kind: ${kind} (only codex / pi)`);
  if (typeof validate !== 'function') throw new Error(`Directory CDN fallback for ${kind} requires a validate(dir) check`);

  const asset = await tryGetManifestAsset(cfg.manifestField, platformKey, version, (candidate) =>
    typeof candidate.file === 'string' && candidate.file.trim().length > 0 && normalizeExpectedSha256(candidate.sha256),
  );
  if (!asset) {
    throw new Error(`CDN manifest has no verifiable ${cfg.manifestField}@${version} for ${platformKey}`);
  }
  const expectedSha = normalizeExpectedSha256(asset.sha256);
  const url = `${getCdnBase()}/${asset.file.replace(/^\/+/, '')}`;

  fs.mkdirSync(path.dirname(destDir), { recursive: true });
  const staging = fs.mkdtempSync(`${destDir}.cdn-`);
  const archivePath = path.join(staging, 'dist.tar.gz');
  const next = path.join(staging, 'next');
  const previous = path.join(staging, 'previous');
  let keepStaging = false;
  try {
    const progress = createDownloadProgressLogger(`${kind} ${platformKey} CDN`);
    try {
      await downloadToFileWithTimeout(url, archivePath, {}, {
        ...CDN_DOWNLOAD_TIMEOUTS,
        onProgress: progress.onProgress,
      });
    } finally {
      progress.finish();
    }

    const actualSha = await sha256File(archivePath);
    if (actualSha !== expectedSha) {
      throw new Error(`CDN archive sha256 mismatch for ${kind} ${platformKey}@${version}: expected ${expectedSha}, got ${actualSha}`);
    }

    await unpack({ archivePath, destDir: next, version, platformKey });
    fs.writeFileSync(path.join(next, '.version'), `${version}\n`);
    writeDirDistManifest(next);
    if (!validate(next)) {
      throw new Error(`CDN archive for ${kind} ${platformKey}@${version} failed directory validation; keeping the existing runtime`);
    }

    if (fs.existsSync(destDir)) fs.renameSync(destDir, previous);
    try {
      fs.renameSync(next, destDir);
    } catch (err) {
      if (fs.existsSync(previous)) {
        try {
          fs.renameSync(previous, destDir);
        } catch (restoreErr) {
          keepStaging = true;
          throw new Error(`Cannot restore previous runtime at ${previous}: ${restoreErr.message}`, { cause: err });
        }
      }
      throw err;
    }
    return { url, sha256: expectedSha };
  } finally {
    if (!keepStaging) {
      try { fs.rmSync(staging, { recursive: true, force: true }); } catch { }
    }
  }
}
