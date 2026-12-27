import { and, eq } from 'drizzle-orm';
import type { BotPackageOpening } from '../../../shared/botMarket.js';
import type { SupportedLocale } from '../../../shared/locale.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import type { DbClient } from '../client/DbClient.js';
import { botProfiles, botProfileVersions } from '../schema.js';
import { parseJson } from './botProfileWriterCore.js';

export async function writeImportedBotInvitation(
  owner: { client: DbClient; assertCurrent(): void },
  input: { botId: string; requestId: string; locale: SupportedLocale; opening?: BotPackageOpening },
): Promise<boolean> {
  const { client } = owner;
  const [profile] = await client.drizzle.select().from(botProfiles).where(eq(botProfiles.id, input.botId)).limit(1);
  owner.assertCurrent();
  if (!profile || profile.status === 'deleting' || profile.status === 'archived') throwIpcError('NOT_FOUND', 'Bot 不存在');
  const [version] = await client.drizzle.select().from(botProfileVersions).where(and(
    eq(botProfileVersions.botId, input.botId), eq(botProfileVersions.version, profile.currentVersion),
  )).limit(1);
  owner.assertCurrent();
  if (!version) throwIpcError('NOT_FOUND', 'Bot 不存在');
  const config = parseJson(version.capabilitiesJson);
  if (config.invitation) return false;
  await client.tx('bots.updateProfile', { id: input.botId, expectedCurrentVersion: profile.currentVersion,
    identitySource: version.identitySource,
    capabilitiesJson: JSON.stringify({ ...config, invitation: { id: `import-welcome:${input.requestId}`,
      stage: 'welcome', locale: input.locale, avatarRequested: false,
      ...(input.opening ? { opening: input.opening } : {}) } }),
    profileContentChanged: true, now: Date.now(),
  }, undefined, owner.assertCurrent);
  owner.assertCurrent();
  return true;
}
