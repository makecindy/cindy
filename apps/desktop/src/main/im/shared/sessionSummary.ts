import { imText } from './imText';
import {
  EXTERNAL_IM_RENDER_CAPABILITIES,
  projectOutboundImText,
} from './outboundRichAnswer';
import { and, desc, eq, isNull, sql } from 'drizzle-orm';

import { getDbClient } from '../../localDb/client/current';
import { messages as messagesTable } from '../../localDb/schema';
import { createLogger } from '../../logger';

const log = createLogger('im:summary');

function extractAssistantText(raw: string): string {
  try {
    const parsed = JSON.parse(raw);
    if (typeof parsed === 'string') return parsed.trim();
    if (parsed && typeof parsed === 'object') {
      if (typeof parsed.text === 'string') return parsed.text.trim();
      if (Array.isArray(parsed)) {
        const t = parsed.find((b) => b && typeof b === 'object' && b.type === 'text');
        if (t && typeof t.text === 'string') return t.text.trim();
      }
    }
  } catch {
    return raw.trim();
  }
  return '';
}

export async function generateTakeoverSummary(sessionId: string): Promise<string | null> {
  const t0 = Date.now();
  try {
    const db = getDbClient().drizzle;
    const rows = await db
      .select()
      .from(messagesTable)
      .where(
        and(
          eq(messagesTable.sessionId, sessionId),
          eq(messagesTable.role, 'assistant'),
          isNull(messagesTable.rewindAt),
          sql`(${messagesTable.agentMeta} IS NULL OR NOT json_valid(${messagesTable.agentMeta}) OR json_type(${messagesTable.agentMeta}, '$.compactBoundary') IS NULL)`,
        ),
      )
      .orderBy(desc(messagesTable.createdAt))
      .limit(1);

    if (rows.length === 0) {
      log.info(
        `summary skipped (no assistant message) session=...${sessionId.slice(-8)} ` +
          `elapsed=${Date.now() - t0}ms`,
      );
      return null;
    }

    const rawText = extractAssistantText(rows[0].content);
    const text = projectOutboundImText(rawText, {
      final: true,
      capabilities: EXTERNAL_IM_RENDER_CAPABILITIES,
      hideLocalImages: true,
    }).trim();
    if (!text) {
      log.info(
        `summary skipped (empty text) session=...${sessionId.slice(-8)} ` +
          `elapsed=${Date.now() - t0}ms`,
      );
      return null;
    }

    log.info(
      `summary done session=...${sessionId.slice(-8)} chars=${text.length} ` +
        `elapsed=${Date.now() - t0}ms`,
    );
    return imText('imBot.text.shared.takeover.lastMessage', { text });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    log.warn(
      `generateTakeoverSummary failed session=...${sessionId.slice(-8)} ` +
        `elapsed=${Date.now() - t0}ms: ${msg}`,
    );
    return null;
  }
}
