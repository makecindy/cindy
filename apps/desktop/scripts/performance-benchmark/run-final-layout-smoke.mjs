import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright-core';
import { buildPage } from '../ui-page/build.mjs';
import { origin, pageResponse } from '../ui-page/run.mjs';
import definition from '../fixtures/companion-performance/suite.mjs';
import { beginLocalTrace } from '../../src/main/performance-trace/otel.ts';
import {
  prepareTaskTrace,
  dispatchTaskTrace,
  noteTaskReplyBroadcast,
  bindTaskSettlement,
  observeTaskReplyReceipt,
  finishTaskTrace,
} from '../../src/main/performance-trace/task-chain.ts';
import { parsePerformanceReplyReceipt } from '../../src/shared/performanceReplyReceipt.ts';
import { readTurn } from './turn-reply-receipts.mjs';

const [executablePath, out, mode] = process.argv.slice(2);
assert(mode === undefined || mode === '--lifecycle');
const lifecycle = mode === '--lifecycle';
assert(executablePath && out);
await mkdir(out);
const save = (name, value) =>
  writeFile(path.join(out, name + '.json'), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const file = fileURLToPath(new URL('../fixtures/companion-performance/suite.mjs', import.meta.url));
const bundle = await buildPage({
  ...definition,
  entry: './b3-final-layout.ts',
  file,
  dir: path.dirname(file),
});
const ui = {
  page: definition.name,
  case: 'default',
  theme: 'light',
  locale: 'en',
  platform: process.platform,
  viewport: definition.viewport,
  data: {},
};
const result = {
  passed: false,
  scope: 'isolated mock host and product renderer',
  bundle: bundle.sourceDigest,
  rows: [],
  sources: {},
};
for (const rel of [
  './run-final-layout-smoke.mjs',
  './final-layout-bounds.mjs',
  './turn-reply-receipts.mjs',
  '../fixtures/companion-performance/b3-final-layout.ts',
  '../../src/main/performance-trace/final-reply-layout.ts',
  '../../src/main/performance-trace/task-chain.ts',
  '../../src/main/performance-trace/index.ts',
  '../../src/shared/performanceReplyReceipt.ts',
  '../../src/renderer/lib/makerChatStore.ts',
  '../../src/renderer/lib/replyReceiptProbe.ts',
  '../../src/renderer/components/chat/MessageStream.tsx',
]) {
  result.sources[rel] = createHash('sha256')
    .update(await readFile(new URL(rel, import.meta.url)))
    .digest('hex');
}
const browser = await chromium.launch({ executablePath, headless: true });
try {
  for (const scenario of lifecycle ? ['stable-row','changed-recording','duplicate-mounted-row'] : [
    'success',
    'duplicate',
    'cancel',
    'failure',
    'wrong-attempt',
    'wrong-row',
    'missing-attempt',
    'missing-generation',
    'missing-final-snapshot',
    'silent-stop',
    'missing-layout',
    'wrong-instance',
    'duplicate-terminal',
    'previously-completed',
    'foreign-recording',
  ]) {
    const ctx = await browser.newContext({
      viewport: definition.viewport,
      serviceWorkers: 'block',
    });
    const id = 'fixture-session-beta',
      msg = 'fixture-final-layout',
      host = { id, instanceId: 'fixture-instance', agentKind: 'pi' };
    const recording = beginLocalTrace('task-chain');
    const row = { scenario, stages: [], bounds: null };
    if (lifecycle) row.rendererFinalStages = [];
    result.rows.push(row);
    try {
      await ctx.route('**/*', async (route) => {
        const response = pageResponse(route.request().url(), bundle, { ...ui, data: {
          recordingId: scenario === 'foreign-recording' ? 'previous-fixture' : 'fixture-' + scenario,
        } });
        if (response) await route.fulfill(response);
        else await route.abort();
      });
      const page = await ctx.newPage();
      await page.exposeFunction('receiveFinalReceipt', (raw) => {
        if (lifecycle && ['final-ingress','final-layout'].includes(raw?.stage) && raw.sessionId===id && raw.persistId===msg) {
          row.rendererFinalStages.push({stage:raw.stage,originalRecording:raw.recordingId==='fixture-'+scenario});
        }
        const receipt = parsePerformanceReplyReceipt(raw, 'fixture-' + scenario);
        if (
          receipt &&
          receipt.sessionId === id &&
          receipt.persistId === msg
        ) {
          row.stages.push(receipt.stage);
          observeTaskReplyReceipt(receipt);
        }
      });
      await page.goto(origin);
      await page.waitForFunction(() => window.__companionPerformance);
      await page.evaluate(() => window.__companionPerformance.open('beta'));
      await page.locator('[data-message-client-id="fixture-beta-300"]').waitFor();
      prepareTaskTrace(host, 1);
      dispatchTaskTrace(host);
      const keys = {
        sessionInstanceId: host.instanceId,
        sessionTurnGeneration: 1,
        turnAttemptToken: 7,
      };
      const text = {
        source: 'pi',
        type: 'text',
        data: { text: 'Fixture response.', isFinal: true, isFullText: true },
      };
      const end = {
        source: 'pi',
        type: scenario === 'failure' ? 'error' : 'done',
        data: {
          cancelled: scenario === 'cancel',
          isTerminal: true,
          silentStop: scenario === 'silent-stop',
          ...(scenario === 'failure' ? { message: 'fixture failure' } : {}),
        },
      };
      const emit = (event) =>
        page.evaluate(
          ({ id, msg, event }) =>
            window.__uiPage.emit('maker-event', { sessionId: id, persistId: msg, event }),
          { id, msg, event },
        );
      await emit({ source: 'pi', type: 'text', data: { text: 'Fixture draft', isFinal: false } });
      await page
        .locator('[data-message-client-id="' + msg + '"] p')
        .first()
        .waitFor();
      if (scenario === 'previously-completed') {
        await emit({ ...text, hostProjection: true, agentMeta: { turnCompleted: true } });
        await emit(end);
        await page.waitForTimeout(100);
      }
      if (scenario !== 'missing-final-snapshot')
        noteTaskReplyBroadcast(
          host,
          {
            ...text,
            ...keys,
            sessionInstanceId: scenario === 'wrong-instance' ? 'other-instance' : host.instanceId,
            turnAttemptToken: scenario === 'missing-attempt' ? undefined : 7,
            sessionTurnGeneration: scenario === 'missing-generation' ? undefined : 1,
          },
          msg,
        );
      if (scenario === 'duplicate') noteTaskReplyBroadcast(host, { ...text, ...keys }, msg);
      await emit(text);
      await page.waitForTimeout(35);
      if (lifecycle) {
        assert(row.stages.includes('final-ingress'), 'original row ingress must precede boundary change');
        if (scenario === 'changed-recording') {
          await page.evaluate(() => { window.__uiPage.ctx.data.recordingId='next-recording'; });
        }
        if (scenario === 'duplicate-mounted-row') {
          await page.evaluate(id => {
            const selector='[data-scroll-container] [data-message-client-id="'+id+'"]';
            const element=document.querySelector(selector);
            const duplicate=document.createElement('div');
            duplicate.dataset.messageClientId=id;
            element.closest('[data-scroll-container]').append(duplicate);
            if(document.querySelectorAll(selector).length!==2) throw Error('expected two mounted rows');
          },msg);
        }
      }
      const terminal = { ...end, ...keys, turnAttemptToken: scenario === 'wrong-attempt' ? 8 : 7 };
      bindTaskSettlement(host, terminal, scenario === 'wrong-row' ? 'fixture-other' : msg);
      finishTaskTrace(host, 1, terminal);
      if (scenario === 'duplicate-terminal') finishTaskTrace(host, 1, terminal);
      if (scenario !== 'missing-layout') {
        await emit(end);
        await page.waitForTimeout(100);
        await emit({ ...text, hostProjection: true, agentMeta: { turnCompleted: true } });
      }
      await page.waitForTimeout(300);
      const otel = recording.finish();
      const report = {
        reportId: 'fixture-' + scenario,
        partial: false,
        coverage: { otel: { status: 'complete' } },
        droppedEvents: 0,
        otel,
      };
      const root = otel.resourceSpans[0].scopeSpans[0].spans.find((s) => s.name === 'task.turn');
      const parsed = readTurn(
        {
          attempt: 1,
          engine: 'pi',
          reportId: report.reportId,
          traceId: root.traceId,
          turnSpanId: root.spanId,
        },
        report,
      );
      row.bounds = parsed.finalReactLayout;
      await save(scenario, report);
      const eligible = scenario === 'success' || scenario === 'stable-row';
      assert.equal(row.bounds !== null, eligible, scenario);
      if (lifecycle) {
        assert.deepEqual(row.rendererFinalStages.map(s=>s.stage),eligible?['final-ingress','final-layout']:['final-ingress']);
        assert(row.rendererFinalStages.every(s=>s.originalRecording));
      }
    } finally {
      recording.finish();
      await ctx.close();
    }
  }
  result.passed = true;
} finally {
  await browser.close();
  await save('index', result);
}
