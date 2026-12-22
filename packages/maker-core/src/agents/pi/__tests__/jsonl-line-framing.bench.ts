import { EventEmitter } from 'node:events';

import { bench, describe } from 'vitest';

import { AcpLineDecoder } from '../../acp/line-transport.js';
import { attachJsonlReader } from '../transport.js';

const PIPE_CHUNK = 64 * 1024;

function chunked(payload: Buffer, size: number): Buffer[] {
  const out: Buffer[] = [];
  for (let offset = 0; offset < payload.length; offset += size) out.push(payload.subarray(offset, offset + size));
  return out;
}

function frame(chars: number): Buffer {
  return Buffer.from(`{"type":"response","data":"${'QUJD'.repeat(Math.ceil(chars / 4)).slice(0, chars)}"}\n`, 'utf8');
}

function smallLines(count: number): Buffer {
  const rows: string[] = [];
  for (let i = 0; i < count; i += 1) {
    rows.push(JSON.stringify({ type: 'message_update', seq: i, assistantMessageEvent: { type: 'text_delta', delta: `token-${i} ` } }));
  }
  return Buffer.from(`${rows.join('\n')}\n`, 'utf8');
}

const WORKLOADS = {
  'one 12 MiB frame': chunked(frame(12 * 1024 * 1024), PIPE_CHUNK),
  'one 4 MiB frame': chunked(frame(4 * 1024 * 1024), PIPE_CHUNK),
  '20k small frames': chunked(smallLines(20_000), PIPE_CHUNK),
};

function runPi(chunks: Buffer[]): number {
  const stream = new EventEmitter() as unknown as NodeJS.ReadableStream;
  let total = 0;
  attachJsonlReader(stream, (line) => { total += line.length; });
  for (const chunk of chunks) (stream as unknown as EventEmitter).emit('data', chunk);
  (stream as unknown as EventEmitter).emit('end');
  return total;
}

function runAcp(chunks: Buffer[]): number {
  let total = 0;
  const decoder = new AcpLineDecoder((line) => { total += line.length; });
  for (const chunk of chunks) decoder.push(chunk);
  decoder.flush();
  return total;
}

for (const [name, chunks] of Object.entries(WORKLOADS)) {
  describe(name, () => {
    bench('pi attachJsonlReader', () => { runPi(chunks); }, { iterations: 5, warmupIterations: 1 });
    bench('acp AcpLineDecoder', () => { runAcp(chunks); }, { iterations: 5, warmupIterations: 1 });
  });
}
