import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  exemptReason,
  looksLikeBotAddress,
  looksLikeEmail,
  parseGitLog,
  parseSignOffs,
  validateCommit,
  validateCommits,
} from '../check-dco.mjs';
import {
  HOOK_MARKER,
  HOOK_NAME,
  HOOK_SOURCE_PATH,
  classifyHook,
  isExecutable,
  readHookSource,
  resolveHooksDir,
  resolveHooksPathFrom,
} from '../install-dco-hook.mjs';
import { resolvePosixShell } from '../lib/posix-shell.mjs';

const ROOT = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const CHECK_DCO = path.join(ROOT, 'scripts', 'check-dco.mjs');
const INSTALL_HOOK = path.join(ROOT, 'scripts', 'install-dco-hook.mjs');

const AUTHOR = { name: 'Contributor', email: 'contributor@example.com' };

function commitFixture(overrides = {}) {
  return {
    sha: '1111111111111111111111111111111111111111',
    parents: ['0000000000000000000000000000000000000000'],
    authorName: AUTHOR.name,
    authorEmail: AUTHOR.email,
    committerName: AUTHOR.name,
    committerEmail: AUTHOR.email,
    message: 'feat: subject\n',
    ...overrides,
  };
}

test('parseSignOffs picks up every sign-off line and ignores other trailers', () => {
  const signOffs = parseSignOffs(
    [
      'fix: something',
      '',
      'Co-authored-by: Someone <someone@example.com>',
      'signed-off-by: Lower Case <lower@example.com> ',
      'Signed-off-by: Contributor <contributor@example.com>',
    ].join('\n')
  );
  assert.deepEqual(signOffs, [
    { name: 'Lower Case', email: 'lower@example.com' },
    { name: 'Contributor', email: 'contributor@example.com' },
  ]);
  assert.deepEqual(parseSignOffs('docs: no trailer here'), []);
  assert.deepEqual(parseSignOffs('chore: mention Signed-off-by: nobody in prose'), []);
});

test('sign-off parsing stays as strict as the App on line shape', () => {
  assert.deepEqual(parseSignOffs(` Signed-off-by: ${AUTHOR.name} <${AUTHOR.email}>`), []);
  assert.deepEqual(parseSignOffs(`\tSigned-off-by: ${AUTHOR.name} <${AUTHOR.email}>`), []);

  const twoSpaces = parseSignOffs(`Signed-off-by:  ${AUTHOR.name} <${AUTHOR.email}>`);
  assert.deepEqual(twoSpaces, [{ name: ` ${AUTHOR.name}`, email: AUTHOR.email }]);
  const rejected = validateCommit(
    commitFixture({ message: `feat: x\n\nSigned-off-by:  ${AUTHOR.name} <${AUTHOR.email}>\n` })
  );
  assert.equal(rejected.length, 1);
  assert.match(rejected[0], /match one of them as a whole/i);

  assert.equal(
    validateCommit(
      commitFixture({ message: `feat: x\n\nSigned-off-by: ${AUTHOR.name}  <${AUTHOR.email}>\n` })
    ).length,
    1
  );

  assert.deepEqual(validateCommit(commitFixture({ message: signedOff() })), []);
});

const signedOff = (subject = 'feat: x') =>
  `${subject}\n\nSigned-off-by: ${AUTHOR.name} <${AUTHOR.email}>\n`;

test('validateCommit accepts a sign-off matching author or committer', () => {
  assert.deepEqual(validateCommit(commitFixture({ message: signedOff() })), []);
  assert.deepEqual(
    validateCommit(commitFixture({ authorEmail: 'original@example.com', message: signedOff() })),
    []
  );
  assert.deepEqual(
    validateCommit(
      commitFixture({ message: `feat: x\n\nSigned-off-by: CONTRIBUTOR <CONTRIBUTOR@Example.com> \n` })
    ),
    []
  );
});

