#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { resolvePnpmInvocation, usablePnpmExecPath } from './shared/pnpm-invocation.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_BUDGET_PATH = path.join(ROOT, 'scripts/transfer-baseline-budget.json');

function formatBytes(bytes) {
  if (bytes >= 1024) return `${(bytes / 1024).toFixed(1)} KiB`;
  return `${bytes} B`;
}

export function evaluateTransferBaselineReport(report, budgetConfig) {
  const checks = [];
  const selfChecks = Array.isArray(report?.selfChecks) ? report.selfChecks : [];
  const failedSelfChecks = selfChecks.filter((entry) => entry.result === 'fail');
  if (failedSelfChecks.length > 0) {
    for (const entry of failedSelfChecks) {
      checks.push({
        profile: entry.profile ?? 'global',
        stage: 'self-check',
        metric: entry.name ?? 'unknown',
        actual: 'fail',
        limit: 'pass',
        ok: false,
        detail: entry.detail ?? 'self-check failed',
      });
    }
  }

  const profileBudgets = budgetConfig?.profiles ?? {};
  for (const [profileId, stageBudgets] of Object.entries(profileBudgets)) {
    const profileReport = report?.profiles?.[profileId];
    if (!profileReport) {
      checks.push({
        profile: profileId,
        stage: '*',
        metric: 'profile',
        actual: null,
        limit: 'present',
        ok: false,
        detail: `missing profile "${profileId}" in transfer baseline report`,
      });
      continue;
    }

    for (const [stageId, limits] of Object.entries(stageBudgets)) {
      const stageReport = profileReport.stages?.[stageId];
      if (!stageReport) {
        checks.push({
          profile: profileId,
          stage: stageId,
          metric: 'stage',
          actual: null,
          limit: 'present',
          ok: false,
          detail: `missing stage "${stageId}" for profile "${profileId}"`,
        });
        continue;
      }

      const observed = {
        upWireBytes: stageReport.totals?.controller_to_host?.wireBytes,
        downWireBytes: stageReport.totals?.host_to_controller?.wireBytes,
        downMessages: stageReport.totals?.host_to_controller?.messages,
        downRetransmitFrames: stageReport.totals?.host_to_controller?.retransmitFrames,
      };

      for (const [metric, limit] of Object.entries(limits)) {
        const actual = observed[metric];
        if (typeof actual !== 'number' || !Number.isFinite(actual)) {
          checks.push({
            profile: profileId,
            stage: stageId,
            metric,
            actual: null,
            limit,
            ok: false,
            detail: 'missing metric in report',
          });
          continue;
        }
        const ok = actual <= limit;
        checks.push({
          profile: profileId,
          stage: stageId,
          metric,
          actual,
          limit,
          ok,
          detail: ok ? 'within budget' : `${actual} > ${limit}`,
        });
      }
    }
  }

  return {
    ok: checks.length > 0 && checks.every((check) => check.ok),
    checks,
  };
}

export function renderTransferBaselineMarkdown(evaluation) {
  const grouped = new Map();
  for (const check of evaluation.checks) {
    const key = `${check.profile}::${check.stage}`;
    if (!grouped.has(key)) grouped.set(key, { profile: check.profile, stage: check.stage, items: [] });
    grouped.get(key).items.push(check);
  }
  const rows = [];
  for (const group of grouped.values()) {
    const byMetric = Object.fromEntries(group.items.map((item) => [item.metric, item]));
    const formatCell = (item, isBytes) => {
      if (!item) return '—';
      if (item.actual == null) return `MISSING (<= ${item.limit})`;
      const actualText = isBytes ? formatBytes(item.actual) : String(item.actual);
      const limitText = isBytes ? formatBytes(item.limit) : String(item.limit);
      return `${actualText} / ${limitText}`;
    };
    const stageOk = group.items.every((item) => item.ok);
    rows.push(
      `| ${group.profile} | \`${group.stage}\` | ${formatCell(byMetric.upWireBytes, true)} | ${formatCell(byMetric.downWireBytes, true)} | ${formatCell(byMetric.downMessages, false)} | ${formatCell(byMetric.downRetransmitFrames, false)} | ${stageOk ? 'PASS' : 'FAIL'} |`,
    );
  }
  return [
    '### Device Link Transfer Baseline Budget (v1)',
    '',
    '| Profile | Stage | ↑ Wire (actual / budget) | ↓ Wire (actual / budget) | ↓ Msgs | ↓ Retrans | Status |',
    '| --- | --- | ---: | ---: | ---: | ---: | :---: |',
    ...rows,
    '',
  ].join('\n');
}

function runTransferBaseline(scope, outDir) {
  const { command, args, env, ...options } = resolvePnpmInvocation(
    [
      '--filter',
      'desktop',
      'exec',
      'vitest',
      'run',
      '--config',
      'vitest.transfer-baseline.config.ts',
      'src/test/transfer-baseline/transferBaseline.bench.ts',
    ],
    { npmExecPath: usablePnpmExecPath(process.env.npm_execpath, fs.existsSync) },
  );
  const result = spawnSync(command, args, {
    ...options,
    cwd: ROOT,
    stdio: 'inherit',
    env: {
      ...process.env,
      ...env,
      TRANSFER_BASELINE_SCOPE: scope,
      TRANSFER_BASELINE_OUT: outDir,
    },
  });
  if (result.error) throw result.error;
  if (result.status !== 0) {
    throw new Error(`transferBaseline.bench.ts failed with exit code ${result.status ?? 'unknown'}`);
  }
  return path.join(outDir, 'transfer-baseline.json');
}

function main() {
  const { values } = parseArgs({
    options: {
      budget: { type: 'string', default: DEFAULT_BUDGET_PATH },
      report: { type: 'string' },
      scope: { type: 'string' },
    },
  });

  const budgetConfig = JSON.parse(fs.readFileSync(path.resolve(values.budget), 'utf8'));
  const scope = values.scope || budgetConfig.scope || 'v1';

  let reportPath = values.report ? path.resolve(values.report) : null;
  let tempDir = null;
  if (!reportPath) {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-transfer-budget-'));
    reportPath = runTransferBaseline(scope, tempDir);
  }

  try {
    const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
    const evaluation = evaluateTransferBaselineReport(report, budgetConfig);
    const markdown = renderTransferBaselineMarkdown(evaluation);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${markdown}\n`);
    }
    process.stdout.write(`\n${markdown}\n`);
    if (!evaluation.ok) {
      const failed = evaluation.checks.filter((check) => !check.ok);
      process.stderr.write(
        `Transfer baseline budget check failed:\n${failed.map((c) => `- ${c.profile} ${c.stage} ${c.metric}: ${c.detail}`).join('\n')}\n`,
      );
      process.exitCode = 1;
    }
  } finally {
    if (tempDir) {
      fs.rmSync(tempDir, { recursive: true, force: true });
    }
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
