import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { beforeEach, afterEach, expect, it, vi } from 'vitest';
vi.mock('../localDb/client/current.js', () => ({ getDbClient: vi.fn() }));
const logInfo = vi.hoisted(() => vi.fn());
vi.mock('../logger.js', () => ({
  createLogger: () => ({ debug: vi.fn(), info: logInfo, warn: vi.fn(), error: vi.fn() }),
}));
import { findLatestCompletionWakeInCurrentRound, readTaskResultsForReply } from '../botTaskReplyResults';
import type { DbClient } from '../localDb/client/DbClient';
import { BOT_DELEGATION_CLIENT_ID as ids, type BotCollaborationMeta } from '../../shared/botCollaboration';
let sqlite: Database.Database;
let createdAt: number;
let recoveryPlan: string[];
let db: Pick<DbClient, 'queryOne' | 'query'>;
const card = (id = 'job', runSequence = 1): BotCollaborationMeta => ({ v: 1, role: 'delegation-result',
  delegationId: id, fromBotId: 'bot', fromBotName: 'Cindy', toBotId: null, toBotName: '',
  parentSessionId: 'chat', childSessionId: 'child', objective: 'Prepare report',
  result: { title: 'Report', runSequence, status: 'completed', text: 'Frozen result', artifacts: [] } });
function row(id: string, role: string, content: unknown, meta: object = {}, session = 'chat') {
  sqlite.prepare('INSERT INTO messages (session_id,client_id,role,content,agent_meta,created_at) VALUES (?,?,?,?,?,?)')
    .run(session, id, role, JSON.stringify(content), JSON.stringify(meta), ++createdAt);
}
function receipt(id = 'job', run = 1) {
  row(ids.resultRun(id, run), 'assistant', 'Frozen result', { botCollaboration: card(id, run) });
  row(ids.completionRun(id, run), 'user', 'Completion input');
}
const bind = (inputs = [ids.completionRun('job', 1)]) => readTaskResultsForReply('chat', 'final', inputs, db);
beforeEach(() => {
  createdAt = 1000;
  recoveryPlan = [];
  sqlite = new Database(':memory:');
  sqlite.exec(`CREATE TABLE sessions(id TEXT,source TEXT,cleared_at INTEGER); CREATE TABLE bot_session_links(session_id TEXT,bot_id TEXT,role TEXT);
    CREATE TABLE messages(session_id TEXT,client_id TEXT,role TEXT,content TEXT,agent_meta TEXT,created_at INTEGER,rewind_at INTEGER);
    CREATE UNIQUE INDEX uniq_messages_session_client ON messages(session_id,client_id);
    CREATE INDEX idx_messages_session_created ON messages(session_id,created_at);
    INSERT INTO sessions VALUES ('chat','bot',NULL); INSERT INTO bot_session_links VALUES ('chat','bot','canonical');`);
  db = { queryOne: async <T,>(sql: string, args: unknown[] = []) => sqlite.prepare(sql).get(...args) as T | undefined,
    query: async <T,>(sql: string, args: unknown[] = []) => {
      if (sql.includes('WITH boundary AS')) {
        recoveryPlan = sqlite.prepare(`EXPLAIN QUERY PLAN ${sql}`).all(...args)
          .map(row => String((row as { detail?: string }).detail ?? ''));
      }
      return sqlite.prepare(sql).all(...args) as T[];
    } };
});
afterEach(() => sqlite.close());
it('binds multiple exact executions to one reply, independent of receipt order and human interjections', async () => {
  receipt('b'); receipt('a', 2); receipt('queued');
  row('commentary', 'assistant', 'Checking', { assistantPhase: 'commentary' });
  row('human-steer', 'user', 'Also include priorities');
  row('final', 'assistant', 'Both reports are ready', { assistantPhase: 'final' });
  expect(await bind([ids.completionRun('a', 2), ids.completionRun('b', 1), ids.completionRun('a', 2)]))
    .toEqual([card('a', 2), card('b')]);
  expect(sqlite.prepare('SELECT count(*) n FROM messages').get()).toEqual({ n: 9 });
});
it('does not adopt receipts from queued/unrelated inputs, a different run or another conversation', async () => {
  receipt(); row('final', 'assistant', 'Unrelated answer');
  expect(await bind(['human'])).toEqual([]);
  expect(await bind([ids.completionRun('job', 2)])).toEqual([]);
  sqlite.prepare('UPDATE messages SET session_id=? WHERE client_id=?').run('elsewhere', ids.resultRun('job', 1));
  expect(await bind()).toEqual([]);
});
it.each([{ assistantPhase: 'commentary' }, { parentUuid: 'subagent' }, { botPrivateReply: true }])('does not attach to non-public/final prose %j', async meta => {
  receipt(); row('final', 'assistant', 'Progress', meta); expect(await bind()).toEqual([]);
});
it('leaves the receipt accessible when no final prose exists or a tool follows the last preamble', async () => {
  receipt(); expect(await bind()).toEqual([]);
  row('final', 'assistant', ''); expect(await bind()).toEqual([]);
  sqlite.prepare('UPDATE messages SET content=? WHERE client_id=?').run(JSON.stringify('I will check'), 'final');
  row('tool', 'tool_use', 'Read'); expect(await bind()).toEqual([]);
});
it.each(['task', 'scheduler'])('does not touch ordinary %s sessions', async source => {
  receipt(); row('final', 'assistant', 'Answer'); sqlite.prepare('UPDATE sessions SET source=?').run(source);
  expect(await bind()).toEqual([]);
});
it('preserves durable ownership after restart/repeated delivery and permits a separate continuation run', async () => {
  receipt(); row('old-final', 'assistant', 'First answer', { turnCompleted: true, botTaskResults: [card()] });
  row('final', 'assistant', 'Repeated wake'); expect(await bind()).toEqual([]);
  receipt('job', 2);
  row('continuation-final', 'assistant', 'Second run ready');
  const bindContinuation = () => readTaskResultsForReply('chat', 'continuation-final', [ids.completionRun('job', 2)], db);
  expect(await bindContinuation()).toEqual([card('job', 2)]);
  sqlite.prepare('UPDATE messages SET agent_meta=? WHERE client_id=?').run(JSON.stringify({ turnCompleted: true, botTaskResults: [card('job', 2)] }), 'continuation-final');
  expect(await bindContinuation()).toEqual([card('job', 2)]);
});
it('requires matching teammate ownership and retains malformed/rewound rows as unbound', async () => {
  receipt(); row('final', 'assistant', 'Answer');
  sqlite.prepare('UPDATE bot_session_links SET bot_id=?').run('another'); expect(await bind()).toEqual([]);
  sqlite.prepare('UPDATE bot_session_links SET bot_id=?').run('bot');
  sqlite.prepare('UPDATE messages SET rewind_at=1 WHERE client_id=?').run('final'); expect(await bind()).toEqual([]);
});

