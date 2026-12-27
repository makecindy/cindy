import { lstat, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import yaml from 'js-yaml';
import { list as tarList, type ReadEntry } from 'tar';

const MAX_SCANNED_ENTRIES = 200_000;
const MAX_CONFIG_BYTES = 8 * 1024 * 1024;
const MAX_DEPTH = 128;
const MAX_ARCHIVES = 512;
const MAX_ARCHIVE_ENTRIES = 2048;

function refuse(message: string): Error {
  return Object.assign(new Error(message), { code: 'gitFailed' });
}

const REFUSED_SETTINGS = new Set([
  'usenodeversion',
  'managepackagemanagerversions',
  'packagemanagerstrict',
  'userconfig',
  'globalconfig',
  'prefix',
  'globalprefix',
  'tmp',
  'temp',
]);

function refusedSetting(key: string): boolean {
  const name = key.trim();
  if (!name) return false;
  const normalized = name.toLowerCase().replace(/[^a-z0-9]/g, '');
  if (REFUSED_SETTINGS.has(normalized)) return true;
  if (normalized.startsWith('configdependencies')) return true;
  return (
    /(?:^|[-_])(?:dir|path|home|file|config)$/i.test(name) ||
    /[a-z](?:Dir|Path|Home|File|Config)$/.test(name)
  );
}

function refusedPathLikeName(name: string): boolean {
  return (
    !name ||
    name.includes('\0') ||
    name.includes('\\') ||
    name.startsWith('~') ||
    path.isAbsolute(name) ||
    /^[a-zA-Z]:/.test(name) ||
    /(^|\/)\.\.(\/|$)/.test(name)
  );
}

function refusedDependencyName(name: string): boolean {
  return (
    refusedPathLikeName(name) ||
    !/^(?:@[a-zA-Z0-9~][a-zA-Z0-9\-._~]*\/)?[a-zA-Z0-9_\-][a-zA-Z0-9\-._~]*$/.test(name)
  );
}

function refusedWorkspacePattern(value: unknown): boolean {
  return (
    typeof value !== 'string' ||
    !value ||
    path.isAbsolute(value) ||
    /^[a-zA-Z]:/.test(value) ||
    value.includes('\\') ||
    value.startsWith('~') ||
    /(^|\/)\.\.($|\/)/.test(value)
  );
}

async function readConfig(file: string): Promise<string> {
  const text = await readFile(file, 'utf8');
  if (text.length > MAX_CONFIG_BYTES) throw refuse(`pnpm config too large: ${path.basename(file)}`);
  return text;
}

function isPnpmConfigName(name: string): boolean {
  return (
    name === '.npmrc' ||
    name === 'pnpm-workspace.yaml' ||
    name === 'pnpm-workspace.yml' ||
    name === 'pnpm-lock.yaml' ||
    name === 'pnpm-lock.yml' ||
    name === 'package.json' ||
    /pnpmfile\.(?:c|m)?js$/i.test(name)
  );
}

export async function assertPnpmConfigContained(root: string): Promise<void> {
  for (const name of [
    '.npmrc',
    'pnpm-workspace.yaml',
    'pnpm-workspace.yml',
    'package.json',
    'pnpm-lock.yaml',
    'pnpm-lock.yml',
  ]) {
    const full = path.join(root, name);
    let entry;
    try {
      entry = await lstat(full);
    } catch {
      continue;
    }
    if (entry.isSymbolicLink()) throw refuse(`pnpm config is a symlink: ${name}`);
    if (!entry.isFile()) continue;
    if (name === '.npmrc') checkIni(full, await readConfig(full));
    else if (name === 'package.json') checkPackageJson(full, root, await readConfig(full));
    else if (name === 'pnpm-lock.yaml' || name === 'pnpm-lock.yml')
      checkLockfile(full, root, await readConfig(full), new Set());
    else checkWorkspaceYaml(full, root, await readConfig(full));
  }
}

function checkIni(file: string, text: string): void {
  for (const raw of text.split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith(';') || line.startsWith('#') || line.startsWith('[')) continue;
    const separator = line.indexOf('=');
    const key = (separator >= 0 ? line.slice(0, separator) : line).trim();
    if (refusedSetting(key)) throw refuse(`pnpm config redirects writes: ${key}`);
  }
}

