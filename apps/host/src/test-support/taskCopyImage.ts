import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import path from 'node:path';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import * as schema from '../../../desktop/src/main/localDb/schema.js';
import { hostChatAttachments } from '../media-store.js';

export const taskImage = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=', 'base64');
export const taskImageHash = createHash('sha256').update(taskImage).digest('hex');
export const taskImageUrl = 'cindy-media://blobs/' + taskImageHash + '.png';
export const taskImageContent = JSON.stringify({ text: 'see image', images: [{ url: taskImageUrl }] });

export function taskImagePath(profile: string) {
  return path.join(profile, 'cindy-media', 'blobs', taskImageHash.slice(0, 2), taskImageHash + '.png');
}

export async function addTaskImage(raw: Database.Database, sessionId: string) {
  const db = drizzle(raw, { schema });
  const { url } = await hostChatAttachments.ingestChatImageBuffer({ buffer: taskImage, mimeType: 'image/png' }, db);
  assert.equal(url, taskImageUrl);
  const committed = await hostChatAttachments.commitMessageMediaRefs({ sessionId, role: 'user', content: JSON.parse(taskImageContent) }, db);
  assert.equal(committed?.committed, 1);
  assert.equal(raw.prepare('UPDATE messages SET content = ? WHERE session_id = ?').run(taskImageContent, sessionId).changes, 1);
}

export function taskImageRefs(raw: Database.Database, sessionId: string) {
  return raw.prepare("SELECT hash FROM media_refs WHERE ref_id = ? AND origin_session_id = ? AND ref_kind = 'session-attachment'")
    .pluck().all(sessionId, sessionId);
}
