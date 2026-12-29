import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  collectEntryClosure,
  evaluateRendererBundleBudget,
  measureRendererBundle,
  renderBundleBudgetMarkdown,
} from '../check-renderer-bundle-budget.mjs';
import {
  evaluateLongSessionReport,
  renderLongSessionMarkdown,
} from '../check-long-session-memory.mjs';
import {
  evaluateTransferBaselineReport,
  renderTransferBaselineMarkdown,
} from '../check-transfer-baseline-budget.mjs';

test('renderer bundle budget traces entry closure and flags regressions', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-bundle-budget-test-'));
  try {
    fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'index.html'),
      '<!doctype html><html><head><script type="module" src="/assets/index-aaa.js"></script><link rel="modulepreload" href="/assets/runtime-bbb.js"></head><body></body></html>',
    );
    fs.writeFileSync(
      path.join(dir, 'assets/index-aaa.js'),
      'import { helper } from "./shared-ccc.js"; console.log(helper());',
    );
    fs.writeFileSync(
      path.join(dir, 'assets/runtime-bbb.js'),
      'export const runtime = true;',
    );
    fs.writeFileSync(
      path.join(dir, 'assets/shared-ccc.js'),
      'export const helper = () => "hello world";',
    );
    fs.writeFileSync(
      path.join(dir, 'assets/lazy-ddd.js'),
      `export const payload = "${'x'.repeat(4096)}";`,
    );
    fs.writeFileSync(
      path.join(dir, 'assets/styles-eee.css'),
      'body { color: black; }',
    );

    assert.deepEqual(collectEntryClosure(dir), [
      'assets/index-aaa.js',
      'assets/runtime-bbb.js',
      'assets/shared-ccc.js',
    ]);

    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><html><body><script type="module" src="/assets/index-aaa.js"></script></body></html>');
    fs.writeFileSync(
      path.join(dir, 'assets/index-aaa.js'),
      'import{helper}from"./shared-ccc.js"; console.log(helper());',
    );
    assert.deepEqual(collectEntryClosure(dir), [
      'assets/index-aaa.js',
      'assets/shared-ccc.js',
    ]);

    const measurement = measureRendererBundle(dir);
    assert.equal(measurement.details.jsChunkCount, 4);
    assert.equal(measurement.details.cssChunkCount, 1);

    const passEval = evaluateRendererBundleBudget(measurement, {
      budgets: {
        entryGzipBytes: measurement.metrics.entryGzipBytes + 100,
        entryRawBytes: measurement.metrics.entryRawBytes + 100,
        largestJsChunkGzipBytes: measurement.metrics.largestJsChunkGzipBytes + 100,
        totalJsGzipBytes: measurement.metrics.totalJsGzipBytes + 100,
        totalCssGzipBytes: measurement.metrics.totalCssGzipBytes + 100,
      },
    });
    assert.equal(passEval.ok, true);
    assert.match(renderBundleBudgetMarkdown(measurement, passEval), /PASS/);

    const failEval = evaluateRendererBundleBudget(measurement, {
      budgets: {
        entryGzipBytes: measurement.metrics.entryGzipBytes - 1,
      },
    });
    assert.equal(failEval.ok, false);
    assert.equal(failEval.checks[0].ok, false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('long-session memory budget validates soak growth, primary reclaim, and worker growth', () => {
  const MiB = 1024 * 1024;
  const budgetConfig = {
    primaryRetiredBytes: 80 * MiB,
    budgets: {
      maxSoakHeapGrowthBytes: 16 * MiB,
      minPrimaryReclaimRatio: 0.7,
      maxWorkerRetireHeapGrowthBytes: 12 * MiB,
    },
  };
  const makeReport = ({ soakGrowthMiB, primaryReclaimMiB, workerGrowthMiB }) => ({
    measurements: [
      {
        kind: 'SOAK',
        cycles: 200,
        outputBytes: 112 * MiB,
        samples: [
          { cycle: 0, heap: 250 * MiB },
          { cycle: 199, heap: (250 + soakGrowthMiB) * MiB },
        ],
      },
      {
        kind: 'MEMORY',
        index: 0,
        heapBefore: 340 * MiB,
        heapAfter: (340 - primaryReclaimMiB) * MiB,
      },
      ...Array.from({ length: 8 }, (_, offset) => ({
        kind: 'MEMORY',
        index: offset + 1,
        heapBefore: 262 * MiB,
        heapAfter: (260 + (offset === 7 ? workerGrowthMiB : 0)) * MiB,
      })),
    ],
  });

  const healthy = evaluateLongSessionReport(
    makeReport({ soakGrowthMiB: 1, primaryReclaimMiB: 78, workerGrowthMiB: 0.5 }),
    budgetConfig,
  );
  assert.equal(healthy.ok, true);
  assert.match(renderLongSessionMarkdown(healthy), /Long-Session Memory Soak Budget/);

  const leaked = evaluateLongSessionReport(
    makeReport({ soakGrowthMiB: 24, primaryReclaimMiB: 30, workerGrowthMiB: 15 }),
    budgetConfig,
  );
  assert.equal(leaked.ok, false);
  assert.equal(leaked.checks.filter((check) => !check.ok).length, 3);
});

test('transfer baseline budget checks wire bytes, messages, retransmits, and selfChecks', () => {
  const budgetConfig = {
    scope: 'v1',
    profiles: {
      desktop: {
        open_long_task: {
          upWireBytes: 8500,
          downWireBytes: 24000,
          downMessages: 21,
          downRetransmitFrames: 0,
        },
      },
    },
  };
  const baseReport = {
    selfChecks: [{ profile: 'desktop', name: 'open_long_task has traffic', result: 'pass', detail: '19 messages' }],
    profiles: {
      desktop: {
        stages: {
          open_long_task: {
            totals: {
              controller_to_host: { wireBytes: 7590 },
              host_to_controller: { wireBytes: 21363, messages: 19, retransmitFrames: 0 },
            },
          },
        },
      },
    },
  };

  const passEval = evaluateTransferBaselineReport(baseReport, budgetConfig);
  assert.equal(passEval.ok, true);
  assert.match(renderTransferBaselineMarkdown(passEval), /PASS/);

  const regressed = structuredClone(baseReport);
  regressed.profiles.desktop.stages.open_long_task.totals.host_to_controller.wireBytes = 28000;
  regressed.profiles.desktop.stages.open_long_task.totals.host_to_controller.retransmitFrames = 1;
  regressed.selfChecks.push({ profile: 'desktop', name: 'broken', result: 'fail', detail: 'bad' });

  const failEval = evaluateTransferBaselineReport(regressed, budgetConfig);
  assert.equal(failEval.ok, false);
  const failedMetrics = failEval.checks.filter((check) => !check.ok).map((check) => check.metric);
  assert.deepEqual(failedMetrics.sort(), ['broken', 'downRetransmitFrames', 'downWireBytes']);
});