test('validateCommit rejects a missing or mismatched sign-off', () => {
  const missing = validateCommit(commitFixture());
  assert.equal(missing.length, 1);
  assert.match(missing[0], /No Signed-off-by trailer/);

  const mismatched = validateCommit(
    commitFixture({ message: 'feat: x\n\nSigned-off-by: Other <other@example.com>\n' })
  );
  assert.equal(mismatched.length, 1);
  assert.match(mismatched[0], /other@example\.com/);
  assert.match(mismatched[0], /Expected a sign-off from/);
});

test('validateCommit matches the DCO App on names and address shape', () => {
  const wrongName = validateCommit(
    commitFixture({ message: `feat: x\n\nSigned-off-by: Someone Else <${AUTHOR.email}>\n` })
  );
  assert.equal(wrongName.length, 1);
  assert.match(wrongName[0], /match one of them as a whole/i);

  const badEmail = validateCommit(
    commitFixture({
      authorEmail: 'contributor@localhost',
      committerEmail: 'contributor@localhost',
      message: 'feat: x\n\nSigned-off-by: Contributor <contributor@localhost>\n',
    })
  );
  assert.equal(badEmail.length, 1);
  assert.match(badEmail[0], /not a valid email address/);
});

test('a sign-off has to match one identity as a whole, not a mix of two', () => {
  const crossed = validateCommit(
    commitFixture({
      authorName: 'Alice',
      authorEmail: 'alice@example.com',
      committerName: 'Bob',
      committerEmail: 'bob@example.com',
      message: 'feat: x\n\nSigned-off-by: Alice <bob@example.com>\n',
    })
  );
  assert.equal(crossed.length, 1);
  assert.match(crossed[0], /match one of them as a whole/i);

  for (const signOff of ['Alice <alice@example.com>', 'Bob <bob@example.com>']) {
    assert.deepEqual(
      validateCommit(
        commitFixture({
          authorName: 'Alice',
          authorEmail: 'alice@example.com',
          committerName: 'Bob',
          committerEmail: 'bob@example.com',
          message: `feat: x\n\nSigned-off-by: ${signOff}\n`,
        })
      ),
      []
    );
  }
});

test('looksLikeEmail rejects everything validator.isEmail would reject', () => {
  for (const good of [
    'contributor@example.com',
    'first.last@sub.example.co.uk',
    'user+tag@example.io',
    "o'brien@example.com",
    'a-b@my-host.example.com',
  ]) {
    assert.equal(looksLikeEmail(good), true, `should accept ${good}`);
  }
  for (const bad of [
    'alice..smith@example.com',
    '.alice@example.com',
    'alice.@example.com',
    'alice@example..com',
    'alice@exam_ple.com',
    'alice@-foo.com',
    'alice@foo-.com',
    'a(b)@example.com',
    'a<b>@example.com',
    'a b@example.com',
    'contributor@localhost',
    'contributor@example',
    'no-at-sign.example.com',
    '@example.com',
    'alice@',
    '',
    '49699333+dependabot[bot]@users.noreply.github.com',
    `${'a'.repeat(65)}@example.com`,
    `a@${'b'.repeat(64)}.com`,
    `a@${`${'b'.repeat(60)}.`.repeat(5)}com`,
    `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(61)}.com`,
  ]) {
    assert.equal(looksLikeEmail(bad), false, `should reject ${bad}`);
  }
  assert.equal(looksLikeEmail(`${'a'.repeat(64)}@example.com`), true);
  assert.equal(looksLikeEmail(`a@${'b'.repeat(63)}.com`), true);
  const at254 = `${'a'.repeat(64)}@${'b'.repeat(63)}.${'c'.repeat(63)}.${'d'.repeat(57)}.com`;
  assert.equal(at254.length, 254, '这个用例的意义就在于长度恰好是 254');
  assert.equal(looksLikeEmail(at254), true);
  assert.equal(looksLikeEmail(`a${at254}`), false, '255 就该拒');
});

