import { formatByteSize, isTextFilePreviewCandidate, remoteFilePreviewKind, type RemoteFilePreviewKind } from './filePreview.js';
import { presentationDate, presentationText, type PresentationLocalizer } from './presentationLocalization.js';

export interface FileBrowserRemoteOpEntry {
  name: string;
  relPath: string;
  type: 'file' | 'directory';
  size: number;
  mtimeMs: number;
}

export interface FileBrowserGridItem {
  key: string;
  name: string;
  relPath: string;
  kind: 'dir' | 'file';
  previewKind?: RemoteFilePreviewKind;
  thumb: 'folder' | 'image' | 'doc' | 'generic';
  metaLabel: string;
  sizeBytes: number;
  mtimeMs: number;
}

export type FileBrowserSortMode = 'name' | 'mtime' | 'size';
export type FileBrowserViewMode = 'grid' | 'list';

export interface FileBrowserPathLevel {
  label: string;
  relPath: string;
  current: boolean;
}

export interface FileBrowserNameMatch {
  name: string;
  dirRelPath: string;
  relPath: string;
}

const IMAGE_THUMB_EXT = new Set(['png', 'jpg', 'jpeg', 'gif', 'webp', 'bmp', 'ico', 'heic', 'heif', 'avif', 'svg']);

export function normalizeRemoteOpDirEntries(value: unknown): FileBrowserRemoteOpEntry[] {
  const raw = Array.isArray(value)
    ? value
    : isRecord(value) && Array.isArray(value.entries)
      ? value.entries
      : [];
  const out: FileBrowserRemoteOpEntry[] = [];
  for (const item of raw) {
    if (!isRecord(item)) continue;
    const relPath = typeof item.relPath === 'string' ? item.relPath : null;
    const type = item.type === 'directory' || item.type === 'file' ? item.type : null;
    if (!relPath || !type) continue;
    const fallbackName = relPath.split('/').filter(Boolean).pop() ?? relPath;
    out.push({
      relPath,
      type,
      name: typeof item.name === 'string' && item.name ? item.name : fallbackName,
      size: typeof item.size === 'number' && Number.isFinite(item.size) ? item.size : 0,
      mtimeMs: typeof item.mtimeMs === 'number' && Number.isFinite(item.mtimeMs) ? item.mtimeMs : 0,
    });
  }
  return out;
}

export function buildFileBrowserGridItems(
  entries: readonly FileBrowserRemoteOpEntry[],
  sort: FileBrowserSortMode,
  nowMs: number,
  localizer?: PresentationLocalizer,
): FileBrowserGridItem[] {
  const items = entries.map((entry): FileBrowserGridItem => {
    const isDir = entry.type === 'directory';
    const previewKind = isDir ? undefined : remoteFilePreviewKind(entry.name);
    return {
      key: `${isDir ? 'dir' : 'file'}:${entry.relPath}`,
      name: entry.name,
      relPath: entry.relPath,
      kind: isDir ? 'dir' : 'file',
      previewKind,
      thumb: isDir ? 'folder' : fileThumbKind(entry.name),
      metaLabel: isDir
        ? formatFileBrowserDate(entry.mtimeMs, nowMs, localizer)
        : `${formatByteSize(entry.size)} · ${formatFileBrowserDate(entry.mtimeMs, nowMs, localizer)}`,
      sizeBytes: entry.size,
      mtimeMs: entry.mtimeMs,
    };
  });
  let collator: Intl.Collator | undefined;
  return items.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    if (sort === 'mtime' && a.mtimeMs !== b.mtimeMs) return b.mtimeMs - a.mtimeMs;
    if (sort === 'size' && a.kind === 'file' && a.sizeBytes !== b.sizeBytes) return b.sizeBytes - a.sizeBytes;
    collator ??= new Intl.Collator(undefined, { sensitivity: 'base', numeric: true });
    return collator.compare(a.name, b.name);
  });
}

export function fileThumbKind(name: string): 'image' | 'doc' | 'generic' {
  const ext = name.includes('.') ? name.split('.').pop()!.toLowerCase() : '';
  if (IMAGE_THUMB_EXT.has(ext)) return 'image';
  if (isTextFilePreviewCandidate(name)) return 'doc';
  return 'generic';
}

export function formatFileBrowserDate(
  mtimeMs: number,
  nowMs: number,
  localizer?: PresentationLocalizer,
): string {
  if (!mtimeMs) return '';
  const d = new Date(mtimeMs);
  const now = new Date(nowMs);
  const dayStart = (v: Date) => new Date(v.getFullYear(), v.getMonth(), v.getDate()).getTime();
  const diffDays = Math.round((dayStart(now) - dayStart(d)) / 86_400_000);
  const hhmm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  if (diffDays === 0) {
    return presentationText(localizer, 'files.presentation.grid.today', `Today ${hhmm}`, { time: hhmm });
  }
  if (diffDays === 1) {
    return presentationText(localizer, 'files.presentation.grid.yesterday', `Yesterday ${hhmm}`, { time: hhmm });
  }
  if (localizer?.formatDate) return presentationDate(localizer, d);
  const mm = String(d.getMonth() + 1).padStart(2, '0');
  const dd = String(d.getDate()).padStart(2, '0');
  return d.getFullYear() === now.getFullYear()
    ? `${mm}-${dd}`
    : `${d.getFullYear()}-${mm}-${dd}`;
}

