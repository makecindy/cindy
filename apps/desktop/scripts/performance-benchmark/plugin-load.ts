import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { chromium, type Browser, type BrowserContext } from 'playwright-core';
import { GhostManager } from '../../src/main/cindy-brain/GhostManager';
import { GhostRuntime } from '../../src/main/cindy-brain/runtime/GhostRuntime';
import { createGhostPageHandler } from '../../src/main/cindy-brain/runtime/ghostPageHandler';
import {
  GHOST_BOOT_PATH,
  GHOST_MAIL_SDK_PATH,
} from '../../src/main/cindy-brain/runtime/ghostFiles';
import { runGhostSnapshotWorkerRequest } from '../../src/main/cindy-brain/ghostSnapshotWorkerProcess';
import { writeTestCindyPackage } from '../../src/main/cindy-brain/__tests__/cindyPackageFixture';
import { installedGhostStoragePart } from '../../src/shared/pluginIdentity';
import { beginLocalTrace, traceDiagnosticOperation } from '../../src/main/performance-trace/otel';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';

const [mode, executablePath, output] = process.argv.slice(2);
const cases = ['success', 'entry-error', 'navigation-error'] as const;
type Scenario = (typeof cases)[number];
const entryBody = (scenario: Scenario) =>
  "performance.mark('entry-begin');" +
  (scenario === 'entry-error'
    ? 'throw new Error();'
    : "globalThis.fixtureProbe = () => 42; performance.mark('entry-end');");

async function sample(browser: Browser, scratch: string, record: (r: unknown) => Promise<void>) {
  const manager = new GhostManager({
    getRootDir: () => path.join(scratch, 'installs'),
    mutateSnapshot: async ({ parentDir, ...r }) => {
      await runGhostSnapshotWorkerRequest(r, parentDir);
    },
  });
  const contexts: BrowserContext[] = [];
  let recording: ReturnType<typeof beginLocalTrace> | undefined;
  try {
    // Standard local package install in a new root. No capabilities or external services.
    for (const scenario of cases) {
      const id = 'fixture-' + scenario;
      const file = await writeTestCindyPackage(
        path.join(scratch, id + '.cindy'),
        {
          schemaVersion: 2,
          id,
          name: 'Fixture',
          version: '1.0.0',
          kind: 'chip',
          entry: 'main.js',
          slots: ['tool'],
          tools: [{ name: 'fixture_probe', description: 'Fixture' }],
        },
        { 'main.js': entryBody(scenario) },
      );
      const installed = await manager.install(file, { namespace: null });
      assert('ghost' in installed && installed.ghost, 'fixture-install');
    }
    assert.equal((await manager.listAsync()).length, cases.length);
    // tsx does not implement the Vite ?raw loader. Use the exact SDK bytes for this fixture route.
    const sdk = await fs.readFile(
      'apps/desktop/src/main/cindy-brain/runtime/mailComposeRuntime.js',
    );
    recording = beginLocalTrace();
    const ghosts = await manager.listAsync();
    const rows = [];
    for (const scenario of cases) {
      const ghost = ghosts.find((g) => g.manifest.id === 'fixture-' + scenario);
      assert(ghost?.enabled && ghost.approval?.state === 'approved', 'fixture-not-approved');
      const contextStarted = performance.now();
      const context = await browser.newContext({ serviceWorkers: 'block' });
      contexts.push(context);
      const page = await context.newPage();
      const browserContextAndPageMs = performance.now() - contextStarted;
      const origin = 'https://fixture.invalid';
      const handler = createGhostPageHandler({
        measureEntryRead: (read) => traceDiagnosticOperation('plugin.runtime.entry_read', read),
        ghost,
        origin,
        isCurrent: () => true,
        log: { warn() {}, error() {} },
        ghostKvStore: null,
        ghostWakeHandler: null,
        ghostAppContextProvider: null,
        ghostModelPickerProvider: null,
        ghostAgentModelsProvider: null,
        ghostMediaModelsProvider: null,
        ghostModelsHandler: null,
        ghostSecretsHandler: null,
        ghostOauthHandler: null,
        ghostConnectionsHandler: null,
        serveGhostMedia: async () => new Response(null, { status: 403 }),
        serveGhostLibraryFile: async () => new Response(null, { status: 403 }),
        serveGhostGallery: async () => new Response(null, { status: 403 }),
      });
      let entryResponseMs: number | null = null,
        entryResponses = 0,
        pageErrors = 0,
        unexpectedRequests = 0;
      page.on('pageerror', () => pageErrors++);
      await context.route('**/*', async (route) => {
        const url = new URL(route.request().url());
        if (url.origin !== origin) {
          unexpectedRequests++;
          await route.abort();
          return;
        }
        if (scenario === 'navigation-error' && url.pathname === GHOST_BOOT_PATH) {
          await route.abort('failed');
          return;
        }
        const at = performance.now();
        const response = await handler(new Request(url));
        if (url.pathname === '/main.js') {
          entryResponses++;
          entryResponseMs = performance.now() - at;
          assert.equal(response.status, 200);
        }
        await route.fulfill({
          status: response.status,
          headers: Object.fromEntries(response.headers),
          body:
            response.ok && url.pathname === GHOST_MAIL_SDK_PATH
              ? sdk
              : Buffer.from(await response.arrayBuffer()),
        });
      });
      let creates = 0;
      const runtime = new GhostRuntime({
        adapter: {
          create: () => {
            creates++;
            return {
              load: async () => {
                await page.goto(origin + GHOST_BOOT_PATH, { waitUntil: 'load' });
              },
              onGone() {},
              destroy() {},
              crashForTest() {},
            };
          },
        },
      });
      const result = await runtime.spawn(ghost);
      const running = result.ok && result.state === 'running';
      const state = runtime.stateOf(installedGhostStoragePart(ghost));
      assert.equal(state, scenario === 'navigation-error' ? 'crashed' : 'running');
      const browserPhases = running
        ? await page.evaluate(() => {
            const resource = performance
              .getEntriesByType('resource')
              .find((e) => new URL(e.name).pathname === '/main.js') as
              PerformanceResourceTiming | undefined;
            const begin = performance.getEntriesByName('entry-begin')[0]?.startTime,
              end = performance.getEntriesByName('entry-end')[0]?.startTime;
            const fixture = globalThis as typeof globalThis & { fixtureProbe?: () => number };
            return {
              entryResourceMs: resource ? resource.responseEnd - resource.startTime : null,
              entryBegan: begin !== undefined,
              markedExecutionMs: begin !== undefined && end !== undefined ? end - begin : null,
              fixtureCallable: fixture.fixtureProbe?.() === 42,
            };
          })
        : null;
      if (running) {
        await runtime.spawn(ghost);
        assert(browserPhases?.entryBegan);
        assert(browserPhases.entryResourceMs !== null);
      }
      assert.equal(creates, 1);
      assert.equal(entryResponses, running ? 1 : 0);
      assert.equal(unexpectedRequests, 0);
      assert.equal(browserPhases?.fixtureCallable ?? false, scenario === 'success');
      assert.equal(pageErrors, scenario === 'entry-error' ? 1 : 0);
      rows.push({
        scenario,
        creates,
        browserContextAndPageMs,
        entryResponses,
        pageErrors,
        running,
        entryResponseMs,
        ...browserPhases,
      });
      runtime.stop(installedGhostStoragePart(ghost));
      await context.close();
    }
    const raw = recording.finish();
    const spans = raw.resourceSpans.flatMap((r) => r.scopeSpans.flatMap((s) => s.spans));
    const names = [
      'plugin.runtime.entry_read',
      'plugin.discovery.enumerate',
      'plugin.discovery.receipt_read',
      'plugin.runtime.create',
      'plugin.runtime.boot',
      'plugin.runtime.attempt',
    ];
    assert.equal(raw.droppedSpans + raw.incompleteSpans, 0);
    assert.equal(spans.length, 15);
    assert.equal(
      spans.filter((s) => s.name === 'plugin.runtime.entry_read' && s.status.code === 1).length,
      2,
    );
    assert(spans.every((s) => names.includes(s.name) && !s.attributes.length));
    const attempts = spans.filter((s) => s.name === 'plugin.runtime.attempt');
    assert.equal(attempts.length, 3);
    assert.equal(spans.filter((s) => s.name === 'plugin.discovery.enumerate').length, 1);
    assert.equal(spans.filter((s) => s.name === 'plugin.discovery.receipt_read').length, 3);
    attempts.forEach((a, i) => {
      assert.equal(a.status.code, rows[i].running ? 1 : 2);
      const children = spans.filter((s) => s.traceId === a.traceId && s.parentSpanId === a.spanId);
      assert.deepEqual(
        children.map((s) => s.name),
        ['plugin.runtime.create', 'plugin.runtime.boot'],
      );
      assert.equal(children[0].status.code, 1);
      assert.equal(children[1].status.code, a.status.code);
    });
    // Positive field projection: no IDs, names, paths, errors or span attributes from the plugin.
    await record({
      rows,
      spans: spans.map((s) => ({
        phase: s.name,
        trace: s.traceId,
        span: s.spanId,
        parent: s.parentSpanId,
        startNs: s.startTimeUnixNano,
        endNs: s.endTimeUnixNano,
        status: s.status.code,
      })),
      dropped: raw.droppedSpans,
      incomplete: raw.incompleteSpans,
    });
  } finally {
    recording?.finish();
    manager.disposeNotificationIndex();
    for (const c of contexts) await c.close();
  }
}

