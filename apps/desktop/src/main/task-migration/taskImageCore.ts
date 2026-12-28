import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, realpathSync } from 'node:fs';
import { createBlobStore } from '../cindy-media/blobStore.js';
import { getBlobInfo, sessionCanRead } from '../cindy-media/ledger.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { assertTaskImageGrants } from '../localDb/taskImageGrantCore.js';
import type { TaskImageRef } from '../localDb/worker/opHandlers/taskImageRefsCore.js';
import { collectMediaUrls } from '../session-share/mediaUrlRewrite.pure.js';
import { getUserDataDir } from '../userDataPath.js';

const store = createBlobStore({ getUserDataDir });
const limit = 32 * 1024 ** 2;
type Message = { content: string; agentMeta?: string | null };
type Entry = { kind: string; scheme: string; url: string; filename: string; zipPath: string | null };
export type TaskImageProof = { database: string; refs: TaskImageRef[]; messages: ReturnType<typeof taskImageMessages> };
function conflict(): never { throw new Error('MIGRATION_ID_CONFLICT'); }
function unsupported(): never { throw new Error('MIGRATION_UNSUPPORTED'); }

function image(url: string) {
  const parsed = store.parseBlobUrl(url);
  if (!parsed || !['.png', '.webp', '.jpg'].includes(parsed.ext)) unsupported();
  const { absPath, mimeType } = store.resolveSafe(url);
  return { ...parsed, absPath, mimeType };
}

function references(text: string) {
  const urls = collectMediaUrls(text).map(entry => entry.url);
  let data: unknown;
  try { data = JSON.parse(text); } catch { return urls; }
  const normalized = collectMediaUrls(JSON.stringify(data)).map(entry => entry.url);
  if (JSON.stringify(urls) !== JSON.stringify(normalized)) unsupported();
  return urls;
}

export function taskImageUrls(rows: Message[]) {
  const urls = new Set<string>();
  const hashes = new Set<string>();
  for (const row of rows) {
    if (typeof row.content !== 'string' || (row.agentMeta && references(row.agentMeta).length)) unsupported();
    for (const url of references(row.content)) {
      if (urls.has(url)) continue;
      const { hash } = image(url);
      if (hashes.has(hash) || urls.size >= 128) unsupported();
      hashes.add(hash);
      urls.add(url);
    }
  }
  return urls;
}

function verifyBytes(buffer: Buffer, url: string) {
  const { hash, ext } = image(url);
  if (!buffer.length || buffer.length > limit || createHash('sha256').update(buffer).digest('hex') !== hash) conflict();
  const valid = ext === '.png' ? buffer.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))
    : ext === '.jpg' ? buffer.subarray(0, 3).equals(Buffer.from('ffd8ff', 'hex'))
    : buffer.toString('latin1', 0, 4) === 'RIFF' && buffer.toString('latin1', 8, 12) === 'WEBP';
  if (!valid) unsupported();
}

function stamp(file: string) {
  const stat = lstatSync(file, { bigint: true });
  if (!stat.isFile() || !stat.ino || stat.nlink !== 1n) conflict();
  return [realpathSync.native(file), stat.dev, stat.ino, stat.size, stat.mtimeNs, stat.ctimeNs].join(':');
}

export async function readTaskImage(client: DbClient, url: string, check: () => void, session?: string) {
  check();
  const { hash, ext, absPath, mimeType } = image(url);
  const db = client.drizzle;
  if (session && !await sessionCanRead(hash, session, db)) conflict();
  check();
  const info = await getBlobInfo(hash, db);
  check();
  if (!info || info.ext !== ext || info.mimeType !== mimeType || info.bytes <= 0 || info.bytes > limit) conflict();
  const initial = stamp(absPath);
  const { file, totalSize } = await store.openBlobFile(url);
  try {
    check();
    if (totalSize !== info.bytes || initial !== stamp(absPath)) conflict();
    const data = Buffer.alloc(totalSize);
    let offset = 0;
    while (offset < data.length) {
      check();
      const { bytesRead } = await file.read(data, offset, data.length - offset, offset);
      if (!bytesRead) conflict();
      offset += bytesRead;
    }
    check();
    verifyBytes(data, url);
    const valid = () => {
      if (image(url).absPath !== absPath || initial !== stamp(absPath)) conflict();
    };
    valid();
    return { data, valid, hash };
  } finally { await file.close(); }
}

