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

const MAX_NESTED_MATCHES = 4096;

function expandGlobToDirs(repoRoot: string, pattern: string): string[] {
  const normalized = pattern.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!normalized.includes('*')) {
    const abs = path.join(repoRoot, normalized);
    return fs.existsSync(abs) && fs.statSync(abs).isDirectory() ? [normalized] : [];
  }

  const slashIdx = normalized.lastIndexOf('/');
  const base = slashIdx >= 0 ? normalized.slice(0, slashIdx) : '.';
  if (base.includes('*')) return expandNestedGlob(repoRoot, normalized);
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

function expandNestedGlob(repoRoot: string, normalized: string): string[] {
  const parts = normalized.split('/').filter((part) => part && part !== '.');
  if (!normalized || path.isAbsolute(normalized) || parts.includes('..')) return [];
  if (parts.slice(0, -1).includes('**')) return [];
  let remaining = MAX_NESTED_MATCHES;
  let dirs = ['.'];
  for (const part of parts) {
    const next: string[] = [];
    const match = part.includes('*') ? micromatch.matcher(part, { dot: false }) : null;
    for (const dir of dirs) {
      if (!match) {
        if (part.toLowerCase() === 'node_modules') continue;
        const child = path.posix.join(dir, part);
        if (fs.lstatSync(path.join(repoRoot, child), { throwIfNoEntry: false })?.isDirectory()) {
          next.push(child);
        }
        continue;
      }
      for (const entry of fs.readdirSync(path.join(repoRoot, dir), { withFileTypes: true })) {
        if (!entry.isDirectory() || entry.name.toLowerCase() === 'node_modules') continue;
        if (!match(entry.name)) continue;
        if (--remaining < 0) {
          throw new Error(
            'Workspace pattern exceeds ' + MAX_NESTED_MATCHES + ' directory matches: ' + normalized,
          );
        }
        next.push(path.posix.join(dir, entry.name));
      }
    }
    dirs = next;
    if (!dirs.length) break;
  }
  return dirs.sort();
}

export function kebabIdFromPath(relPath: string): string {
  return relPath.replace(/\\/g, '/').replace(/\/+$/, '').replace(/\//g, '--');
}

export function defaultCoversForPath(relPath: string): string[] {
  const normalized = relPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return [`${normalized}/**`];
}
