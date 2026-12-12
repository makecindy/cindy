import path from 'node:path';

import type { MarketSource } from '../../../shared/pluginMarket.js';

export type MarketSourceParseError =
  | 'EMPTY_SOURCE'
  | 'REF_NOT_ALLOWED_FOR_LOCAL'
  | 'SPARSE_NOT_ALLOWED_FOR_LOCAL'
  | 'INVALID_SOURCE_FORMAT'
  | 'INVALID_REF'
  | 'INVALID_SPARSE_PATH'
  | 'CREDENTIALS_NOT_ALLOWED';

export type MarketSourceParseResult =
  | { ok: true; source: MarketSource }
  | { ok: false; code: MarketSourceParseError };

const REF_PATTERN = /^(?!-)[A-Za-z0-9][A-Za-z0-9._/-]{0,127}$/;
// eslint-disable-next-line no-control-regex
const FORBIDDEN_SOURCE_CHARS = /[\u0000-\u001f\u007f\u200e\u200f\u202a-\u202e\u2066-\u2069]/;
const GITHUB_SHORTHAND_PATTERN = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const GIT_URL_PATTERN = /^(https:\/\/|ssh:\/\/|git@)[^\s]+$/i;

function looksLikeLocalPath(input: string): boolean {
  if (input.startsWith('~')) return true;
  if (path.isAbsolute(input)) return true;
  if (/^[A-Za-z]:[\\/]/.test(input)) return true;
  if (input.startsWith('./') || input.startsWith('../') || input.startsWith('.\\') || input.startsWith('..\\')) {
    return true;
  }
  return false;
}

function hasEmbeddedCredentials(input: string): boolean {
  if (/^https?:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      if (parsed.username.length > 0 || parsed.password.length > 0) return true;
      if (parsed.search.length > 0 || parsed.hash.length > 0) return true;
    } catch {
      return true;
    }
  }
  if (/^ssh:\/\//i.test(input)) {
    try {
      const parsed = new URL(input);
      return parsed.password.length > 0 || parsed.search.length > 0 || parsed.hash.length > 0;
    } catch {
      return true;
    }
  }
  if (/^[^\s/@]+@[^\s:/]+:/.test(input)) {
    return input.includes('?') || input.includes('#');
  }
  return false;
}

export function resolveLocalSourcePath(input: string, homeDir: string): string {
  const expanded = input.startsWith('~')
    ? path.join(homeDir, input.slice(1).replace(/^[/\\]/, ''))
    : input;
  return path.resolve(expanded);
}

function validSparsePaths(paths: readonly string[]): boolean {
  return paths.every((entry) => {
    const trimmed = entry.trim();
    if (!trimmed || trimmed.length > 256) return false;
    if (FORBIDDEN_SOURCE_CHARS.test(trimmed)) return false;
    if (trimmed.startsWith('/') || trimmed.startsWith('\\')) return false;
    if (/^[A-Za-z]:/.test(trimmed)) return false;
    if (trimmed.startsWith('-')) return false;
    return !trimmed.split(/[/\\]/).includes('..');
  });
}

export function parseMarketSource(
  input: { source: string; ref?: string; sparsePaths?: string[] },
  homeDir: string,
): MarketSourceParseResult {
  const trimmed = input.source.trim();
  const ref = input.ref?.trim() || undefined;
  const sparsePaths = (input.sparsePaths ?? [])
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0);

  if (!trimmed) return { ok: false, code: 'EMPTY_SOURCE' };
  if (FORBIDDEN_SOURCE_CHARS.test(trimmed)) return { ok: false, code: 'INVALID_SOURCE_FORMAT' };
  if (ref && !REF_PATTERN.test(ref)) return { ok: false, code: 'INVALID_REF' };
  if (!validSparsePaths(sparsePaths)) return { ok: false, code: 'INVALID_SPARSE_PATH' };

  if (looksLikeLocalPath(trimmed)) {
    if (ref) return { ok: false, code: 'REF_NOT_ALLOWED_FOR_LOCAL' };
    if (sparsePaths.length > 0) return { ok: false, code: 'SPARSE_NOT_ALLOWED_FOR_LOCAL' };
    return { ok: true, source: { type: 'local', path: resolveLocalSourcePath(trimmed, homeDir) } };
  }

  if (GIT_URL_PATTERN.test(trimmed)) {
    if (trimmed.includes('\\')) return { ok: false, code: 'INVALID_SOURCE_FORMAT' };
    if (hasEmbeddedCredentials(trimmed)) {
      return { ok: false, code: 'CREDENTIALS_NOT_ALLOWED' };
    }
    return { ok: true, source: { type: 'git', url: trimmed, ...(ref ? { ref } : {}), sparsePaths } };
  }

  if (GITHUB_SHORTHAND_PATTERN.test(trimmed)) {
    return {
      ok: true,
      source: {
        type: 'git',
        url: `https://github.com/${trimmed}.git`,
        ...(ref ? { ref } : {}),
        sparsePaths,
      },
    };
  }

  return { ok: false, code: 'INVALID_SOURCE_FORMAT' };
}
