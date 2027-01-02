import { describe, expect, it } from 'vitest';
import {
  filterAutocompleteEntries,
  formatFilledAutocompletePath,
  parseRemotePathQuery,
  stripSingleTrailingSlashForRestrictedPath,
} from '../remotePathAutocomplete';
import type { BrowseEntry } from '../remoteBrowseAdapters';

function withinProject(root: string | null, p: string) {
  if (!root || (p !== root && !p.startsWith(root + '/'))) return false;
  return p.slice(1).split('/').every((part) => part && part !== '.' && part !== '..');
}

function traversesListedSymlink(links: readonly string[], p: string) {
  return links.some((link) => p === link || p.startsWith(link + '/'));
}

describe('parseRemotePathQuery', () => {
  it('parses POSIX, tilde, Windows drive, UNC, and relative paths', () => {
    expect(parseRemotePathQuery('')).toBeNull();
    expect(parseRemotePathQuery('   ')).toBeNull();
    expect(parseRemotePathQuery('~other')).toBeNull();
    expect(parseRemotePathQuery('\\\\server')).toBeNull();

    expect(parseRemotePathQuery('/')).toEqual({ dirPath: '/', prefix: '', sep: '/', style: 'posix' });
    expect(parseRemotePathQuery('/srv/my')).toEqual({ dirPath: '/srv', prefix: 'my', sep: '/', style: 'posix' });
    expect(parseRemotePathQuery('/srv/')).toEqual({ dirPath: '/srv', prefix: '', sep: '/', style: 'posix' });

    expect(parseRemotePathQuery('~')).toEqual({ dirPath: '~', prefix: '', sep: '/', style: 'tilde' });
    expect(parseRemotePathQuery('~/')).toEqual({ dirPath: '~', prefix: '', sep: '/', style: 'tilde' });
    expect(parseRemotePathQuery('~/pr')).toEqual({ dirPath: '~', prefix: 'pr', sep: '/', style: 'tilde' });
    expect(parseRemotePathQuery('~/projects/ci')).toEqual({ dirPath: '~/projects', prefix: 'ci', sep: '/', style: 'tilde' });
    expect(parseRemotePathQuery('~\\code\\ci')).toEqual({ dirPath: '~\\code', prefix: 'ci', sep: '\\', style: 'tilde' });

    expect(parseRemotePathQuery('C:')).toEqual({ dirPath: 'C:\\', prefix: '', sep: '\\', style: 'windows' });
    expect(parseRemotePathQuery('C:\\')).toEqual({ dirPath: 'C:\\', prefix: '', sep: '\\', style: 'windows' });
    expect(parseRemotePathQuery('C:\\Us')).toEqual({ dirPath: 'C:\\', prefix: 'Us', sep: '\\', style: 'windows' });
    expect(parseRemotePathQuery('C:\\Users\\da')).toEqual({ dirPath: 'C:\\Users', prefix: 'da', sep: '\\', style: 'windows' });
    expect(parseRemotePathQuery('D:/work/ap')).toEqual({ dirPath: 'D:/work', prefix: 'ap', sep: '/', style: 'windows' });
    expect(parseRemotePathQuery('\\\\nas\\share')).toEqual({ dirPath: '\\\\nas\\share', prefix: '', sep: '\\', style: 'windows' });
    expect(parseRemotePathQuery('\\\\nas\\share/')).toEqual({ dirPath: '\\\\nas\\share', prefix: '', sep: '/', style: 'windows' });
    expect(parseRemotePathQuery('\\\\nas\\share/app')).toEqual({ dirPath: '\\\\nas\\share', prefix: 'app', sep: '/', style: 'windows' });
    expect(parseRemotePathQuery('\\\\nas\\share\\app')).toEqual({ dirPath: '\\\\nas\\share', prefix: 'app', sep: '\\', style: 'windows' });

    expect(parseRemotePathQuery('proj/app')).toEqual({ dirPath: '~/proj', prefix: 'app', sep: '/', style: 'relative' });
  });
});

describe('filterAutocompleteEntries', () => {
  const entries: BrowseEntry[] = [
    { name: '.git', kind: 'dir', childPath: '/saved/.git' },
    { name: 'App', kind: 'dir', childPath: '/saved/App' },
    { name: 'alpha', kind: 'dir', childPath: '/saved/alpha' },
    { name: 'link', kind: 'symlink', childPath: '/saved/link' },
    { name: 'escape', kind: 'dir', childPath: '/other/escape' },
  ];

  it('hides dot-directories unless prefix starts with a dot and orders exact case before folded', () => {
    const unrestricted = {
      restrictedRoot: null,
      listedSymlinks: [],
      withinProject,
      traversesListedSymlink,
    };
    expect(filterAutocompleteEntries(entries, '', unrestricted).map((e) => e.name)).toEqual([
      'App',
      'alpha',
      'link',
      'escape',
    ]);
    expect(filterAutocompleteEntries(entries, '.', unrestricted).map((e) => e.name)).toEqual(['.git']);
    expect(filterAutocompleteEntries(entries, 'a', unrestricted).map((e) => e.name)).toEqual(['alpha', 'App']);
  });

  it('enforces restricted root and excludes symlinks when selectProject is active', () => {
    const restricted = {
      restrictedRoot: '/saved',
      listedSymlinks: ['/saved/link'],
      withinProject,
      traversesListedSymlink,
    };
    expect(filterAutocompleteEntries(entries, '', restricted).map((e) => e.name)).toEqual(['App', 'alpha']);
  });
});

describe('formatFilledAutocompletePath and restricted trailing slash normalization', () => {
  it('appends the platform-matching separator and normalizes single trailing slash only', () => {
    expect(formatFilledAutocompletePath({ name: 'cindy', kind: 'dir', childPath: '/home/u/cindy' })).toBe('/home/u/cindy/');
    expect(formatFilledAutocompletePath({ name: 'a\\b', kind: 'dir', childPath: '/srv/a\\b' })).toBe('/srv/a\\b/');
    expect(formatFilledAutocompletePath({ name: 'a\\', kind: 'dir', childPath: '/srv/a\\' })).toBe('/srv/a\\/');
    expect(formatFilledAutocompletePath({ name: 'cindy', kind: 'dir', childPath: 'C:\\Users\\u\\cindy' })).toBe('C:\\Users\\u\\cindy\\');
    expect(formatFilledAutocompletePath({ name: 'app', kind: 'dir', childPath: 'D:/work/app' })).toBe('D:/work/app/');
    expect(formatFilledAutocompletePath({ name: 'share', kind: 'dir', childPath: '\\\\nas\\share' })).toBe('\\\\nas\\share\\');
    expect(parseRemotePathQuery('/srv/a\\b/')).toEqual({ dirPath: '/srv/a\\b', prefix: '', sep: '/', style: 'posix' });
    expect(parseRemotePathQuery('/srv/a\\/')).toEqual({ dirPath: '/srv/a\\', prefix: '', sep: '/', style: 'posix' });
    expect(parseRemotePathQuery('~/Documents\\Pro')).toEqual({ dirPath: '~/Documents', prefix: 'Pro', sep: '\\', style: 'tilde' });
    expect(stripSingleTrailingSlashForRestrictedPath('/saved/src/')).toBe('/saved/src');
    expect(stripSingleTrailingSlashForRestrictedPath('/saved/src//')).toBe('/saved/src//');
    expect(stripSingleTrailingSlashForRestrictedPath('/')).toBe('/');
  });
});
