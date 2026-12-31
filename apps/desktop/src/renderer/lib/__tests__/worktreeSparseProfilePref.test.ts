// @vitest-environment jsdom

import { beforeEach, describe, expect, it } from 'vitest';

import {
  readWorktreeSparseProfilePref,
  resolveEffectiveSparseProfile,
  writeWorktreeSparseProfilePref,
} from '../worktreeSparseProfilePref';

const PROFILES = [
  { id: 'docs-tools', summary: 'Docs', pathCount: 2 },
  { id: 'ugc-code', summary: 'Code', pathCount: 10 },
];

describe('worktreeSparseProfilePref', () => {
  beforeEach(() => {
    window.localStorage.clear();
  });

  it('distinguishes unset preference, explicit full workspace, and selected profile per device and repo', () => {
    expect(readWorktreeSparseProfilePref(null, '/repo/a')).toBeUndefined();

    writeWorktreeSparseProfilePref(null, '/repo/a/', 'ugc-code');
    expect(readWorktreeSparseProfilePref(null, '/repo/a')).toBe('ugc-code');
    expect(readWorktreeSparseProfilePref('remote-1', '/repo/a')).toBeUndefined();

    writeWorktreeSparseProfilePref(null, '/repo/a', null);
    expect(readWorktreeSparseProfilePref(null, '/repo/a')).toBeNull();

    writeWorktreeSparseProfilePref('remote-1', '/srv/project', 'docs-tools');
    writeWorktreeSparseProfilePref('remote-1', '/srv/project ', 'ugc-code');
    expect(readWorktreeSparseProfilePref('remote-1', '/srv/project')).toBe('docs-tools');
    expect(readWorktreeSparseProfilePref('remote-1', '/srv/project ')).toBe('ugc-code');
  });

  it('resolves effective sparse profile respecting explicit full choice, repo default, and deleted profiles', () => {
    expect(resolveEffectiveSparseProfile([], 'ugc-code', 'ugc-code')).toBeNull();
    expect(resolveEffectiveSparseProfile(PROFILES, 'docs-tools', undefined)).toBe('docs-tools');
    expect(resolveEffectiveSparseProfile(PROFILES, 'docs-tools', null)).toBeNull();
    expect(resolveEffectiveSparseProfile(PROFILES, 'docs-tools', 'ugc-code')).toBe('ugc-code');
    expect(resolveEffectiveSparseProfile(PROFILES, 'docs-tools', 'removed-profile')).toBe('docs-tools');
    expect(resolveEffectiveSparseProfile(PROFILES, undefined, 'removed-profile')).toBeNull();
  });
});
