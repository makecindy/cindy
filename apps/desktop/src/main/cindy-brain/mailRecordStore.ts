import fs from 'node:fs';
import path from 'node:path';

import { isValidPluginStoragePart } from '../../shared/pluginIdentity.js';
import { atomicWriteFileSync, readAtomicFileSync } from '../utils/atomicWriteFile.js';
import { pendingAttachmentPaths, removeStagedAttachment, stagedAttachmentIdentity } from './mailStagedAttachments.js';

export const MAIL_RECORDS_SOFT_MAX_ENTRIES = 500;
export const MAIL_RECORDS_SOFT_MAX_BYTES = 512 * 1024;
export const MAIL_RECORDS_HARD_MAX_BYTES = 4 * 1024 * 1024;

const MAX_KEY_LENGTH = 64;
const MAX_ID_LENGTH = 2048;
const MAX_CALL_ID_LENGTH = 128;
const MAX_FINGERPRINT_BYTES = 4096;
const MAX_LOCATOR_BYTES = 16 * 1024;
const MAX_RECEIPT_BYTES = 32 * 1024;
const MAX_PENDING_ATTACHMENTS_BYTES = 64 * 1024;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const VALID_STATES = new Set(['draft', 'pending', 'sent', 'deleted']);

export type MailDraftRecordState = 'draft' | 'pending' | 'sent' | 'deleted';

export interface MailDraftRecord {
  account: string;
  draftId: string;
  fingerprint?: unknown;
  locator?: unknown;
  callId: string;
  state: MailDraftRecordState;
  receipt?: Record<string, unknown>;
  pendingAttachments?: unknown[];
  continuePending?: boolean;
  updatedAt?: number;
}

export interface MailDraftRecordDocument {
  version: 1;
  migratedFromKv: boolean;
  legacyKvCleaned: boolean;
  records: Record<string, MailDraftRecord>;
}

export interface MailRecordPruneLimits {
  softMaxEntries: number;
  softMaxBytes: number;
  hardMaxBytes: number;
}

export interface MailDraftRecordStore {
  readStrict(instanceKey: string): MailDraftRecordDocument | null;
  write(instanceKey: string, doc: MailDraftRecordDocument): void;
  remove(instanceKey: string): void;
  listPendingAttachmentPaths?(): Set<string>;
}

interface MailDraftRecordLogger {
  warn(message: string, meta?: Record<string, unknown>): void;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function sanitizeJsonValue(value: unknown, depth = 0): { ok: true; value: unknown } | { ok: false } {
  if (depth > 16) return { ok: false };
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return { ok: true, value };
  }
  if (typeof value === 'number') {
    return Number.isFinite(value) ? { ok: true, value } : { ok: false };
  }
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      if (item === undefined) {
        out.push(null);
        continue;
      }
      const next = sanitizeJsonValue(item, depth + 1);
      if (!next.ok) return { ok: false };
      out.push(next.value);
    }
    return { ok: true, value: out };
  }
  if (!isPlainObject(value)) return { ok: false };
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(value)) {
    if (FORBIDDEN_KEYS.has(k)) return { ok: false };
    if (v === undefined) continue;
    const next = sanitizeJsonValue(v, depth + 1);
    if (!next.ok) return { ok: false };
    out[k] = next.value;
  }
  return { ok: true, value: out };
}

function parseBoundedJson(value: unknown, maxBytes: number): { ok: true; value: unknown } | { ok: false } {
  const sanitized = sanitizeJsonValue(value);
  if (!sanitized.ok) return { ok: false };
  let text: string;
  try {
    text = JSON.stringify(sanitized.value);
  } catch {
    return { ok: false };
  }
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false };
  }
  return { ok: true, value: sanitized.value };
}

export function isValidMailDraftRecordKey(key: unknown): key is string {
  return typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH && !FORBIDDEN_KEYS.has(key);
}

export function parseMailDraftRecord(value: unknown): MailDraftRecord | null {
  if (!isPlainObject(value)) return null;
  const account = value.account;
  const draftId = value.draftId;
  const callId = value.callId;
  const state = value.state;
  if (typeof account !== 'string' || !account || account.length > MAX_ID_LENGTH) return null;
  if (typeof draftId !== 'string' || !draftId || draftId.length > MAX_ID_LENGTH) return null;
  if (typeof callId !== 'string' || !callId || callId.length > MAX_CALL_ID_LENGTH) return null;
  if (typeof state !== 'string' || !VALID_STATES.has(state)) return null;

  const record: MailDraftRecord = {
    account,
    draftId,
    callId,
    state: state as MailDraftRecordState,
  };

  if (value.fingerprint !== undefined) {
    const parsed = parseBoundedJson(value.fingerprint, MAX_FINGERPRINT_BYTES);
    if (!parsed.ok) return null;
    record.fingerprint = parsed.value;
  }
  if (value.locator !== undefined) {
    const parsed = parseBoundedJson(value.locator, MAX_LOCATOR_BYTES);
    if (!parsed.ok) return null;
    record.locator = parsed.value;
  }
  if (value.receipt !== undefined) {
    if (!isPlainObject(value.receipt)) return null;
    const parsed = parseBoundedJson(value.receipt, MAX_RECEIPT_BYTES);
    if (!parsed.ok || !isPlainObject(parsed.value)) return null;
    record.receipt = parsed.value;
  }
  if (value.pendingAttachments !== undefined) {
    if (!Array.isArray(value.pendingAttachments)) return null;
    const parsed = parseBoundedJson(value.pendingAttachments, MAX_PENDING_ATTACHMENTS_BYTES);
    if (!parsed.ok || !Array.isArray(parsed.value)) return null;
    record.pendingAttachments = parsed.value;
  }
  if (value.continuePending !== undefined) {
    if (typeof value.continuePending !== 'boolean') return null;
    record.continuePending = value.continuePending;
  }
  if (value.updatedAt !== undefined) {
    if (typeof value.updatedAt !== 'number' || !Number.isFinite(value.updatedAt) || value.updatedAt < 0) return null;
    record.updatedAt = value.updatedAt;
  }
  return record;
}

