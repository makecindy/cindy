import { describe, expect, it } from 'vitest';

import { claudeEditFolderRule, claudeEditGranted, claudeSessionEditFolders, scopeClaudeSessionPermissionSuggestions } from '../session-permission-suggestions.js';

const setMode = { type: 'setMode', mode: 'acceptEdits', destination: 'session' };
const addDirectories = (...directories: string[]) => ({ type: 'addDirectories', directories, destination: 'session' });
const editRules = (...contents: string[]) => ({
  type: 'addRules', behavior: 'allow', destination: 'session',
  rules: contents.map((ruleContent) => ({ toolName: 'Edit', ruleContent })),
});
const scope = (toolName: string, input: Record<string, unknown>, suggestions: unknown[], writableDirs: string[] = []) =>
  scopeClaudeSessionPermissionSuggestions({ toolName, input, suggestions, workingDir: '/repo', writableDirs });

describe('claudeEditFolderRule', () => {
  it.each([
    ['/repo', '//repo/**'],
    ['/repo/', '//repo/**'],
    ['/repo/app/[id]', '//repo/app/\\[id\\]/**'],
    ['/repo/a*b', '//repo/a\\*b/**'],
    ['/repo/a\\b', '//repo/a\\\\b/**'],
    ['/资料/合同 (1)', '//资料/合同 (1)/**'],
    ['C:\\Users\\me\\app', '//c/Users/me/app/**'],
    ['D:/work', '//d/work/**'],
  ])('scopes %s to exactly that folder', (dir, rule) => {
    expect(claudeEditFolderRule(dir)).toBe(rule);
  });

  it.each(['/', 'C:\\', '', 'relative/dir', '~/repo', '\\\\server\\share\\x', '//server/share', '/repo/a?b', '/repo/end ', '/repo/ start/x', '/repo/a\nb'])(
    'offers no rule for %j because it cannot be matched exactly',
    (dir) => { expect(claudeEditFolderRule(dir)).toBeNull(); },
  );
});

describe('scopeClaudeSessionPermissionSuggestions', () => {
  it.each([
    ['Write', { file_path: '/repo/src/a.ts' }],
    ['Edit', { file_path: 'src/a.ts' }],
    ['NotebookEdit', { notebook_path: '/repo/a.ipynb' }],
  ])('turns a %s mode switch into a rule for the working folder', (toolName, input) => {
    expect(scope(toolName, input, [setMode])).toEqual([editRules('//repo/**')]);
  });

  it('uses the writable folder that holds the file', () => {
    expect(scope('Write', { file_path: '/shared/x/a.ts' }, [setMode], ['/shared'])).toEqual([editRules('//shared/**')]);
  });

  it('falls back to the parent folder for a file in no writable folder', () => {
    expect(scope('Write', { file_path: '/readonly/docs/a.md' }, [setMode])).toEqual([editRules('//readonly/docs/**')]);
    expect(scope('Write', { file_path: '/repo-other/a.md' }, [setMode])).toEqual([editRules('//repo-other/**')]);
  });

  it('keeps every spelling of an outside folder', () => {
    expect(scope('Write', { file_path: '/link/a.ts' }, [setMode, addDirectories('/link', '/real')]))
      .toEqual([editRules('//link/**', '//real/**')]);
    expect(scope('Write', { file_path: '/link/a.ts' }, [addDirectories('/link')])).toEqual([editRules('//link/**')]);
  });

  it('reports an unexpected real path failure once and stays quiet for a missing folder', () => {
    const failures: string[] = [];
    const resolve = (workingDir: string) => scopeClaudeSessionPermissionSuggestions({
      toolName: 'Write', input: { file_path: `${workingDir}/a.ts` }, suggestions: [setMode], workingDir, writableDirs: [],
      resolveRealPaths: true, onRealPathFailure: (code) => failures.push(code),
    });
    expect(resolve('/cindy-missing-folder')).toEqual([editRules('//cindy-missing-folder/**')]);
    expect(failures).toEqual([]);
    expect(resolve('/repo\0')).toEqual([editRules('//repo\0/**')]);
    expect(failures).toEqual(['ERR_INVALID_ARG_VALUE']);
  });

  it('withdraws the grant when any folder cannot be scoped', () => {
    expect(scope('Write', { file_path: '/a.ts' }, [setMode, addDirectories('/')])).toEqual([]);
    expect(scope('Write', { file_path: '/link/a.ts' }, [setMode, addDirectories('/link', '/real?')])).toEqual([]);
    expect(scope('Write', {}, [setMode])).toEqual([]);
  });

  it('keeps command rules and outside folders but not the mode switch', () => {
    const rule = { type: 'addRules', behavior: 'allow', destination: 'localSettings', rules: [{ toolName: 'Bash', ruleContent: 'rm x' }] };
    expect(scope('Bash', { command: 'rm x' }, [rule, addDirectories('/repo'), setMode])).toEqual([rule]);
    expect(scope('Bash', { command: 'rm x' }, [rule, addDirectories('/repo/sub', '/other'), setMode]))
      .toEqual([rule, addDirectories('/other')]);
  });

  it('leaves suggestions without a mode switch or folder untouched', () => {
    const suggestions = [{ type: 'addRules', behavior: 'allow', rules: [{ toolName: 'mcp__docs__read' }] }];
    expect(scope('mcp__docs__read', {}, suggestions)).toEqual(suggestions);
    expect(scopeClaudeSessionPermissionSuggestions({ toolName: 'Write', input: {}, suggestions: undefined, workingDir: '/repo', writableDirs: [] })).toBeUndefined();
  });
});

describe('claudeSessionEditFolders', () => {
  it('reads the folders of session-scoped Edit rules', () => {
    expect(claudeSessionEditFolders([editRules('//repo/**', '//shared/app/**')])).toEqual(['/repo', '/shared/app']);
  });

  it.each([
    ['a saved setting', { ...editRules('//repo/**'), destination: 'userSettings' }],
    ['a command rule', { type: 'addRules', behavior: 'allow', destination: 'session', rules: [{ toolName: 'Bash', ruleContent: '//repo/**' }] }],
    ['a reject rule', { ...editRules('//repo/**'), behavior: 'deny' }],
    ['a mode switch', setMode],
    ['a directory grant', addDirectories('/repo')],
  ])('ignores %s', (_label, update) => {
    expect(claudeSessionEditFolders([update])).toEqual([]);
  });
});

describe('claudeEditGranted', () => {
  it('matches file-edit targets inside a granted folder and leaves siblings out', () => {
    const folders = ['/repo'];
    expect(claudeEditGranted('Write', folders, { file_path: '/repo/a.ts' })).toBe(true);
    expect(claudeEditGranted('Edit', folders, { file_path: '/repo/src/b.ts' })).toBe(true);
    expect(claudeEditGranted('NotebookEdit', folders, { notebook_path: '/repo/n.ipynb' })).toBe(true);
    expect(claudeEditGranted('Write', folders, { file_path: '/repo-other/a.ts' })).toBe(false);
    expect(claudeEditGranted('Write', folders, { file_path: '/repo/../other/a.ts' })).toBe(false);
    expect(claudeEditGranted('Write', folders, {})).toBe(false);
  });

  it('applies only to file-edit tools', () => {
    expect(claudeEditGranted('Bash', ['/repo'], { file_path: '/repo/a.ts' })).toBe(false);
    expect(claudeEditGranted('Read', ['/repo'], { file_path: '/repo/a.ts' })).toBe(false);
  });
});
