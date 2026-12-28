import { promises as fs } from 'node:fs';
import path from 'node:path';
import { importBotIdentity, readImportSourceBot, readImportSourceBotIdentity, type SourceReaderDeps } from './sources.js';
import { resolveSourceCli } from './takeover.js';
import { importedProcessEnvironment, runImportedProcess } from './process.js';
import { CompanionImportError, object, string, type ImportItem, type ImportSource } from './types.js';
import type { ImportedImBotTarget } from './imBotConnectionsCore.js';

export interface ImportBotRecord {
  phase: 'stopping' | 'stopped' | 'restoring' | 'connected';
  original?: { present: boolean; value?: unknown };
  changed?: boolean;
  wasLive?: boolean;
  restartRequested?: boolean;
  restarted?: boolean;
}

export interface BotTakeoverTiming { pollMs: number; timeoutMs: number; settleMs: number; sleep(ms: number): Promise<void>; now(): number }

const TIMING: BotTakeoverTiming = {
  pollMs: 2_000, timeoutMs: 120_000, settleMs: 3_000,
  // real-wait: the source gateway is a separate process; there is no event to wait on.
  sleep: ms => new Promise(resolve => setTimeout(resolve, ms)), now: Date.now,
};
const LIVE_STATES = new Set(['connected', 'connecting', 'retrying']);
const STATE_FILE_LIMIT = 4 * 1024 * 1024;

export interface BotTakeoverInput {
  source: ImportSource;
  item: ImportItem;
  target: ImportedImBotTarget;
  record?: ImportBotRecord;
  save(record: ImportBotRecord | undefined): Promise<void>;
  readers: SourceReaderDeps;
  assertOwner(): void;
  timing?: Partial<BotTakeoverTiming>;
  alive?(pid: number): boolean;
}

function processAlive(pid: number): boolean {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}

async function hermesLiveness(source: ImportSource, platform: string, alive: (pid: number) => boolean): Promise<{ live: boolean; parked: boolean }> {
  const named = source.agentId !== 'default' && path.basename(path.dirname(source.root)) === 'profiles';
  let parked = false;
  if (named) try { await fs.access(path.join(source.root, 'gateway.parked')); parked = true; } catch { }
  const files: Array<[string, string]> = [[path.join(source.root, 'gateway_state.json'), platform]];
  if (named) files.push([path.join(path.dirname(path.dirname(source.root)), 'gateway_state.json'), `${source.agentId}:${platform}`]);
  let live = false;
  for (const [file, key] of files) {
    let state: Record<string, unknown>;
    try {
      if ((await fs.stat(file)).size > STATE_FILE_LIMIT) continue;
      state = object(JSON.parse(await fs.readFile(file, 'utf8')));
    } catch { continue; }
    const entry = object(object(state.platforms)[key]);
    const pid = Number(entry.writer_pid ?? state.pid);
    if (LIVE_STATES.has(string(entry.state)) && (!Number.isSafeInteger(pid) || pid <= 0 || alive(pid))) live = true;
  }
  return { live, parked };
}

function nested(keys: string[], value: unknown): Record<string, unknown> {
  return keys.reduceRight<unknown>((child, key) => ({ [key]: child }), value) as Record<string, unknown>;
}

