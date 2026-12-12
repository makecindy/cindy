import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export class TimeoutError extends Error {
  constructor(message, kind) {
    super(message);
    this.name = 'TimeoutError';
    this.code = 'TIMEOUT';
    this.kind = kind;
  }
}

const DEFAULTS = {
  connectTimeoutMs: 10_000,
  stallTimeoutMs: 15_000,
  totalTimeoutMs: 1_800_000,
  minThroughputBytesPerSec: 200_000,
  throughputWindowMs: 30_000,
};

function envInt(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function envIntAllowZero(name, fallback) {
  const raw = process.env[name];
  if (!raw) return fallback;
  const n = Number.parseInt(raw, 10);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

export function resolveTimeouts(overrides = {}) {
  return {
    connectTimeoutMs: overrides.connectTimeoutMs ?? envInt('XDT_AGENTBIN_CONNECT_TIMEOUT_MS', DEFAULTS.connectTimeoutMs),
    stallTimeoutMs: overrides.stallTimeoutMs ?? envInt('XDT_AGENTBIN_STALL_TIMEOUT_MS', DEFAULTS.stallTimeoutMs),
    totalTimeoutMs: overrides.totalTimeoutMs ?? envInt('XDT_AGENTBIN_TOTAL_TIMEOUT_MS', DEFAULTS.totalTimeoutMs),
    minThroughputBytesPerSec:
      overrides.minThroughputBytesPerSec ?? envIntAllowZero('XDT_AGENTBIN_MIN_THROUGHPUT_BPS', DEFAULTS.minThroughputBytesPerSec),
    throughputWindowMs: overrides.throughputWindowMs ?? envInt('XDT_AGENTBIN_THROUGHPUT_WINDOW_MS', DEFAULTS.throughputWindowMs),
  };
}

function rethrowAbort(err, controller) {
  const reason = controller.signal.reason;
  if (reason instanceof TimeoutError) return reason;
  if (err && (err.name === 'AbortError' || err.code === 'ABORT_ERR')) {
    return new TimeoutError(`aborted: ${err.message}`, 'connect');
  }
  return err;
}

const JSON_TOTAL_TIMEOUT_MS = 60_000;

export function formatProgressLine({ receivedBytes, totalBytes, bytesPerSec }) {
  const mb = (n) => (n / 1024 / 1024).toFixed(1);
  const speed = `${mb(bytesPerSec)}MB/s`;
  if (totalBytes) {
    const pct = Math.min(100, Math.floor((receivedBytes / totalBytes) * 100));
    return `${pct}% ${mb(receivedBytes)}/${mb(totalBytes)}MB @ ${speed}`;
  }
  return `${mb(receivedBytes)}MB @ ${speed}`;
}

export function createDownloadProgressLogger(label, options = {}) {
  const isTTY = options.isTTY ?? Boolean(process.stdout.isTTY);
  const intervalMs = options.intervalMs ?? (isTTY ? 500 : 5_000);
  const writeLine = options.writeLine ?? null;
  let lastPrintAt = 0;
  let lastBytes = 0;
  let lastAt = Date.now();
  let printedInPlace = false;

  const onProgress = ({ receivedBytes, totalBytes }) => {
    const now = Date.now();
    if (now - lastPrintAt < intervalMs) return;
    const bytesPerSec = ((receivedBytes - lastBytes) * 1000) / Math.max(1, now - lastAt);
    lastPrintAt = now;
    lastBytes = receivedBytes;
    lastAt = now;
    const line = `  [${label}] ${formatProgressLine({ receivedBytes, totalBytes, bytesPerSec })}`;
    if (writeLine) {
      writeLine(line);
    } else if (isTTY) {
      process.stdout.write(`\r${line.padEnd(64)}`);
      printedInPlace = true;
    } else {
      console.log(line);
    }
  };

  const finish = () => {
    if (printedInPlace) {
      process.stdout.write('\n');
      printedInPlace = false;
    }
  };

  return { onProgress, finish };
}

export async function fetchJsonWithTimeout(url, init = {}, overrides = {}) {
  const totalTimeoutMs = overrides.totalTimeoutMs ?? envInt('XDT_AGENTBIN_TOTAL_TIMEOUT_MS', JSON_TOTAL_TIMEOUT_MS);
  const controller = new AbortController();
  const timer = setTimeout(
    () => controller.abort(new TimeoutError(`timeout ${totalTimeoutMs}ms fetching ${url}`, 'total')),
    totalTimeoutMs,
  );
  try {
    const res = await fetch(url, { ...init, signal: controller.signal });
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}: ${url}`);
    return await res.json();
  } catch (err) {
    throw rethrowAbort(err, controller);
  } finally {
    clearTimeout(timer);
  }
}

export async function downloadToFileWithTimeout(url, destPath, init = {}, overrides = {}) {
  const { connectTimeoutMs, stallTimeoutMs, totalTimeoutMs, minThroughputBytesPerSec, throughputWindowMs } =
    resolveTimeouts(overrides);
  const onProgress = typeof overrides.onProgress === 'function' ? overrides.onProgress : null;
  const controller = new AbortController();
  let lastProgress = Date.now();
  let totalBytes = 0;
  let bodyStarted = false;

  const connectTimer = setTimeout(
    () => controller.abort(new TimeoutError(`connect timeout ${connectTimeoutMs}ms: ${url}`, 'connect')),
    connectTimeoutMs,
  );
  const totalTimer = setTimeout(
    () => controller.abort(new TimeoutError(`total timeout ${totalTimeoutMs}ms: ${url}`, 'total')),
    totalTimeoutMs,
  );
  const stallTimer = setInterval(() => {
    if (Date.now() - lastProgress > stallTimeoutMs) {
      controller.abort(new TimeoutError(`stall timeout ${stallTimeoutMs}ms (no bytes): ${url}`, 'stall'));
    }
  }, Math.min(stallTimeoutMs, 5_000));
  if (typeof stallTimer.unref === 'function') stallTimer.unref();

  const samples = [];
  let throughputTimer = null;
  if (minThroughputBytesPerSec > 0) {
    const tickMs = Math.max(100, Math.min(Math.floor(throughputWindowMs / 4), 5_000));
    throughputTimer = setInterval(() => {
      if (!bodyStarted) return;
      const now = Date.now();
      samples.push({ t: now, bytes: totalBytes });
      while (samples.length > 1 && samples[1].t <= now - throughputWindowMs) samples.shift();
      const baseline = samples[0];
      if (now - baseline.t < throughputWindowMs) return;
      const bps = ((totalBytes - baseline.bytes) * 1000) / (now - baseline.t);
      if (bps < minThroughputBytesPerSec) {
        controller.abort(new TimeoutError(
          `throughput below ${minThroughputBytesPerSec}B/s over ${throughputWindowMs}ms (avg ${Math.round(bps)}B/s): ${url}`,
          'throughput',
        ));
      }
    }, tickMs);
    if (typeof throughputTimer.unref === 'function') throughputTimer.unref();
  }

  const partPath = `${destPath}.part`;
  try {
    const fetchImpl = overrides.fetchImpl ?? fetch;
    const res = await fetchImpl(url, { ...init, signal: controller.signal });
    clearTimeout(connectTimer);
    if (!res.ok) throw new Error(`HTTP ${res.status} ${res.statusText}: ${url}`);
    if (!res.body) throw new Error(`Empty response body: ${url}`);

    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    bodyStarted = true;
    const contentLength = Number(res.headers.get('content-length'));
    const expectedTotal = Number.isFinite(contentLength) && contentLength > 0 ? contentLength : null;
    const body = Readable.fromWeb(res.body);
    body.on('data', (chunk) => {
      lastProgress = Date.now();
      totalBytes += chunk.length;
      if (onProgress) {
        try { onProgress({ receivedBytes: totalBytes, totalBytes: expectedTotal }); } catch { }
      }
    });
    await pipeline(body, fs.createWriteStream(partPath));

    fs.renameSync(partPath, destPath);
    return { size: fs.statSync(destPath).size };
  } catch (err) {
    try { fs.rmSync(partPath, { force: true }); } catch { }
    throw rethrowAbort(err, controller);
  } finally {
    clearTimeout(connectTimer);
    clearTimeout(totalTimer);
    clearInterval(stallTimer);
    if (throughputTimer) clearInterval(throughputTimer);
  }
}
