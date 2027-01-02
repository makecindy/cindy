export interface BotDmThreadAuthority {
  botId: string;
  rootSessionId: string;
  clearedAt: number | null;
}

export function botDmThreadAnchorVisibleSql(alias: string): string {
  return `${alias}.role IN ('user', 'assistant') AND ${alias}.rewind_at IS NULL
    AND (${alias}.role = 'user' OR ${alias}.agent_meta IS NULL OR
      CASE WHEN json_valid(${alias}.agent_meta) THEN json_extract(${alias}.agent_meta, '$.failedSamplingAttempt') IS NULL ELSE 0 END)`;
}

function botDmThreadFromSql(profileStatusSql: string): string {
  return `
  FROM sessions caller
  JOIN bot_session_links link ON link.session_id = caller.id AND link.archived_at IS NULL
  JOIN bot_profiles profile ON profile.id = link.bot_id${profileStatusSql}
  JOIN sessions root ON root.id = profile.canonical_session_id
  JOIN bot_session_links canonical ON canonical.session_id = root.id AND canonical.bot_id = profile.id
    AND canonical.role = 'canonical' AND canonical.archived_at IS NULL
  WHERE caller.source = 'bot' AND caller.status = 'active'
    AND caller.remote_host_id IS NULL AND root.remote_host_id IS NULL
    AND root.source = 'bot' AND root.status = 'active'
    AND ((link.role = 'canonical' AND caller.id = root.id) OR
      (link.role = 'thread' AND substr(link.route_key, 1, length('dm-thread:' || root.id || ':')) = 'dm-thread:' || root.id || ':'
       AND EXISTS (SELECT 1 FROM messages anchor WHERE anchor.session_id = root.id
         AND anchor.client_id = substr(link.route_key, length('dm-thread:' || root.id || ':') + 1)
         AND ${botDmThreadAnchorVisibleSql('anchor')}
         AND (root.cleared_at IS NULL OR anchor.created_at > root.cleared_at))))
  `;
}

const botDmThreadAuthorityFromSql = botDmThreadFromSql(` AND profile.status = 'active'`);
const botDmThreadVisibleFromSql = botDmThreadFromSql('');

export const isBotDmThreadSql = `(sessions.source = 'bot' AND EXISTS (
  SELECT 1 FROM bot_session_links topic WHERE topic.session_id = sessions.id AND topic.role = 'thread'
))`;

export const canPinBotDmThreadSql = `EXISTS (
  SELECT 1 ${botDmThreadAuthorityFromSql} AND caller.id = sessions.id AND link.role = 'thread'
)`;

export const botDmThreadAuthoritySql = `
  SELECT profile.id AS botId, root.id AS rootSessionId, root.cleared_at AS clearedAt
  ${botDmThreadAuthorityFromSql} AND caller.id = ? LIMIT 1`;

export const botDmThreadVisibleAuthoritySql = `
  SELECT profile.id AS botId, root.id AS rootSessionId, root.cleared_at AS clearedAt
  ${botDmThreadVisibleFromSql} AND caller.id = ? LIMIT 1`;

export const botDmThreadActiveIdsSql = `
  SELECT caller.id AS sessionId ${botDmThreadVisibleFromSql}
  AND profile.id = ? AND link.role = 'thread'`;
