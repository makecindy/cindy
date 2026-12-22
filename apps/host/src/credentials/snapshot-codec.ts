import { spawn } from 'node:child_process';
import { constants } from 'node:buffer';
import { pipeline } from 'node:stream/promises';

const blockSize = 64 * 1024;
const failure = () => new Error('CREDENTIAL_STORE_UNAVAILABLE');
let current: Promise<unknown> = Promise.resolve();

function* frame(bytes: Buffer) {
  const header = Buffer.alloc(9);
  header[0] = 1;
  header.writeBigUInt64BE(BigInt(bytes.length), 1);
  yield header;
  for (let offset = 0; offset < bytes.length; offset += blockSize)
    yield bytes.subarray(offset, offset + blockSize);
}

async function receive(stream: AsyncIterable<Buffer>, limit: number) {
  const header = Buffer.alloc(9);
  let filled = 0;
  let expected = 0;
  let size = 0;
  const chunks: Buffer[] = [];
  for await (let bytes of stream) {
    if (filled < header.length) {
      const copied = bytes.copy(header, filled, 0, header.length - filled);
      filled += copied;
      bytes = bytes.subarray(copied);
      if (filled < header.length) continue;
      expected = Number(header.readBigUInt64BE(1));
      if (header[0] !== 1 || !Number.isSafeInteger(expected) || expected > limit) throw failure();
    }
    size += bytes.length;
    if (size > expected) throw failure();
    chunks.push(bytes);
  }
  if (filled !== header.length || size !== expected) throw failure();
  return Buffer.concat(chunks, size);
}

export function invokeSnapshotCodec(binary: string, script: string, env: NodeJS.ProcessEnv,
  operation: 'encrypt' | 'decrypt', bytes: Buffer): Promise<Buffer> {
  const execute = async () => {
    const child = spawn(binary, [script, '--byok-frame', operation], { env, windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
    const closed = new Promise<void>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', code => code === 0 ? resolve() : reject(failure()));
    });
    const timeout = setTimeout(() => child.kill('SIGKILL'), 30_000);
    try {
      const [, result] = await Promise.all([
        pipeline(frame(bytes), child.stdin),
        receive(child.stdout, constants.MAX_LENGTH),
        closed,
      ]);
      return result;
    } catch {
      child.kill('SIGKILL');
      await closed.catch(() => {});
      throw failure();
    } finally {
      clearTimeout(timeout);
    }
  };
  const result = current.then(execute);
  current = result.then(() => {}, () => {});
  return result;
}
