import { inflateRawSync } from 'node:zlib';

import type { DocxPreviewBlock, DocxPreviewData } from '../shared/docxPreview.js';
import { createIpcError, isIpcError } from '../shared/ipc-errors.js';
import {
  parseDocxPreviewRequest,
  type DocxPreviewProcessResponse,
} from './docxPreviewProcessProtocol.js';
import { throwIpcError } from './utils/ipcValidate.js';

interface ParentPortLike {
  postMessage(message: unknown): void;
  on(event: 'message', listener: (event: { data: unknown }) => void): void;
}

const DOCX_READ_TIMEOUT_MS = 10_000;
const MAX_DOCX_UNCOMPRESSED_BYTES = 128 * 1024 * 1024;
const MIN_DOCX_RATIO_CHECK_BYTES = 1024 * 1024;
const MAX_DOCX_COMPRESSION_RATIO = 100;
const MAX_DOCX_ZIP_ENTRIES = 4096;
const MAX_DOCUMENT_XML_BYTES = 16 * 1024 * 1024;
const MAX_NUMBERING_XML_BYTES = 4 * 1024 * 1024;
const MAX_DOCX_TEXT_ENTRIES = 50_000;
const MAX_DOCX_TEXT_LENGTH = 500_000;
const MAX_DOCX_BLOCKS = 5_000;
const MAX_DOCX_TABLE_ROWS = 500;
const MAX_DOCX_TABLE_COLUMNS = 50;
const MAX_HEADING_LEVEL = 6;

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;

const XML_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
};

interface ZipEntryInfo {
  name: string;
  compressionMethod: number;
  compressedSize: number;
  uncompressedSize: number;
  localHeaderOffset: number;
}

interface ParseContext {
  deadline: number;
  truncated: boolean;
  textEntries: number;
  textLength: number;
}

interface ElementRange {
  contentStart: number;
  contentEnd: number;
  end: number;
}

function checkDeadline(deadline: number): void {
  if (Date.now() > deadline) {
    throwIpcError('PRECONDITION_FAILED', 'document preview timed out');
  }
}

function decodeXmlEntities(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, entity: string) => {
    if (entity[0] === '#') {
      const hex = entity[1] === 'x' || entity[1] === 'X';
      const code = Number.parseInt(hex ? entity.slice(2) : entity.slice(1), hex ? 16 : 10);
      if (!Number.isFinite(code) || code < 0 || code > 0x10ffff) return '';
      try {
        return String.fromCodePoint(code);
      } catch {
        return '';
      }
    }
    return XML_ENTITIES[entity] ?? match;
  });
}

function findEocdStart(view: DataView, byteLength: number): number {
  if (byteLength < 22) return -1;
  const min = Math.max(0, byteLength - 0xffff - 22);
  for (let offset = byteLength - 22; offset >= min; offset -= 1) {
    if (view.getUint32(offset, true) !== EOCD_SIGNATURE) continue;
    const commentLength = view.getUint16(offset + 20, true);
    if (offset + 22 + commentLength === byteLength) return offset;
  }
  return -1;
}

function isUnsafeZipEntryName(name: string): boolean {
  if (!name || name.includes('\0') || name.includes('\\')) return true;
  if (name.startsWith('/')) return true;
  if (/^[A-Za-z]:/.test(name)) return true;
  return name.split('/').some((segment) => segment === '..');
}

