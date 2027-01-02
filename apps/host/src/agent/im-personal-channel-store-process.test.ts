import assert from 'node:assert/strict';
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  clearPersonalChannelChoice, readPersonalChannelChoice, writePersonalChannelChoice,
} from '../../../desktop/src/main/im/shared/personalChannelStore.ts';

const worker = fileURLToPath(new URL('../test-support/personal-channel-writer.ts', import.meta.url));
const documentName = 'im-personal-channels.json';
const storedDir = (dir: string) => process.platform === 'win32' ? dir.split(path.win32.sep).join(path.posix.sep) : dir;

function fixture(t: TestContext) {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-personal-writers-'));
  const owner = (key: string) => path.join(base, 'owners', key);
  const root = owner('synthetic-owner-a');
  writePersonalChannelChoice('discord', { companionBotId: 'discord-kept' }, root);
  writePersonalChannelChoice('feishu', { companionBotId: 'feishu-old' }, root);
  const children: Array<{ child: ChildProcessWithoutNullStreams; exited: Promise<unknown[]> }> = [];
  function start(target: string, channel: string, action: 'write' | 'clear' | 'core-delete' | 'core-disconnect',
    value: string, barrier: string, revoked = '') {
    const child = spawn(process.execPath, [...process.execArgv, worker, target, channel, action, value, barrier,
      ...(revoked ? [revoked] : [])], { stdio: ['pipe', 'pipe', 'pipe'] });
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const exited = once(child, 'close');
    let errors = '';
    child.stderr.on('data', text => { errors += text; });
    const result = { child, exited, async event() {
      const line = await lines.next();
      assert.equal(line.done, false, errors);
      return line.value;
    } };
    children.push(result);
    return result;
  }
  t.after(async () => {
    for (const { child } of children) { child.stdin.end(); child.kill(); }
    await Promise.all(children.map(({ exited }) => exited));
    fs.rmSync(base, { recursive: true, force: true });
  });
  const stored = (target = root) => JSON.parse(fs.readFileSync(path.join(target, documentName), 'utf8'));
  return { base, owner, root, start, stored };
}

test('a Desktop regional clear waits for a paused Host write and keeps both choices', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  writePersonalChannelChoice('wecom', { companionBotId: 'wecom-old' }, f.root);
  const host = f.start(f.root, 'telegram', 'write', 'telegram-new', 'publication');
  assert.equal(await host.event(), 'paused');
  const desktop = f.start(f.root, 'wecom', 'clear', '', 'contend');
  assert.equal(await desktop.event(), 'blocked');
  host.child.stdin.end('release');
  assert.equal(await host.event(), 'done');
  assert.equal(await desktop.event(), 'cleared');
  assert.deepEqual(f.stored().channels, {
    telegram: { projectDir: null, companionBotId: 'telegram-new' },
    feishu: { projectDir: null, companionBotId: 'feishu-old' },
    discord: { projectDir: null, companionBotId: 'discord-kept' },
  });
});

test('a same-channel Feishu clear after a paused companion switch gets its own generation', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  assert.equal(f.stored().feishuCardGeneration, 1);
  const host = f.start(f.root, 'feishu', 'write', 'feishu-new', 'publication');
  assert.equal(await host.event(), 'paused');
  const other = f.start(f.root, 'feishu', 'clear', '', 'contend');
  assert.equal(await other.event(), 'blocked');
  host.child.stdin.end('release');
  assert.equal(await host.event(), 'done');
  assert.equal(await other.event(), 'cleared');
  const document = f.stored();
  assert.equal(document.channels.feishu, undefined);
  assert.equal(document.feishuCardGeneration, 3);
  assert.deepEqual(document.channels.discord, { projectDir: null, companionBotId: 'discord-kept' });
});

test('a writer whose admission is revoked while it waits for the lock writes nothing', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const revoked = path.join(f.base, 'revoked');
  const holder = f.start(f.root, 'telegram', 'write', 'telegram-holder', 'publication');
  assert.equal(await holder.event(), 'paused');
  const late = f.start(f.root, 'dingtalk', 'write', 'dingtalk-late', 'contend', revoked);
  assert.equal(await late.event(), 'blocked');
  fs.writeFileSync(revoked, '');
  holder.child.stdin.end('release');
  assert.equal(await holder.event(), 'done');
  assert.equal(await late.event(), 'error:IM writer revoked');
  assert.equal(f.stored().channels.dingtalk, undefined);
  assert.equal(f.stored().channels.telegram.companionBotId, 'telegram-holder');
});

test('an uncontended writer fails busy instead of overwriting a paused holder', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const holder = f.start(f.root, 'telegram', 'write', 'telegram-holder', 'publication');
  assert.equal(await holder.event(), 'paused');
  const before = fs.readFileSync(path.join(f.root, documentName));
  const busy = f.start(f.root, 'wecom', 'write', 'wecom-busy', 'none');
  assert.equal(await busy.event(), 'error:IM_PERSONAL_CHANNELS_BUSY');
  assert.deepEqual(fs.readFileSync(path.join(f.root, documentName)), before);
  holder.child.stdin.end('release');
  assert.equal(await holder.event(), 'done');
  assert.equal(f.stored().channels.wecom, undefined);
});

