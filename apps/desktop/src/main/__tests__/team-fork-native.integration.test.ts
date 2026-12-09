import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { query } from '@anthropic-ai/claude-agent-sdk';
import { expect, it } from 'vitest';
import { forkClaudeHistoryPrefix } from '../maker-orchestration/fork-native-checkpoint';

it('resumes the forked Worker in Claude Code and sends only its recorded history to the provider', async () => {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'team-native-')));
  const dir = path.join(root, 'work');
  const config = path.join(root, 'config');
  fs.mkdirSync(dir);
  const project = path.join(config, 'projects', dir.replace(/[^a-zA-Z0-9]/g, '-'));
  fs.mkdirSync(project, { recursive: true });
  const marker = randomUUID(),
    future = randomUUID();
  let received = false;
  const server = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const part of req) chunks.push(part);
    const data = JSON.parse(Buffer.concat(chunks).toString() || '{}');
    const body = JSON.stringify(data.messages);
    const resumed = body?.includes(marker) && body.includes('recall the key');
    if (resumed && !body.includes(future)) received = true;
    const text = resumed ? marker : 'ok';
    const message = {
      id: 'msg_local',
      type: 'message',
      role: 'assistant',
      model: 'claude-sonnet-4-6',
      content: [{ type: 'text', text }],
      stop_reason: 'end_turn',
      stop_sequence: null,
      usage: { input_tokens: 10, output_tokens: 10 },
    };
    if (!data.stream) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(message));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    for (const event of [
      { type: 'message_start', message: { ...message, content: [], stop_reason: null } },
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
      { type: 'content_block_stop', index: 0 },
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 10 },
      },
      { type: 'message_stop' },
    ])
      res.write('event: ' + event.type + '\ndata: ' + JSON.stringify(event) + '\n\n');
    res.end();
  });
  try {
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = (server.address() as { port: number }).port;
    const sourceId = randomUUID(),
      anchor = randomUUID(),
      first = randomUUID();
    const sourceFile = path.join(project, sourceId + '.jsonl');
    const rows = [
      {
        uuid: first,
        parentUuid: null,
        type: 'user',
        message: { role: 'user', content: 'remember this key' },
      },
      {
        uuid: anchor,
        parentUuid: first,
        type: 'assistant',
        message: {
          id: 'msg_saved',
          type: 'message',
          role: 'assistant',
          model: 'claude-sonnet-4-6',
          content: [{ type: 'text', text: marker }],
          stop_reason: 'end_turn',
          usage: { input_tokens: 10, output_tokens: 10 },
        },
      },
      { uuid: randomUUID(), parentUuid: anchor, type: 'user', message: { role: 'user', content: future } },
    ].map((row) => ({
      ...row,
      sessionId: sourceId,
      cwd: dir,
      timestamp: new Date().toISOString(),
      isSidechain: false,
      userType: 'external',
      version: '2.1.0',
    }));
    const original = rows.map((row) => JSON.stringify(row)).join('\n') + '\n';
    fs.writeFileSync(sourceFile, original);
    const child = await forkClaudeHistoryPrefix(sourceFile, sourceId, dir, anchor);
    const file = path.join(project, child.nativeId + '.jsonl');
    fs.writeFileSync(file, child.bytes, { flag: 'wx' });
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 45000);
    try {
      const run = query({
        prompt: 'recall the key',
        options: {
          cwd: dir,
          resume: child.nativeId,
          model: 'claude-sonnet-4-6',
          tools: [],
          settingSources: [],
          maxTurns: 1,
          abortController: controller,
          env: {
            PATH: process.env.PATH,
            HOME: root,
            TMPDIR: os.tmpdir(),
            CLAUDE_CONFIG_DIR: config,
            ANTHROPIC_API_KEY: 'test-only',
            ANTHROPIC_BASE_URL: 'http://127.0.0.1:' + port,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_AUTOUPDATER: '1',
            NO_PROXY: '127.0.0.1,localhost',
          },
        },
      });
      let answer = '';
      for await (const event of run)
        if (event.type === 'result' && event.subtype === 'success') answer = event.result;
      expect(received).toBe(true);
      expect(answer).toContain(marker);
      expect(fs.readFileSync(sourceFile, 'utf8')).toEqual(original);
    } finally {
      clearTimeout(timeout);
    }
  } finally {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
    fs.rmSync(root, { recursive: true, force: true });
  }
}, 60000);
