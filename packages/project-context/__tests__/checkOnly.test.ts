import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import { makeAdapter } from '../src/adapters/factory.js';
import { runRefresh } from '../src/commands/refresh.js';
import { loadConfig, resolvePaths } from '../src/config.js';
import { getDiff, getDiffText } from '../src/git.js';
import { makeFrontmatter, readKnowledgeFile, writeKnowledgeFile } from '../src/knowledge.js';
import { rebuildManifestFromDisk, writeManifest } from '../src/manifest.js';

const commands = ['update', 'refresh'] as const;

function setupKnowledgeRepo(t: TestContext) {
  const cwd = realpathSync(mkdtempSync(path.join(tmpdir(), 'pctx-check-only-')));
  t.after(() => rmSync(cwd, { recursive: true, force: true }));
  const globalConfig = path.join(cwd, 'empty.gitconfig');
  writeFileSync(globalConfig, '');
  const env = {
    ...Object.fromEntries(Object.entries(process.env).filter(([key]) => !key.startsWith('GIT_'))),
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
  writeKnowledgeFile(
    path.join(paths.modulesDir, 'math.md'),
    makeFrontmatter({
      id: 'math',
      type: 'module',
      covers: ['math.ts'],
      head: git('rev-parse', 'HEAD'),
    }),
    '# Math\n',
  );
  writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
  writeFileSync(path.join(cwd, 'math.ts'), 'export const answer = 42;\n');
  git('add', '--', 'math.ts');
  git('commit', '--quiet', '-m', 'Update math');

  const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url));
  const run = (command: (typeof commands)[number], ...args: string[]) =>
    spawnSync(
      process.execPath,
      [
        '--import',
        import.meta.resolve('tsx'),
        cli,
        command,
        ...(command === 'refresh' ? ['--all'] : []),
        ...args,
      ],
      { cwd, env, encoding: 'utf8', timeout: 15_000 },
    );
  return { cwd, paths, run, git };
}

test('update --check-only matches both modules of a rename and reads each side of the diff', async (t) => {
  const { cwd, paths, git, run } = setupKnowledgeRepo(t);
  const base = git('rev-parse', 'HEAD');
  mkdirSync(path.join(cwd, 'lib'));
  const dest = 'lib/new math.ts';
  git('mv', 'math.ts', dest);
  git('commit', '--quiet', '-m', 'Move math into lib');
  writeKnowledgeFile(
    path.join(paths.modulesDir, 'lib.md'),
    makeFrontmatter({ id: 'lib', type: 'module', covers: ['lib/**'], head: base }),
    '# Lib\n',
  );
  writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));

  const preview = run('update', '--check-only', '--since', base);
  assert.equal(preview.status, 0, preview.stderr);
  assert.match(preview.stdout, /~ math/);
  assert.match(preview.stdout, /~ lib/);
  const diff = await getDiff(cwd, base);
  assert.deepEqual(diff.files.sort(), [dest, 'math.ts']);
  for (const file of diff.files) {
    assert.match(await getDiffText(cwd, base, 'HEAD', [file]), /export const answer/);
  }
});

test('an edited rename counts removed and added lines once across the two paths', async (t) => {
  const { cwd, git } = setupKnowledgeRepo(t);
  const shared = 'export const answer = 42;\nexport const pi = 3.14;\n';
  writeFileSync(path.join(cwd, 'math.ts'), shared + 'old\n');
  git('commit', '--quiet', '-am', 'Add shared lines');
  const base = git('rev-parse', 'HEAD');
  git('mv', 'math.ts', 'new.ts');
  writeFileSync(path.join(cwd, 'new.ts'), shared + 'new\nextra\n');
  git('commit', '--quiet', '-am', 'Move and edit');
  const diff = await getDiff(cwd, base);
  assert.equal(diff.insertions, 2);
  assert.equal(diff.deletions, 1);
  assert.deepEqual(diff.fileStats, [
    { file: 'math.ts', insertions: 0, deletions: 1 },
    { file: 'new.ts', insertions: 2, deletions: 0 },
  ]);
});

