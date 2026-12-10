import type { FeishuLocalReasonCode } from './types.js';

export const FEISHU_LOCAL_MIN_VERSION = '1.0.57';
export const FEISHU_LOCAL_VERSION_RANGE = '>=1.0.57 <2.0.0';
export const FEISHU_LOCAL_REQUIRED_SCOPES = ['sheets:spreadsheet', 'drive:drive'] as const;
export const FEISHU_LOCAL_CAPABILITIES = [
  'status',
  'read_cells',
  'set_cell_image',
  'clear_cells',
  'connect',
] as const;

export const FEISHU_LOCAL_CLI_MANIFEST = {
  id: 'lark-cli',
  publisher: 'larksuite',
  versionRange: FEISHU_LOCAL_VERSION_RANGE,
  minSupportedVersion: FEISHU_LOCAL_MIN_VERSION,
  artifact: { binaryName: 'lark-cli', checksumAlgorithm: 'sha256', checksum: null },
  signature: {
    algorithm: 'ed25519',
    keyId: 'cindy-builtin-feishu-cli-v1',
    value: null,
    trust: 'builtin-pinned',
  },
  requiredScopes: [...FEISHU_LOCAL_REQUIRED_SCOPES],
  commands: {
    status: { argvTemplate: ['auth', 'status', '--json'], risk: 'read' },
    readCells: { argvTemplate: ['sheets', '+cells-get', '--format', 'json'], risk: 'read' },
    setCellImage: { argvTemplate: ['sheets', '+cells-set-image', '--format', 'json'], risk: 'write' },
    clearCells: { argvTemplate: ['sheets', '+cells-clear', '--format', 'json'], risk: 'high-risk-write' },
    connect: { argvTemplate: ['auth', 'login', '--domain', 'sheets,drive', '--no-wait', '--json'], risk: 'auth' },
  },
} as const;

export interface FeishuLocalSheetRef {
  sheet_id?: string;
  sheet_name?: string;
}

function parseJsonObject(raw: string): Record<string, unknown> | null {
  const trimmed = raw.trim();
  const first = trimmed.indexOf('{');
  const last = trimmed.lastIndexOf('}');
  if (first < 0 || last <= first) return null;
  try {
    const value: unknown = JSON.parse(trimmed.slice(first, last + 1));
    return value && typeof value === 'object' && !Array.isArray(value)
      ? value as Record<string, unknown>
      : null;
  } catch {
    return null;
  }
}

function readString(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 ? value : null;
}

