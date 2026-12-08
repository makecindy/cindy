import { and, eq } from 'drizzle-orm';

import type { DbClient } from './client/DbClient.js';
import { schedules } from './schema.js';

export function collectErrorMessages(err: unknown): string {
  const parts: string[] = [];
  const seen = new Set<unknown>();
  let cursor: unknown = err;
  while (cursor !== null && cursor !== undefined && !seen.has(cursor)) {
    seen.add(cursor);
    if (cursor instanceof Error) {
      if (cursor.message) parts.push(cursor.message);
      cursor = (cursor as { cause?: unknown }).cause;
    } else if (typeof cursor === 'object' && 'message' in cursor) {
      const msg = (cursor as { message?: unknown }).message;
      if (typeof msg === 'string' && msg) parts.push(msg);
      cursor = (cursor as { cause?: unknown }).cause;
    } else {
      parts.push(String(cursor));
      break;
    }
  }
  return parts.join('\n');
}

export function isMissingSchemaError(err: unknown): boolean {
  return /no such (?:table|column):/i.test(collectErrorMessages(err));
}

export async function hasActiveBoundAutomationInDb(
  sessionId: string,
  db: DbClient['drizzle'],
  onError?: (message: string) => void,
): Promise<boolean> {
  try {
    const [row] = await db
      .select({ id: schedules.id })
      .from(schedules)
      .where(and(eq(schedules.targetSessionId, sessionId), eq(schedules.status, 'active')))
      .limit(1);
    return typeof row?.id === 'string' && row.id.length > 0;
  } catch (err) {
    const message = collectErrorMessages(err);
    if (/no such table:\s*schedules/i.test(message)) return false;
    onError?.(message);
    return true;
  }
}
