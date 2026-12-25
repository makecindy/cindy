import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getSensitiveMediaBlocklist, isPathAllowedAgainst } from '../filePathPolicy.js';
import { createHash } from 'node:crypto';
import { parseToolResultPayload } from '@cindy/maker-shared/payload-summary';
import { buildLooseUrl, extractLoosePath } from '../session-share/mediaUrlRewrite.pure.js';
import type { CompanionMirrorAttachment } from './mirror.js';

export const REPLY_ARTIFACTS_MAX = 8;

const PRODUCED_IMAGE_EXT = /\.(png|jpe?g|gif|webp)$/i;
const BLOB_URL = /\bcindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+/g;
const DELIVERABLE_EXT = new Set([
  'docx', 'doc', 'xlsx', 'xls', 'pptx', 'ppt', 'pages', 'numbers', 'key', 'pdf', 'csv', 'tsv', 'zip', 'md',
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'heic', 'bmp',
  'mp3', 'wav', 'm4a', 'aac', 'ogg', 'flac', 'mp4', 'mov', 'webm', 'm4v',
]);
const MIME_BY_EXT: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', heic: 'image/heic', bmp: 'image/bmp',
  pdf: 'application/pdf', zip: 'application/zip', csv: 'text/csv', tsv: 'text/tab-separated-values', md: 'text/markdown',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', aac: 'audio/aac', ogg: 'audio/ogg', flac: 'audio/flac',
  mp4: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm', m4v: 'video/x-m4v',
  docx: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx: 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
};
const isDeliverablePath = (candidate: string) => DELIVERABLE_EXT.has(/\.([A-Za-z0-9]{1,8})$/.exec(candidate)?.[1]?.toLowerCase() ?? '');
const NETWORK_PATH = /^[\\/]{2}|^[\\/]\?\?[\\/]/;

export interface ReplyReferences { blobs: string[]; paths: string[] }

