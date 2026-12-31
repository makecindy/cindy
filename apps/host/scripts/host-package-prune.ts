import fs from 'node:fs';
import path from 'node:path';
import { preparePackagedNodePty } from '../../desktop/forge-node-pty.ts';
import { prunePackagedRuntime } from '../../desktop/forge-prune-runtime.ts';

const CLAUDE_AGENT_SDK_BINARY_PACKAGE_RE =
  /^@anthropic-ai\/claude-agent-sdk-(?:darwin|linux|win32)-[a-z0-9-]+$/;

const LICENSE_FILE_RE =
  /(?:^|[-_.])(?:licen[cs]e|copying|copyright(?:notice)?|notice|notices|patents|authors|unlicense)(?:$|[-_.])/i;
const PACKAGE_LICENSE_FILE_RE = /^(?:licen[cs]e|copying|unlicense)(?:$|[-_.])/i;
const SOURCE_MAP_FILE_RE = /\.(?:[cm]?js|css|d\.[cm]?ts|min)\.map$/i;
const TYPE_DECLARATION_FILE_RE = /\.(?:d\.[cm]?ts|tsbuildinfo)$/i;
const TEST_FILE_RE = /\.(?:test|spec)\.[cm]?[jt]sx?$/i;
const DOC_FILE_RE =
  /^(?:readme|changelog|history|changes|contributing|code_of_conduct|security|migration|upgrading|governance|news|todo|roadmap|release[-_ ]?notes|releases|sponsors|pull_request_template|issue_template|funding)(?:[-_][a-z0-9_-]+)?(?:\.(?:md|markdown|txt|rst))?$/i;
const README_FILE_RE = /^readme/i;
const LICENSE_TEXT_RE = new RegExp([
  String.raw`permission\s+is\s+hereby\s+granted`,
  String.raw`permission\s+to\s+use,\s+copy`,
  String.raw`redistribution\s+and\s+use\s+in\s+source`,
  String.raw`the\s+software\s+is\s+provided`,
  String.raw`copyright\s*(?:\(c\)|©|&copy;|\d{4})`,
  String.raw`(?:\(c\)|©|&copy;)\s*\d{4}`,
  String.raw`contains\s+third[-\s]party\s+(?:libraries|software|components|code)`,
  String.raw`under\s+the\s+terms\s+of\s+the\s+following\s+licen[cs]es`,
].join('|'), 'i');

const PACKAGE_ROOT_PRUNE_DIRS = new Set<string>([
  '__tests__',
  '__mocks__',
  'test',
  'tests',
  'spec',
  'specs',
  'doc',
  'docs',
  'example',
  'examples',
  'benchmark',
  'benchmarks',
  'coverage',
  '.github',
]);

const NESTED_PACKAGE_PRUNE_DIRS = new Set<string>([
  '__tests__',
  '__mocks__',
  'test',
  'tests',
  'examples',
  'benchmark',
  'benchmarks',
  'coverage',
  '.github',
]);

export function shouldSkipHostRuntimeDependency(
  packageName: string,
  options: { isOptional?: boolean } = {},
): boolean {
  return options.isOptional === true && CLAUDE_AGENT_SDK_BINARY_PACKAGE_RE.test(packageName);
}

function isLicenseFile(fileName: string): boolean {
  return LICENSE_FILE_RE.test(fileName);
}

function isPrunableRootDocument(filePath: string, hasLicenseFile: boolean): boolean {
  const fileName = path.basename(filePath);
  if (!DOC_FILE_RE.test(fileName)) return false;
  if (!README_FILE_RE.test(fileName)) return true;
  return hasLicenseFile && !LICENSE_TEXT_RE.test(fs.readFileSync(filePath, 'utf8'));
}

function isPrunableDependencyFile(fileName: string): boolean {
  return (
    SOURCE_MAP_FILE_RE.test(fileName) ||
    TYPE_DECLARATION_FILE_RE.test(fileName) ||
    TEST_FILE_RE.test(fileName)
  );
}

function readDirIfPresent(dirPath: string): fs.Dirent[] | undefined {
  try {
    return fs.readdirSync(dirPath, { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw error;
  }
}

function pruneDirectoryPreservingLicenses(dirPath: string): boolean {
  let removedAny = false;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (pruneDirectoryPreservingLicenses(fullPath)) removedAny = true;
    } else if (entry.isFile() && !isLicenseFile(entry.name)) {
      fs.rmSync(fullPath, { force: true });
      removedAny = true;
    }
  }
  removeIfEmptyDir(dirPath);
  return removedAny;
}

