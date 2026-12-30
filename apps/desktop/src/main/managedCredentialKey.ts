import { fstatSync } from 'node:fs';
import { Socket } from 'node:net';
import { addAbortSignal, type Writable } from 'node:stream';
import { finished } from 'node:stream/promises';

const HEADER = Buffer.from('cindy-credential-key-v1\n');
const KEY_BYTES = 16;
const FRAME_BYTES = HEADER.length + KEY_BYTES;
export const CREDENTIAL_KEY_FD = 3;

export async function sendCredentialKey(stream: Writable, key: Buffer) {
  if (key.length !== KEY_BYTES) throw new Error('Invalid credential key');
  const frame = Buffer.concat([HEADER, key]);
  try {
    stream.end(frame);
    await finished(stream, { readable: false });
  } finally {
    frame.fill(0);
    stream.destroy();
  }
}

export async function receiveCredentialKey(fd = CREDENTIAL_KEY_FD, timeoutMs = 10_000): Promise<Buffer> {
  if (!fstatSync(fd).isSocket()) throw new Error('Credential key channel is missing');
  const socket = addAbortSignal(AbortSignal.timeout(timeoutMs), new Socket({ fd, readable: true, writable: false }));
  const frame = Buffer.alloc(FRAME_BYTES);
  let size = 0;
  try {
    for await (const chunk of socket as AsyncIterable<Buffer>) {
      if (size + chunk.length <= FRAME_BYTES) chunk.copy(frame, size);
      size += chunk.length;
      chunk.fill(0);
    }
    if (size !== FRAME_BYTES || !frame.subarray(0, HEADER.length).equals(HEADER)) throw new Error('Invalid credential key frame');
    return Buffer.from(frame.subarray(HEADER.length));
  } finally {
    frame.fill(0);
    socket.destroy();
  }
}
