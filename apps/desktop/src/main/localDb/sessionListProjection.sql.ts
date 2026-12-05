import { HOST_CONTINUATION_CLIENT_ID_PREFIXES } from '@cindy/maker-shared/synthetic-trigger';
import { SESSION_LIST_MESSAGE_COUNT_CAP } from '@cindy/maker-shared/session-list';

export { SESSION_LIST_MESSAGE_COUNT_CAP };

/** SQL 抽出的预览原文上限。mapper 再折叠空白并截到 140。 */
export const LIST_PREVIEW_EXTRACT_CHARS = 512;

/**
 * 从 messages.content（JSON 字符串）抽出纯文本。对齐 extractMessagePreview 的解析口径：
 * JSON 字符串（assistant）原样取；user 对象取 .text；非法 JSON 当纯文本。
 * 不做 substr 截断半截 JSON——先 json_extract 再截。
 */
export const LIST_PREVIEW_EXTRACT_SQL = `CASE
  WHEN json_valid(m.content) = 0 THEN substr(m.content, 1, ${LIST_PREVIEW_EXTRACT_CHARS})
  WHEN json_type(m.content) = 'text' THEN substr(json_extract(m.content, '$'), 1, ${LIST_PREVIEW_EXTRACT_CHARS})
  WHEN m.role = 'user' AND json_type(m.content) = 'object' THEN substr(json_extract(m.content, '$.text'), 1, ${LIST_PREVIEW_EXTRACT_CHARS})
  ELSE NULL
END`;

/**
 * 空正文的 assistant 行（任务导入的时间线标记、模型切换卡等）只用于显示，没有可预览的文字，
 * 不能盖住前面真实的消息。按 content 判定：见下方 agent_meta 的读取约束。
 */
export const EMPTY_ASSISTANT_CONTENT_SQL = `('""', '')`;

export function isEmptyAssistantContent(content: string): boolean {
  return content === '""' || content === '';
}

/** autoResume 只出现在注入的 user「继续」行；assistant 不读 agent_meta，避免跨越多 MB content overflow。 */
export const LATEST_VISIBLE_PREVIEW_FILTER_SQL = `m.role IN ('user', 'assistant')
    AND m.rewind_at IS NULL
    AND (m.role != 'assistant' OR m.content NOT IN ${EMPTY_ASSISTANT_CONTENT_SQL})
    AND (m.role != 'user' OR m.agent_meta IS NULL OR CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta, '$.autoResume') END IS NOT 1)`;

const LATEST_VISIBLE_PREVIEW_FROM_SQL = `FROM messages m
      WHERE m.session_id = sessions.id
        AND ${LATEST_VISIBLE_PREVIEW_FILTER_SQL}
        AND (sessions.cleared_at IS NULL OR m.created_at > sessions.cleared_at)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1`;

/**
 * 把仍为 NULL 的 preview / count 一次性写回 sessions。
 * 绑定 JSON 数组，只用 `id`；preview/count 在本句内从 messages 现算，
 * 避免 list 读出的旧 payload 盖住读后、写回前的失效。
 * 只填当前仍是 NULL 的列，避免盖掉写路径已经落好的值。
 * 空串等同未回填：旧版本曾把导入标记行的空正文写成 ''，那些任务没有新消息就不会失效，在这里自愈；
 * 抽不出文字时存 NULL，不再写入 ''。
 */
export const SESSION_LIST_PROJECTION_BACKFILL_SQL = `UPDATE sessions
SET
  list_preview = CASE
    WHEN NULLIF(sessions.list_preview, '') IS NULL THEN NULLIF((
      SELECT ${LIST_PREVIEW_EXTRACT_SQL} ${LATEST_VISIBLE_PREVIEW_FROM_SQL}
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

/** Resolve the same channel for task reads and before archived messages are purged. */
export const SESSION_LIST_IM_CHANNEL_SQL = `(
  CASE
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
      (
        SELECT CASE
          WHEN json_valid(r.payload) AND json_extract(r.payload, '$.imProject') IS NOT NULL THEN 'im'
        END
        FROM plugin_task_requests r
        WHERE r.id = sessions.id AND r.operation = 'create'
      )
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

const excludeHostContinuations = HOST_CONTINUATION_CLIENT_ID_PREFIXES
  .map((prefix) => `AND COALESCE(m.client_id, '') NOT GLOB '${prefix}*'`)
  .join('\n        ');

/**
 * 最近一条有效 user 消息是否由真实自动化发出。跳过已回退、清空边界内、
 * 崩溃自动续跑和宿主状态续接；调度器形态的官方 IM hook 归为非自动化。
 * 用于统一「隐藏自动化任务」与详情区「由自动化任务发送」口径，复用 idx_messages_session_created 索引。
 */
export const SESSION_LIST_LAST_USER_TURN_FROM_AUTOMATION_SQL = `(
  CASE
    WHEN sessions.source = 'scheduler' THEN 1
    ELSE COALESCE((
      SELECT CASE
        WHEN json_valid(m.agent_meta)
          AND json_extract(m.agent_meta, '$.origin.kind') = 'scheduler'
          AND COALESCE(json_extract(m.agent_meta, '$.origin.scheduleId'), '') NOT LIKE 'hook:%'
          AND json_extract(m.agent_meta, '$.hookSource') IS NULL
        THEN 1
        ELSE 0
      END
      FROM messages m
      WHERE m.session_id = sessions.id
        AND m.role = 'user'
        ${excludeHostContinuations}
        AND m.rewind_at IS NULL
        AND (sessions.cleared_at IS NULL OR m.created_at > sessions.cleared_at)
        AND (m.agent_meta IS NULL OR CASE WHEN json_valid(m.agent_meta) THEN json_extract(m.agent_meta, '$.autoResume') END IS NOT 1)
      ORDER BY m.created_at DESC, m.rowid DESC LIMIT 1
    ), 0)
  END
)`;
