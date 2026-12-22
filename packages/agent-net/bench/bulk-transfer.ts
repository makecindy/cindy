import { readFile, writeFile } from 'node:fs/promises';
import { monitorEventLoopDelay, performance } from 'node:perf_hooks';
import { PROTOCOL_VERSION } from '@cindy/device-link';
import { PROFILES, BULK_CHANNEL, TAP_CHANNEL, argument, setup, sleep, type Fixture, type SocketMode } from './harness.js';

const TIMEOUT_MS = 600_000;

function stats(values: number[]) {
  const sorted = values.filter(Number.isFinite).sort((x, y) => x - y);
  if (!sorted.length) return null;
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { count: sorted.length, p50: Math.round(at(0.5)), p90: Math.round(at(0.9)), max: Math.round(sorted[sorted.length - 1]) };
}

async function rawTransfer(f: Fixture, direction: 'down' | 'up', totalBytes: number, chunkBytes: number) {
  const [role, receiverRole, peer] = direction === 'down' ? ['host', 'controller', 'b-controller'] as const : ['controller', 'host', 'a-host'] as const;
  const sender = f.socket(role) as unknown as { send(frame: string): void; bufferedAmount?: number };
  const receiver = f.socket(receiverRole) as unknown as { on(e: 'message', l: (raw: { toString(): string }) => void): unknown; off(e: 'message', l: (raw: { toString(): string }) => void): unknown };
  const chunks = Math.ceil(totalBytes / chunkBytes), payload = f.bulkPayload.slice(0, chunkBytes);
  const t0 = performance.now();
  let received = 0;
  const done = new Promise<void>((resolve) => {
    const listener = (raw: { toString(): string }) => { if (raw.toString().includes('"bench:raw-bulk"') && ++received >= chunks) { receiver.off('message', listener); resolve(); } };
    receiver.on('message', listener);
  });
  for (let index = 0; index < chunks; index++) {
    while ((sender.bufferedAmount ?? 0) > 1024 * 1024) await sleep(1);
    sender.send(JSON.stringify({ v: PROTOCOL_VERSION, kind: 'push', dst: peer, payload: { channel: 'bench:raw-bulk', args: [index, payload] } }));
  }
  await done;
  return { ms: Math.round(performance.now() - t0), failed: 0, taps: null, tapsFailed: 0 };
}

async function transfer(f: Fixture, direction: 'down' | 'up', totalBytes: number, chunkBytes: number, concurrency: number, tag: string) {
  if (process.argv.includes('--raw')) return rawTransfer(f, direction, totalBytes, chunkBytes);
  const chunk = f.bulkPayload.slice(0, chunkBytes);
  const chunks = Math.ceil(totalBytes / chunkBytes);
  let next = 0, failed = 0, done = false;
  const t0 = performance.now();
  const worker = async () => {
    while (next < chunks) {
      next++;
      const result = await f.request({ channel: BULK_CHANNEL, args: direction === 'down' ? ['down', chunkBytes] : ['up', chunk] }, TIMEOUT_MS)
        .catch(() => ({ ok: false as const }));
      if (!result.ok) failed++;
    }
  };
  const taps: Array<Promise<number>> = [];
  const tapLoop = (async () => {
    for (let index = 0; !done && !process.argv.includes('--no-taps'); index++) {
      const sentAt = performance.now();
      taps.push(f.request({ channel: TAP_CHANNEL, args: [`${tag}-${index}`] }, TIMEOUT_MS)
        .then((result) => (result.ok ? performance.now() - sentAt : NaN), () => NaN));
      await sleep(500);
    }
  })();
  const lag = process.argv.includes('--sample') ? monitorEventLoopDelay({ resolution: 5 }) : null;
  lag?.enable();
  const sampler = process.argv.includes('--sample') ? setInterval(() => {
    const role = direction === 'down' ? 'host' : 'controller', peerId = direction === 'down' ? 'b-controller' : 'a-host';
    const socket = f.socket(role) as unknown as { bufferedAmount?: number; peers?: Map<string, { channel?: { stats?(): Record<string, number> | null } }> };
    const core = socket.peers?.get(peerId)?.channel?.stats?.() ?? null;
    const dl = (role === 'host' ? f.host : f.controller) as unknown as null | { peerTransport?: Map<string, { pending?: Map<number, { lastBlockedBy?: string; sent?: boolean }> }> };
    const pending = [...dl?.peerTransport?.get(peerId)?.pending?.values() ?? []];
    const blocked: Record<string, number> = {};
    for (const item of pending) { const key = item.sent ? 'sent' : (item.lastBlockedBy ?? 'none'); blocked[key] = (blocked[key] ?? 0) + 1; }
    console.log(`  ${Math.round(performance.now() - t0)}ms buffered=${Math.round((socket.bufferedAmount ?? 0) / 1024)}K `
      + (core ? `core=${JSON.stringify(core)} ` : '')
      + `pending=${JSON.stringify(blocked)}`);
  }, Number(argument('--sample-ms') ?? 200)) : null;
  await Promise.all(Array.from({ length: concurrency }, worker));
  if (sampler) clearInterval(sampler);
  if (lag) { lag.disable(); console.log(`  主线程事件循环延迟 p50 ${(lag.percentile(50) / 1e6).toFixed(1)} p99 ${(lag.percentile(99) / 1e6).toFixed(1)} 最大 ${(lag.max / 1e6).toFixed(1)} 毫秒`); }
  const ms = performance.now() - t0;
  done = true;
  await tapLoop;
  const tapRtts = await Promise.all(taps);
  return { ms: Math.round(ms), failed, taps: stats(tapRtts), tapsFailed: tapRtts.filter((value) => !Number.isFinite(value)).length };
}

