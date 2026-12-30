import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import micromatch from 'micromatch';
import { SCHEMA_VERSION, type Manifest, type ManifestEntry } from './types.js';
import { readKnowledgeFile, writeFileAtomically } from './knowledge.js';
import { CONCERNS_SUBDIR, MODULES_SUBDIR, type ResolvedPaths } from './config.js';

export function readManifest(manifestPath: string): Manifest {
  if (!fs.existsSync(manifestPath)) {
    return { schema_version: SCHEMA_VERSION, generated_at: new Date().toISOString(), entries: [] };
  }
  const raw = fs.readFileSync(manifestPath, 'utf8');
  const parsed = (yaml.load(raw) ?? {}) as Partial<Manifest>;
  return {
    schema_version: parsed.schema_version ?? SCHEMA_VERSION,
    generated_at: parsed.generated_at ?? new Date().toISOString(),
    entries: parsed.entries ?? [],
  };
}

export function writeManifest(manifestPath: string, entries: ManifestEntry[]): void {
  const sorted = [...entries].sort((a, b) => a.id.localeCompare(b.id));

  let generatedAt = new Date().toISOString();
  let rawOld: string | null = null;
  try {
    rawOld = fs.readFileSync(manifestPath, 'utf8');
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (rawOld !== null) {
    try {
      const parsed = yaml.load(rawOld);
      const old =
        parsed && typeof parsed === 'object' && !Array.isArray(parsed)
          ? (parsed as Partial<Manifest>)
          : null;
      const oldEntries = old?.entries;
      const entriesEqual =
        Array.isArray(oldEntries) &&
        oldEntries.length === sorted.length &&
        oldEntries.every(
          (o, i) =>
            o &&
            typeof o === 'object' &&
            o.id === sorted[i]!.id &&
            o.stale === sorted[i]!.stale &&
            o.last_synced_commit === sorted[i]!.last_synced_commit,
        );
      if (entriesEqual && typeof old?.generated_at === 'string' && old.generated_at) {
        generatedAt = old.generated_at;
      }
    } catch {
      void 0;
    }
  }

  const manifest: Manifest = {
    schema_version: SCHEMA_VERSION,
    generated_at: generatedAt,
    entries: sorted,
  };
  const yamlText = yaml.dump(manifest, { lineWidth: 200, noRefs: true });
  writeFileAtomically(manifestPath, yamlText);
}

export function rebuildManifestFromDisk(paths: ResolvedPaths): ManifestEntry[] {
  const entries: ManifestEntry[] = [];
  for (const [subdir, type] of [
    [paths.modulesDir, 'module'] as const,
    [paths.concernsDir, 'concern'] as const,
  ]) {
    if (!fs.existsSync(subdir)) continue;
    const files = fs.readdirSync(subdir).filter((f) => f.endsWith('.md'));
    for (const file of files) {
      const filePath = path.join(subdir, file);
      const knowledge = readKnowledgeFile(filePath);
      const relPath = path.posix.join(
        type === 'module' ? MODULES_SUBDIR : CONCERNS_SUBDIR,
        file,
      );
      entries.push({
        id: knowledge.frontmatter.id,
        path: relPath,
        type: knowledge.frontmatter.type,
        covers: knowledge.frontmatter.covers,
        stale: knowledge.frontmatter.stale,
        last_synced_commit: knowledge.frontmatter.last_synced_commit,
      });
    }
  }
  return entries;
}

export function findKnowledgeIdsForFile(relFile: string, manifest: Manifest): string[] {
  const normalized = relFile.replace(/\\/g, '/');
  const matched: string[] = [];
  for (const entry of manifest.entries) {
    if (micromatch.isMatch(normalized, entry.covers, { dot: true })) {
      matched.push(entry.id);
    }
  }
  return matched;
}

export function findEntryById(manifest: Manifest, id: string): ManifestEntry | undefined {
  return manifest.entries.find((e) => e.id === id);
}