test('only merge commits are exempt — bot status is not decidable offline', () => {
  assert.equal(exemptReason(commitFixture({ parents: ['a'.repeat(40), 'b'.repeat(40)] })), 'merge commit');
  assert.equal(exemptReason(commitFixture()), null);

  for (const email of [
    '49699333+dependabot[bot]@users.noreply.github.com',
    '999999+not-a-real-account[bot]@users.noreply.github.com',
    'noreply@github.com',
  ]) {
    assert.equal(
      exemptReason(
        commitFixture({ authorEmail: email, committerEmail: email, message: 'chore: unsigned\n' })
      ),
      null,
      `${email} 不该被豁免`
    );
  }

  assert.ok(looksLikeBotAddress('49699333+dependabot[bot]@users.noreply.github.com'));
  assert.ok(looksLikeBotAddress('noreply@github.com'));
  assert.equal(looksLikeBotAddress('12345+contributor@users.noreply.github.com'), false);
  assert.equal(looksLikeBotAddress('human@example.com'), false);
});

test('a bot-looking unsigned commit is reported, with an explanation', () => {
  const botEmail = '49699333+dependabot[bot]@users.noreply.github.com';
  const result = validateCommits([
    commitFixture({
      authorName: 'dependabot[bot]',
      authorEmail: botEmail,
      committerName: 'dependabot[bot]',
      committerEmail: botEmail,
      message: 'chore(deps): bump something\n',
    }),
  ]);
  assert.equal(result.exempted.length, 0);
  assert.equal(result.checked, 1);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].errors[0], /not a valid email address|No Signed-off-by/);
});

test('validateCommits separates failures from exemptions', () => {
  const result = validateCommits([
    commitFixture({ sha: 'a'.repeat(40) }),
    commitFixture({ sha: 'b'.repeat(40), message: signedOff('fix: y') }),
    commitFixture({ sha: 'c'.repeat(40), parents: ['x'.repeat(40), 'y'.repeat(40)] }),
  ]);
  assert.equal(result.checked, 2);
  assert.equal(result.failures.length, 1);
  assert.equal(result.failures[0].commit.sha, 'a'.repeat(40));
  assert.equal(result.exempted.length, 1);
});

test('parseGitLog keeps multi-line messages and parent lists intact', () => {
  const FIELD = '\u001f';
  const RECORD = '\u001e';
  const record = (fields) => fields.join(FIELD) + RECORD + '\n';
  const stdout =
    record([
      'a'.repeat(40),
      `${'p'.repeat(40)} ${'q'.repeat(40)}`,
      'Bot',
      'bot@example.com',
      'Bot',
      'bot@example.com',
      'chore: merge\n\nbody line\n',
    ]) +
    record([
      'b'.repeat(40),
      'p'.repeat(40),
      '贡献者',
      AUTHOR.email,
      '贡献者',
      AUTHOR.email,
      `feat: 中文标题\n\nSigned-off-by: 贡献者 <${AUTHOR.email}>\n`,
    ]);

  const commits = parseGitLog(stdout);
  assert.equal(commits.length, 2);
  assert.equal(commits[0].parents.length, 2);
  assert.match(commits[0].message, /body line/);
  assert.equal(commits[1].authorName, '贡献者');
  assert.deepEqual(validateCommit(commits[1]), []);
});

test('classifyHook never marks a changed hook as safe to overwrite', () => {
  const source = readHookSource();

  assert.equal(classifyHook(null), 'missing');
  assert.equal(classifyHook(null, 'anything'), 'missing');
  assert.equal(classifyHook(source), 'installed');
  assert.equal(classifyHook('#!/bin/sh\necho unrelated\n'), 'foreign');

  const merged = ['#!/bin/sh', 'echo "my own hook"', ...source.split('\n').slice(1)].join('\n');
  const appended = `${source}\necho custom\n`;
  for (const composite of [merged, appended]) {
    assert.ok(composite.includes(HOOK_MARKER));
    assert.equal(classifyHook(composite), 'modified');
  }

  assert.equal(classifyHook(`${source.split('\n').slice(0, 2).join('\n')}\nold body\n`), 'modified');
});

