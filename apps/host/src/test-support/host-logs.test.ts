import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { readSanitizedHostLogs } from './host-logs.js';

function profileWithLog(context: TestContext) {
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-logs-'));
  context.after(() => {
    context.mock.reset();
    fs.rmSync(profile, { recursive: true, force: true });
  });
  const dir = path.join(profile, 'logs');
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, 'main-2027-01-01.log'), 'started token=abc');
  return { profile, dir };
}

test('a log file that the running Host renames right after the listing is read under its new name', context => {
  const { profile, dir } = profileWithLog(context);
  const temporary = path.join(dir, '.current.log.123.tmp');
  fs.writeFileSync(temporary, 'pointer');
  const list = fs.readdirSync.bind(fs) as (dir: string) => string[];
  const listing = context.mock.method(fs, 'readdirSync', ((target: string) => {
    const names = list(target);
    if (fs.existsSync(temporary)) fs.renameSync(temporary, path.join(dir, 'current.log'));
    return names;
  }) as typeof fs.readdirSync);
  assert.equal(readSanitizedHostLogs(profile), '\n--- logs/current.log ---\npointer\n--- logs/main-2027-01-01.log ---\nstarted [redacted]');
  assert.equal(listing.mock.callCount(), 2);
});

test('a log file that is listed again and still cannot be found is reported', context => {
  const { profile, dir } = profileWithLog(context);
  const list = fs.readdirSync.bind(fs) as (dir: string) => string[];
  const listing = context.mock.method(fs, 'readdirSync', ((target: string) => [...list(target), 'missing.log']) as typeof fs.readdirSync);
  assert.throws(() => readSanitizedHostLogs(profile), { code: 'ENOENT', path: path.join(dir, 'missing.log') });
  assert.equal(listing.mock.callCount(), 2);
});

test('the space files that the running Host creates and removes with every log line are not read', context => {
  const { profile, dir } = profileWithLog(context);
  const list = fs.readdirSync.bind(fs) as (dir: string) => string[];
  const listing = context.mock.method(fs, 'readdirSync', ((target: string) => ['.main-log-reserve-123-0-abc', ...list(target)]) as typeof fs.readdirSync);
  assert.equal(fs.existsSync(path.join(dir, '.main-log-reserve-123-0-abc')), false);
  assert.equal(readSanitizedHostLogs(profile), '\n--- logs/main-2027-01-01.log ---\nstarted [redacted]');
  assert.equal(listing.mock.callCount(), 1);
});