function inspectZipDirectory(bytes: Uint8Array): ZipEntryInfo[] {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const eocd = findEocdStart(view, bytes.byteLength);
  if (eocd < 0) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  const diskNumber = view.getUint16(eocd + 4, true);
  const directoryDisk = view.getUint16(eocd + 6, true);
  const entriesOnDisk = view.getUint16(eocd + 8, true);
  const totalEntries = view.getUint16(eocd + 10, true);
  const directorySize = view.getUint32(eocd + 12, true);
  const directoryOffset = view.getUint32(eocd + 16, true);
  if (totalEntries === 0xffff || directorySize === 0xffffffff || directoryOffset === 0xffffffff) {
    throwIpcError('PRECONDITION_FAILED', 'Document archive format is not supported');
  }
  if (diskNumber !== 0 || directoryDisk !== 0 || entriesOnDisk !== totalEntries) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  if (totalEntries > MAX_DOCX_ZIP_ENTRIES) {
    throwIpcError('PRECONDITION_FAILED', 'Document archive contains too many entries');
  }
  const directoryEnd = directoryOffset + directorySize;
  if (!Number.isSafeInteger(directoryEnd) || directoryEnd > bytes.byteLength) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  const decoder = new TextDecoder('utf-8');
  const entries: ZipEntryInfo[] = [];
  let offset = directoryOffset;
  while (offset < directoryEnd) {
    if (
      offset + 46 > directoryEnd ||
      view.getUint32(offset, true) !== CENTRAL_DIRECTORY_SIGNATURE
    ) {
      throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
    }
    const flags = view.getUint16(offset + 8, true);
    const compressionMethod = view.getUint16(offset + 10, true);
    const compressedSize = view.getUint32(offset + 20, true);
    const uncompressedSize = view.getUint32(offset + 24, true);
    const localHeaderOffset = view.getUint32(offset + 42, true);
    if (
      compressedSize === 0xffffffff ||
      uncompressedSize === 0xffffffff ||
      localHeaderOffset === 0xffffffff
    ) {
      throwIpcError('PRECONDITION_FAILED', 'Document archive format is not supported');
    }
    if ((flags & 1) !== 0) {
      throwIpcError('INVALID_PARAMS', 'Encrypted document archives are not supported');
    }
    const nameLength = view.getUint16(offset + 28, true);
    const extraLength = view.getUint16(offset + 30, true);
    const commentLength = view.getUint16(offset + 32, true);
    const nameStart = offset + 46;
    const nameEnd = nameStart + nameLength;
    const entryEnd = nameEnd + extraLength + commentLength;
    if (nameEnd > directoryEnd || entryEnd > directoryEnd) {
      throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
    }
    entries.push({
      name: decoder.decode(bytes.subarray(nameStart, nameEnd)),
      compressionMethod,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });
    if (entries.length > MAX_DOCX_ZIP_ENTRIES) {
      throwIpcError('PRECONDITION_FAILED', 'Document archive contains too many entries');
    }
    offset = entryEnd;
  }
  if (offset !== directoryEnd || entries.length !== totalEntries) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  return entries;
}

function validateArchiveEntries(entries: ZipEntryInfo[]): ZipEntryInfo {
  let compressedBytes = 0;
  let uncompressedBytes = 0;
  let documentEntry: ZipEntryInfo | null = null;
  let documentEntries = 0;
  for (const entry of entries) {
    if (isUnsafeZipEntryName(entry.name)) {
      throwIpcError('INVALID_PARAMS', 'Document archive contains an unsafe path');
    }
    compressedBytes += entry.compressedSize;
    uncompressedBytes += entry.uncompressedSize;
    if (!Number.isSafeInteger(uncompressedBytes) || uncompressedBytes > MAX_DOCX_UNCOMPRESSED_BYTES) {
      throwIpcError('PRECONDITION_FAILED', 'Document archive exceeds the uncompressed size limit');
    }
    if (entry.name.toLowerCase() === 'word/document.xml') {
      documentEntries += 1;
      if (entry.uncompressedSize > MAX_DOCUMENT_XML_BYTES) {
        throwIpcError('PRECONDITION_FAILED', 'Document content exceeds the size limit');
      }
      documentEntry = entry;
    }
  }
  if (
    uncompressedBytes > MIN_DOCX_RATIO_CHECK_BYTES &&
    compressedBytes > 0 &&
    uncompressedBytes / compressedBytes > MAX_DOCX_COMPRESSION_RATIO
  ) {
    throwIpcError('PRECONDITION_FAILED', 'Document archive compression ratio exceeds the safety limit');
  }
  if (documentEntries === 0) {
    throwIpcError('INVALID_PARAMS', 'Document archive does not contain a main document');
  }
  if (documentEntries > 1 || !documentEntry) {
    throwIpcError('INVALID_PARAMS', 'Document archive contains duplicate main documents');
  }
  return documentEntry;
}

