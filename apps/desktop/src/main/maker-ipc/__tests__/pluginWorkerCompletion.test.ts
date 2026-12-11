import {describe, it, expect, vi} from 'vitest';
import {pluginWorkerCompletedAt, pluginWorkerFailedAt} from '../pluginWorkerCompletion.js';
import {readFileSync} from 'node:fs';
import Database from 'better-sqlite3';
import {drizzle} from 'drizzle-orm/better-sqlite3';
import {and, desc, eq, inArray, isNull, sql} from 'drizzle-orm';
import {integer, sqliteTable, text} from 'drizzle-orm/sqlite-core';
import ts from 'typescript';
import {ORCA_WORKER_READY_MESSAGE} from '../orcaLifecycleService.js';
import {PluginTaskError} from '../pluginTaskService.js';
import {getPluginTaskTeam} from '../pluginTaskCore.js';
import type {CurrentDbClientSnapshot} from '../../localDb/client/current.js';
const final = {status:'idle',working:false,queued:0,paused:false,startedAt:100,endedAt:200,anchor:{role:'assistant',createdAt:190,agentMeta:'{"turnCompleted":true}'},taskInput:{createdAt:90,content:JSON.stringify('Evaluate this answer')}};
describe('released Worker completion',()=>{
 it('recovers a released final turn from host metadata',()=>expect(pluginWorkerCompletedAt(final)).toBe(200));
 it.each([{working:true},{queued:1},{paused:true},{status:'error'},{startedAt:210},{clearedAt:195},{anchor:{...final.anchor,role:'user'}},{anchor:{...final.anchor,agentMeta:'{}'}},{anchor:{...final.anchor,agentMeta:'{"turnCompleted":false}'}},{anchor:{...final.anchor,agentMeta:'{"turnCompleted":true,"parentUuid":"child"}'}}])('does not infer completion from idle or old/report text: %j',patch=>expect(pluginWorkerCompletedAt({...final,...patch})).toBeNull());
 it.each([undefined, {createdAt:90,content:JSON.stringify(ORCA_WORKER_READY_MESSAGE)}, {createdAt:90,content:ORCA_WORKER_READY_MESSAGE}, {createdAt:90,content:JSON.stringify({text:ORCA_WORKER_READY_MESSAGE})}])('does not settle a ready acknowledgement: %j',taskInput=>expect(pluginWorkerCompletedAt({...final,taskInput})).toBeNull());
});

