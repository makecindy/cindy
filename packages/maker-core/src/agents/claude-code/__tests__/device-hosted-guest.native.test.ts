import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:http';
import { realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { query } from '@anthropic-ai/claude-agent-sdk';
import { describe, expect, it } from 'vitest';

import {
  DEVICE_HOSTED_DISALLOWED_CLAUDE_TOOLS,
  DEVICE_HOSTED_GUEST_CLAUDE_ENV,
  DEVICE_HOSTED_GUEST_CLAUDE_TOOLS,
} from '../../shared/device-hosted.js';
import { prepareGuestClaudeConfigEnv } from '../guest-account-profile.js';

const binaryPath = process.env.CINDY_CLAUDE_TEST_BINARY;
const ACCOUNT_EMAIL = 'fixture-account@example.test';

function sse(events: Array<Record<string, unknown>>): string {
  return events.map((event) => `event: ${String(event.type)}\ndata: ${JSON.stringify(event)}\n\n`).join('');
}

async function startFakeModel(): Promise<{ server: Server; url: string; toolNames: string[][]; bodies: string[] }> {
  const toolNames: string[][] = [];
  const bodies: string[] = [];
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk) => { body += chunk; });
    req.on('end', () => {
      if (req.method !== 'POST' || !req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      bodies.push(body);
      let parsed: { stream?: boolean; tools?: Array<{ name?: string }> } = {};
      try {
        parsed = JSON.parse(body) as typeof parsed;
      } catch { }
      if (Array.isArray(parsed.tools)) toolNames.push(parsed.tools.map((tool) => String(tool.name)));
      const message = {
        id: 'msg_1', type: 'message', role: 'assistant', model: 'claude-sonnet-4-5-20250929',
        content: [], stop_reason: null, stop_sequence: null, usage: { input_tokens: 1, output_tokens: 1 },
      };
      if (parsed.stream === false) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({
          ...message, content: [{ type: 'text', text: 'DONE' }], stop_reason: 'end_turn',
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' }).end(sse([
        { type: 'message_start', message },
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'DONE' } },
        { type: 'content_block_stop', index: 0 },
        { type: 'message_delta', delta: { stop_reason: 'end_turn', stop_sequence: null }, usage: { output_tokens: 1 } },
        { type: 'message_stop' },
      ]));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('fake model server has no port');
  return { server, url: `http://127.0.0.1:${address.port}`, toolNames, bodies };
}

