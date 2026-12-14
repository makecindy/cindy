import { Fragment, useEffect, useRef, useState, type ReactNode } from 'react';

import {
  peekResolveLocalPathSmart,
  resolveLocalPath,
  resolveLocalPathSmartCached,
  revalidateNegativeLocalPathSmart,
  type SmartResolveResult,
} from '@/lib/localPathResolver';

const WIN_ABS_RE = /^[A-Za-z]:[\\/]/;
const URL_SCHEME_RE = /^[a-zA-Z][\w+.-]*:/;

function isRelativeLocalPath(src: string): boolean {
  if (WIN_ABS_RE.test(src)) return false;
  if (URL_SCHEME_RE.test(src)) return false;
  return !src.startsWith('/') && !src.startsWith('\\');
}

function lookupPath(src: string): string | null {
  const segments: string[] = [];
  for (const segment of src.split(/[\\/]+/)) {
    if (!segment || segment === '.') continue;
    if (segment === '..') {
      if (segments.length === 0) return null;
      segments.pop();
      continue;
    }
    segments.push(segment);
  }
  return segments.length > 0 ? segments.join('/') : null;
}

function isSamePath(a: string, b: string): boolean {
  return a.replace(/\\/g, '/') === b.replace(/\\/g, '/');
}

const streamingMediaKeys = new Set<string>();

type Shown = 'pending' | 'missing' | 'found';

export function _clearStreamingMediaKeys(): void {
  streamingMediaKeys.clear();
}

export interface WorkspaceMediaPath {
  src: string | undefined;
  pending: boolean;
  revision: number;
}

function workspaceLookupHref(src: string | undefined, workingDir: string, enabled: boolean): string | null {
  return enabled && src && workingDir && isRelativeLocalPath(src) && !src.includes('%') ? lookupPath(src) : null;
}

function settledWorkspaceSrc(src: string, href: string, workingDir: string, result: SmartResolveResult): string {
  if (result.status !== 'unique' || result.kind === 'directory') return src;
  return src === href && isSamePath(result.absPath, resolveLocalPath(href, workingDir)) ? src : result.absPath;
}

export function usesWorkspaceLookup(src: string | undefined, workingDir: string, enabled: boolean): boolean {
  return workspaceLookupHref(src, workingDir, enabled) !== null;
}

export function peekWorkspaceMediaSrc(
  src: string | undefined,
  workingDir: string,
  enabled: boolean,
): string | undefined {
  const href = workspaceLookupHref(src, workingDir, enabled);
  const result = href ? peekResolveLocalPathSmart(href, workingDir) : undefined;
  return src && href && result ? settledWorkspaceSrc(src, href, workingDir, result) : src;
}

export function useWorkspaceMediaPath(
  src: string | undefined,
  workingDir: string,
  enabled: boolean,
  streaming = false,
): WorkspaceMediaPath {
  const href = workspaceLookupHref(src, workingDir, enabled);
  const key = href ? `${workingDir}::${href}` : null;
  const [settled, setSettled] = useState<{ key: string; result: SmartResolveResult } | null>(null);
  const [boundary, setBoundary] = useState<{ at: number } | null>(null);
  const handledBoundary = useRef<{ at: number } | null>(null);
  useEffect(() => {
    if (!href) return;
    const onFocus = () => setBoundary({ at: Date.now() });
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [href]);
  useEffect(() => {
    if (!key) return;
    if (streaming) streamingMediaKeys.add(key);
    else if (streamingMediaKeys.delete(key)) setBoundary({ at: Date.now() });
  }, [key, streaming]);

  const settledRef = useRef(settled);
  useEffect(() => {
    settledRef.current = settled;
  }, [settled]);

  useEffect(() => {
    if (!href || !key) return;
    let cancelled = false;
    const apply = (result: SmartResolveResult) => {
      if (cancelled) return;
      setSettled((current) =>
        current?.key === key && current.result === result ? current : { key, result },
      );
    };
    const boundaryAt =
      boundary && boundary !== handledBoundary.current ? boundary.at : undefined;
    handledBoundary.current = boundary;
    const cached = peekResolveLocalPathSmart(href, workingDir);
    if (cached) {
      apply(cached);
      void revalidateNegativeLocalPathSmart(href, workingDir, boundaryAt)?.then(apply);
    } else {
      const own = settledRef.current;
      if (own?.key === key && own.result.status === 'unique') return;
      const recheck =
        boundaryAt === undefined ? null : revalidateNegativeLocalPathSmart(href, workingDir, boundaryAt);
      void (recheck ?? resolveLocalPathSmartCached(href, workingDir)).then(apply);
    }
    return () => {
      cancelled = true;
    };
  }, [href, key, workingDir, boundary]);

  const result = href
    ? (peekResolveLocalPathSmart(href, workingDir) ??
      (settled?.key === key ? settled.result : undefined))
    : undefined;
  const shown: Shown = !result
    ? 'pending'
    : result.status === 'unique' && result.kind !== 'directory'
      ? 'found'
      : 'missing';
  const [display, setDisplay] = useState<{ key: string | null; shown: Shown; revision: number }>({
    key,
    shown,
    revision: 0,
  });
  if (display.key !== key || display.shown !== shown) {
    const recovered = display.key === key && display.shown === 'missing' && shown === 'found';
    setDisplay({ key, shown, revision: display.revision + (recovered ? 1 : 0) });
  }
  const revision = display.revision;

  if (!href || !src) return { src, pending: false, revision };
  if (!result) return { src: undefined, pending: true, revision };
  return { src: settledWorkspaceSrc(src, href, workingDir, result), pending: false, revision };
}

export function WorkspaceMediaSrc({
  src,
  workingDir,
  enabled,
  streaming,
  children,
}: {
  src: string | undefined;
  workingDir: string;
  enabled: boolean;
  streaming?: boolean;
  children: (src: string | undefined) => ReactNode;
}) {
  const resolved = useWorkspaceMediaPath(src, workingDir, enabled, streaming);
  return resolved.pending ? null : <Fragment key={resolved.revision}>{children(resolved.src)}</Fragment>;
}
