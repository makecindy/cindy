export interface BotDeliverableFile {
  path: string;
  name?: string;
  artifact?: unknown;
}

const PRIMARY_EXTENSIONS = new Set([
  'avif',
  'bmp',
  'gif',
  'heic',
  'heif',
  'ico',
  'jpeg',
  'jpg',
  'png',
  'svg',
  'tif',
  'tiff',
  'webp',
  'csv',
  'doc',
  'docx',
  'epub',
  'glb',
  'gltf',
  'key',
  'm4a',
  'mov',
  'mp3',
  'mp4',
  'numbers',
  'ods',
  'odp',
  'odt',
  'pages',
  'pdf',
  'ppt',
  'pptx',
  'rtf',
  'stl',
  'tsv',
  'wav',
  'webm',
  'xls',
  'xlsx',
  'zip',
]);

const HTML_EXTENSIONS = new Set(['htm', 'html', 'xhtml']);
const GENERIC_HTML_NAMES = new Set(['index.htm', 'index.html', 'index.xhtml', 'preview.html']);

const SUPPORTING_DIRECTORY_NAMES = new Set([
  '.preview',
  '.previews',
  '.tmp',
  '_preview',
  '_previews',
  'preview',
  'previews',
  'temp',
  'tmp',
]);

function normalizedPathSegments(filePath: string): string[] {
  return filePath
    .replace(/\\/g, '/')
    .split('/')
    .filter(Boolean)
    .map((segment) => segment.toLowerCase());
}

export function deliverableFileExtension(file: BotDeliverableFile): string {
  const name = file.name || normalizedPathSegments(file.path).at(-1) || '';
  const match = /\.([^.]+)$/.exec(name);
  return match?.[1]?.toLowerCase() ?? '';
}

export function isBotSupportingFile(file: BotDeliverableFile, workingDir?: string): boolean {
  const segments = normalizedPathSegments(file.path);
  const root = workingDir ? normalizedPathSegments(workingDir) : [];
  const isWithinRoot = root.length > 0 && root.every((part, index) => segments[index] === part);
  const relative = isWithinRoot ? segments.slice(root.length) : segments;
  return relative.slice(0, -1).some((segment) =>
    SUPPORTING_DIRECTORY_NAMES.has(segment),
  );
}

export function isBotDeliverableFile(file: BotDeliverableFile, workingDir?: string): boolean {
  if (file.artifact) return true;
  if (isBotSupportingFile(file, workingDir)) return false;
  const extension = deliverableFileExtension(file);
  if (HTML_EXTENSIONS.has(extension)) {
    return !GENERIC_HTML_NAMES.has((file.name || normalizedPathSegments(file.path).at(-1) || '').toLowerCase());
  }
  return PRIMARY_EXTENSIONS.has(extension);
}
