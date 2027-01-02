import { createHash, type Hash } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';

import type { DependencyManager } from '../../shared/worktreeDependencies.js';
import { gitExec, GitExecError } from './gitExec.js';

const FINGERPRINT_VERSION = 1;
const MAX_PACKAGES = 5_000;
const MAX_FILE_BYTES = 64 * 1024 * 1024;
const MAX_TOTAL_BYTES = 256 * 1024 * 1024;
const MAX_REFERENCED_FILES = 2_000;
const MAX_LISTED_SCRIPTS = 40;
const MAX_LISTED_SCRIPT_CHARS = 300;

const LOCKFILES: ReadonlyArray<readonly [string, DependencyManager]> = [
  ['pnpm-lock.yaml', 'pnpm'],
  ['package-lock.json', 'npm'],
  ['npm-shrinkwrap.json', 'npm'],
  ['yarn.lock', 'yarn'],
  ['bun.lock', 'bun'],
  ['bun.lockb', 'bun'],
];

const CONFIG_FILES = [
  '.npmrc', '.yarnrc', '.yarnrc.yml', 'bunfig.toml', 'pnpm-workspace.yaml', '.pnpmfile.cjs', '.pnpmfile.mjs', 'pnpmfile.cjs',
];
const INHERITED_CONFIG_FILES = ['.yarnrc', '.yarnrc.yml', 'pnpm-workspace.yaml'];
const CONFIG_DIRECTORIES = ['.yarn/releases', '.yarn/plugins'];
const INSTALL_SCRIPTS = [
  'pnpm:devPreinstall', 'preinstall', 'install', 'postinstall', 'prepublish', 'preprepare', 'prepare', 'postprepare',
  'dependencies',
];
const INSTALL_FIELDS = [
  'packageManager', 'devEngines', 'workspaces', 'pnpm', 'overrides', 'resolutions', 'trustedDependencies',
  'dependenciesMeta', 'allowScripts',
];
const OTHER_PACKAGES_RE = /(?:^|\s)(?:-r|-C|-w|-F|--recursive|--filter|--workspaces?|--prefix|--dir|--cwd|workspaces?|turbo|nx|lerna)(?:[\s=]|$)/;
const EXACT_PACKAGE_MANAGER_RE = /^(pnpm|npm|yarn|bun)@\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?$/;

export interface DependencyPlan {
  manager: DependencyManager;
  args: readonly string[];
  command: string;
  lockfile: string;
  fingerprint: string;
  scripts: string[];
  scriptCount: number;
}

interface PackageManifest {
  file: string;
  directory: string;
  scripts: Record<string, string>;
  bins: Record<string, string>;
  fields: Record<string, unknown>;
}

class UnverifiablePlanError extends Error {}

function errorCode(error: unknown): string | undefined {
  return (error as NodeJS.ErrnoException | null)?.code;
}

async function isRegularFile(file: string): Promise<boolean> {
  try {
    return (await fs.lstat(file)).isFile();
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false;
    throw error;
  }
}

async function exists(file: string): Promise<boolean> {
  try {
    await fs.lstat(file);
    return true;
  } catch (error) {
    if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return false;
    throw error;
  }
}

export async function hasInstalledDependencies(root: string): Promise<boolean> {
  return await exists(path.join(root, 'node_modules')) || await exists(path.join(root, '.pnp.cjs'));
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function stringRecord(value: unknown): Record<string, string> {
  if (!isObject(value)) return {};
  return Object.fromEntries(Object.entries(value).filter((entry): entry is [string, string] => typeof entry[1] === 'string'));
}

function canonical(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonical);
  if (!isObject(value)) return value;
  return Object.fromEntries(Object.keys(value).sort().map((key) => [key, canonical(value[key])]));
}