function parseSemver(value: string): [number, number, number] | null {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(value.trim());
  if (!match) return null;
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function compareSemver(a: string, b: string): number {
  const left = parseSemver(a);
  const right = parseSemver(b);
  if (!left || !right) return Number.NaN;
  for (let i = 0; i < 3; i += 1) {
    if (left[i] !== right[i]) return left[i] < right[i] ? -1 : 1;
  }
  return 0;
}

export function isVersionSupported(version: string | null): boolean {
  if (!version) return false;
  const match = /^>=\s*(\d+\.\d+\.\d+)\s+<\s*(\d+\.\d+\.\d+)$/.exec(FEISHU_LOCAL_VERSION_RANGE);
  if (!match) return false;
  return compareSemver(version, match[1]) >= 0 && compareSemver(version, match[2]) < 0;
}

export function parseVersionOutput(stdout: string): string | null {
  const match = /(?:lark-cli version\s+)?(\d+\.\d+\.\d+)/i.exec(stdout);
  return match?.[1] ?? null;
}

export interface A1Bounds {
  firstRow: number | null;
  lastRow: number | null;
  firstColumn: number | null;
  lastColumn: number | null;
}

type A1Endpoint =
  | { kind: 'cell'; row: number; column: number }
  | { kind: 'column'; column: number }
  | { kind: 'row'; row: number };

function columnNumber(value: string): number | null {
  let column = 0;
  for (const letter of value.toUpperCase()) {
    const digit = letter.charCodeAt(0) - 64;
    if (digit < 1 || digit > 26) return null;
    column = column * 26 + digit;
    if (!Number.isSafeInteger(column)) return null;
  }
  return column;
}

function positiveRow(value: string): number | null {
  const row = Number(value);
  return Number.isSafeInteger(row) && row > 0 ? row : null;
}

function parseA1Endpoint(value: string): A1Endpoint | null {
  const cell = /^([A-Za-z]+)(\d+)$/.exec(value);
  if (cell) {
    const column = columnNumber(cell[1]);
    const row = positiveRow(cell[2]);
    return column !== null && row !== null ? { kind: 'cell', row, column } : null;
  }
  if (/^[A-Za-z]+$/.test(value)) {
    const column = columnNumber(value);
    return column !== null ? { kind: 'column', column } : null;
  }
  if (/^\d+$/.test(value)) {
    const row = positiveRow(value);
    return row !== null ? { kind: 'row', row } : null;
  }
  return null;
}

export function parseA1Range(value: string): A1Bounds | null {
  const parts = value.split(':');
  if (parts.length < 1 || parts.length > 2) return null;
  const start = parseA1Endpoint(parts[0]);
  const end = parts.length === 2 ? parseA1Endpoint(parts[1]) : start;
  if (!start || !end || start.kind !== end.kind) return null;
  if (start.kind === 'cell' && end.kind === 'cell') {
    if (start.row > end.row || start.column > end.column) return null;
    return {
      firstRow: start.row,
      lastRow: end.row,
      firstColumn: start.column,
      lastColumn: end.column,
    };
  }
  if (start.kind === 'column' && end.kind === 'column') {
    if (start.column > end.column) return null;
    return { firstRow: null, lastRow: null, firstColumn: start.column, lastColumn: end.column };
  }
  if (start.kind === 'row' && end.kind === 'row') {
    if (start.row > end.row) return null;
    return { firstRow: start.row, lastRow: end.row, firstColumn: null, lastColumn: null };
  }
  return null;
}

export function parseA1Cell(value: string): A1Bounds | null {
  const bounds = parseA1Range(value);
  if (!bounds || bounds.firstRow === null || bounds.lastRow === null ||
      bounds.firstColumn === null || bounds.lastColumn === null ||
      bounds.firstRow !== bounds.lastRow || bounds.firstColumn !== bounds.lastColumn) return null;
  return bounds;
}

function axisCovers(
  outerFirst: number | null,
  outerLast: number | null,
  innerFirst: number | null,
  innerLast: number | null,
): boolean {
  if (innerFirst === null || innerLast === null) return outerFirst === null || outerLast === null;
  if (outerFirst === null || outerLast === null) return true;
  return outerFirst <= innerFirst && outerLast >= innerLast;
}

export function a1RangeCovers(outer: A1Bounds, inner: A1Bounds): boolean {
  return axisCovers(outer.firstRow, outer.lastRow, inner.firstRow, inner.lastRow)
    && axisCovers(outer.firstColumn, outer.lastColumn, inner.firstColumn, inner.lastColumn);
}

export function isValidSingleCell(value: string): boolean {
  return parseA1Cell(value) !== null;
}

export function isValidA1Range(value: string): boolean {
  return parseA1Range(value) !== null;
}

const VERIFICATION_HOSTS = [
  'feishu.cn',
  'larksuite.com',
  'open.feishu.cn',
  'accounts.feishu.cn',
  'open.larksuite.com',
  'accounts.larksuite.com',
] as const;

export function isValidVerificationUrl(value: string): boolean {
  try {
    const url = new URL(value);
    if (url.protocol !== 'https:' || url.username || url.password || url.hash) return false;
    if (url.port && url.port !== '443') return false;
    const host = url.hostname.toLowerCase();
    if (!VERIFICATION_HOSTS.some(allowed => host === allowed || host.endsWith(`.${allowed}`))) return false;
    for (const key of url.searchParams.keys()) {
      const lower = key.toLowerCase();
      if (/token|secret|device|access|refresh/.test(lower)) return false;
      if (lower.includes('code') && lower !== 'user_code' && lower !== 'usercode') return false;
    }
    return true;
  } catch {
    return false;
  }
}

export function isValidImageRef(value: string): boolean {
  return /^(?:cindy-media:\/\/blobs\/[a-f0-9]{32,}\.[a-zA-Z0-9]+|xdt-image:\/\/[A-Za-z0-9_-]+\/[A-Za-z0-9._-]+\.(?:png|jpe?g|gif|webp|bmp))$/i.test(value);
}

export function buildSpreadsheetArgs(spreadsheet: string): string[] {
  const isUrl = /^https?:\/\//i.test(spreadsheet) || spreadsheet.includes('://');
  return [isUrl ? '--url' : '--spreadsheet-token', spreadsheet];
}

export function buildSheetArgs(sheet: FeishuLocalSheetRef): string[] {
  if (sheet.sheet_id) return ['--sheet-id', sheet.sheet_id];
  if (sheet.sheet_name) return ['--sheet-name', sheet.sheet_name];
  return [];
}

export function buildReadCellsArgs(input: {
  spreadsheet: string;
  sheet: FeishuLocalSheetRef;
  range: string;
  include?: readonly string[];
}): string[] {
  return [
    ...FEISHU_LOCAL_CLI_MANIFEST.commands.readCells.argvTemplate,
    '--as', 'user',
    ...buildSpreadsheetArgs(input.spreadsheet),
    ...buildSheetArgs(input.sheet),
    '--range', input.range,
    ...(input.include?.length ? ['--include', input.include.join(',')] : []),
  ];
}

export function buildSetCellImageArgs(input: {
  spreadsheet: string;
  sheet: FeishuLocalSheetRef;
  cell: string;
  imagePath: string;
  displayName?: string;
  dryRun: boolean;
}): string[] {
  const name = input.displayName ?? input.imagePath.split(/[\\/]/).pop() ?? 'image';
  return [
    ...FEISHU_LOCAL_CLI_MANIFEST.commands.setCellImage.argvTemplate,
    '--as', 'user',
    ...buildSpreadsheetArgs(input.spreadsheet),
    ...buildSheetArgs(input.sheet),
    '--range', input.cell,
    '--image', input.imagePath,
    '--name', name,
    ...(input.dryRun ? ['--dry-run'] : []),
  ];
}

export function buildClearCellsArgs(input: {
  spreadsheet: string;
  sheet: FeishuLocalSheetRef;
  range: string;
  scope: 'content' | 'formats' | 'all';
  dryRun: boolean;
  confirmed: boolean;
}): string[] {
  return [
    ...FEISHU_LOCAL_CLI_MANIFEST.commands.clearCells.argvTemplate,
    '--as', 'user',
    ...buildSpreadsheetArgs(input.spreadsheet),
    ...buildSheetArgs(input.sheet),
    '--range', input.range,
    '--scope', input.scope,
    ...(input.dryRun ? ['--dry-run'] : []),
    ...(!input.dryRun && input.confirmed ? ['--yes'] : []),
  ];
}

function cellRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function isIncompleteCellReply(reply: Record<string, unknown>): boolean {
  return reply.has_more === true || reply.truncated === true
    || (typeof reply.warning_message === 'string' && reply.warning_message.trim() !== '');
}

export interface CellMatrix {
  values: unknown[][];
  bounds: { [Axis in keyof A1Bounds]: number };
}

function parseCellMatrix(values: unknown, requested: A1Bounds): CellMatrix | null {
  if (!Array.isArray(values) || !Array.isArray(values[0]) || !values[0].length) return null;
  const width = values[0].length;
  if (!values.every(row => Array.isArray(row) && row.length === width)) return null;

  const firstRow = requested.firstRow ?? 1;
  const firstColumn = requested.firstColumn ?? 1;
  const lastRow = firstRow + (values.length - 1);
  const lastColumn = firstColumn + (width - 1);
  if (!Number.isSafeInteger(lastRow) || !Number.isSafeInteger(lastColumn) ||
      (requested.lastRow !== null && requested.lastRow !== lastRow) ||
      (requested.lastColumn !== null && requested.lastColumn !== lastColumn)) return null;
  return { values, bounds: { firstRow, lastRow, firstColumn, lastColumn } };
}

function matchesReturnedRange(range: unknown, bounds: A1Bounds): boolean {
  if (typeof range !== 'string') return false;
  const actual = parseA1Range(range.slice(range.lastIndexOf('!') + 1));
  return actual !== null && a1RangeCovers(actual, bounds) && a1RangeCovers(bounds, actual);
}

function indexedAxisMatches(indices: readonly unknown[], start: number, length: number): boolean {
  return indices.length === length && indices.every((index, offset) => index === start + offset);
}

function parseIndexedCells(range: unknown, requested: A1Bounds): CellMatrix | null {
  const record = cellRecord(range);
  if (!record || isIncompleteCellReply(record)) return null;
  const { cells, row_indices: rows, col_indices: columns } = record;
  const matrix = parseCellMatrix(cells, requested);
  if (!matrix || !Array.isArray(rows) || !Array.isArray(columns)) return null;
  const columnIndices = columns.map(column => typeof column === 'string' ? columnNumber(column) : null);
  if (!indexedAxisMatches(rows, requested.firstRow ?? 1, matrix.values.length) ||
      !indexedAxisMatches(columnIndices, requested.firstColumn ?? 1, matrix.values[0].length) ||
      (record.actual_range !== undefined && !matchesReturnedRange(record.actual_range, matrix.bounds))) return null;
  return matrix;
}

function parseLegacyCells(
  root: Record<string, unknown>,
  data: Record<string, unknown> | null,
  requested: A1Bounds,
): CellMatrix | null {
  const dataRanges = data?.cell_ranges;
  const dataRange = Array.isArray(dataRanges) && dataRanges.length === 1 ? dataRanges[0] : null;
  const candidates = [
    { reply: root.values, envelope: root },
    { reply: data?.values, envelope: data },
    { reply: data?.valueRange, envelope: data },
    { reply: dataRanges === undefined ? undefined : dataRange, envelope: data },
    { reply: root.cell_ranges, envelope: root },
  ];
  const candidate = candidates.find(({ reply }) => reply !== undefined);
  if (!candidate) return null;
  const record = cellRecord(candidate.reply);
  if (record && isIncompleteCellReply(record)) return null;
  const matrix = parseCellMatrix(record ? record.values : candidate.reply, requested);
  if (!matrix) return null;

  const declared = [root, candidate.envelope, record]
    .flatMap(envelope => [envelope?.actual_range, envelope?.range])
    .filter(range => range !== undefined);
  if ((requested.lastRow === null || requested.lastColumn === null) && declared.length === 0) return null;
  if (declared.some(range => !matchesReturnedRange(range, matrix.bounds))) return null;
  return matrix;
}

export function parseCellMatrixReply(stdout: string, range: string, required?: A1Bounds): CellMatrix | null {
  const requested = parseA1Range(range);
  if (!requested) return null;
  const root = parseJsonObject(stdout);
  if (!root || root.ok === false || isIncompleteCellReply(root)) return null;
  const data = cellRecord(root.data);
  if (data && isIncompleteCellReply(data)) return null;
  const indexed = data && 'ranges' in data ? data : root;
  let matrix: CellMatrix | null;
  if ('ranges' in indexed) {
    matrix = Array.isArray(indexed.ranges) && indexed.ranges.length === 1
      ? parseIndexedCells(indexed.ranges[0], requested)
      : null;
  } else {
    matrix = parseLegacyCells(root, data, requested);
  }
  return matrix && (!required || a1RangeCovers(matrix.bounds, required)) ? matrix : null;
}

export function selectCellValues(matrix: CellMatrix, target: A1Bounds): unknown[][] | null {
  const { firstRow, lastRow, firstColumn, lastColumn } = target;
  const { bounds, values } = matrix;
  if (firstRow === null || lastRow === null || firstColumn === null || lastColumn === null ||
      !a1RangeCovers(bounds, target)) return null;
  return values.slice(firstRow - bounds.firstRow, lastRow - bounds.firstRow + 1)
    .map(row => row.slice(firstColumn - bounds.firstColumn, lastColumn - bounds.firstColumn + 1));
}

export function parseSetCellImageToken(stdout: string): string | null {
  const root = parseJsonObject(stdout);
  if (!root || root.ok === false) return null;
  const receipt = cellRecord(root.data) ?? root;
  const token = readString(receipt.file_token);
  return token?.trim() ? token : null;
}

const CELL_FORMAT_KEYS = ['style', 'format', 'textStyle', 'cellStyle', 'data_validation'] as const;

const CELL_METADATA_KEYS = new Set<string>([...CELL_FORMAT_KEYS, 'comment']);

const CELL_VALUE_WRAPPERS = ['value', 'rich_text'] as const;
const IMAGE_CELL_WRAPPERS = [...CELL_VALUE_WRAPPERS, 'image', 'embedImage', 'data'] as const;
const IMAGE_CELL_TOKEN_KEYS = ['image_token', 'file_token', 'token'] as const;

function isCellWrapper(key: string, child: unknown, wrappers: readonly string[]): boolean {
  return wrappers.includes(key) && (key === 'rich_text' ? Array.isArray(child) : child !== undefined);
}

export function isCellContentEmpty(cell: unknown): boolean {
  const pending = [{ value: cell, cellNode: true }];
  while (pending.length > 0) {
    const { value, cellNode } = pending.pop()!;
    if (value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0)) continue;
    const record = cellRecord(value);
    if (!record) return false;
    for (const [key, child] of Object.entries(record)) {
      if (cellNode && CELL_FORMAT_KEYS.some(format => format === key)) continue;
      pending.push({ value: child, cellNode: cellNode && isCellWrapper(key, child, CELL_VALUE_WRAPPERS) });
    }
  }
  return true;
}

