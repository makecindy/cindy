import { constants, promises as fs } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import mime from 'mime';
import { SLACK_UPLOAD_TIMEOUT_MS } from './protocol.js';

const SLACK_MAX_BYTES = 1_000_000_000n;
const CHUNK_BYTES = 1024 * 1024;

export type SlackUploadFetch = (input: string, init: RequestInit) => Promise<Response>;

export interface SlackFileSnapshot {
  length: number;
  revision: string;
}

function revision(st: BigIntStats) {
  return [st.dev, st.ino, st.size, st.mtimeNs, st.ctimeNs].join(':');
}

async function identify(root: string, file: string) {
  const [realRoot, realPath] = await Promise.all([fs.realpath(root), fs.realpath(path.resolve(root, file))]);
  const relative = path.relative(realRoot, realPath);
  if (!relative || relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative))
    throw new Error('FILE_ACCESS_DENIED');
  const stat = await fs.stat(realPath, { bigint: true });
  if (!stat.isFile() || !stat.ino || !stat.size || stat.size > SLACK_MAX_BYTES)
    throw new Error('FILE_EMPTY_OR_TOO_LARGE');
  return { realPath, snapshot: { length: Number(stat.size), revision: revision(stat) } };
}

export async function inspectSlackFile(root: string, file: string): Promise<SlackFileSnapshot> {
  return (await identify(root, file)).snapshot;
}

export async function postSlackFile(
  root: string,
  file: string,
  expected: SlackFileSnapshot,
  address: string,
  assertCurrent: () => void | Promise<void>,
  signal?: AbortSignal,
  fetchImpl?: SlackUploadFetch,
) {
  const url = URL.canParse(address) ? new URL(address) : null;
  if (
    !url ||
    url.origin !== 'https://files.slack.com' ||
    url.username ||
    url.password ||
    !url.pathname.startsWith('/upload/')
  )
    throw new Error('UPLOAD_URL_INVALID');
  const { realPath, snapshot } = await identify(root, file);
  if (expected.revision !== snapshot.revision || expected.length !== snapshot.length)
    throw new Error('FILE_CHANGED');
  const handle = await fs.open(
    realPath,
    constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0),
  );
  try {
    const verifyRevision = async () => {
      if (revision(await handle.stat({ bigint: true })) !== snapshot.revision) throw new Error('FILE_CHANGED');
    };
    await verifyRevision();
    if ((await identify(root, file)).realPath !== realPath) throw new Error('FILE_CHANGED');
    const timeout = AbortSignal.timeout(SLACK_UPLOAD_TIMEOUT_MS);
    const uploadSignal = signal ? AbortSignal.any([signal, timeout]) : timeout;
    let offset = 0;
    const readChunk = async () => {
      uploadSignal.throwIfAborted();
      const chunk = Buffer.alloc(Math.min(CHUNK_BYTES, snapshot.length - offset));
      let filled = 0;
      while (filled < chunk.length) {
        const { bytesRead } = await handle.read(chunk, filled, chunk.length - filled, offset + filled);
        if (!bytesRead) throw new Error('FILE_CHANGED');
        filled += bytesRead;
      }
      await verifyRevision();
      uploadSignal.throwIfAborted();
      offset += filled;
      return chunk;
    };
    const streaming = snapshot.length > CHUNK_BYTES;
    const body = streaming
      ? new ReadableStream<Uint8Array>({
          async pull(controller) {
            await assertCurrent();
            controller.enqueue(await readChunk());
            if (offset === snapshot.length) controller.close();
          },
        }, { highWaterMark: 0 })
      : await readChunk();
    await assertCurrent();
    const send: SlackUploadFetch = fetchImpl ?? fetch;
    const response = await send(address, {
      method: 'POST',
      redirect: 'error',
      credentials: 'omit',
      headers: {
        'Content-Type': mime.getType(file) ?? 'application/octet-stream',
        'Content-Length': String(snapshot.length),
      },
      body,
      ...(streaming ? { duplex: 'half' } : {}),
      signal: uploadSignal,
    });
    await response.body?.cancel();
    if (!response.ok || offset !== snapshot.length) throw new Error('BYTE_UPLOAD_FAILED');
    await verifyRevision();
  } finally {
    await handle.close();
  }
}