function checkSettings(
  where: string,
  settings: Record<string, unknown>,
  file: string,
  base: string,
  opts: SpecOptions = {},
): void {
  for (const [key, value] of Object.entries(settings)) {
    if (refusedSetting(key)) throw refuse(`pnpm config redirects writes: ${key} in ${where}`);
    if (key === 'packages' || key === 'workspaces') {
      const patterns = Array.isArray(value) ? value : [value];
      for (const pattern of patterns)
        if (refusedWorkspacePattern(pattern))
          throw refuse(`pnpm workspace leaves the worktree: ${String(pattern)}`);
    }
    if (key === 'overrides' || key === 'resolutions' || key === 'patchedDependencies')
      checkSpecMap(file, base, `${where}#${key}`, value, 'pattern', 0, opts);
    else if (key === 'catalog' || key === 'catalogs' || key === 'packageExtensions')
      checkSpecMap(file, base, `${where}#${key}`, value, 'name', 0, opts);
  }
}

const LOCKFILE_DEPENDENCY_FIELDS = new Map<string, 'name' | 'pattern'>([
  ['dependencies', 'name'],
  ['devDependencies', 'name'],
  ['optionalDependencies', 'name'],
  ['peerDependencies', 'name'],
  ['specifiers', 'name'],
  ['overrides', 'pattern'],
  ['resolutions', 'pattern'],
  ['patchedDependencies', 'pattern'],
  ['catalog', 'name'],
  ['catalogs', 'name'],
  ['packageExtensions', 'name'],
]);

const LOCKFILE_ID_SECTIONS = new Set(['packages', 'snapshots']);

function refusedLockfileId(id: string): boolean {
  if (!id || id.includes('\0')) return true;
  return !id.startsWith('link+') && /(^|[\\/:])\.\.([\\/:]|$)/.test(id);
}

function checkLockfile(file: string, base: string, text: string, archives: Set<string>): void {
  let lockfile: unknown;
  try {
    lockfile = yaml.load(text);
  } catch {
    throw refuse(`unparseable ${path.basename(file)}`);
  }
  if (lockfile === null || lockfile === undefined) return;
  if (typeof lockfile !== 'object' || Array.isArray(lockfile))
    throw refuse(`unrecognized ${path.basename(file)}`);
  const root = path.dirname(file);
  const { importers, ...graph } = lockfile as Record<string, unknown>;
  checkLockfileNode(file, base, root, path.basename(file), graph, 0, archives, graph);
  if (importers !== undefined) {
    if (typeof importers !== 'object' || importers === null || Array.isArray(importers))
      throw refuse(`unrecognized ${path.basename(file)} importers`);
    for (const [name, importer] of Object.entries(importers)) {
      if (refusedWorkspacePattern(name))
        throw refuse(`pnpm lockfile importer leaves the worktree: ${name}`);
      checkLockfileNode(
        file,
        base,
        path.resolve(root, name),
        `${path.basename(file)}#importers#${name}`,
        importer,
        0,
        archives,
        graph,
      );
    }
  }
}

function lockfileEntry(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object' || Array.isArray(node) || !Object.hasOwn(node, key))
    return undefined;
  return (node as Record<string, unknown>)[key];
}

function matchesLocalSnapshot(
  graph: Record<string, unknown>,
  name: string,
  version: string,
  ref: string,
  local: string,
): boolean {
  const id = `${name}@${version}`;
  const snapshot = lockfileEntry(graph.snapshots, id);
  if (!snapshot || typeof snapshot !== 'object' || Array.isArray(snapshot)) return false;
  if (lockfileEntry(graph.packages, id) !== undefined) return false;
  const pkg = lockfileEntry(graph.packages, `${name}@${ref}`);
  const resolution = lockfileEntry(pkg, 'resolution');
  const tarball = lockfileEntry(resolution, 'tarball');
  return (
    (lockfileEntry(resolution, 'type') === 'directory'
      && lockfileEntry(resolution, 'directory') === local)
    || (typeof tarball === 'string' && tarball.replace(/\/$/, '') === `file:${local}`)
  );
}

function isLocalSnapshotRef(
  graph: Record<string, unknown>,
  name: string,
  ref: unknown,
): boolean {
  if (typeof ref !== 'string' || !ref.startsWith('file:') || !ref.endsWith(')')) return false;
  for (let index = ref.indexOf('('); index >= 0; index = ref.indexOf('(', index + 1)) {
    const base = ref.slice(5, index);
    const local = base.endsWith('/') ? base.slice(0, -1) : base;
    if (!local || local.endsWith('/')) continue;
    if (matchesLocalSnapshot(graph, name, ref, `file:${base}`, local)) return true;
  }
  return false;
}