export function summarizeFileBrowserGrid(items: readonly FileBrowserGridItem[]): string {
  const dirs = items.filter((item) => item.kind === 'dir').length;
  const files = items.length - dirs;
  if (items.length === 0) return '文件夹为空';
  if (dirs > 0 && files > 0) return `${dirs} 个文件夹、${files} 个文件`;
  return dirs > 0 ? `${dirs} 个文件夹` : `${files} 个文件`;
}

export function buildWorkdirPathLevels(workdirPath: string, relPath: string): FileBrowserPathLevel[] {
  const rootLabel = workdirPath.split(/[\\/]/).filter(Boolean).pop() ?? workdirPath ?? '工作目录';
  const segments = splitRelPath(relPath);
  const levels: FileBrowserPathLevel[] = [{ label: rootLabel, relPath: '', current: segments.length === 0 }];
  let current = '';
  for (let i = 0; i < segments.length; i += 1) {
    current = current ? `${current}/${segments[i]}` : segments[i];
    levels.push({ label: segments[i], relPath: current, current: i === segments.length - 1 });
  }
  return levels.reverse();
}

export function parentRelPath(relPath: string): string | null {
  const segments = splitRelPath(relPath);
  if (segments.length === 0) return null;
  return segments.slice(0, -1).join('/');
}

export function joinRelPath(dirRelPath: string, name: string): string {
  return dirRelPath ? `${dirRelPath}/${name}` : name;
}

export function filterFileNameMatches(
  files: readonly string[],
  query: string,
  limit = 50,
): FileBrowserNameMatch[] {
  const q = normalizeSearchText(query.trim());
  if (!q) return [];
  const ranked: Array<{ rank: number; match: FileBrowserNameMatch }> = [];
  for (const relPath of files) {
    const segments = splitRelPath(relPath);
    const name = segments.pop() ?? relPath;
    const searchName = normalizeSearchText(name);
    let rank: number;
    if (searchName.startsWith(q)) rank = 0;
    else if (searchName.includes(q)) rank = 1;
    else if (normalizeSearchText(relPath).includes(q)) rank = 2;
    else continue;
    ranked.push({ rank, match: { name, dirRelPath: segments.join('/'), relPath } });
  }
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.match.relPath.length !== b.match.relPath.length) return a.match.relPath.length - b.match.relPath.length;
    return a.match.relPath.localeCompare(b.match.relPath);
  });
  return ranked.slice(0, limit).map((item) => item.match);
}

export interface FileNameSearchIndex {
  names: string[];
  paths: string[];
  metas: FileBrowserNameMatch[];
}

export function precomputeFileNameSearchIndex(files: readonly string[]): FileNameSearchIndex {
  const names: string[] = [];
  const paths: string[] = [];
  const metas: FileBrowserNameMatch[] = [];
  for (const relPath of files) {
    const segments = splitRelPath(relPath);
    const name = segments.pop() ?? relPath;
    names.push(normalizeSearchText(name));
    paths.push(normalizeSearchText(relPath));
    metas.push({ name, dirRelPath: segments.join('/'), relPath });
  }
  return { names, paths, metas };
}

export function filterFileNameMatchesFromIndex(
  index: FileNameSearchIndex,
  query: string,
  limit = 50,
): FileBrowserNameMatch[] {
  const q = normalizeSearchText(query.trim());
  if (!q) return [];
  const ranked: Array<{ rank: number; match: FileBrowserNameMatch }> = [];
  for (let i = 0; i < index.names.length; i += 1) {
    const searchName = index.names[i];
    let rank: number;
    if (searchName.startsWith(q)) rank = 0;
    else if (searchName.includes(q)) rank = 1;
    else if (index.paths[i].includes(q)) rank = 2;
    else continue;
    ranked.push({ rank, match: index.metas[i] });
  }
  ranked.sort((a, b) => {
    if (a.rank !== b.rank) return a.rank - b.rank;
    if (a.match.relPath.length !== b.match.relPath.length) return a.match.relPath.length - b.match.relPath.length;
    return a.match.relPath.localeCompare(b.match.relPath);
  });
  return ranked.slice(0, limit).map((item) => item.match);
}

function normalizeSearchText(text: string): string {
  return text.toLowerCase().normalize('NFC');
}

function splitRelPath(relPath: string): string[] {
  return relPath.split('/').filter((part) => part.length > 0 && part !== '.');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}
