import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { commitExists } from '../src/git.js';
import { resolvePaths } from '../src/config.js';
import { makeFrontmatter, writeKnowledgeFile } from '../src/knowledge.js';
import { rebuildManifestFromDisk, writeManifest } from '../src/manifest.js';
import { runUpdate } from '../src/commands/update.js';
for (const mode of [
  'new-first',
  'old-first',
  'explicit',
  'later',
  'synced',
  'explicit-head',
])
  test('update respects module baselines: ' + mode, async (t) => {
    const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'pctx-update-')));
    t.after(() => rmSync(cwd, { recursive: true, force: true }));
    const globalConfig = path.join(cwd, 'empty.gitconfig');
    writeFileSync(globalConfig, '');
    const env = {
      PATH: process.env.PATH,
      SystemRoot: process.env.SystemRoot,
      HOME: cwd,
      TMPDIR: cwd,
      TEMP: cwd,
      TMP: cwd,
      GIT_CONFIG_GLOBAL: globalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_ALLOW_PROTOCOL: 'file',
    };
    const git = (...args: string[]) =>
      execFileSync('git', args, { cwd, env, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('config', '--local', 'user.name', 'Project Context Test');
    git('config', '--local', 'user.email', 'pctx@example.invalid');
    git('commit', '--quiet', '--allow-empty', '-m', 'Baseline');

    const paths = resolvePaths(cwd);
    const modulePath = path.join(paths.modulesDir, 'math.md');
    const base = git('rev-parse', 'HEAD');
    const change = (f: string) => {
      writeFileSync(path.join(cwd, f), 'export default 1');
      git('add', f);
      git('commit', '-qm', f);
    };
    change('math.ts');
    const first = git('rev-parse', 'HEAD');
    writeKnowledgeFile(
      modulePath,
      makeFrontmatter({
        id: 'math',
        type: 'module',
        covers: ['math.ts'],
        head: mode === 'synced' ? first : base,
      }),
      'old',
    );
    const id = mode === 'old-first' ? 'zoo' : 'aaa';
    writeKnowledgeFile(
      path.join(paths.modulesDir, id + '.md'),
      makeFrontmatter({ id, type: 'module', covers: ['aaa.ts'], head: first }),
      'new',
    );
    writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
    if (mode === 'later') change('aaa.ts');
    const result = await runUpdate({
      cwd,
      checkOnly: true,
      since:
        mode === 'explicit'
          ? base
          : mode === 'explicit-head'
            ? first
            : undefined,
    });
    if (mode === 'synced' || mode === 'explicit-head') {
      assert.equal(result.skippedNoChange, true);
      assert.deepEqual(result.updated, []);
      return;
    }
    assert.equal(result.skippedNoChange, false);
    assert.deepEqual(
      result.updated.sort(),
      mode === 'later' ? [id, 'math'] : ['math'],
    );
  });

test('commitExists reads the global Git configuration from HOME', async (t) => {
  const home = realpathSync(mkdtempSync(path.join(tmpdir(), 'pctx-home-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const git = (...args: string[]) =>
    execFileSync('git', args, { cwd: home, encoding: 'utf8' }).trim();
  const trace = path.join(home, 'trace.jsonl');
  const overrides = {
    HOME: home,
    GIT_CONFIG_GLOBAL: undefined,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_TRACE2_EVENT: undefined,
    GIT_TRACE2_CONFIG_PARAMS: undefined,
  };
  for (const [name, value] of Object.entries(overrides)) {
    const previous = process.env[name];
    t.after(() => {
      if (previous === undefined) delete process.env[name];
      else process.env[name] = previous;
    });
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  writeFileSync(
    path.join(home, '.gitconfig'),
    '[trace2]\n  eventTarget = ' + JSON.stringify(trace) +
      '\n  configParams = projectcontext.probe\n[projectcontext]\n  probe = from-home\n',
  );
  git('init', '--quiet');
  git('-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    'commit', '--allow-empty', '--quiet', '-m', 'Baseline');
  const head = git('rev-parse', 'HEAD');
  writeFileSync(trace, '');
  assert.equal(await commitExists(home, head), true);
  const events = readFileSync(trace, 'utf8').split('\n').filter(Boolean).map(line => JSON.parse(line));
  assert.ok(events.some(e => e.event === 'def_param' &&
    e.param === 'projectcontext.probe' && e.value === 'from-home'));
});