function isLocalSnapshot(
  graph: Record<string, unknown>,
  file: string,
  directory: string,
  name: string,
  specifier: unknown,
  version: unknown,
): boolean {
  if (typeof version !== 'string' || !version.startsWith('file:') || !version.endsWith(')'))
    return false;
  if (typeof specifier !== 'string' || !specifier.startsWith('file:'))
    return isLocalSnapshotRef(graph, name, version);
  const target = path.resolve(directory, specifier.slice(5));
  const local = path.relative(path.dirname(file), target).split(path.sep).join('/');
  if (!local) return false;
  const refs = local.endsWith(')') ? [`file:${local}`, `file:${local}/`] : [`file:${local}`];
  return refs.some(
    (ref) => version.startsWith(`${ref}(`) && matchesLocalSnapshot(graph, name, version, ref, local),
  );
}

function checkLockfileNode(
  file: string,
  base: string,
  directory: string,
  where: string,
  node: unknown,
  depth: number,
  archives: Set<string>,
  graph: Record<string, unknown>,
): void {
  if (depth > 16) throw refuse(`pnpm lockfile nests too deeply: ${where}`);
  if (Array.isArray(node)) {
    for (const nested of node)
      checkLockfileNode(file, base, directory, where, nested, depth + 1, archives, graph);
    return;
  }
  if (typeof node !== 'object' || node === null) return;
  for (const [key, nested] of Object.entries(node as Record<string, unknown>)) {
    const fields = LOCKFILE_DEPENDENCY_FIELDS.get(key);
    if (fields) {
      if (typeof nested !== 'object' || nested === null || Array.isArray(nested)) continue;
      for (const [name, spec] of Object.entries(nested as Record<string, unknown>)) {
        if (fields === 'name' ? refusedDependencyName(name) : refusedPathLikeName(name))
          throw refuse(`pnpm dependency name leaves the worktree: ${name} in ${where}`);
        const specWhere = `${where}#${key}#${name}`;
        const resolvedDirectory = (value: unknown) =>
          typeof value === 'string' && /^file:/i.test(value.trim())
            ? path.dirname(file)
            : directory;
        if (typeof spec === 'object' && spec !== null && !Array.isArray(spec)) {
          const { version, ...metadata } = spec as Record<string, unknown>;
          checkSpecMap(file, base, specWhere, metadata, fields, depth + 2, { archives, directory });
          const snapshot = (key === 'dependencies' || key === 'devDependencies' || key === 'optionalDependencies')
            && isLocalSnapshot(graph, file, directory, name, metadata.specifier, version);
          checkSpecMap(file, base, `${specWhere}#version`, version, fields, depth + 2, {
            archives: snapshot ? undefined : archives,
            directory: resolvedDirectory(version),
          });
          continue;
        }
        const snapshot = typeof spec === 'string'
          && (key === 'dependencies' || key === 'devDependencies' || key === 'optionalDependencies')
          && isLocalSnapshotRef(graph, name, spec);
        checkSpecMap(file, base, specWhere, spec, fields, depth + 2, {
          archives: snapshot ? undefined : archives,
          directory: key === 'specifiers' ? directory : resolvedDirectory(spec),
        });
      }
      continue;
    }
    if (LOCKFILE_ID_SECTIONS.has(key) && typeof nested === 'object' && nested !== null) {
      if (Array.isArray(nested)) throw refuse(`unrecognized ${where}`);
      for (const id of Object.keys(nested as Record<string, unknown>))
        if (refusedLockfileId(id))
          throw refuse(`pnpm package identifier leaves the worktree: ${id}`);
    }
    if (key === 'resolution' && typeof nested === 'object' && nested !== null) {
      const resolution = nested as Record<string, unknown>;
      for (const field of ['directory', 'tarball', 'repo']) {
        const value = resolution[field];
        if (typeof value === 'string') {
          const spec = field === 'repo' && /^file:/i.test(value.trim())
            ? `git+${value.trim()}`
            : value;
          checkDependencySpec(file, base, `${where}#resolution#${field}`, spec, {
            archives,
            directory: path.dirname(file),
          });
        }
      }
    }
    checkLockfileNode(file, base, directory, `${where}#${key}`, nested, depth + 1, archives, graph);
  }
}

