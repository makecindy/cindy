import assert from 'node:assert/strict';
import { once } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { mock } from 'node:test';
import { withCrossProcessLock } from '../../../desktop/src/main/device-link/crossProcessLock.js';
import { captureDirIdentity, lockDomainKey } from '../device-link/fsDomainKey.ts';

const [scratch, homedir, role, view, project, omitInode] = process.argv.slice(2);
const domain = lockDomainKey({ kind: 'os-user' }, 'project-automations', () => ({ homedir }));
assert.ok(domain.kind === 'key');
const relative = path.relative(scratch, domain.lockPath);
assert.ok(relative && !relative.startsWith('..') && !path.isAbsolute(relative));
const lstat = fs.lstatSync;
if (omitInode === 'true') {
  mock.method(fs, 'lstatSync', (name: string) => Object.assign(lstat(name, { bigint: true }), { ino: 0n }));
}
const snapshot = captureDirIdentity(project).kind;
mock.restoreAll();

fs.mkdirSync(path.dirname(domain.lockPath), { recursive: true, mode: 0o700 });
await withCrossProcessLock(domain.lockPath, { label: 'project-automations', waitMs: 0 }, async status => {
  if (status.held) fs.appendFileSync(path.join(project, 'publications'), role + '\n');
  process.stdout.write(JSON.stringify({ ...status, snapshot, view, lockPath: domain.lockPath,
    home: process.env.HOME, tmpdir: process.env.TMPDIR }) + '\n');
  if (status.held && role === 'desktop') {
    const released = once(process.stdin, 'end');
    process.stdin.resume();
    await released;
  }
});
