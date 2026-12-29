import { botDmThreadAuthoritySql } from '../localDb/botDmThreadAuthorityCore.js';
import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function assertBotDmThreadInputAllowed(
  sessionId: string, owner: CurrentDbClientSnapshot | null = getCurrentDbClientSnapshot(),
): Promise<void> {
  if (!owner || owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed before input');
  const blocked = await owner.client.queryOne(`SELECT 1 FROM bot_session_links topic
    WHERE topic.session_id = ? AND topic.role = 'thread' AND NOT EXISTS (${botDmThreadAuthoritySql})`, [sessionId, sessionId]);
  if (owner !== getCurrentDbClientSnapshot()) throwIpcError('PRECONDITION_FAILED', 'Account changed before input');
  if (blocked) throwIpcError('PRECONDITION_FAILED', 'Private topic is unavailable');
}