function someCellRecord(
  cell: unknown,
  wrappers: readonly string[],
  matches: (record: Record<string, unknown>) => boolean,
  maxDepth = Infinity,
): boolean {
  const pending = [{ part: cell, depth: 0 }];
  while (pending.length > 0) {
    const { part, depth } = pending.pop()!;
    if (Array.isArray(part)) {
      for (const entry of part) pending.push({ part: entry, depth });
      continue;
    }
    const record = cellRecord(part);
    if (!record) continue;
    if (matches(record)) return true;
    if (depth === maxDepth) continue;
    for (const key of wrappers) {
      const child = record[key];
      if (isCellWrapper(key, child, wrappers)) {
        pending.push({ part: child, depth: depth + 1 });
      }
    }
  }
  return false;
}

export function hasCellFormats(cell: unknown): boolean {
  return someCellRecord(cell, CELL_VALUE_WRAPPERS, record => CELL_FORMAT_KEYS.some(key => {
    const format = record[key];
    return format !== null && format !== undefined &&
      (typeof format !== 'object' || Object.keys(format).length > 0);
  }));
}

function isImageCellType(value: unknown): boolean {
  return typeof value === 'string' && /^(?:embed-)?image$/i.test(value);
}

export function matchesEmbeddedImage(cell: unknown, uploadToken: string): boolean {
  return someCellRecord(cell, IMAGE_CELL_WRAPPERS, record =>
    (isImageCellType(record.type) || isImageCellType(record.kind)) &&
    IMAGE_CELL_TOKEN_KEYS.some(key => record[key] === uploadToken), 3);
}

