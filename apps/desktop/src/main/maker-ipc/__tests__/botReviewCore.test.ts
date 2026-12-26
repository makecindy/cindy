import { DatabaseSync } from 'node:sqlite';
import { expect, it, vi } from 'vitest';
import { reviewBuddyChat, reviewRoute, type ReviewModel } from '../botReviewCore';
import type { DbClient } from '../../localDb/client/DbClient';

it('rejects a missing or rerouted provider without switching to a default model', async () => {
  const current = { engine: 'cc', provider: null, model: 'a' };
  expect(() => reviewRoute({ mode: 'current' }, current)).toThrow();
  expect(() => reviewRoute({ mode: 'off' }, current)).toThrow();
  expect(reviewRoute({ mode: 'auxiliary' }, current)).toEqual({});
  const explicit = reviewRoute({ mode: 'explicit', provider: 'p', model: 'b', engine: 'pi' }, current);
  expect(await explicit.beforeDispatch!({ providerId: 'p', model: 'b', agentKind: 'pi' })).toBe(true);
  expect(await explicit.beforeDispatch!({ providerId: 'q', model: 'b', agentKind: 'pi' })).toBe(false);
});

it('selects only scoped new replies and never retries a rejected model', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE bot_profiles(id,canonical_session_id,status,hidden_at);
      CREATE TABLE bot_session_links(bot_id,session_id,role,route_key,archived_at);
      CREATE TABLE sessions(id,source,status,agent_kind,model,provider_id,agent_device_id,cleared_at);
      CREATE TABLE messages(id,session_id,role,content,agent_meta,rewind_at,created_at);
      INSERT INTO bot_profiles VALUES ('a','s','active',NULL);
      INSERT INTO bot_session_links VALUES ('a','s','canonical',NULL,NULL);
      INSERT INTO sessions VALUES ('s','bot','active','cc','x','p',NULL,NULL);
      INSERT INTO messages VALUES ('1','s','assistant','old',NULL,NULL,1),
        ('2','s','assistant','{"text":"Next steps"}',NULL,NULL,2),
        ('3','s','user','private',NULL,NULL,3),
        ('4','s','tool_result','output',NULL,NULL,4),
        ('5','s','assistant','token: sensitive',NULL,NULL,5),
        ('6','s','assistant','comment','{"assistantPhase":"commentary"}',NULL,6),
        ('7','s','assistant','deleted',NULL,9,7);`);
    const client = { query: async (sql: string, args: string[]) => db.prepare(sql).all(...args) } as unknown as DbClient;
    const request = vi.fn<ReviewModel>(async () => ({ ok: false, reason: 'no_candidate', attempts: [] }));
    const input = { mode: 'current', sessionId: 's', botId: 'a', ids: ['2', '3', '4', '5', '6', '7'] };
    await expect(reviewBuddyChat({ ...input, botId: 'b' }, client, () => {}, request)).resolves.toBe('[]');
    expect(request).not.toHaveBeenCalled();
    await expect(reviewBuddyChat(input, client, () => {}, request, id => id === 'a')).rejects.toThrow('Local buddy required');
    expect(request).not.toHaveBeenCalled();
    await expect(reviewBuddyChat(input, client, () => {}, request)).rejects.toThrow();
    expect(request).toHaveBeenCalledExactlyOnceWith('["Next steps"]', expect.objectContaining({ providerId: 'p', model: 'x', agentKind: 'claude-code' }));
  } finally {
    db.close();
  }
});
