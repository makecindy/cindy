import fs from 'node:fs';
import path from 'node:path';

export interface LocalSkillTarget {
  sourcePath: string;
  operationPath: string;
  linkOnly: boolean;
  identity: string;
  aliases: string[];
  pendingAliases?: string[];
}

const skillDiscoveryRoot = /(?:^|\/)(?:\.(?:claude|agents|codex|pi)\/skills|\.pi\/agent\/skills|(?:codex-home|pi-agent-home)\/skills)(?=\/|$)/i;

function standalonePathParts(value: string): { root: string; relative: string[] } | null {
  const normalized = path.resolve(value).replace(/\\/g, '/');
  const match = skillDiscoveryRoot.exec(normalized);
  if (!match) return null;
  const rootEnd = (match.index ?? 0) + match[0].length;
  const relative = normalized.slice(rootEnd).split('/').filter(Boolean);
  if (!relative.length || relative.some((segment) => segment.startsWith('.'))) return null;
  return { root: normalized.slice(0, rootEnd), relative };
}

export function isStandaloneSkillPath(value: string): boolean {
  return standalonePathParts(value) !== null;
}

function isDirectSkillEntry(value: string): boolean {
  const parts = standalonePathParts(value);
  if (!parts) return false;
  let current = path.resolve(value);
  const discoveryRoot = path.dirname(path.resolve(parts.root));
  const ownerRoot = path.basename(discoveryRoot).toLowerCase() === 'agent'
    ? path.dirname(path.dirname(discoveryRoot))
    : path.dirname(discoveryRoot);
  while (current !== ownerRoot) {
    if (fs.lstatSync(current).isSymbolicLink()) return false;
    current = path.dirname(current);
  }
  return true;
}

function targetIdentity(operationPath: string): string {
  const entry = fs.lstatSync(operationPath, { bigint: true });
  const source = fs.realpathSync.native(operationPath);
  const physical = fs.statSync(source, { bigint: true });
  return JSON.stringify([source, entry.dev.toString(), entry.ino.toString(), physical.dev.toString(), physical.ino.toString()]);
}

export function isPluginManagedSkillPath(source: string, managedRoots: readonly string[]): boolean {
  const canonical = (value: string) => {
    let resolved = path.resolve(value);
    try { resolved = fs.realpathSync.native(resolved); } catch { }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = canonical(source);
  return managedRoots.some((root) => {
    const relative = path.relative(canonical(root), target);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

export function inspectLocalSkillTarget(source: string, discoveryPaths: readonly string[], managedRoots: readonly string[] = []): LocalSkillTarget | null {
  try {
    const sourcePath = fs.realpathSync.native(source);
    if (isPluginManagedSkillPath(sourcePath, managedRoots)) return null;
    const stat = fs.statSync(sourcePath);
    if (stat.isDirectory()) {
      if (!['SKILL.md', 'skill.md'].some((name) => fs.statSync(path.join(sourcePath, name), { throwIfNoEntry: false })?.isFile())) return null;
    } else if (!stat.isFile() || !sourcePath.toLowerCase().endsWith('.md')) return null;
    const aliases: string[] = [];
    const pendingAliases: string[] = [];
    for (const value of [...new Set(discoveryPaths.map((item) => path.resolve(item)))]) {
      if (!isStandaloneSkillPath(value)) continue;
      try {
        if (fs.realpathSync.native(value) === sourcePath) aliases.push(value);
      } catch (error) {
        if ((error as NodeJS.ErrnoException)?.code === 'EBUSY') pendingAliases.push(value);
      }
    }
    let operationPath = sourcePath;
    let linkOnly = false;
    const hasDirectEntry = aliases.some(isDirectSkillEntry);
    if (!isStandaloneSkillPath(sourcePath) || !hasDirectEntry) {
      const externalLink = aliases.find((value) => fs.lstatSync(value).isSymbolicLink());
      if (!externalLink) return null;
      operationPath = externalLink;
      linkOnly = true;
    }
    return { sourcePath, operationPath, linkOnly, identity: targetIdentity(operationPath), aliases,
      ...(pendingAliases.length ? { pendingAliases } : {}) };
  } catch { return null; }
}

export function isLocalSkillTargetCurrent(target: LocalSkillTarget): boolean {
  try { return targetIdentity(target.operationPath) === target.identity; }
  catch { return false; }
}