class CellFingerprintDepthExceeded extends Error {}

function canonicalFingerprintCell(cell: unknown, includeFormulas: boolean, cellNode = true, depth = 0): unknown {
  if (!cell || typeof cell !== 'object') return cell;
  if (depth > 4) throw new CellFingerprintDepthExceeded();
  if (Array.isArray(cell)) return cell.map(entry => canonicalFingerprintCell(entry, includeFormulas, cellNode, depth + 1));
  const record = cell as Record<string, unknown>;
  const contentKeys = Object.keys(record).filter(key => !cellNode || (
    !CELL_METADATA_KEYS.has(key) &&
    (key !== 'formula' || (includeFormulas && record[key] != null && record[key] !== ''))
  )).sort();
  if (cellNode && contentKeys.length === 1 && contentKeys[0] === 'value') {
    return canonicalFingerprintCell(record.value, includeFormulas, true, depth + 1);
  }
  return Object.fromEntries(contentKeys.map(key => {
    const child = record[key];
    const childIsCell = cellNode && isCellWrapper(key, child, CELL_VALUE_WRAPPERS);
    return [key, canonicalFingerprintCell(child, includeFormulas, childIsCell, depth + 1)];
  }));
}

export function canonicalCellProjection(values: unknown[][], includeFormulas = false): unknown[][] | null {
  try {
    return values.map(row => row.map(cell => canonicalFingerprintCell(cell, includeFormulas)));
  } catch (error) {
    if (!(error instanceof CellFingerprintDepthExceeded)) throw error;
    return null;
  }
}

