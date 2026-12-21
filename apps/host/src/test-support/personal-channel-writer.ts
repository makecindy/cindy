import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createPersonalChannelCore } from '../../../desktop/src/main/im/shared/personalChannelCore.ts';
import {
  clearPersonalChannelChoice, clearPersonalChannelCompanion, listPersonalChannelsForCompanion, readPersonalChannelChoice,
  writePersonalChannelChoice, type PersonalChannel,
} from '../../../desktop/src/main/im/shared/personalChannelStore.ts';

const [root, channel, action, value, barrier, revokedMarker] = process.argv.slice(2) as [string, PersonalChannel, string, string, string, string | undefined];
const notify = (event: string) => fs.writeSync(1, event + '\n');
function pause() {
  notify('paused');
  const result = spawnSync(process.execPath, ['-e', "process.stdin.once('data', () => process.exit(0))"], {
    stdio: [0, 'ignore', 'inherit'], timeout: 20_000,
  });
  if (result.status !== 0) throw new Error('Writer was not released');
}
if (barrier === 'publication') {
  const rename = fs.renameSync;
  fs.renameSync = (from, to) => {
    if (path.basename(String(to)) === 'im-personal-channels.json') pause();
    rename(from, to);
  };
} else if (barrier === 'contend') {
  const exec = DatabaseSync.prototype.exec;
  DatabaseSync.prototype.exec = function(sql) {
    if (sql === 'BEGIN IMMEDIATE') {
      exec.call(this, 'PRAGMA busy_timeout = 0');
      try { return exec.call(this, sql); }
      catch (error) {
        if ((error as { errcode?: number }).errcode !== 5) throw error;
        notify('blocked');
        exec.call(this, 'PRAGMA busy_timeout = 10000');
      }
    }
    return exec.call(this, sql);
  };
}
const admit = revokedMarker ? () => { if (fs.existsSync(revokedMarker)) throw new Error('IM writer revoked'); } : undefined;
function desktopCore(events: string[]) {
  return createPersonalChannelCore({
    activeOwnerKey: () => 'synthetic-owner-a',
    assertOwnerSettled: () => {},
    assertWritable: () => {},
    syncProjectWorkspaces: async () => {},
    listProjects: async () => [],
    projectAlias: () => null,
    projectModel: async () => null,
    readChoice: target => readPersonalChannelChoice(target, root),
    writeChoice: (target, patch) => { writePersonalChannelChoice(target, patch, root, admit); },
    clearChoice: target => clearPersonalChannelChoice(target, root, admit),
    clearCompanion: (target, botId) => clearPersonalChannelCompanion(target, botId, root, admit),
    listChannelsForCompanion: botId => listPersonalChannelsForCompanion(botId, root),
    readBotStatus: async () => 'active',
    withBotLocks: (_ids, run) => run(),
    switchReplyTarget: async () => { throw new Error('[PRECONDITION_FAILED] Host owns this IM provider'); },
    emitChanged: state => { events.push(`changed:${state.channel}:${state.companionBotId ?? 'null'}`); },
    log: { info() {}, warn: message => { events.push('warn:' + message); } },
  });
}
if (action === 'core-delete' || action === 'core-disconnect') {
  const events: string[] = [];
  const core = desktopCore(events);
  if (action === 'core-delete') await core.clearForCompanion(value, 'synthetic-owner-a');
  else await core.clearState(channel, 'synthetic-owner-a');
  notify('result:' + JSON.stringify(events));
} else try {
  if (action === 'clear') notify(clearPersonalChannelChoice(channel, root, admit) ? 'cleared' : 'unchanged');
  else { writePersonalChannelChoice(channel, { companionBotId: value }, root, admit); notify('done'); }
} catch (error) {
  notify('error:' + (error instanceof Error ? error.message : String(error)));
}
