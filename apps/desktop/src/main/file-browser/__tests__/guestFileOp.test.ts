import { expect, it, vi } from 'vitest';
import { admitGuestFileOp } from '../deviceOpLocalCore.js';

const scopeFor = (assertReachable = vi.fn(async () => {})) => ({ exclude: ['private'], accepts: (relPath: string) => relPath !== 'private', assertReachable });

it.each([
  [{ op: 'readFile', relPath: 'src/a.txt' }, false, ['src/a.txt']],
  [{ op: 'listDir' }, false, ['']],
  [{ op: 'deleteEntry', relPath: 'src/a.txt' }, true, ['src/a.txt']],
  [{ op: 'renameEntry', fromRel: 'src/a.txt', toRel: 'src/b.txt', relPath: 'ignored' }, true, ['src/a.txt', 'src/b.txt']],
  [{ op: 'listAllFiles', relPath: 'ignored' }, false, ['']],
  [{ op: 'searchCollect', relPath: 'ignored' }, false, ['']],
])('checks every place %j touches before a guest file operation runs', async (args, write, places) => {
  const scope = scopeFor();
  expect(await admitGuestFileOp(scope, args, write)).toEqual({ searchExclude: scope.exclude, accepts: scope.accepts });
  expect(scope.assertReachable).toHaveBeenCalledExactlyOnceWith(places, write);
});

it('passes the refusal on', async () => {
  const refusal = new Error('[PERMISSION_DENIED] not available');
  await expect(admitGuestFileOp(scopeFor(vi.fn(async () => { throw refusal; })), { op: 'readFile', relPath: 'private/a.txt' }, false)).rejects.toBe(refusal);
});
