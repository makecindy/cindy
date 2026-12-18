import fs from 'node:fs';
import path from 'node:path';
import yaml from 'js-yaml';
import micromatch from 'micromatch';
import type { ConfigFile, DiscoveredModule } from './types.js';

const SOURCE_EXTENSIONS = new Set([
  '.ts',
  '.tsx',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '.go',
  '.rs',
  '.py',
  '.java',
  '.kt',
  '.swift',
  '.cs',
  '.cpp',
  '.cc',
  '.c',
  '.h',
  '.hpp',
  '.rb',
  '.php',
  '.scala',
  '.lua',
  '.sh',
  '.vue',
  '.svelte',
  '.astro',
  '.html',
  '.htm',
  '.css',
  '.scss',
  '.sass',
  '.less',
]);

const SCAN_MAX_DEPTH = 4;
const SCAN_SKIP_DIRS = new Set(['node_modules', 'dist', 'build', 'out', '.git', '.next', '.cache']);

export function discoverModules(repoRoot: string, config: ConfigFile): DiscoveredModule[] {
  const { roots, exclusions = [] } = resolveModuleRoots(repoRoot, config);
  const moduleIgnore = new Set(
    (config.module_ignore ?? []).map((p) => p.replace(/\\/g, '/').replace(/\/+$/, '')),
  );
  const modules: DiscoveredModule[] = [];
  for (const root of roots) {
    for (const dir of expandGlobToDirs(repoRoot, root)) {
      if (moduleIgnore.has(dir) || exclusions.some((pattern) => micromatch.isMatch(dir, pattern))) continue;
      if (!hasSourceFiles(path.join(repoRoot, dir))) continue;
      modules.push({
        id: kebabIdFromPath(dir),
        path: dir,
      });
    }
  }
  const seen = new Set<string>();
  return modules.filter((m) => {
    if (seen.has(m.id)) return false;
    seen.add(m.id);
    return true;
  });
}

function hasSourceFiles(absDir: string, depth = 0): boolean {
  if (depth > SCAN_MAX_DEPTH) return false;
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(absDir, { withFileTypes: true });
  } catch {
    return false;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (SCAN_SKIP_DIRS.has(entry.name)) continue;
      if (entry.name.startsWith('.')) continue;
      if (hasSourceFiles(path.join(absDir, entry.name), depth + 1)) return true;
      continue;
    }
    if (!entry.isFile()) continue;
    const ext = path.extname(entry.name).toLowerCase();
    if (SOURCE_EXTENSIONS.has(ext)) return true;
  }
  return false;
}

function resolveModuleRoots(repoRoot: string, config: ConfigFile): { roots: string[]; exclusions?: string[] } {
  if (config.module_roots && config.module_roots.length > 0) {
    return { roots: config.module_roots };
  }

  const pnpmWorkspacePath = path.join(repoRoot, 'pnpm-workspace.yaml');
  if (fs.existsSync(pnpmWorkspacePath)) {
    const parsed = yaml.load(fs.readFileSync(pnpmWorkspacePath, 'utf8')) as
      | { packages?: string[] }
      | undefined;
    if (parsed?.packages && parsed.packages.length > 0) {
      const roots: string[] = [];
      const exclusions: string[] = [];
      for (const pattern of parsed.packages) {
        if (pattern.startsWith('!')) {
          exclusions.push(pattern.slice(1).replace(/\\/g, '/').replace(/\/+$/, ''));
        } else {
          roots.push(pattern);
        }
      }
      return { roots, exclusions };
    }
  }

  const pkgJsonPath = path.join(repoRoot, 'package.json');
  if (fs.existsSync(pkgJsonPath)) {
    const parsed = JSON.parse(fs.readFileSync(pkgJsonPath, 'utf8')) as {
      workspaces?: string[] | { packages?: string[] };
    };
    const ws = parsed.workspaces;
    if (Array.isArray(ws)) {
      if (ws.length > 0) return { roots: ws };
    } else if (ws && typeof ws === 'object') {
      if (Array.isArray(ws.packages) && ws.packages.length > 0) {
        return { roots: ws.packages };
      }
    }
  }

  const goModPath = path.join(repoRoot, 'go.mod');
  const cargoTomlPath = path.join(repoRoot, 'Cargo.toml');
  if (fs.existsSync(goModPath) || fs.existsSync(cargoTomlPath)) {
    throw new Error(
      'Detected go.mod / Cargo.toml. MVP does not auto-discover non-JS module roots. ' +
        'Please write `module_roots` (glob list) in .cindy/project-knowledge/config.yaml.',
    );
  }

  throw new Error(
    'Could not auto-discover module roots. Please write `module_roots` ' +
      '(e.g. ["packages/*", "apps/*"]) in .cindy/project-knowledge/config.yaml.',
  );
}

function expandGlobToDirs(repoRoot: string, pattern: string): string[] {
  const normalized = pattern.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized.includes('*')) {
    const abs = path.join(repoRoot, normalized);
    return fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? [normalized] : [];
  }

  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(0, slashIdx) : '.';
  const leaf = slashIdx >= 0 ? normalized.slice(slashIdx + 1) : normalized;
  const baseAbs = path.join(repoRoot, base);
  if (!fs.existsSync(baseAbs)) return [];
  const entries = fs.readdirSync(baseAbs, { withFileTypes: true });
  const matches: string[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory()) continue;
    if (!micromatch.isMatch(entry.name, leaf, { dot: false })) continue;
    matches.push(path.posix.join(base, entry.name));
  }
  return matches.sort();
}

export function kebabIdFromPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/\/+$/, '').replace(/\//g, '--');
}

export function defaultCoversForPath(relPath: string): string[] {
  const normalized = relPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return [`${normalized}/**`];
}
