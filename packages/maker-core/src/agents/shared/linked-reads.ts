import { existsSync, readlinkSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import nodePath from 'node:path';

import {
  expandBraceAlternatives,
  expansionBudget,
  MAX_AUTO_REVIEW_STATIC_TEXT_CHARS,
  shellCommandReadsCredentials,
  type LinkedRead,
  type ReviewableAction,
} from './auto-review.js';
import { isSensitiveCredentialPath } from './sensitive-credential-paths.js';

const MAX_LOCATION_STEPS = 256;
const MAX_REQUEST_STEPS = 4_096;
const MAX_BRACE_GROUPS = 16;
const MAX_BRACE_ALTERNATIVES = 64;

type PathApi = Pick<typeof nodePath, 'relative' | 'isAbsolute' | 'sep'>;

export interface LinkedReadContext {
  cwd: string;
  workspaceRoots: readonly string[];
  platform: NodeJS.Platform;
  resolution: 'host' | 'unavailable';
  blockedPath?: string;
}

interface Locator {
  locate(target: string): string | null | undefined;
  exists(target: string): boolean;
  exhausted(): boolean;
}

function createLocator(): Locator {
  const known = new Map<string, string | null>();
  let requestSteps = MAX_REQUEST_STEPS;
  const walk = (target: string, budget: { steps: number }): string | null => {
    budget.steps -= 1;
    requestSteps -= 1;
    if (budget.steps < 0 || requestSteps < 0) return null;
    try {
      return realpathSync.native(target);
    } catch {
      const parent = nodePath.dirname(target);
      if (parent === target) return target;
      const actualParent = walk(parent, budget);
      if (actualParent === null) return null;
      const entry = nodePath.join(actualParent, nodePath.basename(target));
      let link: string;
      try {
        link = readlinkSync(entry);
      } catch {
        return entry;
      }
      return walk(nodePath.resolve(actualParent, link), budget);
    }
  };
  const exhausted = (): boolean => requestSteps <= 0;
  return {
    exhausted,
    locate(target) {
      const cached = known.get(target);
      if (cached !== undefined) return cached;
      if (exhausted()) return undefined;
      const actual = walk(target, { steps: MAX_LOCATION_STEPS });
      if (actual === null && exhausted()) return undefined;
      known.set(target, actual);
      return actual;
    },
    exists(target) {
      requestSteps -= 1;
      return requestSteps >= 0 && existsSync(target);
    },
  };
}

export function locateOnHost(target: string): string {
  return createLocator().locate(target) ?? target;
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

interface WorkspaceRoot {
  root: string;
  actual: string;
}

function hostLinkedRead(requested: string, lexical: string, actual: string | null, roots: readonly WorkspaceRoot[]): LinkedRead | null {
  if (actual === null || actual === lexical) return null;
  const containing = roots.find(({ root }) => pathInside(root, lexical, nodePath) !== null);
  if (containing && actual === nodePath.join(containing.actual, nodePath.relative(containing.root, lexical))) return null;
  const needsReview = containing
    ? locationNeedsReview(actual, roots.map((root) => root.actual), nodePath)
    : isSensitiveCredentialPath(actual);
  return needsReview ? { path: requested, resolvedPath: actual } : null;
}

function operandReadings(operand: string, cwd: string | undefined, platform: NodeJS.Platform, locator: Locator): string[] | undefined {
  const values = platform === 'win32'
    ? [operand.replace(/^\/([A-Za-z])(?=\/|$)/, '$1:')]
    : [operand, operand.replace(/\\(.)/gs, '$1')];
  if (values.some((value) => value.split('{').length - 1 > MAX_BRACE_GROUPS)) return undefined;
  const alternatives = values.map((value) => expandBraceAlternatives(value, MAX_BRACE_ALTERNATIVES + 1));
  if (alternatives.some((expanded) => expanded.length > MAX_BRACE_ALTERNATIVES)) return undefined;
  const readings = alternatives.flat().flatMap((value) => {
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
      : [...located(expanded).filter((target) => locator.exists(target)),
        ...located(expanded.slice(0, expanded.lastIndexOf('/', glob) + 1) || '.')];
  });
  return [...new Set(readings)];
}

function commandLinkedReads(command: string, ctx: LinkedReadContext, roots: readonly WorkspaceRoot[], locator: Locator): LinkedRead[] {
  const found = new Map<string, LinkedRead>();
  const inspected = new Set<string>();
  let unresolved: LinkedRead | undefined;
  const budget = expansionBudget(command);
  shellCommandReadsCredentials(command, [...ctx.workspaceRoots], {
    cwd: ctx.cwd,
    platform: ctx.platform,
    budget,
    fileReadRequiresConsent: ({ operand, cwd }) => {
      const key = JSON.stringify([operand, cwd]);
      if (inspected.has(key) || (unresolved && locator.exhausted())) return false;
      inspected.add(key);
      const readings = locator.exhausted() ? undefined : operandReadings(operand, cwd, ctx.platform, locator);
      if (!readings) unresolved ??= { resolvedPath: nodePath.resolve(cwd ?? ctx.cwd, operand) };
      for (const target of readings ?? []) {
        const lexical = nodePath.resolve(target);
        const actual = locator.locate(target);
        if (actual === undefined) {
          unresolved ??= { resolvedPath: lexical };
          break;
        }
        const read = hostLinkedRead(operand, lexical, actual, roots);
        if (read) found.set(read.resolvedPath, read);
      }
      return false;
    },
  });
  if (budget.remaining < 0) unresolved ??= { resolvedPath: ctx.cwd };
  return [...found.values(), ...(unresolved ? [unresolved] : [])];
}

function commandStatesLocation(command: string, location: string, ctx: LinkedReadContext, locator: Locator): boolean {
  if (command.includes(location)) return true;
  const ordinary = !isSensitiveCredentialPath(location);
  return command.split(/[\s'"();|&<>]+/).filter(Boolean).some((token) =>
    !locator.exhausted() && operandReadings(token, ctx.cwd, ctx.platform, locator)?.some((target) => {
      const lexical = nodePath.resolve(target);
      if (nodePath.relative(lexical, location) === '') return true;
      return ordinary && ctx.workspaceRoots.every((root) => pathInside(root, lexical, nodePath) === null)
        && locator.locate(target) === location;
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
  const locator = createLocator();
  const roots = ctx.workspaceRoots.map((root) => ({ root, actual: locator.locate(root) ?? root }));
  if (action.kind === 'read') {
    const lexical = nodePath.resolve(ctx.cwd, requested);
    const read = hostLinkedRead(requested, lexical, blockedPath ?? locator.locate(lexical) ?? null, roots);
    return read ? [read] : [];
  }
  const inspectable = requested.length <= MAX_AUTO_REVIEW_STATIC_TEXT_CHARS;
  const reads = inspectable ? commandLinkedReads(requested, ctx, roots, locator) : [];
  if (!blockedPath || reads.some((read) => read.resolvedPath === blockedPath)) return reads;
  return locationNeedsReview(blockedPath, roots.map((root) => root.actual), nodePath)
    && !(inspectable ? commandStatesLocation(requested, blockedPath, ctx, locator) : requested.includes(blockedPath))
    ? [...reads, { resolvedPath: blockedPath }]
    : reads;
}
