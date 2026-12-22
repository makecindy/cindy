export const SHARE_FILE_EXT = '.cshare';
export const LEGACY_SHARE_FILE_EXT = '.xdtshare';
export const SHARE_FILE_EXTENSIONS = [SHARE_FILE_EXT, LEGACY_SHARE_FILE_EXT] as const;

export const XDTSHARE_MAGIC = 'XDTSHARE';
export const XDTSHARE_HEADER_VERSION = 1;
export const XDTSHARE_FORMAT_VERSION = 3;
export const XDTSHARE_MIN_READER_VERSION = 1;
export const XDTSHARE_ORCA_MIN_READER_VERSION = 2;
export const XDTSHARE_ACP_MIN_READER_VERSION = 3;
export const XDTSHARE_READER_VERSION = 3;

export const XDTSHARE_PLAIN_HEADER_LENGTH = 12;
export const XDTSHARE_ENCRYPTED_HEADER_LENGTH = 60;
export const XDTSHARE_AAD_LENGTH = 44;

export const XDTSHARE_SALT_LENGTH = 16;
export const XDTSHARE_IV_LENGTH = 12;
export const XDTSHARE_AUTH_TAG_LENGTH = 16;

export const XDTSHARE_SCRYPT_LOG_N = 15;
export const XDTSHARE_SCRYPT_R = 8;
export const XDTSHARE_SCRYPT_P = 1;

const ZIP_MAGIC = Buffer.from([0x50, 0x4b, 0x03, 0x04]);

export type XdtshareErrorCode =
  | 'SHARE_FILE_INVALID'
  | 'SHARE_PASSWORD_REQUIRED'
  | 'SHARE_PASSWORD_WRONG'
  | 'SHARE_VERSION_UNSUPPORTED';

export class XdtshareError extends Error {
  readonly code: XdtshareErrorCode;

  constructor(code: XdtshareErrorCode, message: string) {
    super(message);
    this.name = 'XdtshareError';
    this.code = code;
  }
}

export interface XdtsharePlainHeader {
  cipher: 0;
  payloadOffset: number;
}

export interface XdtshareEncryptedHeader {
  cipher: 1;
  logN: number;
  r: number;
  p: number;
  salt: Buffer;
  iv: Buffer;
  authTag: Buffer;
  aad: Buffer;
  payloadOffset: number;
}

export type XdtshareHeader = XdtsharePlainHeader | XdtshareEncryptedHeader;

export function encodePlainHeader(): Buffer {
  const header = Buffer.alloc(XDTSHARE_PLAIN_HEADER_LENGTH);
  header.write(XDTSHARE_MAGIC, 0, 'ascii');
  header.writeUInt8(XDTSHARE_HEADER_VERSION, 8);
  header.writeUInt8(0, 9);
  return header;
}

export function encodeEncryptedHeader(params: {
  logN: number;
  r: number;
  p: number;
  salt: Buffer;
  iv: Buffer;
}): Buffer {
  if (params.salt.length !== XDTSHARE_SALT_LENGTH) {
    throw new XdtshareError('SHARE_FILE_INVALID', `salt must be ${XDTSHARE_SALT_LENGTH} bytes`);
  }
  if (params.iv.length !== XDTSHARE_IV_LENGTH) {
    throw new XdtshareError('SHARE_FILE_INVALID', `iv must be ${XDTSHARE_IV_LENGTH} bytes`);
  }
  const header = Buffer.alloc(XDTSHARE_ENCRYPTED_HEADER_LENGTH);
  header.write(XDTSHARE_MAGIC, 0, 'ascii');
  header.writeUInt8(XDTSHARE_HEADER_VERSION, 8);
  header.writeUInt8(1, 9);
  header.writeUInt8(params.logN, 12);
  header.writeUInt8(params.r, 13);
  header.writeUInt8(params.p, 14);
  params.salt.copy(header, 16);
  params.iv.copy(header, 32);
  return header;
}

