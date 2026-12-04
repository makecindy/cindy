import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

/** A local build artifact, never a renderer-supplied library or download. */
export function sqliteMemoryArtifact(directory: string, platform = process.platform, arch = process.arch) {
  if (!path.isAbsolute(directory)) throw Error('sqlite-memory-directory-not-absolute');
  const manifestFile = path.join(directory, 'sqlite-memory.json');
  const manifest = JSON.parse(fs.readFileSync(manifestFile, 'utf8')) as Record<string, unknown>;
  if (manifest.schema !== 'cindy-sqlite-memory-extension-v1' || manifest.platform !== platform || manifest.arch !== arch
    || manifest.file !== 'sqlite-memory.dll' || typeof manifest.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sha256))
    throw Error('sqlite-memory-manifest-invalid');
  const file = path.join(directory, 'sqlite-memory.dll');
  const size = fs.statSync(file).size;
  if (size < 4096 || size > 2 * 1024 * 1024 || createHash('sha256').update(fs.readFileSync(file)).digest('hex') !== manifest.sha256)
    throw Error('sqlite-memory-artifact-mismatch');
  return { file, manifestFile, sha256: manifest.sha256 };
}