test('legacy hooks-path fallback resolves against the caller cwd', () => {
  assert.equal(
    resolveHooksPathFrom(path.join('..', '..', '.git', 'hooks'), '/repo/apps/desktop'),
    path.resolve('/repo/.git/hooks')
  );
  assert.equal(resolveHooksPathFrom(path.join('.git', 'hooks'), '/repo'), path.resolve('/repo/.git/hooks'));
  assert.equal(resolveHooksPathFrom(path.resolve('/abs/.git/hooks'), '/anywhere'), path.resolve('/abs/.git/hooks'));
});

test('the hook source pins its POSIX trailer behaviour', () => {
  const source = readHookSource();
  assert.match(source, /^#!\/bin\/sh\n/);
  assert.ok(source.includes(HOOK_MARKER), 'hook 必须带 marker，否则安装器无法认领它');
  assert.match(source, /GIT_COMMITTER_IDENT/);
  assert.doesNotMatch(source, /GIT_AUTHOR_IDENT/);
  assert.match(source, /--if-exists addIfDifferent/);
  assert.match(source, /--if-missing add/);
});

const posixSh = resolvePosixShell('sh');
test(
  'the hook source passes POSIX sh syntax validation',
  { skip: posixSh === null ? 'POSIX sh is unavailable on this host' : false },
  () => {
    execFileSync(posixSh, ['-n', path.join(ROOT, HOOK_SOURCE_PATH)]);
  },
);

test('resolvePosixShell preserves Unix PATH lookup and locates Git for Windows shells', () => {
  const mustNotProbe = () => {
    throw new Error('non-Windows resolution must not probe the Windows filesystem');
  };
  assert.equal(
    resolvePosixShell('sh', {
      platform: 'linux',
      existsSync: mustNotProbe,
    }),
    'sh',
  );
  assert.equal(
    resolvePosixShell('bash', {
      platform: 'darwin',
      existsSync: mustNotProbe,
    }),
    'bash',
  );

  const expected = path.win32.join('D:\\Tools\\Git', 'bin', 'sh.exe');
  assert.equal(
    resolvePosixShell('sh', {
      platform: 'win32',
      env: { Path: 'D:\\Tools\\Git\\cmd' },
      existsSync: (candidate) => [
        path.win32.join('D:\\Tools\\Git', 'cmd', 'git.exe'),
        expected,
      ].includes(candidate),
    }),
    expected,
  );
});

test('resolvePosixShell never probes relative candidates from blank or invalid Windows env paths', () => {
  const candidates = [];
  assert.equal(
    resolvePosixShell('sh', {
      platform: 'win32',
      env: {
        PATH: ';relative;"relative path"; ',
        ProgramFiles: '',
        'ProgramFiles(x86)': 'relative',
        LOCALAPPDATA: ' ',
      },
      existsSync: (candidate) => {
        candidates.push(candidate);
        return false;
      },
    }),
    null,
  );
  assert.deepEqual(candidates, [
    path.win32.join('C:\\Program Files', 'Git', 'bin', 'sh.exe'),
    path.win32.join('C:\\Program Files (x86)', 'Git', 'bin', 'sh.exe'),
  ]);
  assert.ok(candidates.every((candidate) => path.win32.isAbsolute(candidate)));
});

test('resolvePosixShell follows quoted Windows PATH order and skips Git entries without a shell', () => {
  const files = new Set([
    'D:\\MissingShell\\cmd\\git.exe',
    'D:\\First Git\\cmd\\git.exe',
    'D:\\First Git\\bin\\bash.exe',
    'D:\\SecondGit\\bin\\git.exe',
    'D:\\SecondGit\\bin\\bash.exe',
    'C:\\Program Files\\Git\\bin\\bash.exe',
  ]);
  assert.equal(
    resolvePosixShell('bash', {
      platform: 'win32',
      env: { PATH: 'D:\\MissingShell\\cmd;"D:\\First Git\\cmd";D:\\SecondGit\\bin' },
      existsSync: (candidate) => files.has(candidate),
    }),
    'D:\\First Git\\bin\\bash.exe',
  );
});

test('resolvePosixShell finds standard and per-user Git installs when Git is not on PATH', () => {
  for (const root of [
    'C:\\Program Files\\Git',
    'C:\\Program Files (x86)\\Git',
    'D:\\User\\AppData\\Local\\Programs\\Git',
  ]) {
    const expected = path.win32.join(root, 'bin', 'bash.exe');
    assert.equal(
      resolvePosixShell('bash', {
        platform: 'win32',
        env: { LOCALAPPDATA: 'D:\\User\\AppData\\Local' },
        existsSync: (candidate) => candidate === expected,
      }),
      expected,
    );
  }
});

test('resolvePosixShell does not select the Windows WSL launcher or a shell without Git', () => {
  assert.equal(
    resolvePosixShell('bash', {
      platform: 'win32',
      env: { Path: 'C:\\Windows\\System32;D:\\OtherShell\\bin' },
      existsSync: (candidate) => [
        'C:\\Windows\\System32\\bash.exe',
        'D:\\OtherShell\\bin\\bash.exe',
      ].includes(candidate),
    }),
    null,
  );
});

const canRunGitFixture = process.platform !== 'win32';
const canCreateFileSymlink = (() => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dco-symlink-probe-'));
  try {
    fs.symlinkSync(CHECK_DCO, path.join(dir, 'check-dco.mjs'), 'file');
    return true;
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOSYS', 'ENOTSUP'].includes(error?.code)) return false;
    throw error;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
})();

function createRepo() {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-dco-')));
  const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
  const run = (args, options = {}) =>
    execFileSync(args[0], args.slice(1), { cwd: dir, env, encoding: 'utf8', ...options });

  run(['git', 'init', '--quiet', '--initial-branch=main', '.']);
  run(['git', 'config', 'user.name', AUTHOR.name]);
  run(['git', 'config', 'user.email', AUTHOR.email]);
  run(['git', 'config', 'commit.gpgsign', 'false']);

  const write = (name, content) => fs.writeFileSync(path.join(dir, name), content);
  const commit = (name, message, extraArgs = []) => {
    write(name, `${name}\n`);
    run(['git', 'add', name]);
    run(['git', 'commit', '--quiet', ...extraArgs, '-m', message]);
  };
  const checkDco = (args, extraEnv = {}) => {
    try {
      const stdout = run(['node', CHECK_DCO, ...args], {
        stdio: ['ignore', 'pipe', 'pipe'],
        env: { ...env, ...extraEnv },
      });
      return { code: 0, output: stdout };
    } catch (error) {
      return { code: error.status ?? 1, output: `${error.stdout ?? ''}${error.stderr ?? ''}` };
    }
  };
  const sha = (ref) => run(['git', 'rev-parse', ref]).trim();
  const writeEvent = (baseSha, headSha) => {
    const eventPath = path.join(dir, 'event.json');
    fs.writeFileSync(
      eventPath,
      JSON.stringify({ pull_request: { base: { sha: baseSha }, head: { sha: headSha } } })
    );
    return eventPath;
  };

  return { dir, run, commit, checkDco, sha, writeEvent };
}

test('CLI fails on an unsigned commit and passes once it is signed off', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
  repo.commit('feature.txt', 'feat: unsigned work');

  const failed = repo.checkDco(['--base', 'main']);
  assert.equal(failed.code, 1);
  assert.match(failed.output, /DCO check failed/);
  assert.match(failed.output, /No Signed-off-by trailer/);
  assert.match(failed.output, /git rebase --signoff/);

  repo.run(['git', 'commit', '--quiet', '--amend', '-s', '--no-edit']);
  const passed = repo.checkDco(['--base', 'main']);
  assert.equal(passed.code, 0);
  assert.match(passed.output, /DCO check passed/);
});

