import { inflateRawSync } from 'node:zlib';

import {
  DOCX_PREVIEW_MAX_TABLE_COLUMNS,
  type DocxPreviewBlock,
  type DocxPreviewData,
} from '../shared/docxPreview.js';
import { createIpcError, isIpcError } from '../shared/ipc-errors.js';
import {
  createDocxPreviewInflateDiagnostic,
  parseDocxPreviewErrorDiagnostic,
  parseDocxPreviewRequest,
  type DocxPreviewProcessErrorDiagnostic,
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
const MAX_METADATA_XML_BYTES = 4 * 1024 * 1024;
const MAX_DOCX_TEXT_ENTRIES = 50_000;
const MAX_DOCX_TEXT_LENGTH = 500_000;
const MAX_DOCX_BLOCKS = 5_000;
const MAX_DOCX_TABLE_ROWS = 500;
const MAX_DOCX_TABLE_COLUMNS = DOCX_PREVIEW_MAX_TABLE_COLUMNS;
const MAX_DOCX_TABLE_CELLS = MAX_DOCX_TABLE_ROWS * MAX_DOCX_TABLE_COLUMNS;
const MAX_HEADING_LEVEL = 6;
const MAX_LIST_MARKER_LENGTH = 64;
const MAX_NUMBERING_VALUE = 1_000_000;
const inflateDiagnostics = new WeakMap<Error, DocxPreviewProcessErrorDiagnostic>();

const EOCD_SIGNATURE = 0x06054b50;
const CENTRAL_DIRECTORY_SIGNATURE = 0x02014b50;
const LOCAL_FILE_HEADER_SIGNATURE = 0x04034b50;
const XML_TOKEN =
  /<!--[\s\S]*?-->|<\?[\s\S]*?\?>|<(\/?)([^\s/<>!?]+)((?:[^<>"']|"[^"]*"|'[^']*')*)>/y;
const XML_ATTRIBUTE = /\s([^\s=]+)\s*=\s*("[^"]*"|'[^']*')/g;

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
  styles: Map<string, ParagraphStyle>;
  defaultStyleId: string;
  docDefaults: ParagraphStyle;
  numbering: NumberingDefinitions;
  activeNumbering: Map<string, string | null>;
  numberingCounters: Map<string, Map<number, number>>;
  numberingIncomplete: boolean;
  deadline: number;
  truncated: boolean;
  textEntries: number;
  textLength: number;
  tableCells: number;
  tableCellLimit: number;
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
      const ipcError = createIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive', {
        cause: error,
      });
      inflateDiagnostics.set(
        ipcError,
        createDocxPreviewInflateDiagnostic((error as { code?: unknown } | null)?.code),
      );
      throw ipcError;
    }
  } else {
    throwIpcError('PRECONDITION_FAILED', 'Document archive compression method is not supported');
  }
  if (content.byteLength !== entry.uncompressedSize) {
    throwIpcError('INVALID_PARAMS', 'Invalid or unsupported document archive');
  }
  return content;
}

function previewPrefix(uri: string): string {
  switch (uri) {
    case 'http://schemas.openxmlformats.org/wordprocessingml/2006/main':
    case 'http://purl.oclc.org/ooxml/wordprocessingml/main':
      return 'w';
    case 'http://schemas.openxmlformats.org/markup-compatibility/2006':
      return 'mc';
    default:
      return 'other';
  }
}

