import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../../', import.meta.url));
const read = (rel) => fs.readFileSync(path.join(root, rel), 'utf8').replace(/\r\n/g, '\n');

test('serve injects the owner-commit refusal before it listens, and only the owner module sets the gate', () => {
  const main = read('apps/host/src/main.ts');
  const serve = main.indexOf("const profileDir = resolveHostDataDir();\nconfigureUserDataDir(profileDir);");
  const refusal = main.indexOf('\nrefuseSkillProjectionOwnerCommit();\n');
  assert.ok(serve > -1 && refusal > serve, 'the serve branch calls refuseSkillProjectionOwnerCommit()');
  assert.equal(main.indexOf('\nrefuseSkillProjectionOwnerCommit();\n', refusal + 1), -1);
  assert.ok(refusal < main.indexOf('acquireHostServiceLease(profileDir)'), 'the refusal precedes the service lease and listening');

  const login = read('apps/host/src/login-cli.mjs');
  assert.ok(login.indexOf('allowSkillProjectionOwnerCommit();') > login.indexOf('await assertNoDesktopOnProfile('),
    'login allows the commit only after the coexistence check');

  const offenders = [];
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) { walk(full); continue; }
      if (!/\.(ts|mts|mjs|cts)$/.test(entry.name) || /\.test\.mjs$/.test(entry.name)) continue;
      if (fs.readFileSync(full, 'utf8').includes('configureProjectionBoundaryOwnerCommit(')) {
        offenders.push(path.relative(root, full).split(path.sep).join('/'));
      }
    }
  };
  walk(path.join(root, 'apps/host/src'));
  assert.deepEqual(offenders, ['apps/host/src/agent/skill-projection-owner.ts']);
});
