import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { deviceAccessProofPath } from '../device-link/deviceAccessFence.js';

export function withWebPersonalizationFence<T>(profile: string, work: () => T): T {
  fs.mkdirSync(profile, { recursive: true });
  const db = new DatabaseSync(path.join(profile, 'personalization-web-fence.sqlite'));
  try {
    db.exec('PRAGMA busy_timeout = 3000');
    db.exec('BEGIN IMMEDIATE');
    try { return work(); }
    finally { db.exec('ROLLBACK'); }
  } finally { db.close(); }
}

function livenessPath(profile: string, nonce: string): string {
  return `${deviceAccessProofPath(profile, nonce)}.sqlite`;
}

export function createWebGrantLiveness(profile: string, nonce: string): () => void {
  const file = livenessPath(profile, nonce);
  const db = new DatabaseSync(file);
  try { db.exec('BEGIN IMMEDIATE'); }
  catch (error) { db.close(); throw error; }
  let closed = false;
  return () => {
    if (closed) return;
    db.exec('ROLLBACK');
    db.close();
    closed = true;
    try { fs.unlinkSync(file); } catch {}
  };
}

export function assertWebGrantLive(profile: string, nonce: string): void {
  const file = livenessPath(profile, nonce);
  if (!fs.lstatSync(file).isFile()) throw new Error('PERSONALIZATION_WEB_GRANT_CLOSED');
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout = 0');
    try { db.exec('BEGIN IMMEDIATE'); }
    catch (error) {
      const code = (error as { errcode?: number }).errcode;
      if (code === 5 || code === 6) return;
      throw error;
    }
    db.exec('ROLLBACK');
    throw new Error('PERSONALIZATION_WEB_GRANT_CLOSED');
  } finally { db.close(); }
}