export function cloneMailDraftRecords(records: Record<string, MailDraftRecord>): Record<string, MailDraftRecord> {
  const out: Record<string, MailDraftRecord> = {};
  for (const [key, value] of Object.entries(records)) {
    if (!isValidMailDraftRecordKey(key)) continue;
    const parsed = parseMailDraftRecord(value);
    if (parsed) out[key] = parsed;
  }
  return out;
}

export function serializeMailDraftRecordDocument(doc: MailDraftRecordDocument, hardMaxBytes: number): string {
  const text = JSON.stringify(doc);
  if (typeof text !== 'string' || Buffer.byteLength(text, 'utf8') > hardMaxBytes) {
    throw new Error('MAIL_RECORDS_TOO_LARGE');
  }
  return text;
}

function parseMailDraftRecordDocument(raw: unknown): MailDraftRecordDocument {
  if (!isPlainObject(raw) || raw.version !== 1 || !isPlainObject(raw.records)) {
    throw new Error('INVALID_MAIL_RECORDS_DOCUMENT');
  }
  if (typeof raw.migratedFromKv !== 'boolean' || typeof raw.legacyKvCleaned !== 'boolean') {
    throw new Error('INVALID_MAIL_RECORDS_DOCUMENT');
  }
  const records: Record<string, MailDraftRecord> = {};
  for (const [key, value] of Object.entries(raw.records)) {
    if (!isValidMailDraftRecordKey(key)) {
      throw new Error('INVALID_MAIL_RECORDS_DOCUMENT');
    }
    const parsed = parseMailDraftRecord(value);
    if (!parsed) {
      throw new Error('INVALID_MAIL_RECORDS_DOCUMENT');
    }
    records[key] = parsed;
  }
  return {
    version: 1,
    migratedFromKv: raw.migratedFromKv,
    legacyKvCleaned: raw.legacyKvCleaned,
    records,
  };
}

export function createMailDraftRecordStore(options: {
  getRootDir: () => string;
  hardMaxBytes?: number;
  log?: MailDraftRecordLogger;
  stagedTempDir?: () => string;
}): MailDraftRecordStore {
  const hardMaxBytes = options.hardMaxBytes ?? MAIL_RECORDS_HARD_MAX_BYTES;
  const fileFor = (instanceKey: string): string => {
    if (!isValidPluginStoragePart(instanceKey)) {
      throw new Error(`Invalid ghostId: ${String(instanceKey)}`);
    }
    return path.join(options.getRootDir(), `${instanceKey}.json`);
  };

  function listPendingPaths(): Set<string> {
    const paths = new Set<string>();
    let entries: string[];
    try {
      entries = fs.readdirSync(options.getRootDir());
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return paths;
      throw error;
    }
    const keys = new Set<string>();
    for (const name of entries) {
      const match = /^(.+)\.json(?:\.bak)?$/.exec(name);
      if (match) keys.add(match[1]!);
    }
    for (const key of keys) {
      const doc = store.readStrict(key);
      if (!doc) continue;
      for (const record of Object.values(doc.records)) {
        if (!Array.isArray(record.pendingAttachments)) continue;
        for (const attachment of record.pendingAttachments) {
          if (attachment && typeof attachment === 'object' && !Array.isArray(attachment)) {
            const file = (attachment as { path?: unknown }).path;
            if (typeof file === 'string' && file) paths.add(file);
          }
        }
      }
    }
    return paths;
  }

  const store: MailDraftRecordStore = {
    readStrict(instanceKey) {
      const file = fileFor(instanceKey);
      const text = readAtomicFileSync(file, { repair: false });
      if (text === null) return null;
      const parsed: unknown = JSON.parse(text);
      return parseMailDraftRecordDocument(parsed);
    },

    write(instanceKey, doc) {
      const file = fileFor(instanceKey);
      const normalized = parseMailDraftRecordDocument(doc);
      const text = serializeMailDraftRecordDocument(normalized, hardMaxBytes);
      atomicWriteFileSync(file, text, { durable: true });
    },

    remove(instanceKey) {
      let file: string;
      try {
        file = fileFor(instanceKey);
      } catch {
        return;
      }
      const staged = new Set<string>();
      for (const candidate of [file, `${file}.bak`]) {
        try {
          const text = readAtomicFileSync(candidate, { repair: false });
          if (text === null) continue;
          const doc = parseMailDraftRecordDocument(JSON.parse(text));
          for (const pending of pendingAttachmentPaths(doc.records, options.stagedTempDir)) staged.add(pending);
        } catch {
          continue;
        }
      }
      fs.rmSync(file, { force: true });
      fs.rmSync(`${file}.bak`, { force: true });
      if (!staged.size) return;
      let remaining: Set<string>;
      try {
        remaining = listPendingPaths();
      } catch {
        return;
      }
      const remainingKeys = new Set([...remaining].map(stagedAttachmentIdentity));
      for (const pending of staged) {
        if (!remainingKeys.has(stagedAttachmentIdentity(pending))) removeStagedAttachment(pending, options.stagedTempDir);
      }
    },

    listPendingAttachmentPaths() {
      return listPendingPaths();
    },
  };
  return store;
}