test('diff keeps binary paths and counts edits without quoting Unicode paths', async (t) => {
  const { cwd, git } = setupKnowledgeRepo(t);
  const base = git('rev-parse', 'HEAD');
  writeFileSync(path.join(cwd, '图.bin'), Buffer.from([0, 1]));
  writeFileSync(path.join(cwd, '文.ts'), 'one\ntwo\n');
  git('add', '--', '图.bin', '文.ts');
  git('commit', '--quiet', '-m', 'Add binary and text');
  const diff = await getDiff(cwd, base);
  assert.deepEqual(diff.files.sort(), ['图.bin', '文.ts']);
  assert.deepEqual(diff.fileStats, [{ file: '文.ts', insertions: 2, deletions: 0 }]);
  assert.equal(diff.insertions, 2);
  assert.equal(diff.deletions, 0);
});

function mtime(file: string): bigint {
  return statSync(file, { bigint: true }).mtimeNs;
}

function knowledgeFiles(context: string) {
  return ['config.yaml', 'manifest.yaml', 'modules/math.md', 'TOC.md'].map((name) => {
    const file = path.join(context, name);
    return existsSync(file) ? { content: readFileSync(file), mtime: mtime(file) } : null;
  });
}

for (const legacy of [false, true]) {
  for (const command of commands) {
    test(`${command} --check-only leaves the ${legacy ? 'legacy' : 'current'} knowledge tree untouched`, (t) => {
      const { cwd, run } = setupKnowledgeRepo(t);
      const legacyRoot = path.join(cwd, '.xdmaker');
      const currentRoot = path.join(cwd, '.cindy');
      if (legacy) renameSync(currentRoot, legacyRoot);
      const context = path.join(legacy ? legacyRoot : currentRoot, 'project-knowledge');
      const lockPath = path.join(context, '.lock');

      const preview = () => {
        const result = run(command, '--check-only');
        assert.ifError(result.error);
        assert.equal(result.status, 0, result.stderr);
        return result.stdout;
      };
      const assertReadOnlyPreview = () => {
        utimesSync(context, 1_600_000_000, 1_600_000_000);
        const before = { mtime: mtime(context), files: knowledgeFiles(context) };
        assert.match(preview(), /math/);
        assert.equal(existsSync(currentRoot), !legacy);
        assert.equal(existsSync(legacyRoot), legacy);
        assert.equal(existsSync(lockPath), false);
        assert.deepEqual({ mtime: mtime(context), files: knowledgeFiles(context) }, before);
      };
      assertReadOnlyPreview();

      writeFileSync(lockPath, 'held by writer');
      const heldMtime = mtime(context);
      assert.match(preview(), /lock held/);
      assert.equal(readFileSync(lockPath, 'utf8'), 'held by writer');
      assert.equal(mtime(context), heldMtime);

      rmSync(lockPath);
      for (const agent of ['custom', 'openai']) {
        writeFileSync(path.join(context, 'config.yaml'), `agent: ${agent}\n`);
        assertReadOnlyPreview();
      }
    });
  }
}

for (const command of commands) {
  for (const agent of ['openai', 'custom']) {
    test(`${command} rejects agent ${agent} without writing knowledge or leaving a lock`, (t) => {
      const { paths, run } = setupKnowledgeRepo(t);
      writeFileSync(paths.configPath, `agent: ${agent}\n`);
      const before = knowledgeFiles(paths.contextDir);

      const result = run(command);

      assert.ifError(result.error);
      assert.deepEqual(
        {
          status: result.status,
          namedAgent: result.stderr.includes(`agent "${agent}"`),
          reportedUpdate: /updated: [1-9]\d*/.test(result.stdout),
          changedKnowledge: !isDeepStrictEqual(knowledgeFiles(paths.contextDir), before),
          leftLock: existsSync(paths.lockPath),
        },
        {
          status: 1,
          namedAgent: true,
          reportedUpdate: false,
          changedKnowledge: false,
          leftLock: false,
        },
        `${result.stdout}\n${result.stderr}`,
      );
    });
  }
}

