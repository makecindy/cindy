import { once } from 'node:events';
import fs from 'node:fs/promises';
import path from 'node:path';
import type { TestContext } from 'node:test';
import { mock } from 'node:test';
import { createIpcError } from '../../../desktop/src/shared/ipc-errors.js';
import { migrationScope } from '../../../desktop/src/main/task-migration/journal.js';
import { configureWindowsDirectoryPin } from '../../../desktop/src/main/utils/pinnedDirectory.js';
import { createArrivalQueue } from './taskArrivalQueue.js';
import { taskCopyHost } from './taskCopyHost.js';
import { captureLinkLogs, copyMaintenance, startCopyLink } from './taskCopyLive.js';

if (process.env.CINDY_TASK_COPY_WINDOWS_PIN_BINARY) {
  configureWindowsDirectoryPin(process.env.CINDY_TASK_COPY_WINDOWS_PIN_BINARY);
}
if (!process.send) throw new Error('relay url missing');
let url = process.argv[2] ?? '';
let mode = process.argv[3] ?? '';
if (url === '--standby') {
  if (!process.connected) process.exit(0);
  const exitIdle = () => process.exit(0);
  process.once('disconnect', exitIdle);
  const bootPromise = once(process, 'message') as Promise<[{ op?: string; url?: string; mode?: string }]>;
  process.send({ op: 'standby' });
  const [boot] = await bootPromise;
  process.off('disconnect', exitIdle);
  if (boot?.op !== 'boot' || !boot.url) throw new Error('relay url missing');
  url = boot.url;
  mode = boot.mode ?? '';
}
const modes = new Set(mode.split('+'));
if (!url) throw new Error('relay url missing');
const steps: Array<() => unknown> = [];
const context = { after: (step: () => unknown) => { steps.push(step); }, mock } as unknown as TestContext;
let link: Awaited<ReturnType<typeof startCopyLink>> | undefined;
const sent: string[] = [];
let failEnqueue: 'before' | 'after' | undefined;
let arrival: ReturnType<typeof createArrivalQueue> | undefined;
process.env.CINDY_HOST_DEVICE_NAME = 'Peer Host';
const f = await taskCopyHost(context, {}, { deviceId: 'peer', remote: 'self', taskLink: () => link, bindings: modes.has('bound'),
  ...(modes.has('arrival') && { queue: (raw, lease) => {
    const queue = createArrivalQueue(raw, sent, { profile: lease.profile, current: () => lease });
    arrival = queue;
    steps.push(() => queue.dispose());
    const enqueue = queue.enqueue;
    queue.enqueue = (async (...args: Parameters<typeof enqueue>) => {
      const when = failEnqueue;
      failEnqueue = undefined;
      if (when === 'before') throw new Error('synthetic enqueue failure');
      const result = await enqueue(...args);
      if (when === 'after') throw new Error('synthetic lost enqueue reply');
      return result;
    }) as typeof enqueue;
    return queue;
  } }) });
captureLinkLogs(path.join(f.profile, 'logs'));
const maintenance = copyMaintenance();
link = await startCopyLink(step => { steps.push(step); }, f.profile, 'peer', url, f.state, undefined, maintenance.drain);
let rollback = false;
let unready: (() => void) | undefined;
const tx = f.client.tx.bind(f.client);
f.client.tx = (async (name: string, input: unknown, transfer?: unknown[], check?: () => void) => {
  if (rollback && name === 'session.importShare') {
    rollback = false;
    f.hold();
    f.state.held = false;
  }
  return tx(name, input, transfer, check);
}) as typeof f.client.tx;

