import * as fs from 'node:fs';
import * as path from 'node:path';

const SQLITE_RELEASE_PRUNE_EXTENSIONS = new Set<string>([
  '.pdb',
  '.lib',
  '.exp',
  '.iobj',
  '.ipdb',
  '.ilk',
]);

function pruneSqliteReleaseArtifacts(releaseDir: string): void {
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(releaseDir, { withFileTypes: true });
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return;
    throw error;
  }
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    const lower = entry.name.toLowerCase();
    if (
      lower === 'test_extension.node' ||
      SQLITE_RELEASE_PRUNE_EXTENSIONS.has(path.extname(lower))
    ) {
      fs.rmSync(path.join(releaseDir, entry.name), { force: true });
    }
  }
}

export function prunePackagedRuntime(buildPath: string): void {
  const modules = path.join(buildPath, 'node_modules');
  fs.rmSync(path.join(modules, '@mixmark-io', 'domino', 'test'), { recursive: true, force: true });
  const sqlite = path.join(modules, 'better-sqlite3');
  const sqliteRelease = path.join(sqlite, 'build', 'Release');
  for (const relative of [
    'deps',
    'src',
    path.join('build', 'Release', 'obj'),
    path.join('build', 'Release', 'obj.target'),
    path.join('build', 'Release', 'sqlite3.a'),
  ]) {
    fs.rmSync(path.join(sqlite, relative), { recursive: true, force: true });
  }
  pruneSqliteReleaseArtifacts(sqliteRelease);
  fs.rmSync(path.join(modules, 'exceljs', 'dist'), { recursive: true, force: true });
  fs.rmSync(path.join(modules, 'ssh2', 'util', 'pagent.exe'), { force: true });
}

export function prunePackagedMigrationSnapshots(resourcesPath: string): void {
  const meta = path.join(resourcesPath, 'drizzle', 'meta');
  for (const entry of fs.readdirSync(meta, { withFileTypes: true })) {
    if (entry.isFile() && /^\d{4}_snapshot\.json$/.test(entry.name)) {
      fs.unlinkSync(path.join(meta, entry.name));
    }
  }
}
