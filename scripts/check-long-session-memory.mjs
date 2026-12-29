#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BUDGET_PATH = path.join(ROOT, 'scripts/long-session-memory-budget.json');
const BENCHMARK_SCRIPT = path.join(ROOT, 'apps/desktop/scripts/benchmark-long-session.mjs');

function formatMiB(bytes) {
  return `${(bytes / (1024 * 1024)).toFixed(2)} MiB`;
}

export function evaluateLongSessionReport(report, budgetConfig) {
  const measurements = Array.isArray(report?.measurements) ? report.measurements : [];
  const soak = measurements.find((row) => row.kind === 'SOAK');
  const memoryRows = measurements
    .filter((row) => row.kind === 'MEMORY')
    .sort((a, b) => a.index - b.index);
  const budgets = budgetConfig?.budgets ?? {};
  const primaryRetiredBytes = budgetConfig?.primaryRetiredBytes ?? 80 * 1024 * 1024;
  const checks = [];

  if (!soak || !Array.isArray(soak.samples) || soak.samples.length < 2) {
    checks.push({
      metric: 'soakHeapGrowthBytes',
      actual: null,
      limit: budgets.maxSoakHeapGrowthBytes,
      ok: false,
      detail: 'missing soak GC heap samples',
    });
  } else {
    const first = soak.samples[0].heap;
    const last = soak.samples[soak.samples.length - 1].heap;
    const growth = last - first;
    const ok = growth <= budgets.maxSoakHeapGrowthBytes;
    checks.push({
      metric: 'soakHeapGrowthBytes',
      actual: growth,
      limit: budgets.maxSoakHeapGrowthBytes,
      ok,
      detail: `${formatMiB(first)} -> ${formatMiB(last)} (${growth >= 0 ? '+' : ''}${formatMiB(growth)} across ${soak.cycles} cycles / ${formatMiB(soak.outputBytes)} synthetic output)`,
    });
  }

  const primary = memoryRows.find((row) => row.index === 0);
  if (!primary) {
    checks.push({
      metric: 'primaryReclaimRatio',
      actual: null,
      limit: budgets.minPrimaryReclaimRatio,
      ok: false,
      detail: 'missing primary session memory retirement measurement',
    });
  } else {
    const reclaimed = primary.heapBefore - primary.heapAfter;
    const ratio = reclaimed / primaryRetiredBytes;
    const ok = ratio >= budgets.minPrimaryReclaimRatio;
    checks.push({
      metric: 'primaryReclaimRatio',
      actual: Number(ratio.toFixed(3)),
      limit: budgets.minPrimaryReclaimRatio,
      ok,
      detail: `reclaimed ${formatMiB(reclaimed)} of ${formatMiB(primaryRetiredBytes)} (${(ratio * 100).toFixed(1)}%)`,
    });
  }

  const workers = memoryRows.filter((row) => row.index > 0);
  if (workers.length < 8) {
    checks.push({
      metric: 'workerRetireHeapGrowthBytes',
      actual: null,
      limit: budgets.maxWorkerRetireHeapGrowthBytes,
      ok: false,
      detail: `expected 8 worker retirement samples, got ${workers.length}`,
    });
  } else {
    const baseHeap = workers[0].heapAfter;
    const finalHeap = workers[workers.length - 1].heapAfter;
    const growth = finalHeap - baseHeap;
    const ok = growth <= budgets.maxWorkerRetireHeapGrowthBytes;
    checks.push({
      metric: 'workerRetireHeapGrowthBytes',
      actual: growth,
      limit: budgets.maxWorkerRetireHeapGrowthBytes,
      ok,
      detail: `${formatMiB(baseHeap)} -> ${formatMiB(finalHeap)} (${growth >= 0 ? '+' : ''}${formatMiB(growth)} across 8 workers)`,
    });
  }

  return {
    ok: checks.every((check) => check.ok),
    checks,
  };
}

export function renderLongSessionMarkdown(evaluation) {
  const rows = evaluation.checks.map((check) => {
    const status = check.ok ? 'PASS' : 'FAIL';
    const limitText = check.metric === 'primaryReclaimRatio'
      ? `>= ${(check.limit * 100).toFixed(0)}%`
      : `<= ${formatMiB(check.limit)}`;
    return `| \`${check.metric}\` | ${check.detail} | ${limitText} | ${status} |`;
  });
  return [
    '### Long-Session Memory Soak Budget',
    '',
    '| Metric | Observed | Budget | Status |',
    '| --- | --- | ---: | :---: |',
    ...rows,
    '',
  ].join('\n');
}

function runLongSessionBenchmark(cycles) {
  const result = spawnSync(process.execPath, [BENCHMARK_SCRIPT, String(cycles)], {
    cwd: ROOT,
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  });
  if (result.stdout) process.stdout.write(result.stdout);
  if (result.stderr) process.stderr.write(result.stderr);
  if (result.status !== 0) {
    throw new Error(`benchmark-long-session.mjs exited with code ${result.status ?? 'unknown'}`);
  }
  const match = /^LONG_SESSION_REPORT=(.+)$/m.exec(result.stdout ?? '');
  if (!match) {
    throw new Error('Could not find LONG_SESSION_REPORT path in benchmark output');
  }
  return match[1].trim();
}

function main() {
  const { values } = parseArgs({
    options: {
      budget: { type: 'string', default: DEFAULT_BUDGET_PATH },
      cycles: { type: 'string' },
      report: { type: 'string' },
    },
  });

  const budgetConfig = JSON.parse(fs.readFileSync(path.resolve(values.budget), 'utf8'));
  const cycles = values.cycles ? Number(values.cycles) : budgetConfig.cycles;
  if (!Number.isSafeInteger(cycles) || cycles < 1) {
    throw new Error(`Invalid cycle count: ${cycles}`);
  }

  let reportPath = values.report ? path.resolve(values.report) : null;
  let generatedReportDir = null;
  if (!reportPath) {
    reportPath = runLongSessionBenchmark(cycles);
    generatedReportDir = path.dirname(reportPath);
  }

  try {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const evaluation = evaluateLongSessionReport(report, budgetConfig);
    const markdown = renderLongSessionMarkdown(evaluation);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    }
    process.stdout.write(`\n${markdown}\n`);
    if (!evaluation.ok) {
      const failed = evaluation.checks.filter((check) => !check.ok);
      process.stderr.write(
        `Long-session memory budget check failed:\n${failed.map((c) => `- ${c.metric}: ${c.detail}`).join('\n')}\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    if (generatedReportDir) {
      fs.rmSync(generatedReportDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
