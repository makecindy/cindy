import fs from 'node:fs/promises';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { readBoundedFileNoFollowWithStat } from '../utils/readBoundedFile.js';
import { withCrossProcessLock } from './crossProcessLock.js';
import { mergeTrafficBuckets, readTrafficBuckets, TICKS_PER_HOUR, type TrafficBucket } from './linkTraffic.js';

const HOUR_FILES = 25;
const MAX_JOURNAL_BYTES = 1024 * 1024;

export type CaptureTransport = 'agent-net-rtc' | 'direct-link' | 'file-peer';
export interface CaptureReporter {
  owner: string;
  ownerGeneration: number;
  transport: CaptureTransport;
  reporter: string;
  generation: number;
  stream: string;
}
export interface CaptureSample {
  time: number;
  sequence: number;
  sent: number;
  received: number;
}
type Marks = Record<string, [number, number, number]>;
type Checkpoint = { hour: number; marks: Marks };
type Pending = Checkpoint & { rows: TrafficBucket[] };

export function captureReporterKey(id: CaptureReporter) {
  return JSON.stringify([id.owner, id.ownerGeneration, id.transport, id.reporter, id.generation, id.stream]);
}

function nonnegative(n: unknown): n is number { return Number.isSafeInteger(n) && Number(n) >= 0; }

