import Database from 'better-sqlite3';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { tx } from '../worker/opHandlers/tx.js';
import type { GatewayVideoBillingProjection } from '../../usage/gatewayVideoSettlementHeader.js';

describe('media spend transaction', () => {
  let db: Database.Database;
  beforeEach(() => {
    db = new Database(':memory:');
    db.exec(`
      CREATE TABLE daily_spend (
        day TEXT, cost_amount REAL DEFAULT 0, cost_currency TEXT, updated_at INTEGER, cost_is_approximate INTEGER DEFAULT 0,
        PRIMARY KEY(day, cost_currency));
      CREATE TABLE daily_model_usage (
        day TEXT, agent_kind TEXT, model TEXT, cost_amount REAL DEFAULT 0,
        cost_currency TEXT, updated_at INTEGER, input_tokens INTEGER DEFAULT 0,
        output_tokens INTEGER DEFAULT 0, cache_read_tokens INTEGER DEFAULT 0,
        cache_create_tokens INTEGER DEFAULT 0, cost_is_approximate INTEGER DEFAULT 0,
        PRIMARY KEY(day, agent_kind, model, cost_currency));
      CREATE TABLE sessions (
        id TEXT PRIMARY KEY, total_cost_usd REAL DEFAULT 0, total_cost_usd_is_approximate INTEGER DEFAULT 0, total_cost_amount REAL DEFAULT 0,
        total_cost_currency TEXT, total_cost_is_approximate INTEGER DEFAULT 0);
      CREATE TABLE messages (session_id TEXT, client_id TEXT, role TEXT, agent_meta TEXT);
      CREATE TABLE schedule_runs (id TEXT PRIMARY KEY, cost_amount REAL DEFAULT 0,
        cost_currency TEXT, cost_is_approximate INTEGER DEFAULT 0, cost_attribution TEXT DEFAULT 'unavailable');
      INSERT INTO sessions(id, total_cost_usd, total_cost_amount, total_cost_currency)
        VALUES ('session-1', 2, 3, 'USD');
    `);
    db.exec(readFileSync(new URL('../../../../drizzle/0178_video_settlements.sql', import.meta.url), 'utf8'));
  });
  afterEach(() => db.close());

  const spend = (currency: 'USD' | 'CNY' = 'USD', sessionId?: string) =>
    tx(db, {
      name: 'usage.recordMediaSpend',
      args: { day: '2026-10-15', model: 'image-model', amount: 0.75, currency, sessionId, now: 1 },
    });

  it('adds costs to day, model and task without changing chat tokens or historical USD', () => {
    expect(spend('USD', 'session-1')).toEqual({
      legacyUsd: 2,
      usdApproximate: 0,
      amount: 3.75,
      currency: 'USD',
      approximate: 0,
    });
    spend('USD', 'session-1');
    expect(db.prepare('SELECT cost_amount FROM daily_spend').get()).toEqual({ cost_amount: 1.5 });
    expect(
      db
        .prepare(
          'SELECT agent_kind, cost_amount, input_tokens, output_tokens FROM daily_model_usage',
        )
        .get(),
    ).toEqual({ agent_kind: 'media', cost_amount: 1.5, input_tokens: 0, output_tokens: 0 });
    expect(db.prepare('SELECT total_cost_usd, total_cost_amount FROM sessions').get()).toEqual({
      total_cost_usd: 2,
      total_cost_amount: 4.5,
    });
  });

  it('keeps separate currency rows and follows the existing task currency rollover', () => {
    spend('USD', 'session-1');
    db.prepare('UPDATE sessions SET total_cost_is_approximate = 1').run();
    expect(spend('CNY', 'session-1')).toEqual({
      legacyUsd: 5.75,
      usdApproximate: 1,
      amount: 0.75,
      currency: 'CNY',
      approximate: 0,
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 2 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_model_usage').get()).toEqual({ n: 2 });
  });

  it('keeps unassociated media in day and model totals', () => {
    expect(spend()).toBeNull();
    expect(db.prepare('SELECT cost_amount FROM daily_spend').get()).toEqual({ cost_amount: 0.75 });
    expect(db.prepare('SELECT total_cost_amount FROM sessions').get()).toEqual({
      total_cost_amount: 3,
    });
  });

  it.each(['unavailable', 'exact', 'direct', 'mixed'])(
    'persists the original user ledger and respects %s run snapshots',
    (attribution) => {
      const origin = { kind: 'scheduler', runId: 'run-1', scheduleId: 'schedule-1' };
      db.prepare(`INSERT INTO messages VALUES ('session-1', 'user-1', 'user', ?)`).run(
        JSON.stringify({ origin, model: 'keep-model' }),
      );
      db.prepare(
        `INSERT INTO schedule_runs(id, cost_amount, cost_attribution) VALUES ('run-1', 1, ?)`,
      ).run(attribution);
      const record = () =>
        tx(db, {
          name: 'usage.recordMediaSpend',
          args: {
            day: '2026-10-15',
            model: 'image',
            amount: 0.75,
            currency: 'USD',
            sessionId: 'session-1',
            userClientId: 'user-1',
            now: 1,
          },
        });
      record();
      record();
      const meta = JSON.parse(
        (db.prepare('SELECT agent_meta FROM messages').get() as { agent_meta: string }).agent_meta,
      );
      expect(meta).toEqual({
        origin,
        model: 'keep-model',
        mediaCosts: [{ amount: 1.5, currency: 'USD', approximate: false, kind: 'actual-cost' }],
        mediaCostDetails: [{ model: 'image', category: 'additional', providerId: 'xd', billingSource: 'cindy-ai',
          money: { amount: 1.5, currency: 'USD', approximate: false, kind: 'actual-cost' } }],
      });
      expect(db.prepare('SELECT cost_amount, cost_attribution FROM schedule_runs').get()).toEqual({
        cost_amount: attribution === 'direct' ? 1 : 2.5,
        cost_attribution: ['direct', 'mixed'].includes(attribution) ? attribution : 'exact',
      });
    },
  );

  it('rolls back daily and task amounts if saving the user ledger fails', () => {
    db.exec(`INSERT INTO messages VALUES ('session-1', 'user-1', 'user', '{}');
      CREATE TRIGGER reject_user_cost BEFORE UPDATE ON messages
      BEGIN SELECT RAISE(ABORT, 'message write failed'); END;`);
    expect(() =>
      tx(db, {
        name: 'usage.recordMediaSpend',
        args: {
          day: '2026-10-15',
          model: 'image',
          amount: 1,
          currency: 'USD',
          sessionId: 'session-1',
          userClientId: 'user-1',
          now: 1,
        },
      }),
    ).toThrow('message write failed');
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT total_cost_amount FROM sessions').get()).toEqual({
      total_cost_amount: 3,
    });
  });

  const binding = { owner: 'synthetic-owner', taskId: 'video-task', gatewayOrigin: 'https://gateway.example',
    pollPath: '/v1/videos/video-task', model: 'video', sessionId: 'session-1', userClientId: 'user-1', createdAt: 1 };
  const pending = { mode: 'final', settlement: { ref: 'fixture-ref', state: 'pending', currency: 'USD' } } as const;
  const complete = { mode: 'final', settlement: { ...pending.settlement, state: 'complete',
    chargedAmount: '0.1234567890123456789', settlementId: 'fixture-id', outcome: 'succeeded' } } as const;
  const video = (incoming: GatewayVideoBillingProjection, allowRegistration = false, owner = binding.owner) =>
    tx(db, { name: 'usage.writeVideoSettlement', args: { binding: { ...binding, owner }, incoming, allowRegistration,
      observedAt: 20, nextCheckAt: 30020, day: '2026-10-15' } });

  it('writes final amount and fee aggregates in one transaction without charging pending or duplicates', () => {
    db.exec(`INSERT INTO messages VALUES ('session-1', 'user-1', 'user', '{}')`);
    expect(video(pending, true)).toMatchObject({ kind: 'pending' });
    expect(db.prepare("SELECT json_extract(agent_meta, '$.videoSettlements') AS value FROM messages").get()).toEqual({ value: JSON.stringify([{model:'video',state:'pending',currency:'USD',chargedAmount:null}]) });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
    expect(video(complete)).toMatchObject({ kind: 'settled' });
    expect(video(pending)).toEqual({ kind: 'ignore' });
    expect(video(complete)).toEqual({ kind: 'ignore' });
    expect(db.prepare('SELECT state, charged_amount FROM video_settlements').get()).toEqual({
      state: 'complete', charged_amount: '0.1234567890123456789',
    });
    expect(db.prepare("SELECT json_extract(agent_meta, '$.videoSettlements') AS value FROM messages").get()).toEqual({ value: JSON.stringify([{model:'video',state:'complete',currency:'USD',chargedAmount:'0.1234567890123456789'}]) });
    expect(db.prepare('SELECT cost_amount FROM daily_spend').get()).toEqual({ cost_amount: Number('0.1234567890123456789') });
    expect(db.prepare('SELECT cost_amount FROM daily_model_usage').get()).toEqual({ cost_amount: Number('0.1234567890123456789') });
  });

  it('rejects a conflicting account before changing the pending row or any aggregate', () => {
    video(pending, true);
    expect(video(complete, false, 'other-owner')).toEqual({ kind: 'conflict', reason: 'owner' });
    expect(db.prepare('SELECT owner, state FROM video_settlements').get()).toEqual({
      owner: binding.owner, state: 'pending',
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
  });

  it('does not charge final headers for a task that was never registered on this client', () => {
    expect(video(complete)).toEqual({ kind: 'ignore' });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
  });

  it('persists a confirmed zero as a completed receipt instead of leaving it pending', () => {
    db.exec(`INSERT INTO messages VALUES ('session-1', 'user-1', 'user', '{}')`);
    video(pending, true);
    expect(video({ mode: 'final', settlement: { ...complete.settlement, chargedAmount: '0', outcome: 'timeout' } }))
      .toMatchObject({ kind: 'settled' });
    expect(db.prepare('SELECT state, charged_amount, outcome FROM video_settlements').get()).toEqual({
      state: 'complete', charged_amount: '0', outcome: 'timeout',
    });
    expect(db.prepare("SELECT json_extract(agent_meta, '$.videoSettlements') AS value FROM messages").get()).toEqual({ value: JSON.stringify([{model:'video',state:'complete',currency:'USD',chargedAmount:'0'}]) });
    expect(db.prepare('SELECT total_cost_amount FROM sessions').get()).toEqual({ total_cost_amount: 3 });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
  });

  it('rolls back the exact complete receipt if projecting the charge fails, then can retry it', () => {
    video(pending, true);
    db.exec(`CREATE TRIGGER reject_video_cost BEFORE INSERT ON daily_model_usage
      BEGIN SELECT RAISE(ABORT, 'projection failed'); END;`);
    expect(() => video(complete)).toThrow('projection failed');
    expect(db.prepare('SELECT state, charged_amount FROM video_settlements').get()).toEqual({
      state: 'pending', charged_amount: null,
    });
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
    db.exec('DROP TRIGGER reject_video_cost');
    expect(video(complete)).toMatchObject({ kind: 'settled' });
  });

  it('rolls all aggregates back if a later write fails', () => {
    db.exec(`CREATE TRIGGER reject_media_cost BEFORE INSERT ON daily_model_usage
      BEGIN SELECT RAISE(ABORT, 'model write failed'); END;`);
    expect(() => spend('USD', 'session-1')).toThrow('model write failed');
    expect(db.prepare('SELECT COUNT(*) AS n FROM daily_spend').get()).toEqual({ n: 0 });
    expect(db.prepare('SELECT total_cost_amount FROM sessions').get()).toEqual({
      total_cost_amount: 3,
    });
  });
});

it('records estimated tool spend through the transaction with approximation preserved', () => {
  const db = new Database(':memory:');
  try {
    db.exec(`CREATE TABLE daily_spend(day TEXT, cost_amount REAL, cost_currency TEXT, updated_at INTEGER, cost_is_approximate INTEGER DEFAULT 0, PRIMARY KEY(day,cost_currency));
      CREATE TABLE daily_model_usage(day TEXT, agent_kind TEXT, model TEXT, cost_amount REAL, cost_currency TEXT, updated_at INTEGER, cost_is_approximate INTEGER DEFAULT 0, PRIMARY KEY(day,agent_kind,model,cost_currency));`);
    tx(db, { name: 'usage.recordMediaSpend', args: { day: '2026-11-15', model: 'example-reranker', amount: 0.1, currency: 'CNY', approximate: true, now: 1 } });
    expect(db.prepare('SELECT cost_amount, cost_is_approximate FROM daily_spend').get()).toEqual({ cost_amount: 0.1, cost_is_approximate: 1 });
  } finally { db.close(); }
});