function canonicalCellJson(values: unknown[][], includeFormulas = false): string | null {
  const projection = canonicalCellProjection(values, includeFormulas);
  return projection === null ? null : JSON.stringify(projection);
}

export function sameCanonicalCellValues(
  before: unknown[][],
  after: unknown[][],
  { includeFormulas = false }: { includeFormulas?: boolean } = {},
): boolean {
  const expected = canonicalCellJson(before, includeFormulas);
  return expected !== null && expected === canonicalCellJson(after, includeFormulas);
}

export function rowHash(values: unknown[][]): string | null {
  const text = canonicalCellJson(values);
  if (text === null) return null;
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return `fnv1a-${hash.toString(16).padStart(8, '0')}`;
}

export function parseAuthStatus(stdout: string): {
  available: boolean;
  tokenStatus: string | null;
  scope: string | null;
  userName: string | null;
} {
  const root = parseJsonObject(stdout);
  const identities = (root?.identities as Record<string, unknown> | undefined) ?? {};
  const user = (identities.user as Record<string, unknown> | undefined) ?? {};
  return {
    available: user.available === true,
    tokenStatus: readString(user.tokenStatus),
    scope: readString(user.scope),
    userName: readString(user.userName),
  };
}

export function parseUpdateCheck(stdout: string): { current_version: string | null; latest_version: string | null } {
  const root = parseJsonObject(stdout);
  return {
    current_version: readString(root?.current_version) ?? readString(root?.previous_version),
    latest_version: readString(root?.latest_version),
  };
}