test('a killed holder releases the lock without publishing its snapshot', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const holder = f.start(f.root, 'telegram', 'write', 'telegram-killed', 'publication');
  assert.equal(await holder.event(), 'paused');
  holder.child.kill('SIGKILL');
  holder.child.stdin.end();
  await holder.exited;
  const next = f.start(f.root, 'wecom', 'write', 'wecom-after', 'none');
  assert.equal(await next.event(), 'done');
  assert.deepEqual(f.stored().channels, {
    feishu: { projectDir: null, companionBotId: 'feishu-old' },
    wecom: { projectDir: null, companionBotId: 'wecom-after' },
    discord: { projectDir: null, companionBotId: 'discord-kept' },
  });
});

test('another account root is not blocked by a paused holder', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const holder = f.start(f.root, 'telegram', 'write', 'telegram-holder', 'publication');
  assert.equal(await holder.event(), 'paused');
  const other = f.owner('synthetic-owner-b');
  const switched = f.start(other, 'telegram', 'write', 'telegram-other', 'contend');
  assert.equal(await switched.event(), 'done');
  assert.equal(readPersonalChannelChoice('telegram', other).companionBotId, 'telegram-other');
  assert.equal(readPersonalChannelChoice('telegram', f.root).companionBotId, null);
  holder.child.stdin.end('release');
  assert.equal(await holder.event(), 'done');
  assert.equal(readPersonalChannelChoice('telegram', other).companionBotId, 'telegram-other');
});

test('deleting the old companion keeps a new companion published while the delete waited', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const project = path.join(f.base, 'synthetic-project');
  writePersonalChannelChoice('feishu', { projectDir: project, companionBotId: 'companion-a' }, f.root);
  assert.equal(f.stored().feishuCardGeneration, 2);
  const host = f.start(f.root, 'feishu', 'write', 'companion-b', 'publication');
  assert.equal(await host.event(), 'paused');
  const desktop = f.start(f.root, 'feishu', 'core-delete', 'companion-a', 'contend');
  assert.equal(await desktop.event(), 'blocked');
  host.child.stdin.end('release');
  assert.equal(await host.event(), 'done');
  assert.equal(await desktop.event(), 'result:["changed:feishu:companion-b"]');
  const document = f.stored();
  assert.deepEqual(document.channels.feishu, { projectDir: storedDir(project), companionBotId: 'companion-b' });
  assert.equal(document.feishuCardGeneration, 3);
  assert.deepEqual(document.channels.discord, { projectDir: null, companionBotId: 'discord-kept' });
});

test('deleting the current companion still clears it and keeps the project', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  const project = path.join(f.base, 'synthetic-project');
  writePersonalChannelChoice('feishu', { projectDir: project }, f.root);
  const desktop = f.start(f.root, 'feishu', 'core-delete', 'feishu-old', 'none');
  assert.equal(await desktop.event(), 'result:["changed:feishu:null"]');
  assert.deepEqual(f.stored().channels.feishu, { projectDir: storedDir(project), companionBotId: null });
  assert.equal(f.stored().feishuCardGeneration, 2);
});

test('a disconnect cleanup that times out on a stuck holder reports nothing cleared and keeps the file', { timeout: 30_000 }, async t => {
  const f = fixture(t);
  writePersonalChannelChoice('wecom', { companionBotId: 'wecom-old' }, f.root);
  const holder = f.start(f.root, 'telegram', 'write', 'telegram-holder', 'publication');
  assert.equal(await holder.event(), 'paused');
  const before = fs.readFileSync(path.join(f.root, documentName));
  const desktop = f.start(f.root, 'wecom', 'core-disconnect', '', 'none');
  assert.equal(await desktop.event(),
    'result:["warn:clear personal channel state for wecom failed: IM_PERSONAL_CHANNELS_BUSY"]');
  assert.deepEqual(fs.readFileSync(path.join(f.root, documentName)), before);
  holder.child.stdin.end('release');
  assert.equal(await holder.event(), 'done');
  assert.equal(f.stored().channels.wecom.companionBotId, 'wecom-old');
  const retry = f.start(f.root, 'wecom', 'core-disconnect', '', 'none');
  assert.equal(await retry.event(), 'result:["changed:wecom:null"]');
  assert.equal(f.stored().channels.wecom, undefined);
});

test('a corrupt choices file is neither reset by clear nor overwritten by write', t => {
  const f = fixture(t);
  const file = path.join(f.root, documentName);
  fs.writeFileSync(file, '{"channels":');
  assert.equal(clearPersonalChannelChoice('discord', f.root), false);
  assert.throws(() => writePersonalChannelChoice('wecom', { companionBotId: 'wecom-new' }, f.root), SyntaxError);
  assert.equal(fs.readFileSync(file, 'utf8'), '{"channels":');
});
