import { ViewPackageCache, type ViewPackageIdentity } from '@cindy/device-link';
import { decodeAssetPath, MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, MCP_APP_VIEW_PACKAGE_MAX_BYTES, pluginAssetType,
  type McpAppViewPackage } from '@cindy/maker-shared/mcp-apps';
import { bytesToHex } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { Inflate } from 'pako';
import { base64ToUint8Array } from '../utils/gzipBase64';

const blockBytes = 512;
const maxFileBytes = 4 * 1024 * 1024;
const maxContentsBytes = 8 * 1024 * 1024;
const maxArchiveBytes = 10 * 1024 * 1024;
const maxFiles = 512;
const invalid = () => new Error('MCP_APP_INVALID_VIEW_PACKAGE');

export interface MobileViewPackage {
  html: string;
  entry: string;
  files: ReadonlyMap<string, Uint8Array>;
  size: number;
}

function safePath(name: string): boolean {
  return name === decodeAssetPath(name.split('/').map(encodeURIComponent).join('/'));
}

export function assertMobileViewPackage(value: McpAppViewPackage): void {
  if (value.format !== 'tar+gzip' || !Number.isSafeInteger(value.size) || value.size < 1 || value.size > MCP_APP_VIEW_PACKAGE_MAX_BYTES ||
      typeof value.entry !== 'string' || !safePath(value.entry) || !/\.html?$/i.test(value.entry) ||
      typeof value.ticket !== 'string' || !/^[a-f0-9-]{36}$/.test(value.ticket) ||
      typeof value.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.sha256) ||
      typeof value.installSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(value.installSha256)) throw invalid();
}

function concatenate(chunks: Uint8Array[], length: number): Uint8Array {
  const result = new Uint8Array(length);
  let offset = 0;
  for (const chunk of chunks) {
    if (chunk.length > length - offset) throw invalid();
    result.set(chunk, offset);
    offset += chunk.length;
  }
  if (offset !== length) throw invalid();
  return result;
}

function inflateArchive(bytes: Uint8Array): Uint8Array {
  const inflate = new Inflate({ windowBits: 31 });
  const chunks: Uint8Array[] = [];
  let length = 0;
  inflate.onData = (chunk) => {
    if (!(chunk instanceof Uint8Array) || chunk.length > maxArchiveBytes - length) throw invalid();
    chunks.push(chunk);
    length += chunk.length;
  };
  if (!inflate.push(bytes, true) || inflate.err || length < 2 * blockBytes) throw invalid();
  return concatenate(chunks, length);
}

function field(header: Uint8Array, start: number, end: number, decoder: TextDecoder): string {
  const bytes = header.subarray(start, end);
  const terminator = bytes.indexOf(0);
  return decoder.decode(terminator === -1 ? bytes : bytes.subarray(0, terminator));
}

function octal(value: string): number {
  if (!/^[0-7]+$/.test(value.trim())) throw invalid();
  return parseInt(value, 8);
}

function paxPath(data: Uint8Array, decoder: TextDecoder): string {
  const record = decoder.decode(data);
  const match = /^(\d{1,4}) path=([^\r\n]+)\n$/.exec(record);
  if (!match || Number(match[1]) !== data.length || !safePath(match[2]!)) throw invalid();
  return match[2]!;
}

function readArchive(archive: Uint8Array, description: ViewPackageIdentity): MobileViewPackage {
  const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
  const files = new Map<string, Uint8Array>();
  const names = new Set<string>();
  let total = 0;
  let offset = 0;
  let extendedPath: string | undefined;
  while (offset + 2 * blockBytes <= archive.length) {
    const header = archive.subarray(offset, offset + blockBytes);
    if (header.every(byte => byte === 0)) {
      if (extendedPath || archive.length % blockBytes || archive.subarray(offset).some(byte => byte !== 0)) throw invalid();
      const entry = files.get(description.entry);
      if (!entry) throw invalid();
      files.delete(description.entry);
      const html = decoder.decode(entry);
      const retainedBytes = [...files.values()].reduce((size, bytes) => size + bytes.length, 0);
      return { html, entry: description.entry, files, size: retainedBytes + html.length * 2 };
    }
    const checksum = header.reduce((sum, byte, index) => sum + (index >= 148 && index < 156 ? 32 : byte), 0);
    if (field(header, 257, 263, decoder) !== 'ustar' || octal(field(header, 148, 156, decoder)) !== checksum) throw invalid();
    const size = octal(field(header, 124, 136, decoder));
    const start = offset + blockBytes;
    offset = start + Math.ceil(size / blockBytes) * blockBytes;
    if (offset > archive.length - 2 * blockBytes) throw invalid();
    const data = archive.subarray(start, start + size);
    const kind = header[156];
    if (kind === 120) {
      if (extendedPath || size > 2048) throw invalid();
      extendedPath = paxPath(data, decoder);
      continue;
    }
    const prefix = extendedPath ? '' : field(header, 345, 500, decoder);
    const name = extendedPath ?? (prefix ? prefix + '/' : '') + field(header, 0, 100, decoder);
    extendedPath = undefined;
    const canonical = name.normalize('NFKC').toUpperCase();
    if (kind !== 48 || !safePath(name) || names.has(canonical) || names.size >= maxFiles ||
        size > maxFileBytes || total + size > maxContentsBytes ||
        (name === description.entry ? !/\.html?$/i.test(name) : !pluginAssetType(name))) throw invalid();
    names.add(canonical);
    files.set(name, data.slice());
    total += size;
  }
  throw invalid();
}

export async function unpackMobileViewPackage(description: ViewPackageIdentity, chunks: Uint8Array[]): Promise<MobileViewPackage> {
  try {
    if (description.size < 1 || description.size > MCP_APP_VIEW_PACKAGE_MAX_BYTES) throw invalid();
    const bytes = concatenate(chunks, description.size);
    if (bytes[0] !== 0x1f || bytes[1] !== 0x8b || bytesToHex(sha256(bytes)) !== description.sha256) throw invalid();
    return readArchive(inflateArchive(bytes), description);
  } catch {
    throw invalid();
  }
}

export const mobileViewPackages = new ViewPackageCache(
  MCP_APP_VIEW_PACKAGE_BLOCK_BYTES, base64ToUint8Array, unpackMobileViewPackage,
);