export function mapCliFailure(stdout: string, stderr: string, exitCode: number): {
  reasonCode: FeishuLocalReasonCode;
  message: string;
} {
  const payload = parseJsonObject(stdout) ?? parseJsonObject(stderr) ?? {};
  const error = readString(payload.error)?.toLowerCase() ?? '';
  const subtype = readString(payload.subtype)?.toLowerCase() ?? '';
  const message = readString(payload.message)?.toLowerCase() ?? '';
  const raw = `${error} ${subtype} ${message} ${stderr.toLowerCase()}`;
  if (raw.includes('permission') || raw.includes('scope') || raw.includes('app_scope_not_applied')) {
    return { reasonCode: 'SCOPE_MISSING', message: 'Feishu CLI reported a missing app or user scope.' };
  }
  if (raw.includes('unauthorized') || raw.includes('not authorized') || raw.includes('authentication') || raw.includes('expired')) {
    return { reasonCode: 'NOT_AUTHORIZED', message: 'Feishu CLI user authorization is missing or expired.' };
  }
  if (raw.includes('confirm') || exitCode === 10) {
    return { reasonCode: 'CONFIRMATION_REQUIRED', message: 'Feishu CLI requires an additional confirmation step.' };
  }
  if (raw.includes('path') || raw.includes('file') || raw.includes('image')) {
    return { reasonCode: 'PATH_HANDOFF_REJECTED', message: 'Feishu CLI rejected the handed-off image path.' };
  }
  return { reasonCode: 'CLI_FAILED', message: 'Feishu CLI command failed; raw output was withheld.' };
}

export function verifyBuiltInDescriptor(): boolean {
  const commands = FEISHU_LOCAL_CLI_MANIFEST.commands;
  return FEISHU_LOCAL_CLI_MANIFEST.id === 'lark-cli'
    && FEISHU_LOCAL_CLI_MANIFEST.signature.trust === 'builtin-pinned'
    && Object.keys(commands).length === FEISHU_LOCAL_CAPABILITIES.length - 1
    && commands.setCellImage.risk === 'write'
    && commands.clearCells.risk === 'high-risk-write';
}
