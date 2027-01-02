import { randomUUID } from 'node:crypto';
import { open, unlink } from 'node:fs/promises';
import path from 'node:path';
import { isIpcError } from '../../shared/ipc-errors.js';
export { providerShareRosterMemberStatus } from '../../shared/providerShare.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { replaceFile } from '../utils/replaceFile.js';

export const PROVIDER_SHARE_ROSTER_SAVE_NOTES = {
  wiring: '客户端模式的名单导出壳，不注册 EXPORT_ROSTER；Host 合同声明 export-roster 后，由 Host 代理注入可信窗口校验、Host 名单读口和保存框后调用。',
  split: 'Host 只给同属主代次、已结清的本机名单与成员备注（行和成员指纹），桌面只做可信窗口、保存框和安全 CSV 写出，CSV 与独立桌面 providerShareRosterExport 逐字一致。',
  recheck: '每次 await 之后都重核调用方；写临时文件后重读 Host 名单，代次、成员指纹或 CSV 任一变化就拒绝并删临时文件，原目标文件不被替换。',
} as const;

export interface ProviderShareRosterRow {
  shareId: string;
  memberId: string;
  displayName: string;
  note: string;
  status: string;
}

export interface ProviderShareRosterSnapshot {
  providerId: string;
  generation: string;
  rows: readonly ProviderShareRosterRow[];
  membership: string;
}

export interface ProviderShareRosterFile {
  write(text: string): Promise<void>;
  close(): Promise<void>;
}

export interface ProviderShareRosterFiles {
  create(file: string): Promise<ProviderShareRosterFile>;
  replace(from: string, to: string): Promise<void>;
  remove(file: string): Promise<void>;
}

export const providerShareRosterFiles: ProviderShareRosterFiles = {
  async create(file) {
    const handle = await open(file, 'wx', 0o600);
    return { write: text => handle.writeFile(text, 'utf8'), close: () => handle.close() };
  },
  replace: replaceFile,
  remove: file => unlink(file),
};

export interface ProviderShareRosterSavePorts {
  assertCaller(): void;
  read(providerId: string): Promise<unknown>;
  pickFile(defaultName: string): Promise<string | null>;
  now(): number;
  files?: ProviderShareRosterFiles;
  tempName?(): string;
}

function cell(value: string): string {
  const safe = /^(?:'|[\t\r\n]|\s*[=+\-@＝＋－＠])/.test(value) ? "'" + value : value;
  return '"' + safe.replace(/"/g, '""') + '"';
}

export function providerShareRosterCsv(rows: readonly ProviderShareRosterRow[], capturedAt: string): string {
  const lines = ['share_id,member_id,display_name,note,status,captured_at'];
  for (const row of rows) {
    lines.push([row.shareId, row.memberId, row.displayName, row.note, row.status, capturedAt].map(cell).join(','));
  }
  return '\uFEFF' + lines.join('\r\n') + '\r\n';
}

function unavailable(): never {
  throwIpcError('PRECONDITION_FAILED', 'The current member roster is unavailable');
}

function snapshot(raw: unknown, providerId: string): ProviderShareRosterSnapshot {
  const value = raw as Partial<ProviderShareRosterSnapshot> | null;
  if (!value || typeof value !== 'object' || value.providerId !== providerId || typeof value.generation !== 'string' ||
      !value.generation || typeof value.membership !== 'string' || !Array.isArray(value.rows) || !value.rows.length) unavailable();
  for (const row of value.rows as unknown[]) {
    const item = row as Record<string, unknown> | null;
    if (!item || typeof item !== 'object' || ['shareId', 'memberId', 'displayName', 'note', 'status']
      .some(key => typeof item[key] !== 'string')) unavailable();
  }
  return value as ProviderShareRosterSnapshot;
}

export async function saveProviderShareRoster(rawProviderId: unknown, ports: ProviderShareRosterSavePorts): Promise<{ saved: boolean }> {
  if (typeof rawProviderId !== 'string' || !rawProviderId.trim() || rawProviderId.length > 256) {
    throwIpcError('INVALID_PARAMS', 'Invalid roster export request');
  }
  const providerId = rawProviderId.trim();
  const files = ports.files ?? providerShareRosterFiles;
  const read = async () => snapshot(await ports.read(providerId).catch(error => {
    if (isIpcError(error)) throw error;
    unavailable();
  }), providerId);
  ports.assertCaller();
  const capturedAt = new Date(ports.now()).toISOString();
  const prepared = await read();
  ports.assertCaller();
  const csv = providerShareRosterCsv(prepared.rows, capturedAt);
  const picked = await ports.pickFile('cindy-member-roster-' + capturedAt.replace(/[:.]/g, '-') + '.csv')
    .catch(() => throwIpcError('INTERNAL', 'Could not open the save dialog'));
  if (!picked) return { saved: false };
  ports.assertCaller();
  const temp = path.join(path.dirname(picked), '.cindy-roster-' + (ports.tempName?.() ?? randomUUID()) + '.tmp');
  const file = await files.create(temp).catch(() => throwIpcError('INTERNAL', 'Could not create the roster file'));
  try {
    try {
      ports.assertCaller();
      await file.write(csv);
    } finally {
      await file.close();
    }
    const latest = await read();
    if (latest.generation !== prepared.generation || latest.membership !== prepared.membership ||
        providerShareRosterCsv(latest.rows, capturedAt) !== csv) {
      throwIpcError('PRECONDITION_FAILED', 'The member roster changed');
    }
    ports.assertCaller();
    await files.replace(temp, picked);
  } catch (error) {
    await files.remove(temp).catch(() => {});
    if (isIpcError(error)) throw error;
    throwIpcError('INTERNAL', 'Could not save the member roster');
  }
  return { saved: true };
}
