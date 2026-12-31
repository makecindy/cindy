import { appendFileSync } from 'node:fs';
import { isMainThread } from 'node:worker_threads';
const file = process.env.CINDY_EXIT_MARKS;
globalThis.__exitMark = (name, extra) => {
  if (file && isMainThread) appendFileSync(file, JSON.stringify({ at: performance.timeOrigin + performance.now(), pid: process.pid, name, ...extra }) + '\n');
};
if (file && isMainThread) process.prependOnceListener('SIGTERM', () => globalThis.__exitMark('sigterm'));