test(
  'CLI runs when invoked through a symbolic link',
  {
    skip: !canRunGitFixture
      ? 'Git fixture requires POSIX git configuration'
      : !canCreateFileSymlink
        ? 'File symbolic links are unavailable on this host'
        : false,
  },
  (t) => {
    const repo = createRepo();
    t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

    repo.commit('history.txt', 'chore: pre-DCO history');
    repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
    repo.commit('feature.txt', 'feat: signed work', ['-s']);
    const linkedCheckDco = path.join(repo.dir, 'linked-check-dco.mjs');
    fs.symlinkSync(CHECK_DCO, linkedCheckDco, 'file');

    const output = repo.run(['node', linkedCheckDco, '--base', 'main']);
    assert.match(output, /DCO check passed: 1 commit signed off/);
  },
);

test('installed hook signs off subsequent commits automatically', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
  repo.run(['node', INSTALL_HOOK]);

  const hookPath = path.join(repo.dir, '.git', 'hooks', HOOK_NAME);
  assert.equal(classifyHook(fs.readFileSync(hookPath, 'utf8')), 'installed');

  repo.commit('feature.txt', 'feat: work committed without -s');
  const message = repo.run(['git', 'log', '-1', '--format=%B']);
  assert.match(message, new RegExp(`Signed-off-by: ${AUTHOR.name} <${AUTHOR.email}>`));

  repo.commit('second.txt', `fix: already signed\n\nSigned-off-by: ${AUTHOR.name} <${AUTHOR.email}>`);
  const secondMessage = repo.run(['git', 'log', '-1', '--format=%B']);
  assert.equal(secondMessage.match(/Signed-off-by:/g).length, 1);

  repo.run(['git', 'config', 'trailer.ifExists', 'doNothing']);
  repo.commit('third.txt', 'fix: carries someone elses sign-off\n\nSigned-off-by: Other <other@example.com>');
  const thirdMessage = repo.run(['git', 'log', '-1', '--format=%B']);
  assert.match(thirdMessage, new RegExp(`Signed-off-by: ${AUTHOR.name} <${AUTHOR.email}>`));
  repo.run(['git', 'config', '--unset', 'trailer.ifExists']);

  assert.equal(repo.checkDco(['--base', 'main']).code, 0);
});