export function collectReplyReferences(text: string): ReplyReferences {
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  const blobs = [...new Set(prose.match(BLOB_URL) ?? [])];
  const paths: string[] = [];
  const add = (candidate: string | null) => {
    if (candidate && !candidate.includes('\0') && isDeliverablePath(candidate) && !paths.includes(candidate)) paths.push(candidate);
  };
  for (const match of prose.matchAll(/\]\(\s*<?([^)>\n]+?)>?(?:\s+"[^"]*")?\s*\)/g)) {
    const target = match[1]!.trim();
    if (target.startsWith('xdt-file://')) {
      add(extractLoosePath(target) ?? hostlessFilePath(target));
    } else if (target.startsWith('file:///')) {
      try { add(fileURLToPath(target)); } catch { continue; }
    } else if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(target) && !target.startsWith('#') && !target.startsWith('mailto:')) {
      add(safeDecode(target.split(/[?#]/, 1)[0]!));
    }
  }
  for (const raw of prose.split(/[\s"'`<>()[\]{}|，。；：！？、]+/)) {
    const token = raw.replace(/[.,;:]+$/, '');
    if (!token || token.includes('://')) continue;
    const bare = token.replace(/^[\u3400-\u9fff\uff00-\uffef]+/, '');
    for (const candidate of new Set([token, bare, token.replace(/[\u3400-\u9fff\uff00-\uffef]+$/, ''), bare.replace(/[\u3400-\u9fff\uff00-\uffef]+$/, '')])) {
      if (/[\\/]/.test(candidate) ? candidate.length > 1 : /^[\p{L}\p{N}_.@ -]+$/u.test(candidate)) add(candidate);
    }
  }
  return { blobs, paths };
}

export function toolResultImageUrls(rawContent: string | null): string[] {
  if (!rawContent) return [];
  let text = rawContent;
  try {
    const once: unknown = JSON.parse(text);
    if (typeof once === 'string') text = once;
  } catch { return []; }
  const record = parseToolResultPayload(text);
  if (!record || record._xdt_render_image === false) return [];
  const produced = Array.isArray(record.xdt_media_produced) ? record.xdt_media_produced.filter(url => typeof url === 'string' && PRODUCED_IMAGE_EXT.test(url)) : [];
  const candidates = [record.xdt_image_url, ...(Array.isArray(record.xdt_image_urls) ? record.xdt_image_urls : []), ...produced];
  return [...new Set(candidates.filter((url): url is string => typeof url === 'string' && /^cindy-media:\/\/blobs\/[0-9a-f]{64}\.[a-z0-9]+$/.test(url)))];
}

const ATTACHMENT_NAME_MAX = 60;

export function blobAttachmentName(url: string, text: string, category: 'image' | 'file'): string {
  const [, hash = '', ext = ''] = /\/blobs\/([0-9a-f]{64})\.([a-z0-9]+)$/.exec(url) ?? [];
  const prose = text.replace(/```[\s\S]*?(?:```|$)/g, ' ');
  const alt = [...prose.matchAll(/!\[([^\]\n]*)\]\(\s*<?([^)>\s]+)/g)].find(match => match[2] === url)?.[1] ?? '';
  const label = alt.replace(/[\\/:*?"<>|\u0000-\u001f]/g, ' ').replace(/\s+/g, ' ').trim().slice(0, ATTACHMENT_NAME_MAX).replace(/[. ]+$/, '');
  return `${label || `${category}-${hash.slice(0, 8)}`}.${ext}`;
}

function safeDecode(value: string): string {
  try { return decodeURIComponent(value); } catch { return value; }
}

function hostlessFilePath(url: string): string | null {
  if (!url.startsWith('xdt-file:///')) return null;
  const decoded = safeDecode(url.slice('xdt-file://'.length).split(/[?#]/, 1)[0]!);
  return /^\/[A-Za-z]:[\\/]/.test(decoded) ? decoded.slice(1) : decoded;
}

function within(root: string, target: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

export function replyPathToLookup(candidate: string, root: string, impl: Pick<typeof path, 'isAbsolute' | 'join' | 'sep'> = path): string {
  if (impl.isAbsolute(candidate)) return candidate;
  return impl.join(root, impl.sep === '/' ? candidate.replace(/\\/g, '/') : candidate);
}

export interface ReplyArtifactDeps {
  roots: (sessionId: string) => Promise<string[]>;
  blob: (url: string, sessionId: string) => Promise<{ mimeType: string; size: number } | null>;
  unavailable?: (name: string) => void;
  turnArtifacts?: (sessionId: string, row: { id: string; createdAt: number }) => Promise<{ images: string[]; files: string[] }>;
  turnImages?: (sessionId: string, row: { id: string; createdAt: number }) => Promise<string[]>;
  maxBytes: number;
  log?: { warn: (message: string, meta?: Record<string, unknown>) => void };
}

export async function replyArtifactAttachments(
  row: { id: string; createdAt?: number }, text: string, sessionId: string, deps: ReplyArtifactDeps,
): Promise<CompanionMirrorAttachment[]> {
  const refs = collectReplyReferences(text);
  const artifacts = deps.turnArtifacts && row.createdAt !== undefined
    ? await deps.turnArtifacts(sessionId, { id: row.id, createdAt: row.createdAt }) : undefined;
  const delivered = new Set((artifacts?.files ?? []).flatMap(url => extractLoosePath(url) ?? []));
  refs.paths = [...new Set([...delivered, ...refs.paths])];
  const turn = deps.turnImages && row.createdAt !== undefined
    ? await deps.turnImages(sessionId, { id: row.id, createdAt: row.createdAt }).catch((error: unknown) => {
      deps.log?.warn('Turn images could not be listed', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' });
      return [] as string[];
    }) : [];
  for (const url of artifacts?.images ?? turn) if (!refs.blobs.includes(url)) refs.blobs.push(url);
  if (!refs.blobs.length && !refs.paths.length) return [];
  const out: CompanionMirrorAttachment[] = [];
  const full = () => out.length >= REPLY_ARTIFACTS_MAX;
  const addBlobs = async () => {
    for (const url of refs.blobs) {
      if (full()) break;
      try {
        const blob = await deps.blob(url, sessionId);
        if (!blob || blob.size <= 0 || blob.size > deps.maxBytes) continue;
        const category = blob.mimeType.startsWith('image/') ? 'image' : 'file';
        out.push({ id: `${row.id}:reply:${out.length}`, name: blobAttachmentName(url, text, category), category,
          mimeType: blob.mimeType, size: blob.size, url, path: null });
      } catch (error) { deps.log?.warn('Reply media not sent to the room', { code: (error as NodeJS.ErrnoException)?.code ?? 'UNKNOWN' }); }
    }
  };
  if (!delivered.size) await addBlobs();
  if (!refs.paths.length || full()) return out;
  const roots = await deps.roots(sessionId);
  const seen = new Set<string>();
  for (const candidate of refs.paths) {
    if (!roots.length || full()) break;
    if (NETWORK_PATH.test(candidate)) continue;
    try {
      const real = await fs.realpath(replyPathToLookup(candidate, roots[0]!));
      if (!isDeliverablePath(real) || !isPathAllowedAgainst(real, getSensitiveMediaBlocklist())) continue;
      if (delivered.has(candidate) && real !== candidate) continue;
      const root = roots.find(item => within(item, real));
      if (!root || seen.has(real)) continue;
      if (path.relative(root, real).split(path.sep).some(part => part.startsWith('.'))) continue;
      const stat = await fs.stat(real);
      if (!stat.isFile() || stat.nlink !== 1 || stat.size <= 0 || stat.size > deps.maxBytes) continue;
      seen.add(real);
      const ext = path.extname(real).slice(1).toLowerCase();
      const mimeType = MIME_BY_EXT[ext] ?? 'application/octet-stream';
      out.push({ id: `${row.id}:reply:${createHash('sha256').update(real).digest('hex').slice(0, 12)}`, name: path.basename(real).slice(0, 200),
        category: mimeType.startsWith('image/') ? 'image' : 'file', mimeType, size: stat.size, url: null, path: real,
        ...(delivered.has(candidate) ? { delivered: true } : {}) });
    } catch { }
  }
  for (const candidate of delivered) if (!seen.has(candidate)) deps.unavailable?.(path.basename(candidate));
  if (delivered.size) await addBlobs();
  return out;
}

const markdownLabel = (name: string) => name.replace(/[\\`*_{}[\]<>#!|]/g, '\\$&').replace(/[\r\n]+/g, ' ');

export function replyTextWithFiles(
  text: string, files: ReadonlyArray<{ name: string; url: string | null; path: string | null }>,
): string {
  const links = files.map(file => {
    if (file.url) return text.includes(file.url) ? '' : `![${markdownLabel(file.name)}](${file.url})`;
    if (file.path) return `[${markdownLabel(file.name)}](${buildLooseUrl('xdt-file', file.path)})`;
    return `[附件: ${file.name}]`;
  }).filter(Boolean);
  return [text, ...links].filter(Boolean).join('\n\n');
}
