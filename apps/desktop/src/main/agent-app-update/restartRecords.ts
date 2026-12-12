import fs from 'node:fs';
import path from 'node:path';

import { createLogger, maskPath } from '../logger.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import type { AgentAppUpdateMarker } from './agentAppUpdateService.js';

const log = createLogger('agent-app-update');

function parseRecord(value: unknown): AgentAppUpdateMarker | null {
  if (!value || typeof value !== 'object') return null;
  const record = value as Partial<AgentAppUpdateMarker>;
  if (
    typeof record.requestId !== 'string' ||
    typeof record.sessionId !== 'string' ||
    typeof record.fromVersion !== 'string' ||
    typeof record.requestedAt !== 'number' ||
    typeof record.pid !== 'number'
  )
    return null;
  return {
    requestId: record.requestId,
    sessionId: record.sessionId,
    fromVersion: record.fromVersion,
    ...(typeof record.targetVersion === 'string' ? { targetVersion: record.targetVersion } : {}),
    requestedAt: record.requestedAt,
    pid: record.pid,
  };
}

function readRecords(file: string, mode: 'lenient' | 'before-write'): AgentAppUpdateMarker[] {
  let raw: string | null;
  try {
    raw = readAtomicFileSync(file);
  } catch (error) {
    if (mode === 'before-write') throw error;
    log.warn('agent app update marker read failed', { error: String(error) });
    return [];
  }
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw) as { records?: unknown };
    if (!Array.isArray(parsed.records)) throw new Error('records missing');
    const records = parsed.records.map(parseRecord);
    if (mode === 'before-write' && records.some((record) => !record)) {
      throw new Error('invalid record');
    }
    return records.filter((record): record is AgentAppUpdateMarker => !!record);
  } catch {
    if (mode === 'before-write') {
      const aside = `${file}.corrupt-${Date.now()}`;
      if (fs.existsSync(`${file}.bak`)) fs.renameSync(`${file}.bak`, `${aside}.bak`);
      fs.renameSync(file, aside);
      log.warn('agent app update marker was corrupt; moved aside', { path: maskPath(aside) });
    } else {
      log.warn('agent app update marker is corrupt; ignoring it');
    }
    return [];
  }
}

function writeRecords(file: string, records: readonly unknown[]): void {
  if (records.length === 0) {
    for (const target of [file, `${file}.bak`]) fs.rmSync(target, { force: true });
    return;
  }
  fs.mkdirSync(path.dirname(file), { recursive: true });
  atomicWriteFileSync(file, JSON.stringify({ records }));
}

export function listRestartRecords(file: string): AgentAppUpdateMarker[] {
  return readRecords(file, 'lenient');
}

export function addRestartRecord(file: string, record: AgentAppUpdateMarker): void {
  const records = readRecords(file, 'before-write');
  writeRecords(file, [...records, record]);
}

export function removeRestartRecord(file: string, requestId: string): void {
  let entries: unknown[];
  try {
    const raw = readAtomicFileSync(file);
    if (!raw) return;
    const parsed = JSON.parse(raw) as { records?: unknown };
    if (!Array.isArray(parsed.records)) return;
    entries = parsed.records;
  } catch (error) {
    log.warn('agent app update marker read failed', { error: String(error) });
    return;
  }
  const remaining = entries.filter(
    (entry) =>
      !(
        entry &&
        typeof entry === 'object' &&
        (entry as { requestId?: unknown }).requestId === requestId
      ),
  );
  if (remaining.length === entries.length) return;
  try {
    writeRecords(file, remaining);
  } catch (error) {
    log.warn('agent app update marker update failed', { error: String(error) });
  }
}
