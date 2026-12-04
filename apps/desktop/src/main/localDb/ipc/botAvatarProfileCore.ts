import { randomUUID } from 'node:crypto';
import { and, eq } from 'drizzle-orm';
import { botProfileVersions, botProfiles } from '../schema.js';
import type { getDbClient } from '../client/current.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import { parseJson, safeJson } from './botProfileWriterCore.js';

export async function setBotProfileAvatarCore(botId: string, image: { buffer: Buffer; mimeType: string }, ports: {
  client: ReturnType<typeof getDbClient>;
  assertCurrent(): void;
  store: typeof import('./botAvatarSelection.js').storeTeammateAvatarImage;
}, expectedVersion?: number, expectedAvatar?: string): Promise<void> {
  const { client, store, assertCurrent } = ports;
  const db = client.drizzle;
  assertCurrent();
  const [current] = await db.select().from(botProfiles).where(eq(botProfiles.id, botId)).limit(1);
  if (!current) throwIpcError('NOT_FOUND', 'Bot 不存在');
  if (expectedVersion !== undefined && current.currentVersion !== expectedVersion) throwIpcError('PRECONDITION_FAILED', 'Buddy changed');
  if (current.status === 'archived') {
    throwIpcError('PRECONDITION_FAILED', '已停止的 Bot 不能修改头像');
  }
  const [version] = await db
    .select()
    .from(botProfileVersions)
    .where(
      and(
        eq(botProfileVersions.botId, botId),
        eq(botProfileVersions.version, current.currentVersion),
      ),
    )
    .limit(1);
  if (!version) throwIpcError('PRECONDITION_FAILED', 'Bot Profile 版本不存在');

  // The file bytes are published first, then the profile address and durable
  // reference move together in one SQLite transaction. If the transaction
  // loses a race, the unreferenced content-addressed blob is recycler-safe.
  assertCurrent();
  const written = await store(image, db, assertCurrent);
  const capabilities = parseJson(version.capabilitiesJson);
  const clearsFallback = capabilities.cloudAvatarFallback === true;
  delete capabilities.cloudAvatarFallback;
  const now = Date.now();
  await client.tx('bots.updateProfile', {
    id: botId,
    avatar: written.url,
    identitySource: version.identitySource,
    capabilitiesJson: safeJson(capabilities),
    profileContentChanged: clearsFallback,
    expectedCurrentVersion: current.currentVersion,
    expectedAvatar: expectedAvatar ?? current.avatar,
    botAvatarRef: { id: randomUUID(), hash: written.hash, createdAt: now },
    now,
  });
  assertCurrent();
}