function checkSpecMap(
  file: string,
  base: string,
  where: string,
  value: unknown,
  keys: 'name' | 'pattern',
  depth = 0,
  opts: SpecOptions = {},
): void {
  if (depth > 16) throw refuse(`pnpm dependency config nests too deeply: ${where}`);
  if (typeof value === 'string') return checkDependencySpec(file, base, where, value, opts);
  if (Array.isArray(value)) {
    for (const nested of value) checkSpecMap(file, base, where, nested, keys, depth + 1, opts);
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, nested] of Object.entries(value as Record<string, unknown>)) {
    if (keys === 'name' ? refusedDependencyName(key) : refusedPathLikeName(key))
      throw refuse(`pnpm dependency name leaves the worktree: ${key} in ${where}`);
    checkSpecMap(file, base, `${where}#${key}`, nested, keys, depth + 1, opts);
  }
}

function specPathTarget(spec: string): string | undefined {
  const value = spec.trim();
  if (/^git\+file:/i.test(value)) {
    try {
      return fileURLToPath(new URL(value.slice('git+'.length)));
    } catch {
      throw refuse('pnpm dependency has an invalid local Git URL');
    }
  }
  const linked = /^(?:link|file):/i.exec(value);
  const target = linked ? value.slice(linked[0].length) : value;
  const namedPath =
    !!linked ||
    target.startsWith('./') ||
    target.startsWith('../') ||
    path.isAbsolute(target) ||
    /^[a-zA-Z]:/.test(target) ||
    target.startsWith('~') ||
    target.includes('\\') ||
    /(^|\/)\.\.(\/|$)/.test(target);
  return namedPath ? target : undefined;
}

interface SpecOptions {
  archives?: Set<string>;
  directory?: string;
}

function checkDependencySpec(
  file: string,
  base: string,
  name: string,
  spec: string,
  opts: SpecOptions = {},
): void {
  const target = specPathTarget(spec);
  if (target === undefined) return;
  const resolved = path.resolve(opts.directory ?? path.dirname(file), target);
  const relative = path.relative(base, resolved);
  if (relative.startsWith('..') || path.isAbsolute(relative))
    throw refuse(`pnpm dependency leaves the worktree: ${name}`);
  if (opts.archives && /^file:/i.test(spec.trim())) opts.archives.add(resolved);
}

function checkDependencySpecs(
  file: string,
  base: string,
  manifest: Record<string, unknown>,
  opts: SpecOptions = {},
): void {
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
    const specs = manifest[field];
    if (typeof specs !== 'object' || specs === null || Array.isArray(specs)) continue;
    for (const [name, spec] of Object.entries(specs as Record<string, unknown>)) {
      if (refusedDependencyName(name))
        throw refuse(`pnpm dependency name leaves the worktree: ${name}`);
      if (typeof spec === 'string') checkDependencySpec(file, base, name, spec, opts);
    }
  }
}

function checkArchiveManifest(where: string, text: string): void {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    throw refuse(`unparseable ${where}`);
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest))
    throw refuse(`unrecognized ${where}`);
  const record = manifest as Record<string, unknown>;
  const checkMap = (specs: unknown, keys: 'name' | 'pattern', depth = 0): void => {
    if (depth > 16) throw refuse(`archive manifest nests too deeply: ${where}`);
    if (Array.isArray(specs)) {
      for (const nested of specs) checkMap(nested, keys, depth + 1);
      return;
    }
    if (typeof specs !== 'object' || specs === null) return;
    for (const [name, spec] of Object.entries(specs as Record<string, unknown>)) {
      if (keys === 'name' ? refusedDependencyName(name) : refusedPathLikeName(name))
        throw refuse(`pnpm dependency name leaves the worktree: ${name} in ${where}`);
      if (typeof spec === 'string') {
        if (specPathTarget(spec) !== undefined)
          throw refuse(`pnpm dependency leaves the worktree: ${name} in ${where}`);
      } else checkMap(spec, keys, depth + 1);
    }
  };
  for (const field of ['dependencies', 'devDependencies', 'optionalDependencies'])
    checkMap(record[field], 'name');
  for (const key of ['overrides', 'resolutions'])
    if (key in record) checkMap(record[key], 'pattern');
  const pnpm = record.pnpm;
  if (typeof pnpm === 'object' && pnpm !== null && !Array.isArray(pnpm)) {
    for (const [key, value] of Object.entries(pnpm as Record<string, unknown>)) {
      if (key === 'overrides' || key === 'resolutions' || key === 'patchedDependencies')
        checkMap(value, 'pattern');
      else if (key === 'catalog' || key === 'catalogs' || key === 'packageExtensions')
        checkMap(value, 'name');
    }
  }
}