test('hook signs off the committer, never the overridden author', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
  repo.run(['node', INSTALL_HOOK]);

  fs.writeFileSync(path.join(repo.dir, 'feature.txt'), 'feature\n');
  repo.run(['git', 'add', 'feature.txt']);
  repo.run([
    'git',
    'commit',
    '--quiet',
    '--author=Alice <alice@example.com>',
    '-m',
    'feat: committed on behalf of Alice',
  ]);

  const message = repo.run(['git', 'log', '-1', '--format=%B']);
  assert.match(message, new RegExp(`Signed-off-by: ${AUTHOR.name} <${AUTHOR.email}>`));
  assert.doesNotMatch(message, /Signed-off-by: Alice/);

  fs.writeFileSync(path.join(repo.dir, 'native.txt'), 'native\n');
  repo.run(['git', 'add', 'native.txt']);
  repo.run(['git', 'commit', '--quiet', '-s', '--author=Alice <alice@example.com>', '-m', 'feat: native -s']);
  assert.match(
    repo.run(['git', 'log', '-1', '--format=%B']),
    new RegExp(`Signed-off-by: ${AUTHOR.name} <${AUTHOR.email}>`)
  );

  assert.equal(repo.checkDco(['--base', 'main']).code, 0);
});

test('installer refuses to clobber an edited hook without --force', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  repo.run(['node', INSTALL_HOOK]);
  const hookPath = path.join(repo.dir, '.git', 'hooks', HOOK_NAME);
  assert.equal(fs.readFileSync(hookPath, 'utf8'), readHookSource());

  const expectedHooksDir = path.join(repo.dir, '.git', 'hooks');
  assert.equal(resolveHooksDir(repo.dir), expectedHooksDir);
  const subDir = path.join(repo.dir, 'nested', 'deeper');
  fs.mkdirSync(subDir, { recursive: true });
  assert.equal(resolveHooksDir(subDir), expectedHooksDir);

  const edited = `${readHookSource()}\necho "my own extra step"\n`;
  fs.writeFileSync(hookPath, edited);

  let refused;
  try {
    repo.run(['node', INSTALL_HOOK], { stdio: ['ignore', 'pipe', 'pipe'] });
    refused = null;
  } catch (error) {
    refused = `${error.stdout ?? ''}${error.stderr ?? ''}`;
  }
  assert.ok(refused, '没有 --force 时必须失败退出');
  assert.match(refused, /Not overwriting it/);
  assert.equal(fs.readFileSync(hookPath, 'utf8'), edited, '拒绝时绝不能改动文件');

  repo.run(['node', INSTALL_HOOK, '--force']);
  assert.equal(fs.readFileSync(hookPath, 'utf8'), readHookSource());
});

