import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { win32 } from 'node:path';
import type { Proc } from './windows-sources.ts';

type Identity = Pick<Proc, 'pid' | 'birth' | 'image' | 'parent'>;
export function cooperativeProbe(install: string, image: string) {
  const relative = win32.relative(install, image);
  assert.ok(win32.isAbsolute(install) && win32.isAbsolute(image) && (/^\.\.(?:\\|$)/.test(relative) || win32.isAbsolute(relative)));
  assert.doesNotMatch(win32.basename(image), /cindy/i);
  const namespace = 'upgrade-fixture-' + randomUUID();
  let first: { sender: Identity; target: string } | undefined;
  let closed = false;
  return {
    namespace,
    forward(scope: string, target: string, sender: Identity) {
      assert.ok(!closed && !first && scope === namespace, 'invalid fixture handoff');
      first = { sender: { ...sender }, target };
    },
    async release(observed: Identity, exe: string, updaterPid: number, lines: string[], living: () => Promise<number[]>) {
      assert.ok(!closed && first && first.sender.pid > 0 && first.sender.birth && observed.parent === updaterPid, 'injection-missed');
      assert.equal(win32.relative(exe, observed.image), '', 'injection-missed');
      assert.equal(win32.relative(exe, first.target), '', 'injection-missed');
      assert.deepEqual(first.sender, observed, 'injection-missed');
      assert.ok(lines.some(s => s.startsWith('[installer] LAUNCH VERIFIED:')) &&
        !lines.some(s => s.startsWith('[installer] install failed:')), 'injection-missed');
      assert.deepEqual(await living(), [], 'new main still running');
      closed = true;
    },
  };
}