async function readArchiveManifest(file: string): Promise<string | undefined> {
  let manifest: string | undefined;
  let manifestCount = 0;
  let entries = 0;
  let overflow = false;
  let failure: Error | undefined;
  await tarList({
    file,
    filter: (entryPath: string, entry?: { size?: number }) => {
      if (++entries > MAX_ARCHIVE_ENTRIES) {
        failure ??= refuse('archive holds too many entries');
        return false;
      }
      const archivePath = entryPath.replace(/\\/g, '/');
      if (path.posix.isAbsolute(archivePath) || /^[a-zA-Z]:/.test(archivePath)) {
        failure ??= refuse('archive has an absolute entry');
        return false;
      }
      const normalized = path.posix.normalize(archivePath);
      const extracted = normalized.split('/').slice(1).join('/');
      const canonical =
        process.platform === 'win32'
          ? extracted.split('/').map((part) => part.replace(/[ .]+$/, '').toLowerCase()).join('/')
          : extracted;
      if (canonical !== 'package.json') return false;
      if (++manifestCount > 1) {
        failure ??= refuse('archive has duplicate manifests');
        return false;
      }
      if ((entry?.size ?? 0) > MAX_CONFIG_BYTES) {
        failure ??= refuse('archive manifest too large');
        return false;
      }
      return true;
    },
    onentry: (entry: ReadEntry) => {
      const chunks: Buffer[] = [];
      let size = 0;
      entry.on('data', (chunk: Buffer | string) => {
        const buffer = typeof chunk === 'string' ? Buffer.from(chunk) : chunk;
        size += buffer.length;
        if (size > MAX_CONFIG_BYTES) overflow = true;
        else chunks.push(buffer);
      });
      entry.on('end', () => {
        if (manifest === undefined && !overflow) manifest = Buffer.concat(chunks).toString('utf8');
      });
    },
  });
  if (failure) throw failure;
  if (overflow) throw refuse('archive manifest too large');
  return manifest;
}

function checkWorkspaceYaml(
  file: string,
  base: string,
  text: string,
  opts: SpecOptions = {},
): void {
  let settings: unknown;
  try {
    settings = yaml.load(text);
  } catch {
    throw refuse(`unparseable ${path.basename(file)}`);
  }
  if (settings === null || settings === undefined) return;
  if (typeof settings !== 'object' || Array.isArray(settings))
    throw refuse(`unrecognized ${path.basename(file)}`);
  checkSettings(path.basename(file), settings as Record<string, unknown>, file, base, opts);
}

function checkPackageJson(file: string, base: string, text: string, opts: SpecOptions = {}): void {
  let manifest: unknown;
  try {
    manifest = JSON.parse(text.replace(/^\uFEFF/, ''));
  } catch {
    return;
  }
  if (typeof manifest !== 'object' || manifest === null || Array.isArray(manifest)) return;
  const record = manifest as Record<string, unknown>;
  const pnpm = record.pnpm;
  if (typeof pnpm === 'object' && pnpm !== null && !Array.isArray(pnpm))
    checkSettings(`${path.basename(file)}#pnpm`, pnpm as Record<string, unknown>, file, base, opts);
  checkDependencySpecs(file, base, record, opts);
  for (const key of ['overrides', 'resolutions'])
    if (key in record)
      checkSpecMap(file, base, `${path.basename(file)}#${key}`, record[key], 'pattern', 0, opts);
  if ('workspaces' in record) {
    const value = record.workspaces;
    const patterns =
      typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as { packages?: unknown }).packages ?? []
        : value;
    for (const pattern of Array.isArray(patterns) ? patterns : [patterns])
      if (refusedWorkspacePattern(pattern))
        throw refuse(`npm workspace leaves the worktree: ${String(pattern)}`);
  }
}

