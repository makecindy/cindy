import { SESSION_LIST_MESSAGE_COUNT_CAP } from '@cindy/maker-shared/session-list';

export { SESSION_LIST_MESSAGE_COUNT_CAP };

export const LIST_PREVIEW_EXTRACT_CHARS = 512;

function previewTextSql(text: string) {
  return `CASE WHEN m.role = 'assistant' AND instr(substr(${text}, 1, ${LIST_PREVIEW_EXTRACT_CHARS}), 'goal_') > 0
    THEN ${text} ELSE substr(${text}, 1, ${LIST_PREVIEW_EXTRACT_CHARS}) END`;
}

export const LIST_PREVIEW_EXTRACT_SQL = `CASE
  WHEN json_valid(m.content) = 0 THEN ${previewTextSql('m.content')}
  WHEN json_type(m.content) = 'text' THEN CASE
    WHEN trim(m.content) = m.content THEN ${previewTextSql("json_extract(m.content, '$')")}
    ELSE ${previewTextSql('m.content')}
  END
  WHEN m.role = 'user' AND json_type(m.content) = 'object' AND json_type(m.content, '$.text') = 'text'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(m.content)
      WHERE key NOT IN ('text', 'images', 'files', 'attachments', 'ghostAgent', 'quotesEncoded', 'pastedTextRanges', 'slashCommandRanges', 'sessionReferences', 'agentReferences', 'replyQuote')
    ) THEN substr(json_extract(m.content, '$.text'), 1, ${LIST_PREVIEW_EXTRACT_CHARS})
  WHEN m.role = 'user' AND json_type(m.content) = 'object'
    AND (json_type(m.content, '$.images') = 'array' OR json_type(m.content, '$.files') = 'array' OR json_type(m.content, '$.attachments') = 'array')
    AND NOT EXISTS (
      SELECT 1 FROM json_each(m.content)
      WHERE key NOT IN ('text', 'images', 'files', 'attachments', 'ghostAgent', 'quotesEncoded', 'pastedTextRanges', 'slashCommandRanges', 'sessionReferences', 'agentReferences', 'replyQuote')
    ) THEN NULL
  WHEN m.role = 'user' AND json_type(m.content) = 'object'
    AND json_extract(m.content, '$.orcaSource') IN ('lead', 'worker')
    AND json_type(m.content, '$.content') = 'text'
    AND NOT EXISTS (
      SELECT 1 FROM json_each(m.content)
      WHERE key NOT IN ('orcaSource', 'content')
    ) THEN NULL
  WHEN m.role IN ('user', 'assistant') AND json_type(m.content) IN ('integer', 'real', 'true', 'false', 'null')
    THEN substr(m.content, 1, ${LIST_PREVIEW_EXTRACT_CHARS})
  WHEN m.role = 'assistant' AND json_type(m.content) = 'object'
    AND json_type(m.content, '$.__cindyMakeCard') IS NULL
    AND json_type(m.content, '$.mcpApp') IS NULL
    AND json_type(m.content, '$.mcpAppHistory') IS NULL
    THEN ${previewTextSql('m.content')}
  WHEN m.role = 'user' AND json_type(m.content) = 'object'
    THEN substr(m.content, 1, ${LIST_PREVIEW_EXTRACT_CHARS})
  ELSE NULL
END`;

export const EMPTY_ASSISTANT_CONTENT_SQL = `('""', '')`;

export function isEmptyAssistantContent(content: string): boolean {
  return content === '""' || content === '';
}

export const LATEST_VISIBLE_PREVIEW_FILTER_SQL = `m.role IN ('user', 'assistant')
    AND m.rewind_at IS NULL
    AND (m.role != 'assistant' OR m.content NOT IN ${EMPTY_ASSISTANT_CONTENT_SQL})
    AND (m.role != 'user' OR m.agent_meta IS NULL OR CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta, '$.autoResume') END IS NOT 1)`;

export const LATEST_VISIBLE_PREVIEW_FROM_SQL = `FROM messages m
      WHERE m.session_id = sessions.id
        AND ${LATEST_VISIBLE_PREVIEW_FILTER_SQL}
        AND (sessions.cleared_at IS NULL OR m.created_at > sessions.cleared_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`;

export const TRUNCATED_GOAL_PREVIEW_SQL = `sessions.list_preview_role = 'assistant'
    AND length(sessions.list_preview) IN (140, ${LIST_PREVIEW_EXTRACT_CHARS})
    AND instr(sessions.list_preview, 'goal_') > 0`;

