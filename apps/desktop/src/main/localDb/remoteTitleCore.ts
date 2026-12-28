import { eq } from 'drizzle-orm';
import { DEFAULT_DRAFT_SESSION_TITLE, titleRepeatsInput } from '@cindy/maker-shared/session-title';
import { isMobileControllerInvoke } from '../device-link/invoke-context.js';
import { requireObject, throwIpcError } from '../utils/ipcValidate.js';
import type { DbClient } from './client/DbClient.js';
import { firstUserMessageWithClearedAt } from './latestMessageText.js';
import { sessions } from './schema.js';

export interface RemoteTitle { repeatsInput?: boolean }

export function readRemoteTitle(patch: Record<string, unknown>, titleOptions: unknown): RemoteTitle | undefined {
  if (typeof patch.title !== 'string') return undefined;
  const repeatsInput = titleOptions === undefined ? undefined : requireObject(titleOptions, 'titleOptions').titleRepeatsInput;
  if (repeatsInput !== undefined && typeof repeatsInput !== 'boolean') {
    throwIpcError('INVALID_PARAMS', 'titleRepeatsInput must be a boolean');
  }
  return repeatsInput !== undefined || !isMobileControllerInvoke() ? { repeatsInput } : undefined;
}

export async function legacyTitleRepeatsInput(client: DbClient, sessionId: string, title: string): Promise<boolean> {
  const [previous] = await client.drizzle.select({ title: sessions.title, clearedAt: sessions.clearedAt })
    .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!previous) return false;
  const { text } = await firstUserMessageWithClearedAt(sessionId, previous.clearedAt, undefined, false, client);
  const legacyPlaceholder = text.replace(/\s+/g, ' ').trim().slice(0, 40).trimEnd();
  return Boolean(legacyPlaceholder)
    && (!previous.title || previous.title === DEFAULT_DRAFT_SESSION_TITLE || previous.title === legacyPlaceholder)
    && titleRepeatsInput(title, text);
}