export async function stageTaskImages(
  messages: Message[], entries: Entry[], count: number,
  read: (file: string) => Promise<Buffer>,
  stage?: (url: string, data: Buffer, mimeType: string) => Promise<void>,
) {
  const urls = taskImageUrls(messages);
  if (urls.size !== count || count !== entries.length) unsupported();
  const refs: TaskImageRef[] = [];
  let size = 0;
  for (const [i, entry] of entries.entries()) {
    if (!urls.delete(entry.url) || entry.kind !== 'blob' || entry.scheme !== 'cindy-media') unsupported();
    const { hash, ext, mimeType } = image(entry.url);
    if (entry.filename !== hash + ext || entry.zipPath !== 'media/blobs/' + (i + 1) + '-' + hash + ext) unsupported();
    const data = await read(entry.zipPath);
    if ((size += data.length) > limit) unsupported();
    verifyBytes(data, entry.url);
    if (!stage) unsupported();
    await stage(entry.url, data, mimeType);
    refs.push({ id: randomUUID(), hash, ext, mimeType, bytes: data.length });
  }
  return refs;
}

export function taskImageMessages(rows: Array<Message & { id: string }>, refs: TaskImageRef[]) {
  const expected = new Set(refs.map(ref => store.blobUrl(ref.hash, ref.ext)));
  const seen = new Set<string>();
  const links: string[] = [];
  const ids: string[] = [];
  for (const row of rows) {
    const before = links.length;
    for (const url of references(row.content)) {
      if (!expected.has(url)) continue;
      seen.add(url);
      links.push(row.id + ':' + url);
    }
    if (links.length > before) ids.push(row.id);
    if (ids.length > 512) unsupported();
  }
  if (!expected.size || seen.size !== refs.length) conflict();
  return { ids, digest: createHash('sha256').update(JSON.stringify(links.sort())).digest('hex') };
}

export async function verifyTaskImages(client: DbClient, id: string, proof: TaskImageProof, check: () => void) {
  if (!Array.isArray(proof.refs) || !proof.refs.length || proof.refs.length > 128) conflict();
  const pins: Array<() => void> = [];
  let size = 0;
  for (const ref of proof.refs) {
    if (typeof ref.id !== 'string' || !/^[a-f0-9-]{36}$/.test(ref.id)) conflict();
    const url = store.blobUrl(ref.hash, ref.ext);
    if (image(url).mimeType !== ref.mimeType || !Number.isSafeInteger(ref.bytes) ||
        ref.bytes <= 0 || (size += ref.bytes) > limit) conflict();
    const { data, valid } = await readTaskImage(client, url, check, id);
    if (data.length !== ref.bytes) conflict();
    pins.push(valid);
  }
  check();
  const { ids, digest } = proof.messages;
  if (!Array.isArray(ids) || ids.length < 1 || ids.length > 512 || new Set(ids).size !== ids.length ||
      ids.some(id => typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id))) conflict();
  const rows = await client.query<{ id: string; content: string }>(
    'SELECT id, content FROM messages WHERE session_id=? AND id IN (' + ids.map(() => '?').join(',') + ')', [id, ...ids],
  );
  check();
  if (rows.length !== ids.length || taskImageMessages(rows, proof.refs).digest !== digest) conflict();
  return () => {
    for (const pin of pins) pin();
    assertTaskImageGrants(client, id, proof.refs);
  };
}