function readZipEntryBytes(
  bytes: Uint8Array,
  entry: ZipEntryInfo,
  maxBytes: number,
): Uint8Array {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const offset = entry.localHeaderOffset;
  if (
    offset < 0 ||
    offset + 30 > bytes.byteLength ||
    view.getUint32(offset, true) !== LOCAL_FILE_HEADER_SIGNATURE
  ) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  const localFlags = view.getUint16(offset + 6, true);
  const localMethod = view.getUint16(offset + 8, true);
  if ((localFlags & 1) !== 0) {
    throwIpcError('INVALID_PARAMS', 'Encrypted document archives are not supported');
  }
  const nameLength = view.getUint16(offset + 26, true);
  const extraLength = view.getUint16(offset + 28, true);
  const nameStart = offset + 30;
  const nameEnd = nameStart + nameLength;
  const dataStart = nameEnd + extraLength;
  if (nameEnd > bytes.byteLength || dataStart > bytes.byteLength) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  if (new TextDecoder('utf-8').decode(bytes.subarray(nameStart, nameEnd)) !== entry.name) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  if (localMethod !== entry.compressionMethod) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  const dataEnd = dataStart + entry.compressedSize;
  if (!Number.isSafeInteger(dataEnd) || dataEnd > bytes.byteLength) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  const compressed = bytes.subarray(dataStart, dataEnd);
  let content: Uint8Array;
  if (entry.compressionMethod === 0) {
    if (compressed.byteLength > maxBytes) {
      throwIpcError('PRECONDITION_FAILED', 'Document content exceeds the size limit');
    }
    content = compressed;
  } else if (entry.compressionMethod === 8) {
    try {
      content = inflateRawSync(compressed, { maxOutputLength: maxBytes });
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code === 'ERR_BUFFER_TOO_LARGE') {
        throwIpcError('PRECONDITION_FAILED', 'Document content exceeds the size limit', {
          cause: error,
        });
      }
      throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive', { cause: error });
    }
  } else {
    throwIpcError('PRECONDITION_FAILED', 'Document archive compression method is not supported');
  }
  if (content.byteLength !== entry.uncompressedSize) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  return content;
}

function readAttr(openTag: string, name: string): string | null {
  const match = new RegExp(`\\b${name}=(["'])([^"']*)\\1`).exec(openTag);
  return match ? match[2] : null;
}

function findElementRange(
  xml: string,
  start: number,
  tag: string,
  prefix = 'w',
): ElementRange | null {
  const tagEnd = xml.indexOf('>', start);
  if (tagEnd < 0) return null;
  if (xml[tagEnd - 1] === '/') {
    return { contentStart: tagEnd + 1, contentEnd: tagEnd + 1, end: tagEnd + 1 };
  }
  const pattern = new RegExp(
    `<${prefix}:${tag}(?=[\\s/>])[^>]*?(/?)>|</${prefix}:${tag}\\s*>`,
    'g',
  );
  pattern.lastIndex = tagEnd + 1;
  let depth = 1;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml))) {
    if (match[0].startsWith('</')) {
      depth -= 1;
      if (depth === 0) {
        return {
          contentStart: tagEnd + 1,
          contentEnd: match.index,
          end: match.index + match[0].length,
        };
      }
    } else if (match[1] !== '/') {
      depth += 1;
    }
  }
  return null;
}

function firstElementContent(xml: string, tag: string, prefix = 'w'): string | null {
  const pattern = new RegExp(`<${prefix}:${tag}(?=[\\s/>])`);
  const match = pattern.exec(xml);
  if (!match) return null;
  const range = findElementRange(xml, match.index, tag, prefix);
  if (!range) return null;
  return xml.slice(range.contentStart, range.contentEnd);
}

function removeElementBlocks(xml: string, tag: string, prefix = 'w'): string {
  const pattern = new RegExp(`<${prefix}:${tag}(?=[\\s/>])`, 'g');
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml))) {
    if (match.index < cursor) continue;
    const range = findElementRange(xml, match.index, tag, prefix);
    if (!range) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    result += xml.slice(cursor, match.index);
    cursor = range.end;
    pattern.lastIndex = range.end;
  }
  result += xml.slice(cursor);
  return result;
}

function iterateElements(
  xml: string,
  tag: string,
  visit: (openTag: string, content: string) => boolean | void,
): void {
  const pattern = new RegExp(`<w:${tag}(?=[\\s/>])`, 'g');
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml))) {
    if (match.index < cursor) continue;
    const range = findElementRange(xml, match.index, tag);
    if (!range) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    const openTag = xml.slice(match.index, range.contentStart);
    const content = xml.slice(range.contentStart, range.contentEnd);
    cursor = range.end;
    pattern.lastIndex = range.end;
    if (visit(openTag, content) === false) break;
  }
}