function decodePreviewXml(bytes: Uint8Array, deadline: number): string {
  let encoding = 'utf-8';
  if (bytes[0] === 0xff && bytes[1] === 0xfe) encoding = 'utf-16le';
  if (bytes[0] === 0xfe && bytes[1] === 0xff) encoding = 'utf-16be';
  const xml = new TextDecoder(encoding).decode(bytes);
  const root: Record<string, string> = Object.create(null);
  root.w = 'w';
  root.mc = 'mc';
  const scopes = [root];
  const alternatives: { depth: number; selected: boolean }[] = [];
  let skipDepth = 0;
  const token = XML_TOKEN;
  const attribute = XML_ATTRIBUTE;
  let output = '';
  let cursor = 0;
  let start = xml.indexOf('<');
  while (start !== -1) {
    checkDeadline(deadline);
    if (xml.startsWith('<![CDATA[', start)) {
      const end = xml.indexOf(']]>', start + 9);
      if (end < 0) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
      if (!skipDepth) {
        const text = xml
          .slice(start + 9, end)
          .replace(/&/g, '&amp;')
          .replace(/</g, '&lt;')
          .replace(/>/g, '&gt;');
        output += xml.slice(cursor, start) + text;
        cursor = end + 3;
      }
      start = xml.indexOf('<', end + 3);
      continue;
    }
    token.lastIndex = start;
    const match = token.exec(xml);
    if (!match) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    const [raw, closing, name, attrs] = match;
    if (skipDepth) {
      if (closing) skipDepth--;
      else if (name && !raw.endsWith('/>')) skipDepth++;
      cursor = token.lastIndex;
      start = xml.indexOf('<', cursor);
      continue;
    }
    let normalized = '';
    if (name) {
      const parent = scopes[scopes.length - 1];
      let scope = parent;
      if (attrs.includes('xmlns')) {
        scope = Object.create(parent);
        for (const [, key, value] of attrs.matchAll(attribute)) {
          if (key === 'xmlns' || key.startsWith('xmlns:')) {
            const prefix = key === 'xmlns' ? '' : key.slice('xmlns:'.length);
            scope[prefix] = previewPrefix(decodeXmlEntities(value.slice(1, -1)));
          }
        }
      }
      const colon = name.indexOf(':');
      const prefix = colon < 0 ? '' : name.slice(0, colon);
      const canonical = scope[prefix] ?? prefix;
      const tag = canonical ? canonical + ':' + name.slice(colon + 1) : name;
      const alternate = alternatives.at(-1);
      if (closing) {
        if (scopes.length === 1) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
        scopes.pop();
        normalized = '</' + tag + '>';
        if (alternate && scopes.length <= alternate.depth) {
          if (scopes.length < alternate.depth) alternatives.pop();
          normalized = '';
        }
      } else {
        const empty = raw.endsWith('/>');
        normalized = '<' + tag;
        let requires = '';
        for (const [, key, value] of attrs.matchAll(attribute)) {
          if (key === 'Requires') requires = decodeXmlEntities(value.slice(1, -1)).trim();
          const separator = key.indexOf(':');
          if (separator < 0) {
            if (key !== 'xmlns') normalized += ' ' + key + '=' + value;
          } else if (scope[key.slice(0, separator)] === 'w') {
            normalized += ' w' + key.slice(separator) + '=' + value;
          }
        }
        normalized += empty ? '/>' : '>';
        if (alternate && scopes.length === alternate.depth) {
          const supportedChoice =
            tag === 'mc:Choice' &&
            requires.length > 0 &&
            requires.split(/\s+/).every((key) => scope[key] === 'w' || scope[key] === 'mc');
          if (!alternate.selected && (supportedChoice || tag === 'mc:Fallback')) alternate.selected = true;
          else if (!empty) skipDepth = 1;
          normalized = '';
        } else if (tag === 'mc:AlternateContent') {
          if (!empty) alternatives.push({ depth: scopes.length + 1, selected: false });
          normalized = '';
        }
        if (!empty && !skipDepth) {
          scopes.push(scope);
        }
      }
    }
    if (normalized !== raw) {
      output += xml.slice(cursor, start) + normalized;
      cursor = token.lastIndex;
    }
    start = xml.indexOf('<', token.lastIndex);
  }
  if (skipDepth || alternatives.length) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
  return output + xml.slice(cursor);
}

function readAttr(openTag: string, name: string): string | null {
  for (const match of openTag.matchAll(XML_ATTRIBUTE)) {
    if (match[1] === name || match[1].endsWith(`:${name}`)) return match[2].slice(1, -1);
  }
  return null;
}

function findOpenTag(xml: string, tag: string, prefix = 'w'): string | null {
  const target = `${prefix}:${tag}`;
  let start = xml.indexOf('<');
  while (start !== -1) {
    XML_TOKEN.lastIndex = start;
    const match = XML_TOKEN.exec(xml);
    if (!match) return null;
    if (!match[1] && match[2] === target) return match[0];
    start = xml.indexOf('<', XML_TOKEN.lastIndex);
  }
  return null;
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

function stripIgnoredElements(xml: string, preserveParagraphProperties = false): string {
  let result = removeElementBlocks(xml, 'AlternateContent', 'mc');
  for (const tag of ['drawing', 'pict', 'object', 'txbxContent', 'instrText']) {
    result = removeElementBlocks(result, tag);
  }
  if (!preserveParagraphProperties) {
    result = removeElementBlocks(result, 'del');
    return removeElementBlocks(result, 'moveFrom');
  }
  const pattern = /<w:(pPr|del|moveFrom)(?=[\s/>])/g;
  let output = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(result))) {
    if (match.index < cursor) continue;
    const range = findElementRange(result, match.index, match[1]);
    if (!range) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    output += result.slice(cursor, match[1] === 'pPr' ? range.end : match.index);
    cursor = range.end;
    pattern.lastIndex = range.end;
  }
  output += result.slice(cursor);
  return output;
}

function isRemovedParagraphMark(properties: string): boolean {
  const rPr = directElementContent(properties, 'rPr');
  return rPr !== null && /<w:(?:del|moveFrom)(?=[\s/>])/.test(rPr);
}

function directElementContent(
  xml: string,
  tag: string,
  options: { prefix?: string; stopBefore?: readonly string[]; onlyFirst?: boolean } = {},
): string | null {
  const prefix = options.prefix ?? 'w';
  let cursor = 0;
  while (cursor < xml.length) {
    const nextLt = xml.indexOf('<', cursor);
    if (nextLt < 0) return null;
    const nameMatch = /^<([A-Za-z0-9_.-]+:[A-Za-z0-9_.-]+)(?=[\s/>])/.exec(xml.slice(nextLt));
    if (!nameMatch) return null;
    const fullTag = nameMatch[1];
    const colon = fullTag.indexOf(':');
    const elPrefix = fullTag.slice(0, colon);
    const elName = fullTag.slice(colon + 1);
    if (options.stopBefore?.includes(elName)) return null;
    const range = findElementRange(xml, nextLt, elName, elPrefix);
    if (!range) return null;
    if (elPrefix === prefix && elName === tag) {
      return xml.slice(range.contentStart, range.contentEnd);
    }
    if (options.onlyFirst) return null;
    cursor = range.end;
  }
  return null;
}

