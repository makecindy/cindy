import { listManagedSkillFiles } from '../managedSkillDigest';

export interface ManagedSkillOverlay {
  agentDir: string;
  localDir: string;
}

export type ManagedSkillOverlayRequest =
  | { method: 'fs/getMetadata' | 'fs/canonicalize'; uri: string; path: string; linkTarget?: string }
  | { method: 'fs/walk'; uri: string; path: string; options: WalkOptions; overlays: ManagedSkillOverlay[] };

interface WalkOptions {
  maxDepth: number;
  maxEntries: number;
  pruneHiddenDirectories: boolean;
}

const NOT_FOUND = -32004;

function toUriPath(agentPath: string): string {
  const slashed = agentPath.replace(/\\/g, '/').replace(/\/+$/, '');
  return /^[A-Za-z]:/.test(slashed) ? `/${slashed}` : slashed;
}

function uriPath(uri: string): string | null {
  if (!uri.startsWith('file://')) return null;
  try {
    const url = new URL(uri);
    if (url.host) return null;
    return decodeURIComponent(url.pathname).replace(/\/+$/, '');
  } catch {
    return null;
  }
}

function toUri(pathname: string): string {
  const url = new URL('file:///');
  url.pathname = pathname.replace(/%/g, '%25');
  return url.href;
}

function isStrictlyInside(target: string, dir: string): boolean {
  return target.startsWith(`${dir}/`);
}

function nonNegativeInteger(value: unknown, fallback: number): number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : fallback;
}

export function managedSkillOverlayRequest(
  method: unknown,
  params: unknown,
  overlays: readonly ManagedSkillOverlay[],
): ManagedSkillOverlayRequest | null {
  if (!overlays.length || (method !== 'fs/getMetadata' && method !== 'fs/canonicalize' && method !== 'fs/walk')) return null;
  const record = params && typeof params === 'object' ? params as Record<string, unknown> : {};
  const uri = record.path;
  if (typeof uri !== 'string') return null;
  const target = uriPath(uri);
  if (!target) return null;
  const below = overlays.filter((overlay) => {
    const dir = toUriPath(overlay.agentDir);
    return dir.slice(0, dir.lastIndexOf('/')) === target;
  });
  if (!below.length) return null;
  if (method !== 'fs/walk') {
    const suffix = '/.agents/skills';
    const linkTarget = method === 'fs/canonicalize' && record.sandbox == null && target.endsWith(suffix)
      ? target.slice(0, -suffix.length) + '/.claude/skills'
      : undefined;
    return { method, uri, path: target, linkTarget };
  }
  const options = record.options && typeof record.options === 'object' ? record.options as Record<string, unknown> : {};
  return {
    method,
    uri,
    path: target,
    overlays: below,
    options: {
      maxDepth: nonNegativeInteger(options.maxDepth, Number.MAX_SAFE_INTEGER),
      maxEntries: nonNegativeInteger(options.maxEntries, Number.MAX_SAFE_INTEGER),
      pruneHiddenDirectories: options.pruneHiddenDirectories === true,
    },
  };
}

function walkReaches(relative: string[], options: WalkOptions): boolean {
  if (relative.length - 1 > options.maxDepth) return false;
  return !options.pruneHiddenDirectories || relative.slice(0, -1).every((part) => !part.startsWith('.'));
}

async function overlayWalkEntries(request: Extract<ManagedSkillOverlayRequest, { method: 'fs/walk' }>): Promise<Array<{ path: string; kind: 'directory' | 'file' }>> {
  const entries: Array<{ path: string; kind: 'directory' | 'file' }> = [];
  const seen = new Set<string>();
  const add = (pathname: string, kind: 'directory' | 'file') => {
    if (seen.has(pathname)) return;
    const relative = pathname.slice(request.path.length + 1).split('/');
    if (!walkReaches(relative, request.options)) return;
    seen.add(pathname);
    entries.push({ path: pathname, kind });
  };
  for (const overlay of request.overlays) {
    const files = await listManagedSkillFiles(overlay.localDir);
    if (!files?.some((file) => file.relative === 'SKILL.md')) continue;
    const dir = toUriPath(overlay.agentDir);
    add(dir, 'directory');
    for (const file of files) {
      const segments = file.relative.split('/');
      for (let index = 1; index < segments.length; index += 1) add(`${dir}/${segments.slice(0, index).join('/')}`, 'directory');
      add(`${dir}/${file.relative}`, 'file');
    }
  }
  return entries;
}

export async function applyManagedSkillOverlay(request: ManagedSkillOverlayRequest, reply: Record<string, unknown>): Promise<Record<string, unknown>> {
  const error = reply.error && typeof reply.error === 'object' ? reply.error as Record<string, unknown> : null;
  if (error && error.code !== NOT_FOUND) return reply;
  const rest = { ...reply };
  delete rest.error;
  if (request.method !== 'fs/walk') {
    if (!error) {
      const result = reply.result as { path?: unknown } | undefined;
      return request.linkTarget && typeof result?.path === 'string' && uriPath(result.path) === request.linkTarget
        ? { ...reply, result: { ...result, path: request.uri } }
        : reply;
    }
    return {
      ...rest,
      result: request.method === 'fs/getMetadata'
        ? { isDirectory: true, isFile: false, isSymlink: false, size: 0, createdAtMs: 0, modifiedAtMs: 0 }
        : { path: request.uri },
    };
  }
  const result = !error && reply.result && typeof reply.result === 'object' ? reply.result as Record<string, unknown> : null;
  if (!error && !result) return reply;
  const entryPath = (entry: unknown): string | null => {
    const value = entry && typeof entry === 'object' ? (entry as { path?: unknown }).path : undefined;
    return typeof value === 'string' ? uriPath(value) : null;
  };
  const overlayDirs = request.overlays.map((overlay) => toUriPath(overlay.agentDir));
  const native = (Array.isArray(result?.entries) ? result.entries as unknown[] : []).filter((entry) => {
    const pathname = entryPath(entry);
    return !pathname || !overlayDirs.some((dir) => pathname === dir || isStrictlyInside(pathname, dir));
  });
  const nativePaths = new Set(native.map(entryPath));
  const added = (await overlayWalkEntries(request))
    .filter((entry) => !nativePaths.has(entry.path))
    .map((entry) => ({ path: toUri(entry.path), kind: entry.kind }));
  let entries = [...native, ...added];
  let truncated = result?.truncated === true;
  if (entries.length > request.options.maxEntries) {
    entries = entries.slice(0, request.options.maxEntries);
    truncated = true;
  }
  return { ...rest, result: { ...(result ?? {}), entries, errors: Array.isArray(result?.errors) ? result.errors : [], truncated } };
}
