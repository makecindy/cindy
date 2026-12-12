import assert from 'node:assert/strict';
import { openLog, position, prefixDigest, readRange } from './mac-update-log.ts';

export type LogLine = { text: string; at?: number };
export type LinuxOutcome =
  | { kind: 'install-failed'; failedAt: number; installer: string[] }
  | { kind: 'installed'; startedAt: number; exits: { pid: number; alive: number }[]; retried: boolean; verifiedPid: number | null };

const months = 'JanFebMarAprMayJunJulAugSepOctNovDec';
const stamp = /^\[(?:Mon|Tue|Wed|Thu|Fri|Sat|Sun) ([A-Z][a-z]{2}) +(\d{1,2}) (\d\d):(\d\d):(\d\d) UTC (\d{4})\] (.+)$/;

export function parseLinuxLog(text: string): LogLine[] {
  return text.split('\n').slice(0, -1).flatMap(line => {
    const match = stamp.exec(line);
    if (match) {
      const month = months.indexOf(match[1]) / 3;
      assert.ok(Number.isInteger(month), 'update log clock');
      return [{ at: Date.UTC(+match[6], month, +match[2], +match[3], +match[4], +match[5]) / 1000, text: match[7] }];
    }
    const installer = /^Cindy: (.+)$/.exec(line);
    return installer ? [{ text: installer[1] }] : [];
  });
}

export async function linuxUpdateLog(file: string) {
  const before = await position(file);
  let identity = before;
  return async function lines(): Promise<LogLine[]> {
    const log = await openLog(file);
    if (!log) { assert.ok(!identity, 'update log disappeared'); return []; }
    try {
      const stat = await log.stat({ bigint: true });
      identity ??= { ...stat, boundary: '' };
      const offset = before?.size ?? 0n;
      assert.ok(stat.isFile() && identity.dev === stat.dev && identity.ino === stat.ino && stat.size >= offset, 'update log replaced or truncated');
      const length = Number(stat.size - offset);
      assert.ok(length <= 1024 * 1024, 'update log exceeded observation budget');
      const bytes = length ? await readRange(log, Number(offset), length) : Buffer.alloc(0);
      if (before) assert.equal(await prefixDigest(log, Number(offset)), before.boundary, 'update log boundary changed');
      return parseLinuxLog(bytes.toString('utf8'));
    } finally { await log.close(); }
  };
}

export function linuxOutcome(lines: LogLine[], w0: number): LinuxOutcome | undefined {
  const starts = lines.filter(line => line.at && line.text.startsWith('Update script started, waiting for PID '));
  if (!starts.length) return;
  assert.deepEqual(starts.map(line => line.text), ['Update script started, waiting for PID ' + w0], 'multiple or unrelated updaters');
  const trace = lines.slice(lines.indexOf(starts[0]) + 1), texts = trace.map(line => line.text);
  assert.ok(!trace.some(line => line.at && /sending SIGKILL|^FATAL:/.test(line.text)), 'updater forced exit or failed');
  const exited = texts.indexOf('Process ' + w0 + ' exited, waiting for filesystem to settle');
  const code = trace.findIndex(line => line.at && /^install exit code: \d+$/.test(line.text));
  if (exited < 0 || code < exited) return;
  if (texts[code] !== 'install exit code: 0') {
    const failed = texts.indexOf('INSTALL FAILED — relaunching previous binary');
    if (failed < code) return;
    return { kind: 'install-failed', failedAt: trace[failed].at!, installer: trace.slice(exited, code).filter(line => !line.at).map(line => line.text) };
  }
  const start = trace.findIndex(line => line.at && line.text.startsWith('Starting app: '));
  const verified = /^PROCESS VERIFIED: launched pid ([1-9]\d*) stayed up for [1-9]\d*s$/;
  const done = trace.findIndex(line => line.at && (verified.test(line.text) || line.text.startsWith('WARNING: relaunch not verified')));
  if (start < code || done < start) return;
  const launch = trace.slice(start, done).filter(line => line.at).map(line => line.text);
  const exits = launch.flatMap(text => {
    const match = /^launched pid (\d+) exited with code \d+ \(seen alive (\d+)s\)$/.exec(text);
    return match ? [{ pid: +match[1], alive: +match[2] }] : [];
  });
  const retries = launch.filter(text => /^still not up after \d+s — retrying relaunch$/.test(text));
  assert.ok(retries.length <= 1 && exits.length <= 1 + retries.length && exits.every(exit => exit.alive < 5), 'inconsistent relaunch trace');
  const pid = verified.exec(texts[done])?.[1];
  return { kind: 'installed', startedAt: trace[start].at!, exits, retried: retries.length === 1, verifiedPid: pid ? Number(pid) : null };
}
