import * as fs from 'node:fs';
import * as path from 'node:path';

export function prunePackagedRuntime(buildPath: string): void {
  const modules = path.join(buildPath, 'node_modules');
  fs.rmSync(path.join(modules, '@mixmark-io', 'domino', 'test'), { recursive: true, force: true });
  const sqlite = path.join(modules, 'better-sqlite3');
  for (const relative of [
    'deps',
    'src',
    path.join('build', 'Release', 'obj'),
    path.join('build', 'Release', 'obj.target'),
    path.join('build', 'Release', 'sqlite3.a'),
  ]) {
    fs.rmSync(path.join(sqlite, relative), { recursive: true, force: true });
  }
  fs.rmSync(path.join(modules, 'exceljs', 'dist'), { recursive: true, force: true });
}

export function prunePackagedMigrationSnapshots(resourcesPath: string): void {
  const meta = path.join(resourcesPath, 'drizzle', 'meta');
  for (const entry of fs.readdirSync(meta, { withFileTypes: true })) {
    if (entry.isFile() && /^\d{4}_snapshot\.json$/.test(entry.name)) {
      fs.unlinkSync(path.join(meta, entry.name));
    }
  }
}
