import assert from 'node:assert/strict';
import {mkdtemp, rm, stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {createNavigationHome} from './collect-navigation.mjs';

test('navigation reserves distinct short homes under the run, including concurrent calls', async t => {
  const run = await mkdtemp(path.join(tmpdir(), 'cindy-nav-'));
  t.after(() => rm(run, {recursive:true, force:true}));
  const homes = await Promise.all([createNavigationHome(run), createNavigationHome(run)]);
  assert.notEqual(homes[0], homes[1]);
  for (const home of homes) {
    assert.equal(path.dirname(home), path.join(run, 'work'));
    assert((await stat(home)).isDirectory());
  }

  // Lengths reproduce a managed run path without depending on a host's drive or user profile.
  const win = path.win32, uuid = '00000000-0000-4000-8000-000000000000';
  const output = win.join('X:/outputs/cindy-performance-benchmark', 'managed-16-001-package-history-' + uuid);
  const legacy = win.join(output, 'work', 'navigation', uuid);
  const compact = win.join(output, path.relative(run, homes[0]));
  const owner = 'profile/owners/0123456789abcdef0123';
  for (const file of [
    'diagnostics/performance-traces/GLOBAL-ABCD-EFGH/0123456789ab.part',
    'diagnostics/performance-traces/GLOBAL-ABCD-EFGH/chromium-trace.json',
    'bots/cindy-default/workspace/.git/hooks/fsmonitor-watchman.sample',
  ]) {
    assert(win.join(legacy, owner, file).length >= 260);
    assert(win.join(compact, owner, file).length < 260);
  }
});
