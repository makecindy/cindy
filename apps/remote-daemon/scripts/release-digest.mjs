import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export function computeDirSha256Sync(dirPath) {
  const absRoot = path.resolve(dirPath);
  const files = [];
  function walk(cur) {
    const dirents = fs.readdirSync(cur, { withFileTypes: true });
    dirents.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    for (const d of dirents) {
      const full = path.join(cur, d.name);
      if (d.isSymbolicLink()) throw new Error(`SYMLINK_IN_RELEASE: ${full}`);
      if (d.isDirectory()) walk(full);
      else if (d.isFile()) files.push(full);
    }
  }
  walk(absRoot);
  const hash = crypto.createHash('sha256');
  for (const file of files) {
    const rel = path.relative(absRoot, file).split(path.sep).join('/');
    hash.update(`F:${rel}\0`);
    const bytes = fs.readFileSync(file);
    hash.update(String(bytes.length));
    hash.update('\0');
    hash.update(bytes);
    hash.update('\n');
  }
  return { sha256: hash.digest('hex'), fileCount: files.length };
}
