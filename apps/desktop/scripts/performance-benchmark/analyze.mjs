import { open, mkdir, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { summarizeReport, summarizeHeadlessReport } from './metrics.mjs';
import { summarizeCompanionReport } from './companion-metrics.mjs';

export async function readBoundedJson(file, limit = 64 * 1024 * 1024) {
  const handle = await open(file, 'r');
  try {
    const stat = await handle.stat();
    if (!stat.isFile() || stat.size > limit) throw new Error('Input is not a bounded regular file');
    // Read at most limit+1 even if the file grows after stat.
    const parts = []; let size = 0;
    for (;;) {
      const buffer = Buffer.alloc(Math.min(65536, limit + 1 - size));
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, null);
      if (!bytesRead) break;
      parts.push(buffer.subarray(0, bytesRead)); size += bytesRead;
      if (size > limit) throw new Error('Input exceeds size limit');
    }
    const bytes = Buffer.concat(parts);
    let value;
    try { value = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')); }
    catch { throw new Error('Input is not valid JSON'); }
    return { value, sha256: createHash('sha256').update(bytes).digest('hex') };
  } finally { await handle.close(); }
}
export async function analyze({ report, manifest, out }) {
  const raw = await readBoundedJson(report);
  const config = await readBoundedJson(manifest, 1024 * 1024);
  const summarize = raw.value?.kind === 'cindy-companion-electron-report' ? summarizeCompanionReport
    : raw.value?.kind === 'cindy-headless-performance-report' ? summarizeHeadlessReport : summarizeReport;
  const summary = summarize(raw.value, config.value, { sha256: raw.sha256 });
  // Atomic exclusive directory creation: existing destinations, including symlinks, are refused.
  await mkdir(out);
  await writeFile(path.join(out, 'summary.json'), JSON.stringify(summary, null, 2) + '\n', { flag: 'wx' });
  const display = metric => metric.count ? `${metric.median} / ${metric.p95} / ${metric.max}` : metric.unavailable;
  const text = ['# Cindy local performance summary', '', `Mode: ${summary.source.mode}`, `Source SHA256: ${summary.source.sha256}`, '',
    `Comparison eligible: ${summary.quality.eligible}`, `Reasons: ${summary.quality.reasons.join(', ') || 'none'}`, '',
    '| Metric | Unit | Observations | Median / p95 / max or unavailable |', '| --- | --- | ---: | --- |',
    ...Object.entries(summary.metrics).map(([key, metric]) => `| ${key} | ${metric.unit} | ${metric.count} | ${display(metric)} |`), '',
    'Process memory is working set, not JavaScript heap. PID growth compares only the same PID at distinct timestamps; it does not prove a leak.',
    'Empty measurements are unavailable, never synthetic zero. Headless fixture measurements are not complete Electron or physical-display measurements.', ''].join('\n');
  await writeFile(path.join(out, 'summary.md'), text, { flag: 'wx' });
  return summary;
}
function argumentsFrom(argv) {
  const options = {};
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    if (!['--report', '--manifest', '--out'].includes(key) || !argv[i + 1] || argv[i + 1].startsWith('--') || options[key.slice(2)]) throw new Error('Expected --report --manifest --out exactly once');
    options[key.slice(2)] = argv[i + 1];
  }
  if (!options.report || !options.manifest || !options.out) throw new Error('Expected --report --manifest --out exactly once');
  return options;
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  try {
    const result = await analyze(argumentsFrom(process.argv.slice(2)));
    console.log(JSON.stringify({ ok: true, eligible: result.quality.eligible, reasons: result.quality.reasons, files: ['summary.json', 'summary.md'] }));
  } catch (error) {
    // Filesystem errors include private paths; do not echo them or input JSON snippets.
    console.error(error?.code ? 'Analysis failed: input unavailable or output directory already exists.' : `Analysis failed: ${error instanceof Error ? error.message : 'invalid input'}`);
    process.exitCode = 1;
  }
}
