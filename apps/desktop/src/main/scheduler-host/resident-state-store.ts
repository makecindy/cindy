import * as path from 'node:path';

import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';

export const RESIDENT_STATE_MAX_BYTES = 256 * 1024;

export const STATE_CODE_TOO_LARGE = 'STATE_TOO_LARGE';

export type ResidentStateStoreShape = Pick<ResidentStateStore, 'read' | 'set'>;

const SCHEDULE_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

function storeFail(code: string, message: string): never {
  const error = new Error(message) as Error & { code: string };
  error.code = code;
  throw error;
}

function hasProtoKey(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  if (Array.isArray(value)) return value.some(hasProtoKey);
  for (const [k, v] of Object.entries(value)) {
    if (k === '__proto__' || hasProtoKey(v)) return true;
  }
  return false;
}

export class ResidentStateStore {
  constructor(private readonly dir: string) {}

  read(scheduleId: string): Record<string, unknown> {
    const file = this.fileFor(scheduleId);
    try {
      const raw = readAtomicFileSync(file);
      if (raw === null) return {};
      const parsed: unknown = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        storeFail('STATE_CORRUPT', `state file is not a JSON object: ${file}; delete the file to reset state`);
      }
      return parsed as Record<string, unknown>;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {};
      if (error && typeof error === 'object' && 'code' in error) throw error;
      if (error instanceof SyntaxError) {
        storeFail('STATE_CORRUPT', `state file is not valid JSON: ${file}; delete the file to reset state`);
      }
      throw error;
    }
  }

  set(scheduleId: string, key: string, value: unknown): void {
    if (typeof key !== 'string' || !key) storeFail('INVALID_ARGS', 'key is required');
    if (value === undefined) storeFail('INVALID_ARGS', 'value is required');
    if (key === '__proto__' || key === 'constructor' || key === 'prototype') {
      storeFail('INVALID_ARGS', `key is not allowed: ${key}`);
    }
    let serializedValue: string;
    try {
      serializedValue = JSON.stringify(value) ?? 'null';
    } catch {
      storeFail('INVALID_ARGS', 'value must be JSON-serializable');
    }
    if (hasProtoKey(JSON.parse(serializedValue))) {
      storeFail('INVALID_ARGS', `key is not allowed: __proto__`);
    }
    const state = this.read(scheduleId);
    state[key] = JSON.parse(serializedValue) as unknown;
    const raw = JSON.stringify(state) ?? '{}';
    const bytes = Buffer.byteLength(raw, 'utf8');
    if (bytes > RESIDENT_STATE_MAX_BYTES) {
      storeFail(
        'STATE_TOO_LARGE',
        `state write rejected: ${bytes} bytes would exceed the ${RESIDENT_STATE_MAX_BYTES} byte limit; state unchanged`,
      );
    }
    atomicWriteFileSync(this.fileFor(scheduleId), raw);
  }

  private fileFor(scheduleId: string): string {
    if (!SCHEDULE_ID_PATTERN.test(scheduleId)) {
      storeFail('INVALID_SCHEDULE_ID', `schedule id is not a safe file name: ${JSON.stringify(scheduleId.slice(0, 32))}`);
    }
    return path.join(this.dir, `${scheduleId}.json`);
  }
}