async function readManifest(root: string, file: string): Promise<PackageManifest | null> {
  let text: string;
  try {
    const absolute = path.join(root, file);
    if ((await fs.stat(absolute)).size > MAX_FILE_BYTES) throw new UnverifiablePlanError('oversized manifest');
    text = await fs.readFile(absolute, 'utf8');
  } catch (error) {
    if (errorCode(error) === 'ENOENT') return null;
    throw error;
  }
  let value: unknown;
  try {
    value = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    if (file === 'package.json') throw new UnverifiablePlanError('unreadable root manifest');
    return { file, directory: path.posix.dirname(file), scripts: {}, bins: {}, fields: { unreadable: text } };
  }
  if (!isObject(value)) return null;
  const name = typeof value.name === 'string' ? value.name.split('/').at(-1) : undefined;
  const bins = typeof value.bin === 'string' ? (name ? { [name]: value.bin } : {}) : stringRecord(value.bin);
  const manifest = value;
  return {
    file,
    directory: path.posix.dirname(file),
    scripts: stringRecord(value.scripts),
    bins,
    fields: Object.fromEntries(INSTALL_FIELDS.filter((field) => Object.hasOwn(manifest, field))
      .map((field) => [field, manifest[field]])),
  };
}

async function detectLockfile(root: string, manifest: PackageManifest): Promise<{ manager: DependencyManager; lockfile: string } | null> {
  const declared = manifest.fields.packageManager;
  let declaredManager: DependencyManager | undefined;
  if (declared !== undefined) {
    const match = typeof declared === 'string' ? EXACT_PACKAGE_MANAGER_RE.exec(declared) : null;
    if (!match) return null;
    declaredManager = match[1] as DependencyManager;
  }
  const found: Array<{ manager: DependencyManager; lockfile: string }> = [];
  for (const [lockfile, manager] of LOCKFILES) {
    if (await isRegularFile(path.join(root, lockfile))) found.push({ manager, lockfile });
  }
  if (declaredManager) return found.find(({ manager }) => manager === declaredManager) ?? null;
  return new Set(found.map(({ manager }) => manager)).size === 1 ? found[0]! : null;
}

async function installArguments(root: string, manager: DependencyManager, lockfile: string): Promise<string[]> {
  if (manager === 'npm') return ['ci'];
  if (manager === 'pnpm') {
    return await isRegularFile(path.join(root, 'pnpm-workspace.yaml'))
      ? ['install', '--frozen-lockfile']
      : ['install', '--frozen-lockfile', '--ignore-workspace'];
  }
  if (manager === 'yarn') {
    const modern = /^__metadata:/m.test(await fs.readFile(path.join(root, lockfile), 'utf8'));
    return ['install', modern ? '--immutable' : '--frozen-lockfile'];
  }
  return ['install', '--frozen-lockfile'];
}

async function isIgnored(root: string, relative: string): Promise<boolean> {
  try {
    await gitExec(['check-ignore', '--quiet', '--no-index', '--', relative], root, { disableFsMonitor: true });
    return true;
  } catch (error) {
    if (error instanceof GitExecError && error.exitCode === 1) return false;
    throw error;
  }
}

class PlanDigest {
  private readonly hash: Hash = createHash('sha256');
  private readonly files = new Set<string>();
  private totalBytes = 0;

  constructor(private readonly root: string) {}

  add(label: string, value: string | Buffer): void {
    const bytes = typeof value === 'string' ? Buffer.from(value) : value;
    this.hash.update(`${JSON.stringify(label)}:${bytes.byteLength}:`);
    this.hash.update(bytes);
  }

  async file(absolute: string): Promise<boolean> {
    let size: number;
    try {
      const stat = await fs.stat(absolute);
      if (!stat.isFile()) return false;
      size = stat.size;
    } catch (error) {
      if (['ENOENT', 'ENOTDIR', 'ENAMETOOLONG', 'EINVAL', 'ELOOP'].includes(errorCode(error) ?? '')) return false;
      throw error;
    }
    const relative = path.relative(this.root, absolute).split(path.sep).join('/');
    if (this.files.has(relative)) return true;
    this.totalBytes += size;
    if (size > MAX_FILE_BYTES || this.totalBytes > MAX_TOTAL_BYTES || this.files.size >= MAX_REFERENCED_FILES) {
      throw new UnverifiablePlanError('too much install input');
    }
    this.files.add(relative);
    this.add(`file:${relative}`, await fs.readFile(absolute));
    return true;
  }