export function decodeXdtshareHeader(file: Buffer): XdtshareHeader {
  if (file.length < XDTSHARE_PLAIN_HEADER_LENGTH) {
    throw new XdtshareError('SHARE_FILE_INVALID', 'file too short for xdtshare header');
  }
  if (file.toString('ascii', 0, 8) !== XDTSHARE_MAGIC) {
    throw new XdtshareError('SHARE_FILE_INVALID', 'bad magic: not a .cshare/.xdtshare share file');
  }
  const headerVersion = file.readUInt8(8);
  if (headerVersion > XDTSHARE_HEADER_VERSION) {
    throw new XdtshareError(
      'SHARE_VERSION_UNSUPPORTED',
      `header version ${headerVersion} is newer than supported ${XDTSHARE_HEADER_VERSION}`,
    );
  }
  const cipher = file.readUInt8(9);
  if (cipher === 0) {
    return { cipher: 0, payloadOffset: XDTSHARE_PLAIN_HEADER_LENGTH };
  }
  if (cipher !== 1) {
    throw new XdtshareError('SHARE_FILE_INVALID', `unknown cipher byte: ${cipher}`);
  }
  if (file.length < XDTSHARE_ENCRYPTED_HEADER_LENGTH) {
    throw new XdtshareError('SHARE_FILE_INVALID', 'file too short for encrypted header');
  }
  const logN = file.readUInt8(12);
  const r = file.readUInt8(13);
  const p = file.readUInt8(14);
  if (logN < 10 || logN > 20 || r < 1 || r > 32 || p < 1 || p > 4) {
    throw new XdtshareError('SHARE_FILE_INVALID', `scrypt params out of range: N=2^${logN} r=${r} p=${p}`);
  }
  return {
    cipher: 1,
    logN,
    r,
    p,
    salt: Buffer.from(file.subarray(16, 32)),
    iv: Buffer.from(file.subarray(32, 44)),
    authTag: Buffer.from(file.subarray(44, 60)),
    aad: Buffer.from(file.subarray(0, XDTSHARE_AAD_LENGTH)),
    payloadOffset: XDTSHARE_ENCRYPTED_HEADER_LENGTH,
  };
}

export function looksLikeZip(payload: Buffer): boolean {
  return payload.length >= 4 && payload.subarray(0, 4).equals(ZIP_MAGIC);
}

export type XdtshareFidelity = 'full' | 'partial' | 'db-only';
export type XdtshareAgentKind = 'cc' | 'codex' | 'pi' | 'acp';

export interface XdtshareManifestEntry {
  path: string;
  bytes: number;
  sha256: string;
}

export interface XdtshareTranscriptRef {
  sdkSessionId: string;
  path: string | null;
}

export interface XdtshareOrcaWorkerManifest {
  index: number;
  agentKind: XdtshareAgentKind;
  providerId?: string | null;
  title: string;
  role: string;
  label: string | null;
  status: 'idle' | 'running' | 'done' | 'error';
  focused: boolean;
  sdkSessionIds: string[];
  activeSdkSessionId: string | null;
  counts: { messages: number };
  transcripts: XdtshareTranscriptRef[];
}

export interface XdtshareOrcaManifest {
  teamStatus: 'active' | 'completed' | 'cancelled' | 'failed';
  workers: XdtshareOrcaWorkerManifest[];
}

export interface XdtshareManifest {
  formatVersion: number;
  minReaderVersion: number;
  appVersion: string;
  platform: string;
  exportedAt: string;
  agentKind: XdtshareAgentKind;
  providerId?: string | null;
  title: string;
  workspaceKind: 'project' | 'dialogue';
  originalWorkingDir: string | null;
  sdkSessionIds: string[];
  activeSdkSessionId: string | null;
  exportFidelity: XdtshareFidelity;
  counts: { messages: number; media: number };
  entries: XdtshareManifestEntry[];
  transcripts: XdtshareTranscriptRef[];
  orca?: XdtshareOrcaManifest;
}