async function contained(link: string, resolved: string, root: string, rootReal: string): Promise<void> {
  const within = (target: string, base: string) => {
    const relative = path.relative(base, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const canonical = (value: string) =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  if (!within(canonical(resolved), canonical(root)))
    throw refuse(`symlink leaves the worktree: ${path.relative(root, link)}`);
  try {
    const chain = await realpath(link);
    if (!within(canonical(chain), canonical(rootReal)))
      throw refuse(`symlink chain leaves the worktree: ${path.relative(root, link)}`);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function assertWriteRootDescends(root: string, rootReal: string, directory: string): Promise<void> {
  const within = (target: string, base: string) => {
    const relative = path.relative(base, target);
    return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
  };
  const canonical = (value: string) =>
    process.platform === 'win32' ? value.toLowerCase() : value;
  for (const name of [
    'node_modules',
    path.join('node_modules', '.pnpm'),
    path.join('node_modules', '.cindy-make-store'),
  ]) {
    const target = path.resolve(directory, name);
    if (!within(canonical(target), canonical(root))) throw refuse('write root outside the worktree');
    for (let probe = target; ; ) {
      try {
        const resolved = await realpath(probe);
        if (!within(canonical(resolved), canonical(rootReal)))
          throw refuse(`write root leaves the worktree: ${path.relative(root, target)}`);
        break;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          if ((error as { code?: string }).code === 'gitFailed') throw error;
          throw refuse('unreadable write root');
        }
        const parent = path.dirname(probe);
        if (parent === probe) break;
        probe = parent;
      }
    }
  }
}

export async function assertPnpmInstallContained(root: string): Promise<void> {
  const base = path.resolve(root);
  let rootReal = base;
  try {
    rootReal = await realpath(base);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
    throw refuse('unreadable worktree');
  }
  const packageDirectories: string[] = [base];
  const archives = new Set<string>();
  let scanned = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw refuse('worktree nests too deeply');
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw refuse('unreadable worktree');
    }
    for (const entry of entries) {
      if (++scanned > MAX_SCANNED_ENTRIES) throw refuse('worktree holds too many entries');
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (isPnpmConfigName(entry.name))
          throw refuse(`pnpm config is a symlink: ${path.relative(base, full)}`);
        await contained(full, path.resolve(directory, await readlink(full)), base, rootReal);
        continue;
      }
      if (!entry.isFile()) {
        if (entry.isDirectory() && entry.name !== '.git' && entry.name !== 'node_modules')
          await walk(full, depth + 1);
        continue;
      }
      if (entry.name === '.npmrc') checkIni(full, await readConfig(full));
      else if (entry.name === 'pnpm-workspace.yaml' || entry.name === 'pnpm-workspace.yml')
        checkWorkspaceYaml(full, base, await readConfig(full), { archives });
      else if (entry.name === 'pnpm-lock.yaml' || entry.name === 'pnpm-lock.yml')
        checkLockfile(full, base, await readConfig(full), archives);
      else if (entry.name === 'package.json') {
        packageDirectories.push(directory);
        checkPackageJson(full, base, await readConfig(full), { archives });
      }
    }
  };
  await walk(base, 0);
  for (const directory of packageDirectories)
    await assertWriteRootDescends(base, rootReal, directory);
  let scannedArchives = 0;
  for (const archive of archives) {
    if (++scannedArchives > MAX_ARCHIVES) throw refuse('worktree holds too many archives');
    const entry = await lstat(archive).catch((error) => {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
      throw refuse('unreadable archive');
    });
    if (!entry || entry.isDirectory()) continue;
    if (entry.isSymbolicLink() || !entry.isFile())
      throw refuse(`unrecognized archive: ${path.relative(base, archive)}`);
    const manifest = await readArchiveManifest(archive).catch((error) => {
      if ((error as { code?: string }).code === 'gitFailed') throw error;
      throw refuse(`unreadable archive: ${path.relative(base, archive)}`);
    });
    if (manifest !== undefined)
      checkArchiveManifest(`${path.relative(base, archive)}#package.json`, manifest);
  }
}

export async function assertPnpmInstallLinksContained(root: string): Promise<void> {
  const base = path.resolve(root);
  let rootReal = base;
  try {
    rootReal = await realpath(base);
  } catch {
    throw refuse('unreadable worktree');
  }
  let scanned = 0;
  const walk = async (directory: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) throw refuse('worktree nests too deeply');
    let entries;
    try {
      entries = await readdir(directory, { withFileTypes: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return;
      throw refuse('unreadable worktree');
    }
    for (const entry of entries) {
      const full = path.join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (++scanned > MAX_SCANNED_ENTRIES) throw refuse('worktree holds too many entries');
        await contained(full, path.resolve(directory, await readlink(full)), base, rootReal);
        continue;
      }
      if (!entry.isDirectory() || entry.name === '.git') continue;
      if (++scanned > MAX_SCANNED_ENTRIES) throw refuse('worktree holds too many entries');
      await walk(full, depth + 1);
    }
  };
  await walk(base, 0);
}