  async directory(absolute: string): Promise<void> {
    let entries;
    try {
      entries = await fs.readdir(absolute, { withFileTypes: true });
    } catch (error) {
      if (errorCode(error) === 'ENOENT' || errorCode(error) === 'ENOTDIR') return;
      throw error;
    }
    for (const entry of entries.sort((left, right) => (left.name < right.name ? -1 : 1))) {
      const child = path.join(absolute, entry.name);
      if (entry.isDirectory()) await this.directory(child);
      else await this.file(child);
    }
  }

  finish(): string {
    return this.hash.digest('hex');
  }
}

function tokens(text: string): string[] {
  return [...new Set(text.split(/[\s'"`;&|()<>=,[\]{}]+/).filter((token) => token && !token.startsWith('-')))];
}

async function addReferencedFiles(digest: PlanDigest, text: string, bases: readonly string[]): Promise<void> {
  const candidates = tokens(text).filter((token) => !path.isAbsolute(token) && !token.includes('\0') && !/^[a-z]+:\/\//i.test(token));
  const directories = [...bases];
  for (const token of candidates) {
    for (const base of bases) {
      const absolute = path.resolve(base, token);
      if (directories.includes(absolute)) continue;
      try {
        if ((await fs.stat(absolute)).isDirectory()) directories.push(absolute);
      } catch {
        continue;
      }
    }
  }
  for (const token of candidates) {
    for (const base of directories) {
      const absolute = path.resolve(base, token);
      if (await digest.file(absolute)) continue;
      for (const suffix of ['.js', '.cjs', '.mjs', '.ts', '.json', '/index.js', '/index.cjs', '/index.mjs']) {
        if (await digest.file(absolute + suffix)) break;
      }
    }
  }
}

function collectInstallScripts(manifests: readonly PackageManifest[]) {
  const selected = new Map<string, { manifest: PackageManifest; name: string; body: string }>();
  const binaries = new Set<string>();
  const pending: Array<{ manifest: PackageManifest; name: string }> = [];
  const enqueue = (manifest: PackageManifest, name: string) => {
    if (!Object.hasOwn(manifest.scripts, name) || selected.has(`${manifest.file}\0${name}`)) return;
    selected.set(`${manifest.file}\0${name}`, { manifest, name, body: manifest.scripts[name]! });
    pending.push({ manifest, name });
  };
  for (const manifest of manifests) for (const name of INSTALL_SCRIPTS) enqueue(manifest, name);
  const automatic = selected.size;
  for (let next = pending.pop(); next; next = pending.pop()) {
    const body = next.manifest.scripts[next.name]!;
    const scopes = OTHER_PACKAGES_RE.test(body) ? manifests : [next.manifest];
    for (const token of tokens(body)) {
      for (const manifest of scopes) for (const name of [`pre${token}`, token, `post${token}`]) enqueue(manifest, name);
      for (const manifest of manifests) {
        if (Object.hasOwn(manifest.bins, token)) binaries.add(path.posix.join(manifest.directory, manifest.bins[token]!));
      }
    }
  }
  return { scripts: [...selected.values()], automatic, binaries: [...binaries].sort() };
}

async function addConfiguration(digest: PlanDigest, root: string): Promise<void> {
  for (const name of CONFIG_FILES) {
    const file = path.join(root, name);
    if (await digest.file(file)) await addReferencedFiles(digest, await fs.readFile(file, 'utf8').then(stripKeys), [root]);
  }
  for (const directory of CONFIG_DIRECTORIES) await digest.directory(path.join(root, directory));
  for (let current = path.dirname(root); ; current = path.dirname(current)) {
    for (const name of INHERITED_CONFIG_FILES) {
      const file = path.join(current, name);
      if (await digest.file(file)) await addReferencedFiles(digest, await fs.readFile(file, 'utf8').then(stripKeys), [current]);
    }
    if (path.dirname(current) === current) return;
  }
}

function stripKeys(text: string): string {
  return text.replace(/^(\s*(?:- )?[\w.-]+):(?=\s|$)/gm, '$1 ');
}

async function listManifests(root: string): Promise<PackageManifest[]> {
  const { stdout } = await gitExec(
    ['ls-files', '--cached', '--others', '--exclude-standard', '--deduplicate', '-z', '--', ':(glob)**/package.json'],
    root,
    { disableFsMonitor: true, maxBuffer: 16 * 1024 * 1024 },
  );
  const files = [...new Set(['package.json', ...stdout.split('\0').filter(Boolean)])].sort();
  if (files.length > MAX_PACKAGES) throw new UnverifiablePlanError('too many packages');
  const manifests: PackageManifest[] = [];
  for (let index = 0; index < files.length; index += 32) {
    const batch = await Promise.all(files.slice(index, index + 32).map((file) => readManifest(root, file)));
    manifests.push(...batch.filter((manifest) => manifest !== null));
  }
  return manifests;
}

export async function readDependencyPlan(root: string): Promise<DependencyPlan | null> {
  try {
    if (!await isRegularFile(path.join(root, 'package.json'))) return null;
    const rootManifest = await readManifest(root, 'package.json');
    if (!rootManifest) return null;
    const detected = await detectLockfile(root, rootManifest);
    if (!detected) return null;
    const { manager, lockfile } = detected;
    if (!await isIgnored(root, 'node_modules/package')) return null;
    const args = await installArguments(root, manager, lockfile);
    const command = [manager, ...args].join(' ');
    const manifests = await listManifests(root);
    const { scripts, automatic, binaries } = collectInstallScripts(manifests);

    const digest = new PlanDigest(root);
    digest.add('version', String(FINGERPRINT_VERSION));
    digest.add('command', JSON.stringify([manager, ...args]));
    if (!await digest.file(path.join(root, lockfile))) return null;
    await addConfiguration(digest, root);
    for (const manifest of manifests) {
      if (Object.keys(manifest.fields).length > 0) digest.add(`fields:${manifest.file}`, JSON.stringify(canonical(manifest.fields)));
      await digest.file(path.join(root, manifest.directory, 'binding.gyp'));
    }
    const ordered = [...scripts].sort((left, right) => {
      const a = `${left.manifest.file}\0${left.name}`;
      const b = `${right.manifest.file}\0${right.name}`;
      return a < b ? -1 : a > b ? 1 : 0;
    });
    for (const { manifest, name, body } of ordered) {
      digest.add(`script:${manifest.file}:${name}`, body);
      const directory = path.join(root, manifest.directory);
      await addReferencedFiles(digest, body, directory === root ? [root] : [directory, root]);
    }
    for (const binary of binaries) await digest.file(path.join(root, binary));

    return {
      manager,
      args,
      command,
      lockfile,
      fingerprint: digest.finish(),
      scripts: scripts.slice(0, Math.min(automatic, MAX_LISTED_SCRIPTS)).map(({ manifest, name, body }) => {
        const line = `${manifest.file} · ${name}: ${body.replace(/\s+/g, ' ')}`;
        return line.length > MAX_LISTED_SCRIPT_CHARS ? `${line.slice(0, MAX_LISTED_SCRIPT_CHARS)}…` : line;
      }),
      scriptCount: automatic,
    };
  } catch (error) {
    if (error instanceof UnverifiablePlanError) return null;
    throw error;
  }
}