const FIDELITIES: ReadonlySet<string> = new Set(['full', 'partial', 'db-only']);
const AGENT_KINDS: ReadonlySet<string> = new Set(['cc', 'codex', 'pi', 'acp']);
const WORKSPACE_KINDS: ReadonlySet<string> = new Set(['project', 'dialogue']);
const ORCA_TEAM_STATUSES: ReadonlySet<string> = new Set([
  'active',
  'completed',
  'cancelled',
  'failed',
]);
const ORCA_WORKER_STATUSES: ReadonlySet<string> = new Set(['idle', 'running', 'done', 'error']);

export function validateManifest(value: unknown): XdtshareManifest {
  if (!isRecord(value)) throw invalid('manifest must be an object');
  const formatVersion = expectPositiveInt(value.formatVersion, 'formatVersion');
  const minReaderVersion = expectPositiveInt(value.minReaderVersion, 'minReaderVersion');
  if (minReaderVersion > XDTSHARE_READER_VERSION) {
    throw new XdtshareError(
      'SHARE_VERSION_UNSUPPORTED',
      `bundle requires reader version ${minReaderVersion}, this app supports ${XDTSHARE_READER_VERSION}`,
    );
  }
  const agentKind = expectString(value.agentKind, 'agentKind');
  if (!AGENT_KINDS.has(agentKind)) throw invalid(`unknown agentKind: ${agentKind}`);
  const workspaceKind = expectString(value.workspaceKind, 'workspaceKind');
  if (!WORKSPACE_KINDS.has(workspaceKind)) throw invalid(`unknown workspaceKind: ${workspaceKind}`);
  const exportFidelity = expectString(value.exportFidelity, 'exportFidelity');
  if (!FIDELITIES.has(exportFidelity)) throw invalid(`unknown exportFidelity: ${exportFidelity}`);

  const counts = isRecord(value.counts) ? value.counts : {};
  const entries = expectArray(value.entries, 'entries').map((raw, i) => {
    if (!isRecord(raw)) throw invalid(`entries[${i}] must be an object`);
    return {
      path: expectString(raw.path, `entries[${i}].path`),
      bytes: expectNonNegativeInt(raw.bytes, `entries[${i}].bytes`),
      sha256: expectString(raw.sha256, `entries[${i}].sha256`),
    };
  });
  const transcripts = validateTranscriptRefs(value.transcripts, 'transcripts');
  const orca = value.orca == null ? undefined : validateOrcaSection(value.orca);
  const providerId =
    value.providerId === undefined
      ? undefined
      : value.providerId === null
        ? null
        : expectString(value.providerId, 'providerId');

  return {
    formatVersion,
    minReaderVersion,
    appVersion: expectString(value.appVersion, 'appVersion'),
    platform: expectString(value.platform, 'platform'),
    exportedAt: expectString(value.exportedAt, 'exportedAt'),
    agentKind: agentKind as XdtshareAgentKind,
    ...(providerId !== undefined ? { providerId } : {}),
    title: expectString(value.title, 'title'),
    workspaceKind: workspaceKind as 'project' | 'dialogue',
    originalWorkingDir:
      value.originalWorkingDir == null
        ? null
        : expectString(value.originalWorkingDir, 'originalWorkingDir'),
    sdkSessionIds: expectArray(value.sdkSessionIds, 'sdkSessionIds').map((id, i) =>
      expectString(id, `sdkSessionIds[${i}]`),
    ),
    activeSdkSessionId:
      value.activeSdkSessionId == null
        ? null
        : expectString(value.activeSdkSessionId, 'activeSdkSessionId'),
    exportFidelity: exportFidelity as XdtshareFidelity,
    counts: {
      messages: expectNonNegativeInt(counts.messages ?? 0, 'counts.messages'),
      media: expectNonNegativeInt(counts.media ?? 0, 'counts.media'),
    },
    entries,
    transcripts,
    ...(orca ? { orca } : {}),
  };
}

