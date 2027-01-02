import type { DbClient } from './client/DbClient.js';

export const MAX_CLOUD_HISTORY_KEYS_PER_READ = 500;
export const CLOUD_HISTORY_PREFIX_START = 'cloud-history:';
export const CLOUD_HISTORY_PREFIX_END = 'cloud-history;';
export const CLOUD_HISTORY_MULTI_BLOCK_GLOB = '[[]*{*}*,*{*';

const LIST_ROWIDS_SQL = `
    SELECT m.rowid AS messageRowid
      FROM json_each(?) task
      CROSS JOIN messages m
     WHERE m.session_id = task.value
       AND m.client_id >= ?
       AND m.client_id < ?`;

const MULTI_BLOCK_REPLY_SQL = `m.role = 'assistant'
       AND m.client_id >= ?
       AND m.client_id < ?
       AND m.content GLOB ?`;
const MULTI_BLOCK_REPLY_PARAMS = [
  CLOUD_HISTORY_PREFIX_START,
  CLOUD_HISTORY_PREFIX_END,
  CLOUD_HISTORY_MULTI_BLOCK_GLOB,
];

export interface CloudHistoryFilter {
  clause: string;
  params: readonly unknown[];
}

function* keyBatches<Key>(keys: readonly Key[]): Generator<Key[]> {
  for (let start = 0; start < keys.length; start += MAX_CLOUD_HISTORY_KEYS_PER_READ) {
    yield keys.slice(start, start + MAX_CLOUD_HISTORY_KEYS_PER_READ);
  }
}

export async function listCloudHistoryRowids(
  resolveClient: () => DbClient,
  sessionIds: readonly string[],
): Promise<number[]> {
  const rowids: number[] = [];
  for (const batch of keyBatches(sessionIds)) {
    const rows = await resolveClient().query<{ messageRowid: number }>(LIST_ROWIDS_SQL, [
      JSON.stringify(batch),
      CLOUD_HISTORY_PREFIX_START,
      CLOUD_HISTORY_PREFIX_END,
    ]);
    for (const row of rows) rowids.push(row.messageRowid);
  }
  return rowids.sort((a, b) => a - b);
}

export async function listNewestCloudReplyIds(
  resolveClient: () => DbClient,
  rowids: readonly number[],
  filter: CloudHistoryFilter,
  limit: number,
): Promise<string[]> {
  const replies: Array<{ messageId: string; createdAt: number }> = [];
  for (const batch of keyBatches(rowids)) {
    const rows = await resolveClient().query<{ messageId: string; createdAt: number }>(
      `
    SELECT m.id AS messageId, m.created_at AS createdAt
      FROM json_each(?) hit
      CROSS JOIN messages m ON m.rowid = hit.value
      CROSS JOIN sessions s ON s.id = m.session_id
     WHERE ${MULTI_BLOCK_REPLY_SQL}
       AND ${filter.clause}`,
      [JSON.stringify(batch), ...MULTI_BLOCK_REPLY_PARAMS, ...filter.params],
    );
    replies.push(...rows);
  }
  return replies
    .sort((a, b) => b.createdAt - a.createdAt || (a.messageId < b.messageId ? 1 : -1))
    .slice(0, limit)
    .map((reply) => reply.messageId);
}

export function readCloudReplies<Row>(
  client: DbClient,
  messageIds: readonly string[],
  select: string,
  selectParams: readonly unknown[],
  filter: CloudHistoryFilter,
): Promise<Row[]> {
  return client.query<Row>(
    `
    SELECT ${select}
      FROM json_each(?) hit
      CROSS JOIN messages m ON m.id = hit.value
      CROSS JOIN sessions s ON s.id = m.session_id
     WHERE ${MULTI_BLOCK_REPLY_SQL}
       AND ${filter.clause}
     ORDER BY hit.key`,
    [...selectParams, JSON.stringify(messageIds), ...MULTI_BLOCK_REPLY_PARAMS, ...filter.params],
  );
}
