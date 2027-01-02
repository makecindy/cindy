import type { BrowseEntry } from './remoteBrowseAdapters';

export type RemotePathSyntax = 'posix' | 'auto';

export interface RemotePathQuery {
  dirPath: string;
  prefix: string;
  sep: '/' | '\\';
  style: 'windows' | 'tilde' | 'posix' | 'relative';
}

export function resolveRemotePathSyntax(
  target: { kind: 'ssh' } | { kind: 'device'; platform?: string | null } | null,
): RemotePathSyntax {
  if (!target) return 'auto';
  if (target.kind === 'ssh') return 'posix';
  return target.platform === 'darwin' || target.platform === 'linux' ? 'posix' : 'auto';
}

export function parseRemotePathQuery(
  rawInput: string,
  syntax: RemotePathSyntax = 'auto',
): RemotePathQuery | null {
  const trimmed = rawInput.trimStart();
  if (!trimmed) return null;

  if (syntax !== 'posix') {
    const winDrive = /^([A-Za-z]:)([\\/])?(.*)$/.exec(trimmed);
    if (winDrive) {
      const [, drive, firstSep, rest] = winDrive;
      if (!firstSep) {
        return {
          dirPath: `${drive}\\`,
          prefix: rest,
          sep: '\\',
          style: 'windows',
        };
      }
      const lastSep = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
      const sep = trimmed[lastSep] === '/' ? '/' : '\\';
      if (lastSep === 2) {
        return {
          dirPath: trimmed.slice(0, 3),
          prefix: trimmed.slice(3),
          sep,
          style: 'windows',
        };
      }
      return {
        dirPath: trimmed.slice(0, lastSep),
        prefix: trimmed.slice(lastSep + 1),
        sep,
        style: 'windows',
      };
    }

    if (trimmed.startsWith('\\\\')) {
      const withoutPrefix = trimmed.slice(2);
      const firstSep = withoutPrefix.search(/[\\/]/);
      if (firstSep <= 0) return null;
      const shareStart = firstSep + 1;
      if (shareStart >= withoutPrefix.length) return null;
      const secondSepRel = withoutPrefix.slice(shareStart).search(/[\\/]/);
      if (secondSepRel === 0) return null;
      if (secondSepRel === -1) {
        return {
          dirPath: trimmed,
          prefix: '',
          sep: '\\',
          style: 'windows',
        };
      }
      const lastSep = Math.max(trimmed.lastIndexOf('\\'), trimmed.lastIndexOf('/'));
      const sep = trimmed[lastSep] === '/' ? '/' : '\\';
      return {
        dirPath: trimmed.slice(0, lastSep),
        prefix: trimmed.slice(lastSep + 1),
        sep,
        style: 'windows',
      };
    }
  }

  if (trimmed === '~') {
    return { dirPath: '~', prefix: '', sep: '/', style: 'tilde' };
  }

  if (trimmed.startsWith('~/') || (syntax !== 'posix' && trimmed.startsWith('~\\'))) {
    const sep = trimmed[1] === '\\' ? '\\' : '/';
    const lastSep = syntax === 'posix'
      ? trimmed.lastIndexOf('/')
      : Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
    if (lastSep === 1) {
      return {
        dirPath: '~',
        prefix: trimmed.slice(2),
        sep,
        style: 'tilde',
      };
    }
    return {
      dirPath: trimmed.slice(0, lastSep),
      prefix: trimmed.slice(lastSep + 1),
      sep: trimmed[lastSep] === '\\' ? '\\' : '/',
      style: 'tilde',
    };
  }

  if (trimmed.startsWith('~')) {
    return null;
  }

  if (trimmed.startsWith('/')) {
    const lastSep = trimmed.lastIndexOf('/');
    if (lastSep === 0) {
      return {
        dirPath: '/',
        prefix: trimmed.slice(1),
        sep: '/',
        style: 'posix',
      };
    }
    return {
      dirPath: trimmed.slice(0, lastSep),
      prefix: trimmed.slice(lastSep + 1),
      sep: '/',
      style: 'posix',
    };
  }

  const lastSep = syntax === 'posix'
    ? trimmed.lastIndexOf('/')
    : Math.max(trimmed.lastIndexOf('/'), trimmed.lastIndexOf('\\'));
  if (lastSep === -1) {
    return {
      dirPath: '~',
      prefix: trimmed,
      sep: '/',
      style: 'relative',
    };
  }
  const sep = trimmed[lastSep] === '\\' ? '\\' : '/';
  return {
    dirPath: `~${sep}${trimmed.slice(0, lastSep)}`,
    prefix: trimmed.slice(lastSep + 1),
    sep,
    style: 'relative',
  };
}

export function filterAutocompleteEntries(
  entries: readonly BrowseEntry[],
  prefix: string,
  options: {
    restrictedRoot: string | null;
    listedSymlinks: readonly string[];
    withinProject: (root: string | null, path: string) => boolean;
    traversesListedSymlink: (links: readonly string[], path: string) => boolean;
  },
): BrowseEntry[] {
  const showHidden = prefix.startsWith('.');
  const lowerPrefix = prefix.toLowerCase();
  const exact: BrowseEntry[] = [];
  const folded: BrowseEntry[] = [];

  for (const entry of entries) {
    if (!showHidden && entry.name.startsWith('.')) continue;
    if (options.restrictedRoot !== null) {
      if (entry.kind === 'symlink') continue;
      if (!options.withinProject(options.restrictedRoot, entry.childPath)) continue;
      if (options.traversesListedSymlink(options.listedSymlinks, entry.childPath)) continue;
    }
    if (!prefix) {
      exact.push(entry);
    } else if (entry.name.startsWith(prefix)) {
      exact.push(entry);
    } else if (entry.name.toLowerCase().startsWith(lowerPrefix)) {
      folded.push(entry);
    }
  }

  return [...exact, ...folded];
}

function isWindowsRootPath(value: string): boolean {
  return /^[A-Za-z]:(?:[\\/]|$)/.test(value) || value.startsWith('\\\\') || value.startsWith('~\\');
}

export function formatFilledAutocompletePath(
  entry: BrowseEntry,
  syntax: RemotePathSyntax = 'auto',
): string {
  if (syntax !== 'posix' && isWindowsRootPath(entry.childPath)) {
    if (entry.childPath.endsWith('\\') || entry.childPath.endsWith('/')) {
      return entry.childPath;
    }
    const sep = entry.childPath.includes('/') && !entry.childPath.includes('\\') ? '/' : '\\';
    return `${entry.childPath}${sep}`;
  }
  if (entry.childPath.endsWith('/')) {
    return entry.childPath;
  }
  return `${entry.childPath}/`;
}

export function stripSingleTrailingSlashForRestrictedPath(value: string): string {
  if (value.length > 1 && value.endsWith('/') && !value.endsWith('//')) {
    return value.slice(0, -1);
  }
  return value;
}
