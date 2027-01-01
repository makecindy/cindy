import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';
import type { BaseAgent, SessionStorage } from '@cindy/maker-core';
import { Maker } from '../../../../packages/maker-core/src/maker.js';
import { openAcpSession } from '../../../../packages/maker-core/src/agents/acp/session.js';
import type { AcpLineTransport } from '../../../../packages/maker-core/src/agents/acp/line-transport.js';
import { createConsoleLogger } from '../../../../packages/maker-core/src/interfaces/logger.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { openForkDatabase } from '../test-support/fork-receipt-fixture.js';

const testDirectories: string[] = [];

function directory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-acp-compact-retry-'));
  testDirectories.push(dir);
  return dir;
}

async function acpMaker(root: string) {
  let receive: (line: string) => void = () => {};
  let closeFailures = 1;
  const transport: AcpLineTransport = {
    onLine(listener: (line: string) => void) { receive = listener; return () => {}; },
    onClose() { return () => {}; },
    async close() {
      if (closeFailures > 0) {
        closeFailures -= 1;
        throw new Error('endpoint did not exit');
      }
    },
    write(line: string) {
      const { id, method } = JSON.parse(line) as { id?: number; method: string };
      if (id === undefined) return;
      const result = method === 'initialize'
        ? { protocolVersion: 1, agentCapabilities: { loadSession: true } }
        : { sessionId: 'existing' };
      queueMicrotask(() => receive(JSON.stringify({ jsonrpc: '2.0', id, result })));
    },
  };
  const rows = new Map<string, { id: string; [key: string]: unknown }>();
  const storage = {
    create: async (meta: { id: string; [key: string]: unknown }) => {
      const row = { ...meta, createdAt: 1, updatedAt: 1 };
      rows.set(meta.id, row);
      return row;
    },
    get: async (id: string) => rows.get(id) ?? null,
    list: async () => [...rows.values()],
    update: async (id: string, patch: Record<string, unknown>) => {
      const row = { ...rows.get(id)!, ...patch };
      rows.set(id, row);
      return row;
    },
    delete: async (id: string) => { rows.delete(id); },
    compareAndClearSdkSessionId: async () => false,
  } as unknown as SessionStorage;
  const agent = {
    kind: 'acp', capabilities: {}, dispose: async () => {},
    startSession: () => openAcpSession({
      transport, cwd: root, resumeSessionId: 'existing', clientInfo: { name: 'fixture', version: '1' },
    }),
  } as unknown as BaseAgent;
  return new Maker({ agents: { acp: agent }, storage, logger: createConsoleLogger('test') });
}

test('Host manual compaction retries a failed plugin runtime-refresh close', async (t) => {
  const root = directory();
  const fixture = openForkDatabase(root);
  fixture.raw.prepare("UPDATE sessions SET agent_kind='acp', status='active', sdk_session_id='existing'").run();
  const maker = await acpMaker(root);
  const live = await maker.createSession({ id: 'source', agentKind: 'acp', workingDir: root, model: 'm' });
  const queue = createInputQueue({
    getOwner: getCurrentDbClientSnapshot,
    getMaker: () => maker,
    readSession: async () => ({ id: 'source', agentKind: 'acp' }),
    hub: { publish() {} },
    pendingHandoff: { readGeneration: () => 0, set: () => true },
  });
  t.after(async () => {
    try { await queue.dispose(); } finally {
      try { await maker.shutdown(); } finally { await fixture.close(); }
    }
  });
  await assert.rejects(
    maker.closeSessionIfCurrent(live, 'runtime-refresh', { onlyIfIdle: true }),
    /endpoint did not exit/,
  );
  assert.equal(live.getStatus(), 'error');
  assert.equal(maker.getSessionCloseReason(live), 'runtime-refresh');
  const result = await queue.compactControl('source', undefined, async () => {}, async () => {}, () => {});
  assert.equal(maker.getSession('source'), undefined);
  assert.ok(result && typeof result === 'object' && 'estimatedTokensAfter' in result);
  assert.equal(
    fixture.raw.prepare("SELECT COUNT(*) FROM messages WHERE session_id='source' AND role='context_rebuild'").pluck().get(),
    1,
  );
});

after(() => {
  for (const root of testDirectories) fs.rmSync(root, { recursive: true, force: true });
});
