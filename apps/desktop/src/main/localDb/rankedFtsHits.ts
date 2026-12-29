import type { DbClient } from './client/DbClient.js';

export const MAX_RANKED_HITS_PER_READ = 500;

const RANKED_ROWIDS_SQL = `
    SELECT json_group_array(messages_fts.rowid ORDER BY messages_fts.rank, messages_fts.rowid) AS rowids
      FROM messages_fts
     WHERE messages_fts MATCH ?
       AND messages_fts.rank MATCH 'bm25()'`;

export interface RankedFtsQuery {
  match: string;
  select: string;
  selectParams: readonly unknown[];
  where: string;
  whereParams: readonly unknown[];
  firstReadSize: number;
}

export function createRankedFtsReader<Row>(
  resolveClient: () => DbClient,
  query: RankedFtsQuery,
): (offset: number, count: number) => Promise<Row[]> {
  const readSql = `
    SELECT ${query.select},
           hit.key AS hitIndex
      FROM json_each(?) hit
      CROSS JOIN messages_fts ranked ON ranked.rowid = hit.value
      CROSS JOIN sessions s ON s.id = ranked.session_id
      CROSS JOIN messages m ON m.id = ranked.message_id AND m.session_id = s.id
      CROSS JOIN messages_fts live ON live.rowid = hit.value
     WHERE ${query.where}
       AND live.messages_fts MATCH ?
     ORDER BY hit.key
     LIMIT ?`;
  const accepted: Row[] = [];
  let rankedRowids: number[] | null = null;
  let cursor = 0;
  let readSize = Math.min(query.firstReadSize, MAX_RANKED_HITS_PER_READ);

  return async (offset, count) => {
    const target = offset + count;
    if (!rankedRowids) {
      const [result] = await resolveClient().query<{ rowids: string }>(RANKED_ROWIDS_SQL, [query.match]);
      rankedRowids = result ? (JSON.parse(result.rowids) as number[]) : [];
    }
    while (accepted.length < target && cursor < rankedRowids.length) {
      const batch = rankedRowids.slice(cursor, cursor + readSize);
      const wanted = target - accepted.length;
      const rows = await resolveClient().query<Row & { hitIndex: number }>(readSql, [
        ...query.selectParams,
        JSON.stringify(batch),
        ...query.whereParams,
        query.match,
        wanted,
      ]);
      accepted.push(...rows);
      cursor += rows.length === wanted ? rows[rows.length - 1]!.hitIndex + 1 : batch.length;
      readSize = Math.min(readSize * 2, MAX_RANKED_HITS_PER_READ);
    }
    return accepted.slice(offset, target);
  };
}
