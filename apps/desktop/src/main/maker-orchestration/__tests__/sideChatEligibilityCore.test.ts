import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableConfig } from 'drizzle-orm/sqlite-core';
import { describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema.js';
import { assertCompanionMainChatEligible } from '../sideChatEligibilityCore.js';

type Overrides = {
  role?: 'canonical' | 'group' | 'thread';
  routeKey?: string | null;
  archivedAt?: number | null;
  hiddenAt?: number | null;
  profileStatus?: 'active' | 'paused';
  canonicalSessionId?: string | null;
  sessionSource?: 'bot' | 'desktop';
  sessionStatus?: 'active' | 'archived';
  owner?: string | null;
  shadowed?: boolean;
};

const cases: Array<[string, Overrides, boolean]> = [
  ['canonical main chat', {}, true],
  ['canonical main chat with hiddenAt 0', { hiddenAt: 0 }, true],
  ['group link', { role: 'group' }, false],
  ['thread link', { role: 'thread', routeKey: 'dm-thread:1' }, false],
  ['canonical link with routeKey', { routeKey: 'im:telegram:g:stale' }, false],
  ['archived link', { archivedAt: 2 }, false],
  ['hidden profile', { hiddenAt: 2 }, false],
  ['paused profile', { profileStatus: 'paused' }, false],
  ['canonical session mismatch', { canonicalSessionId: 'other-session' }, false],
  ['archived session', { sessionStatus: 'archived' }, false],
  ['non-bot session', { sessionSource: 'desktop' }, false],
  ['shadowed companion', { shadowed: true }, false],
  ['missing owner', { owner: null }, false],
];

describe('assertCompanionMainChatEligible', () => {
  it.each(cases)('handles %s', async (_name, overrides, eligible) => {
    const sqlite = new Database(':memory:');
    try {
      for (const table of [schema.sessions, schema.botProfiles, schema.botSessionLinks]) {
        const config = getTableConfig(table);
        sqlite.exec(`CREATE TABLE "${config.name}" (${config.columns.map(column =>
          `"${column.name}" ${column.getSQLType()}${column.primary ? ' PRIMARY KEY' : ''}`,
        ).join(', ')})`);
      }
      const db = drizzle(sqlite, { schema });
      db.insert(schema.sessions).values({
        id: 'src-session', title: 'Companion chat', source: overrides.sessionSource ?? 'bot',
        status: overrides.sessionStatus ?? 'active', createdAt: 1, updatedAt: 1,
      }).run();
      db.insert(schema.botProfiles).values({
        id: 'bot', displayName: 'Companion',
        canonicalSessionId: 'canonicalSessionId' in overrides ? overrides.canonicalSessionId ?? null : 'src-session',
        hiddenAt: overrides.hiddenAt ?? null,
        status: overrides.profileStatus ?? 'active',
        createdAt: 1, updatedAt: 1,
      }).run();
      db.insert(schema.botSessionLinks).values({
        id: 'link', botId: 'bot', sessionId: 'src-session',
        role: overrides.role ?? 'canonical',
        routeKey: overrides.routeKey ?? null,
        archivedAt: overrides.archivedAt ?? null,
        createdAt: 1,
      }).run();
      const assertCurrent = vi.fn();
      const check = assertCompanionMainChatEligible({
        db,
        schema: { botProfiles: schema.botProfiles, botSessionLinks: schema.botSessionLinks, sessions: schema.sessions },
        owner: 'owner' in overrides ? overrides.owner ?? null : 'owner-1',
        isShadowed: botId => overrides.shadowed === true && botId === 'bot',
        assertCurrent,
      }, 'src-session');
      if (eligible) await expect(check).resolves.toBeUndefined();
      else await expect(check).rejects.toMatchObject({ code: 'UNSUPPORTED_HISTORY' });
      expect(assertCurrent).toHaveBeenCalledTimes(1);
    } finally {
      sqlite.close();
    }
  });
});