it.each(['none', 'ready', 'auto-only', 'ready-auto', 'real', 'real-auto', 'ready-real', 'real-ready', 'cleared', 'rewound', 'child', 'other'].flatMap(scenario=>['idle','done'].map(status=>({scenario,status}))))('requires real visible input for $scenario completion from $status', async ({scenario,status}) => {
 const sqlite = new Database(':memory:');
 try {
  sqlite.exec('CREATE TABLE sessions(id TEXT, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, cleared_at INTEGER); CREATE TABLE messages(session_id TEXT, role TEXT, created_at INTEGER, agent_meta TEXT, rewind_at INTEGER, content TEXT);');
  const sessions = sqliteTable('sessions', {id:text('id'),activeTurnStartedAt:integer('active_turn_started_at'),lastTurnEndedAt:integer('last_turn_ended_at'),clearedAt:integer('cleared_at')});
  const messages = sqliteTable('messages', {sessionId:text('session_id'),role:text('role'),createdAt:integer('created_at'),agentMeta:text('agent_meta'),rewindAt:integer('rewind_at'),content:text('content')});
  sqlite.exec("CREATE TABLE daily_session_usage(session_id TEXT, tokens INTEGER); INSERT INTO daily_session_usage VALUES ('worker', 20), ('worker', 30), ('lead', 60), ('other', 500);");
  sqlite.exec('ALTER TABLE sessions ADD total_token_usage INTEGER DEFAULT 0; ALTER TABLE sessions ADD total_cost_currency TEXT; ALTER TABLE sessions ADD total_cost_amount INTEGER DEFAULT 0; ALTER TABLE sessions ADD total_cost_is_approximate INTEGER DEFAULT 0;');
  sqlite.prepare('INSERT INTO sessions (id, active_turn_started_at, last_turn_ended_at, cleared_at) VALUES (?, 100, 200, ?)').run('worker', scenario === 'cleared' ? 95 : null);
  sqlite.prepare('INSERT INTO sessions (id) VALUES (?)').run('lead');
  const insert = sqlite.prepare('INSERT INTO messages VALUES (?, ?, ?, ?, ?, ?)');
  const user = (content:string, meta='{}', at=90, session='worker', rewind:number|null=null) => insert.run(session,'user',at,meta,rewind,JSON.stringify(content));
  if (scenario.startsWith('ready')) user(ORCA_WORKER_READY_MESSAGE);
  if (['real','real-auto','ready-real','real-ready','cleared'].includes(scenario)) user('Evaluate', '{}', 92);
  if (scenario === 'real-ready') user(ORCA_WORKER_READY_MESSAGE, '{}', 94);
  if (scenario.endsWith('auto') || scenario === 'auto-only') user('Continue', '{"autoResume":true}', 96);
  if (scenario === 'rewound') user('Evaluate', '{}', 90, 'worker', 95);
  if (scenario === 'child') user('Evaluate', '{"parentUuid":"child"}');
  if (scenario === 'other') user('Evaluate', '{}', 90, 'other');
  insert.run('worker','assistant',190,'{"turnCompleted":true}',null,'"Ready or done"');
  const epoch = {client:{drizzle:drizzle(sqlite)}};
  const source = readFileSync(new URL('../register.ts',import.meta.url),'utf8');
  const start = source.indexOf('  const readPluginWorkerCompletion =');
  const code = source.slice(start, source.indexOf('  const handlePluginTask =',start));
  const deps = {sessions,messages,and,desc,eq,inArray,isNull,sql,pluginWorkerCompletedAt,pluginWorkerFailedAt,getCurrentDbClientSnapshot:()=>epoch,createOrcaDiagnosticsDeps:()=>({getWorkerFlowStatus:async()=>({isWorking:false,queuedCount:0,queuePaused:false})})};
  const read = new Function(...Object.keys(deps),ts.transpileModule(`${code}\nreturn readPluginWorkerCompletion;`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(...Object.values(deps));
  const result = await read(epoch,'worker',status);
  const completed = ['real','real-auto','ready-real'].includes(scenario);
  expect(result.completedAt).toBe(completed ? 200 : null);
  expect(result.status).toBe(completed ? 'done' : 'idle');
  expect(result.row.lastTurnEndedAt).toBe(200);
  const view = await getPluginTaskTeam('plugin', 'lead', {
    getCurrentDbClientSnapshot: () => epoch as unknown as CurrentDbClientSnapshot,
    getTask: async (_pluginId, taskId) => ({ taskId }),
    readWorkspace: async () => ({ ok: true, workers: [{ session_id: 'worker', status }] }),
    readWorkerCompletion: read,
    getSession: () => undefined,
    readCapacity: (occupiedSlots) => ({ hardLimit: 4, occupiedSlots, remainingSlots: 4 - occupiedSlots }),
    inputQueue: {
      ensureQueueRestored: async () => undefined,
      isQueueRestored: () => true,
      getQueueControlSnapshot: () => ({ pendingQueue: [] }),
    },
  });
  expect(view.workers[0]).toMatchObject({status:completed?'done':'idle',completedAt:completed?200:null,lastTurnEndedAt:200,usage:{tokens:50}});
  expect(view.coordinatorUsage.tokens).toBe(60);
 } finally {sqlite.close();}
});

it.each(['active','archived'])('refuses releasing %s Worker without task completion evidence', async status => {
 const source = readFileSync(new URL('../register.ts',import.meta.url),'utf8');
 const branch = source.slice(source.indexOf("      case 'releaseWorker': {"),source.indexOf("      case 'getTeam': {"));
 const row={id:'worker',sessionId:'worker',label:'one',status};
 const query={from:()=>query,innerJoin:()=>query,where:()=>query,limit:async()=>[row]};
 const epoch={client:{drizzle:{select:()=>query}}};
 const archive=vi.fn(),settleWorkerLabel=vi.fn();
 const bindings={PluginTaskError,readPluginTaskPlanReceipt:JSON.parse,getCurrentDbClientSnapshot:()=>epoch,eq:()=>true,and:()=>true,orcaWorkers:{},orcaTeams:{},sessions:{},
  service:{completeOperation:(fn:()=>Promise<unknown>)=>fn(),get:async()=>({}),settleWorkerLabel},
  createPluginTaskStore:()=>({get:async()=>({payload:'{"teamPlan":{"items":[{"label":"one"}]}}'})}),
  readPluginWorkerCompletion:async()=>({row,completedAt:null}),
  orcaTeamService:{archiveWorker:async({beforeArchive}:{beforeArchive:()=>Promise<void>})=>{await beforeArchive();archive();return {ok:true};}}};
 const release=new Function(...Object.keys(bindings),ts.transpileModule(`return async function(pluginId,request){switch(request.kind){${branch}}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(...Object.values(bindings));
 await expect(release('plugin',{kind:'releaseWorker',taskId:'lead',workerId:'worker',completedAt:200})).rejects.toMatchObject({code:'STALE_REVISION'});
 expect(archive).not.toHaveBeenCalled();expect(settleWorkerLabel).not.toHaveBeenCalled();
});

it.each(['assistant', 'user'])('uses insertion order for same-millisecond latest %s evidence', async latest => {
 const sqlite = new Database(':memory:');
 try {
  sqlite.exec('CREATE TABLE sessions(id TEXT, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, cleared_at INTEGER); CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, agent_meta TEXT, rewind_at INTEGER, content TEXT DEFAULT \'"Evaluate"\');');
  const sessions = sqliteTable('sessions', {id:text('id'),activeTurnStartedAt:integer('active_turn_started_at'),lastTurnEndedAt:integer('last_turn_ended_at'),clearedAt:integer('cleared_at')});
  const messages = sqliteTable('messages', {id:text('id'),sessionId:text('session_id'),role:text('role'),createdAt:integer('created_at'),agentMeta:text('agent_meta'),rewindAt:integer('rewind_at'),content:text('content')});
  sqlite.prepare('INSERT INTO sessions VALUES (?, 100, 200, NULL)').run('worker');
  const insert = sqlite.prepare('INSERT INTO messages(id,session_id,role,created_at,agent_meta,rewind_at) VALUES (?, ?, ?, 190, ?, ?)');
  insert.run('z-old', 'worker', latest === 'user' ? 'assistant' : 'user', '{"turnCompleted":true}', null);
  insert.run('a-new', 'worker', latest, '{"turnCompleted":true}', null);
  insert.run('other', 'other-worker', 'user', '{}', null);
  insert.run('child', 'worker', 'user', '{"parentUuid":"child"}', null);
  insert.run('rewound', 'worker', 'user', '{}', 195);
  const epoch = {client:{drizzle:drizzle(sqlite)}};
  const source = readFileSync(new URL('../register.ts',import.meta.url),'utf8');
  const start = source.indexOf('  const readPluginWorkerCompletion =');
  const code = source.slice(start, source.indexOf('  const handlePluginTask =',start));
  const deps = {sessions,messages,and,desc,eq,inArray,isNull,sql,pluginWorkerCompletedAt,pluginWorkerFailedAt,getCurrentDbClientSnapshot:()=>epoch,createOrcaDiagnosticsDeps:()=>({getWorkerFlowStatus:async()=>({isWorking:false,queuedCount:0,queuePaused:false})})};
  const read = new Function(...Object.keys(deps),ts.transpileModule(`${code}\nreturn readPluginWorkerCompletion;`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(...Object.values(deps));
  expect((await read(epoch,'worker','idle')).completedAt).toBe(latest === 'assistant' ? 200 : null);
 } finally {sqlite.close();}
});

describe('failed Worker terminal release evidence', () => {
 const failedBase = {
  status: 'error',
  sessionStatus: 'active',
  working: false,
  queued: 0,
  paused: false,
  startedAt: 100,
  endedAt: 200,
  anchor: {role: 'user', createdAt: 90, agentMeta: '{}', content: JSON.stringify('Evaluate this answer'), rowid: 1},
  errorAnchor: {createdAt: 91, agentMeta: '{}', rowid: 2},
 };

 it('accepts an idle error Worker with persisted error after real input and keeps completedAt null', () => {
  expect(pluginWorkerCompletedAt(failedBase)).toBeNull();
  expect(pluginWorkerFailedAt(failedBase)).toBe(200);
 });

 it('accepts an archived error Worker even after orca_workers.status becomes done', () => {
  expect(pluginWorkerFailedAt({...failedBase, status: 'done', sessionStatus: 'archived'})).toBe(200);
 });

 it('accepts a mid-turn error Worker with incomplete assistant output or no error row', () => {
  expect(pluginWorkerFailedAt({
   ...failedBase,
   anchor: {role: 'assistant', createdAt: 150, agentMeta: '{"turnCompleted":false}', rowid: 2},
   errorAnchor: {createdAt: 151, agentMeta: '{}', rowid: 3},
   taskInput: {createdAt: 90, content: JSON.stringify('Evaluate this answer')},
  })).toBe(200);
  expect(pluginWorkerFailedAt({
   ...failedBase,
   anchor: {role: 'assistant', createdAt: 150, agentMeta: '{}', rowid: 2},
   errorAnchor: undefined,
   taskInput: {createdAt: 90, content: JSON.stringify('Evaluate this answer')},
  })).toBe(200);
  expect(pluginWorkerFailedAt({...failedBase, errorAnchor: undefined})).toBe(200);
 });

 it.each([
  {working: true},
  {queued: 1},
  {paused: true},
  {status: 'idle', sessionStatus: 'active'},
  {status: 'done', sessionStatus: 'active'},
  {status: 'done', sessionStatus: 'archived', errorAnchor: undefined},
  {startedAt: 210},
  {endedAt: null},
  {clearedAt: 200},
  {clearedAt: 95},
  {anchor: {role: 'user', createdAt: 90, agentMeta: '{}', content: JSON.stringify(ORCA_WORKER_READY_MESSAGE), rowid: 1}},
  {anchor: {role: 'user', createdAt: 205, agentMeta: '{}', content: JSON.stringify('Follow-up'), rowid: 3}},
  {anchor: {role: 'user', createdAt: 91, agentMeta: '{}', content: JSON.stringify('Same-ms follow-up'), rowid: 3}},
  {anchor: {role: 'assistant', createdAt: 150, agentMeta: '{"turnCompleted":true}', rowid: 2}, errorAnchor: undefined, taskInput: {createdAt: 90, content: JSON.stringify('Evaluate')}},
  {errorAnchor: {createdAt: 91, agentMeta: '{"parentUuid":"child"}', rowid: 2}, anchor: {role: 'user', createdAt: 150, agentMeta: '{}', content: JSON.stringify('Late'), rowid: 1}},
 ])('rejects unverified or stale error release evidence: %j', patch => {
  expect(pluginWorkerFailedAt({...failedBase, ...patch})).toBeNull();
 });
});

it.each([
 {scenario: 'real-error', workerStatus: 'error', sessionStatus: 'active', expected: 200},
 {scenario: 'archived-error-retry', workerStatus: 'done', sessionStatus: 'archived', expected: 200},
 {scenario: 'real-auto-error', workerStatus: 'error', sessionStatus: 'active', expected: 200},
 {scenario: 'ready-error', workerStatus: 'error', sessionStatus: 'active', expected: null},
 {scenario: 'error-then-user', workerStatus: 'error', sessionStatus: 'active', expected: null},
 {scenario: 'idle-with-error', workerStatus: 'idle', sessionStatus: 'active', expected: null},
 {scenario: 'archived-no-error', workerStatus: 'done', sessionStatus: 'archived', expected: null},
])('evaluates $scenario through readPluginWorkerCompletion, getPluginTaskTeam, and releaseWorker', async ({scenario, workerStatus, sessionStatus, expected}) => {
 const sqlite = new Database(':memory:');
 try {
  sqlite.exec('CREATE TABLE sessions(id TEXT, status TEXT, active_turn_started_at INTEGER, last_turn_ended_at INTEGER, cleared_at INTEGER, total_token_usage INTEGER DEFAULT 0, total_cost_currency TEXT, total_cost_amount INTEGER DEFAULT 0, total_cost_is_approximate INTEGER DEFAULT 0); CREATE TABLE messages(id TEXT PRIMARY KEY, session_id TEXT, role TEXT, created_at INTEGER, agent_meta TEXT, rewind_at INTEGER, content TEXT); CREATE TABLE daily_session_usage(session_id TEXT, tokens INTEGER);');
  const sessions = sqliteTable('sessions', {id:text('id'),status:text('status'),activeTurnStartedAt:integer('active_turn_started_at'),lastTurnEndedAt:integer('last_turn_ended_at'),clearedAt:integer('cleared_at'),totalTokenUsage:integer('total_token_usage'),totalCostCurrency:text('total_cost_currency'),totalCostAmount:integer('total_cost_amount'),totalCostIsApproximate:integer('total_cost_is_approximate')});
  const messages = sqliteTable('messages', {id:text('id'),sessionId:text('session_id'),role:text('role'),createdAt:integer('created_at'),agentMeta:text('agent_meta'),rewindAt:integer('rewind_at'),content:text('content')});
  sqlite.prepare('INSERT INTO sessions (id, status, active_turn_started_at, last_turn_ended_at, cleared_at) VALUES (?, ?, 100, 200, NULL)').run('worker', sessionStatus);
  sqlite.prepare('INSERT INTO sessions (id, status) VALUES (?, ?)').run('lead', 'active');
  const insert = sqlite.prepare('INSERT INTO messages(id, session_id, role, created_at, agent_meta, rewind_at, content) VALUES (?, ?, ?, ?, ?, NULL, ?)');
  if (scenario === 'ready-error') {
   insert.run('u1', 'worker', 'user', 90, '{}', JSON.stringify(ORCA_WORKER_READY_MESSAGE));
   insert.run('e1', 'worker', 'error', 91, '{}', JSON.stringify({message: 'limit', occurredAtMs: 200}));
  } else {
   insert.run('u1', 'worker', 'user', 90, '{}', JSON.stringify('Evaluate'));
   if (scenario === 'real-auto-error') insert.run('u2', 'worker', 'user', 92, '{"autoResume":true}', JSON.stringify('Continue'));
   if (scenario !== 'archived-no-error') insert.run('e1', 'worker', 'error', 93, '{}', JSON.stringify({message: 'limit', occurredAtMs: 200}));
   if (scenario === 'error-then-user') insert.run('u3', 'worker', 'user', 205, '{}', JSON.stringify('Retry'));
  }
  const epoch = {client:{drizzle:drizzle(sqlite)}};
  const source = readFileSync(new URL('../register.ts',import.meta.url),'utf8');
  const start = source.indexOf('  const readPluginWorkerCompletion =');
  const code = source.slice(start, source.indexOf('  const handlePluginTask =',start));
  const deps = {sessions,messages,and,desc,eq,inArray,isNull,sql,pluginWorkerCompletedAt,pluginWorkerFailedAt,getCurrentDbClientSnapshot:()=>epoch,createOrcaDiagnosticsDeps:()=>({getWorkerFlowStatus:async()=>({isWorking:false,queuedCount:0,queuePaused:false})})};
  const read = new Function(...Object.keys(deps),ts.transpileModule(`${code}\nreturn readPluginWorkerCompletion;`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(...Object.values(deps));
  const outcome = await read(epoch, 'worker', workerStatus);
  expect(outcome.completedAt).toBeNull();
  expect(outcome.failedAt).toBe(expected);
  expect(outcome.status).toBe(workerStatus === 'done' ? 'idle' : workerStatus);
  const view = await getPluginTaskTeam('plugin', 'lead', {
   getCurrentDbClientSnapshot: () => epoch as unknown as CurrentDbClientSnapshot,
   getTask: async (_pluginId, taskId) => ({ taskId }),
   readWorkspace: async () => ({ ok: true, workers: [{ session_id: 'worker', status: workerStatus }] }),
   readWorkerCompletion: read,
   getSession: () => undefined,
   readCapacity: (occupiedSlots) => ({ hardLimit: 4, occupiedSlots, remainingSlots: 4 - occupiedSlots }),
   inputQueue: {
    ensureQueueRestored: async () => undefined,
    isQueueRestored: () => true,
    getQueueControlSnapshot: () => ({ pendingQueue: [] }),
   },
  });
  expect(view.workers[0]).toMatchObject({status: workerStatus === 'done' ? 'idle' : workerStatus, completedAt: null, failedAt: expected, lastTurnEndedAt: 200});

  const branch = source.slice(source.indexOf("      case 'releaseWorker': {"),source.indexOf("      case 'getTeam': {"));
  const record = {id:'worker',sessionId:'worker',status:sessionStatus};
  const workerRow = {status:workerStatus};
  let selectCount = 0;
  const query = {
   from: () => query,
   innerJoin: () => query,
   where: () => query,
   limit: async () => {
    selectCount += 1;
    if (selectCount === 1) return [record];
    if (selectCount === 2) return [record];
    return [workerRow];
   },
  };
  const releaseEpoch = {client:{drizzle:{select:()=>query}}};
  const archive = vi.fn();
  const releaseBindings = {
   PluginTaskError,
   assertPluginTaskResult: (res: {ok: boolean}) => { if (!res.ok) throw new Error('failed'); },
   getCurrentDbClientSnapshot: () => releaseEpoch,
   eq: () => true,
   and: () => true,
   orcaWorkers: {},
   orcaTeams: {},
   sessions: {},
   service: {completeOperation:(fn:()=>Promise<unknown>)=>fn(), get:async()=>({})},
   readPluginWorkerCompletion: async (_ep: unknown, sessionId: string, st: string) => read(epoch, sessionId, st),
   orcaTeamService: {archiveWorker:async({beforeArchive}:{beforeArchive:()=>Promise<void>})=>{await beforeArchive();archive();return {ok:true,workerId:'worker'};}},
  };
  const release = new Function(...Object.keys(releaseBindings),ts.transpileModule(`return async function(pluginId,request){switch(request.kind){${branch}}}`,{compilerOptions:{target:ts.ScriptTarget.ES2022}}).outputText)(...Object.values(releaseBindings));
  if (expected !== null) {
   await expect(release('plugin',{kind:'releaseWorker',taskId:'lead',workerId:'worker',completedAt:expected})).resolves.toMatchObject({ok:true,workerId:'worker'});
   expect(archive).toHaveBeenCalledTimes(sessionStatus === 'archived' ? 0 : 1);
   await expect(release('plugin',{kind:'releaseWorker',taskId:'lead',workerId:'worker',completedAt:expected - 1})).rejects.toMatchObject({code:'STALE_REVISION'});
  } else {
   await expect(release('plugin',{kind:'releaseWorker',taskId:'lead',workerId:'worker',completedAt:200})).rejects.toMatchObject({code:'STALE_REVISION'});
   expect(archive).not.toHaveBeenCalled();
  }
 } finally {sqlite.close();}
});
