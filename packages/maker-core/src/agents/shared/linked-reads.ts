import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import nodePath from 'node:path';

import { expandBraceAlternatives, shellCommandReadsCredentials, type LinkedRead, type ReviewableAction } from './auto-review.js';
import { isSensitiveCredentialPath } from './sensitive-credential-paths.js';

const MAX_LOCATION_STEPS = 256;

type PathApi = Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'sep'>;

export interface LinkedReadContext {
  cwd: string;
  workspaceRoots: readonly string[];
  platform: NodeJS.Platform;
  resolution: 'host' | 'unavailable';
  blockedPath?: string;
}

function actualLocation(target: string, budget = { steps: MAX_LOCATION_STEPS }): string | null {
  budget.steps -= 1;
  if (budget.steps < 0) return null;
  try {
    return realpathSync.native(target);
  } catch {
    const parent = nodePath.dirname(target);
    if (parent === target) return target;
    const actualParent = actualLocation(parent, budget);
    if (actualParent === null) return null;
    const entry = nodePath.join(actualParent, nodePath.basename(target));
    let link: string;
    try {
      link = readlinkSync(entry);
    } catch {
      return entry;
    }
    return actualLocation(nodePath.resolve(actualParent, link), budget);
  }
}

function pathInside(root: string, target: string, paths: PathApi): string | null {
  const relative = paths.relative(root, target);
  return relative === '..' || relative.startsWith(`..${paths.sep}`) || paths.isAbsolute(relative) ? null : relative;
}

function isAncestorDependency(target: string, roots: readonly string[], paths: PathApi): boolean {
  const marker = `${paths.sep}node_modules${paths.sep}`;
  const index = target.indexOf(marker);
  return index > 0 && roots.some((root) => pathInside(target.slice(0, index), root, paths) !== null);
}

function locationNeedsReview(target: string, roots: readonly string[], paths: PathApi): boolean {
  for (const root of roots) {
    const relative = pathInside(root, target, paths);
    if (relative !== null) return isSensitiveCredentialPath(`/${relative}`);
  }
  return isSensitiveCredentialPath(target) || !isAncestorDependency(target, roots, paths);
}

function hostLinkedRead(requested: string, lexical: string, actual: string | null, workspaceRoots: readonly string[]): LinkedRead | null {
  if (actual === null || actual === lexical) return null;
  const roots = workspaceRoots.map((root) => ({ root, actual: actualLocation(root) ?? root }));
  const containing = roots.find(({ root }) => pathInside(root, lexical, nodePath) !== null);
  if (containing && actual === nodePath.join(containing.actual, nodePath.relative(containing.root, lexical))) return null;
  const needsReview = containing
    ? locationNeedsReview(actual, roots.map((root) => root.actual), nodePath)
    : isSensitiveCredentialPath(actual);
  return needsReview ? { path: requested, resolvedPath: actual } : null;
}

function operandReadings(operand: string, cwd: string | undefined, platform: NodeJS.Platform): string[] {
  const values = platform === 'win32'
    ? [operand.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:')]
    : [operand, operand.replace(/\\(.)/gs, '$1')];
  const readings = values.flatMap((value) => expandBraceAlternatives(value)).flatMap((value) => {
    const expanded = value
      .replace(/^~(?=[\\/]|$)/, () => homedir())
      .replace(/^\$(?:HOME\b|\{HOME\})/, () => homedir())
      .replace(/^\$(?:PWD\b|\{PWD\})/, (match) => cwd ?? match);
    if (/[$`]/.test(expanded)) return [];
    const glob = expanded.search(/[*?[]/);
    const located = (target: string): string[] => {
      if (nodePath.isAbsolute(target)) return [target];
      return cwd ? [`${cwd}${nodePath.sep}${target}`] : [];
    };
    return glob < 0
      ? located(expanded)
      : [...located(expanded).filter((target) => existsSync(target)),
        ...located(expanded.slice(0, expanded.lastIndexOf('/', glob) + 1) || '.')];
  });
  return [...new Set(readings)];
}

function commandLinkedReads(command: string, ctx: LinkedReadContext): LinkedRead[] {
  const found = new Map<string, LinkedRead>();
  shellCommandReadsCredentials(command, [...ctx.workspaceRoots], {
    cwd: ctx.cwd,
    platform: ctx.platform,
    fileReadRequiresConsent: ({ operand, cwd }) => {
      for (const target of operandReadings(operand, cwd, ctx.platform)) {
        const read = hostLinkedRead(operand, nodePath.resolve(target), actualLocation(target), ctx.workspaceRoots);
        if (read) found.set(read.resolvedPath, read);
      }
      return false;
    },
  });
  return [...found.values()];
}

function commandStatesLocation(command: string, location: string, ctx: LinkedReadContext): boolean {
  if (command.includes(location)) return true;
  const ordinary = !isSensitiveCredentialPath(location);
  return command.split(/[\s'"();|&<>]+/).filter(Boolean).some((token) =>
    operandReadings(token, ctx.cwd, ctx.platform).some((target) => {
      const lexical = nodePath.resolve(target);
      if (nodePath.relative(lexical, location) === '') return true;
      return ordinary && ctx.workspaceRoots.every((root) => pathInside(root, lexical, nodePath) === null)
        && actualLocation(target) === location;
    }));
}

export function findLinkedReads(action: ReviewableAction, ctx: LinkedReadContext): LinkedRead[] {
  if (action.kind !== 'read' && action.kind !== 'exec') return [];
  const requested = action.kind === 'read' ? action.path : action.command;
  const { blockedPath } = ctx;
  if (!requested) return [];
  if (ctx.resolution === 'unavailable') {
    const paths = ctx.platform === 'win32' ? nodePath.win32 : nodePath.posix;
    return blockedPath && blockedPath !== requested && locationNeedsReview(blockedPath, ctx.workspaceRoots, paths)
      ? [{ ...(action.kind === 'read' ? { path: requested } : {}), resolvedPath: blockedPath }]
      : [];
  }
  if (action.kind === 'read') {
    const lexical = nodePath.resolve(ctx.cwd, requested);
    const read = hostLinkedRead(requested, lexical, blockedPath ?? actualLocation(lexical), ctx.workspaceRoots);
    return read ? [read] : [];
  }
  const reads = commandLinkedReads(requested, ctx);
  if (!blockedPath || reads.some((read) => read.resolvedPath === blockedPath)) return reads;
  const actualRoots = ctx.workspaceRoots.map((root) => actualLocation(root) ?? root);
  return locationNeedsReview(blockedPath, actualRoots, nodePath) && !commandStatesLocation(requested, blockedPath, ctx)
    ? [...reads, { resolvedPath: blockedPath }]
    : reads;
}
