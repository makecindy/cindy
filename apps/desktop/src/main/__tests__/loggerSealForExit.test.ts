import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { isPackaged: true, getVersion: () => 'test', getPath: () => '' },
}));

import { __testing, createLogger, initLogger, sealLogsForExit } from '../logger.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-log-seal-'));
const sessions = path.join(root, 'sessions');
const session = (index: number) => `0000${String(index).padStart(4, '0')}-0000-4000-8000-000000000000`;
afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function tree(directory: string): Array<[string, number, string]> {
  return fs.readdirSync(directory, { recursive: true, encoding: 'utf8' }).sort().map((name) => {
    const file = path.join(directory, name);
    const stat = fs.statSync(file);
    return [name, stat.mtimeMs, stat.isFile() ? fs.readFileSync(file, 'utf8') : ''];
  });
}

it('leaves the task logs final and stays on the same day once the logs are sealed', async () => {
  for (let index = 100; index < 160; index++) {
    const old = path.join(sessions, session(index));
    fs.mkdirSync(old, { recursive: true });
    fs.writeFileSync(path.join(old, '2020-01-01.ndjson'), '{}\n');
    fs.utimesSync(path.join(old, '2020-01-01.ndjson'), 1, 1);
  }
  let removing = 0;
  const remove = fs.promises.rm.bind(fs.promises);
  const removal = vi.spyOn(fs.promises, 'rm').mockImplementation(async (...args) => {
    removing++;
    // real-wait: hold a real removal open while the logs are being sealed
    await delay(50);
    await remove(...args);
    removing--;
  });
  let trimming = 0;
  const unlink = fs.promises.unlink.bind(fs.promises);
  vi.spyOn(fs.promises, 'unlink').mockImplementation(async (file) => {
    trimming++;
    // real-wait: hold a real removal of an expired task log open while the logs are being sealed
    await delay(200);
    await unlink(file);
    trimming--;
  });
  vi.useFakeTimers({ toFake: ['Date'], now: new Date(2026, 11, 31, 23, 59, 50) });
  initLogger({ isDev: false, level: 'trace', logDir: root });
  const expired = ['2020-01-01.ndjson', '2020-01-02.ndjson'].map((name) => path.join(sessions, session(0), name));
  fs.mkdirSync(path.join(sessions, session(0)), { recursive: true });
  for (const file of expired) fs.writeFileSync(file, '{}\n');
  for (let index = 0; index < 40; index++) createLogger(`maker/s:${session(index)}`).info('running');
  await vi.waitFor(() => expect(trimming).toBe(1));
  await vi.waitFor(() => expect(removing).toBe(1));
  const reserves = () => fs.readdirSync(root).filter((name) => name.startsWith('.main-log-reserve-'));
  createLogger('host').info('still being written');
  expect(reserves()).toHaveLength(1);
  const sealing = sealLogsForExit();
  expect(reserves()).toEqual([]);
  const left = '.main-log-reserve-999999999-0-left';
  fs.writeFileSync(path.join(root, left), '{}');
  await sealing;
  expect(removing).toBe(0);
  expect(trimming).toBe(0);
  expect(expired.filter((file) => fs.existsSync(file))).toHaveLength(1);
  const removed = removal.mock.calls.length;
  expect(removed).toBeLessThan(60);
  const sealed = tree(sessions);
  const running = sealed.filter(([, , text]) => text.includes('running'));
  expect(running).toHaveLength(40);

  vi.setSystemTime(new Date(2027, 0, 1, 0, 0, 10));
  createLogger(`maker/s:${session(0)}`).info('process exited');
  createLogger(`maker/s:${session(99)}`).info('late task');
  createLogger('host').warn('late line');
  expect(reserves()).toEqual([left]);
  const read = (name: string) => fs.readFileSync(path.join(root, name), 'utf8');
  await vi.waitFor(() => {
    expect(read('agent-2026-12-31.ndjson')).toContain('process exited');
    expect(read('agent-2026-12-31.ndjson')).toContain('late task');
    expect(read('main-2026-12-31.log')).toContain('late line');
  });
  const full = fs.statSync(path.join(root, 'main-2026-12-31.log')).size;
  __testing.setMainLogDayByteLimit(full + 10);
  createLogger('host').info('over the daily limit');
  await vi.waitFor(() => expect(read('main-2026-12-31.log')).toContain(`size limit (${full + 10} bytes) reached`));
  expect(read('main-2026-12-31.log')).not.toContain('over the daily limit');
  expect(reserves()).toEqual([left]);
  expect(tree(sessions)).toEqual(sealed);
  expect(removal).toHaveBeenCalledTimes(removed);
  expect(fs.readdirSync(root).filter((name) => name.includes('2027'))).toEqual([]);
  expect(fs.readlinkSync(path.join(root, 'current.log'))).toBe('main-2026-12-31.log');
});