export async function takeOverImportedBot(input: BotTakeoverInput): Promise<string | undefined> {
  const { source, item, target, readers, assertOwner } = input;
  const timing = { ...TIMING, ...input.timing };
  const alive = input.alive ?? processAlive;
  const bot = item.bot;
  if (!bot) return 'IMPORT_IM_BOT_CONNECT_FAILED';
  let record = input.record ? { ...input.record } : undefined;
  const save = async (next: ImportBotRecord | undefined) => { record = next; await input.save(next ? { ...next } : undefined); assertOwner(); };
  if (record?.phase === 'connected') return undefined;
  const key = bot.enabledPath.join('.');
  let cli: Awaited<ReturnType<typeof resolveSourceCli>> | undefined;
  const run = async (args: string[], stdin?: string, timeoutMs = 30_000): Promise<boolean> => {
    cli ??= await resolveSourceCli(source, readers.home, readers.env); assertOwner();
    const env = importedProcessEnvironment(source.kind === 'hermes' ? { HERMES_HOME: source.root }
      : { OPENCLAW_STATE_DIR: source.root, OPENCLAW_CONFIG_PATH: source.configFile }, readers.env);
    try {
      const result = await runImportedProcess({ command: cli.interpreter ?? cli.executable,
        args: cli.interpreter ? ['/d', '/s', '/c', `""${cli.executable}" ${args.join(' ')}"`] : args,
        windowsVerbatimArguments: !!cli.interpreter, cwd: source.root, env, timeoutMs, signal: new AbortController().signal, assertOwner,
        ...(stdin === undefined ? {} : { input: stdin }) });
      assertOwner();
      return result.exitCode === 0;
    } catch (error) {
      assertOwner();
      if (error instanceof CompanionImportError && error.code === 'OWNER_CHANGED') throw error;
      return false;
    }
  };
  const setSwitch = (value: unknown, present = true) => source.kind === 'hermes'
    ? run(present ? ['config', 'set', key, String(value)] : ['config', 'unset', key])
    : run(['config', 'patch', '--stdin'], JSON.stringify(nested(bot.enabledPath, present ? value : null)));
  const liveness = () => source.kind === 'hermes' ? hermesLiveness(source, bot.platform, alive) : Promise.resolve({ live: false, parked: false });
  const restartGateway = () => run(['gateway', 'restart'], undefined, 120_000);
  const restore = async () => {
    if (!record) return;
    if (record.changed && record.original) {
      if (record.phase !== 'restoring') await save({ ...record, phase: 'restoring' });
      try {
        await setSwitch(record.original.value, record.original.present);
        if (!(await readImportSourceBot(source, bot)).enabled) return;
        const { parked } = await liveness();
        if ((record.restartRequested || record.restarted) && !parked && !(await restartGateway())) return;
      } catch (error) {
        if (error instanceof CompanionImportError && error.code === 'OWNER_CHANGED') throw error;
        return;
      }
    }
    await save(undefined);
  };

  try {
    if (record?.phase === 'restoring') { await restore(); return 'IMPORT_IM_BOT_CONNECT_FAILED'; }
    const existing = target.existing();
    if (existing === 'self') { await save({ ...(record ?? {}), phase: 'connected' }); return undefined; }
    if (existing === 'other') { await save(undefined); return 'IMPORT_IM_BOT_IN_USE'; }
    const sameBot = async () => {
      const current = await readImportSourceBotIdentity(source, bot, readers); assertOwner();
      return !!current && current === importBotIdentity(item.credential?.value);
    };
    if (!record) {
      const blocked = await target.preflight(); assertOwner();
      if (blocked) return blocked;
      if (!(await sameBot())) return 'IMPORT_IM_BOT_SOURCE_CHANGED';
      const before = await readImportSourceBot(source, bot); assertOwner();
      const { live } = await liveness();
      await save({ phase: 'stopping', original: { present: before.present, ...(before.present ? { value: before.value } : {}) },
        wasLive: source.kind === 'hermes' ? live : before.enabled });
    } else if (record.phase === 'stopped' && (await readImportSourceBot(source, bot)).enabled) {
      await save({ ...record, phase: 'stopping' });
    }
    if (record!.phase === 'stopping') {
      if ((await readImportSourceBot(source, bot)).enabled) {
        cli ??= await resolveSourceCli(source, readers.home, readers.env); assertOwner();
        if (!record!.changed && !(await sameBot())) { await save(undefined); return 'IMPORT_IM_BOT_SOURCE_CHANGED'; }
        await save({ ...record!, changed: true });
        await setSwitch(false);
        if ((await readImportSourceBot(source, bot)).enabled) {
          await save(undefined);
          return 'IMPORT_IM_BOT_SOURCE_STOP_UNCONFIRMED';
        }
      }
      await save({ ...record!, phase: 'stopped' });
    }
    if (record!.wasLive && source.kind === 'hermes') {
      let state = await liveness();
      if (state.live && !state.parked && !record!.restarted) {
        await save({ ...record!, restartRequested: true });
        if (await restartGateway()) await save({ ...record!, restarted: true });
        state = await liveness();
      }
      const deadline = timing.now() + timing.timeoutMs;
      while (state.live && timing.now() < deadline) {
        await timing.sleep(timing.pollMs); assertOwner();
        state = await liveness();
      }
      if (state.live) return 'IMPORT_IM_BOT_SOURCE_STOP_UNCONFIRMED';
    } else if (record!.wasLive && record!.changed) {
      await timing.sleep(timing.settleMs); assertOwner();
    }
    if ((await readImportSourceBot(source, bot)).enabled) return 'IMPORT_IM_BOT_SOURCE_STOP_UNCONFIRMED';
    const issue = await target.connect(); assertOwner();
    if (!issue) { await save({ ...record!, phase: 'connected' }); return undefined; }
    if (issue === 'IMPORT_IM_BOT_IN_USE') await save(undefined);
    else {
      if (target.existing() === 'self') throw new CompanionImportError('IMPORT_IM_UNAVAILABLE');
      await restore();
    }
    return issue;
  } catch (error) {
    if (error instanceof CompanionImportError && error.code === 'SOURCE_COMMAND_UNAVAILABLE') {
      if (record && !record.changed) await save(undefined);
      return 'SOURCE_COMMAND_UNAVAILABLE';
    }
    throw error;
  }
}