function stripIgnoredElements(xml: string): string {
  let result = removeElementBlocks(xml, 'AlternateContent', 'mc');
  for (const tag of ['drawing', 'pict', 'object', 'txbxContent', 'instrText', 'del', 'moveFrom']) {
    result = removeElementBlocks(result, tag);
  }
  return result;
}

function extractRunText(xml: string, ctx: ParseContext): string {
  let text = '';
  const tokenPattern = /<w:(t|tab|br|cr)(?=[\s/>])/g;
  const closingTag = /<\/w:(t|tab|br|cr)\s*>/y;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(xml))) {
    const tagEnd = xml.indexOf('>', match.index);
    if (tagEnd < 0 || xml.slice(match.index, tagEnd).includes('<', 1)) {
      throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    }
    tokenPattern.lastIndex = tagEnd + 1;
    const tag = match[1];
    let decoded = tag === 'tab' ? '\t' : '\n';
    if (xml[tagEnd - 1] !== '/') {
      const closeIndex = xml.indexOf('<', tagEnd + 1);
      closingTag.lastIndex = closeIndex;
      if (closeIndex < 0 || closingTag.exec(xml)?.[1] !== tag) {
        throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
      }
      tokenPattern.lastIndex = closingTag.lastIndex;
      if (tag === 't') decoded = decodeXmlEntities(xml.slice(tagEnd + 1, closeIndex));
    } else if (tag === 't') {
      continue;
    }
    ctx.textEntries += 1;
    if (ctx.textEntries > MAX_DOCX_TEXT_ENTRIES) {
      ctx.truncated = true;
      break;
    }
    const remaining = MAX_DOCX_TEXT_LENGTH - ctx.textLength;
    if (decoded.length > remaining) {
      text += decoded.slice(0, Math.max(0, remaining));
      ctx.textLength = MAX_DOCX_TEXT_LENGTH;
      ctx.truncated = true;
      break;
    }
    ctx.textLength += decoded.length;
    text += decoded;
  }
  return text;
}

function extractParagraphText(paragraphXml: string, ctx: ParseContext): string {
  const stripped = stripIgnoredElements(paragraphXml);
  const withoutProperties = removeElementBlocks(stripped, 'pPr');
  return extractRunText(withoutProperties, ctx).replace(/\u00a0/g, ' ').trim();
}

