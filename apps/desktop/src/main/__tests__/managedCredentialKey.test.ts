import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { PassThrough } from 'node:stream';
import { pathToFileURL } from 'node:url';
import path from 'node:path';
import { expect, it } from 'vitest';
import { sendCredentialKey } from '../managedCredentialKey';

const posix = it.skipIf(process.platform === 'win32');
const source = pathToFileURL(path.resolve(import.meta.dirname, '../managedCredentialKey.ts')).href;
const key = Buffer.from('00112233445566778899aabbccddeeff', 'hex');

function receiver(channel: 'pipe' | 'ignore', timeoutMs = 10_000) {
  const child = spawn(process.execPath, ['--input-type=module', '--no-warnings', '-e',
    `const { receiveCredentialKey } = await import(${JSON.stringify(source)});
     try { process.stdout.write((await receiveCredentialKey(3, ${timeoutMs})).toString('hex')); }
     catch (error) { process.stdout.write('refused:' + error.message); }`],
  { stdio: ['ignore', 'pipe', 'inherit', channel] });
  let output = '';
  child.stdout!.on('data', chunk => { output += chunk; });
  return { child, pipe: child.stdio[3] as PassThrough, result: once(child, 'close').then(() => output) };
}

posix('delivers the key through an inherited pipe without leaving the sender open', async () => {
  const { child, pipe, result } = receiver('pipe');
  await once(child, 'spawn');
  await sendCredentialKey(pipe, key);
  expect(pipe.destroyed).toBe(true);
  expect(await result).toBe(key.toString('hex'));
});

posix.each([
  ['nothing', Buffer.alloc(0)],
  ['a cut-off key', Buffer.concat([Buffer.from('cindy-credential-key-v1\n'), key.subarray(1)])],
  ['trailing data', Buffer.concat([Buffer.from('cindy-credential-key-v1\n'), key, Buffer.from('x')])],
  ['another format', Buffer.concat([Buffer.from('cindy-credential-key-v2\n'), key])],
])('refuses a channel that carries %s', async (_, frame) => {
  const { pipe, result } = receiver('pipe');
  pipe.end(frame);
  expect(await result).toBe('refused:Invalid credential key frame');
});

posix('refuses to start without a channel and does not wait forever for a silent one', async () => {
  expect(await receiver('ignore').result).toMatch(/^refused:/);
  const silent = receiver('pipe', 200);
  expect(await silent.result).toMatch(/^refused:.*abort/i);
  silent.pipe.destroy();
});

it('reports a receiver that is already gone and rejects a key of the wrong size', async () => {
  const gone = new PassThrough();
  gone.destroy(new Error('EPIPE'));
  gone.on('error', () => {});
  await expect(sendCredentialKey(gone, key)).rejects.toThrow();
  await expect(sendCredentialKey(new PassThrough(), key.subarray(1))).rejects.toThrow('Invalid credential key');
});
