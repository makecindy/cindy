import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { clearCurrentDbClient, setCurrentDbClient } from '../../../localDb/client/current';
import type { DbClient } from '../../../localDb/client/DbClient';
import { activateImAccountBoundary, deactivateImAccountBoundary, ImAccountScopeClosedError } from '../../accountBoundary';
import { readChannelReplyInput, verifiedReplyInput } from '../replyInput';

let sqlite: Database.Database | null = null;

function createDb(): Database.Database {
  const db = new Database(':memory:');
  db.exec(`
    CREATE TABLE bot_session_links (
      id TEXT PRIMARY KEY,
      bot_id TEXT NOT NULL,
      session_id TEXT NOT NULL,
      profile_version INTEGER NOT NULL DEFAULT 1,
      role TEXT NOT NULL,
      route_key TEXT,
      created_at INTEGER NOT NULL,
      archived_at INTEGER
    );
    CREATE TABLE messages (
      id TEXT PRIMARY KEY,
      client_id TEXT,
      session_id TEXT NOT NULL,
      role TEXT NOT NULL,
      content TEXT NOT NULL DEFAULT '',
      agent_meta TEXT,
      created_at INTEGER NOT NULL,
      rewind_at INTEGER
    );
  `);
  return db;
}

beforeEach(() => {
  sqlite = createDb();
  setCurrentDbClient({ drizzle: drizzle(sqlite) } as unknown as DbClient, 'test-user');
  activateImAccountBoundary();
});

afterEach(() => {
  deactivateImAccountBoundary();
  clearCurrentDbClient();
  sqlite?.close();
  sqlite = null;
});

describe('cross-rotation IM reply provenance lookup', () => {
  it('resolves Feishu provenance from rotated canonical history of the same companion and rejects rewound, cross-bot, non-canonical, and lane history', async () => {
    const db = sqlite!;
    const feishuSource = {
      im: 'feishu',
      feishuReply: {
        botContextId: 'cli_bot',
        ownerId: 'ou_user',
        scopeKey: 'feishu-topic:om_root:omt_topic:oc_chat',
      },
    };
    const otherBotSource = {
      im: 'feishu',
      feishuReply: {
        botContextId: 'cli_bot',
        ownerId: 'ou_user',
        scopeKey: 'feishu-topic:om_other:omt_other:oc_chat',
      },
    };

    db.prepare(`INSERT INTO bot_session_links (id, bot_id, session_id, role, route_key, created_at, archived_at) VALUES
      ('l1', 'bot-1', 'canon-new', 'canonical', NULL, 200, NULL),
      ('l2', 'bot-1', 'canon-old', 'history', NULL, 100, 200),
      ('l2b', 'bot-1', 'canon-older', 'history', NULL, 50, 100),
      ('l3', 'bot-1', 'lane-hist', 'history', 'group:g1', 110, 200),
      ('l4', 'bot-2', 'other-bot-old', 'history', NULL, 100, 200),
      ('l5', 'bot-2', 'other-bot-new', 'canonical', NULL, 200, NULL)
    `).run();

    db.prepare(`INSERT INTO messages (id, client_id, session_id, role, agent_meta, created_at, rewind_at) VALUES
      ('m-direct', 'direct-input', 'canon-new', 'user', ?, 201, NULL),
      ('m-old', 'old-input', 'canon-old', 'user', ?, 101, NULL),
      ('m-rewound', 'rewound-input', 'canon-old', 'user', ?, 102, 150),
      ('m-shadow-new', 'shadowed-input', 'canon-new', 'user', ?, 202, 203),
      ('m-shadow-old', 'shadowed-input', 'canon-old', 'user', ?, 103, NULL),
      ('m-dup-old', 'dup-input', 'canon-old', 'user', ?, 104, NULL),
      ('m-dup-older', 'dup-input', 'canon-older', 'user', ?, 54, NULL),
      ('m-lane', 'lane-input', 'lane-hist', 'user', ?, 111, NULL),
      ('m-other-bot', 'other-bot-input', 'other-bot-old', 'user', ?, 101, NULL)
    `).run(
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: otherBotSource }),
      JSON.stringify({ imSource: feishuSource }),
      JSON.stringify({ imSource: otherBotSource }),
    );

    expect(await readChannelReplyInput('canon-new', 'direct-input')).toEqual(feishuSource);
    expect(await readChannelReplyInput('canon-new', 'old-input')).toEqual(feishuSource);
    expect(await verifiedReplyInput({ sessionId: 'canon-new', clientId: 'old-input' })).toEqual({
      sessionId: 'canon-new',
      clientId: 'old-input',
    });

    await expect(readChannelReplyInput('canon-new', 'rewound-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(readChannelReplyInput('canon-new', 'shadowed-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(readChannelReplyInput('canon-new', 'dup-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(readChannelReplyInput('canon-new', 'lane-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(readChannelReplyInput('canon-new', 'other-bot-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(readChannelReplyInput('canon-old', 'direct-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');
    await expect(readChannelReplyInput('unrelated', 'old-input')).rejects.toThrow('CHANNEL_REPLY_SOURCE_UNAVAILABLE');

    deactivateImAccountBoundary();
    await expect(readChannelReplyInput('canon-new', 'old-input')).rejects.toThrow(ImAccountScopeClosedError);
  });
});
