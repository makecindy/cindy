import { constants, promises as fs } from 'node:fs';
import type { BigIntStats } from 'node:fs';
import path from 'node:path';
import mime from 'mime';

/** The byte POST transport. The desktop injects its proxy-aware fetch; the default is the runtime's fetch. */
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
  if (!stat.isFile() || !stat.ino || !stat.size || stat.size > 100n * 1024n * 1024n)
    throw new Error('FILE_EMPTY_OR_TOO_LARGE');
  return { realPath, snapshot: { length: Number(stat.size), revision: revision(stat) } };
}

export async function inspectSlackFile(root: string, file: string): Promise<SlackFileSnapshot> {
  return (await identify(root, file)).snapshot;
}

/** Called on the file owner. The remote RPC never returns bytes or the private URL. */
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
  let bytes: Buffer<ArrayBuffer>;
  try {
    if (
      revision(await handle.stat({ bigint: true })) !== expected.revision ||
      (await identify(root, file)).realPath !== realPath
    )
      throw new Error('FILE_CHANGED');
    bytes = Buffer.alloc(expected.length);
    let offset = 0;
    while (offset < bytes.length) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.length - offset, offset);
      if (!bytesRead) throw new Error('FILE_CHANGED');
      offset += bytesRead;
    }
    if (revision(await handle.stat({ bigint: true })) !== expected.revision) throw new Error('FILE_CHANGED');
  } finally {
    await handle.close();
  }
  await assertCurrent();
  const timeout = AbortSignal.timeout(120_000);
  const send: SlackUploadFetch = fetchImpl ?? fetch;
  const response = await send(address, {
    method: 'POST',
    redirect: 'error',
    credentials: 'omit',
    headers: {
      'Content-Type': mime.getType(file) ?? 'application/octet-stream',
      'Content-Length': String(bytes.length),
    },
    body: bytes,
    signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
  });
  await response.body?.cancel();
  if (!response.ok) throw new Error('BYTE_UPLOAD_FAILED');
}
