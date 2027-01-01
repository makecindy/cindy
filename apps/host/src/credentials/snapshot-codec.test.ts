import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { invokeSnapshotCodec } from './snapshot-codec.js';

test('the packaged frame entry round trips a whole multi-byte snapshot above 1 MiB', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-byok-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const main = fileURLToPath(new URL('./electron-codec.cjs', import.meta.url));
  const fake = join(root, 'fixture.cjs');
  await writeFile(fake, `const Module = require('node:module');
const load = Module._load;
Module._load = function (id, ...args) {
  if (id !== 'electron') return load.call(this, id, ...args);
  return { app: { setPath(){}, setName(){}, whenReady: async () => {}, quit(){}, exit: process.exit },
    safeStorage: { isEncryptionAvailable: () => true, encryptString: s => Buffer.concat([Buffer.from('fixture:'), Buffer.from(s)]),
      decryptString: b => b.toString().slice(8) } };
};
require(${JSON.stringify(main)});`);
  const source = Buffer.from('合成数据'.repeat(120000));
  const cipher = await invokeSnapshotCodec(process.execPath, fake, process.env, 'encrypt', source);
  assert.deepEqual(cipher, Buffer.concat([Buffer.from('fixture:'), source]));
  assert.deepEqual(await invokeSnapshotCodec(process.execPath, fake, process.env, 'decrypt', cipher), source);
});

test('a complete frame and a clean exit are independently required', async t => {
  const root = await mkdtemp(join(tmpdir(), 'cindy-byok-frame-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const file = join(root, 'reply.cjs');
  await writeFile(file, `process.stdin.resume();
process.stdin.on('end', () => {
 const head = Buffer.alloc(9); head[0] = 1; head.writeBigUInt64BE(3n, 1);
 process.stdout.write(Buffer.concat([head, Buffer.from(process.env.REPLY)]), () => process.exit(Number(process.env.EXIT)));
});`);
  for (const [reply, exit] of [['ab', '0'], ['abcd', '0'], ['abc', '1']]) {
    await assert.rejects(invokeSnapshotCodec(process.execPath, file, { ...process.env, REPLY: reply, EXIT: exit },
      'decrypt', Buffer.from('fixture')), /CREDENTIAL_STORE_UNAVAILABLE/);
  }
  await assert.rejects(invokeSnapshotCodec(join(root, 'missing'), file, process.env, 'decrypt', Buffer.from('fixture')));
});
