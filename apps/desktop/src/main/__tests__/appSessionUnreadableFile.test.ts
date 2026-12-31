import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, expect, it, vi } from 'vitest';

const profile = vi.hoisted(() => ({ directory: '' }));

vi.mock('../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }),
}));
vi.mock('../userDataPath.js', () => ({ getUserDataDir: () => profile.directory }));

import { commitActiveAppSession, getActiveAppSession } from '../appSessionState.js';

const sessionFile = () => path.join(profile.directory, 'app-session.json');

beforeAll(() => { profile.directory = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-app-session-')); });
afterEach(() => { vi.restoreAllMocks(); });
afterAll(() => { fs.rmSync(profile.directory, { recursive: true, force: true }); });

it('signs in and out while the session file cannot be read, then saves the mode once it can', () => {
  const saved = JSON.stringify({ activeMode: 'local' });
  fs.writeFileSync(sessionFile(), saved);
  const original = fs.readFileSync;
  let failure: string | null = null;
  vi.spyOn(fs, 'readFileSync').mockImplementation(((target: unknown, ...rest: unknown[]) => {
    if (failure && target === sessionFile()) throw Object.assign(new Error(`${failure}: simulated`), { code: failure });
    return (original as (...args: unknown[]) => unknown)(target, ...rest);
  }) as never);

  for (const code of ['EBUSY', 'EPERM', 'EACCES']) {
    failure = code;
    expect(commitActiveAppSession('cloud', `user-${code}`)).toMatchObject({ mode: 'cloud', dataOwnerId: `user-${code}` });
    expect(commitActiveAppSession('signed-out')).toMatchObject({ mode: 'signed-out', dataOwnerId: null });
  }
  failure = null;
  expect(fs.readFileSync(sessionFile(), 'utf8')).toBe(saved);

  commitActiveAppSession('cloud', 'user-2');
  expect(JSON.parse(fs.readFileSync(sessionFile(), 'utf8'))).toEqual({ activeMode: 'cloud' });
});

it('still refuses the change when a readable session file cannot be written', () => {
  const before = getActiveAppSession();
  vi.spyOn(fs, 'openSync').mockImplementation(() => { throw Object.assign(new Error('ENOSPC: simulated'), { code: 'ENOSPC' }); });
  expect(() => commitActiveAppSession('local')).toThrow(/ENOSPC/);
  expect(getActiveAppSession()).toEqual(before);
});
