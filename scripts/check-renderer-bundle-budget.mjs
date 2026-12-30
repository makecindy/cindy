#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { gzipSync } from 'node:zlib';
import { resolvePnpmInvocation, usablePnpmExecPath } from './shared/pnpm-invocation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_DIST_DIR = path.join(ROOT, 'apps/desktop/.vite/renderer/main_window');
const DEFAULT_BUDGET_PATH = path.join(ROOT, 'scripts/renderer-bundle-budget.json');
const HTML_ASSET_RE = /(?:src|href)=["']\/?(assets\/[^"']+)["']/g;
const STATIC_JS_IMPORT_RE = /(?:import|export)\s*(?:[^"']*?\bfrom\s*)?["'](\.\/[^"']+\.js)["']/g;

export function formatKiB(bytes) {
  return `${(bytes / 1024).toFixed(1)} KiB`;
}

export function collectEntryClosure(distDir) {
  const indexHtmlPath = path.join(distDir, 'index.html');
  if (!fs.existsSync(indexHtmlPath)) {
    throw new Error(`Renderer entry HTML not found: ${indexHtmlPath}`);
  }
  const html = fs.readFileSync(indexHtmlPath, 'utf8');
  const queue = [];
  for (const match of html.matchAll(HTML_ASSET_RE)) {
    queue.push(match[1]);
  }
  if (queue.length === 0) {
    throw new Error(`No entry assets referenced by ${indexHtmlPath}`);
  }

  const visited = new Set();
  while (queue.length > 0) {
    const rel = queue.shift();
    if (!rel || visited.has(rel)) continue;
    const fullPath = path.join(distDir, rel);
    if (!fs.existsSync(fullPath)) continue;
    visited.add(rel);
    if (rel.endsWith('.js')) {
      const source = fs.readFileSync(fullPath, 'utf8');
      for (const match of source.matchAll(STATIC_JS_IMPORT_RE)) {
        const next = path.posix.normalize(path.posix.join(path.posix.dirname(rel), match[1]));
        if (!visited.has(next)) queue.push(next);
      }
    }
  }
  return [...visited].sort();
}

export function measureRendererBundle(distDir) {
  const entryAssets = collectEntryClosure(distDir);
  let entryRawBytes = 0;
  let entryGzipBytes = 0;
  const entryFiles = [];
  for (const rel of entryAssets) {
    const content = fs.readFileSync(path.join(distDir, rel));
    const gzipBytes = gzipSync(content, { level: 9 }).length;
    entryRawBytes += content.length;
    entryGzipBytes += gzipBytes;
    entryFiles.push({ file: rel, rawBytes: content.length, gzipBytes });
  }

  const assetsDir = path.join(distDir, 'assets');
  if (!fs.existsSync(assetsDir)) {
    throw new Error(`Renderer assets directory not found: ${assetsDir}`);
  }
  const assetEntries = fs.readdirSync(assetsDir).sort();
  let totalJsRawBytes = 0;
  let totalJsGzipBytes = 0;
  let totalCssRawBytes = 0;
  let totalCssGzipBytes = 0;
  let jsChunkCount = 0;
  let cssChunkCount = 0;
  let largestJsChunk = { file: '', rawBytes: 0, gzipBytes: 0 };

  for (const name of assetEntries) {
    const fullPath = path.join(assetsDir, name);
    if (!fs.statSync(fullPath).isFile()) continue;
    if (name.endsWith('.js')) {
      const content = fs.readFileSync(fullPath);
      const gzipBytes = gzipSync(content, { level: 9 }).length;
      totalJsRawBytes += content.length;
      totalJsGzipBytes += gzipBytes;
      jsChunkCount += 1;
      if (gzipBytes > largestJsChunk.gzipBytes) {
        largestJsChunk = { file: name, rawBytes: content.length, gzipBytes };
      }
    } else if (name.endsWith('.css')) {
      const content = fs.readFileSync(fullPath);
      const gzipBytes = gzipSync(content, { level: 9 }).length;
      totalCssRawBytes += content.length;
      totalCssGzipBytes += gzipBytes;
      cssChunkCount += 1;
    }
  }

  if (jsChunkCount === 0) {
    throw new Error(`No JavaScript chunks found in ${assetsDir}`);
  }

  return {
    metrics: {
      entryGzipBytes,
      entryRawBytes,
      largestJsChunkGzipBytes: largestJsChunk.gzipBytes,
      totalJsGzipBytes,
      totalCssGzipBytes,
    },
    details: {
      entryFiles,
      largestJsChunk,
      jsChunkCount,
      cssChunkCount,
      totalJsRawBytes,
      totalCssRawBytes,
    },
  };
}

export function evaluateRendererBundleBudget(measurement, budgetConfig) {
  const budgets = budgetConfig?.budgets ?? {};
  const checks = [];
  for (const [metric, limit] of Object.entries(budgets)) {
    const actual = measurement.metrics[metric];
    if (typeof actual !== 'number' || !Number.isFinite(actual)) {
      checks.push({ metric, actual: null, limit, ok: false, reason: 'missing metric' });
      continue;
    }
    const ok = actual <= limit;
    checks.push({
      metric,
      actual,
      limit,
      delta: actual - limit,
      ok,
      reason: ok ? 'within budget' : `exceeds budget by ${formatKiB(actual - limit)}`,
    });
  }
  return {
    ok: checks.length > 0 && checks.every((check) => check.ok),
    checks,
  };
}

export function renderBundleBudgetMarkdown(measurement, evaluation) {
  const rows = evaluation.checks.map((check) => {
    const status = check.ok ? 'PASS' : 'FAIL';
    const actualText = check.actual == null ? 'missing' : `${formatKiB(check.actual)} (${check.actual} B)`;
    const limitText = `${formatKiB(check.limit)} (${check.limit} B)`;
    const headroom = check.actual == null ? '—' : formatKiB(check.limit - check.actual);
    return `| \`${check.metric}\` | ${actualText} | ${limitText} | ${headroom} | ${status} |`;
  });
  const entryList = measurement.details.entryFiles
    .map((item) => `\`${item.file}\` (${formatKiB(item.gzipBytes)} gzip)`)
    .join(', ');
  const largest = measurement.details.largestJsChunk;
  return [
    '### Desktop Renderer Bundle Budget',
    '',
    `Entry closure: ${entryList}`,
    `Largest JS chunk: \`${largest.file}\` (${formatKiB(largest.gzipBytes)} gzip / ${formatKiB(largest.rawBytes)} raw)`,
    `Total chunks: ${measurement.details.jsChunkCount} JS, ${measurement.details.cssChunkCount} CSS`,
    '',
    '| Metric | Actual | Budget | Headroom | Status |',
    '| --- | ---: | ---: | ---: | :---: |',
    ...rows,
    '',
  ].join('\n');
}

function runRendererBuild() {
  const { command, args, env, ...options } = resolvePnpmInvocation(
    ['--filter', 'desktop', 'exec', 'vite', 'build', '--config', 'vite.renderer.config.ts'],
    { npmExecPath: usablePnpmExecPath(process.env.npm_execpath, fs.existsSync) },
  );
  const result = spawnSync(command, args, {
    ...options,
    cwd: ROOT,
    stdio: 'inherit',
    env: { ...process.env, ...env },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`Desktop renderer Vite build failed with exit code ${result.status ?? 'unknown'}`);
  }
}

function main() {
  const { values } = parseArgs({
    options: {
      build: { type: 'boolean', default: false },
      'dist-dir': { type: 'string', default: DEFAULT_DIST_DIR },
      budget: { type: 'string', default: DEFAULT_BUDGET_PATH },
      json: { type: 'boolean', default: false },
    },
  });

  if (values.build) {
    runRendererBuild();
  }

  const budgetConfig = JSON.parse(fs.readFileSync(path.resolve(values.budget), 'utf8'));
  const measurement = measureRendererBundle(path.resolve(values['dist-dir']));
  const evaluation = evaluateRendererBundleBudget(measurement, budgetConfig);
  const markdown = renderBundleBudgetMarkdown(measurement, evaluation);

  if (process.env.GITHUB_STEP_SUMMARY) {
    fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
  }
  if (values.json) {
    process.stdout.write(`${JSON.stringify({ measurement, evaluation }, null, 2)}\n`);
  } else {
    process.stdout.write(`${markdown}\n`);
  }

  if (!evaluation.ok) {
    const failed = evaluation.checks.filter((check) => !check.ok);
    process.stderr.write(
      `Renderer bundle budget check failed:\n${failed.map((c) => `- ${c.metric}: ${c.reason}`).join('\n')}\n`,
    );
    process.exitCode = 1;
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
