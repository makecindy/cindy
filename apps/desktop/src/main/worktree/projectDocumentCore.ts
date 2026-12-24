import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { marked } from 'marked';
import { markdownToDocxBuffer } from '@cindy/mcps/markdown-docx';
import { chatAttachmentCacheRoot, chatAttachmentOwnerCacheRoot } from '../cindy-media/profileCachePaths.js';
import { getUserDataDir } from '../userDataPath.js';
import type { WorktreeMeta } from './types.js';

function validateBody(value: unknown, bytes: number): asserts value is string {
  if (typeof value !== 'string' || !value.trim() || Buffer.byteLength(value) > bytes ||
    /[\0\p{Cf}]|(?:[a-z][a-z0-9+.-]*:\/\/|file:|data:|javascript:|www\.)/iu.test(value)) {
    throw new Error('Expected bounded document text without external resources');
  }
  const tokens = marked.lexer(value);
  if (Object.keys(tokens.links).length) throw new Error('Document references are not allowed');
  marked.walkTokens(tokens, token => {
    if (['image', 'link', 'html', 'def'].includes(token.type)) throw new Error('Document links and resources are not allowed');
  });
}

function contains(parent: string, target: string): boolean {
  const relative = path.relative(parent, target);
  return !path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep);
}

async function privateDirectory(directory: string, guard: () => void) {
  guard();
  await fs.mkdir(directory, { mode: 0o700 }).catch(error => {
    if (error.code !== 'EEXIST') throw error;
  });
  const stat = await fs.lstat(directory, { bigint: true });
  if (!stat.isDirectory() || await fs.realpath(directory) !== directory) throw new Error('Invalid attachment directory');
  return stat;
}

async function attachmentDirectory(meta: WorktreeMeta, ownerId: string, guard: () => void) {
  const [profile, repo, reservation] = await Promise.all([
    fs.realpath(getUserDataDir()), fs.realpath(meta.baseRepo), fs.realpath(meta.path),
  ]);
  const cache = chatAttachmentCacheRoot(profile);
  const directory = chatAttachmentOwnerCacheRoot(profile, ownerId);
  if ([repo, reservation].some(root => contains(root, cache) || contains(cache, root))) {
    throw new Error('Attachment directory overlaps the project');
  }
  await privateDirectory(cache, guard);
  const parent = await privateDirectory(directory, guard);
  return { directory, parent };
}

export async function projectPluginResultRoot(meta: WorktreeMeta, guard: () => void): Promise<string> {
  const ownerId = meta.ownerStamp?.dataOwnerId;
  if (!ownerId || !meta.sessionId || !meta.generation || !meta.pendingCommit) throw new Error('Invalid plugin result scope');
  const { directory } = await attachmentDirectory(meta, ownerId, guard);
  const key = createHash('sha256').update(JSON.stringify([meta.sessionId, meta.generation, meta.pendingCommit])).digest('hex');
  const root = path.join(directory, 'plugin-' + key);
  await privateDirectory(root, guard);
  guard();
  return root;
}

export async function writeProjectDocument(
  meta: WorktreeMeta, args: Record<string, unknown>, guard: () => void,
): Promise<string> {
  guard();
  const ownerId = meta.ownerStamp?.dataOwnerId;
  const { content, format, title } = args;
  if (!ownerId || !meta.sessionId || !meta.pendingCommit || Object.keys(args).some(k => !['format', 'content', 'title'].includes(k))
    || (format !== 'docx' && format !== 'md' && format !== 'txt')) throw new Error('Invalid document request');
  validateBody(content, 256 * 1024);
  if (title !== undefined) {
    validateBody(title, 256);
    if (/[\r\n]/.test(title)) throw new Error('Invalid document title');
  }
  const data = format === 'docx'
    ? await markdownToDocxBuffer(content, { title })
    : Buffer.from((title ? (format === 'md' ? '# ' : '') + title + '\n\n' : '') + content);
  const { directory, parent } = await attachmentDirectory(meta, ownerId, guard);
  const assertCurrent = async () => {
    const current = await fs.lstat(directory, { bigint: true });
    if (!current.isDirectory() || current.dev !== parent.dev || current.ino !== parent.ino
      || await fs.realpath(directory) !== directory) throw new Error('Attachment directory changed');
    guard();
  };
  const task = createHash('sha256').update(meta.sessionId).digest('hex').slice(0, 16);
  const filename = randomUUID() + '-' + task + '.' + format;
  const file = path.join(directory, filename);
  const temporary = file + '.part';
  await assertCurrent();
  const output = await fs.open(temporary, 'wx', 0o600);
  let published = false;
  try {
    const original = await output.stat({ bigint: true });
    const sameFile = async (candidate: string) => {
      const actual = await fs.lstat(candidate, { bigint: true });
      return actual.isFile() && actual.dev === original.dev && actual.ino === original.ino;
    };
    try {
      await assertCurrent();
      await output.writeFile(data);
      await output.sync();
      if (!await sameFile(temporary)) throw new Error('Staged attachment changed');
      await assertCurrent();
      await fs.link(temporary, file);
      published = true;
      if (!await sameFile(file)) throw new Error('Published attachment changed');
      await assertCurrent();
    } catch (error) {
      if (published && await sameFile(file).catch(() => false)) await fs.unlink(file).catch(() => undefined);
      throw error;
    } finally {
      if (await sameFile(temporary).catch(() => false)) await fs.unlink(temporary).catch(() => undefined);
    }
  } finally {
    await output.close();
  }
  const url = pathToFileURL(file).href.replaceAll('(', '%28').replaceAll(')', '%29');
  return JSON.stringify({ format, path: file, size: data.length, url, markdown: '[document.' + format + '](' + url + ')' });
}