function useStubAdapter(cwd: string, configPath: string) {
  const stub = 'claude-stub.cjs';
  writeFileSync(
    path.join(cwd, stub),
    "#!/usr/bin/env node\nprocess.stdin.resume();\nprocess.stdin.on('end', () => console.log('# Updated Math'));\n",
    { mode: 0o755 },
  );
  const adapterCommand = process.platform === 'win32' ? `node ${stub}` : `./${stub}`;
  writeFileSync(
    configPath,
    `agent: claude-code\nagent_options:\n  command: ${adapterCommand}\n`,
  );
}

function setupMissingBaseline(t: TestContext) {
  const repo = setupKnowledgeRepo(t);
  const { paths } = repo;
  const missing = path.join(paths.modulesDir, 'missing.md');
  const alreadyStale = path.join(paths.modulesDir, 'older.md');
  const head = 'dead'.repeat(10);
  writeKnowledgeFile(
    missing,
    makeFrontmatter({ id: 'missing', type: 'module', covers: ['missing.ts'], head }),
    '# Missing\n',
  );
  const older = {
    ...makeFrontmatter({ id: 'older', type: 'module', covers: ['older.ts'], head }),
    stale: true,
    stale_reason: 'previous rewrite failed',
  };
  writeKnowledgeFile(alreadyStale, older, '# Older\n');
  writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
  return { ...repo, missing, alreadyStale, older };
}

test('update marks an unavailable baseline stale and still updates other modules', (t) => {
  const { cwd, paths, run, git, missing, alreadyStale, older } = setupMissingBaseline(t);
  useStubAdapter(cwd, paths.configPath);
  const result = run('update');
  assert.equal(result.status, 0, result.stderr);
  const head = git('rev-parse', 'HEAD');
  const { frontmatter, body } = readKnowledgeFile(missing);
  assert.equal(frontmatter.stale, true);
  assert.match(frontmatter.stale_reason ?? '', /deaddea/);
  assert.equal(frontmatter.last_synced_commit, head);
  assert.equal(body, '# Missing\n');
  assert.deepEqual(readKnowledgeFile(alreadyStale).frontmatter, { ...older, last_synced_commit: head });
  const math = readKnowledgeFile(path.join(paths.modulesDir, 'math.md'));
  assert.match(math.body, /# Updated Math/);
  assert.equal(math.frontmatter.last_synced_commit, head);
  assert.equal(math.frontmatter.stale, false);
});

test('update --check-only reports an unavailable baseline without writing files', (t) => {
  const { paths, run, missing, alreadyStale } = setupMissingBaseline(t);
  const snapshot = () => ({
    files: knowledgeFiles(paths.contextDir),
    extra: [missing, alreadyStale].map(file => [readFileSync(file), mtime(file)]),
    dirs: [paths.contextDir, paths.modulesDir].map(mtime),
  });
  const before = snapshot();
  const result = run('update', '--check-only');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stdout, /s missing/);
  assert.match(result.stdout, /s older/);
  assert.match(result.stdout, /~ math/);
  assert.deepEqual(snapshot(), before);
});

for (const command of commands) {
  test(`${command} writes knowledge with the claude-code adapter`, (t) => {
    const { cwd, paths, run } = setupKnowledgeRepo(t);
    useStubAdapter(cwd, paths.configPath);

    const result = run(command);

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, command === 'update' ? /updated: 1/ : /refreshed: 1/);
    assert.match(readFileSync(path.join(paths.modulesDir, 'math.md'), 'utf8'), /# Updated Math/);
    assert.equal(existsSync(paths.lockPath), false);
  });
}

