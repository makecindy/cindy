import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, writeFile, realpath, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { withDelivery, readDeliveries } from '../suite-deliveries.mjs';
import { collectionEnvironment, recordRuntimeHandoff } from '../collection-handoff.mjs';
import { withEngineCaptureWindows } from './engine-workload-windows.mjs';

// Real authorization/request/registration/import helpers; renderer and exporter
// are explicit fixtures. No Electron, runtime installation or client launch.
for (const exported of [true, false])
  test(`pair scopes preserve late ownership and require export=${exported}`, async () => {
    const base = await realpath(os.tmpdir()),
      root = await mkdtemp(path.join(base, 'cindy-pair-window-'));
    const previous = globalThis.window;
    try {
      let env;
      await withDelivery({ root, runId: 'run', sceneId: 'same-scene' }, async () => {
        env = collectionEnvironment({ runId: 'run', buildId: 'build', collectionRequired: true });
      });
      const runtime = path.dirname(env.CINDY_PERFORMANCE_DELIVERY_DIR),
        launchFile = path.join(root, 'launch.json');
      await writeFile(
        launchFile,
        JSON.stringify({ collectionDeliveryDirectory: env.CINDY_PERFORMANCE_DELIVERY_DIR }),
      );
      let current = { windowId: 'startup', directory: runtime },
        sequence = 0,
        inFlight = 0;
      const order = [],
        rows = [],
        starts = [];
      const freeze = async () => {
        const destination = path.join(current.directory, 'export');
        await mkdir(destination, { recursive: true });
        const record = {
          schemaVersion: 'collection-v1',
          eventName: 'fixture',
          capability: 'D15',
          source: 'fixture',
          runId: 'run',
          buildId: 'build',
          scenarioId: 'same-scene',
          processInstanceId: 'main',
          processRole: 'main',
          clockDomain: 'main',
          monotonicMs: ++sequence,
          sequence,
          wallClockAnchor: { unixMs: 1, monotonicMs: 0, uncertaintyMs: null },
          attributes: {
            operationWindowId: current.lateOwner ?? current.windowId,
            captureWindowId: current.windowId,
          },
          measurements: [],
          quality: { status: 'collected', tier: 'fixture' },
        };
        rows.push(record);
        const bytes = JSON.stringify(record) + '\n';
        await writeFile(path.join(destination, 'window-0.jsonl'), bytes);
        await writeFile(
          path.join(destination, 'export-manifest.json'),
          JSON.stringify({
            runId: 'run',
            buildId: 'build',
            scenarioId: 'same-scene',
            windowId: current.windowId,
            captureWindowId: current.windowId,
            frozen: true,
            rendererDrained: true,
            eventScopes: [
              {
                scenarioId: 'same-scene',
                operationWindowId: record.attributes.operationWindowId,
                count: 1,
              },
            ],
            files: [
              { file: 'window-0.jsonl', sha256: createHash('sha256').update(bytes).digest('hex') },
            ],
          }),
        );
        order.push('freeze:' + current.windowId);
      };
      globalThis.window = {
        electronAPI: {
          performanceTrace: {
            switchCollectionWindow: async (id) => {
              assert.equal(inFlight, 0, 'never switch either live owner');
              await freeze();
              const directory = path.join(runtime, 'windows', id);
              const request = JSON.parse(
                await readFile(path.join(directory, 'request.json'), 'utf8'),
              );
              assert.equal(request.scenarioId, 'same-scene');
              current = { directory, windowId: id };
              order.push('switch:' + id);
              return { switched: true, windowId: id, frozen: true, exported };
            },
            markCollectionWindowBoundary: async (id) => {
              assert.equal(id, current.windowId, 'old outer scope must not be marked again');
              order.push('mark:' + id);
              return { marked: true, windowId: id };
            },
          },
        },
      };
      const page = { evaluate: (fn, arg) => fn(arg) };
      const run = withEngineCaptureWindows(
        {
          root,
          page,
          launchFile,
          runId: 'run',
          sceneId: 'same-scene',
          buildId: 'build',
          split: true,
          save: async (name, raw, phase) => {
            if (name === 'collection-window-start') starts.push({ phase, request: raw.request });
            return { uri: phase.label + '/' + name, sha256: 'fixture' };
          },
        },
        async (windows) => {
          assert.equal(exported, true, 'unconfirmed export must not dispatch owners');
          await windows.rotate('round-0', { confirmedIdle: true });
          const ownerWindow = windows.current.windowId;
          inFlight = 2;
          await assert.rejects(windows.rotate('unsafe'), /settled owners/);
          inFlight = 0; // both actual terminals would be awaited by the driver
          await windows.rotate('round-1', { confirmedIdle: true });
          current.lateOwner = ownerWindow; // late row keeps its old operation scope
          await windows.rotate('cleanup-gap', { confirmedIdle: true });
        },
      );
      if (!exported) {
        await assert.rejects(run, /freeze\/export unconfirmed/);
        return;
      }
      await run;
      await freeze(); // actual runtime final close owns this boundary
      assert.equal(new Set(starts.map((s) => s.request.windowId)).size, 4);
      const deliveries = await readDeliveries(root, 'run', root);
      assert.equal(deliveries.issues.length, 0);
      assert.equal(deliveries.calls.filter((c) => c.kind?.startsWith('engine-pair/')).length, 4);
      const handoff = await recordRuntimeHandoff({
        raw: root,
        out: root,
        runId: 'run',
        buildId: 'build',
      });
      assert.equal(handoff.complete, true, JSON.stringify(handoff.issues));
      assert.equal(handoff.files.length, 5);
      assert(rows.some((r) => r.attributes.operationWindowId !== r.attributes.captureWindowId));
      for (const { request } of starts) {
        const mark = order.indexOf('mark:' + request.windowId),
          frozen = order.indexOf('freeze:' + request.windowId);
        assert(mark >= 0 && frozen > mark);
      }
    } finally {
      globalThis.window = previous;
      assert.equal(path.dirname(await realpath(root)), base);
      await rm(root, { recursive: true });
    }
  });
