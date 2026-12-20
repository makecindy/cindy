import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { createProjectOperationLease } from '../../utils/importProjectOperationLease';
import { expect, it } from 'vitest';
import { gitExec, withWorktreeGitAdmission } from '../gitExec';

it('binds the checkout at Git dispatch and preserves both refs on an identity mismatch', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'branch-owner-')));
  const repo = path.join(root, 'repo');
  const other = path.join(root, 'other');
  try {
    for (const directory of [repo, other]) execFileSync('git', ['init', '-q', '-b', 'before', directory]);
    let bound = other;
    const write = () => withWorktreeGitAdmission(() => {}, () =>
      gitExec(['symbolic-ref', 'HEAD', 'refs/heads/after'], repo), () => bound);
    const head = (directory: string) => execFileSync('git', ['symbolic-ref', 'HEAD'], { cwd: directory, encoding: 'utf8' }).trim();
    await expect(write()).rejects.toThrow('identity changed');
    expect([head(repo), head(other)]).toEqual(['refs/heads/before', 'refs/heads/before']);
    bound = repo;
    await write();
    expect([head(repo), head(other)]).toEqual(['refs/heads/after', 'refs/heads/before']);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

it('serializes two processes using distinct checkouts of the same common directory', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'git-common-owner-')));
  const repo = path.join(root, 'repo');
  const linked = path.join(root, 'linked');
  const command = (args: string[], cwd = root) => execFileSync('git', args, { cwd, encoding: 'utf8' }).trim();
  const leaseModule = path.resolve(__dirname, '../../utils/importProjectOperationLease.ts');
  const childProgram = `
    const { createProjectOperationLease } = require(process.argv[1]);
    const fs = require('node:fs');
    const { execFileSync } = require('node:child_process');
    const [, , directory, lockRoot] = process.argv;
    const git = (...args) => execFileSync('git', args, { cwd: directory, encoding: 'utf8' }).trim();
    const stat = fs.statSync(git('rev-parse','--path-format=absolute','--git-common-dir'), { bigint: true });
    const lease = createProjectOperationLease({lockRoot, capture: () => () => {}, pin: () => ({
      identity: stat.dev + ':' + stat.ino, assertCurrent() {}, pathFor: file => file, close() {}
    })});
    lease.run(directory, async () => git('update-ref','refs/heads/qualified','HEAD'))
      .then(() => process.stdout.write('committed'), error => {
        if (error.message !== 'Project operation busy') throw error;
        process.stdout.write('busy');
      });
  `;
  try {
    command(['init', '-q', '-b', 'main', repo]);
    command(['-c', 'user.name=fixture', '-c', 'user.email=fixture@invalid', 'commit', '--allow-empty', '-qm', 'initial'], repo);
    command(['worktree', 'add', '-q', '-b', 'peer', linked], repo);
    const stat = fs.statSync(path.join(repo, '.git'), { bigint: true });
    const lease = createProjectOperationLease({ lockRoot: root, capture: () => () => {}, pin: () => ({
      identity: stat.dev + ':' + stat.ino, assertCurrent() {}, pathFor: file => file, close() {},
    }) });
    const peer = () => promisify(execFile)(process.execPath, ['--require', 'tsx/cjs', '-e', childProgram, leaseModule, linked, root]);
    await lease.run(repo, async () => {
      expect((await peer()).stdout).toBe('busy');
      expect(command(['for-each-ref', 'refs/heads/qualified'], repo)).toBe('');
    });
    expect((await peer()).stdout).toBe('committed');
    expect(command(['rev-parse', 'qualified'], repo)).toBe(command(['rev-parse', 'HEAD'], linked));
    await lease.drain();
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
}, 30000);
