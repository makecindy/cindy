import assert from 'node:assert/strict';
import { writeFile } from 'node:fs/promises';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createHostAttachments } from '../attachments.js';
import { hostMediaIngest } from '../media-store.js';
import type { createHostMessageStore } from '../message-store.js';
import type { saveAgentInputQueueSnapshot } from '../../../desktop/src/main/localDb/agentInputQueueSnapshots.js';
import type { createInputQueue } from '../agent/input-queue.mjs';

type QueuePorts = {
  persistQueueSnapshot: typeof saveAgentInputQueueSnapshot;
  persistMessage: ReturnType<typeof createHostMessageStore>;
};

type SshQueueFixture = (context: TestContext, options: {
  observeEvent(event: { type: string; projection?: { recovery?: { kind: string } | null } }): void;
  observeQueue(ports: QueuePorts, profileDir: string): QueuePorts & {
    createAttachments(deps: { assertCurrent(): void }): ReturnType<typeof createHostAttachments>;
  };
}) => Promise<{
  connectSaved(): Promise<void>;
  create(): Promise<{ id: string }>;
  send(id: string, item?: Record<string, unknown>): Promise<unknown>;
  legacyProxy: { request(path: string, body: Record<string, unknown>): Promise<unknown> };
  profileDir: string;
  queue: ReturnType<typeof createInputQueue>;
  remote: { calls: { method: string }[] };
  taskOptions: { db: { prepare(sql: string): { all(id: string): unknown[] } } };
}>;

const cases = ['text edit', 'full edit', 'first enqueue', 'queue-head retry'] as const;

export function registerSshQueueAdmissionCases(createFixture: SshQueueFixture) {
  for (const action of cases) {
    test('Host SSH final queue admission: ' + action, { timeout: 25_000 }, async context => {
      const effects = { preparations: 0, mediaIngests: 0, queueSaves: 0, messageWrites: 0 };
      const failedDispatch = Promise.withResolvers<void>();
      const fixture = await createFixture(context, {
        observeEvent(event) {
          if (event.type === 'input_projection' && event.projection?.recovery?.kind === 'queue-head') failedDispatch.resolve();
        },
        observeQueue(ports, profileDir) {
          return {
            ...ports,
            persistQueueSnapshot(...args) {
              effects.queueSaves++;
              return ports.persistQueueSnapshot(...args);
            },
            persistMessage(...args) {
              effects.messageWrites++;
              return ports.persistMessage(...args);
            },
            createAttachments({ assertCurrent }) {
              const service = createHostAttachments({ getOwner: getCurrentDbClientSnapshot, assertCurrent,
                getTempDir: () => profileDir, ingest: { ...hostMediaIngest, ingestMedia(...args) {
                  effects.mediaIngests++;
                  return hostMediaIngest.ingestMedia(...args);
                } } });
              return { ...service, materialize(...args) {
                effects.preparations++;
                return service.materialize(...args);
              } };
            },
          };
        },
      });
      await fixture.connectSaved();
      const { id: sessionId } = await fixture.create();
      const clientId = 'fixture-input';
      const coordinator = fixture.queue.orcaCoordinator();
      if (action !== 'first enqueue') {
        coordinator.setExecutionPaused(sessionId, true);
        await fixture.send(sessionId);
      }
      const image = path.join(fixture.profileDir, 'fixture.png');
      const file = path.join(fixture.profileDir, 'fixture.txt');
      await writeFile(image, Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/l8sAAAAASUVORK5CYII=', 'base64'));
      await writeFile(file, 'fixture attachment');
      const text = 'Read these attachments';
      const persistedContent = JSON.stringify({ text, images: [{ url: image }], files: [{ path: file, name: 'fixture.txt' }] });
      if (action === 'queue-head retry') {
        const [queued] = fixture.queue.projection(sessionId).pendingQueue;
        assert.ok(queued);
        assert.ok(coordinator.replaceQueuedMessage(sessionId, clientId, { ...queued, persistedContent }));
        await fixture.queue.resume(sessionId);
        await failedDispatch.promise;
      }
      await fixture.queue.flushQueueSnapshots(sessionId);
      const baseline = { ...effects };
      const snapshot = () => fixture.taskOptions.db.prepare('select * from agent_input_queue_snapshots where session_id = ?').all(sessionId);
      const saved = snapshot();
      const request = action === 'first enqueue' ? fixture.send(sessionId, { text: persistedContent })
        : action === 'text edit' ? fixture.legacyProxy.request('/api/input/update-text', { sessionId, clientId, newText: persistedContent })
          : action === 'full edit' ? fixture.legacyProxy.request('/api/input/update-content', { sessionId, clientId, item: { text, persistedContent } })
            : fixture.legacyProxy.request('/api/input/retry-last-error', { sessionId });
      const rejection = await request.then(() => undefined, (error: unknown) => error);
      await fixture.queue.flushQueueSnapshots(sessionId);
      const observed = {
        preparations: effects.preparations - baseline.preparations,
        mediaIngests: effects.mediaIngests - baseline.mediaIngests,
        queueSaves: effects.queueSaves - baseline.queueSaves,
        messageWrites: effects.messageWrites - baseline.messageWrites,
        remoteTurns: fixture.remote.calls.filter(call => call.method === 'turn/start').length,
      };
      context.diagnostic(JSON.stringify(observed));
      assert.deepEqual(observed, { preparations: 0, mediaIngests: 0, queueSaves: 0, messageWrites: 0, remoteTurns: 0 });
      assert.deepEqual(snapshot(), saved);
      assert.equal((rejection as { code?: unknown } | undefined)?.code, 'UNSUPPORTED_CAPABILITY');
    });
  }
}
