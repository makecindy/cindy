import fs from 'node:fs';
import path from 'node:path';

/** Main-owned scan snapshot. Renderer never chooses the physical deletion target. */
export interface LocalSkillTarget {
  sourcePath: string;
  operationPath: string;
  linkOnly: boolean;
  identity: string;
  aliases: string[];
  /**
   * Discovered paths for this Skill whose link could not be inspected during the scan (for
   * example EBUSY). They stay with the target so a later uninstall retries them, but they are
   * never counted as verified aliases until that read succeeds.
   */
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
  // Check the entry, namespace segments and every discovery-layout segment.
  // The owner prefix may itself be a tracked project alias.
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
  // Windows file IDs can exceed Number.MAX_SAFE_INTEGER; keep every identity
  // bit and serialize explicitly because JSON does not support bigint values.
  return JSON.stringify([source, entry.dev.toString(), entry.ino.toString(), physical.dev.toString(), physical.ino.toString()]);
}

/** Ownership comes from Host-managed roots, never a link name or a directory-name heuristic. */
export function isPluginManagedSkillPath(source: string, managedRoots: readonly string[]): boolean {
  const canonical = (value: string) => {
    let resolved = path.resolve(value);
    try { resolved = fs.realpathSync.native(resolved); } catch { /* Missing roots have no live targets. */ }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  const target = canonical(source);
  return managedRoots.some((root) => {
    const relative = path.relative(canonical(root), target);
    return relative === '' || (relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative));
  });
}

/** Only standalone Skill entities may be trashed; never an enclosing package or discovery root. */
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
        // A discovered alias that is only temporarily unreadable must stay with the target:
        // dropping it here would let the uninstall finish without it and leave a dangling link
        // behind. It is not a verified alias; the destructive steps resolve it again and fail
        // closed while the read still fails.
        if ((error as NodeJS.ErrnoException)?.code === 'EBUSY') pendingAliases.push(value);
      }
    }
    let operationPath = sourcePath;
    let linkOnly = false;
    const hasDirectEntry = aliases.some(isDirectSkillEntry);
    if (!isStandaloneSkillPath(sourcePath) || !hasDirectEntry) {
      // A link into an external checkout is an import reference, not ownership of that checkout.
      // The checkout's own directory layout does not establish local ownership.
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
