import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import Database from 'better-sqlite3';
import { expect, it, vi } from 'vitest';
import { AppServerHost } from '../../../../../packages/maker-core/src/agents/codex/app-server/host';
import { createStdioTransport } from '../../../../../packages/maker-core/src/agents/codex/app-server/stdioTransport';
import type { Logger } from '../../../../../packages/maker-core/src/interfaces/logger';
import { prepareExternalCodexSessionForResume, prepareCodexRolloutForResume } from '../maker-host/codex-local-sessions';
import { CodexThreadLocations } from '../maker-host/codex-thread-locations';

const fixture = vi.hoisted(() => ({ userData: '' }));
vi.mock('electron', () => ({ app: { getPath: () => fixture.userData } }));
vi.mock('../logger.js', () => ({ createLogger: () => ({ debug() {}, info() {}, warn() {} }) }));

const binary = process.env.CINDY_CODEX_TEST_BINARY;
const logger: Logger = { trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger };

it.skipIf(!binary).each(['import', 'indexed', 'indexed-reverted', 'lineage', 'indexed-lineage', 'custom-lineage', 'duplicate-lineage'] as const)(
  'resumes paginated history and completes the next native turn: %s', async mode => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-paginated-native-'));
    fixture.userData = path.join(root, 'cindy');
    const targetHome = path.join(fixture.userData, 'codex-home');
    const sourceHome = path.join(root, 'source');
    const hosts: AppServerHost[] = [];
    const oldHome = process.env.CODEX_HOME;
    const oldAppData = process.env.APPDATA;
    process.env.CODEX_HOME = sourceHome;
    process.env.APPDATA = path.join(root, 'appdata');
    const homedir = vi.spyOn(os, 'homedir').mockReturnValue(root);
    const requests: string[] = [];
    const server = createServer(async (req, res) => {
      if (req.method !== 'POST') { res.end('{"models":[]}'); return; }
      let body = ''; for await (const chunk of req) body += chunk;
      requests.push(body);
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.end(`data: ${JSON.stringify({ type: 'response.completed', response: {
        id: 'resp_fixture', object: 'response', status: 'completed', model: 'gpt-5.4', output: [],
        usage: { input_tokens: 10, output_tokens: 1, total_tokens: 11 },
      } })}\n\n`);
    });
    try {
      await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
      const baseUrl = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
      function host(home: string) {
        fs.mkdirSync(home, { recursive: true });
        const instance = new AppServerHost({ logger, clientInfo: { name: 'cindy-import-test', version: '1' },
          createTransport: () => createStdioTransport({ binaryPath: binary!, cwd: root,
            env: { PATH: process.env.PATH ?? '', HOME: root, USERPROFILE: root, CODEX_HOME: home,
              ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}) },
            extraArgs: ['--disable', 'plugins', '--disable', 'remote_plugin',
              '-c', 'cli_auth_credentials_store="ephemeral"', '-c', 'model_provider="probe"',
              '-c', 'model_providers.probe.name="Probe"', '-c', `model_providers.probe.base_url=${JSON.stringify(baseUrl)}`,
              '-c', 'model_providers.probe.wire_api="responses"', '-c', 'model_providers.probe.requires_openai_auth=false',
              '-c', 'model_providers.probe.supports_websockets=false',
              '-c', 'model_providers.probe.request_max_retries=0', '-c', 'model_providers.probe.stream_max_retries=0'],
          }),
        });
        hosts.push(instance);
        return instance;
      }
      const id = randomUUID();
      const hasLineage = mode.includes('lineage');
      const ancestors: Array<{ file: string; contents: string; marker: string }> = [];
      let base: { thread_id: string; end_ordinal_exclusive: number; end_byte_offset: number } | undefined;
      if (hasLineage) {
        for (const archived of [false, true]) {
          const parentThread = archived ? randomUUID() : id;
          const rolloutId = archived ? randomUUID() : parentThread;
          const parentName = `rollout-2026-10-13T10-13-41-${parentThread}${archived ? `_${rolloutId}` : ''}.jsonl`;
          const file = path.join(sourceHome, archived ? 'archived_sessions' : 'sessions', '2026', '10', '13', parentName);
          const parentMarker = `ancestor-history-${rolloutId}`;
          const ordinal = base?.end_ordinal_exclusive ?? 0;
          const contents = [
            { ordinal, type: 'session_meta', payload: { id: parentThread, timestamp: '2026-10-13T10:13:41Z', cwd: root,
              originator: 'cindy-import-test', cli_version: '0.159.2', source: 'cli', history_mode: 'paginated',
              model_provider: 'probe', ...(base ? { history_base: base } : {}) } },
            { ordinal: ordinal + 1, type: 'response_item', payload: { type: 'message', role: 'user',
              content: [{ type: 'input_text', text: parentMarker }] } },
          ].map(item => JSON.stringify({ timestamp: '2026-10-13T10:13:41Z', ...item })).join('\n') + '\n';
          fs.mkdirSync(path.dirname(file), { recursive: true });
          fs.writeFileSync(file, contents);
          ancestors.push({ file, contents, marker: parentMarker });
          base = { thread_id: rolloutId, end_ordinal_exclusive: ordinal + 2, end_byte_offset: Buffer.byteLength(contents) };
        }
      }
      const filename = `rollout-2026-10-14T10-13-41-${id}${mode === 'indexed-reverted' || hasLineage ? `_${randomUUID()}` : ''}.jsonl`;
      const sourcePath = path.join(sourceHome, 'sessions', '2026', '10', '14', filename);
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      const marker = `imported-history-${id}`;
      fs.writeFileSync(sourcePath, [
        { ordinal: base?.end_ordinal_exclusive ?? 0, type: 'session_meta', payload: { id, timestamp: '2026-10-14T10:13:41Z', cwd: root,
          originator: 'cindy-import-test', cli_version: '0.159.2', source: 'cli', history_mode: 'paginated', model_provider: 'probe',
          ...(base ? { history_base: base } : {}) } },
        { ordinal: (base?.end_ordinal_exclusive ?? 0) + 1, type: 'response_item', payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text: marker }] } },
      ].map(item => JSON.stringify({ timestamp: '2026-10-14T10:13:41Z', ...item })).join('\n') + '\n');
      const resume = { threadId: id, cwd: root, model: 'gpt-5.4', modelProvider: 'probe', approvalPolicy: 'never', sandbox: 'read-only' };
      const sourceHost = host(sourceHome);
      await sourceHost.request('thread/resume', { ...resume, path: sourcePath });
      await sourceHost.retire('source fixture complete');
      const original = fs.readFileSync(sourcePath, 'utf8');
      const target = host(targetHome);
      await target.ensureStarted();
      await target.request('thread/start', { cwd: root, model: 'gpt-5.4', modelProvider: 'probe', ephemeral: true });
      if (mode === 'custom-lineage') {
        process.env.CODEX_HOME = path.join(root, 'unrelated-home');
        const sourceDbName = fs.readdirSync(sourceHome).find(name => /^state_\d+\.sqlite$/.test(name))!;
        const targetDbName = fs.readdirSync(targetHome).find(name => /^state_\d+\.sqlite$/.test(name))!;
        const sourceDb = new Database(path.join(sourceHome, sourceDbName), { readonly: true });
        const targetDb = new Database(path.join(targetHome, targetDbName));
        try {
          const row = sourceDb.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Record<string, unknown>;
          const columns = Object.keys(row);
          targetDb.prepare(`INSERT INTO threads (${columns.map(column => `"${column}"`).join(',')}) VALUES (${columns.map(() => '?').join(',')})`).run(...columns.map(column => row[column]));
        } finally { sourceDb.close(); targetDb.close(); }
      }
      let prepared = await prepareExternalCodexSessionForResume(id);
      expect(path.basename(prepared!)).toBe(filename);
      const privateCopies: Array<{ file: string; contents: string }> = [];
      if (mode === 'duplicate-lineage') {
        for (const ancestor of ancestors) {
          const imported = path.join(targetHome, path.relative(sourceHome, ancestor.file));
          const copy = path.join(path.dirname(imported), path.basename(imported).replace('T10-13-41-', 'T10-13-42-'));
          fs.copyFileSync(imported, copy);
          expect(fs.statSync(copy, { bigint: true }).ino).not.toBe(fs.statSync(imported, { bigint: true }).ino);
          privateCopies.push({ file: copy, contents: ancestor.contents });
        }
        const oldest = privateCopies[0]!;
        fs.writeFileSync(oldest.file, oldest.contents.replace('ancestor-history-', 'conflict-history-'));
        await expect(prepareCodexRolloutForResume(id, prepared!, targetHome, true)).rejects.toThrow('ambiguous paginated history ancestor');
        fs.writeFileSync(oldest.file, oldest.contents);
        expect(await prepareCodexRolloutForResume(id, prepared!, targetHome, true)).toBe(prepared);
      }
      if (mode.startsWith('indexed')) {
        for (const ancestor of ancestors) fs.rmSync(path.join(targetHome, path.relative(sourceHome, ancestor.file)), { force: true });
        const broken = path.join(targetHome, 'sessions', `rollout-cindy-adopted-3-${filename}`);
        fs.renameSync(prepared!, broken);
        expect(fs.existsSync(prepared!)).toBe(false);
        const dbName = fs.readdirSync(targetHome).filter(name => /^state_\d+\.sqlite$/.test(name)).sort().at(-1)!;
        const db = new Database(path.join(targetHome, dbName));
        try { db.prepare('UPDATE threads SET rollout_path = ? WHERE id = ?').run(broken, id); }
        finally { db.close(); }
        const locations = new CodexThreadLocations(path.join(root, 'locations'), prepareCodexRolloutForResume);
        await locations.record(id, broken, targetHome);
        await expect(target.request('thread/resume', { ...resume, path: broken })).rejects.toThrow('canonical rollout filename');
        const storage = await locations.readStorage(id, { home: targetHome, prepare: prepareExternalCodexSessionForResume });
        prepared = storage!.rolloutPath;
        expect(await locations.prepareResume(id, prepareExternalCodexSessionForResume)).toBe(prepared);
      }
      const result = await target.request<{ thread: { id: string } }>('thread/resume', { ...resume, path: prepared });
      expect(result.thread.id).toBe(id);
      const completed = new Promise<string>(resolve => {
        target.subscribeThread(id, { turnCompleted: event => resolve(event.turn.status) });
      });
      await target.request('turn/start', { threadId: id, input: [{ type: 'text', text: 'Continue the imported task.' }] });
      expect(await completed).toBe('completed');
      expect(requests.some(body => body.includes(marker))).toBe(true);
      for (const ancestor of ancestors) {
        expect(requests.some(body => body.includes(ancestor.marker))).toBe(true);
        expect(fs.readFileSync(ancestor.file, 'utf8')).toBe(ancestor.contents);
        expect(fs.readFileSync(path.join(targetHome, path.relative(sourceHome, ancestor.file)), 'utf8')).toBe(ancestor.contents);
      }
      for (const copy of privateCopies) {
        expect(fs.readFileSync(copy.file, 'utf8')).toBe(copy.contents);
      }
      expect(fs.readFileSync(sourcePath, 'utf8')).toBe(original);
      expect(fs.readFileSync(prepared!, 'utf8')).toContain('Continue the imported task.');
    } finally {
      await Promise.all(hosts.map(instance => instance.retire('native import test finished')));
      await new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); });
      homedir.mockRestore();
      if (oldHome === undefined) delete process.env.CODEX_HOME; else process.env.CODEX_HOME = oldHome;
      if (oldAppData === undefined) delete process.env.APPDATA; else process.env.APPDATA = oldAppData;
      fs.rmSync(root, { recursive: true, force: true });
    }
  }, 45_000,
);
