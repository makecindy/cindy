import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { getDefaultImageResizer } from '@cindy/maker-core';

import { findClosestEditMatch, formatEditDiff } from './editFeedback';
import { onLines } from './lines';

export const EXECUTOR_RAW_READ_MAX_BYTES = 16 * 1024 * 1024;
export const CC_READ_MAX_FULL_BYTES = 256 * 1024;
export const CC_READ_DEFAULT_LIMIT = 2000;
export const CC_READ_MAX_LINE_CHARS = 2000;
const CC_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
export const CC_VIDEO_MAX_BYTES = 16 * 1024 * 1024;
const CC_PDF_MAX_BYTES = 32 * 1024 * 1024;
export const CC_PDF_MAX_PAGES_PER_READ = 20;
export const CC_PDF_MAX_CHARS = 100_000;

const IMAGE_MIME: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.jfif': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};
const CONVERTIBLE_IMAGE_EXTENSIONS = new Set(['.bmp', '.avif', '.ico', '.tiff', '.tif', '.heic', '.heif']);

const VIDEO_MIME: Record<string, string> = {
  '.mp4': 'video/mp4',
  '.m4v': 'video/mp4',
  '.mov': 'video/quicktime',
  '.webm': 'video/webm',
  '.mpeg': 'video/mpeg',
  '.mpg': 'video/mpeg',
  '.avi': 'video/x-msvideo',
  '.3gp': 'video/3gpp',
};

export type ToolContent =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string }
  | { type: 'resource'; resource: { uri: string; mimeType: string; blob: string } };

export interface ToolResult {
  content: ToolContent[];
  isError?: boolean;
}

export class ExecutorToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ExecutorToolError';
  }
}

export function textResult(text: string, isError = false): ToolResult {
  return { content: [{ type: 'text', text }], ...(isError ? { isError: true } : {}) };
}

export async function rawReadFile(absPath: string): Promise<Buffer> {
  const stat = await fsp.stat(absPath);
  if (stat.isDirectory()) throw Object.assign(new Error(`EISDIR: illegal operation on a directory, read '${absPath}'`), { code: 'EISDIR' });
  if (stat.size > EXECUTOR_RAW_READ_MAX_BYTES) {
    throw new ExecutorToolError(`File is too large to read through the remote connection (${stat.size} bytes, limit ${EXECUTOR_RAW_READ_MAX_BYTES}).`);
  }
  return fsp.readFile(absPath);
}

function utf8OrNull(data: Buffer): string | null {
  const text = data.toString('utf8');
  return Buffer.from(text, 'utf8').equals(data) ? text : null;
}

function textOrNull(data: Buffer): string | null {
  return data.includes(0) ? null : utf8OrNull(data);
}

function notUtf8Result(displayPath: string): ToolResult {
  return textResult(
    `Cannot edit ${displayPath}: the file is not valid UTF-8, so editing it as text would damage its contents. Use Bash with a tool that keeps the file's original encoding instead.`,
    true,
  );
}

export async function readExistingText(absPath: string): Promise<string | null> {
  try {
    const stat = await fsp.stat(absPath);
    if (!stat.isFile() || stat.size > EXECUTOR_RAW_READ_MAX_BYTES) return null;
    return textOrNull(await fsp.readFile(absPath));
  } catch {
    return null;
  }
}

export function readExistingTextSync(absPath: string): string | null {
  try {
    const stat = fs.statSync(absPath);
    if (!stat.isFile() || stat.size > EXECUTOR_RAW_READ_MAX_BYTES) return null;
    return textOrNull(fs.readFileSync(absPath));
  } catch {
    return null;
  }
}

export async function rawAccess(absPath: string, mode: 'read' | 'write'): Promise<void> {
  await fsp.access(absPath, mode === 'write' ? fs.constants.R_OK | fs.constants.W_OK : fs.constants.R_OK);
}

export async function rawWriteFile(absPath: string, data: Buffer): Promise<void> {
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  await fsp.writeFile(absPath, data);
}

export async function rawMkdir(absPath: string): Promise<void> {
  await fsp.mkdir(absPath, { recursive: true });
}