it('does not lose earlier attachments when a repeated seal sees only part of the input batch', async () => {
  receipt('a'); receipt('b');
  row('final', 'assistant', 'Both ready', { turnCompleted: true, botTaskResults: [card('a'), card('b')] });
  expect(await bind([ids.completionRun('b', 1)])).toEqual([card('a'), card('b')]);
});

it('ignores corrupt historic metadata without losing new results or valid duplicate ownership', async () => {
  row('corrupt', 'assistant', 'Old reply');
  sqlite.prepare('UPDATE messages SET agent_meta=? WHERE client_id=?').run('{truncated', 'corrupt');
  row('old-shape', 'assistant', 'Old reply', { turnCompleted: true, botTaskResults: ['legacy', null, 7] });
  receipt(); row('final', 'assistant', 'Ready');
  expect(await bind()).toEqual([card()]);
  row('valid-owner', 'assistant', 'Already delivered', { turnCompleted: true, botTaskResults: [card()] });
  expect(await bind()).toEqual([]);
  expect(sqlite.prepare('SELECT agent_meta FROM messages WHERE client_id=?').get('corrupt'))
    .toEqual({ agent_meta: '{truncated' });
});

it('keeps a late completion standalone when done reuses text from before that input', async () => {
  receipt('early');
  row('final', 'assistant', 'Answer to the earlier result');
  receipt('late');
  expect(await bind([ids.completionRun('early', 1), ids.completionRun('late', 1)]))
    .toEqual([card('early')]);
  row('post-input-final', 'assistant', 'Both results are now ready');
  expect(await readTaskResultsForReply('chat', 'post-input-final', [ids.completionRun('late', 1)], db))
    .toEqual([card('late')]);
});

it.each([-1, 0])('does not mistake a delayed flush for post-input text (time offset %s)', async offset => {
  receipt();
  const inputTime = createdAt;
  row('final', 'assistant', 'Buffered pre-steer answer');
  sqlite.prepare('UPDATE messages SET created_at=? WHERE client_id=?').run(inputTime + offset, 'final');
  expect(await bind()).toEqual([]);
});