function validateTranscriptRefs(value: unknown, label: string): XdtshareTranscriptRef[] {
  return expectArray(value, label).map((raw, i) => {
    if (!isRecord(raw)) throw invalid(`${label}[${i}] must be an object`);
    return {
      sdkSessionId: expectString(raw.sdkSessionId, `${label}[${i}].sdkSessionId`),
      path: raw.path == null ? null : expectString(raw.path, `${label}[${i}].path`),
    };
  });
}

function validateOrcaSection(value: unknown): XdtshareOrcaManifest {
  if (!isRecord(value)) throw invalid('orca must be an object');
  const teamStatus = expectString(value.teamStatus, 'orca.teamStatus');
  if (!ORCA_TEAM_STATUSES.has(teamStatus)) throw invalid(`unknown orca.teamStatus: ${teamStatus}`);
  const workers = expectArray(value.workers, 'orca.workers').map((raw, i) => {
    if (!isRecord(raw)) throw invalid(`orca.workers[${i}] must be an object`);
    const agentKind = expectString(raw.agentKind, `orca.workers[${i}].agentKind`);
    if (!AGENT_KINDS.has(agentKind)) {
      throw invalid(`unknown orca.workers[${i}].agentKind: ${agentKind}`);
    }
    const status = expectString(raw.status, `orca.workers[${i}].status`);
    if (!ORCA_WORKER_STATUSES.has(status)) {
      throw invalid(`unknown orca.workers[${i}].status: ${status}`);
    }
    const providerId =
      raw.providerId === undefined
        ? undefined
        : raw.providerId === null
          ? null
          : expectString(raw.providerId, `orca.workers[${i}].providerId`);
    const counts = isRecord(raw.counts) ? raw.counts : {};
    return {
      index: expectNonNegativeInt(raw.index, `orca.workers[${i}].index`),
      agentKind: agentKind as XdtshareAgentKind,
      ...(providerId !== undefined ? { providerId } : {}),
      title: expectString(raw.title, `orca.workers[${i}].title`),
      role: expectString(raw.role, `orca.workers[${i}].role`),
      label: raw.label == null ? null : expectString(raw.label, `orca.workers[${i}].label`),
      status: status as 'idle' | 'running' | 'done' | 'error',
      focused: raw.focused === true,
      sdkSessionIds: expectArray(raw.sdkSessionIds, `orca.workers[${i}].sdkSessionIds`).map(
        (id, j) => expectString(id, `orca.workers[${i}].sdkSessionIds[${j}]`),
      ),
      activeSdkSessionId:
        raw.activeSdkSessionId == null
          ? null
          : expectString(raw.activeSdkSessionId, `orca.workers[${i}].activeSdkSessionId`),
      counts: {
        messages: expectNonNegativeInt(counts.messages ?? 0, `orca.workers[${i}].counts.messages`),
      },
      transcripts: validateTranscriptRefs(raw.transcripts, `orca.workers[${i}].transcripts`),
    };
  });
  return { teamStatus: teamStatus as XdtshareOrcaManifest['teamStatus'], workers };
}

function invalid(message: string): XdtshareError {
  return new XdtshareError('SHARE_FILE_INVALID', `manifest: ${message}`);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

function expectString(value: unknown, label: string): string {
  if (typeof value !== 'string') throw invalid(`${label} must be a string`);
  return value;
}

function expectArray(value: unknown, label: string): unknown[] {
  if (!Array.isArray(value)) throw invalid(`${label} must be an array`);
  return value;
}

function expectPositiveInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw invalid(`${label} must be a positive integer`);
  }
  return value;
}

function expectNonNegativeInt(value: unknown, label: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw invalid(`${label} must be a non-negative integer`);
  }
  return value;
}