export interface RawStat {
  type: 'file' | 'directory' | 'symlink' | 'other';
  size: number;
  mtimeMs: number;
}

export async function rawStat(absPath: string): Promise<RawStat> {
  const stat = await fsp.stat(absPath);
  return {
    type: stat.isFile() ? 'file' : stat.isDirectory() ? 'directory' : stat.isSymbolicLink() ? 'symlink' : 'other',
    size: stat.size,
    mtimeMs: stat.mtimeMs,
  };
}

export async function rawReaddir(absPath: string): Promise<string[]> {
  return fsp.readdir(absPath);
}

const GIT_LFS_POINTER_MAX_BYTES = 1024;
const GIT_LFS_POINTER_PREFIX = 'version https://git-lfs.github.com/spec/v1';

function detectImageMimeFromBytes(b: Buffer): string | null {
  if (b.length >= 8 && b.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (b.length >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return 'image/jpeg';
  if (b.length >= 6 && (b.subarray(0, 6).toString('latin1') === 'GIF87a' || b.subarray(0, 6).toString('latin1') === 'GIF89a')) return 'image/gif';
  if (b.length >= 12 && b.subarray(0, 4).toString('latin1') === 'RIFF' && b.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return null;
}

function isGitLfsPointer(data: Buffer): boolean {
  if (data.length === 0 || data.length > GIT_LFS_POINTER_MAX_BYTES) return false;
  const text = textOrNull(data);
  if (!text) return false;
  const lines = text.split(/\r?\n/);
  return lines[0] === GIT_LFS_POINTER_PREFIX && lines.some((line) => /^oid sha256:[0-9a-f]{64}$/.test(line));
}

export async function detectImageMime(absPath: string): Promise<string | null> {
  let handle: fsp.FileHandle | undefined;
  try {
    handle = await fsp.open(absPath, 'r');
    const header = Buffer.alloc(16);
    const { bytesRead } = await handle.read(header, 0, 16, 0);
    return detectImageMimeFromBytes(header.subarray(0, bytesRead));
  } catch {
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

export interface RipgrepRunner {
  (args: string[], cwd: string, opts: { maxLines: number; signal?: AbortSignal }): Promise<string[]>;
}

export function createRipgrepRunner(rgPath: string, onLocalProcess?: (child: ChildProcess) => void): RipgrepRunner {
  return (args, cwd, { maxLines, signal }) => new Promise((resolve, reject) => {
    const child = spawn(rgPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'], signal, windowsHide: true });
    onLocalProcess?.(child);
    const lines: string[] = [];
    let stderr = '';
    let stopped = false;
    onLines(child.stdout, (line) => {
      if (stopped) return;
      lines.push(line);
      if (lines.length >= maxLines) {
        stopped = true;
        child.kill();
        return false;
      }
    }).catch(reject);
    child.stderr.on('data', (chunk: Buffer) => {
      if (stderr.length < 8192) stderr += chunk.toString();
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (!stopped && code !== 0 && code !== 1) {
        reject(new ExecutorToolError(stderr.trim() || `ripgrep exited with code ${String(code)}`));
        return;
      }
      resolve(lines);
    });
  });
}

export async function rawGlob(
  rg: RipgrepRunner,
  pattern: string,
  cwd: string,
  limit: number,
  signal?: AbortSignal,
): Promise<string[]> {
  const lines = await rg(['--files', '--hidden', '--glob', '!.git', '--glob', pattern], cwd, {
    maxLines: Math.max(1, Math.min(limit, 10_000)),
    signal,
  });
  return lines.map((line) => path.resolve(cwd, line));
}

function readStatePathKey(absPath: string): string {
  const resolved = path.resolve(absPath);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    return resolved;
  }
}

export class ReadStateTracker {
  private readonly state = new Map<string, number>();

  record(absPath: string, mtimeMs: number): void {
    this.state.set(readStatePathKey(absPath), mtimeMs);
    if (this.state.size > 4096) {
      const oldest = this.state.keys().next().value;
      if (oldest !== undefined) this.state.delete(oldest);
    }
  }

  async check(absPath: string): Promise<string | null> {
    const recorded = this.state.get(readStatePathKey(absPath));
    if (recorded === undefined) return 'File has not been read yet. Read it first before writing to it.';
    const stat = await fsp.stat(absPath);
    if (Math.floor(stat.mtimeMs) > Math.floor(recorded)) {
      return 'File has been modified since read, either by the user or by a linter. Read it again before attempting to write it.';
    }
    return null;
  }
}

async function statOrNull(absPath: string): Promise<fs.Stats | null> {
  try {
    return await fsp.stat(absPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT' || (error as NodeJS.ErrnoException).code === 'ENOTDIR') return null;
    throw error;
  }
}

function truncateLine(line: string): string {
  return line.length > CC_READ_MAX_LINE_CHARS ? line.slice(0, CC_READ_MAX_LINE_CHARS) : line;
}

function formatNumberedLines(lines: string[], firstLine: number): string {
  return lines.map((line, index) => `${firstLine + index}\t${truncateLine(line)}`).join('\n');
}

export interface CcReadInput {
  file_path: string;
  offset?: number;
  limit?: number;
  pages?: string;
}

export type PdfTextExtractor = (data: Uint8Array, lastPage: number, maxChars: number) => Promise<{
  sections: string[];
  numPages: number;
  pagesInspected: number;
  clipped: boolean;
}>;

export function parsePdfPageRange(pages: string): { first: number; last: number } | null {
  const match = /^\s*(\d+)\s*(?:-\s*(\d+)\s*)?$/.exec(pages);
  if (!match) return null;
  const first = Number(match[1]);
  const last = match[2] === undefined ? first : Number(match[2]);
  if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first < 1 || last < first) return null;
  return { first, last };
}

async function readPdfText(
  absPath: string,
  pages: string | undefined,
  extract: PdfTextExtractor | undefined,
  displayPath = absPath,
): Promise<ToolResult> {
  if (!extract) {
    return textResult('Reading PDF files is not available here. Extract the text with Bash (for example pdftotext) instead.', true);
  }
  const requested = pages === undefined || pages.trim() === '' ? null : parsePdfPageRange(pages);
  if (pages !== undefined && pages.trim() !== '' && !requested) {
    return textResult(`Invalid pages parameter: "${pages}". Use formats like "1-5", "3", or "10-20". Pages are 1-indexed.`, true);
  }
  const range = requested ?? { first: 1, last: CC_PDF_MAX_PAGES_PER_READ };
  if (range.last - range.first + 1 > CC_PDF_MAX_PAGES_PER_READ) {
    return textResult(`Page range "${pages}" exceeds the maximum of ${CC_PDF_MAX_PAGES_PER_READ} pages per request. Please use a smaller range.`, true);
  }
  const data = await fsp.readFile(absPath);
  const extracted = await extract(new Uint8Array(data), range.last, CC_PDF_MAX_CHARS);
  if (range.first > extracted.numPages) {
    return textResult(`The PDF has ${extracted.numPages} page(s); page ${range.first} does not exist.`, true);
  }
  const lastRead = Math.min(range.last, extracted.pagesInspected);
  const sections = extracted.sections.flatMap((section) => {
    const match = /^--- 第 (\d+) 页 ---\n/.exec(section);
    if (!match || Number(match[1]) < range.first) return [];
    return [`--- Page ${match[1]} ---\n${section.slice(match[0].length)}`];
  });
  const notes = [
    `PDF ${displayPath}: ${extracted.numPages} page(s). Text of pages ${range.first}-${lastRead} follows; images, layout and scanned pages are not included.`,
  ];
  if (!requested && extracted.numPages > lastRead) {
    notes.push(`Use the pages parameter (for example "${lastRead + 1}-${Math.min(extracted.numPages, lastRead + CC_PDF_MAX_PAGES_PER_READ)}") to read more.`);
  }
  if (extracted.clipped) notes.push('The text was cut off at the size limit; read a smaller page range to see the rest.');
  if (!sections.length) notes.push('These pages have no extractable text (they may be scanned images).');
  return textResult([notes.join(' '), ...sections].join('\n\n'));
}

export interface CcReadOptions {
  allowVideo?: boolean;
  videoMaxBytes?: number;
}

export async function ccRead(
  absPath: string,
  input: CcReadInput,
  readState: ReadStateTracker,
  cwd: string,
  extractPdfText?: PdfTextExtractor,
  displayPath = absPath,
  options?: CcReadOptions,
): Promise<ToolResult> {
  const stat = await statOrNull(absPath);
  if (!stat) {
    return textResult(`File does not exist. Note: your current working directory is ${cwd}.`, true);
  }
  if (stat.isDirectory()) {
    return textResult(`EISDIR: illegal operation on a directory, read '${displayPath}'. Use Bash with ls to list a directory.`, true);
  }
  const ext = path.extname(absPath).toLowerCase();
  if (IMAGE_MIME[ext] || CONVERTIBLE_IMAGE_EXTENSIONS.has(ext)) {
    if (stat.size === 0) {
      return textResult(`Image file is empty: ${displayPath}.`, true);
    }
    const result = await readImage(absPath, displayPath);
    if (!result.isError) readState.record(absPath, stat.mtimeMs);
    return result;
  }
  const videoMime = VIDEO_MIME[ext];
  if (videoMime) {
    if (!options?.allowVideo) {
      return textResult(
        `Video files (${ext}) cannot be sent directly to this model via Read. To inspect frames, extract screenshots with ffmpeg via Bash and read the resulting images with Read.`,
        true,
      );
    }
    const maxBytes = options.videoMaxBytes ?? CC_VIDEO_MAX_BYTES;
    if (stat.size === 0) {
      return textResult(`Video file is empty: ${displayPath}.`, true);
    }
    if (stat.size > maxBytes) {
      return textResult(formatVideoTooLarge(stat.size, maxBytes), true);
    }
    const result = await readVideo(absPath, displayPath, videoMime, maxBytes);
    if (!result.isError) readState.record(absPath, stat.mtimeMs);
    return result;
  }
  if (ext === '.pdf') {
    if (stat.size > CC_PDF_MAX_BYTES) return textResult(`PDF is too large to read (${stat.size} bytes).`, true);
    const result = await readPdfText(absPath, input.pages, extractPdfText, displayPath);
    if (!result.isError) readState.record(absPath, stat.mtimeMs);
    return result;
  }
  if (ext === '.ipynb') {
    const raw = await fsp.readFile(absPath, 'utf8');
    readState.record(absPath, stat.mtimeMs);
    return textResult(renderNotebook(raw));
  }
  const hasRange = input.offset !== undefined || input.limit !== undefined;
  if (!hasRange && stat.size > CC_READ_MAX_FULL_BYTES) {
    return textResult(
      `File content (${Math.round(stat.size / 1024)}KB) exceeds maximum allowed size (${CC_READ_MAX_FULL_BYTES / 1024}KB). Please use offset and limit parameters to read specific portions of the file, or search for specific content instead of reading the whole file.`,
      true,
    );
  }
  if (stat.size === 0) {
    readState.record(absPath, stat.mtimeMs);
    return textResult('<system-reminder>Warning: the file exists but the contents are empty.</system-reminder>');
  }
  const start = Math.max(1, Math.floor(input.offset ?? 1) || 1);
  const limit = Math.max(1, Math.floor(input.limit ?? CC_READ_DEFAULT_LIMIT) || CC_READ_DEFAULT_LIMIT);
  const { lines, total } = await readLineRange(absPath, start, limit);
  readState.record(absPath, stat.mtimeMs);
  if (lines.length === 0) {
    return textResult(
      `<system-reminder>Warning: the file exists but is shorter than the provided offset (${start}). The file has ${total} lines.</system-reminder>`,
    );
  }
  return textResult(formatNumberedLines(lines, start));
}

async function readLineRange(absPath: string, start: number, limit: number): Promise<{ lines: string[]; total: number }> {
  const stream = fs.createReadStream(absPath);
  const lines: string[] = [];
  let total = 0;
  try {
    await onLines(stream, (line) => {
      total += 1;
      if (total >= start && lines.length < limit) lines.push(line);
    });
  } finally {
    stream.destroy();
  }
  return { lines, total };
}

async function readImage(absPath: string, displayPath = absPath): Promise<ToolResult> {
  const resizer = getDefaultImageResizer();
  let target = absPath;
  try {
    target = await resizer.process(absPath);
  } catch {
    target = absPath;
  }
  const targetStat = await fsp.stat(target);
  if (targetStat.size === 0) {
    return textResult(`Image file is empty: ${displayPath}.`, true);
  }
  if (targetStat.size > CC_IMAGE_MAX_BYTES) {
    return textResult(`Image is too large to send to the model (${targetStat.size} bytes).`, true);
  }
  const data = await fsp.readFile(target);
  if (data.length === 0) {
    return textResult(`Image file is empty: ${displayPath}.`, true);
  }
  if (data.length > CC_IMAGE_MAX_BYTES) {
    return textResult(`Image is too large to send to the model (${data.length} bytes).`, true);
  }
  const mime = detectImageMimeFromBytes(data);
  if (!mime) {
    if (isGitLfsPointer(data)) {
      return textResult(
        `Image file ${displayPath} is a Git LFS pointer (the actual file has not been downloaded). Run \`git lfs pull\` before reading it.`,
        true,
      );
    }
    const ext = path.extname(absPath).toLowerCase();
    if (CONVERTIBLE_IMAGE_EXTENSIONS.has(ext)) {
      return textResult(`Unsupported image format: ${ext || 'unknown'}.`, true);
    }
    return textResult(
      `Image file ${displayPath} is not a valid PNG, JPEG, GIF, or WebP image (unrecognized file header).`,
      true,
    );
  }
  if (!(await resizer.validateBuffer(data))) {
    return textResult(`Image file ${displayPath} could not be decoded.`, true);
  }
  return {
    content: [
      { type: 'text', text: `Image ${displayPath} [${mime}]` },
      { type: 'image', data: data.toString('base64'), mimeType: mime },
    ],
  };
}

function formatVideoTooLarge(size: number, maxBytes: number): string {
  const sizeLabel = size >= 1024 * 1024
    ? `${(size / (1024 * 1024)).toFixed(1)}MB`
    : `${Math.round(size / 1024)}KB`;
  const limitLabel = maxBytes >= 1024 * 1024
    ? `${Math.round(maxBytes / (1024 * 1024))}MB`
    : `${Math.round(maxBytes / 1024)}KB`;
  return `Video is too large to send to the model (${sizeLabel}, limit ${limitLabel}). Extract key frames with ffmpeg via Bash and read them with Read instead.`;
}

function toResourceUri(displayPath: string): string {
  const posix = displayPath.replace(/\\/g, '/');
  const prefixed = posix.startsWith('/') ? posix : `/${posix}`;
  return `file://${encodeURI(prefixed).replace(/[?#]/g, encodeURIComponent)}`;
}

async function readVideo(absPath: string, displayPath: string, mimeType: string, maxBytes: number): Promise<ToolResult> {
  const data = await fsp.readFile(absPath);
  if (data.length === 0) return textResult(`Video file is empty: ${displayPath}.`, true);
  if (data.length > maxBytes) return textResult(formatVideoTooLarge(data.length, maxBytes), true);
  if (isGitLfsPointer(data)) {
    return textResult(
      `Video file ${displayPath} is a Git LFS pointer (the actual file has not been downloaded). Run \`git lfs pull\` before reading it.`,
      true,
    );
  }
  return {
    content: [{
      type: 'resource',
      resource: {
        uri: toResourceUri(displayPath),
        mimeType,
        blob: data.toString('base64'),
      },
    }],
  };
}

interface NotebookCell {
  id?: string;
  cell_type?: string;
  source?: string | string[];
  outputs?: Array<Record<string, unknown>>;
  metadata?: Record<string, unknown>;
  execution_count?: number | null;
}

interface Notebook {
  cells?: NotebookCell[];
  metadata?: { language_info?: { name?: string } };
  nbformat?: number;
  nbformat_minor?: number;
}

function cellSource(cell: NotebookCell): string {
  return Array.isArray(cell.source) ? cell.source.join('') : (cell.source ?? '');
}

function cellId(cell: NotebookCell, index: number): string {
  return typeof cell.id === 'string' && cell.id ? cell.id : `cell-${index}`;
}

function outputText(output: Record<string, unknown>): string {
  const text = output.text;
  if (typeof text === 'string') return text;
  if (Array.isArray(text)) return text.join('');
  const data = output.data as Record<string, unknown> | undefined;
  const plain = data?.['text/plain'];
  if (typeof plain === 'string') return plain;
  if (Array.isArray(plain)) return plain.join('');
  if (data && Object.keys(data).some((key) => key.startsWith('image/'))) return '[image output]';
  if (typeof output.ename === 'string') return `${output.ename}: ${String(output.evalue ?? '')}`;
  return '';
}

function renderNotebook(raw: string): string {
  let notebook: Notebook;
  try {
    notebook = JSON.parse(raw) as Notebook;
  } catch {
    return raw;
  }
  const cells = Array.isArray(notebook.cells) ? notebook.cells : [];
  if (cells.length === 0) return '<system-reminder>Warning: the notebook has no cells.</system-reminder>';
  return cells.map((cell, index) => {
    const outputs = (cell.outputs ?? []).map(outputText).filter(Boolean).join('\n');
    return [
      `<cell id="${cellId(cell, index)}"><cell_type>${cell.cell_type ?? 'code'}</cell_type>`,
      cellSource(cell),
      outputs ? `<outputs>\n${outputs}\n</outputs>` : '',
      '</cell>',
    ].filter(Boolean).join('\n');
  }).join('\n');
}

export interface FileWriteHooks {
  beforeWrite(absPath: string): Promise<void>;
}

export async function ccWrite(
  absPath: string,
  content: string | Uint8Array,
  readState: ReadStateTracker,
  hooks: FileWriteHooks,
  displayPath = absPath,
): Promise<ToolResult> {
  const stat = await statOrNull(absPath);
  if (stat?.isDirectory()) return textResult(`EISDIR: illegal operation on a directory, write '${displayPath}'`, true);
  if (stat) {
    const problem = await readState.check(absPath);
    if (problem) return textResult(problem, true);
  }
  await hooks.beforeWrite(absPath);
  await fsp.mkdir(path.dirname(absPath), { recursive: true });
  if (typeof content === 'string') await fsp.writeFile(absPath, content, 'utf8');
  else await fsp.writeFile(absPath, content);
  const after = await fsp.stat(absPath);
  readState.record(absPath, after.mtimeMs);
  return textResult(stat ? `The file ${displayPath} has been updated successfully.` : `File created successfully at: ${displayPath}`);
}

export interface CcEditInput {
  old_string: string;
  new_string: string;
  replace_all?: boolean;
}

export interface CcEditView {
  oldString: string;
  newString: string;
  text?: string;
  restore?: (updated: string) => string;
}

function countOccurrences(haystack: string, needle: string): number {
  let count = 0;
  let index = haystack.indexOf(needle);
  while (index !== -1) {
    count += 1;
    index = haystack.indexOf(needle, index + needle.length);
  }
  return count;
}

function restoreEditEndings(original: string, text: string, needle: string, replacement: string, updated: string): string {
  const endings = original.match(/\r?\n/g)!;
  if (!endings.includes('\n')) return updated.replace(/\n/g, '\r\n');
  const before = needle.split('\n').slice(0, -1);
  const after = replacement.split('\n').slice(0, -1);
  let prefix = 0;
  let suffix = 0;
  const shared = Math.min(before.length, after.length);
  while (prefix < shared && before[prefix] === after[prefix]) prefix++;
  while (prefix + suffix < shared && before.at(-1 - suffix) === after.at(-1 - suffix)) suffix++;

  const output: string[] = [];
  let start = 0;
  let line = 0;
  for (let at = text.indexOf(needle); at >= 0; at = text.indexOf(needle, start)) {
    const first = line + countOccurrences(text.slice(start, at), '\n');
    while (line < first) output.push(endings[line++]);
    const end = first + before.length;
    const adjacent = endings[first] ?? endings[first - 1];
    for (let i = 0; i < after.length; i++) {
      const source = i >= after.length - suffix
        ? end - (after.length - i)
        : Math.min(first + i, end - suffix - 1);
      output.push(source >= first ? endings[source] : adjacent);
    }
    line = end;
    start = at + needle.length;
  }
  while (line < endings.length) output.push(endings[line++]);
  let index = 0;
  return updated.replace(/\n/g, () => output[index++]);
}

export async function ccEdit(
  absPath: string,
  input: CcEditInput,
  readState: ReadStateTracker,
  hooks: FileWriteHooks,
  displayPath = absPath,
  mapEdit?: (oldString: string, newString: string, original: string | null) => CcEditView,
): Promise<ToolResult> {
  const { old_string: oldString, new_string: newString } = input;
  if (oldString === newString) {
    return textResult('No changes to make: old_string and new_string are exactly the same.', true);
  }
  const stat = await statOrNull(absPath);
  if (stat?.isDirectory()) return textResult(`EISDIR: illegal operation on a directory, edit '${displayPath}'`, true);
  if (!stat) {
    if (oldString !== '') return textResult(`File does not exist: ${displayPath}`, true);
    await hooks.beforeWrite(absPath);
    await fsp.mkdir(path.dirname(absPath), { recursive: true });
    await fsp.writeFile(absPath, mapEdit?.(oldString, newString, null).newString ?? newString, 'utf8');
    readState.record(absPath, (await fsp.stat(absPath)).mtimeMs);
    return textResult(`File created successfully at: ${displayPath}`);
  }
  const problem = await readState.check(absPath);
  if (problem) return textResult(problem, true);
  const original = utf8OrNull(await fsp.readFile(absPath));
  if (original === null) return notUtf8Result(displayPath);
  const crlf = original.includes('\r\n');
  const originalText = crlf ? original.replace(/\r\n/g, '\n') : original;
  const edit = mapEdit?.(oldString, newString, originalText) ?? { oldString, newString };
  if (oldString === '') {
    if (original.trim() !== '') return textResult('Cannot create new file - file already exists.', true);
    await hooks.beforeWrite(absPath);
    await fsp.writeFile(absPath, edit.restore?.(edit.newString) ?? edit.newString, 'utf8');
    readState.record(absPath, (await fsp.stat(absPath)).mtimeMs);
    return textResult(`The file ${displayPath} has been updated successfully.`);
  }
  const text = edit.text ?? originalText;
  const needle = crlf ? edit.oldString.replace(/\r\n/g, '\n') : edit.oldString;
  const replacement = crlf ? edit.newString.replace(/\r\n/g, '\n') : edit.newString;
  const matches = countOccurrences(text, needle);
  if (matches === 0) {
    const closest = findClosestEditMatch(text, needle);
    return textResult(
      closest
        ? `String to replace not found in file.\nString: ${oldString}\n\n${closest}`
        : `String to replace not found in file.\nString: ${oldString}`,
      true,
    );
  }
  if (matches > 1 && !input.replace_all) {
    return textResult(
      `Found ${matches} matches of the string to replace, but replace_all is false. To replace all occurrences, set replace_all to true. To replace only one occurrence, please provide more context to uniquely identify the instance.\nString: ${oldString}`,
      true,
    );
  }
  const updated = input.replace_all ? text.split(needle).join(replacement) : text.replace(needle, () => replacement);
  const restored = edit.restore?.(updated) ?? updated;
  const content = crlf ? restoreEditEndings(original, text, needle, replacement, restored) : restored;
  await hooks.beforeWrite(absPath);
  await fsp.writeFile(absPath, content, 'utf8');
  readState.record(absPath, (await fsp.stat(absPath)).mtimeMs);
  const diff = formatEditDiff(text, updated);
  return textResult(
    diff
      ? `The file ${displayPath} has been updated successfully.\n\nChanged lines (- old, + new):\n${diff}`
      : `The file ${displayPath} has been updated successfully.`,
  );
}

export interface CcNotebookEditInput {
  cell_id?: string;
  new_source: string;
  cell_type?: 'code' | 'markdown';
  edit_mode?: 'replace' | 'insert' | 'delete';
}

function findCellIndex(cells: NotebookCell[], id: string): number {
  const exact = cells.findIndex((cell) => cell.id === id);
  if (exact >= 0) return exact;
  const numbered = /^cell-(\d+)$/.exec(id);
  if (numbered) {
    const index = Number(numbered[1]);
    if (index < cells.length) return index;
  }
  return -1;
}

function detectIndent(raw: string): number {
  const match = /^\{\s*\n( +)"/.exec(raw);
  return match ? match[1].length : 1;
}

function newCellId(): string {
  return Math.random().toString(16).slice(2, 10).padEnd(8, '0');
}

export async function ccNotebookEdit(
  absPath: string,
  input: CcNotebookEditInput,
  readState: ReadStateTracker,
  hooks: FileWriteHooks,
  mapSource: (source: string, original?: string) => string = (source) => source,
  displayPath = absPath,
): Promise<ToolResult> {
  if (path.extname(absPath).toLowerCase() !== '.ipynb') {
    return textResult('File must be a Jupyter notebook (.ipynb file). For editing other file types, use the Edit tool.', true);
  }
  const stat = await statOrNull(absPath);
  if (!stat) return textResult('Notebook file does not exist.', true);
  const problem = await readState.check(absPath);
  if (problem) return textResult(problem, true);
  const raw = utf8OrNull(await fsp.readFile(absPath));
  if (raw === null) return notUtf8Result(displayPath);
  let notebook: Notebook;
  try {
    notebook = JSON.parse(raw) as Notebook;
  } catch {
    return textResult('Notebook is not valid JSON.', true);
  }
  const cells = Array.isArray(notebook.cells) ? notebook.cells : [];
  notebook.cells = cells;
  const mode = input.edit_mode ?? 'replace';
  const index = input.cell_id ? findCellIndex(cells, input.cell_id) : -1;
  if (mode !== 'insert' && index < 0) {
    return textResult(input.cell_id ? `Cell with ID "${input.cell_id}" not found in notebook.` : 'cell_id is required for replace and delete.', true);
  }
  if (mode === 'insert' && input.cell_id && index < 0) {
    return textResult(`Cell with ID "${input.cell_id}" not found in notebook.`, true);
  }
  if (mode === 'insert' && !input.cell_type) {
    return textResult('cell_type is required when using edit_mode=insert.', true);
  }
  const supportsIds = (notebook.nbformat ?? 4) > 4 || ((notebook.nbformat ?? 4) === 4 && (notebook.nbformat_minor ?? 0) >= 5);
  let resultId = input.cell_id ?? '';
  if (mode === 'delete') {
    cells.splice(index, 1);
  } else if (mode === 'insert') {
    const cellType = input.cell_type ?? 'code';
    const source = mapSource(input.new_source);
    const cell: NotebookCell = cellType === 'markdown'
      ? { cell_type: 'markdown', metadata: {}, source }
      : { cell_type: 'code', metadata: {}, source, outputs: [], execution_count: null };
    if (supportsIds) {
      cell.id = newCellId();
      resultId = cell.id;
    }
    cells.splice(index + 1, 0, cell);
  } else {
    const cell = cells[index];
    const original = Array.isArray(cell.source) ? cell.source.join('') : cell.source;
    cell.source = mapSource(input.new_source, original);
    if (input.cell_type && input.cell_type !== cell.cell_type) {
      cell.cell_type = input.cell_type;
      if (input.cell_type === 'markdown') {
        delete cell.outputs;
        delete cell.execution_count;
      } else {
        cell.outputs = [];
        cell.execution_count = null;
      }
    } else if (cell.cell_type === 'code') {
      cell.outputs = [];
      cell.execution_count = null;
    }
  }
  await hooks.beforeWrite(absPath);
  await fsp.writeFile(absPath, `${JSON.stringify(notebook, null, detectIndent(raw))}\n`, 'utf8');
  readState.record(absPath, (await fsp.stat(absPath)).mtimeMs);
  const verb = mode === 'delete' ? 'Deleted cell' : mode === 'insert' ? 'Inserted cell' : 'Updated cell';
  return textResult(`${verb} ${resultId}`.trim());
}