// 伙伴空闲时的完成唤醒直发：没有登记 activeTurn，输入快照为空，只能从持久化行恢复。
it('recovers the completion input from durable rows when the teammate was idle', async () => {
  receipt(); row('final', 'assistant', 'Both reports are ready');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card()]);
});

it('recovers every wake of the current turn', async () => {
  receipt('a'); receipt('b');
  row('final', 'assistant', 'Both reports are ready');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card('a'), card('b')]);
});

it('does not recover a wake that a sealed reply already consumed', async () => {
  receipt(); row('old-final', 'assistant', 'First answer', { turnCompleted: true });
  row('final', 'assistant', 'Second answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

// 恢复查询贴着 (session_id, created_at) 索引：只读最近一轮，不扫整段历史的完成输入。
it('reads the latest round through the (session_id, created_at) index', async () => {
  receipt('a'); row('old-final', 'assistant', 'First answer', { turnCompleted: true });
  receipt('b'); row('final', 'assistant', 'Second answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card('b')]);
  const plan = recoveryPlan.join('\n');
  expect(plan).toMatch(/SEARCH input USING INDEX idx_messages_session_created/);
  expect(plan).not.toMatch(/uniq_messages_session_client/);
});

// 失败轮次也是轮次边界：唤醒后的回复失败后，旧唤醒不能附到下一条回复上。
it('does not recover a wake that a failed turn already consumed', async () => {
  receipt(); row('failed', 'assistant', 'Turn failed', { turnCompleted: false });
  row('final', 'assistant', 'Later answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

// 没产出任何 assistant 文本就失败的轮次只落一条 role='error' 行（没有 turnCompleted 印记），
// 它同样是轮次边界：后面的成功回复不能把那一轮的旧唤醒挂上来。
it('does not recover a wake that a zero-text failed turn already consumed', async () => {
  receipt(); row('err', 'error', 'Turn failed');
  row('final', 'assistant', 'Later answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

it('keeps only the wake that arrived after a zero-text failure', async () => {
  receipt('a'); row('err', 'error', 'Turn failed');
  receipt('b'); row('final', 'assistant', 'Both ready');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card('b')]);
});

// 后台轮次的终态错误不是前台轮次的边界：它落在唤醒与前台回复之间时，不能把前台空闲
// 唤醒的恢复截断（否则结果卡又挂不上）。归属由落库时写进 content.turnScope 保留。
it('keeps the wake when a background turn error lands between the wake and the reply', async () => {
  receipt(); row('bg-err', 'error', { message: 'Background turn failed', turnScope: 'background' });
  row('final', 'assistant', 'Both reports are ready');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card()]);
});

// 反面：前台终态错误仍然是边界，区分只针对后台轮次。
it('still cuts the wake at a foreground turn error', async () => {
  receipt(); row('fg-err', 'error', { message: 'Turn failed' });
  row('final', 'assistant', 'Later answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

// 「本轮已结束」印记只能盖当前轮消费掉的那条唤醒：上一轮的旧唤醒不是本轮消费掉的，
// 盖错印记等于替下一轮的恢复提前切断（Codex P1）。
it('finds only the completion wake of the current round', async () => {
  receipt('old'); row('old-final', 'assistant', 'First answer', { turnCompleted: true });
  receipt('new');
  expect(await findLatestCompletionWakeInCurrentRound('chat', db)).toEqual([ids.completionRun('new', 1)]);
  row('new-final', 'assistant', 'Second answer', { turnCompleted: true });
  expect(await findLatestCompletionWakeInCurrentRound('chat', db)).toEqual([]);
});

// 反向限量读贴着 (session_id, created_at) 索引：兼容唤醒很多时不会线性扫全部完成唤醒行。
it('reads the current round through the (session_id, created_at) index', async () => {
  receipt(); row('final', 'assistant', 'Both reports are ready');
  await findLatestCompletionWakeInCurrentRound('chat', db);
  const plan = recoveryPlan.join('\n');
  expect(plan).toMatch(/SEARCH input USING INDEX idx_messages_session_created/);
  expect(plan).not.toMatch(/uniq_messages_session_client/);
});

// 成功 done 却没产出 assistant 正文的一轮：既没有 turnCompleted 印记，也没有 error 行。
// 唤醒行上的「本轮已结束」印记就是它的轮次边界。
it('does not recover a wake that a text-less turn already consumed', async () => {
  receipt();
  sqlite.prepare('UPDATE messages SET agent_meta=? WHERE client_id=?')
    .run(JSON.stringify({ botCompletionRoundEnded: true }), ids.completionRun('job', 1));
  row('final', 'assistant', 'Later answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

it('keeps only the wake that arrived after a text-less turn', async () => {
  receipt('a');
  sqlite.prepare('UPDATE messages SET agent_meta=? WHERE client_id=?')
    .run(JSON.stringify({ botCompletionRoundEnded: true }), ids.completionRun('a', 1));
  receipt('b'); row('final', 'assistant', 'Both ready');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card('b')]);
});

it('does not recover a wake once a new human question starts the next turn', async () => {
  receipt(); row('ask', 'user', 'And now?');
  row('final', 'assistant', 'Answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

// 恢复只认最近一轮：更早的唤醒已经被上一条回复收走，不再复查。
it('recovers only the wakes of the latest round', async () => {
  receipt('a'); row('old-final', 'assistant', 'First answer', { turnCompleted: true });
  receipt('b'); row('final', 'assistant', 'Second answer');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card('b')]);
});

// 采样失败重试仍在同一轮里，不算轮次边界。
it('keeps the wake bound when the turn only failed a sampling attempt', async () => {
  receipt(); row('retry', 'assistant', 'Retrying', { turnCompleted: false, failedSamplingAttempt: { attempt: 1 } });
  row('final', 'assistant', 'Report ready');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([card()]);
});

// /clear 只推进 sessions.cleared_at，不删消息：清空前留下的唤醒不能附到清空后的回复上。
it('does not recover a wake that /clear hid from the conversation', async () => {
  receipt(); row('final', 'assistant', 'Answer');
  sqlite.prepare('UPDATE sessions SET cleared_at=?').run(createdAt);
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

// 快照非空说明这一轮消费了别的输入：那是普通轮次，不能按空闲唤醒恢复上一轮的结果。
it('does not recover a wake when the turn consumed another input', async () => {
  receipt(); row('final', 'assistant', 'Answer');
  expect(await readTaskResultsForReply('chat', 'final', ['human-steer'], db)).toEqual([]);
});

it('does not recover completion inputs outside a canonical teammate conversation', async () => {
  receipt(); row('final', 'assistant', 'Answer');
  sqlite.prepare('UPDATE sessions SET source=?').run('task');
  expect(await readTaskResultsForReply('chat', 'final', [], db)).toEqual([]);
});

it('requires the exact visible input boundary and leaves missing or rewound input unbound', async () => {
  receipt(); row('final', 'assistant', 'Ready');
  sqlite.prepare('UPDATE messages SET rewind_at=1 WHERE client_id=?').run(ids.completionRun('job', 1));
  expect(await bind()).toEqual([]);
  sqlite.prepare('DELETE FROM messages WHERE client_id=?').run(ids.completionRun('job', 1));
  expect(await bind()).toEqual([]);
});

// #5270 验收：验证包里要能看到「这条唤醒走的是直发还是队列」与「done 时刻未过滤的
// 输入快照有几项」。记录只有固定枚举、计数和脱敏 id，不带消息正文。
it('records the delivery-branch evidence for the idle wake (hashed id + done-time snapshot size)', async () => {
  receipt(); row('final', 'assistant', 'Both reports are ready');
  await readTaskResultsForReply('chat', 'final', [], db);
  const line = String(logInfo.mock.calls.at(-1)?.[0] ?? '');
  expect(line).toContain('"kind":"snapshot"');
  expect(line).toContain('"snapshotSize":0');
  expect(line).toContain(createHash('sha256').update(ids.completionRun('job', 1)).digest('hex').slice(0, 12));
  // 脱敏：原始 client_id 与消息正文都不进日志。
  expect(line).not.toContain(ids.completionRun('job', 1));
  expect(line).not.toContain('Both reports are ready');
});

it('records the done-time snapshot size when the turn consumed the wake through the coordinator', async () => {
  receipt(); row('final', 'assistant', 'Both reports are ready');
  await readTaskResultsForReply('chat', 'final', [ids.completionRun('job', 1)], db);
  const line = String(logInfo.mock.calls.at(-1)?.[0] ?? '');
  expect(line).toContain('"kind":"snapshot"');
  expect(line).toContain('"snapshotSize":1');
});

// 普通直发（快照为空、恢复也没命中唤醒）不对应任何唤醒：不记样本，否则验收统计里
// 会混进一批对不上任何唤醒哈希的记录。
it('does not record a snapshot sample for an ordinary direct send with no completion wake', async () => {
  row('human', 'user', 'Hello'); row('final', 'assistant', 'Hi');
  logInfo.mockClear();
  await readTaskResultsForReply('chat', 'final', [], db);
  expect(logInfo).not.toHaveBeenCalled();
});