process.on('message', async (message: { op: string; id?: string }) => {
  if (message.op === 'rollback-next-import') rollback = true;
  if (message.op === 'hold-next-restore' && f.bindings) {
    const schedules = f.bindings.schedules;
    const restore = schedules.restore;
    schedules.restore = (input, move, check) => {
      schedules.restore = restore;
      f.hold();
      return restore(input, move, check);
    };
  }
  if (message.op === 'unready-after-first-restore' && f.bindings) {
    const schedules = f.bindings.schedules;
    const restore = schedules.restore;
    let calls = 0;
    unready = () => { schedules.restore = restore; };
    schedules.restore = (input, move, check) => ++calls < 2 ? restore(input, move, check)
      : Promise.reject(createIpcError('PRECONDITION_FAILED', 'Host scheduler is not ready'));
  }
  if (message.op === 'fail-next-goal-resume' && f.bindings) {
    const goals = f.bindings.goals;
    const resume = goals.resume;
    goals.resume = id => {
      goals.resume = resume;
      f.bindingLog.push('goal-resume-failed:' + id);
      return Promise.reject(new Error('synthetic goal resume failure'));
    };
  }
  if (message.op === 'owners-away-after-goal-import' && f.bindings) {
    const goals = f.bindings.goals;
    const importMoved = goals.importMoved;
    goals.importMoved = async (state, check) => {
      goals.importMoved = importMoved;
      f.bindingLog.push('goal-import:' + state.sessionId);
      const imported = await importMoved(state, check);
      f.ownersAway.on = true;
      return imported;
    };
  }
  if (message.op === 'pause-goal' && f.bindings && message.id) await f.bindings.resumeThenPauseGoal(message.id);
  if (message.op === 'release') {
    f.ownersAway.on = false;
    f.state.held = false;
    unready?.();
    unready = undefined;
  }
  if (message.op === 'bindings') {
    process.send!({ op: message.op, log: f.bindingLog,
      schedules: f.raw.prepare(`SELECT id, name, status, target_session_id AS target, working_dir AS workingDir,
        next_fire_at AS nextFireAt FROM schedules ORDER BY name`).all(),
      goals: f.raw.prepare('SELECT session_id AS sessionId, status, last_reason AS reason, objective FROM session_goals').all() });
    return;
  }
  if (message.op === 'maintain') maintenance.begin();
  if (message.op === 'resume') maintenance.end();
  if (message.op === 'project') {
    const project = path.join(f.root, 'existing-project');
    await fs.mkdir(project);
    await fs.writeFile(path.join(project, 'note.md'), 'kept');
    f.raw.prepare('INSERT INTO recent_workdirs (path, last_used_at) VALUES (?, ?)').run(project, 1);
    process.send!({ op: message.op, project });
    return;
  }
  if (message.op === 'fail-before' || message.op === 'fail-after') failEnqueue = message.op === 'fail-before' ? 'before' : 'after';
  if (message.op === 'tamper') {
    f.raw.prepare("UPDATE sessions SET status = 'archived' WHERE id = ?").run(message.id);
    f.raw.prepare('UPDATE messages SET rewind_at = 1 WHERE session_id = ? AND client_id = ?').run(message.id, 'task-move-continue:' + message.id);
  }
  if (message.op === 'inspect') {
    const record = message.id ? migrationScope().readIncoming(message.id) : null;
    const rows = f.raw.prepare(`SELECT s.id, s.working_dir AS workingDir,
      (SELECT group_concat(content, ' ') FROM (SELECT m.content FROM messages m WHERE m.session_id = s.id ORDER BY m.created_at, m.id)) AS content,
      (SELECT json_group_array(m.client_id) FROM messages m WHERE m.session_id = s.id) AS clients
      FROM sessions s WHERE s.agent_kind = 'acp'`).all();
    process.send!({ op: message.op, rows, stage: record?.stage ?? null, commitPending: record?.commitPending ?? null,
      move: record?.move ?? null, prompt: record?.copyProof?.prompt ?? null, sent,
      modes: f.raw.prepare('SELECT permission_mode AS permissionMode, plan_mode_enabled AS planMode FROM sessions WHERE id = ?').get(message.id ?? ''),
      dispatched: (({ permissionMode, planMode }) => ({ permissionMode, planMode }))(arrival?.maker.sessions.get(message.id)?.options ?? {}),
      profile: f.profile, media: f.raw.prepare("SELECT hash FROM media_refs WHERE ref_id = ? AND ref_kind = 'session-attachment'").pluck().all(message.id ?? '') });
    return;
  }
  process.send!({ op: message.op });
});
process.once('disconnect', async () => {
  while (steps.length) await steps.pop()!();
  process.exit(0);
});
process.send({ op: 'ready', pid: process.pid });
