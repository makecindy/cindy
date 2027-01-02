const guidance = {
  WRITER_RESTART_REQUIRED: '检测到未退场的旧版后台进程，请先完全退出旧版或重启电脑后重试。',
  WRITER_UPGRADE_REQUIRED: '请升级 Cindy 后重新启动。',
  HOST_PROFILE_ADOPTED: '此资料已切换到本机 Host，请关闭旧版桌面并使用客户端模式。',
  WRITER_STILL_RUNNING: '请关闭仍在使用此资料的 Cindy 进程，再重新启动。',
  HANDOVER_UNVERIFIED: '无法确认写者已退出或交接记录完整，请关闭旧版本并核对资料目录。',
};

export type AdmissionRestartReason =
  | 'recheck-shm'
  | 'recheck-fingerprint'
  | 'inventory-incomplete'
  | 'fingerprint-changed'
  | 'witness-missing-or-same-boot'
  | 'await-quiet-timeout'
  | 'registration-changed'
  | 'quiet-since-boot'
  | 'windows-modified-since-boot'
  | 'windows-reboot-window'
  | 'linux-same-boot'
  | 'linux-registry-modified';

const ADMISSION_ERROR_TAG = Symbol.for('cindy.AdmissionError');

export class AdmissionError extends Error {
  readonly code: keyof typeof guidance;
  readonly reason?: AdmissionRestartReason;
  readonly [ADMISSION_ERROR_TAG] = true;

  static [Symbol.hasInstance](value: unknown): boolean {
    return value instanceof Error && (value as { [ADMISSION_ERROR_TAG]?: boolean })[ADMISSION_ERROR_TAG] === true;
  }

  constructor(code: keyof typeof guidance, reason?: AdmissionRestartReason) {
    super(`${code}: ${guidance[code]}`);
    this.name = 'AdmissionError';
    this.code = code;
    if (reason !== undefined) this.reason = reason;
  }
}

const systemCodes = [
  'EACCES', 'EPERM', 'ENOENT', 'ENOTDIR', 'EISDIR', 'ELOOP', 'EIO', 'EMFILE', 'ENFILE', 'ENOSPC', 'EROFS',
] as const;
const sqliteResults = [
  [1, 'SQLITE_ERROR'], [3, 'SQLITE_PERM'], [5, 'SQLITE_BUSY'], [6, 'SQLITE_LOCKED'],
  [8, 'SQLITE_READONLY'], [10, 'SQLITE_IOERR'], [11, 'SQLITE_CORRUPT'],
  [13, 'SQLITE_FULL'], [14, 'SQLITE_CANTOPEN'], [26, 'SQLITE_NOTADB'],
] as const;
const sqliteCodes = new Map<number, typeof sqliteResults[number][1]>(sqliteResults);

export type AdmissionDiagnosticCode = typeof systemCodes[number] | typeof sqliteResults[number][1];

export function admissionDiagnosticCode(error: unknown): AdmissionDiagnosticCode | undefined {
  if (!(error instanceof Error)) return;
  const { code, errcode } = error as NodeJS.ErrnoException & { errcode?: number };
  if (code === 'ERR_SQLITE_ERROR' && typeof errcode === 'number' && Number.isInteger(errcode)) return sqliteCodes.get(errcode & 255);
  return systemCodes.find(allowed => allowed === code);
}
