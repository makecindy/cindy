import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  NOTICE_MAX_MS,
  chainDirectory,
  detachStartupNoticeChain,
  isStartupNoticeEnded,
  markStartupNoticeDone,
  markStartupNoticeStart,
  readStartupNoticeChain,
  startupNoticeDone,
  type ChainEnvironment,
} from '../startupNoticeChain.js';

const uid = process.getuid?.();
const posix = uid !== undefined;
let root: string;
let clock: number;
let live: Set<number>;
let updating: boolean;

function environment(): ChainEnvironment {
  return { root, uid, now: () => clock, alive: pid => live.has(pid), updating: () => updating };
}

const mark = (extra: Partial<Parameters<typeof markStartupNoticeStart>[0]> = {}) => markStartupNoticeStart({
  region: 'global', platform: 'darwin', text: 'Starting Cindy…',
  update: { source: '/s', appData: '/a', region: 'global' }, environment: environment(), ...extra,
});

const directory = () => chainDirectory(root, 'global', uid);

beforeEach(() => {
  root = realpathSync(mkdtempSync(join(tmpdir(), 'notice-chain-')));
  clock = 1_000_000;
  live = new Set([9001]);
  updating = false;
});

afterEach(() => {
  startupNoticeDone();
  rmSync(root, { recursive: true, force: true });
});

describe('startup notice chain', () => {
  it('writes start, text, and Windows-only update probe into a private directory, and skips Linux', () => {
    mark({ platform: 'linux' });
    expect(existsSync(directory())).toBe(false);

    mark({ platform: 'darwin' });
    expect(readFileSync(join(directory(), 'start'), 'utf8')).toBe(String(clock));
    expect(readFileSync(join(directory(), 'text'), 'utf8')).toBe('Starting Cindy…');
    expect(existsSync(join(directory(), 'update.json'))).toBe(false);
    if (posix) expect(lstatSync(directory()).mode & 0o777).toBe(0o700);
    expect(readStartupNoticeChain('global', environment())).toEqual({
      directory: directory(), startedAt: clock, text: 'Starting Cindy…', update: undefined,
    });

    startupNoticeDone();
    expect(existsSync(directory())).toBe(false);

    mark({ platform: 'win32' });
    expect(readStartupNoticeChain('global', environment())?.update).toEqual({ source: '/s', appData: '/a', region: 'global' });
  });

  it('keeps the original start clock across handoff gap or active notice, and starts fresh after done or stale', () => {
    mark({ startedAt: clock - 2500 });
    clock += 5000;
    mark();
    expect(readFileSync(join(directory(), 'start'), 'utf8')).toBe('997500');

    clock += 30_000;
    mark();
    expect(readFileSync(join(directory(), 'start'), 'utf8')).toBe(String(clock));

    writeFileSync(join(directory(), 'notice'), '9001');
    clock += 60_000;
    mark();
    expect(existsSync(join(directory(), 'notice'))).toBe(true);

    live.clear();
    clock += 60_000;
    mark();
    expect(existsSync(join(directory(), 'notice'))).toBe(false);

    writeFileSync(join(directory(), 'spawned'), '');
    startupNoticeDone();
    expect(existsSync(join(directory(), 'done'))).toBe(true);
    expect(readStartupNoticeChain('global', environment())).toBeUndefined();

    clock += 1000;
    mark();
    expect(existsSync(join(directory(), 'done'))).toBe(false);
  });

  it.runIf(posix)('refuses untrusted directories and symlinks', () => {
    mkdirSync(directory(), { mode: 0o755 });
    chmodSync(directory(), 0o755);
    mark();
    expect(readStartupNoticeChain('global', environment())).toBeUndefined();
    rmSync(directory(), { recursive: true });
    const target = mkdtempSync(join(root, 'elsewhere-'));
    symlinkSync(target, directory());
    mark();
    expect(existsSync(join(target, 'start'))).toBe(false);
    expect(readStartupNoticeChain('global', environment())).toBeUndefined();
  });

  it('reports end reasons for done, closed, gone, timeout, and Windows update', () => {
    mark({ platform: 'win32' });
    const chain = readStartupNoticeChain('global', environment())!;
    expect(isStartupNoticeEnded(chain.directory, environment(), chain.startedAt, chain.update)).toBeUndefined();
    updating = true;
    expect(isStartupNoticeEnded(chain.directory, environment(), chain.startedAt, chain.update)).toBe('updating');
    updating = false;
    clock += NOTICE_MAX_MS + 1;
    expect(isStartupNoticeEnded(chain.directory, environment(), chain.startedAt, chain.update)).toBe('timeout');
    clock = chain.startedAt + 1000;
    writeFileSync(join(chain.directory, 'closed'), '');
    expect(isStartupNoticeEnded(chain.directory, environment(), chain.startedAt, chain.update)).toBe('closed');
    expect(readStartupNoticeChain('global', environment())).toBeUndefined();
    rmSync(join(chain.directory, 'closed'));
    writeFileSync(join(chain.directory, 'done'), '');
    expect(isStartupNoticeEnded(chain.directory, environment(), chain.startedAt, chain.update)).toBe('done');
    rmSync(chain.directory, { recursive: true });
    expect(isStartupNoticeEnded(chain.directory, environment(), chain.startedAt, chain.update)).toBe('gone');
  });

  it('never throws when the temp root cannot be used', () => {
    expect(() => markStartupNoticeStart({
      region: 'global', platform: 'darwin', text: 'x',
      environment: { ...environment(), root: join(root, 'missing', 'deeper') },
    }).done()).not.toThrow();
  });

  it('detaches handoff/relaunch exits without closing the chain and lets another process mark done', () => {
    mark({ platform: 'darwin' });
    writeFileSync(join(directory(), 'spawned'), '');
    detachStartupNoticeChain();
    startupNoticeDone();
    expect(existsSync(join(directory(), 'done'))).toBe(false);
    expect(readStartupNoticeChain('global', environment())).toBeDefined();

    markStartupNoticeDone('global', 'darwin', environment());
    expect(existsSync(join(directory(), 'done'))).toBe(true);
    expect(readStartupNoticeChain('global', environment())).toBeUndefined();
  });
});
