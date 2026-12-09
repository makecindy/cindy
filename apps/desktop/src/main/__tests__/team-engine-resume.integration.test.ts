import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { expect, it } from 'vitest';
import {
  codexForkPrefix,
  materializeCodexForkHistory,
  piForkPrefix,
} from '../maker-orchestration/fork-native-prefix';

const exec = promisify(execFile);
const engines = ['codex', 'pi'] as const;

it.each(engines)(
  'resumes a bounded %s native history without touching the original',
  async (kind) => {
    const root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-native-team-')));
    const old = randomUUID(),
      future = randomUUID(),
      question = randomUUID();
    let requestWithContext = false;
    const server = http.createServer(async (req, res) => {
      const parts: Buffer[] = [];
      for await (const part of req) parts.push(part);
      const body = Buffer.concat(parts).toString();
      if (body.includes(question) && body.includes(old) && !body.includes(future)) requestWithContext = true;
      res.setHeader('Content-Type', 'text/event-stream');
      if (kind === 'codex')
        res.end(
          'event: response.completed\ndata: ' +
            JSON.stringify({
              type: 'response.completed',
              response: {
                id: 'resp_mock',
                object: 'response',
                status: 'completed',
                created_at: 1,
                model: 'gpt-6-astra',
                output: [],
                usage: { input_tokens: 3, output_tokens: 0, total_tokens: 3 },
              },
            }) +
            '\n\n',
        );
      else
        res.end(
          'data: ' +
            JSON.stringify({
              id: 'local',
              object: 'chat.completion.chunk',
              created: 1,
              model: 'demo',
              choices: [{ index: 0, delta: { role: 'assistant', content: 'ok' }, finish_reason: null }],
            }) +
            '\n\ndata: ' +
            JSON.stringify({
              id: 'local',
              object: 'chat.completion.chunk',
              choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
            }) +
            '\n\ndata: [DONE]\n\n',
        );
    });
    try {
      await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
      const base = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
      const env = {
        PATH: process.env.PATH,
        HOME: root,
        CODEX_HOME: root,
        PI_CODING_AGENT_DIR: root,
        TMPDIR: root,
        NO_PROXY: '127.0.0.1',
        PI_OFFLINE: '1',
      };
      const id = randomUUID();
      const dir = path.join(root, 'sessions', '2026', '12', '09');
      await fs.mkdir(dir, { recursive: true });
      const timestamp = '2026-12-09T00:00:00.000Z';
      let rows: string[], file: string, child: string, args: string[], binary: string;
      if (kind === 'codex') {
        await fs.writeFile(
          path.join(root, 'config.toml'),
          'model="gpt-6-astra"\nmodel_provider="probe"\n[model_providers.probe]\nname="Test"\nbase_url="' +
            base +
            '"\nwire_api="responses"\nrequires_openai_auth=false\nstream_max_retries=0\nrequest_max_retries=0\n',
        );
        binary = process.env.CINDY_CODEX_TEST_BINARY ?? path.resolve(
          '../codex-package-bin', process.platform + '-' + process.arch, 'bin',
          process.platform === 'win32' ? 'codex.exe' : 'codex',
        );
        const run = async (args: string[]) => {
          const result = exec(binary, args, { cwd: root, env, timeout: 15000 });
          result.child.stdin?.end();
          await result;
        };
        await run(['exec', '--skip-git-repo-check', old]);
        const files = await fs.readdir(path.join(root, 'sessions'), { recursive: true });
        const name = files.find((f) => f.endsWith('.jsonl'));
        if (!name) throw new Error('Codex source rollout missing');
        file = path.join(root, 'sessions', name);
        const originalLines = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
        const meta = JSON.parse(originalLines[0]!).payload;
        const completed = originalLines
          .map((line) => JSON.parse(line))
          .find((row) => ['task_complete', 'turn_complete'].includes(row.payload?.type));
        if (!completed) throw new Error('missing completed turn');
        await run(['exec', 'resume', '--skip-git-repo-check', meta.id, future]);
        rows = (await fs.readFile(file, 'utf8')).trimEnd().split('\n');
        expect(rows.join('')).toContain(future);
        const sourcePrefix = codexForkPrefix(rows, meta.id, completed.payload.turn_id, root);
        expect(sourcePrefix.bytes).not.toContain(future);
        const parentLines = rows.map((line, ordinal) => JSON.stringify({ ...JSON.parse(line), ordinal }));
        const parentPrefix = parentLines.slice(0, originalLines.length);
        const end = Buffer.byteLength(parentPrefix.join('\n') + '\n');
        const linkedId = randomUUID();
        const linked = (offset: number) => [
          JSON.stringify({
            type: 'session_meta',
            timestamp,
            ordinal: parentPrefix.length,
            payload: {
              ...meta,
              id: linkedId,
              session_id: linkedId,
              forked_from_id: meta.id,
              history_base: {
                thread_id: meta.id,
                end_ordinal_exclusive: parentPrefix.length,
                end_byte_offset: offset,
              },
            },
          }),
        ];
        await expect(
          materializeCodexForkHistory(linked(end - 1), linkedId, root, async () => parentLines),
        ).rejects.toThrow();
        const merged = await materializeCodexForkHistory(
          linked(end),
          linkedId,
          root,
          async () => parentLines,
        );
        const prefix = codexForkPrefix(merged, linkedId, completed.payload.turn_id, root);
        child = file.replace(meta.id, prefix.nativeId);
        await fs.writeFile(child, prefix.bytes);
        args = ['exec', 'resume', '--skip-git-repo-check', prefix.nativeId, question];
      } else {
        const msg = (entry: string, parent: string | null, message: object) => ({
          type: 'message',
          id: entry,
          parentId: parent,
          timestamp,
          message,
        });
        rows = [
          { type: 'session', version: 3, id, cwd: root, timestamp },
          msg('00000001', null, { role: 'user', content: old, timestamp: 1 }),
          msg('00000002', '00000001', {
            role: 'assistant',
            content: [{ type: 'text', text: 'ack' }],
            api: 'openai-completions',
            provider: 'probe',
            model: 'demo',
            usage: { input: 1, output: 1, totalTokens: 2, cost: { total: 0 } },
            stopReason: 'stop',
            timestamp: 2,
          }),
          msg('00000003', '00000002', { role: 'user', content: future, timestamp: 3 }),
        ].map((r) => JSON.stringify(r));
        file = path.join(dir, id + '.jsonl');
        const prefix = piForkPrefix(rows, { piTimestamp: 2 }, root, dir);
        child = prefix.nativeId;
        await fs.writeFile(child, prefix.bytes);
        await fs.writeFile(
          path.join(root, 'models.json'),
          JSON.stringify({
            providers: {
              probe: {
                baseUrl: base,
                api: 'openai-completions',
                apiKey: 'fixture',
                models: [{ id: 'demo', name: 'Demo' }],
              },
            },
          }),
        );
        binary = process.env.CINDY_PI_TEST_BINARY ?? path.resolve(
          '../pi-bin', process.platform + '-' + process.arch,
          process.platform === 'win32' ? 'pi.exe' : 'pi',
        );
        args = [
          '--session',
          child,
          '--provider',
          'probe',
          '--model',
          'demo',
          '--no-extensions',
          '--no-skills',
          '--no-context-files',
          '-p',
          question,
        ];
      }
      const original = rows.join('\n') + '\n';
      if (kind === 'pi') await fs.writeFile(file, original);
      const processResult = exec(binary, args, {
        cwd: root,
        env,
        timeout: 20000,
        maxBuffer: 2 * 1024 * 1024,
      });
      processResult.child.stdin?.end();
      await processResult;
      expect(requestWithContext).toBe(true);
      expect(await fs.readFile(file, 'utf8')).toEqual(original);
      expect(await fs.readFile(child, 'utf8')).toContain(question);
    } finally {
      server.closeAllConnections();
      await new Promise((r) => server.close(r));
      await fs.rm(root, { recursive: true, force: true });
    }
  },
  30000,
);
