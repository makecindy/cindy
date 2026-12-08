import fs from 'node:fs';
import { Session } from 'node:inspector';
import path from 'node:path';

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

function siteOf(frame: SamplingHeapProfileNode['callFrame']): string {
  const name = frame.functionName || '(anonymous)';
  if (!frame.url) return name;
  return `${name} ${frame.url}:${frame.lineNumber + 1}:${frame.columnNumber + 1}`;
}

function top(totals: Map<string, number>, n: number): HeapSiteTotal[] {
  return [...totals]
    .map(([site, bytes]) => ({ site, bytes }))
    .sort((a, b) => b.bytes - a.bytes)
    .slice(0, n);
}

export function isMainBundleFrame(url: string): boolean {
  return url.includes('/.vite/build/') && !url.includes('/node_modules/');
}

export function summarizeSamplingProfile(
  profile: SamplingHeapProfile,
  isAppFrame: (url: string) => boolean = isMainBundleFrame,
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
    const site = siteOf(node.callFrame);
    const appSite = isAppFrame(node.callFrame.url) ? site : parentAppSite;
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
    rows.map((row) => `${(row.bytes / MB).toFixed(1).padStart(9)} MB  ${row.site}`).join('\n');
  return (
    `sampled live heap: ${(summary.totalBytes / MB).toFixed(1)} MB\n\n` +
    `== by nearest app frame ==\n${lines(summary.byAppFrame)}\n\n` +
    `== by allocation frame ==\n${lines(summary.byAllocationFrame)}\n`
  );
}

export function readMainHeapSamplingFlag(logDir: string): boolean {
  try {
    const raw = fs.readFileSync(path.join(logDir, 'log-config.json'), 'utf-8');
    return (JSON.parse(raw) as { mainHeapSampling?: unknown }).mainHeapSampling === true;
  } catch {
    return false;
  }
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
  session.connect();

  const dump = async (): Promise<void> => {
    if (stopped || dumping) return;
    dumping = true;
    try {
      const { profile } = await post<{ profile: SamplingHeapProfile }>(session, 'HeapProfiler.getSamplingProfile');
      const stem = `main-${new Date().toISOString().replace(/[:.]/g, '-')}`;
      const summary = summarizeSamplingProfile(profile);
      await fs.promises.mkdir(options.dir, { recursive: true });
      await fs.promises.writeFile(path.join(options.dir, `${stem}.heapprofile`), JSON.stringify(profile));
      await fs.promises.writeFile(path.join(options.dir, `${stem}.summary.txt`), formatHeapProfileSummary(summary));
      await pruneOldProfiles(options.dir, options.keepProfiles ?? DEFAULT_KEEP_PROFILES);
      options.log.info('heap sampling profile written', {
        file: `${stem}.heapprofile`,
        sampledMb: Math.round(summary.totalBytes / MB),
        topAppFrame: summary.byAppFrame[0]?.site ?? null,
      });
    } catch (err) {
      options.log.warn('heap sampling dump failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      dumping = false;
    }
  };

  void (async () => {
    try {
      await post(session, 'HeapProfiler.enable');
      await post(session, 'HeapProfiler.startSampling', {
        samplingInterval: options.samplingIntervalBytes ?? DEFAULT_SAMPLING_INTERVAL_BYTES,
      });
      options.log.info('main heap sampling started', { dir: options.dir, intervalMs: options.intervalMs });
    } catch (err) {
      options.log.warn('main heap sampling failed to start', { error: err instanceof Error ? err.message : String(err) });
    }
  })();

  const timer = setInterval(() => void dump(), options.intervalMs);
  timer.unref?.();

  return () => {
    if (stopped) return;
    stopped = true;
    clearInterval(timer);
    session.post('HeapProfiler.stopSampling', () => session.disconnect());
  };
}
