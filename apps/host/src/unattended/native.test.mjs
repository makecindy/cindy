import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { matchesBootJob } from '../../../desktop/src/main/unattendedHostCore.ts';

const native = fileURLToPath(new URL('../../native', import.meta.url));

function helper(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-boot-'));
  t.after(() => fs.rmSync(dir, { force: true, recursive: true }));
  return path.join(dir, 'cindy-boot');
}

test('systemd unit runs as a regular user with an encrypted, edition-specific credential', {
  skip: !['linux', 'darwin'].includes(process.platform) || !process.getuid?.(),
}, t => {
  const file = helper(t);
  const user = os.userInfo();
  const template = fs.readFileSync(path.join(native, 'cindy-boot.py'), 'utf8');
  for (const region of ['global', 'cn']) {
    fs.writeFileSync(file, template.replace('@REGION@', region), { mode: 0o700 });
    const unit = execFileSync('/usr/bin/python3', ['-I', file, 'preview'], { encoding: 'utf8' });
    const id = { ...user, platform: 'linux', region };
    assert.ok(matchesBootJob(id, unit));
    assert.equal(matchesBootJob({ ...id, uid: user.uid + 1 }, unit), false);
    assert.equal(matchesBootJob(id, unit.replace('unattended serve', 'serve')), false);
    const credential = 'cindy-host-' + region + '-' + user.uid + '-' + user.username + '.key';
    assert.ok(unit.includes('\nUser=' + user.username + '\n'));
    assert.ok(unit.includes('LoadCredentialEncrypted=' + credential + ':/etc/credstore.encrypted/' + credential));
    assert.match(unit, /^UMask=0077$/m);
    assert.match(unit, /^ExecStart="[^"]+\/node" "[^"]+\/host.mjs" unattended serve$/m);
    assert.match(unit, /^WantedBy=multi-user.target$/m);
    assert.match(unit, /^Restart=on-failure$/m);
    assert.doesNotMatch(unit, /Environment=|DISPLAY|--handover/);
    const rejected = spawnSync('/usr/bin/python3', ['-I', file, 'enable'], { encoding: 'utf8' });
    assert.notEqual(rejected.status, 0);
    assert.match(rejected.stderr, /sudo/);
  }
});

test('LaunchDaemon preview uses the caller, boots outside the GUI and refuses unsigned key access', {
  skip: process.platform !== 'darwin' || process.getuid?.() < 501,
}, t => {
  const file = helper(t);
  execFileSync('/usr/bin/xcrun', ['swiftc', '-D', 'CINDY_CN', path.join(native, 'CindyBoot.swift'), '-o', file],
    { stdio: 'pipe', timeout: 120_000 });
  const preview = execFileSync(file, ['preview']);
  const job = JSON.parse(execFileSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: preview }));
  const user = os.userInfo();
  const id = { ...user, platform: 'darwin', region: 'cn' };
  assert.ok(matchesBootJob(id, preview.toString()));
  assert.equal(matchesBootJob({ ...id, region: 'global' }, preview.toString()), false);
  assert.equal(matchesBootJob({ ...id, username: 'other-user' }, preview.toString()), false);
  assert.equal(job.UserName, user.username);
  assert.equal(job.Label, 'app.cindy.host.boot.cn.' + user.uid);
  assert.equal(job.WorkingDirectory, user.homedir);
  assert.equal(job.RunAtLoad, true);
  assert.equal(job.KeepAlive.SuccessfulExit, false);
  assert.equal(job.Umask, 0o077);
  assert.deepEqual(job.ProgramArguments.slice(2), ['unattended', 'serve']);
  assert.deepEqual(Object.keys(job.EnvironmentVariables).sort(), ['HOME', 'PATH']);
  const reject = spawnSync(file, ['read'], { encoding: 'utf8' });
  assert.notEqual(reject.status, 0);
  assert.equal(reject.stdout, '');
  assert.match(reject.stderr, /signed Cindy Host/);
});
