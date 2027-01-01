// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { beforeEach, describe, expect, it } from 'vitest';
import * as store from '@/state/newMakerDraft';

const source = ts.createSourceFile('NewMakerDraftRoute.tsx',
  readFileSync(resolve(__dirname, '../NewMakerDraftRoute.tsx'), 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
let expression = '';
function visit(node: ts.Node) {
  if (ts.isJsxAttribute(node) && node.name.getText(source) === 'worktreeDefaults'
    && node.initializer && ts.isJsxExpression(node.initializer)) {
    expression = node.initializer.expression!.getText(source);
  }
  ts.forEachChild(node, visit);
}
visit(source);
const code = ts.transpileModule(`(${expression})`, {
  compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
}).outputText;

type Defaults = ReturnType<typeof store.resolveLocalWorktreeDefaults>;
function shown(effectiveWorkingDir: string | null, wtBaseRepo: string | null, overrides: object = {}): Defaults {
  return runInNewContext(code, {
    ...store, draft: store.getDraft(), effectiveWorkingDir, wtBaseRepo,
    isDeviceLinkDraft: false, effectiveRemoteHostId: null, wtUseMainOnce: false, ...overrides,
  });
}

beforeEach(() => {
  window.localStorage.clear();
  store.__reloadForTest();
});

describe('new task worktree defaults', () => {
  it('lets a repository root change the default and return to following it', () => {
    expect(shown('/repo/', '/repo')).toMatchObject({ mode: 'on-demand', overridden: false });
    store.setProjectWorktreePreference('/repo', false);
    shown('/repo', '/repo')!.onChange('immediate');
    expect(shown('/repo', '/repo')).toMatchObject({ mode: 'immediate', overridden: true });
    expect(store.resolveProjectWorktreeMode(store.getDraft(), '/repo')).toBe('main');
    shown('/repo', '/repo')!.onReset();
    expect(shown('/repo', '/repo')).toMatchObject({ mode: 'immediate', overridden: false });
    expect(store.resolveProjectWorktreeMode(store.getDraft(), '/repo')).toBe('immediate');
    expect(shown('C:\\Repo\\', 'c:/repo')).toBeDefined();
  });

  it.each([false, true])('does not offer the default in a repository subdirectory with an override=%s', overridden => {
    store.setWorktreePreference(true, 'on-demand');
    if (overridden) store.setProjectWorktreePreference('/repo/sub', true, 'immediate');
    const before = store.getDraft();
    expect(shown('/repo/sub', '/repo')).toBeUndefined();
    expect(store.getDraft()).toBe(before);
  });

  it.each([
    ['/repo ', '/repo ', '/repo'],
    ['/repo /', '/repo /', '/repo'],
    ['/repo', '/repo ', '/repo'],
    ['/repo ', '/repo', '/repo'],
    ['/repo\t', '/repo\t', '/repo'],
    [' /repo', ' /repo', '/repo'],
    ['/work/a\\b', '/work/a\\b', '/work/a/b'],
    ['/work/a/b', '/work/a\\b', '/work/a/b'],
    ['/repo\\', '/repo\\', '/repo'],
  ])('does not offer to reset the preference shared with another directory for %j in %j', (workingDir, baseRepo, other) => {
    store.setProjectWorktreePreference(other, true, 'immediate');
    const before = store.getDraft();
    expect(shown(workingDir, baseRepo)).toBeUndefined();
    expect(store.getDraft()).toBe(before);
  });

  it.each([
    ['/repo/', '/repo'],
    ['/my work/repo', '/my work/repo/'],
    ['C:\\Repo\\', 'c:/repo'],
    ['C:\\', 'C:/'],
    ['\\\\server\\share\\repo\\', '//server/share/repo'],
  ])('keeps the default and reset available for %j in %j', (workingDir, baseRepo) => {
    store.setProjectWorktreePreference(workingDir, false);
    expect(shown(workingDir, baseRepo)).toMatchObject({ overridden: true });
    shown(workingDir, baseRepo)!.onReset();
    expect(shown(workingDir, baseRepo)).toMatchObject({ mode: 'on-demand', overridden: false });
  });

  it('waits for the repository root before offering the default', () => {
    expect(shown('/repo/sub', null)).toBeUndefined();
    expect(shown(null, null)).toBeUndefined();
  });

  it.each([{ isDeviceLinkDraft: true }, { effectiveRemoteHostId: 'host' }, { wtUseMainOnce: true }])(
    'does not offer the local default for %o', overrides => {
      expect(shown('/repo', '/repo', overrides)).toBeUndefined();
    });
});
