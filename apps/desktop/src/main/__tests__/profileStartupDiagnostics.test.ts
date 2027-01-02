import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { enterLegacyWriter, isHostProfileAdopted, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { createProfileStartupDiagnostics, keepStartupRecord, startupRecordFile } from '../profileStartupDiagnostics.js';
import { installedService } from '../unattendedDesktop.js';

let profile: string;
const report = vi.fn();
beforeEach(() => {
  profile = mkdtempSync(join(tmpdir(), 'private-profile-sentinel-'));
  report.mockClear();
});
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(profile, { recursive: true, force: true });
});

it('identifies a service registration verification failure', () => {
  const files = {
    account: () => ({ uid: 501, gid: 501, username: 'private-account', homedir: profile, shell: '/bin/sh' }),
    stat: () => Object.assign(lstatSync(profile), { uid: 0 }),
    canonical: () => profile,
    read: () => 'private-registration',
  };
  expect(() => installedService('darwin', 'global', files, report)).toThrow();
  expect(report).toHaveBeenCalledWith('service-registration-identity', undefined);
});

it('preserves the check when adoption treats an invalid ledger identity as occupied', () => {
  const file = join(profile, WRITER_ADMISSION_LEDGER_FILE);
  mkdirSync(file);
  expect(isHostProfileAdopted(profile, report)).toBe(true);
  expect(report).toHaveBeenCalledWith('ledger-identity', undefined);
});

it('identifies an invalid migration manifest without exposing its contents', () => {
  writeFileSync(join(profile, 'cindy-test.db.migration-runtime.json'), 'private-manifest-sentinel');
  expect(isHostProfileAdopted(profile, report)).toBe(true);
  expect(report).toHaveBeenCalledWith('migration-manifest', undefined);
});

it('identifies SQLite reads and preserves an eligible zero-byte ledger', () => {
  const file = join(profile, WRITER_ADMISSION_LEDGER_FILE);
  writeFileSync(file, '');
  const read = vi.spyOn(DatabaseSync.prototype, 'prepare').mockImplementation(() => {
    throw Object.assign(new Error('private-sqlite-sentinel'), { code: 'ERR_SQLITE_ERROR', errcode: 10 });
  });
  expect(() => enterLegacyWriter(profile, report)).toThrow();
  expect(report).toHaveBeenCalledWith('ledger-sqlite-read', 'SQLITE_IOERR');
  read.mockRestore();
  report.mockClear();
  expect(isHostProfileAdopted(profile, report)).toBe(false);
  enterLegacyWriter(profile, report).release();
  expect(lstatSync(file).size).toBe(0);
  expect(report).not.toHaveBeenCalled();
});

it('correlates both startup phases and retains only the first failing check', () => {
  const lines: string[] = [];
  const startup = createProfileStartupDiagnostics(line => lines.push(line));
  const handover = startup('handover', 'discovery', 'service-registration-stat');
  handover.record('service-registration-content', 'EIO');
  handover.record('service-registration-stat', 'EACCES');
  const error = Object.assign(new Error('private-error-sentinel'), { code: 'private-code-sentinel' });
  handover.reject(error);
  const admission = startup('profile-admission', 'embedded', 'legacy-admission');
  admission.reject(error);
  const [first, second] = lines;
  const id = first.match(/id=([0-9a-f-]{36})/)?.[1];
  expect(id).toBeTruthy();
  expect(first).toBe(`[cindy] profile-startup id=${id} phase=handover branch=discovery check=service-registration-content code=EIO\n`);
  expect(second).toBe(`[cindy] profile-startup id=${id} phase=profile-admission branch=embedded check=legacy-admission\n`);
});

it('keeps only the latest startup rejections and never blocks startup when they cannot be saved', () => {
  const file = startupRecordFile(profile, 'global');
  for (let index = 1; index <= 45; index += 1) keepStartupRecord(file, `line-${index}\n`, new Date(0));
  const kept = readFileSync(file, 'utf8').split('\n');
  expect(kept).toHaveLength(41);
  expect(kept[0]).toBe('1970-01-01T00:00:00.000Z line-6');
  expect(kept.slice(-2)).toEqual(['1970-01-01T00:00:00.000Z line-45', '']);
  const blocked = startupRecordFile(profile, 'cn');
  mkdirSync(join(blocked, 'occupied'), { recursive: true });
  expect(() => keepStartupRecord(blocked, 'line\n')).not.toThrow();
});