async function main() {
  const runs = Number(argument('--runs') ?? 1);
  const totalBytes = Number(argument('--total-mib') ?? 20) * 1024 * 1024;
  const chunkBytes = Number(argument('--chunk-kib') ?? 512) * 1024;
  const concurrency = Number(argument('--concurrency') ?? 4);
  const profiles = (argument('--profiles') ?? 'fast,wide,far').split(',').map((name) => {
    const profile = PROFILES[name];
    if (!profile) throw new Error('UNKNOWN_PROFILE ' + name);
    return profile;
  });
  const modes = (argument('--modes') ?? 'v1,worker,udp-relay').split(',') as SocketMode[];
  const module = await WebAssembly.compile(await readFile(new URL('../../agent-net-core/dist/core.wasm', import.meta.url)));
  const results: unknown[] = [];
  const order = process.argv.includes('--interleave')
    ? Array.from({ length: runs }, (_, index) => modes.map((mode) => [mode, index + 1] as const)).flat()
    : modes.map((mode) => Array.from({ length: runs }, (_, index) => [mode, index + 1] as const)).flat();
  for (const profile of profiles) {
    for (const [mode, run] of order) {
      const f = await setup(profile, module, mode);
      try {
        await sleep(1000);
        for (const direction of ['down', 'up'] as const) {
          const meter = () => (direction === 'down' ? f.meters.hostUp : f.meters.controllerUp);
          await f.syncMeters();
          const wireBefore = meter().bytes, droppedBefore = meter().dropped;
          const cpuBefore = process.cpuUsage();
          const result = await transfer(f, direction, totalBytes, chunkBytes, concurrency, `${profile.name}-${mode}-${run}-${direction}`);
          await f.syncMeters();
          const cpu = process.cpuUsage(cpuBefore);
          const cpuMs = Math.round((cpu.user + cpu.system) / 1000), cpuMsPerMiB = Number((cpuMs / (totalBytes / 1048576)).toFixed(1));
          const wireRatio = Number(((meter().bytes - wireBefore) / totalBytes).toFixed(3)), dropped = meter().dropped - droppedBefore;
          const utilization = profile.rateBytesPerSec >= 1e9 ? null : Number(((totalBytes / (result.ms / 1000)) / profile.rateBytesPerSec).toFixed(2));
          results.push({ profile, mode, run, direction, totalBytes, chunkBytes, concurrency, utilization, wireRatio, dropped, cpuMs, cpuMsPerMiB, ...result });
          console.log([profile.name, mode, `run${run}`, direction, `${result.ms}ms`,
            `${(totalBytes / 1e6 / (result.ms / 1000)).toFixed(2)}MB/s`, `util=${utilization ?? '-'}`, `wire=${wireRatio}`, `dropped=${dropped}`, `cpu=${cpuMsPerMiB}ms/MiB`, `failed=${result.failed}`,
            `tapRTT p50/p90/max=${result.taps ? `${result.taps.p50}/${result.taps.p90}/${result.taps.max}` : '-'}`,
            `tapsFailed=${result.tapsFailed}`].join(' '));
          await sleep(1000);
        }
      } finally {
        await f.close();
      }
    }
  }
  const out = argument('--out');
  if (out) await writeFile(out, JSON.stringify({ generatedAt: new Date().toISOString(), node: process.version,
    platform: `${process.platform}-${process.arch}`, totalBytes, chunkBytes, concurrency, results }, null, 2) + '\n');
  process.exit(0);
}

main().catch((error) => { console.error(error); process.exit(1); });
