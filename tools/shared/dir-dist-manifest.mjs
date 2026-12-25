import fs from 'node:fs';
import path from 'node:path';

import { sha256File } from './verify-sha256.mjs';

export const DIR_DIST_MANIFEST_FILE = '.manifest';
const MARKER_FILES = new Set(['.version', DIR_DIST_MANIFEST_FILE]);

export function missingDirDistFile(destDir, requiredFiles) {
  const root = path.resolve(destDir);
  return requiredFiles.find(file => {
    const fullPath = path.resolve(root, file);
    if (!fullPath.startsWith(`${root}${path.sep}`)) return true;
    try {
      return !fs.statSync(fullPath).isFile();
    } catch {
      return true;
    }
  });
}

export function writeDirDistManifest(destDir) {
  const files = [];
  const walk = (dir) => {
    const entries = fs
      .readdirSync(dir, { withFileTypes: true })
      .sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      const abs = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (!entry.isFile()) continue;
      const rel = path.relative(destDir, abs).split(path.sep).join('/');
      if (MARKER_FILES.has(rel)) continue;
      files.push({ path: rel, size: fs.statSync(abs).size, sha256: sha256File(abs) });
    }
  };
  walk(destDir);
  fs.writeFileSync(
    path.join(destDir, DIR_DIST_MANIFEST_FILE),
    JSON.stringify({ files }, null, 2) + '\n',
  );
  return files.length;
}

export function verifyDirDistManifest(destDir) {
  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(path.join(destDir, DIR_DIST_MANIFEST_FILE), 'utf8'));
  } catch {
    return false;
  }
  const files = Array.isArray(manifest?.files) ? manifest.files : null;
  if (!files || files.length === 0) return false;
  for (const entry of files) {
    if (
      !entry
      || typeof entry.path !== 'string'
      || !Number.isFinite(entry.size)
      || typeof entry.sha256 !== 'string'
      || !/^[0-9a-f]{64}$/.test(entry.sha256)
    ) {
      return false;
    }
    const abs = path.join(destDir, ...entry.path.split('/'));
    let stat;
    try {
      stat = fs.statSync(abs);
    } catch {
      return false;
    }
    if (!stat.isFile() || stat.size !== entry.size) return false;
    let actual;
    try {
      actual = sha256File(abs);
    } catch {
      return false;
    }
    if (actual !== entry.sha256) return false;
  }
  const manifestPaths = new Set(files.map((entry) => entry.path));
  const actualPaths = [];
  let sawUnexpectedEntry = false;
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const abs = path.join(dir, entry.name);
      const rel = path.relative(destDir, abs).split(path.sep).join('/');
      if (entry.isDirectory()) {
        walk(abs);
        continue;
      }
      if (MARKER_FILES.has(rel)) continue;
      if (!entry.isFile()) {
        sawUnexpectedEntry = true;
        continue;
      }
      actualPaths.push(rel);
    }
  };
  try {
    walk(destDir);
  } catch {
    return false;
  }
  if (sawUnexpectedEntry) return false;
  if (actualPaths.length !== manifestPaths.size) return false;
  for (const rel of actualPaths) {
    if (!manifestPaths.has(rel)) return false;
  }
  return true;
}