test('installer restores a lost executable bit', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
  repo.run(['node', INSTALL_HOOK]);
  const hookPath = path.join(repo.dir, '.git', 'hooks', HOOK_NAME);

  fs.chmodSync(hookPath, 0o644);
  assert.equal(isExecutable(hookPath), false);
  assert.equal(classifyHook(fs.readFileSync(hookPath, 'utf8')), 'installed');

  assert.match(repo.run(['node', INSTALL_HOOK, '--check']), /NOT executable/);

  const output = repo.run(['node', INSTALL_HOOK]);
  assert.match(output, /Restored the executable bit/);
  assert.equal(isExecutable(hookPath), true);

  repo.commit('feature.txt', 'feat: work committed without -s');
  assert.match(
    repo.run(['git', 'log', '-1', '--format=%B']),
    new RegExp(`Signed-off-by: ${AUTHOR.name} <${AUTHOR.email}>`)
  );
  assert.equal(repo.checkDco(['--base', 'main']).code, 0);
});

test('hook keeps the native `commit -s` layout for interactive commits', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
  repo.run(['node', INSTALL_HOOK]);

  const editor = path.join(repo.dir, 'editor.sh');
  fs.writeFileSync(
    editor,
    ['#!/bin/sh', 'printf "feat: interactive title\\n" > "$1.tmp"', 'cat "$1" >> "$1.tmp"', 'mv "$1.tmp" "$1"', ''].join('\n')
  );
  fs.chmodSync(editor, 0o755);

  fs.writeFileSync(path.join(repo.dir, 'feature.txt'), 'feature\n');
  repo.run(['git', 'add', 'feature.txt']);
  repo.run(['git', 'commit', '--quiet'], { env: { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null', GIT_EDITOR: editor } });

  assert.equal(
    repo.run(['git', 'log', '-1', '--format=%B']).trim(),
    `feat: interactive title\n\nSigned-off-by: ${AUTHOR.name} <${AUTHOR.email}>`
  );
  assert.equal(repo.run(['git', 'log', '-1', '--format=%s']).trim(), 'feat: interactive title');
  assert.equal(repo.checkDco(['--base', 'main']).code, 0);
});

test('CLI takes its range from the pull_request payload in CI', { skip: !canRunGitFixture }, (t) => {
  const repo = createRepo();
  t.after(() => fs.rmSync(repo.dir, { recursive: true, force: true }));

  repo.commit('history.txt', 'chore: pre-DCO history');
  const prBase = repo.sha('HEAD');
  repo.run(['git', 'checkout', '--quiet', '-b', 'feature']);
  repo.commit('feature.txt', 'feat: signed work', ['-s']);
  const prHead = repo.sha('HEAD');

  const fromPayload = repo.checkDco([], {
    GITHUB_EVENT_PATH: repo.writeEvent(prBase, prHead),
  });
  assert.equal(fromPayload.code, 0);
  assert.match(fromPayload.output, /DCO check passed: 1 commit signed off/);

  repo.run(['git', 'checkout', '--quiet', 'main']);
  repo.commit('other.txt', 'chore: unsigned commit pushed to main by someone else');
  const movedBase = repo.sha('HEAD');
  repo.run(['git', 'checkout', '--quiet', 'feature']);

  const afterBaseMoved = repo.checkDco([], {
    GITHUB_EVENT_PATH: repo.writeEvent(movedBase, prHead),
  });
  assert.equal(afterBaseMoved.code, 0);
  assert.match(afterBaseMoved.output, /DCO check passed: 1 commit signed off/);
});
