import DOMPurify from 'dompurify';
import { extractIpcError } from '../utils/ipcError';

export const DOCX_PREVIEW_LIMIT_MB = 10;
export const DOCX_PREVIEW_LIMIT = DOCX_PREVIEW_LIMIT_MB * 1024 * 1024;
const MAX_EXPANDED_BYTES = 20 * 1024 * 1024;
const MAX_ARCHIVE_ENTRIES = 2048;
const MAX_OUTPUT_CHARACTERS = 2_000_000;

export class DocxPreviewCapacityError extends Error {
  readonly code = 'DOCX_PREVIEW_CAPACITY';

  constructor(message = 'DOCX output exceeds preview capacity') {
    super(message);
    this.name = 'DocxPreviewCapacityError';
  }
}

export function isDocxPreviewOversize(error: unknown): boolean {
  return error instanceof DocxPreviewCapacityError ||
    extractIpcError(error)?.code === 'PRECONDITION_FAILED';
}

export function isDocxPreviewSupported(filePath: string): boolean {
  const name = filePath.slice(Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\')) + 1);
  const dot = name.lastIndexOf('.');
  return dot > 0 && name.slice(dot).toLowerCase() === '.docx';
}

async function boundedDocxBytes(bytes: Uint8Array): Promise<Uint8Array> {
  if (bytes[0] !== 0x50 || bytes[1] !== 0x4b) throw new Error('Invalid DOCX archive');
  const { Unzip, UnzipInflate, zipSync } = await import('fflate');
  const entries: Record<string, Uint8Array> = Object.create(null);
  let total = 0;
  let count = 0;
  let pending = 0;
  const unzip = new Unzip((file) => {
    if (
      ++count > MAX_ARCHIVE_ENTRIES ||
      Object.hasOwn(entries, file.name) ||
      (file.originalSize ?? 0) > MAX_EXPANDED_BYTES
    ) {
      throw new DocxPreviewCapacityError('DOCX archive exceeds preview capacity');
    }
    entries[file.name] = new Uint8Array();
    pending++;
    const chunks: Uint8Array[] = [];
    file.ondata = (error, data, final) => {
      if (error) throw error;
      total += data.length;
      if (total > MAX_EXPANDED_BYTES) throw new DocxPreviewCapacityError('DOCX archive exceeds preview capacity');
      chunks.push(data);
      if (final) {
        const entry = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
        let offset = 0;
        for (const chunk of chunks) {
          entry.set(chunk, offset);
          offset += chunk.length;
        }
        entries[file.name] = entry;
        pending--;
      }
    };
    file.start();
  });
  unzip.register(UnzipInflate);
  for (let offset = 0; offset < bytes.length; offset += 1024) {
    unzip.push(bytes.subarray(offset, offset + 1024), offset + 1024 >= bytes.length);
  }
  if (!count || pending) throw new Error('Invalid DOCX archive');
  return zipSync(entries, { level: 0 });
}

export function sanitizeDocxHtml(html: string): string {
  if (html.length > MAX_OUTPUT_CHARACTERS) throw new DocxPreviewCapacityError();
  const fragment = DOMPurify.sanitize(html, {
    ALLOWED_TAGS: [
      'p', 'div', 'span', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6',
      'strong', 'b', 'em', 'i', 'u', 's', 'sub', 'sup', 'br', 'hr',
      'ul', 'ol', 'li', 'blockquote', 'pre', 'code',
      'table', 'thead', 'tbody', 'tfoot', 'tr', 'th', 'td', 'caption', 'img',
    ],
    ALLOWED_ATTR: ['colspan', 'rowspan', 'src', 'alt'],
    ALLOW_DATA_ATTR: false,
    ALLOW_ARIA_ATTR: false,
    RETURN_DOM_FRAGMENT: true,
  });
  for (const image of fragment.querySelectorAll('img')) {
    if (!/^data:image\/(?:png|jpeg|gif|webp);base64,[a-z0-9+/=\s]+$/i.test(image.getAttribute('src') ?? '')) {
      image.remove();
    }
  }
  const container = document.createElement('div');
  container.append(fragment);
  return container.innerHTML;
}

export async function parseDocxDocument(filePath: string): Promise<{ html: string; size: number }> {
  const read = await window.electronAPI.readFileBytes({ filePath, maxSize: DOCX_PREVIEW_LIMIT });
  if (read.bytes.length > DOCX_PREVIEW_LIMIT) throw new DocxPreviewCapacityError('DOCX file exceeds preview capacity');
  const bytes = await boundedDocxBytes(read.bytes);
  const mammoth = (await import('mammoth/mammoth.browser')).default;
  let imageCharacters = 0;
  const { value } = await mammoth.convertToHtml(
    { arrayBuffer: bytes.slice().buffer as ArrayBuffer },
    {
      externalFileAccess: false,
      convertImage: mammoth.images.imgElement(async (image) => {
        const data = await image.read('base64');
        imageCharacters += data.length;
        if (imageCharacters > MAX_OUTPUT_CHARACTERS) throw new DocxPreviewCapacityError();
        return { src: 'data:' + image.contentType + ';base64,' + data };
      }),
    },
  );
  if (imageCharacters > MAX_OUTPUT_CHARACTERS) throw new DocxPreviewCapacityError();
  return { html: sanitizeDocxHtml(value), size: read.size };
}
