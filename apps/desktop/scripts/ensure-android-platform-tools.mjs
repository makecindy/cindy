#!/usr/bin/env node

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  downloadToFileWithTimeout,
  createDownloadProgressLogger,
} from '../../../tools/shared/fetch-with-timeout.mjs';
import { sha256File, sha256Hex, assertSha256 } from '../../../tools/shared/verify-sha256.mjs';
import { loadEndpointManifestBaseUrl } from '../../../scripts/shared/client-endpoint-build-env.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..', '..');
const BIN_ROOT = path.join(REPO_ROOT, 'apps', 'android-platform-tools-bin');

const ZIP_ENTRY_PREFIX = 'platform-tools/';

const PINNED = {
  'win32-x64': {
    version: '32.0.0',
    zipOs: 'windows',
    files: {
      'adb.exe': 'e79dc8fc3c6385192bdccd7ff7eabe3d5c1ec292475a06b04d82759f07655982',
      'AdbWinApi.dll': 'd60103a5e99bc9888f786ee916f5d6e45493c3247972cb053833803de7e95cf9',
      'AdbWinUsbApi.dll': '25207c506d29c4e8dceb61b4bd50e8669ba26012988a43fbf26a890b1e60fc97',
    },
  },
};

function log(msg) {
  console.log(`[android-platform-tools] ${msg}`);
}

export function isSupportedPlatformKey(platformKey) {
  return Object.hasOwn(PINNED, platformKey);
}

export function expectedHashesFor(platformKey) {
  const spec = PINNED[platformKey];
  return spec ? { ...spec.files } : null;
}

export function currentPlatformKey() {
  if (process.platform === 'win32' && process.arch === 'x64') return 'win32-x64';
  return null;
}

export function readPinnedVersion(platformKey, binRoot = BIN_ROOT) {
  const propsPath = path.join(binRoot, platformKey, 'source.properties');
  if (!fs.existsSync(propsPath)) {
    throw new Error(
      `missing ${path.relative(REPO_ROOT, propsPath)} — 无法确定 pin 版本。` +
        `该文件与 NOTICE.txt 是有意入仓的文本(不占 LFS),不应被删除。`,
    );
  }
  const revision = /^Pkg\.Revision=(.+)$/m.exec(fs.readFileSync(propsPath, 'utf8'))?.[1]?.trim();
  if (!revision) {
    throw new Error(`cannot parse Pkg.Revision from ${path.relative(REPO_ROOT, propsPath)}`);
  }
  return revision;
}

export function downloadUrlFor(platformKey, version) {
  const spec = PINNED[platformKey];
  if (!spec) throw new Error(`unsupported platform key: ${platformKey}`);
  return `https://dl.google.com/android/repository/platform-tools_r${version}-${spec.zipOs}.zip`;
}

export function resolveOssBaseUrl() {
  return (
    process.env.XDT_CDN_BASE_URL?.trim().replace(/\/+$/, '') ||
    loadEndpointManifestBaseUrl({ authRegion: process.env.CINDY_AUTH_REGION })
  );
}

export function ossZipUrlFor(platformKey, version, baseUrl) {
  const spec = PINNED[platformKey];
  if (!spec) throw new Error(`unsupported platform key: ${platformKey}`);
  if (!baseUrl) throw new Error('OSS base url unavailable');
  return `${baseUrl}/android-platform-tools/${version}/platform-tools_r${version}-${spec.zipOs}.zip`;
}

export function verifyInstalled(platformKey, binRoot = BIN_ROOT) {
  const spec = PINNED[platformKey];
  if (!spec) return { ok: false, reason: `unsupported platform key: ${platformKey}` };
  try {
    const declaredVersion = readPinnedVersion(platformKey, binRoot);
    if (declaredVersion !== spec.version) {
      return {
        ok: false,
        reason: `version mismatch: source.properties declares ${declaredVersion} but pinned hashes are for ${spec.version}`,
      };
    }
  } catch {
    return { ok: false, reason: 'cannot read source.properties for version check' };
  }
  for (const [name, expected] of Object.entries(spec.files)) {
    const filePath = path.join(binRoot, platformKey, name);
    if (!fs.existsSync(filePath)) return { ok: false, reason: `${name} missing` };
    const actual = sha256File(filePath);
    if (actual !== expected) {
      return { ok: false, reason: `${name} sha256 mismatch (expected ${expected}, got ${actual})` };
    }
  }
  return { ok: true };
}

async function extractVerifiedFiles(zipBuffer, platformKey, destDir) {
  const spec = PINNED[platformKey];
  const { default: JSZip } = await import('jszip');
  const zip = await JSZip.loadAsync(zipBuffer);
  const staged = new Map();

  for (const [name, expected] of Object.entries(spec.files)) {
    const entry = zip.file(`${ZIP_ENTRY_PREFIX}${name}`);
    if (!entry) throw new Error(`zip 内找不到 ${ZIP_ENTRY_PREFIX}${name}`);
    const content = await entry.async('nodebuffer');
    assertSha256({
      actualHex: sha256Hex(content),
      expected,
      label: `${name} (platform-tools ${platformKey})`,
    });
    staged.set(name, content);
  }

  fs.mkdirSync(destDir, { recursive: true });
  for (const [name, content] of staged) {
    fs.writeFileSync(path.join(destDir, name), content);
  }
  return [...staged.keys()];
}

/**
 * 确保指定平台的 platform-tools 二进制就位。
 *
 * @returns {Promise<{ status: 'skipped'|'installed', version: string, files?: string[], source?: string }>}
 */