function parseNumberingFormats(xml: string): Map<string, string> {
  const abstractFormats = new Map<string, Map<string, string>>();
  iterateElements(xml, 'abstractNum', (openTag, content) => {
    const abstractId = readAttr(openTag, 'abstractNumId');
    if (!abstractId) return;
    const levels = new Map<string, string>();
    iterateElements(content, 'lvl', (lvlOpenTag, lvlContent) => {
      const ilvl = readAttr(lvlOpenTag, 'ilvl') ?? '0';
      const numFmt = /<w:numFmt\b[^>]*\bw:val=(["'])([^"']*)\1/.exec(lvlContent)?.[2] ?? 'bullet';
      levels.set(ilvl, numFmt);
    });
    abstractFormats.set(abstractId, levels);
  });
  const formats = new Map<string, string>();
  iterateElements(xml, 'num', (_openTag, content) => {
    const numId = readAttr(_openTag, 'numId');
    if (!numId) return;
    const abstractId = /<w:abstractNumId\b[^>]*\bw:val=(["'])([^"']*)\1/.exec(content)?.[2];
    if (!abstractId) return;
    const levels = abstractFormats.get(abstractId);
    if (!levels) return;
    for (const [ilvl, format] of levels) {
      formats.set(`${numId}:${ilvl}`, format);
    }
  });
  return formats;
}

function parseParagraphBlock(
  paragraphXml: string,
  numbering: Map<string, string>,
  ctx: ParseContext,
): DocxPreviewBlock | null {
  const properties = firstElementContent(paragraphXml, 'pPr') ?? '';
  const style = /<w:pStyle\b[^>]*\bw:val=(["'])(.*?)\1/.exec(properties)?.[2]?.trim() ?? '';
  let headingLevel = 0;
  const headingMatch = /^heading\s*([1-9])$/i.exec(style);
  if (headingMatch) {
    headingLevel = Number(headingMatch[1]);
  } else if (/^title$/i.test(style)) {
    headingLevel = 1;
  } else {
    const outlineMatch = /<w:outlineLvl\b[^>]*\bw:val=(["'])(\d+)\1/.exec(properties);
    if (outlineMatch) {
      const outlineLevel = Number(outlineMatch[2]);
      if (outlineLevel >= 0 && outlineLevel <= 8) headingLevel = outlineLevel + 1;
    }
  }
  const text = extractParagraphText(paragraphXml, ctx);
  if (!text) return null;
  if (headingLevel > 0) {
    return { kind: 'heading', level: Math.min(headingLevel, MAX_HEADING_LEVEL), text };
  }
  const numPr = firstElementContent(properties, 'numPr');
  if (numPr) {
    const numId = /<w:numId\b[^>]*\bw:val=(["'])(-?\d+)\1/.exec(numPr)?.[2];
    if (numId && numId !== '0') {
      const ilvl = Number(/<w:ilvl\b[^>]*\bw:val=(["'])(\d+)\1/.exec(numPr)?.[2] ?? '0');
      const level = Number.isFinite(ilvl) ? Math.max(0, Math.min(8, ilvl)) : 0;
      const format = numbering.get(`${numId}:${level}`) ?? numbering.get(`${numId}:0`);
      const ordered = format !== undefined && format !== 'bullet' && format !== 'none';
      return { kind: 'listItem', ordered, level, text };
    }
  }
  return { kind: 'paragraph', text };
}

function extractCellText(cellXml: string, ctx: ParseContext): string {
  const parts: string[] = [];
  iterateElements(cellXml, 'p', (_openTag, content) => {
    if (ctx.truncated) return false;
    // Reserve the newline inserted by join only between nonempty paragraphs.
    const separator = parts.length > 0 ? 1 : 0;
    ctx.textLength += separator;
    const text = extractParagraphText(content, ctx);
    if (text) parts.push(text);
    else ctx.textLength -= separator;
    return undefined;
  });
  return parts.join('\n');
}

function parseTable(tblContent: string, ctx: ParseContext): string[][] {
  const rows: string[][] = [];
  const rowPattern = /<w:tr(?=[\s/>])/g;
  let rowCursor = 0;
  let rowMatch: RegExpExecArray | null;
  while ((rowMatch = rowPattern.exec(tblContent))) {
    if (rowMatch.index < rowCursor) continue;
    checkDeadline(ctx.deadline);
    if (rows.length >= MAX_DOCX_TABLE_ROWS) {
      ctx.truncated = true;
      break;
    }
    const rowRange = findElementRange(tblContent, rowMatch.index, 'tr');
    if (!rowRange) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    rowCursor = rowRange.end;
    rowPattern.lastIndex = rowRange.end;
    const rowXml = stripIgnoredElements(
      tblContent.slice(rowRange.contentStart, rowRange.contentEnd),
    );
    const cells: string[] = [];
    const cellPattern = /<w:tc(?=[\s/>])/g;
    let cellCursor = 0;
    let cellMatch: RegExpExecArray | null;
    while ((cellMatch = cellPattern.exec(rowXml))) {
      if (cellMatch.index < cellCursor) continue;
      if (cells.length >= MAX_DOCX_TABLE_COLUMNS) {
        ctx.truncated = true;
        break;
      }
      const cellRange = findElementRange(rowXml, cellMatch.index, 'tc');
      if (!cellRange) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
      cellCursor = cellRange.end;
      cellPattern.lastIndex = cellRange.end;
      const cellXml = stripIgnoredElements(
        rowXml.slice(cellRange.contentStart, cellRange.contentEnd),
      );
      cells.push(extractCellText(cellXml, ctx));
    }
    rows.push(cells);
    if (ctx.truncated) break;
  }
  return rows;
}

function extractBody(documentXml: string, numbering: Map<string, string>, ctx: ParseContext): DocxPreviewBlock[] {
  if (!/<w:document(?=[\s>])/.test(documentXml)) {
    throwIpcError('INVALID_PARAMS', 'Invalid document XML');
  }
  const bodyOpen = /<w:body(?=[\s/>])[^>]*>/.exec(documentXml);
  if (!bodyOpen) {
    throwIpcError('INVALID_PARAMS', 'Invalid document XML');
  }
  if (bodyOpen[0].endsWith('/>')) return [];
  const bodyStart = bodyOpen.index + bodyOpen[0].length;
  const bodyEnd = documentXml.lastIndexOf('</w:body>');
  if (bodyEnd < bodyStart) {
    throwIpcError('INVALID_PARAMS', 'Invalid document XML');
  }
  const bodyContent = documentXml.slice(bodyStart, bodyEnd);
  const blocks: DocxPreviewBlock[] = [];
  const tokenPattern = /<w:(p|tbl)(?=[\s/>])/g;
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(bodyContent))) {
    if (match.index < cursor) continue;
    checkDeadline(ctx.deadline);
    if (ctx.truncated) break;
    if (blocks.length >= MAX_DOCX_BLOCKS) {
      ctx.truncated = true;
      break;
    }
    const tag = match[1];
    const range = findElementRange(bodyContent, match.index, tag);
    if (!range) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    cursor = range.end;
    tokenPattern.lastIndex = range.end;
    if (range.contentStart === range.contentEnd) continue;
    const content = bodyContent.slice(range.contentStart, range.contentEnd);
    if (tag === 'tbl') {
      const rows = parseTable(content, ctx);
      if (rows.length > 0) blocks.push({ kind: 'table', rows });
    } else {
      const block = parseParagraphBlock(content, numbering, ctx);
      if (block) blocks.push(block);
    }
    if (blocks.length >= MAX_DOCX_BLOCKS) {
      ctx.truncated = true;
      break;
    }
  }
  return blocks;
}

export async function parseDocxBuffer(
  bytes: Uint8Array,
  options: { timeoutMs?: number } = {},
): Promise<DocxPreviewData> {
  const timeoutMs = options.timeoutMs ?? DOCX_READ_TIMEOUT_MS;
  const deadline = Date.now() + timeoutMs;
  try {
    const entries = inspectZipDirectory(bytes);
    const documentEntry = validateArchiveEntries(entries);
    checkDeadline(deadline);
    const documentBytes = readZipEntryBytes(bytes, documentEntry, MAX_DOCUMENT_XML_BYTES);
    checkDeadline(deadline);
    let numbering = new Map<string, string>();
    const numberingInfo = entries.find(
      (entry) => entry.name.toLowerCase() === 'word/numbering.xml' && !entry.name.endsWith('/'),
    );
    if (numberingInfo && numberingInfo.uncompressedSize <= MAX_NUMBERING_XML_BYTES) {
      const numberingBytes = readZipEntryBytes(bytes, numberingInfo, MAX_NUMBERING_XML_BYTES);
      checkDeadline(deadline);
      numbering = parseNumberingFormats(new TextDecoder('utf-8').decode(numberingBytes));
    }
    const decoder = new TextDecoder('utf-8');
    const documentXml = decoder.decode(documentBytes).replace(/^\uFEFF/, '');
    const ctx: ParseContext = {
      deadline,
      truncated: false,
      textEntries: 0,
      textLength: 0,
    };
    const blocks = extractBody(documentXml, numbering, ctx);
    return { blocks, truncated: ctx.truncated };
  } catch (error) {
    if (isIpcError(error)) throw error;
    throw createIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive', {
      cause: error,
    });
  }
}

export async function respondToDocxPreviewRequest(
  value: unknown,
): Promise<DocxPreviewProcessResponse | null> {
  const task = parseDocxPreviewRequest(value);
  if (!task) return null;
  try {
    return { id: task.id, data: await parseDocxBuffer(task.archive) };
  } catch (error) {
    const record = error as { code?: unknown; message?: unknown } | null;
    return {
      id: task.id,
      error: {
        code: record && record.code ? String(record.code) : 'INVALID_PARAMS',
        message: String((record && record.message) || record || 'Failed to parse document'),
      },
    };
  }
}

const parentPort = (process as unknown as { parentPort?: ParentPortLike }).parentPort;

if (parentPort) {
  parentPort.on('message', (event) => {
    void respondToDocxPreviewRequest(event.data).then((response) => {
      if (response) parentPort.postMessage(response);
    });
  });
}
