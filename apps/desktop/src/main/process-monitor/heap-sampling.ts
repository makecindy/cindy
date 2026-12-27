import fs from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';
import { DEFAULT_HEAP_CHECK_MS } from './heap-sampling-config.js';

export interface SamplingHeapProfileNode {
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number };
  selfSize: number;
  children: SamplingHeapProfileNode[];
}

export interface SamplingHeapProfile {
  head: SamplingHeapProfileNode;
}

export interface HeapSiteTotal {
  site: string;
  bytes: number;
}

export interface HeapProfileSummary {
  totalBytes: number;
  byAllocationFrame: HeapSiteTotal[];
  byAppFrame: HeapSiteTotal[];
}

const MB = 1024 * 1024;
const DEFAULT_SAMPLING_INTERVAL_BYTES = 256 * 1024;
const DEFAULT_KEEP_PROFILES = 48;
const SUMMARY_TOP = 40;
const HIGH_WATER_MB = [1536, 2560, 3200];

function bundlePath(url: string): string | undefined {
  const slashed = url.replaceAll('\\', '/');
  const normalized = slashed.startsWith('file://') ? slashed.split(/[?#]/, 1)[0]! : slashed;
  if (!/^(?:file:\/\/|[A-Za-z]:\/|\/)/.test(normalized) || /\/node_modules\//i.test(normalized)) return;
  return normalized.match(/\/(\.vite\/build\/(?:[\w-]+\/)*[\w.-]+\.[cm]?js)$/)?.[1];
}

function siteOf(frame: SamplingHeapProfileNode['callFrame'], file: string | undefined): string {
  if (!file) {
    if (!frame.url && /^(?:parse|stringify|concat|slice|join|push|map|filter|reduce)$/.test(frame.functionName)) {
      return frame.functionName;
    }
    return frame.url ? '(external)' : '(native)';
  }
  const name = /^[a-zA-Z_$][\w$.]{0,95}$/.test(frame.functionName) ? frame.functionName : '(anonymous)';
  return `${name} ${file}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
}

function top(totals: Map<string, number>, n: number): HeapSiteTotal[] {
  return [...totals]
    .map(([site, bytes]) => ({ site, bytes }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, n);
}

export function isMainBundleFrame(url: string): boolean {
  return bundlePath(url) !== undefined;
}

export function summarizeSamplingProfile(
  profile: SamplingHeapProfile,
  isAppFrame?: (url: string) => boolean,
  limit = SUMMARY_TOP,
): HeapProfileSummary {
  const byAllocation = new Map<string, number>();
  const byApp = new Map<string, number>();
  let totalBytes = 0;
  const stack: Array<{ node: SamplingHeapProfileNode; appSite: string | null }> = [
    { node: profile.head, appSite: null },
  ];
  while (stack.length > 0) {
    const { node, appSite: parentAppSite } = stack.pop()!;
    const file = bundlePath(node.callFrame.url);
    const site = siteOf(node.callFrame, file);
    const appSite = (isAppFrame?.(node.callFrame.url) ?? !!file) ? site : parentAppSite;
    if (node.selfSize > 0) {
      totalBytes += node.selfSize;
      byAllocation.set(site, (byAllocation.get(site) ?? 0) + node.selfSize);
      const key = appSite ?? '(no app frame)';
      byApp.set(key, (byApp.get(key) ?? 0) + node.selfSize);
    }
    for (const child of node.children) stack.push({ node: child, appSite });
  }
  return { totalBytes, byAllocationFrame: top(byAllocation, limit), byAppFrame: top(byApp, limit) };
}

export function formatHeapProfileSummary(summary: HeapProfileSummary): string {
  const lines = (rows: HeapSiteTotal[]) =>
    rows.map((row) => `${row.bytes.toString().padStart(12)} bytes  ${row.site}`).join('\n');
  return (
    `sampled live heap: ${(summary.totalBytes / MB).toFixed(1)} MB\n\n` +
    `== by nearest app frame ==\n${lines(summary.byAppFrame)}\n\n` +
    `== by allocation frame ==\n${lines(summary.byAllocationFrame)}\n`
  );
}

interface HeapSamplingLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface MainHeapSamplingOptions {
  dir: string;
  intervalMs: number;
  log: HeapSamplingLogger;
  samplingIntervalBytes?: number;
  keepProfiles?: number;
  checkIntervalMs?: number;
  countBridgeMcpSessions?: () => number;
}

function post<T>(session: Session, method: string, params: object = {}): Promise<T> {
  return new Promise((resolve, reject) =>
    session.post(method, params, (error, value) => (error ? reject(error) : resolve(value as T))),
  );
}

async function pruneOldProfiles(dir: string, keep: number): Promise<void> {
  const names = (await fs.promises.readdir(dir)).filter((n) => n.endsWith('.heapprofile')).sort();
  for (const name of names.slice(0, Math.max(0, names.length - keep))) {
    const stem = name.slice(0, -'.heapprofile'.length);
    await fs.promises.rm(path.join(dir, name), { force: true });
    await fs.promises.rm(path.join(dir, `${stem}.summary.txt`), { force: true });
  }
}

export function startMainHeapSampling(options: MainHeapSamplingOptions): () => void {
  const session = new Session();
  let stopped = false;
  let dumping = false;
  let timer: NodeJS.Timeout | undefined;
  let checkTimer: NodeJS.Timeout | undefined;
  let completed = 0;
  let failed = 0;

  const dump = async (high?: { threshold: number; usage: NodeJS.MemoryUsage }): Promise<void> => {
    if (stopped || dumping) return;
    dumping = true;
    let stage = 'profile';
    try {
      const { profile } = await post<{ profile: SamplingHeapProfile }>(session, 'HeapProfiler.getSamplingProfile');
      if (stopped) return;
      const timestamp = new Date().toISOString();
      const stem = high ? `high-${high.threshold}` : `main-${timestamp.replace(/[:.]/g, '-')}`;
      stage = 'summary';
      const summary = summarizeSamplingProfile(profile);
      let header = '';
      if (high) {
        const { heapUsed, heapTotal, external, arrayBuffers } = high.usage;
        const sessions = options.countBridgeMcpSessions?.();
        header = `${timestamp} heapUsed=${heapUsed} heapTotal=${heapTotal} external=${external} arrayBuffers=${arrayBuffers}` +
          (sessions === undefined ? '' : ` mcpBridgeSessions=${sessions}`) + '\n';
      }
      stage = 'write';
      await fs.promises.mkdir(options.dir, { recursive: true });
      if (stopped) return;
      if (!high) await fs.promises.writeFile(path.join(options.dir, `${stem}.heapprofile`), JSON.stringify(profile));
      await fs.promises.writeFile(path.join(options.dir, `${stem}.summary.txt`), header + formatHeapProfileSummary(summary));
      if (high) completed = high.threshold;
      else {
        stage = 'prune';
        await pruneOldProfiles(options.dir, options.keepProfiles ?? DEFAULT_KEEP_PROFILES);
      }
      options.log.info('heap sampling profile written', {
        file: high ? `${stem}.summary.txt` : `${stem}.heapprofile`,
        sampledMb: Math.round(summary.totalBytes / MB),
        topAppFrame: summary.byAppFrame[0]?.site ?? null,
      });
    } catch {
      if (stopped) return;
      if (high && failed === high.threshold) {
        completed = high.threshold;
        return;
      }
      if (high) failed = high.threshold;
      options.log.warn('heap sampling dump failed', { stage, highWaterMb: high?.threshold });
    } finally {
      dumping = false;
      if (completed === HIGH_WATER_MB.at(-1)) clearInterval(checkTimer);
    }
  };

  const checkHeap = () => {
    if (stopped || dumping) return;
    const usage = process.memoryUsage();
    const threshold = HIGH_WATER_MB.findLast(mb => usage.heapUsed >= mb * MB);
    if (!threshold || threshold <= completed || threshold < failed) return;
    void dump({ threshold, usage });
  };

  void (async () => {
    try {
      session.connect();
      await post(session, 'HeapProfiler.enable');
      if (stopped) return;
      await post(session, 'HeapProfiler.startSampling', {
        samplingInterval: options.samplingIntervalBytes ?? DEFAULT_SAMPLING_INTERVAL_BYTES,
      });
      if (stopped) return;
      const checkIntervalMs = options.checkIntervalMs ?? DEFAULT_HEAP_CHECK_MS;
      checkTimer = setInterval(checkHeap, checkIntervalMs);
      checkTimer.unref?.();
      timer = setInterval(() => void dump(), options.intervalMs);
      timer.unref?.();
      options.log.info('main heap sampling started', { intervalMs: options.intervalMs, checkIntervalMs });
    } catch {
      if (!stopped) {
        session.disconnect();
        stopped = true;
        options.log.warn('main heap sampling failed to start');
      }
    }
  })();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    clearInterval(checkTimer);
    session.post('HeapProfiler.stopSampling', () => session.disconnect());
  };
}