function prunePackageTree(dirPath: string, packageRoot: string): boolean {
  const entries = fs.readdirSync(dirPath, { withFileTypes: true });
  const atPackageRoot = dirPath === packageRoot;
  const hasLicenseFile = entries.some(entry => entry.isFile() && PACKAGE_LICENSE_FILE_RE.test(entry.name));
  let removedAny = false;
  for (const entry of entries) {
    if (entry.isSymbolicLink()) continue;
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      if (entry.name === 'node_modules') {
        pruneNodeModulesRuntimeJunk(fullPath);
        continue;
      }
      const lower = entry.name.toLowerCase();
      const shouldPruneDir = atPackageRoot
        ? PACKAGE_ROOT_PRUNE_DIRS.has(lower)
        : NESTED_PACKAGE_PRUNE_DIRS.has(lower);
      if (shouldPruneDir) {
        if (pruneDirectoryPreservingLicenses(fullPath)) removedAny = true;
      } else if (prunePackageTree(fullPath, packageRoot)) {
        removeIfEmptyDir(fullPath);
        removedAny = true;
      }
    } else if (entry.isFile() && !isLicenseFile(entry.name) && (
      isPrunableDependencyFile(entry.name) || (atPackageRoot && isPrunableRootDocument(fullPath, hasLicenseFile))
    )) {
      fs.rmSync(fullPath, { force: true });
      removedAny = true;
    }
  }
  return removedAny;
}

export function pruneNodeModulesRuntimeJunk(modulesDir: string): void {
  for (const entry of readDirIfPresent(modulesDir) ?? []) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) continue;
    if (entry.name.startsWith('.')) continue;
    const fullPath = path.join(modulesDir, entry.name);
    if (entry.name.startsWith('@')) {
      for (const scoped of fs.readdirSync(fullPath, { withFileTypes: true })) {
        if (scoped.isSymbolicLink() || !scoped.isDirectory()) continue;
        const scopedPath = path.join(fullPath, scoped.name);
        prunePackageTree(scopedPath, scopedPath);
      }
    } else {
      prunePackageTree(fullPath, fullPath);
    }
  }
}

function isNonEmptyFile(filePath: string): boolean {
  try {
    const info = fs.statSync(filePath);
    return info.isFile() && info.size > 0;
  } catch {
    return false;
  }
}

function pruneDebugSymbols(dirPath: string): void {
  if (!fs.existsSync(dirPath)) return;
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    const fullPath = path.join(dirPath, entry.name);
    if (entry.isDirectory()) {
      pruneDebugSymbols(fullPath);
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.pdb')) {
      fs.rmSync(fullPath, { force: true });
    }
  }
}

function removeIfEmptyDir(dirPath: string): void {
  if (readDirIfPresent(dirPath)?.length === 0) fs.rmdirSync(dirPath);
}

function prepareLinuxNodePtyPrebuild(nodePtyDir: string, arch: string): string {
  const target = `linux-${arch}`;
  const nativePath = path.join(nodePtyDir, 'prebuilds', target, 'pty.node');
  if (!isNonEmptyFile(nativePath)) {
    throw new Error(`[host:build] node-pty native addon for ${target} is missing or empty: ${nativePath}`);
  }
  const prebuildsDir = path.join(nodePtyDir, 'prebuilds');
  for (const entry of fs.readdirSync(prebuildsDir, { withFileTypes: true })) {
    if (entry.name !== target) fs.rmSync(path.join(prebuildsDir, entry.name), { recursive: true, force: true });
  }
  fs.rmSync(path.join(nodePtyDir, 'build'), { recursive: true, force: true });
  fs.rmSync(path.join(nodePtyDir, 'third_party', 'conpty'), { recursive: true, force: true });
  removeIfEmptyDir(path.join(nodePtyDir, 'third_party'));
  return nativePath;
}

function prepareHostNodePty(stagingDir: string, platform: string, arch: string): string {
  if (platform === 'linux') {
    return prepareLinuxNodePtyPrebuild(path.join(stagingDir, 'node_modules', 'node-pty'), arch);
  }
  const nodePty = preparePackagedNodePty(stagingDir, platform, arch);
  if (nodePty.rebuild && !isNonEmptyFile(nodePty.nativePath)) {
    throw new Error(
      `[host:build] node-pty native addon for ${platform}-${arch} is missing or empty: ${nodePty.nativePath}`,
    );
  }
  return nodePty.nativePath;
}

export function pruneHostPackagedRuntime(
  stagingDir: string,
  options: { platform?: string; arch?: string } = {},
): { nodePtyNativePath: string } {
  const platform = options.platform ?? process.platform;
  const arch = options.arch ?? process.arch;
  const nodePtyNativePath = prepareHostNodePty(stagingDir, platform, arch);
  const nodePtyDir = path.join(stagingDir, 'node_modules', 'node-pty');
  pruneDebugSymbols(path.join(nodePtyDir, 'build'));
  removeIfEmptyDir(path.join(nodePtyDir, 'prebuilds'));
  removeIfEmptyDir(path.join(nodePtyDir, 'build', 'Release'));
  removeIfEmptyDir(path.join(nodePtyDir, 'build', 'Debug'));
  removeIfEmptyDir(path.join(nodePtyDir, 'build'));
  prunePackagedRuntime(stagingDir);
  pruneNodeModulesRuntimeJunk(path.join(stagingDir, 'node_modules'));
  return { nodePtyNativePath };
}
