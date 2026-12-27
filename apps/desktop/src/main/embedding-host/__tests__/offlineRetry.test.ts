import { it, expect, vi } from 'vitest';
import Database from 'better-sqlite3';
import { EmbeddingClient } from '@cindy/embedding-client';
import { EmbeddingWorker } from '../EmbeddingWorker';
import {
  clearProviders,
  registerProvider,
  isProviderSuspended,
} from '../providers';
import { tx } from '../../localDb/worker/opHandlers/tx';
it.each(['healthy', 'offline', 'recovered', 'invalid', 'count', 'denied'])(
  'embedding queue after %s',
  async (mode) => {
    vi.useFakeTimers();
    vi.setSystemTime(0);
    const sql = new Database(':memory:');
    sql.exec(
      "CREATE TABLE embedding_jobs(source,source_id,chunk_index,model_id,vec_table,status,attempts,scheduled_at,last_error); INSERT INTO embedding_jobs VALUES ('chat','m',0,'voyage/voyage-4','chat_messages_vec_v1','pending',0,0,null)",
    );
    const calls: number[] = [];
    const client = new EmbeddingClient({
      baseUrl: 'https://fixture.invalid',
      getApiKey: () => 'fake',
      fetchImpl: async () => {
        calls.push(Date.now() / 1000);
        if (mode === 'invalid') return Response.json({}, { status: 400 });
        if (mode === 'denied') return Response.json({}, { status: 403 });
        if (mode === 'count') return Response.json({ data: [] });
        if (mode === 'offline' || (mode === 'recovered' && Date.now() < 480000))
          throw new TypeError('offline');
        return Response.json({
          model: 'voyage/voyage-4',
          data: [{ index: 0, embedding: [0, 1] }],
        });
      },
    });
    const db = {
      query: async (s: string, p: unknown[]) => sql.prepare(s).all(...p),
      tx: async (name: string, args: unknown) => {
        if (name === 'embedding.commit')
          return sql.exec("UPDATE embedding_jobs SET status='done'");
        return tx(sql, { name, args });
      },
    };
    registerProvider({
      source: 'chat',
      getTextsForJobs: async (jobs) =>
        jobs.map((j) => ({ rowid: j.rowid, text: 'chat message' })),
    });
    const w = new EmbeddingWorker({
      getDbClient: () => db as never,
      getClient: () => client,
      isVecAvailable: () => true,
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } as never,
    });
    try {
      w.start();
      await vi.advanceTimersByTimeAsync(1200000);
      const row = sql
        .prepare('SELECT status,attempts FROM embedding_jobs')
        .get();
      if (mode === 'invalid' || mode === 'count' || mode === 'denied') {
        expect(row).toMatchObject({ status: 'failed' });
        if (mode === 'invalid') expect(isProviderSuspended('chat')).toBe(true);
      } else {
        expect(row).toMatchObject({
          status: mode === 'offline' ? 'pending' : 'done',
          attempts: 0,
        });
        if (mode === 'offline') {
          expect(calls.length).toBeGreaterThan(3);
          expect(calls.length).toBeLessThan(100);
        }
      }
    } finally {
      await w.stop();
      clearProviders();
      sql.close();
      vi.useRealTimers();
    }
  },
);
