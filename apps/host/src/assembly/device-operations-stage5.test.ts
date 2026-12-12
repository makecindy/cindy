import assert from 'node:assert/strict';
import test from 'node:test';
import { mkdtemp, open, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { bindDeviceTransfer } from './device-operations-stage5.js';

test('only the admitted handle and original executor can commit file bytes', async () => {
  const dir = await realpath(await mkdtemp(path.join(os.tmpdir(), 'device-operations-')));
  const file = await open(path.join(dir, 'fixture'), 'wx+');
  try {
    let valid = true;
    const lease = {profile: dir, assertCurrent() { if (!valid) throw new Error('retired'); }};
    const original = {
      assertCurrent() {}, consumed() {}, written() {}, sink: {file, busy:false, offset:0, size:3},
      source: {file, busy:false, fileSize:3, start:0, size:3, absPath:path.join(dir,'fixture'), version:'fixture', offset:0},
    };
    let executor = original;
    const handle = bindDeviceTransfer(dir, () => executor, lease);
    await handle.write(0, 'eA==');
    valid = false;
    await assert.rejects(handle.write(1, 'eg=='), /retired/);
    valid = true;
    executor = {...original};
    await assert.rejects(handle.write(1, 'eQ=='), /EXECUTOR_CHANGED/);
    const output = Buffer.alloc(3);
    const {bytesRead} = await file.read(output, 0, 3, 0);
    assert.equal(bytesRead, 1);
    assert.equal(output.subarray(0, bytesRead).toString(), 'x');
    assert.equal(original.sink.offset, 1);
  } finally {
    await file.close();
    await rm(dir, {recursive:true, force:true});
  }
});
