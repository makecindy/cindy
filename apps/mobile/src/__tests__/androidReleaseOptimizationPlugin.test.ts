import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { gunzipSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

const require = createRequire(import.meta.url);
const nodeFs = require('node:fs') as typeof import('node:fs');
const buildExpoConfig = require('../../app.config.js') as () => {
  plugins: Array<string | [string, Record<string, unknown>]>;
};
const {
  enableDefaultProguardOptimizations,
  configureAndroidReleasePackaging,
} = require('../../plugins/with-android-release-optimization.js') as {
  enableDefaultProguardOptimizations: (source: string) => string;
  configureAndroidReleasePackaging: (source: string) => string;
};

const ISOLATED_ENV_PATTERN = /^(?:EXPO_PUBLIC_|CINDY_|EAS_|XDT_)/i;
const DEV_ENDPOINT_MANIFEST_PATH = resolve(__dirname, '../../../../config/endpoint.dev.json');

function resolveExpoConfigForRegion(region: 'cn' | 'global' | 'dev') {
  const savedEnv = new Map<string, string | undefined>();
  for (const key of Object.keys(process.env)) {
    if (ISOLATED_ENV_PATTERN.test(key)) {
      savedEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  const originalReadFileSync = nodeFs.readFileSync;
  if (region === 'dev') {
    nodeFs.readFileSync = ((file: Parameters<typeof originalReadFileSync>[0], ...args: unknown[]) => {
      if (typeof file === 'string' && resolve(file) === DEV_ENDPOINT_MANIFEST_PATH) {
        return JSON.stringify({ schemaVersion: 1, cdnBaseUrl: 'https://example.invalid/cindy' });
      }
      return Reflect.apply(originalReadFileSync, nodeFs, [file, ...args]);
    }) as typeof nodeFs.readFileSync;
  }

  try {
    process.env.EXPO_PUBLIC_CINDY_AUTH_REGION = region;
    return buildExpoConfig();
  } finally {
    nodeFs.readFileSync = originalReadFileSync;
    for (const key of Object.keys(process.env)) {
      if (ISOLATED_ENV_PATTERN.test(key)) {
        delete process.env[key];
      }
    }
    for (const [key, value] of savedEnv) {
      if (value !== undefined) {
        process.env[key] = value;
      }
    }
  }
}

function readNullTerminatedUtf8(buffer: Buffer, start: number, end: number): string {
  const slice = buffer.subarray(start, end);
  const nul = slice.indexOf(0);
  return (nul === -1 ? slice : slice.subarray(0, nul)).toString('utf8');
}

function parseTarSize(header: Buffer): number {
  if ((header[124] & 0x80) !== 0) {
    let size = header[124] & 0x7f;
    for (let i = 125; i < 136; i += 1) {
      size = size * 256 + header[i];
    }
    if (!Number.isSafeInteger(size) || size < 0) {
      throw new Error(`Invalid binary tar entry size: ${size}`);
    }
    return size;
  }
  const raw = readNullTerminatedUtf8(header, 124, 136).trim();
  const size = raw ? Number.parseInt(raw, 8) : 0;
  if (!Number.isSafeInteger(size) || size < 0) {
    throw new Error(`Invalid octal tar entry size: ${raw}`);
  }
  return size;
}

function parsePaxHeader(data: Buffer): { path?: string; size?: number } {
  const metadata: { path?: string; size?: number } = {};
  let cursor = 0;
  while (cursor < data.length) {
    const spaceIdx = data.indexOf(0x20, cursor);
    if (spaceIdx === -1) break;
    const recordLength = Number.parseInt(data.subarray(cursor, spaceIdx).toString('ascii'), 10);
    if (!Number.isInteger(recordLength) || recordLength <= 0 || cursor + recordLength > data.length) {
      break;
    }
    const record = data.subarray(spaceIdx + 1, cursor + recordLength - 1).toString('utf8');
    const eqIdx = record.indexOf('=');
    if (eqIdx !== -1) {
      const key = record.slice(0, eqIdx);
      const value = record.slice(eqIdx + 1);
      if (key === 'path') {
        metadata.path = value;
      } else if (key === 'size') {
        const parsedSize = Number.parseInt(value, 10);
        if (Number.isSafeInteger(parsedSize) && parsedSize >= 0) {
          metadata.size = parsedSize;
        }
      }
    }
    cursor += recordLength;
  }
  return metadata;
}

function readEntryFromTgz(archivePath: string, entryPath: string): string {
  const tarBuffer = gunzipSync(readFileSync(archivePath));
  let offset = 0;
  let gnuLongName: string | undefined;
  let paxOverride: { path?: string; size?: number } | undefined;

  while (offset + 512 <= tarBuffer.length) {
    const header = tarBuffer.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) break;

    const typeflag = String.fromCharCode(header[156]);
    const headerSize = parseTarSize(header);
    const isMeta = typeflag === 'L' || typeflag === 'x' || typeflag === 'g';
    const size = isMeta ? headerSize : (paxOverride?.size ?? headerSize);
    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    if (dataEnd > tarBuffer.length) {
      throw new Error(`Truncated tar entry in ${archivePath}`);
    }
    const nextOffset = dataStart + Math.ceil(size / 512) * 512;

    if (typeflag === 'L') {
      gnuLongName = readNullTerminatedUtf8(tarBuffer, dataStart, dataEnd);
      offset = nextOffset;
      continue;
    }
    if (typeflag === 'x') {
      paxOverride = parsePaxHeader(tarBuffer.subarray(dataStart, dataEnd));
      offset = nextOffset;
      continue;
    }
    if (typeflag === 'g') {
      offset = nextOffset;
      continue;
    }

    const name = readNullTerminatedUtf8(header, 0, 100);
    const prefix = readNullTerminatedUtf8(header, 345, 500);
    const rawPath = paxOverride?.path ?? gnuLongName ?? (prefix ? `${prefix}/${name}` : name);
    const normalizedPath = rawPath.replace(/^\.\//, '');
    gnuLongName = undefined;
    paxOverride = undefined;

    if ((typeflag === '0' || typeflag === '\0') && normalizedPath === entryPath) {
      return tarBuffer.subarray(dataStart, dataEnd).toString('utf8');
    }
    offset = nextOffset;
  }

  throw new Error(`Entry "${entryPath}" not found in ${archivePath}`);
}

describe('Android release R8 configuration', () => {
  it.each(['cn', 'global', 'dev'] as const)('enables code and resource shrinking for %s', (region) => {
    const config = resolveExpoConfigForRegion(region);
    const buildPropertiesEntry = config.plugins.find(
      (item): item is [string, Record<string, unknown>] => Array.isArray(item) && item[0] === 'expo-build-properties',
    );
    expect(buildPropertiesEntry?.[1]?.android).toEqual({
      enableMinifyInReleaseBuilds: true,
      enableShrinkResourcesInReleaseBuilds: true,
    });
    expect(config.plugins.includes('./plugins/with-android-release-optimization')).toBe(true);
  });

  it('replaces the non-optimizing defaults in the installed Expo template and survives repeated prebuilds', () => {
    const templatePath = resolve(dirname(require.resolve('expo/package.json')), 'template.tgz');
    const template = readEntryFromTgz(templatePath, 'package/android/app/build.gradle');
    const optimized = enableDefaultProguardOptimizations(template);
    expect(optimized).toContain('getDefaultProguardFile("proguard-android-optimize.txt")');
    expect(optimized).not.toContain('getDefaultProguardFile("proguard-android.txt")');
    expect(optimized).toContain('minifyEnabled enableMinifyInReleaseBuilds');
    expect(optimized).toContain('"proguard-rules.pro"');
    expect(enableDefaultProguardOptimizations(optimized)).toBe(optimized);
  });

  it('keeps application and SDK rules while replacing a single-quoted default', () => {
    const source = "proguardFiles getDefaultProguardFile('proguard-android.txt'), 'proguard-rules.pro', 'sdk-rules.pro'";
    expect(enableDefaultProguardOptimizations(source)).toBe(
      "proguardFiles getDefaultProguardFile('proguard-android-optimize.txt'), 'proguard-rules.pro', 'sdk-rules.pro'",
    );
  });

  it('stops prebuild when the default rule-file contract changes', () => {
    expect(() => enableDefaultProguardOptimizations("proguardFiles 'custom.pro'")).toThrow(/Expo template/);
  });

  it('configures locale filters, resource excludes, and uncompressed .cgz assets idempotently on the Expo template', () => {
    const templatePath = resolve(dirname(require.resolve('expo/package.json')), 'template.tgz');
    const template = readEntryFromTgz(templatePath, 'package/android/app/build.gradle');
    const configured = configureAndroidReleasePackaging(template);
    expect(configured).toContain('resourceConfigurations += [');
    expect(configured).toContain('"zh-rCN"');
    expect(configured).toContain('"b+zh+Hans"');
    expect(configured).toMatch(/resourceConfigurations \+= \[[^\]]*"it"[^\]]*\]/);
    expect(configured).toContain('org/apache/commons/codec/language/bm/**');
    expect(configured).toContain('META-INF/androidx/**/LICENSE.txt');
    expect(configured).toContain('noCompress += ["cgz"]');
    expect(configureAndroidReleasePackaging(configured)).toBe(configured);

    const stale = configured
      .replace(/resourceConfigurations \+= \[[^\]]*\]/, 'resourceConfigurations += ["en"]')
      .replace(/excludes \+= \[[^\]]*\]/, 'excludes += ["org/apache/commons/codec/language/bm/**"]');
    expect(configureAndroidReleasePackaging(stale)).toBe(configured);
  });
});