async function main() {
  assert((mode === 'smoke' || mode === 'formal') && output && executablePath);
  await fs.mkdir(output);
  const index: {
    status: string;
    completed: string[];
    before?: string;
    after?: string;
    revision?: string;
    fixtureSha256?: string;
    browser?: string;
    failure?: string;
  } = { status: 'running', completed: [] };
  const hash = async () =>
    (
      await collectStartupSourceFingerprint(process.cwd(), {
        runGit: (args: string[], cwd: string) =>
          execFileSync('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'] }),
      })
    ).digest;
  let browser: Browser | undefined;
  try {
    index.before = await hash();
    index.revision = execFileSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).trim();
    index.fixtureSha256 = createHash('sha256')
      .update(cases.map(entryBody).join('\n'))
      .digest('hex');
    browser = await chromium.launch({ headless: true, executablePath });
    index.browser = browser.version();
    for (const run of mode === 'smoke' ? ['smoke'] : ['warmup', 'run1', 'run2', 'run3']) {
      const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-a2-'));
      try {
        await sample(browser, dir, async (report) => {
          await fs.writeFile(path.join(output, run + '.json'), JSON.stringify(report, null, 2), {
            flag: 'wx',
          });
        });
        index.completed.push(run);
      } finally {
        await fs.rm(dir, { recursive: true, force: true });
      }
    }
    index.after = await hash();
    assert.equal(index.before, index.after);
    index.status = 'passed';
  } catch (error) {
    index.status = 'failed';
    const sourceLine =
      error instanceof Error ? /plugin-load\.ts:(\d+)/.exec(error.stack ?? '')?.[1] : undefined;
    index.failure = 'check-' + (sourceLine ?? 'unlocated');
    process.exitCode = 1;
  } finally {
    await browser?.close();
    await fs.writeFile(path.join(output, 'index.json'), JSON.stringify(index, null, 2), {
      flag: 'wx',
    });
  }
}
void main();
