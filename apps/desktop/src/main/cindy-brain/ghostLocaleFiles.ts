import fs from 'node:fs';
import path from 'node:path';

import {
  GHOST_LOCALE_MAX_BYTES,
  validateGhostManifestLocaleResource,
  type GhostManifest,
} from '../../shared/ghost.js';
import { classifyGhostDirEntrySync } from './ghostContentTree.js';
import { readBoundedFileNoFollowSync } from '../utils/readBoundedFile.js';

export type GhostLocaleDirectoryValidation = { ok: true } | { ok: false; reason: string };

function resolveExactFile(rootDir: string, relativePath: string): string {
  const segments = relativePath.split('/');
  let current = rootDir;
  for (let index = 0; index < segments.length; index += 1) {
    const segment = segments[index];
    const entries = fs.readdirSync(current, { withFileTypes: true });
    const exact = entries.find((entry) => entry.name === segment);
    if (!exact) {
      const caseInsensitive = entries.find(
        (entry) => entry.name.toLowerCase() === segment.toLowerCase(),
      );
      if (caseInsensitive) {
        throw new Error(
          `路径大小写不一致：manifest 声明 ${JSON.stringify(segment)}，磁盘实际为 ${JSON.stringify(caseInsensitive.name)}`,
        );
      }
      throw new Error(`路径不存在：${relativePath}`);
    }
    const isLast = index === segments.length - 1;
    const kind = classifyGhostDirEntrySync(path.join(current, exact.name));
    if (kind !== (isLast ? 'file' : 'directory')) {
      throw new Error(`路径不是${isLast ? '文件' : '目录'}：${relativePath}`);
    }
    current = path.join(current, exact.name);
  }
  return current;
}

export function validateGhostLocaleResourcesInDirectory(
  rootDir: string,
  manifest: GhostManifest,
): GhostLocaleDirectoryValidation {
  if (!manifest.locales) return { ok: true };
  let realRoot: string;
  try {
    realRoot = fs.realpathSync(rootDir);
  } catch (error) {
    return {
      ok: false,
      reason: `locale 根目录不可用:${error instanceof Error ? error.message : String(error)}`,
    };
  }
  for (const [locale, relativePath] of Object.entries(manifest.locales)) {
    try {
      const absolutePath = resolveExactFile(rootDir, relativePath);
      const bytes = readBoundedFileNoFollowSync(absolutePath, GHOST_LOCALE_MAX_BYTES, {
        containWithin: realRoot,
      });
      if (bytes === null) {
        return {
          ok: false,
          reason: `locales.${locale} 不是普通文件或超过 ${GHOST_LOCALE_MAX_BYTES} 字节上限(${relativePath})`,
        };
      }
      const raw = JSON.parse(bytes.toString('utf8')) as unknown;
      const localized = validateGhostManifestLocaleResource(raw, manifest);
      if (!localized.ok) {
        return {
          ok: false,
          reason: `locales.${locale} 不合格(${relativePath}):${localized.reason}`,
        };
      }
    } catch (error) {
      return {
        ok: false,
        reason: `locales.${locale} 不可用(${relativePath}):${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
  return { ok: true };
}