export const GOAL_PREVIEW_SOURCE_SQL = `CASE WHEN ${TRUNCATED_GOAL_PREVIEW_SQL} THEN (
  SELECT CASE WHEN m.role = 'assistant' THEN ${LIST_PREVIEW_EXTRACT_SQL} END ${LATEST_VISIBLE_PREVIEW_FROM_SQL}
) END`;

export const SESSION_LIST_PROJECTION_BACKFILL_SQL = `UPDATE sessions
SET
  list_preview = CASE
    WHEN NULLIF(sessions.list_preview, '') IS NULL THEN NULLIF((
      SELECT substr(${LIST_PREVIEW_EXTRACT_SQL}, 1, ${LIST_PREVIEW_EXTRACT_CHARS}) ${LATEST_VISIBLE_PREVIEW_FROM_SQL}
    ), '')
    ELSE sessions.list_preview
  END,
  list_preview_role = CASE
    WHEN NULLIF(sessions.list_preview, '') IS NULL THEN (
      SELECT m.role ${LATEST_VISIBLE_PREVIEW_FROM_SQL}
    )
    ELSE sessions.list_preview_role
  END,
  list_message_count = CASE
    WHEN sessions.list_message_count IS NULL THEN (
      SELECT count(*) FROM messages m WHERE m.session_id = sessions.id
    )
    ELSE sessions.list_message_count
  END
FROM (
  SELECT json_extract(value, '$.id') AS id FROM json_each(?)
) AS payload
WHERE sessions.id = payload.id`;

const PLUGIN_TASK_IM_PROJECT_SQL = `(
        SELECT CASE
          WHEN json_valid(r.payload) AND json_extract(r.payload, '$.imProject') IS NOT NULL THEN 'im'
        END
        FROM plugin_task_requests r
        WHERE r.id = sessions.id AND r.operation = 'create'
      )`;

export const SESSION_LIST_IM_CHANNEL_SQL = `(
  CASE
    WHEN sessions.im_channel = '' THEN CASE WHEN sessions.source = 'plugin' THEN ${PLUGIN_TASK_IM_PROJECT_SQL} END
    WHEN sessions.source = 'plugin' THEN COALESCE(
      NULLIF(NULLIF(trim(sessions.im_channel), ''), 'im'),
      (
        SELECT CASE
          WHEN json_valid(m.agent_meta) AND json_type(m.agent_meta, '$.sourcePlugin.relay.platform') = 'text'
            THEN NULLIF(trim(json_extract(m.agent_meta, '$.sourcePlugin.relay.platform')), '')
        END
        FROM messages m
        WHERE m.session_id = sessions.id AND m.role = 'user'
        ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1
      ),
      NULLIF(trim(sessions.im_channel), ''),
      ${PLUGIN_TASK_IM_PROJECT_SQL}
    )
    WHEN sessions.source = 'desktop' THEN COALESCE(
      NULLIF(trim(sessions.im_channel), ''),
      (
        SELECT CASE
          WHEN json_valid(m.agent_meta) AND json_type(m.agent_meta, '$.hookSource.im') = 'text'
            THEN NULLIF(trim(json_extract(m.agent_meta, '$.hookSource.im')), '')
          WHEN json_valid(m.agent_meta) AND json_type(m.agent_meta, '$.imSource.im') = 'text'
            THEN NULLIF(trim(json_extract(m.agent_meta, '$.imSource.im')), '')
        END
        FROM messages m
        WHERE m.session_id = sessions.id AND m.role = 'user'
        ORDER BY m.created_at ASC, m.rowid ASC LIMIT 1
      )
    )
    ELSE NULLIF(trim(sessions.im_channel), '')
  END
)`;

export const SESSION_LIST_IM_CHANNEL_NONE_BACKFILL_SQL = `UPDATE sessions
SET im_channel = ''
FROM (
  SELECT json_extract(value, '$.id') AS id FROM json_each(?)
) AS payload
WHERE sessions.id = payload.id
  AND sessions.im_channel IS NULL
  AND sessions.source IN ('desktop', 'plugin')
  AND EXISTS (SELECT 1 FROM messages m WHERE m.session_id = sessions.id AND m.role = 'user')
  AND ${SESSION_LIST_IM_CHANNEL_SQL} IS NULL`;