function stripRevisionPropertyChanges(properties: string, changeTags: readonly string[]): string {
  let result = properties;
  for (const tag of changeTags) {
    result = removeElementBlocks(result, tag);
  }
  return result;
}

function currentParagraphProperties(xml: string, onlyFirst = true): string {
  const raw = directElementContent(xml, 'pPr', { onlyFirst }) ?? '';
  return raw ? stripRevisionPropertyChanges(raw, ['pPrChange', 'rPrChange']) : '';
}

function isDeletedTableRow(rawRowXml: string): boolean {
  const rawTrPr = directElementContent(rawRowXml, 'trPr', { stopBefore: ['tc'] });
  if (!rawTrPr) return false;
  const currentTrPr = stripRevisionPropertyChanges(rawTrPr, ['trPrChange']);
  return /<w:del(?=[\s/>])/.test(currentTrPr);
}

function isDeletedTableCell(cellXml: string): boolean {
  const properties = directElementContent(cellXml, 'tcPr', { onlyFirst: true });
  return properties !== null && directElementContent(properties, 'cellDel') !== null;
}

function removeDeletedTableRowsAndCells(xml: string): string {
  const pattern = /<w:(tr|tc)(?=[\s/>])/g;
  let result = '';
  let cursor = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(xml))) {
    if (match.index < cursor) continue;
    const tag = match[1];
    const range = findElementRange(xml, match.index, tag);
    if (!range) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    result += xml.slice(cursor, match.index);
    const content = xml.slice(range.contentStart, range.contentEnd);
    const deleted = tag === 'tr' ? isDeletedTableRow(content) : isDeletedTableCell(content);
    if (!deleted) {
      result += xml.slice(match.index, range.contentStart);
      result += removeDeletedTableRowsAndCells(content);
      result += xml.slice(range.contentEnd, range.end);
    }
    cursor = range.end;
    pattern.lastIndex = range.end;
  }
  result += xml.slice(cursor);
  return result;
}

