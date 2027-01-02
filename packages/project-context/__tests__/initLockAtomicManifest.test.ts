import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import fs, {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test, type TestContext } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { runInit } from '../src/commands/init.js';
import { resolvePaths } from '../src/config.js';
import { makeFrontmatter, readKnowledgeFile, writeKnowledgeFile } from '../src/knowledge.js';
import { readManifest, writeManifest } from '../src/manifest.js';
import { writeToc } from '../src/toc.js';

function createGitRepo(t: TestContext, options: { commit?: boolean; modules?: string[] } = {}) {
  const cwd = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'pctx-init-atomic-')));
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
  if (options.modules && options.modules.length > 0) {
    writeFileSync(path.join(cwd, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
    for (const mod of options.modules) {
      const dir = path.join(cwd, 'packages', mod);
      mkdirSync(dir, { recursive: true });
      writeFileSync(path.join(dir, 'index.ts'), `export const name = '${mod}';\n`);
    }
  }
  if (options.commit !== false) {
    git('add', '--all');
    git('commit', '--quiet', '--allow-empty', '-m', 'Baseline');
  }
  return { cwd, git };
}

test('writeManifest preserves bytes on ENOSPC/EIO without tmp residue, propagates read EIO without overwriting, recovers corrupt YAML, and keeps generated_at when unchanged', async (t) => {
  const { cwd } = createGitRepo(t, { modules: ['alpha'] });
  const paths = resolvePaths(cwd);
  const initialEntries = [
    {
      id: 'alpha',
      type: 'module' as const,
      path: 'modules/alpha.md',
      covers: ['packages/alpha/**'],
      stale: false,
      last_synced_commit: '1111111',
    },
  ];
  writeManifest(paths.manifestPath, initialEntries);
  const baselineBytes = readFileSync(paths.manifestPath);
  const baselineGeneratedAt = readManifest(paths.manifestPath).generated_at;

  for (const code of ['ENOSPC', 'EIO'] as const) {
    const mock = t.mock.method(fs, 'writeFileSync', () => {
      throw Object.assign(new Error(`injected ${code}`), { code });
    });
    try {
      assert.throws(
        () =>
          writeManifest(paths.manifestPath, [
            { ...initialEntries[0]!, last_synced_commit: '2222222' },
          ]),
        (err: unknown) => (err as NodeJS.ErrnoException)?.code === code,
      );
    } finally {
      mock.mock.restore();
    }
    assert.deepEqual(readFileSync(paths.manifestPath), baselineBytes);
    assert.deepEqual(
      readdirSync(paths.contextDir).filter((f) => f.endsWith('.tmp')),
      [],
    );
  }

  writeManifest(paths.manifestPath, initialEntries);
  assert.equal(readManifest(paths.manifestPath).generated_at, baselineGeneratedAt);

  await runInit({ cwd });
  const syncedManifestBytes = readFileSync(paths.manifestPath);
  const syncedMtimeMs = statSync(paths.manifestPath).mtimeMs;
  const syncedGeneratedAt = readManifest(paths.manifestPath).generated_at;

  const origReadFileSync = fs.readFileSync;
  const readMock = t.mock.method(fs, 'readFileSync', (...args: Parameters<typeof fs.readFileSync>) => {
    if (path.resolve(String(args[0])) === paths.manifestPath) {
      throw Object.assign(new Error('manifest read EIO'), { code: 'EIO' });
    }
    return origReadFileSync.apply(fs, args);
  });
  try {
    await assert.rejects(
      () => runInit({ cwd }),
      (err: unknown) => (err as NodeJS.ErrnoException)?.code === 'EIO',
    );
  } finally {
    readMock.mock.restore();
  }
  assert.deepEqual(readFileSync(paths.manifestPath), syncedManifestBytes);
  assert.equal(statSync(paths.manifestPath).mtimeMs, syncedMtimeMs);
  assert.deepEqual(
    readdirSync(paths.contextDir).filter((f) => f.endsWith('.tmp')),
    [],
  );
  assert.equal(existsSync(paths.lockPath), false);

  await runInit({ cwd });
  assert.equal(readManifest(paths.manifestPath).generated_at, syncedGeneratedAt);

  writeFileSync(paths.manifestPath, 'schema_version: 1\nentries:\n  - id: [broken\n', 'utf8');
  writeManifest(paths.manifestPath, initialEntries);
  assert.equal(readManifest(paths.manifestPath).entries.length, 1);

  writeFileSync(paths.manifestPath, 'entries: "not-an-array"\n  broken: [\n', 'utf8');
  const initResult = await runInit({ cwd });
  assert.deepEqual(initResult.skipped, ['packages--alpha']);
  assert.equal(readManifest(paths.manifestPath).entries[0]?.id, 'packages--alpha');
  assert.equal(existsSync(paths.lockPath), false);
});

test('runInit acquires shared .lock, releases on 0-module or git HEAD errors, and rejects without writing or pruning when lock is held', async (t) => {
  const emptyWorkspace = createGitRepo(t, { commit: true, modules: [] });
  writeFileSync(path.join(emptyWorkspace.cwd, 'pnpm-workspace.yaml'), 'packages:\n  - packages/*\n');
  const emptyPaths = resolvePaths(emptyWorkspace.cwd);
  assert.equal(existsSync(emptyPaths.contextDir), false);
  await assert.rejects(() => runInit({ cwd: emptyWorkspace.cwd }), /Discovery returned 0 modules/);
  assert.equal(existsSync(emptyPaths.contextDir), true);
  assert.equal(existsSync(emptyPaths.lockPath), false);

  const unbornHead = createGitRepo(t, { commit: false, modules: ['alpha'] });
  const unbornPaths = resolvePaths(unbornHead.cwd);
  await assert.rejects(() => runInit({ cwd: unbornHead.cwd }));
  assert.equal(existsSync(unbornPaths.lockPath), false);

  const locked = createGitRepo(t, { commit: true, modules: ['alpha'] });
  const lockedPaths = resolvePaths(locked.cwd);
  await runInit({ cwd: locked.cwd });
  const orphanPath = path.join(lockedPaths.modulesDir, 'ghost.md');
  writeKnowledgeFile(
    orphanPath,
    makeFrontmatter({ id: 'ghost', type: 'module', covers: ['packages/ghost/**'], head: 'deadbeef' }),
    '# ghost\n',
  );
  const manifestBefore = readFileSync(lockedPaths.manifestPath);
  const tocBefore = readFileSync(lockedPaths.tocPath);
  const orphanBefore = readFileSync(orphanPath);
  writeFileSync(lockedPaths.lockPath, 'held-by-peer\n', { flag: 'wx' });

  const lockSuffix = path.relative(path.dirname(locked.cwd), lockedPaths.lockPath);
  await assert.rejects(
    () => runInit({ cwd: locked.cwd, prune: true }),
    ({ message }: Error) =>
      message.includes('lock held') &&
      message.includes('delete the lock file manually: ') &&
      message.includes(lockSuffix),
  );
  assert.equal(existsSync(lockedPaths.lockPath), true);
  assert.equal(readFileSync(lockedPaths.lockPath, 'utf8'), 'held-by-peer\n');
  assert.equal(existsSync(orphanPath), true);
  assert.deepEqual(readFileSync(orphanPath), orphanBefore);
  assert.deepEqual(readFileSync(lockedPaths.manifestPath), manifestBefore);
  assert.deepEqual(readFileSync(lockedPaths.tocPath), tocBefore);
});

test('init and shared writers retain existing file permissions under a restrictive umask', { skip: process.platform === 'win32' }, async (t) => {
  const { cwd } = createGitRepo(t, { modules: ['alpha'] });
  const paths = resolvePaths(cwd);
  await runInit({ cwd });
  const knowledgePath = path.join(paths.modulesDir, 'packages--alpha.md');
  for (const file of [paths.manifestPath, paths.tocPath, knowledgePath]) chmodSync(file, 0o664);

  const previousUmask = process.umask(0o077);
  try {
    await runInit({ cwd });
    const fm = makeFrontmatter({ id: 'packages--alpha', type: 'module', covers: ['packages/alpha/**'], head: 'abc1234' });
    writeKnowledgeFile(knowledgePath, fm, '# updated\n');
    writeToc(paths);
    for (const file of [paths.manifestPath, paths.tocPath, knowledgePath]) {
      assert.equal(statSync(file).mode & 0o777, 0o664);
    }
    assert.equal(readManifest(paths.manifestPath).entries[0]?.id, 'packages--alpha');
    assert.equal(readKnowledgeFile(knowledgePath).body, '# updated\n');
    assert.deepEqual(readdirSync(paths.contextDir).filter((f) => f.startsWith('.pctx-')), []);
    assert.deepEqual(readdirSync(paths.modulesDir).filter((f) => f.startsWith('.pctx-')), []);

    chmodSync(paths.manifestPath, 0o600);
    chmodSync(paths.tocPath, 0o600);
    chmodSync(knowledgePath, 0o600);
    process.umask(0o022);
    await runInit({ cwd });
    assert.equal(statSync(paths.manifestPath).mode & 0o777, 0o600);
    assert.equal(statSync(paths.tocPath).mode & 0o777, 0o600);
    writeKnowledgeFile(knowledgePath, fm, '# updated again\n');
    assert.equal(statSync(knowledgePath).mode & 0o777, 0o600);
    const newPath = path.join(paths.modulesDir, 'new.md');
    writeKnowledgeFile(newPath, fm, '# new\n');
    assert.equal(statSync(newPath).mode & 0o777, 0o644);
  } finally {
    process.umask(previousUmask);
  }
});

test('knowledge, manifest, and toc writers use short unique wx temp files that resist readonly/symlink .tmp, long module names, multi-process concurrent writes, and clean up on error', async (t) => {
  const { cwd } = createGitRepo(t, { modules: ['alpha'] });
  const paths = resolvePaths(cwd);
  mkdirSync(paths.modulesDir, { recursive: true });
  const knowledgePath = path.join(paths.modulesDir, 'alpha.md');

  const sentinel = path.join(cwd, 'sentinel.txt');
  writeFileSync(sentinel, 'DO-NOT-TOUCH\n', 'utf8');

  const trapContents = new Map<string, string>();
  for (const target of [knowledgePath, paths.manifestPath, paths.tocPath]) {
    const trap = target + '.tmp';
    if (target !== paths.tocPath) {
      try {
        symlinkSync(sentinel, trap, 'file');
        trapContents.set(trap, 'DO-NOT-TOUCH\n');
        continue;
      } catch (error) {
        const { code } = error as NodeJS.ErrnoException;
        if (code !== 'EPERM' && code !== 'EACCES') throw error;
      }
    }
    const contents = 'readonly-trap\n';
    writeFileSync(trap, contents, 'utf8');
    chmodSync(trap, 0o444);
    trapContents.set(trap, contents);
    t.after(() => {
      if (existsSync(trap)) chmodSync(trap, 0o644);
    });
  }

  const openedTemps: Array<{ target: string; flags: unknown }> = [];
  const origOpenSync = fs.openSync;
  const openSpy = t.mock.method(fs, 'openSync', (...args: Parameters<typeof fs.openSync>) => {
    const target = String(args[0]);
    if (target.endsWith('.tmp')) {
      openedTemps.push({ target, flags: args[1] });
    }
    return origOpenSync.apply(fs, args);
  });

  const fm = makeFrontmatter({ id: 'alpha', type: 'module', covers: ['packages/alpha/**'], head: 'abc1234' });
  try {
    writeKnowledgeFile(knowledgePath, fm, '# alpha\n\n## 是什么\n\nAlpha summary.\n');
    writeManifest(paths.manifestPath, [
      {
        id: 'alpha',
        type: 'module',
        path: 'modules/alpha.md',
        covers: ['packages/alpha/**'],
        stale: false,
        last_synced_commit: 'abc1234',
      },
    ]);
    writeToc(paths);
    writeKnowledgeFile(knowledgePath, fm, '# alpha\n\n## 是什么\n\nAlpha summary 2.\n');
  } finally {
    openSpy.mock.restore();
  }

  assert.equal(openedTemps.length, 4);
  assert.equal(new Set(openedTemps.map((entry) => entry.target)).size, 4);
  for (const entry of openedTemps) {
    assert.equal(entry.flags, 'wx');
    assert.ok(path.basename(entry.target).length <= 40);
  }

  assert.equal(readFileSync(sentinel, 'utf8'), 'DO-NOT-TOUCH\n');
  for (const [trap, contents] of trapContents) {
    assert.equal(readFileSync(trap, 'utf8'), contents);
  }
  assert.equal(readKnowledgeFile(knowledgePath).frontmatter.id, 'alpha');
  assert.equal(readManifest(paths.manifestPath).entries[0]?.id, 'alpha');
  assert.match(readFileSync(paths.tocPath, 'utf8'), /Alpha summary\./);

  if (process.platform !== 'win32') {
    const longId = 'm'.repeat(237);
    const longPath = path.join(paths.modulesDir, `${longId}.md`);
    const longFm = makeFrontmatter({ id: longId, type: 'module', covers: ['packages/long/**'], head: 'abc1234' });
    writeKnowledgeFile(longPath, longFm, `# ${longId}\n`);
    assert.equal(readKnowledgeFile(longPath).frontmatter.id, longId);
  }

  const knowledgeModuleUrl = pathToFileURL(
    path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../src/knowledge.ts'),
  ).href;
  const workerScript = [
    `import path from 'node:path';`,
    `import { makeFrontmatter, writeKnowledgeFile } from ${JSON.stringify(knowledgeModuleUrl)};`,
    `const [dir, worker] = process.argv.slice(1);`,
    `const id = 'worker-' + worker;`,
    `const target = path.join(dir, id + '.md');`,
    `for (let i = 0; i < 8; i += 1) {`,
    `  writeKnowledgeFile(target, makeFrontmatter({ id, type: 'module', covers: ['packages/' + id + '/**'], head: 'c-' + worker + '-' + i }), '# ' + id + ' ' + i + '\\n');`,
    `}`,
  ].join('\n');

  const tsxImport = import.meta.resolve('tsx');
  await Promise.all(
    Array.from({ length: 4 }, (_, worker) =>
      new Promise<void>((resolve, reject) => {
        const child = spawn(
          process.execPath,
          ['--import', tsxImport, '--input-type=module', '-e', workerScript, paths.modulesDir, String(worker)],
          { stdio: ['ignore', 'ignore', 'pipe'] },
        );
        let stderr = '';
        child.stderr.on('data', (chunk) => {
          stderr += String(chunk);
        });
        child.on('error', reject);
        child.on('exit', (code) => {
          if (code === 0) resolve();
          else reject(new Error(`worker ${worker} exited ${code}: ${stderr}`));
        });
      }),
    ),
  );

  for (let worker = 0; worker < 4; worker += 1) {
    const file = path.join(paths.modulesDir, `worker-${worker}.md`);
    assert.equal(readKnowledgeFile(file).frontmatter.last_synced_commit, `c-${worker}-7`);
  }
  assert.equal(
    readdirSync(paths.modulesDir).filter((f) => f.endsWith('.tmp') && f !== 'alpha.md.tmp').length,
    0,
  );
  assert.equal(
    readdirSync(paths.contextDir).filter(
      (f) => f.endsWith('.tmp') && f !== 'manifest.yaml.tmp' && f !== 'TOC.md.tmp',
    ).length,
    0,
  );

  const knowledgeBefore = readFileSync(knowledgePath);
  const tocBefore = readFileSync(paths.tocPath);
  const mock = t.mock.method(fs, 'writeFileSync', () => {
    throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
  });
  try {
    assert.throws(() => writeKnowledgeFile(knowledgePath, fm, '# fail\n'), /disk full/);
    assert.throws(() => writeToc(paths), /disk full/);
  } finally {
    mock.mock.restore();
  }
  assert.deepEqual(readFileSync(knowledgePath), knowledgeBefore);
  assert.deepEqual(readFileSync(paths.tocPath), tocBefore);
  assert.equal(
    readdirSync(paths.modulesDir).filter((f) => f.endsWith('.tmp') && f !== 'alpha.md.tmp').length,
    0,
  );
  assert.equal(
    readdirSync(paths.contextDir).filter(
      (f) => f.endsWith('.tmp') && f !== 'manifest.yaml.tmp' && f !== 'TOC.md.tmp',
    ).length,
    0,
  );
});