export async function ensureAndroidPlatformTools({
  platformKey = currentPlatformKey(),
  force = false,
  binRoot = BIN_ROOT,
} = {}) {
  if (!platformKey || !isSupportedPlatformKey(platformKey)) {
    throw new Error(
      `unsupported platform key: ${platformKey ?? '(none)'} — ` +
        `仅 ${Object.keys(PINNED).join(', ')} 需要预置,其他平台由运行时按需下载。`,
    );
  }

  const version = readPinnedVersion(platformKey, binRoot);
  const spec = PINNED[platformKey];
  if (version !== spec.version) {
    throw new Error(
      `版本不一致:source.properties 声明 ${version},但 PINNED 哈希对应 ${spec.version}。` +
        `升级时需同步更新 source.properties 与脚本中的 sha256(先手工放新版文件,再用 --print-hashes 现算)。`,
    );
  }
  const destDir = path.join(binRoot, platformKey);

  if (!force) {
    const installed = verifyInstalled(platformKey, binRoot);
    if (installed.ok) {
      log(`${platformKey}: already present @ ${version} (sha256 verified), skip`);
      return { status: 'skipped', version };
    }
    log(`${platformKey}: need fetch @ ${version} — ${installed.reason}`);
  }

  const localZip = process.env.CINDY_ANDROID_PLATFORM_TOOLS_ZIP?.trim();
  if (localZip) {
    if (!fs.existsSync(localZip)) {
      throw new Error(`CINDY_ANDROID_PLATFORM_TOOLS_ZIP 指向的文件不存在:${localZip}`);
    }
    log(`${platformKey}: 使用本地 zip ${localZip}`);
    const files = await extractVerifiedFiles(fs.readFileSync(localZip), platformKey, destDir);
    log(`${platformKey}: installed @ ${version} from local zip (${files.join(', ')})`);
    return { status: 'installed', version, files };
  }

  const preferOss = /^(1|true|yes)$/i.test(
    process.env.CINDY_ANDROID_PLATFORM_TOOLS_PREFER_OSS?.trim() ?? '',
  );
  const order = preferOss ? ['oss', 'upstream'] : ['upstream', 'oss'];

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-platform-tools-'));
  const tmpZip = path.join(tmpDir, 'platform-tools.zip');
  const attempts = [];
  try {
    for (let i = 0; i < order.length; i++) {
      const source = order[i];
      const isLastSource = i === order.length - 1;
      let url;
      try {
        url =
          source === 'upstream'
            ? downloadUrlFor(platformKey, version)
            : ossZipUrlFor(platformKey, version, resolveOssBaseUrl());
      } catch (err) {
        attempts.push(`${source}: ${err.message}`);
        continue;
      }
      try {
        log(`${platformKey}: downloading from ${source} — ${url}`);
        const progress = createDownloadProgressLogger(`platform-tools ${platformKey} ${source}`);
        try {
          await downloadToFileWithTimeout(
            url,
            tmpZip,
            {},
            isLastSource
              ? {
                  connectTimeoutMs: 15_000,
                  stallTimeoutMs: 20_000,
                  totalTimeoutMs: 1_800_000,
                  minThroughputBytesPerSec: 0,
                  onProgress: progress.onProgress,
                }
              : { onProgress: progress.onProgress },
          );
        } finally {
          progress.finish();
        }
        const files = await extractVerifiedFiles(fs.readFileSync(tmpZip), platformKey, destDir);
        log(`${platformKey}: installed @ ${version} from ${source} (${files.join(', ')})`);
        return { status: 'installed', version, files, source };
      } catch (err) {
        attempts.push(`${source} (${url}): ${err.message}`);
        try { fs.rmSync(tmpZip, { force: true }); } catch { }
      }
    }
    throw new Error(
      `无法就位 Android platform-tools ${platformKey}@${version}:所有来源均失败\n` +
        attempts.map((a) => `  - ${a}`).join('\n') + '\n' +
        `  出路 1: 设 CINDY_ANDROID_PLATFORM_TOOLS_ZIP=<本地 zip 路径> 后重试;\n` +
        `  出路 2: 手工把 ${Object.keys(PINNED[platformKey].files).join(' / ')} 放进 ` +
        `apps/android-platform-tools-bin/${platformKey}/(sha256 需匹配)。`,
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

function parseArgs(argv) {
  const out = { platformKey: currentPlatformKey(), force: false, printHashes: false };
  for (const arg of argv) {
    if (arg === '--force') out.force = true;
    else if (arg === '--print-hashes') out.printHashes = true;
    else if (arg.startsWith('--platform-key=')) out.platformKey = arg.slice('--platform-key='.length);
    else throw new Error(`unknown argument: ${arg}`);
  }
  return out;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  const args = parseArgs(process.argv.slice(2));
  if (args.printHashes) {
    const key = args.platformKey ?? 'win32-x64';
    for (const name of Object.keys(PINNED[key]?.files ?? {})) {
      const p = path.join(BIN_ROOT, key, name);
      console.log(`${fs.existsSync(p) ? sha256File(p) : '(missing)'}  ${name}`);
    }
  } else if (!args.platformKey || !isSupportedPlatformKey(args.platformKey)) {
    log(`${args.platformKey ?? process.platform + '-' + process.arch}: not a supported platform, skip`);
  } else {
    ensureAndroidPlatformTools(args).catch((err) => {
      console.error(`ERROR: ${err.message}`);
      process.exit(1);
    });
  }
}