function extractRunText(xml: string, ctx: ParseContext): string {
  let text = '';
  const tokenPattern = /<w:(t|tab|br|cr|noBreakHyphen)(?=[\s/>])/g;
  const closingTag = /<\/w:(t|tab|br|cr|noBreakHyphen)\s*>/y;
  let match: RegExpExecArray | null;
  while ((match = tokenPattern.exec(xml))) {
    const tagEnd = xml.indexOf('>', match.index);
    if (tagEnd < 0 || xml.slice(match.index, tagEnd).includes('<', 1)) {
      throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
    }
    tokenPattern.lastIndex = tagEnd + 1;
    const tag = match[1];
    let decoded = tag === 'tab' ? '\t' : tag === 'noBreakHyphen' ? '\u2011' : '\n';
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

interface NumberingLevel {
  paragraphStyleId: string;
  start: number | null;
  numFmt: string | null;
  lvlText: string | null;
  lvlRestart: number | null;
  isLgl: boolean;
}

interface AbstractNumberingDef {
  levels: Map<number, NumberingLevel>;
  hasStyleLink: boolean;
}

interface NumberingInstance {
  abstractNumId: string;
  levelOverrides: Map<number, NumberingLevel>;
  startOverrides: Map<number, number>;
  invalidOverride: boolean;
}

interface NumberingDefinitions {
  abstracts: Map<string, AbstractNumberingDef>;
  instances: Map<string, NumberingInstance>;
  skipped: boolean;
}

function parseNonNegativeInt(raw: string | undefined): number | null {
  if (raw === undefined || !/^\d+$/.test(raw)) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 0 || value > MAX_NUMBERING_VALUE) return null;
  return value;
}

function readParagraphStyleId(xml: string): string {
  return /<w:pStyle\b[^>]*\bw:val=(["'])(.*?)\1/.exec(xml)?.[2]?.trim() ?? '';
}

function parseNumberingLevel(lvlContent: string): NumberingLevel {
  const paragraphStyleId = readParagraphStyleId(lvlContent);
  const startMatch = /<w:start\b[^>]*\bw:val=(["'])(-?\d+)\1/.exec(lvlContent);
  const start = startMatch ? parseNonNegativeInt(startMatch[2]) : 0;
  const numFmtMatch = /<w:numFmt\b[^>]*\bw:val=(["'])([^"']*)\1/.exec(lvlContent);
  const numFmt = numFmtMatch ? numFmtMatch[2].trim() : 'decimal';
  const lvlTextTag = findOpenTag(lvlContent, 'lvlText');
  const lvlText = lvlTextTag
    ? decodeXmlEntities(readAttr(lvlTextTag, 'w:val') ?? '')
    : null;
  const restartMatch = /<w:lvlRestart\b[^>]*\bw:val=(["'])(\d+)\1/.exec(lvlContent);
  const lvlRestart = restartMatch ? Number(restartMatch[2]) : null;
  const isLglMatch = /<w:isLgl(?=[\s/>])([^>]*)>/.exec(lvlContent);
  const isLglVal = isLglMatch ? readAttr(isLglMatch[0], 'w:val') : null;
  const isLgl =
    isLglMatch !== null && isLglVal !== '0' && isLglVal !== 'false' && isLglVal !== 'off';
  return { paragraphStyleId, start, numFmt, lvlText, lvlRestart, isLgl };
}

function parseNumberingDefinitions(xml: string, skipped: boolean): NumberingDefinitions {
  const abstracts = new Map<string, AbstractNumberingDef>();
  const instances = new Map<string, NumberingInstance>();
  if (!xml || skipped) return { abstracts, instances, skipped };

  iterateElements(xml, 'abstractNum', (openTag, content) => {
    const abstractId = readAttr(openTag, 'abstractNumId');
    if (!abstractId) return;
    const hasStyleLink = /<w:numStyleLink(?=[\s/>])/.test(content);
    const levels = new Map<number, NumberingLevel>();
    iterateElements(content, 'lvl', (lvlOpenTag, lvlContent) => {
      const ilvlRaw = readAttr(lvlOpenTag, 'ilvl') ?? '0';
      const ilvl = parseNonNegativeInt(ilvlRaw);
      if (ilvl === null || ilvl > 8) return;
      levels.set(ilvl, parseNumberingLevel(lvlContent));
    });
    abstracts.set(abstractId, { levels, hasStyleLink });
  });

  iterateElements(xml, 'num', (openTag, content) => {
    const numId = readAttr(openTag, 'numId');
    if (!numId) return;
    const abstractId = /<w:abstractNumId\b[^>]*\bw:val=(["'])([^"']*)\1/.exec(content)?.[2];
    if (!abstractId) return;
    const levelOverrides = new Map<number, NumberingLevel>();
    const startOverrides = new Map<number, number>();
    let invalidOverride = false;
    iterateElements(content, 'lvlOverride', (overrideOpenTag, overrideContent) => {
      const ilvlRaw = readAttr(overrideOpenTag, 'ilvl') ?? '0';
      const ilvl = parseNonNegativeInt(ilvlRaw);
      if (ilvl === null || ilvl > 8) {
        invalidOverride = true;
        return;
      }
      const startOverrideMatch = /<w:startOverride\b[^>]*\bw:val=(["'])(-?\d+)\1/.exec(
        overrideContent,
      );
      if (startOverrideMatch) {
        const parsed = parseNonNegativeInt(startOverrideMatch[2]);
        if (parsed === null) invalidOverride = true;
        else startOverrides.set(ilvl, parsed);
      }
      const overrideLvl = directElementContent(overrideContent, 'lvl');
      if (overrideLvl !== null) {
        levelOverrides.set(ilvl, parseNumberingLevel(overrideLvl));
      }
    });
    instances.set(numId, { abstractNumId: abstractId, levelOverrides, startOverrides, invalidOverride });
  });

  return { abstracts, instances, skipped: false };
}

const ROMAN_NUMERALS: readonly [number, string][] = [
  [1000, 'M'],
  [900, 'CM'],
  [500, 'D'],
  [400, 'CD'],
  [100, 'C'],
  [90, 'XC'],
  [50, 'L'],
  [40, 'XL'],
  [10, 'X'],
  [9, 'IX'],
  [5, 'V'],
  [4, 'IV'],
  [1, 'I'],
];

function formatRoman(value: number): string | null {
  if (value < 1 || value > 3999) return null;
  let remaining = value;
  let out = '';
  for (const [num, symbol] of ROMAN_NUMERALS) {
    while (remaining >= num) {
      out += symbol;
      remaining -= num;
    }
  }
  return out;
}

const CHINESE_DIGITS = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];

function formatChineseCounting(value: number): string | null {
  if (value < 0 || value > 9999) return null;
  if (value === 0) return CHINESE_DIGITS[0];
  if (value < 10) return CHINESE_DIGITS[value];
  const units = ['', '十', '百', '千'];
  const digits = String(value).split('').map(Number);
  let out = '';
  let pendingZero = false;
  for (let i = 0; i < digits.length; i += 1) {
    const d = digits[i];
    const unitIndex = digits.length - 1 - i;
    if (d === 0) {
      if (out.length > 0) pendingZero = true;
      continue;
    }
    if (pendingZero) {
      out += CHINESE_DIGITS[0];
      pendingZero = false;
    }
    if (!(d === 1 && unitIndex === 1 && out.length === 0)) {
      out += CHINESE_DIGITS[d];
    }
    out += units[unitIndex];
  }
  return out;
}

function formatNumberValue(value: number, format: string): string | null {
  switch (format) {
    case 'decimal':
      return String(value);
    case 'decimalZero':
      return value >= 0 && value < 10 ? `0${value}` : String(value);
    case 'lowerLetter': {
      if (value < 1 || value > 26 * 26) return null;
      const letter = String.fromCharCode(97 + ((value - 1) % 26));
      return letter.repeat(Math.floor((value - 1) / 26) + 1);
    }
    case 'upperLetter': {
      if (value < 1 || value > 26 * 26) return null;
      const letter = String.fromCharCode(65 + ((value - 1) % 26));
      return letter.repeat(Math.floor((value - 1) / 26) + 1);
    }
    case 'lowerRoman': {
      const roman = formatRoman(value);
      return roman ? roman.toLowerCase() : null;
    }
    case 'upperRoman':
      return formatRoman(value);
    case 'chineseCounting':
    case 'chineseCountingThousand':
      return formatChineseCounting(value);
    default:
      return null;
  }
}

function getEffectiveNumberingLevel(
  instance: NumberingInstance,
  abstractDef: AbstractNumberingDef,
  ilvl: number,
): NumberingLevel | null {
  return instance.levelOverrides.get(ilvl) ?? abstractDef.levels.get(ilvl) ?? null;
}

function getEffectiveStart(
  instance: NumberingInstance,
  abstractDef: AbstractNumberingDef,
  ilvl: number,
): number | null {
  const override = instance.startOverrides.get(ilvl);
  if (override !== undefined) return override;
  return getEffectiveNumberingLevel(instance, abstractDef, ilvl)?.start ?? null;
}

interface ResolvedListMarker {
  ordered: boolean;
  marker?: string;
}

function resolveListMarker(
  numId: string,
  level: number,
  ctx: ParseContext,
): ResolvedListMarker {
  const instance = ctx.numbering.instances.get(numId);
  if (ctx.numbering.skipped || !instance) {
    ctx.numberingIncomplete = true;
    return { ordered: false };
  }
  const abstractDef = ctx.numbering.abstracts.get(instance.abstractNumId);
  if (!abstractDef || abstractDef.hasStyleLink || instance.invalidOverride) {
    ctx.numberingIncomplete = true;
    return { ordered: true };
  }
  const levelDef = getEffectiveNumberingLevel(instance, abstractDef, level);
  if (!levelDef || !levelDef.numFmt) {
    ctx.numberingIncomplete = true;
    return { ordered: true };
  }
  const counters = ctx.numberingCounters.get(numId) ?? new Map<number, number>();
  for (const deeper of counters.keys()) {
    if (deeper <= level) continue;
    const restartAfter =
      getEffectiveNumberingLevel(instance, abstractDef, deeper)?.lvlRestart ?? deeper;
    if (restartAfter > 0 && level < restartAfter) {
      counters.delete(deeper);
    }
  }
  const start = getEffectiveStart(instance, abstractDef, level);
  if (start !== null) {
    const prev = counters.get(level);
    counters.set(level, prev === undefined ? start : prev + 1);
    ctx.numberingCounters.set(numId, counters);
  }
  if (levelDef.numFmt === 'bullet') {
    return { ordered: false };
  }
  if (levelDef.numFmt === 'none') {
    return { ordered: false, marker: '' };
  }
  const active = ctx.activeNumbering.get(instance.abstractNumId);
  if (active !== undefined && active !== numId && !instance.startOverrides.has(0)) {
    ctx.activeNumbering.set(instance.abstractNumId, null);
    ctx.numberingIncomplete = true;
    return { ordered: true };
  }
  ctx.activeNumbering.set(instance.abstractNumId, numId);
  if (start === null || levelDef.lvlText === null) {
    ctx.numberingIncomplete = true;
    return { ordered: true };
  }
  let failed = false;
  const formatted = levelDef.lvlText.replace(/%([1-9])/g, (_match, digit: string) => {
    const refLevel = Number(digit) - 1;
    if (refLevel > level) {
      failed = true;
      return '';
    }
    const refDef = getEffectiveNumberingLevel(instance, abstractDef, refLevel);
    if (!refDef || !refDef.numFmt) {
      failed = true;
      return '';
    }
    const refValue =
      counters.get(refLevel) ?? getEffectiveStart(instance, abstractDef, refLevel);
    if (refValue === null) {
      failed = true;
      return '';
    }
    const fmt = levelDef.isLgl ? 'decimal' : refDef.numFmt;
    const part = formatNumberValue(refValue, fmt);
    if (part === null) {
      failed = true;
      return '';
    }
    return part;
  });
  if (failed || formatted.length > MAX_LIST_MARKER_LENGTH) {
    ctx.numberingIncomplete = true;
    return { ordered: true };
  }
  return { ordered: true, marker: formatted };
}

interface ParagraphStyle {
  headingLevel?: number;
  numId?: string;
  ilvl?: string;
  styleChain?: readonly string[];
}

interface RawParagraphStyle extends ParagraphStyle {
  id: string;
  basedOn?: string;
}

function paragraphProperties(properties: string): ParagraphStyle {
  const outline = /<w:outlineLvl\b[^>]*\bw:val=(["'])(\d+)\1/.exec(properties)?.[2];
  const numPr = firstElementContent(properties, 'numPr') ?? '';
  return {
    headingLevel: outline === undefined ? undefined : Number(outline) < 9 ? Number(outline) + 1 : 0,
    numId: /<w:numId\b[^>]*\bw:val=(["'])(-?\d+)\1/.exec(numPr)?.[2],
    ilvl: /<w:ilvl\b[^>]*\bw:val=(["'])(\d+)\1/.exec(numPr)?.[2],
  };
}

function namedHeadingLevel(name: string): number | undefined {
  if (/^title$/i.test(name)) return 1;
  const match = /^heading\s*([1-9])$/i.exec(name);
  return match ? Number(match[1]) : undefined;
}

function mergeParagraphStyle(own: ParagraphStyle, base: ParagraphStyle): ParagraphStyle {
  const headingLevel = own.headingLevel ?? base.headingLevel;
  const numId = own.numId ?? base.numId;
  const ilvl = own.ilvl ?? base.ilvl;
  const styleChain = own.styleChain ?? base.styleChain;
  return {
    ...(headingLevel !== undefined ? { headingLevel } : {}),
    ...(numId !== undefined ? { numId } : {}),
    ...(ilvl !== undefined ? { ilvl } : {}),
    ...(styleChain ? { styleChain } : {}),
  };
}

function parseDocumentDefaultParagraphStyle(xml: string): ParagraphStyle {
  const docDefaults = firstElementContent(xml, 'docDefaults');
  if (!docDefaults) return {};
  const pPrDefault = firstElementContent(docDefaults, 'pPrDefault');
  if (!pPrDefault) return {};
  const pPr = firstElementContent(pPrDefault, 'pPr');
  if (!pPr) return {};
  const properties = paragraphProperties(
    stripRevisionPropertyChanges(pPr, ['pPrChange', 'rPrChange']),
  );
  return {
    ...(properties.numId !== undefined ? { numId: properties.numId } : {}),
    ...(properties.ilvl !== undefined ? { ilvl: properties.ilvl } : {}),
  };
}

function parseParagraphStyles(
  xml: string,
  skipped: boolean,
): {
  styles: Map<string, ParagraphStyle>;
  defaultId: string;
  docDefaults: ParagraphStyle;
  skipped: boolean;
} {
  if (skipped) {
    return { styles: new Map(), defaultId: '', docDefaults: {}, skipped: true };
  }
  const docDefaults = parseDocumentDefaultParagraphStyle(xml);
  const rawStyles = new Map<string, RawParagraphStyle>();
  let defaultId = '';
  iterateElements(xml, 'style', (openTag, content) => {
    const id = readAttr(openTag, 'styleId');
    const type = readAttr(openTag, 'type');
    if (!id || (type && type !== 'paragraph')) return;
    const defaultAttr = readAttr(openTag, 'default');
    if (!defaultId && defaultAttr && /^(?:1|true|on)$/i.test(defaultAttr.trim())) defaultId = id;
    const style = paragraphProperties(currentParagraphProperties(content, false));
    const name = /<w:name\b[^>]*\bw:val=(["'])([^"']*)\1/.exec(content)?.[2];
    if (name) style.headingLevel ??= namedHeadingLevel(name.trim());
    const basedOn = /<w:basedOn\b[^>]*\bw:val=(["'])([^"']*)\1/.exec(content)?.[2];
    rawStyles.set(id, { id, ...style, ...(basedOn !== undefined ? { basedOn } : {}) });
  });
  const styles = new Map<string, ParagraphStyle>();
  for (const startId of rawStyles.keys()) {
    if (styles.has(startId)) continue;
    const chain: RawParagraphStyle[] = [];
    const seen = new Set<string>();
    let currentId: string | undefined = startId;
    let cachedBase: ParagraphStyle | undefined;
    while (currentId && !seen.has(currentId)) {
      const cached = styles.get(currentId);
      if (cached) {
        cachedBase = cached;
        break;
      }
      seen.add(currentId);
      const current = rawStyles.get(currentId);
      if (!current) {
        currentId = undefined;
        break;
      }
      chain.push(current);
      currentId = current.basedOn;
    }
    const cyclic = currentId !== undefined && seen.has(currentId);
    let style: ParagraphStyle = cachedBase ?? {};
    for (let index = chain.length - 1; index >= 0; index -= 1) {
      style = mergeParagraphStyle(chain[index], style);
    }
    styles.set(startId, style);
    if (!cyclic) {
      style = cachedBase ?? {};
      for (let index = chain.length - 1; index >= 0; index -= 1) {
        style = mergeParagraphStyle(chain[index], style);
        styles.set(chain[index].id, style);
      }
    }
  }
  for (const id of rawStyles.keys()) {
    const resolved = styles.get(id);
    if (!resolved) continue;
    const styleChain: string[] = [];
    const seen = new Set<string>();
    let currentId: string | undefined = id;
    while (currentId && !seen.has(currentId)) {
      const current = rawStyles.get(currentId);
      if (!current) break;
      seen.add(currentId);
      styleChain.push(currentId);
      currentId = current.basedOn;
    }
    styles.set(id, { ...resolved, styleChain });
  }
  return { styles, defaultId, docDefaults, skipped: false };
}

function resolveParagraphNum(
  direct: ParagraphStyle,
  style: ParagraphStyle | undefined,
  styleId: string,
  ctx: ParseContext,
): { numId: string; level: number } | null {
  const numId = direct.numId ?? style?.numId;
  if (!numId || numId === '0') return null;
  const styleChain = style?.styleChain ?? (styleId ? [styleId] : []);
  if (direct.ilvl === undefined && styleChain.length > 0) {
    const instance = ctx.numbering.instances.get(numId);
    const abstractDef = instance && ctx.numbering.abstracts.get(instance.abstractNumId);
    if (instance && abstractDef) {
      for (const linkedStyleId of styleChain) {
        let linkedLevel: number | undefined;
        for (let level = 0; level <= 8; level += 1) {
          const levelDef = getEffectiveNumberingLevel(instance, abstractDef, level);
          if (levelDef?.paragraphStyleId !== linkedStyleId) continue;
          if (linkedLevel !== undefined) {
            ctx.numberingIncomplete = true;
            return null;
          }
          linkedLevel = level;
        }
        if (linkedLevel !== undefined) return { numId, level: linkedLevel };
      }
    }
  }
  const rawIlvl =
    direct.ilvl ?? (direct.numId && direct.numId !== style?.numId ? undefined : style?.ilvl) ?? '0';
  const ilvl = Number(rawIlvl);
  const level = Number.isFinite(ilvl) ? Math.max(0, Math.min(8, ilvl)) : 0;
  return { numId, level };
}

function prependMarker(text: string, marker: string | undefined, ctx: ParseContext): string {
  if (!marker) return text;
  const prefix = text ? `${marker} ` : marker;
  if (ctx.textLength + prefix.length > MAX_DOCX_TEXT_LENGTH) {
    ctx.truncated = true;
    return text;
  }
  ctx.textLength += prefix.length;
  return prefix + text;
}

function parseParagraphBlock(
  paragraphXml: string,
  ctx: ParseContext,
): Exclude<DocxPreviewBlock, { kind: 'table' }> | null {
  const properties = currentParagraphProperties(paragraphXml);
  const explicitStyleId = readParagraphStyleId(properties);
  const id = explicitStyleId || ctx.defaultStyleId;
  const style = id ? ctx.styles.get(id) : undefined;
  const direct = paragraphProperties(properties);
  const effectiveStyle = mergeParagraphStyle(style ?? {}, ctx.docDefaults);
  const headingLevel = direct.headingLevel ?? style?.headingLevel ?? namedHeadingLevel(id) ?? 0;
  const text = extractParagraphText(paragraphXml, ctx);
  const num = isRemovedParagraphMark(properties)
    ? null
    : resolveParagraphNum(direct, effectiveStyle, id, ctx);
  if (!text && !num) return null;
  const resolved = num ? resolveListMarker(num.numId, num.level, ctx) : null;
  if (headingLevel > 0) {
    return {
      kind: 'heading',
      level: Math.min(headingLevel, MAX_HEADING_LEVEL),
      text: prependMarker(text, resolved?.marker, ctx),
    };
  }
  if (num && resolved) {
    return {
      kind: 'listItem',
      ordered: resolved.ordered,
      level: num.level,
      text,
      ...(resolved.marker !== undefined ? { marker: resolved.marker } : {}),
    };
  }
  return { kind: 'paragraph', text };
}

function extractCellText(cellXml: string, ctx: ParseContext): string {
  const parts: string[] = [];
  iterateElements(cellXml, 'p', (_openTag, content) => {
    if (ctx.truncated) return false;
    const separator = parts.length > 0 ? 1 : 0;
    ctx.textLength += separator;
    const block = parseParagraphBlock(content, ctx);
    if (block) {
      const marker = block.kind === 'listItem' ? block.marker : undefined;
      parts.push(prependMarker(block.text, marker, ctx));
    } else {
      ctx.textLength -= separator;
    }
    return undefined;
  });
  return parts.join('\n');
}

function parseTableGridBefore(rawRowXml: string): number {
  const rawTrPr = directElementContent(rawRowXml, 'trPr', { stopBefore: ['tc'] });
  if (!rawTrPr) return 0;
  const trPr = stripRevisionPropertyChanges(rawTrPr, ['trPrChange']);
  const raw = /<w:gridBefore\b[^>]*\bw:val=(["'])(\d+)\1/.exec(trPr)?.[2];
  if (!raw) return 0;
  const value = Number(raw);
  if (!Number.isFinite(value) || value >= MAX_DOCX_TABLE_COLUMNS) {
    return MAX_DOCX_TABLE_COLUMNS - 1;
  }
  if (!Number.isInteger(value) || value <= 0) return 0;
  return value;
}

function parseTableCellGridSpan(cellXml: string): number {
  const rawTcPr = directElementContent(cellXml, 'tcPr', { onlyFirst: true });
  if (!rawTcPr) return 1;
  const tcPr = stripRevisionPropertyChanges(rawTcPr, ['tcPrChange']);
  const raw = /<w:gridSpan\b[^>]*\bw:val=(["'])(\d+)\1/.exec(tcPr)?.[2];
  if (!raw) return 1;
  const value = Number(raw);
  if (!Number.isFinite(value) || value >= MAX_DOCX_TABLE_COLUMNS) {
    return MAX_DOCX_TABLE_COLUMNS;
  }
  if (!Number.isInteger(value) || value <= 1) return 1;
  return value;
}

function parseTable(
  tblContent: string,
  ctx: ParseContext,
): { rows: string[][]; columnSpans?: number[][] } {
  const rows: string[][] = [];
  const columnSpans: number[][] = [];
  let hasColumnSpan = false;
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
    const rawRowXml = tblContent.slice(rowRange.contentStart, rowRange.contentEnd);
    if (isDeletedTableRow(rawRowXml)) continue;
    const rowXml = stripIgnoredElements(removeDeletedTableRowsAndCells(rawRowXml), true);
    const leading = parseTableGridBefore(rawRowXml);
    const remainingCells = Math.max(0, ctx.tableCellLimit - ctx.tableCells);
    const leadingCount = Math.min(leading, remainingCells);
    if (leadingCount < leading) ctx.truncated = true;
    ctx.tableCells += leadingCount;
    const cells: string[] = Array(leadingCount).fill('');
    const spans: number[] = Array(leadingCount).fill(1);
    const cellPattern = /<w:tc(?=[\s/>])/g;
    let cellCursor = 0;
    let cellMatch: RegExpExecArray | null;
    if (!ctx.truncated) {
      while ((cellMatch = cellPattern.exec(rowXml))) {
        if (cellMatch.index < cellCursor) continue;
        if (cells.length >= MAX_DOCX_TABLE_COLUMNS || ctx.tableCells >= ctx.tableCellLimit) {
          ctx.truncated = true;
          break;
        }
        const cellRange = findElementRange(rowXml, cellMatch.index, 'tc');
        if (!cellRange) throwIpcError('INVALID_PARAMS', 'Document XML is malformed');
        cellCursor = cellRange.end;
        cellPattern.lastIndex = cellRange.end;
        const cellXml = rowXml.slice(cellRange.contentStart, cellRange.contentEnd);
        const span = parseTableCellGridSpan(cellXml);
        ctx.tableCells += 1;
        cells.push(extractCellText(cellXml, ctx));
        spans.push(span);
        if (span > 1) hasColumnSpan = true;
        if (ctx.truncated) break;
      }
    }
    if (cells.length > 0) {
      rows.push(cells);
      columnSpans.push(spans);
    }
    if (ctx.truncated) break;
  }
  return hasColumnSpan ? { rows, columnSpans } : { rows };
}

function extractBody(documentXml: string, ctx: ParseContext): DocxPreviewBlock[] {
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
    const content = bodyContent.slice(range.contentStart, range.contentEnd);
    if (tag === 'tbl') {
      const table = parseTable(content, ctx);
      if (table.rows.length > 0) {
        blocks.push({
          kind: 'table',
          rows: table.rows,
          ...(table.columnSpans ? { columnSpans: table.columnSpans } : {}),
        });
      }
    } else {
      const block = parseParagraphBlock(content, ctx);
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
  options: { timeoutMs?: number; tableCellLimit?: number; metadataXmlLimit?: number } = {},
): Promise<DocxPreviewData> {
  const timeoutMs = options.timeoutMs ?? DOCX_READ_TIMEOUT_MS;
  const requestedCellLimit = options.tableCellLimit;
  const tableCellLimit =
    typeof requestedCellLimit === 'number' &&
    Number.isSafeInteger(requestedCellLimit) &&
    requestedCellLimit >= 0
      ? Math.min(requestedCellLimit, MAX_DOCX_TABLE_CELLS)
      : MAX_DOCX_TABLE_CELLS;
  const requestedMetadataLimit = options.metadataXmlLimit;
  const metadataXmlLimit =
    typeof requestedMetadataLimit === 'number' &&
    Number.isSafeInteger(requestedMetadataLimit) &&
    requestedMetadataLimit >= 0
      ? Math.min(requestedMetadataLimit, MAX_METADATA_XML_BYTES)
      : MAX_METADATA_XML_BYTES;
  const deadline = Date.now() + timeoutMs;
  try {
    const entries = inspectZipDirectory(bytes);
    const documentEntry = validateArchiveEntries(entries);
    checkDeadline(deadline);
    const documentBytes = readZipEntryBytes(bytes, documentEntry, MAX_DOCUMENT_XML_BYTES);
    checkDeadline(deadline);
    function readMetadata(name: string): { xml: string; skipped: boolean } {
      const entry = entries.find((item) => item.name.toLowerCase() === name);
      if (!entry) return { xml: '', skipped: false };
      if (entry.uncompressedSize > metadataXmlLimit) return { xml: '', skipped: true };
      const xml = decodePreviewXml(readZipEntryBytes(bytes, entry, metadataXmlLimit), deadline);
      checkDeadline(deadline);
      return { xml, skipped: false };
    }
    const numberingMeta = readMetadata('word/numbering.xml');
    const numbering = parseNumberingDefinitions(numberingMeta.xml, numberingMeta.skipped);
    const stylesMeta = readMetadata('word/styles.xml');
    const parsedStyles = parseParagraphStyles(stylesMeta.xml, stylesMeta.skipped);
    const documentXml = decodePreviewXml(documentBytes, deadline);
    const ctx: ParseContext = {
      styles: parsedStyles.styles,
      defaultStyleId: parsedStyles.defaultId,
      docDefaults: parsedStyles.docDefaults,
      numbering,
      activeNumbering: new Map(),
      numberingCounters: new Map(),
      numberingIncomplete: parsedStyles.skipped,
      deadline,
      truncated: false,
      textEntries: 0,
      textLength: 0,
      tableCells: 0,
      tableCellLimit,
    };
    const blocks = extractBody(documentXml, ctx);
    return {
      blocks,
      truncated: ctx.truncated,
      ...(ctx.numberingIncomplete ? { numberingIncomplete: true } : {}),
    };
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
    const diagnostic =
      error instanceof Error ? parseDocxPreviewErrorDiagnostic(inflateDiagnostics.get(error)) : null;
    return {
      id: task.id,
      error: {
        code: record && record.code ? String(record.code) : 'INVALID_PARAMS',
        message: String((record && record.message) || record || 'Failed to parse document'),
        ...(diagnostic ? { diagnostic } : {}),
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