const earlyExits = [
  { code: 3, reason: /claude-code adapter: exit 3/ },
  { code: 0, reason: /claude-code adapter: exited before reading the full prompt/ },
];
for (const command of commands) {
  for (const { code, reason } of earlyExits) {
    test(`${command} keeps the knowledge when claude-code exits ${code} before reading a large prompt`, (t) => {
      const { cwd, paths, run } = setupKnowledgeRepo(t);
      const stub = 'claude-stub.cjs';
      writeFileSync(
        path.join(cwd, stub),
        `#!/usr/bin/env node\nrequire('node:fs').writeSync(2, 'Not logged in');\nprocess.exit(${code});\n`,
        { mode: 0o755 },
      );
      writeFileSync(
        paths.configPath,
        `agent: claude-code\nagent_options:\n  command: ${process.platform === 'win32' ? `node ${stub}` : `./${stub}`}\n`,
      );
      const file = path.join(paths.modulesDir, 'math.md');
      writeFileSync(file, `${readFileSync(file, 'utf8')}\n${'x'.repeat(4 * 1024 * 1024)}\n`);
      const { body } = readKnowledgeFile(file);

      const result = run(command);

      assert.ifError(result.error);
      assert.match(result.stdout, command === 'update' ? /staled: 1/ : /failed: 1/, result.stderr);
      assert.match(result.stdout + result.stderr, reason);
      if (command === 'update' && code !== 0) assert.match(result.stderr, /Not logged in/);
      const knowledge = readKnowledgeFile(file);
      assert.match(knowledge.frontmatter.stale_reason ?? '', reason);
      assert.ok(knowledge.body === body, 'knowledge body changed');
      assert.equal(existsSync(paths.lockPath), false);
    });
  }
}

for (const command of commands) {
  test(`${command} keeps the knowledge when claude-code exits without output`, (t) => {
    const { cwd, paths, run } = setupKnowledgeRepo(t);
    const stub = 'claude-stub.cjs';
    writeFileSync(path.join(cwd, stub), '#!/usr/bin/env node\nprocess.exit(0);\n', {
      mode: 0o755,
    });
    const adapterCommand = process.platform === 'win32' ? `node ${stub}` : `./${stub}`;
    writeFileSync(
      paths.configPath,
      `agent: claude-code\nagent_options:\n  command: ${adapterCommand}\n`,
    );
    const file = path.join(paths.modulesDir, 'math.md');
    const { body, frontmatter } = readKnowledgeFile(file);
    if (command === 'refresh') {
      writeKnowledgeFile(file, { ...frontmatter, stale: true, stale_reason: 'Out of date' }, body);
      writeManifest(paths.manifestPath, rebuildManifestFromDisk(paths));
    }

    const result = run(command);

    assert.ifError(result.error);
    assert.equal(result.status, 0, result.stderr);
    const knowledge = readKnowledgeFile(file);
    assert.equal(knowledge.body, body);
    assert.equal(knowledge.frontmatter.stale, true);
    assert.match(knowledge.frontmatter.stale_reason ?? '', /claude-code adapter: no output/);
    assert.match(result.stdout, command === 'update' ? /staled: 1/ : /failed: 1/);
    assert.equal(existsSync(paths.lockPath), false);
  });
}

test('refresh releases its lock when initial logging throws', async (t) => {
  const { cwd, paths } = setupKnowledgeRepo(t);
  const error = new Error('refresh logging failed');
  let lockHeld = false;
  const log = t.mock.method(console, 'log', () => {
    lockHeld = existsSync(paths.lockPath);
    throw error;
  });

  try {
    await assert.rejects(runRefresh({ cwd, all: true }), error);
  } finally {
    log.mock.restore();
  }

  assert.equal(lockHeld, true);
  assert.equal(
    existsSync(paths.lockPath),
    false,
    'refresh must remove its lock after setup throws',
  );
});

for (const { yaml, kind } of [
  { yaml: '{ toString: invalid }', kind: 'object' },
  { yaml: '[{ toString: invalid }]', kind: 'array' },
]) {
  test(`makeAdapter reports the agent field for a malformed YAML ${kind}`, (t) => {
    const { paths } = setupKnowledgeRepo(t);
    writeFileSync(paths.configPath, `agent: ${yaml}\n`);

    assert.throws(() => makeAdapter(loadConfig(paths.configPath)), {
      message: `Unknown agent "[${kind}]". Use "claude-code".`,
    });
  });
}
