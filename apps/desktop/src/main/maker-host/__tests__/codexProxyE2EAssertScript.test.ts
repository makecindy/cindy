import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

let tempDir = '';

const scriptPath = path.resolve(process.cwd(), 'scripts/assert-codex-proxy-e2e.mjs');

function injectionMsg(fields: Record<string, string | number | boolean>): string {
  return [
    'codex proxy instructions injection',
    ...Object.entries(fields).map(([key, value]) => `  ${key.padEnd(24)} : ${String(value)}`),
    '────────────────────────────────────────────────────────────────────────',
  ].join('\n');
}

function writeAgentLog(records: Array<Record<string, unknown>>): void {
  const file = path.join(tempDir, 'agent-2026-06-06.ndjson');
  fs.mkdirSync(tempDir, { recursive: true });
  fs.writeFileSync(file, records.map((record) => JSON.stringify(record)).join('\n') + '\n', 'utf8');
}

function runScript(args: string[]): string {
  return execFileSync(process.execPath, [scriptPath, '--log-dir', tempDir, ...args], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

describe('assert-codex-proxy-e2e script', () => {
  beforeEach(() => {
    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-proxy-e2e-'));
  });

  afterEach(() => {
    if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
  });

  it('passes for registry-hit thread-id events even when codex adds its own developer input', () => {
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);

    expect(runScript(['--thread', 'thread-1'])).toContain('events=1, threads=1');
  });

  it('fails when a selected event is a registry miss', () => {
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: false,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 0,
          appended: false,
          alreadyPresent: false,
        }),
      },
    ]);

    expect(() => runScript(['--thread', 'thread-1'])).toThrow(/did not hit registry|Registry miss/);
  });

  it('checks sentinel uniqueness from transformed body dumps while allowing unrelated developer inputs', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      JSON.stringify({
        threadId: 'thread-1',
        body: {
          instructions: 'BASE\n\nSENTINEL',
          input: [
            { role: 'developer', content: 'codex permissions scaffolding' },
            { role: 'user', content: 'hi' },
          ],
        },
      }) + '\n',
      'utf8',
    );

    expect(runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toContain('bodies=1');
  });

  it('passes when the session sentinel is injected in a leading developer input message', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 2,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      JSON.stringify({
        threadId: 'thread-1',
        body: {
          instructions: 'BASE',
          input: [
            { type: 'message', role: 'developer', content: [{ type: 'input_text', text: 'SENTINEL' }] },
            { role: 'developer', content: 'codex permissions scaffolding' },
            { role: 'user', content: 'hi' },
          ],
        },
      }) + '\n',
      'utf8',
    );

    expect(runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toContain('bodies=1');
  });

  it('counts system-normalized injected prompts in the instruction surface', () => {
    const bodyDump = path.join(tempDir, 'bodies-system.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 2,
          appended: true,
          alreadyPresent: false,
        }),
      },
      {
        ts: 2,
        seq: 2,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-2',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 2,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      [
        JSON.stringify({
          threadId: 'thread-1',
          body: {
            instructions: 'BASE',
            input: [
              { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'SENTINEL' }] },
              { role: 'user', content: 'hi' },
            ],
          },
        }),
        JSON.stringify({
          threadId: 'thread-2',
          body: {
            instructions: 'BASE',
            input: [
              { type: 'message', role: 'system', content: [{ type: 'input_text', text: 'send_to_lead now' }] },
              { role: 'user', content: 'hi' },
            ],
          },
        }),
      ].join('\n') + '\n',
      'utf8',
    );

    expect(runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toContain('bodies=1');
    expect(() => runScript(['--plain-thread', 'thread-2', '--body-dump', bodyDump]))
      .toThrow(/send_to_lead/);
  });

  it('rejects linked response continuations without a local sentinel copy', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
      {
        ts: 2,
        seq: 2,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 0,
          appended: false,
          alreadyPresent: true,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      [
        {
          threadId: 'thread-1',
          body: {
            instructions: 'BASE',
            input: [
              {
                role: 'developer',
                content: [{ type: 'input_text', text: 'SENTINEL' }],
              },
              { type: 'function_call_output', call_id: 'call_0', output: 'start' },
            ],
          },
        },
        {
          threadId: 'thread-1',
          body: {
            instructions: 'BASE',
            previous_response_id: 'resp_previous',
            input: [{ type: 'function_call_output', call_id: 'call_1', output: 'done' }],
          },
        },
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
      'utf8',
    );

    expect(() => runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toThrow(/Sentinel occurrence count for .*thread=thread-1.*: 0, expected exactly 1/);
  });

  it('rejects sentinel matches that only live in message metadata', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    const bodyDumpContent = [
      {
        threadId: 'thread-1',
        body: {
          input: [
            {
              type: 'message',
              id: 'msg_SENTINEL',
              role: 'developer',
              content: [{ type: 'input_text', text: 'WRONG_PROMPT' }],
            },
          ],
        },
      },
    ].map((record) => JSON.stringify(record)).join('\n') + '\n';
    fs.writeFileSync(bodyDump, bodyDumpContent, 'utf8');

    expect(() => runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toThrow(/Sentinel occurrence count for .*thread=thread-1.*: 0, expected exactly 1/);
  });

  it('rejects zero-copy linked bodies when the expected sentinel is absent', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      JSON.stringify({
        threadId: 'thread-1',
        body: {
          instructions: 'WRONG_PROMPT',
          conversation: 'conv_new',
          input: [{ type: 'function_call_output', call_id: 'call_1', output: 'done' }],
        },
      }) + '\n',
      'utf8',
    );

    expect(() => runScript([
      '--thread', 'thread-1',
      '--expect', 'thread-1:EXPECTED_PROMPT',
      '--body-dump', bodyDump,
    ])).toThrow(/Sentinel occurrence count for .*: 0, expected exactly 1/);
    expect(() => runScript([
      '--thread', 'thread-1',
      '--sentinel', 'EXPECTED_PROMPT',
      '--body-dump', bodyDump,
    ])).toThrow(/Sentinel occurrence count for .*: 0, expected exactly 1/);
  });

  it('requires an appended injection event for every expected thread', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'worker-thread',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
      {
        ts: 2,
        seq: 2,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'other-thread',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 0,
          appended: false,
          alreadyPresent: true,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      [
        {
          threadId: 'worker-thread',
          body: {
            instructions: 'BASE',
            input: [
              {
                role: 'developer',
                content: [{ type: 'input_text', text: 'WORKER_SENTINEL' }],
              },
            ],
          },
        },
        {
          threadId: 'other-thread',
          body: {
            instructions: 'BASE',
            previous_response_id: 'resp_previous',
            input: [{ type: 'function_call_output', call_id: 'call_1', output: 'done' }],
          },
        },
      ].map((record) => JSON.stringify(record)).join('\n') + '\n',
      'utf8',
    );

    expect(() => runScript([
      '--expect', 'worker-thread:WORKER_SENTINEL',
      '--expect', 'other-thread:OTHER_SENTINEL',
      '--body-dump', bodyDump,
    ])).toThrow(/Thread other-thread has no appended injection event/);
  });

  it('fails when the session sentinel appears in both instructions and a developer input', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      JSON.stringify({
        threadId: 'thread-1',
        body: {
          instructions: 'BASE\n\nSENTINEL',
          input: [{ role: 'developer', content: 'leaked SENTINEL' }],
        },
      }) + '\n',
      'utf8',
    );

    expect(() => runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toThrow(/Sentinel occurrence count for .*: 2, expected exactly 1/);
  });

  it('checks per-thread sentinels from a transformed body dump directory', () => {
    const dumpDir = path.join(tempDir, 'codex-proxy-dumps');
    fs.mkdirSync(dumpDir, { recursive: true });
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'worker-thread',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
      {
        ts: 2,
        seq: 2,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'plain-thread',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      path.join(dumpDir, 'worker-thread-000001.json'),
      JSON.stringify({
        threadId: 'worker-thread',
        body: {
          instructions: 'BASE',
          input: [
            {
              role: 'developer',
              content: [{ type: 'input_text', text: 'WORKER_SENTINEL\nsend_to_lead worker_id' }],
            },
            { role: 'developer', content: 'codex scaffolding' },
          ],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dumpDir, 'plain-thread-000002.json'),
      JSON.stringify({
        threadId: 'plain-thread',
        body: {
          instructions: 'BASE',
          input: [
            { role: 'developer', content: [{ type: 'input_text', text: 'PLAIN_SENTINEL' }] },
            { role: 'developer', content: 'codex scaffolding' },
          ],
        },
      }),
      'utf8',
    );

    expect(runScript([
      '--expect', 'worker-thread:WORKER_SENTINEL',
      '--expect', 'plain-thread:PLAIN_SENTINEL',
      '--plain-thread', 'plain-thread',
      '--body-dump', dumpDir,
    ])).toContain('events=2, threads=2, bodies=2');
  });

  it('fails when a developer input message contains another thread sentinel', () => {
    const dumpDir = path.join(tempDir, 'codex-proxy-dumps');
    fs.mkdirSync(dumpDir, { recursive: true });
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'worker-thread',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 2,
          appended: true,
          alreadyPresent: false,
        }),
      },
      {
        ts: 2,
        seq: 2,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'other-thread',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 100,
          inputDeveloperCount: 2,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      path.join(dumpDir, 'worker-thread-000001.json'),
      JSON.stringify({
        threadId: 'worker-thread',
        body: {
          instructions: 'BASE',
          input: [
            {
              role: 'developer',
              content: [{ type: 'input_text', text: 'WORKER_SENTINEL\nOTHER_SENTINEL' }],
            },
          ],
        },
      }),
      'utf8',
    );
    fs.writeFileSync(
      path.join(dumpDir, 'other-thread-000002.json'),
      JSON.stringify({
        threadId: 'other-thread',
        body: {
          instructions: 'BASE',
          input: [
            { role: 'developer', content: [{ type: 'input_text', text: 'OTHER_SENTINEL' }] },
          ],
        },
      }),
      'utf8',
    );

    expect(() => runScript([
      '--expect', 'worker-thread:WORKER_SENTINEL',
      '--expect', 'other-thread:OTHER_SENTINEL',
      '--body-dump', dumpDir,
    ])).toThrow(/Cross-thread sentinel "OTHER_SENTINEL" appeared 1 time\(s\)/);
  });

  it('fails when transformed body dumps still contain forbidden gateway fields', () => {
    const bodyDump = path.join(tempDir, 'bodies.ndjson');
    writeAgentLog([
      {
        ts: 1,
        seq: 1,
        source: 'proxy',
        scope: 'codex-proxy',
        msg: injectionMsg({
          event: 'codex_proxy_injection',
          selectedHeaderName: 'thread-id',
          selectedThreadId: 'thread-1',
          registryHit: true,
          instructionsBeforeBytes: 100,
          instructionsAfterBytes: 200,
          inputDeveloperCount: 1,
          appended: true,
          alreadyPresent: false,
        }),
      },
    ]);
    fs.writeFileSync(
      bodyDump,
      JSON.stringify({
        threadId: 'thread-1',
        body: {
          instructions: 'BASE\n\nSENTINEL',
          output_config: { type: 'json' },
          input: [{ role: 'developer', content: 'codex scaffolding' }],
        },
      }) + '\n',
      'utf8',
    );

    expect(() => runScript(['--thread', 'thread-1', '--sentinel', 'SENTINEL', '--body-dump', bodyDump]))
      .toThrow(/Forbidden body field "output_config"/);
  });
});