function readCheckpoint(file: string, pending: true): Promise<Pending | undefined>;
function readCheckpoint(file: string, pending: false): Promise<Checkpoint | undefined>;
async function readCheckpoint(file: string, pending: boolean): Promise<Checkpoint | Pending | undefined> {
  try {
    const data = await readBoundedFileNoFollowWithStat(file, MAX_JOURNAL_BYTES, { nonBlocking: true, rejectHardLinks: true });
    if (!data) throw new Error('Unreadable traffic checkpoint');
    const value = JSON.parse(data.bytes.toString('utf8'));
    if (!value || !nonnegative(value.hour) || !value.marks || typeof value.marks !== 'object' || Array.isArray(value.marks)
      || !Object.values(value.marks).every(mark => Array.isArray(mark) && mark.length === 3 && mark.every(nonnegative))
      || (pending && !(Array.isArray(value.rows) && value.rows.length <= TICKS_PER_HOUR &&
        value.rows.every((row: unknown) => Array.isArray(row) && row.length === 5 && row.every(nonnegative)
          && Math.floor(row[0] / TICKS_PER_HOUR) === value.hour)))) throw new Error('Invalid traffic checkpoint');
    return value;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

async function publish(file: string, value: unknown, check?: () => void) {
  const bytes = JSON.stringify(value);
  if (Buffer.byteLength(bytes) > MAX_JOURNAL_BYTES) throw new Error('Traffic checkpoint too large');
  const temp = file + '.' + randomUUID() + '.tmp';
  try {
    check?.();
    await fs.writeFile(temp, bytes, { flag: 'wx', mode: 0o600 });
    check?.();
    await fs.rename(temp, file);
  } catch (error) {
    await fs.rm(temp, { force: true }).catch(() => {});
    throw error;
  }
}

export function createTrafficHourStore(directory: string, log: { warn(message: string): void }, checkDirectory?: () => void) {
  const filename = (slot: number) => path.join(directory, `${slot}.json`);
  const cache = new Map<number, { version?: string; rows: TrafficBucket[] }>();
  const version = (stat: import('node:fs').BigIntStats) => [stat.ino, stat.mtimeNs, stat.ctimeNs, stat.size].join(':');
  const read = async (slot: number, checkVersion = false): Promise<TrafficBucket[]> => {
    try {
      const file = filename(slot);
      const cached = cache.get(slot);
      if (checkVersion && cached?.version && version(await fs.lstat(file, { bigint: true })) === cached.version) return cached.rows;
      const saved = await readBoundedFileNoFollowWithStat(file, 32 * 1024, { nonBlocking: true });
      if (!saved) throw new Error('Unreadable connection traffic');
      let rows: TrafficBucket[] = [];
      try {
        rows = readTrafficBuckets(JSON.parse(saved.bytes.toString('utf8')))
          .filter(row => Math.floor(row[0] / TICKS_PER_HOUR) % HOUR_FILES === slot);
      } catch (error) {
        if (!(error instanceof SyntaxError)) throw error;
        log.warn('discarding malformed connection traffic hour');
      }
      cache.set(slot, { version: version(saved.stat), rows });
      return rows;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') { cache.delete(slot); return []; }
      throw error;
    }
  };

  async function finish(file: string, intent: Pending) {
    await publish(file, intent.rows, checkDirectory);
    await publish(file + '.cursors', { hour: intent.hour, marks: intent.marks }, checkDirectory);
    checkDirectory?.();
    await fs.unlink(file + '.pending');
  }

  async function locked<T>(hour: number, action: (file: string, slot: number) => Promise<T>, check?: () => void) {
    const slot = hour % HOUR_FILES, file = filename(slot);
    check?.();
    await fs.mkdir(directory, { recursive: true });
    return withCrossProcessLock(file + '.lock', { label: 'connection-traffic', beforeAttempt: check }, async status => {
      if (!status.held) throw new Error('Connection traffic history is busy');
      const pending = await readCheckpoint(file + '.pending', true);
      if (pending) {
        if (pending.hour % HOUR_FILES !== slot) throw new Error('Wrong traffic recovery slot');
        await finish(file, pending);
      }
      check?.();
      return action(file, slot);
    });
  }

  return {
    async read() {
      let names: Set<string>;
      try {
        names = new Set(await fs.readdir(directory));
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
        cache.clear();
        return [];
      }
      const files = await Promise.allSettled(Array.from({ length: HOUR_FILES }, (_, slot) => {
        if (names.has(`${slot}.json.pending`)) {
          return readCheckpoint(filename(slot) + '.pending', true).then(p => p ? readTrafficBuckets(p.rows) : read(slot, true));
        }
        if (names.has(`${slot}.json`)) return read(slot, true);
        cache.delete(slot);
        return [];
      }));
      if (files.some(file => file.status === 'rejected')) log.warn('could not read part of connection traffic history');
      return files.flatMap((file, slot) => file.status === 'fulfilled' ? file.value : cache.get(slot)?.rows ?? []);
    },
    mergeHour(hour: number, deltas: TrafficBucket[]) {
      return locked(hour, async (file, slot) => {
        const rows = mergeTrafficBuckets(await read(slot), deltas).filter(row => Math.floor(row[0] / TICKS_PER_HOUR) === hour);
        if (rows.length) await publish(file, rows);
        cache.set(slot, { rows });
        return rows;
      });
    },
    settle(id: CaptureReporter, sample: CaptureSample, assertWritable: () => void) {
      const { time, sequence, sent, received } = sample;
      const tick = Math.floor(time / 15_000), hour = Math.floor(tick / TICKS_PER_HOUR);
      const check = () => {
        assertWritable();
        const now = Math.floor(Date.now() / 15_000);
        if (![time, sequence, sent, received].every(nonnegative) || !sequence || tick > now || tick <= now - 24 * TICKS_PER_HOUR)
          throw new Error('Invalid traffic sample');
      };
      return locked(hour, async (file, slot) => {
        const saved = await readCheckpoint(file + '.cursors', false);
        const marks = saved?.hour === hour ? saved.marks : {};
        const key = captureReporterKey(id), last = marks[key] ?? [0, 0, 0];
        check();
        if (sequence < last[0]) return;
        if (sequence === last[0]) {
          if (sent !== last[1] || received !== last[2]) throw new Error('Inconsistent traffic replay');
          return;
        }
        if (sent < last[1] || received < last[2]) throw new Error('Traffic counter regressed');
        const tx = sent - last[1], rx = received - last[2];
        const delta: TrafficBucket = id.transport === 'agent-net-rtc' ? [tick, 0, 0, tx, rx] : [tick, tx, rx, 0, 0];
        const rows = mergeTrafficBuckets(await read(slot), [delta]).filter(row => Math.floor(row[0] / TICKS_PER_HOUR) === hour);
        if (!rows.every(row => row.every(nonnegative))) throw new Error('Traffic counter overflow');
        marks[key] = [sequence, sent, received];
        const intent = { hour, marks, rows };
        await publish(file + '.pending', intent, check);
        await finish(file, intent);
      }, check);
    },
  };
}
