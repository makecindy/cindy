export interface BotDmThreadAuthority {
  botId: string;
  rootSessionId: string;
  clearedAt: number | null;
}

export const botDmThreadAuthoritySql = `
  SELECT profile.id AS botId, root.id AS rootSessionId, root.cleared_at AS clearedAt
  FROM sessions caller
  JOIN bot_session_links link ON link.session_id = caller.id AND link.archived_at IS NULL
  JOIN bot_profiles profile ON profile.id = link.bot_id AND profile.status = 'active'
  JOIN sessions root ON root.id = profile.canonical_session_id
  JOIN bot_session_links canonical ON canonical.session_id = root.id AND canonical.bot_id = profile.id
    AND canonical.role = 'canonical' AND canonical.archived_at IS NULL
  WHERE caller.id = ? AND caller.source = 'bot' AND caller.status = 'active'
    AND caller.remote_host_id IS NULL AND root.remote_host_id IS NULL
    AND root.source = 'bot' AND root.status = 'active'
    AND ((link.role = 'canonical' AND caller.id = root.id) OR
      (link.role = 'thread' AND substr(link.route_key, 1, length('dm-thread:' || root.id || ':')) = 'dm-thread:' || root.id || ':'
       AND EXISTS (SELECT 1 FROM messages anchor WHERE anchor.session_id = root.id
         AND anchor.client_id = substr(link.route_key, length('dm-thread:' || root.id || ':') + 1)
         AND anchor.role IN ('user', 'assistant') AND anchor.rewind_at IS NULL
         AND (root.cleared_at IS NULL OR anchor.created_at > root.cleared_at))))
  LIMIT 1`;
