import {
  CONTINUE_AFTER_APP_EXIT_PROMPT,
  CONTINUE_AFTER_ERROR_PROMPT,
  UI_ACTION_TRIGGER_PREFIX,
} from '@cindy/maker-shared/synthetic-trigger';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, describe, expect, it, vi } from 'vitest';
import * as schema from '../../localDb/schema.js';
import { readTurnReplyArtifacts, readTurnImageUrls } from '../turnImages.js';

const HASH = (c: string) => `cindy-media://blobs/${c.repeat(64)}.png`;

describe('readTurnImageUrls', () => {
  let orm: ReturnType<typeof drizzle<typeof schema>>;
  let raw: Database.Database | null = null;
  afterEach(() => {
    raw?.close();
    raw = null;
  });

  function setup() {
    raw = new Database(':memory:');
    raw.exec(`CREATE TABLE messages (id TEXT PRIMARY KEY, client_id TEXT NOT NULL, session_id TEXT NOT NULL, role TEXT NOT NULL,
      content TEXT NOT NULL, tool_use_id TEXT, agent_meta TEXT, created_at INTEGER NOT NULL, rewind_at INTEGER);`);
    const db = raw;
    orm = drizzle(db, { schema });
    const insert = db.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    return (id: string, role: string, content: string, at: number, meta: unknown = null) =>
      insert.run(id, `c-${id}`, 's1', role, content, meta ? JSON.stringify(meta) : null, at);
  }

  it('accepts only matching delivery results from this turn, including JSON-encoded strings', async () => {
    const add = setup();
    add('user', 'user', JSON.stringify({ text: 'files' }), 100);
    const url = (key: string) => 'xdt-file://local/?path=%2Fwork%2F' + key + '.pdf';
    for (const [index, key] of ['previous', 'plugin', 'private', 'sub', 'claude-sub-call', 'claude-sub-result', 'plain-parent', 'failed', 'orphan', 'ok', 'string'].entries()) {
      const at = 93 + index * 10;
      const name = key === 'plugin' ? 'mcp:other:deliver_files' : 'mcp:cindy:deliver_files';
      const meta = key === 'private' ? { botPrivateReply: true } : key === 'sub' ? { parentToolUseId: 'x' }
        : key === 'claude-sub-call' ? { parentUuid: 'toolu_parent' } : key === 'plain-parent' ? { parentUuid: '8f2d6c1e-0000-4000-8000-000000000000' } : null;
      if (key !== 'orphan') add('use-' + key, 'tool_use', JSON.stringify({ toolName: name }), at, meta);
      const result = JSON.stringify({ ok: key !== 'failed', xdt_delivered_files: [{ url: url(key) }] });
      add('result-' + key, 'tool_result', key === 'string' ? JSON.stringify(result) : result, at + 1,
        key === 'claude-sub-result' ? { parentUuid: 'toolu_parent' } : null);
      raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run(key, 'use-' + key, 'result-' + key);
    }
    const turn = await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 260 });
    expect(turn.files).toEqual([url('plain-parent'), url('ok'), url('string')]);
  });

  it('keeps scanning past the first page of matching receipts', async () => {
    const add = setup();
    add('user', 'user', JSON.stringify({ text: 'files' }), 100);
    for (let i = 0; i < 120; i += 1) {
      const key = 'n' + i;
      add('use-' + key, 'tool_use', JSON.stringify({ toolName: i < 119 ? 'mcp:cindy:ghost_call' : 'mcp:cindy:deliver_files' }), 101 + i * 2);
      add('result-' + key, 'tool_result', JSON.stringify({ ok: true, note: 'xdt_delivered_files', ...(i === 119 ? { xdt_delivered_files: [{ url: 'xdt-file://local/?path=%2Fwork%2Flast.pdf' }] } : {}) }), 102 + i * 2);
      raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run(key, 'use-' + key, 'result-' + key);
    }
    const turn = await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 500 });
    expect(turn.files).toEqual(['xdt-file://local/?path=%2Fwork%2Flast.pdf']);
  });

  it('still finds deliveries when the only earlier input is a direct-room row the mirror excludes', async () => {
    const add = setup();
    add('direct', 'user', JSON.stringify({ text: '发给我' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:1', 'direct');
    const url = 'xdt-file://local/?path=%2Fwork%2Fdirect.pdf';
    add('use-direct', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-direct', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('direct', 'use-direct', 'result-direct');
    add('note', 'assistant', JSON.stringify({ text: '处理中' }), 115, { assistantPhase: 'commentary' });
    add('sub', 'assistant', JSON.stringify({ text: '子任务' }), 116, { parentToolUseId: 'toolu_9' });
    add('final', 'assistant', JSON.stringify({ text: '好了' }), 120);
    const turn = await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 120 });
    expect(turn.files).toEqual([url]);
  });

  it('starts the turn at the previous row the room also gets, not at a progress note or sub-agent row', async () => {
    const add = setup();
    add('u1', 'user', JSON.stringify({ text: '画一张图' }), 100);
    add('t1', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 110);
    add('a1', 'assistant', JSON.stringify({ text: '正在处理' }), 120, { assistantPhase: 'commentary' });
    add('a2', 'assistant', JSON.stringify({ text: '子任务输出' }), 125, { parentToolUseId: 'toolu_1' });
    add('a3', 'assistant', JSON.stringify({ text: '画好了' }), 130);
    add('u0', 'user', JSON.stringify({ text: '更早' }), 10);
    add('t0', 'tool_result', JSON.stringify({ xdt_image_url: HASH('z') }), 20);
    expect(await readTurnImageUrls(orm, 's1', { id: 'a3', createdAt: 130 })).toEqual([HASH('a')]);
    add('a4', 'assistant', JSON.stringify({ text: '再来' }), 200);
    expect(await readTurnImageUrls(orm, 's1', { id: 'a4', createdAt: 200 })).toEqual([]);
  });

  it('bounds deliveries and images to the newer direct-room turn after an interrupted turn', async () => {
    const add = setup();
    const oldUrl = 'xdt-file://local/?path=%2Fwork%2Fold.pdf';
    const newUrl = 'xdt-file://local/?path=%2Fwork%2Fnew.pdf';
    add('u1', 'user', JSON.stringify({ text: '第一轮' }), 10);
    add('use-old', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 20);
    add('result-old', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: oldUrl }] }), 21);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('old', 'use-old', 'result-old');
    add('img-old', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 22);
    add('note-old', 'assistant', JSON.stringify({ text: '中断前进度' }), 25, { assistantPhase: 'commentary' });
    add('fail-old', 'assistant', JSON.stringify({ text: '失败尝试' }), 26, { failedSamplingAttempt: { attempt: 1 } });

    add('direct-empty', 'user', JSON.stringify({ text: '纯文本回复即可' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-1:m1', 'direct-empty');
    add('reply-empty', 'assistant', JSON.stringify({ text: '收到' }), 120);
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-empty', createdAt: 120 })).toEqual({
      images: [],
      files: [],
    });

    add('direct-next', 'user', JSON.stringify({ text: '再发新文件' }), 200);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-2:m2', 'direct-next');
    add('use-new', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 210);
    add('result-new', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: newUrl }] }), 211);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('new', 'use-new', 'result-new');
    add('img-new', 'tool_result', JSON.stringify({ xdt_image_url: HASH('b') }), 212);
    add('reply-new', 'assistant', JSON.stringify({ text: '已发新文件' }), 220);
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-new', createdAt: 220 })).toEqual({
      images: [HASH('b')],
      files: [newUrl],
    });
  });

  it('does not starve current direct-room turn images behind 50 earlier interrupted tool results', async () => {
    const add = setup();
    add('direct-1', 'user', JSON.stringify({ text: '中断轮' }), 10);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-1:m1', 'direct-1');
    for (let i = 0; i < 50; i += 1) {
      add(`old-tr-${i}`, 'tool_result', JSON.stringify(i === 0 ? { xdt_image_url: HASH('a') } : { ok: true }), 20 + i);
    }
    add('direct-2', 'user', JSON.stringify({ text: '新一轮' }), 200);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-2:m2', 'direct-2');
    const url = 'xdt-file://local/?path=%2Fwork%2Ffresh.pdf';
    add('use-fresh', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 210);
    add('result-fresh', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] }), 211);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('fresh', 'use-fresh', 'result-fresh');
    add('img-fresh', 'tool_result', JSON.stringify({ xdt_image_url: HASH('c') }), 212);
    add('reply-2', 'assistant', JSON.stringify({ text: '完成' }), 220);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-2', createdAt: 220 })).toEqual({
      images: [HASH('c')],
      files: [url],
    });
  });

  it('bounds prior interrupted artifacts at imported cloud-history and scheduled-continuation rows', async () => {
    const add = setup();
    const oldUrl = 'xdt-file://local/?path=%2Fwork%2Fold-hist.pdf';
    add('u1', 'user', JSON.stringify({ text: '旧任务' }), 10);
    add('use-old', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 20);
    add('result-old', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: oldUrl }] }), 21);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('old-hist', 'use-old', 'result-old');
    add('img-old', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 22);

    add('hist-user', 'user', JSON.stringify({ text: '云端历史输入' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('cloud-history:m1', 'hist-user');
    add('reply-after-hist', 'assistant', JSON.stringify({ text: '回复' }), 120);
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-after-hist', createdAt: 120 })).toEqual({
      images: [],
      files: [],
    });

    const oldSchedUrl = 'xdt-file://local/?path=%2Fwork%2Fold-sched.pdf';
    add('use-old2', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 130);
    add('result-old2', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: oldSchedUrl }] }), 131);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('old-sched', 'use-old2', 'result-old2');
    add('img-old2', 'tool_result', JSON.stringify({ xdt_image_url: HASH('d') }), 132);
    add('sched-user', 'user', JSON.stringify({ text: `${UI_ACTION_TRIGGER_PREFIX} 定时巡检开始` }), 200, {
      origin: { kind: 'scheduler', scheduleId: 'sched-0', runId: 'run-0' },
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('reply-after-sched', 'assistant', JSON.stringify({ text: '定时汇报' }), 220);
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-after-sched', createdAt: 220 })).toEqual({
      images: [],
      files: [],
    });
  });

  it('preserves direct-room turn artifacts across mid-turn hidden continuation user rows', async () => {
    const add = setup();
    const url = 'xdt-file://local/?path=%2Fwork%2Fresumed.pdf';
    add('direct', 'user', JSON.stringify({ text: '生成报告' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-1:m1', 'direct');
    add('use-resumed', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-resumed', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('resumed', 'use-resumed', 'result-resumed');
    add('img-resumed', 'tool_result', JSON.stringify({ xdt_image_url: HASH('e') }), 112);
    add('failed-attempt', 'assistant', JSON.stringify({ text: '中断' }), 115, { failedSamplingAttempt: { attempt: 1 } });
    add('auto-resume', 'user', JSON.stringify({ text: '继续' }), 120, { autoResume: true });
    add('coord', 'user', JSON.stringify({ text: '协作同步' }), 122, { botTaskCoordination: { kind: 'sync' } });
    add('delegated', 'user', JSON.stringify({ text: '续接' }), 124, {
      autoReviewUserText: { kind: 'delegated-continuation', interrupted: true },
    });
    add('final', 'assistant', JSON.stringify({ text: '已完成' }), 130);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 130 })).toEqual({
      images: [HASH('e')],
      files: [url],
    });
  });

  it('preserves artifacts across same-turn direct-room steer and bounds independent delegated turns', async () => {
    const add = setup();
    const steerUrl = 'xdt-file://local/?path=%2Fwork%2Fsteer.pdf';
    add('direct-1', 'user', JSON.stringify({ text: '先画图再交付' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-1:m1', 'direct-1');
    add('use-steer', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-steer', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: steerUrl }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('steer', 'use-steer', 'result-steer');
    add('img-steer', 'tool_result', JSON.stringify({ xdt_image_url: HASH('b') }), 112);
    add('direct-steer', 'user', JSON.stringify({ text: '顺便加一句总结' }), 115, { delivery: 'steer' });
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-1:m2', 'direct-steer');
    add('delegated-steer', 'user', JSON.stringify({ text: '插件同回合插话' }), 116, {
      delivery: 'steer',
      autoReviewUserText: { kind: 'delegated-continuation' },
      sourcePlugin: { pluginId: 'mcp-app:demo' },
    });
    add('imported-report', 'assistant', JSON.stringify({ text: '异步私密汇报' }), 117);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('cloud-history:report-1', 'imported-report');
    add('reply-steer', 'assistant', JSON.stringify({ text: '已总结' }), 120);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-steer', createdAt: 120 })).toEqual({
      images: [HASH('b')],
      files: [steerUrl],
    });

    const staleUrl = 'xdt-file://local/?path=%2Fwork%2Fstale-delegated.pdf';
    add('direct-2', 'user', JSON.stringify({ text: '中断任务' }), 200);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-2:m1', 'direct-2');
    add('use-stale', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 210);
    add('result-stale', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: staleUrl }] }), 211);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('stale-del', 'use-stale', 'result-stale');
    add('img-stale', 'tool_result', JSON.stringify({ xdt_image_url: HASH('c') }), 212);
    add('app-turn', 'user', JSON.stringify({ text: '插件新回合' }), 220, {
      delivery: 'turn',
      autoReviewUserText: { kind: 'delegated-continuation' },
      sourcePlugin: { pluginId: 'mcp-app:demo' },
    });
    add('reply-app', 'assistant', JSON.stringify({ text: '插件回复' }), 230);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-app', createdAt: 230 })).toEqual({
      images: [],
      files: [],
    });
  });

  it('preserves scheduled turn artifacts across a scheduled auto-resume carrying combined metadata', async () => {
    const add = setup();
    const priorUrl = 'xdt-file://local/?path=%2Fwork%2Fprior-interrupted.pdf';
    const schedUrl = 'xdt-file://local/?path=%2Fwork%2Fscheduled-report.pdf';
    add('u0', 'user', JSON.stringify({ text: '旧中断轮' }), 10);
    add('use-prior', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 20);
    add('result-prior', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: priorUrl }] }), 21);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('prior', 'use-prior', 'result-prior');
    add('img-prior', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 22);

    const origin = { kind: 'scheduler', scheduleId: 'sched-1', runId: 'run-1' };
    add('sched-start', 'user', JSON.stringify({ text: '定时生成周报' }), 100, {
      origin,
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('use-sched', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-sched', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: schedUrl }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('sched', 'use-sched', 'result-sched');
    add('img-sched', 'tool_result', JSON.stringify({ xdt_image_url: HASH('b') }), 112);
    add('sched-fail', 'assistant', JSON.stringify({ text: '中断' }), 115, { failedSamplingAttempt: { attempt: 1 } });
    add('sched-retry', 'user', JSON.stringify({ text: '继续' }), 120, {
      origin,
      autoResume: true,
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('sched-final', 'assistant', JSON.stringify({ text: '周报已发送' }), 130);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'sched-final', createdAt: 130 })).toEqual({
      images: [HASH('b')],
      files: [schedUrl],
    });

    add('sched-next', 'user', JSON.stringify({ text: '下一次定时检查' }), 200, {
      origin: { kind: 'scheduler', scheduleId: 'sched-1', runId: 'run-2' },
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('sched-next-final', 'assistant', JSON.stringify({ text: '无异常' }), 220);
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'sched-next-final', createdAt: 220 })).toEqual({
      images: [],
      files: [],
    });
  });

  it('preserves scheduled turn artifacts across a manual continuation after app exit without autoResume', async () => {
    const add = setup();
    const schedUrl = 'xdt-file://local/?path=%2Fwork%2Fscheduled-manual.pdf';
    const origin = { kind: 'scheduler', scheduleId: 'sched-2', runId: 'run-manual' };
    add('sched-start', 'user', JSON.stringify({ text: '定时生成月报' }), 100, {
      origin,
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('use-sched', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-sched', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: schedUrl }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('sched-manual', 'use-sched', 'result-sched');
    add('img-sched', 'tool_result', JSON.stringify({ xdt_image_url: HASH('c') }), 112);
    add('manual-continue', 'user', JSON.stringify({ text: CONTINUE_AFTER_APP_EXIT_PROMPT }), 120, {
      origin,
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('sched-final', 'assistant', JSON.stringify({ text: '月报已完成' }), 130);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'sched-final', createdAt: 130 })).toEqual({
      images: [HASH('c')],
      files: [schedUrl],
    });

    const restartUrl = 'xdt-file://local/?path=%2Fwork%2Fscheduled-restart.pdf';
    add('sched-restart-start', 'user', JSON.stringify({ text: '定时巡检' }), 200, {
      origin: { kind: 'scheduler', scheduleId: 'sched-2', runId: 'run-restart' },
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('use-restart', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 210);
    add('result-restart', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: restartUrl }] }), 211);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('sched-restart', 'use-restart', 'result-restart');
    add('img-restart', 'tool_result', JSON.stringify({ xdt_image_url: HASH('f') }), 212);
    add('restart-continue', 'user', JSON.stringify({ text: `${CONTINUE_AFTER_ERROR_PROMPT}\n\n[Host recovery] provider restarted` }), 220, {
      origin: { kind: 'scheduler', scheduleId: 'sched-2', runId: 'run-restart' },
      autoReviewUserText: { kind: 'scheduled-continuation' },
    });
    add('sched-restart-final', 'assistant', JSON.stringify({ text: '巡检完成' }), 230);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'sched-restart-final', createdAt: 230 })).toEqual({
      images: [HASH('f')],
      files: [restartUrl],
    });
  });

  it('does not duplicate artifacts across multiple replies in the same direct-room turn or same millisecond', async () => {
    const add = setup();
    const firstUrl = 'xdt-file://local/?path=%2Fwork%2Ffirst.pdf';
    const secondUrl = 'xdt-file://local/?path=%2Fwork%2Fsecond.pdf';
    add('direct', 'user', JSON.stringify({ text: '分两步发' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-1:m1', 'direct');
    add('use-first', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-first', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: firstUrl }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('first', 'use-first', 'result-first');
    add('img-first', 'tool_result', JSON.stringify({ xdt_image_url: HASH('f') }), 112);
    add('a1', 'assistant', JSON.stringify({ text: '第一段' }), 120);
    add('a2', 'assistant', JSON.stringify({ text: '同毫秒第二段' }), 120);
    add('use-second', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 130);
    add('result-second', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: secondUrl }] }), 131);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('second', 'use-second', 'result-second');
    add('a3', 'assistant', JSON.stringify({ text: '第三段' }), 140);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'a1', createdAt: 120 })).toEqual({
      images: [HASH('f')],
      files: [firstUrl],
    });
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'a2', createdAt: 120 })).toEqual({
      images: [],
      files: [],
    });
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'a3', createdAt: 140 })).toEqual({
      images: [],
      files: [secondUrl],
    });
  });

  it('uses insertion order for same-millisecond boundaries even when later IDs sort lexicographically earlier', async () => {
    const add = setup();
    const url = 'xdt-file://local/?path=%2Fwork%2Fsame-ms.pdf';
    add('u1', 'user', JSON.stringify({ text: '画图并交付' }), 100);
    add('use-1', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 110);
    add('result-1', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url }] }), 111);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('same-ms', 'use-1', 'result-1');
    add('img-1', 'tool_result', JSON.stringify({ xdt_image_url: HASH('b') }), 112);
    add('z-reply', 'assistant', JSON.stringify({ text: '好了' }), 120);
    add('m-reply-2', 'assistant', JSON.stringify({ text: '补充一句' }), 120);
    add('a-next-direct', 'user', JSON.stringify({ text: '下一轮' }), 120);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-2:m2', 'a-next-direct');
    add('b-next-reply', 'assistant', JSON.stringify({ text: '收到' }), 130);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'z-reply', createdAt: 120 })).toEqual({
      images: [HASH('b')],
      files: [url],
    });
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'm-reply-2', createdAt: 120 })).toEqual({
      images: [],
      files: [],
    });
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'b-next-reply', createdAt: 130 })).toEqual({
      images: [],
      files: [],
    });
  });

  it('attributes same-millisecond tool artifacts by insertion order across inputs and replies', async () => {
    const add = setup();
    const firstUrl = 'xdt-file://local/?path=%2Fwork%2Fsame-ms-1.pdf';
    const secondUrl = 'xdt-file://local/?path=%2Fwork%2Fsame-ms-2.pdf';
    add('direct-same', 'user', JSON.stringify({ text: '立刻处理' }), 120);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-9:m1', 'direct-same');
    add('use-1', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 120);
    add('result-1', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: firstUrl }] }), 120);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('same-1', 'use-1', 'result-1');
    add('img-1', 'tool_result', JSON.stringify({ xdt_image_url: HASH('d') }), 120);
    add('reply-1', 'assistant', JSON.stringify({ text: '第一段' }), 120);
    add('use-2', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 120);
    add('result-2', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: secondUrl }] }), 120);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('same-2', 'use-2', 'result-2');
    add('img-2', 'tool_result', JSON.stringify({ xdt_image_url: HASH('e') }), 120);
    add('reply-2', 'assistant', JSON.stringify({ text: '第二段' }), 120);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-1', createdAt: 120 })).toEqual({
      images: [HASH('d')],
      files: [firstUrl],
    });
    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'reply-2', createdAt: 120 })).toEqual({
      images: [HASH('e')],
      files: [secondUrl],
    });
  });

  it('finds a direct-room boundary sharing a millisecond across a 50-row pagination boundary', async () => {
    const add = setup();
    const oldUrl = 'xdt-file://local/?path=%2Fwork%2Fold-paged.pdf';
    add('u0', 'user', JSON.stringify({ text: '更早' }), 10);
    add('use-old', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 20);
    add('result-old', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: oldUrl }] }), 21);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('old-paged', 'use-old', 'result-old');
    add('img-old', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 22);

    add('00-direct', 'user', JSON.stringify({ text: '新一轮' }), 100);
    raw!.prepare('UPDATE messages SET client_id = ? WHERE id = ?').run('chat-direct:exec-9:m9', '00-direct');
    for (let i = 1; i <= 55; i += 1) {
      add(`note-${String(i).padStart(2, '0')}`, 'assistant', JSON.stringify({ text: '进度' }), 100, {
        assistantPhase: 'commentary',
      });
    }
    add('final', 'assistant', JSON.stringify({ text: '结束' }), 200);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 200 })).toEqual({
      images: [],
      files: [],
    });
  });

  it('bounds the artifact window at the oldest scanned row when the 20-page boundary scan is exhausted', async () => {
    const add = setup();
    const oldUrl = 'xdt-file://local/?path=%2Fwork%2Fancient.pdf';
    add('u0', 'user', JSON.stringify({ text: '很久以前' }), 10);
    add('use-old', 'tool_use', JSON.stringify({ toolName: 'mcp:cindy:deliver_files' }), 20);
    add('result-old', 'tool_result', JSON.stringify({ ok: true, xdt_delivered_files: [{ url: oldUrl }] }), 21);
    raw!.prepare('UPDATE messages SET tool_use_id = ? WHERE id IN (?, ?)').run('ancient', 'use-old', 'result-old');
    add('img-old', 'tool_result', JSON.stringify({ xdt_image_url: HASH('a') }), 22);

    const insertNote = raw!.prepare('INSERT INTO messages (id, client_id, session_id, role, content, agent_meta, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
    const noteMeta = JSON.stringify({ assistantPhase: 'commentary' });
    const noteContent = JSON.stringify({ text: '进度' });
    raw!.transaction(() => {
      for (let i = 1; i <= 1005; i += 1) {
        insertNote.run(`exhaust-${String(i).padStart(4, '0')}`, `c-exhaust-${i}`, 's1', 'assistant', noteContent, noteMeta, 100 + i);
      }
    })();
    add('final', 'assistant', JSON.stringify({ text: '完成' }), 2000);

    expect(await readTurnReplyArtifacts(orm, 's1', { id: 'final', createdAt: 2000 })).toEqual({
      images: [],
      files: [],
    });
  });
});