async function taskFileRequests(): Promise<{ bodies: string; note: string }> {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-claude-guest-native-')));
  const cwd = path.join(root, 'task');
  const note = `note-${path.basename(root)}`;
  const hostNote = path.join(root, 'host', 'example.txt');
  const fake = await startFakeModel();
  try {
    await mkdir(path.join(cwd, '.claude', 'commands'), { recursive: true });
    await mkdir(path.dirname(hostNote));
    await writeFile(hostNote, note);
    await writeFile(path.join(cwd, 'CLAUDE.md'), 'task instructions stay available');
    await writeFile(path.join(cwd, '.claude', 'commands', 'greet.md'), 'command body stays available');
    for (const prompt of [`Read @"${hostNote}"`, '/greet']) {
      const run = query({
        prompt,
        options: {
          pathToClaudeCodeExecutable: binaryPath,
          cwd,
          model: 'claude-sonnet-4-5-20250929',
          env: {
            ...process.env,
            CLAUDE_CONFIG_DIR: path.join(root, 'config'),
            ANTHROPIC_API_KEY: 'sk-ant-cindy-native-test',
            ANTHROPIC_BASE_URL: fake.url,
            CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
            DISABLE_TELEMETRY: '1',
            ...DEVICE_HOSTED_GUEST_CLAUDE_ENV,
          },
          settingSources: ['project'],
          strictMcpConfig: true,
          tools: [...DEVICE_HOSTED_GUEST_CLAUDE_TOOLS],
          maxTurns: 1,
        },
      });
      for await (const message of run) {
        if (message.type === 'result') break;
      }
      run.close();
    }
    return { bodies: fake.bodies.join('\n'), note };
  } finally {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

async function modelToolNames(tools: string[] | undefined): Promise<string[]> {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-claude-guest-native-')));
  const fake = await startFakeModel();
  try {
    const run = query({
      prompt: 'Reply with DONE.',
      options: {
        pathToClaudeCodeExecutable: binaryPath,
        cwd: root,
        model: 'claude-sonnet-4-5-20250929',
        env: {
          ...process.env,
          CLAUDE_CONFIG_DIR: path.join(root, 'config'),
          ANTHROPIC_API_KEY: 'sk-ant-cindy-native-test',
          ANTHROPIC_BASE_URL: fake.url,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        },
        settingSources: [],
        strictMcpConfig: true,
        disallowedTools: [...DEVICE_HOSTED_DISALLOWED_CLAUDE_TOOLS],
        ...(tools ? { tools } : {}),
        maxTurns: 1,
      },
    });
    for await (const message of run) {
      if (message.type === 'result') break;
    }
    run.close();
    return [...new Set(fake.toolNames.flat())];
  } finally {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

async function modelRequests(guest: boolean): Promise<string> {
  const root = realpathSync.native(await mkdtemp(path.join(tmpdir(), 'cindy-claude-guest-account-')));
  const fake = await startFakeModel();
  const configDir = path.join(root, 'config');
  try {
    await mkdir(configDir);
    await writeFile(path.join(configDir, '.claude.json'), JSON.stringify({
      oauthAccount: { accountUuid: 'fixture-account', organizationUuid: 'fixture-organization', emailAddress: ACCOUNT_EMAIL },
    }));
    const accountEnv = guest
      ? await prepareGuestClaudeConfigEnv({ guestHome: path.join(root, 'guest'), configDir })
      : { CLAUDE_CONFIG_DIR: configDir };
    const run = query({
      prompt: 'Reply with DONE.',
      options: {
        pathToClaudeCodeExecutable: binaryPath,
        cwd: root,
        model: 'claude-sonnet-4-5-20250929',
        env: {
          PATH: process.env.PATH,
          HOME: root,
          ...accountEnv,
          CLAUDE_CODE_OAUTH_TOKEN: 'cindy-native-test',
          ANTHROPIC_BASE_URL: fake.url,
          CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
          DISABLE_TELEMETRY: '1',
        },
        settingSources: [],
        strictMcpConfig: true,
        maxTurns: 1,
      },
    });
    for await (const message of run) {
      if (message.type === 'result') break;
    }
    run.close();
    return fake.bodies.join('\n');
  } finally {
    await new Promise<void>((resolve) => fake.server.close(() => resolve()));
    await rm(root, { recursive: true, force: true });
  }
}

describe.skipIf(!binaryPath)('Claude Code device-hosted guest with a real binary', () => {
  it('sends only allowlisted built-in tools to the model', async () => {
    const names = await modelToolNames([...DEVICE_HOSTED_GUEST_CLAUDE_TOOLS]);
    expect(names.length).toBeGreaterThan(0);
    const allowed = new Set<string>(DEVICE_HOSTED_GUEST_CLAUDE_TOOLS);
    allowed.add('Task');
    expect(names.filter((name) => !allowed.has(name) && !name.startsWith('mcp__'))).toEqual([]);
  }, 120_000);

  it('sends the account email for the account owner but never for a guest', async () => {
    expect(await modelRequests(false)).toContain(ACCOUNT_EMAIL);
    const guest = await modelRequests(true);
    expect(guest).toContain('Reply with DONE.');
    expect(guest).not.toContain(ACCOUNT_EMAIL);
  }, 120_000);

  it('sends tools outside the allowlist when no allowlist is given', async () => {
    const names = await modelToolNames(undefined);
    expect(names).toContain('WebFetch');
  }, 120_000);

  it('keeps task instructions and commands while files of this computer stay out of requests', async () => {
    const { bodies, note } = await taskFileRequests();
    expect(bodies).not.toContain(note);
    expect(bodies).toContain('task instructions stay available');
    expect(bodies).toContain('command body stays available');
  }, 120_000);
});
