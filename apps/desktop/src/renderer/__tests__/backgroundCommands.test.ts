import { describe, expect, it } from 'vitest';

import {
  BACKGROUND_COMMAND_STALL_MS,
  buildBackgroundCommandEntries,
  findServiceUrl,
  isBackgroundCommandStalled,
  parseBackgroundCommandExitCode,
  resolveBackgroundCommandStartedAtMs,
} from '@/lib/backgroundCommands';
import type { AgentTaskUpdate, ChatMessage } from '@/lib/makerChatStore';

function bashCall(toolUseId: string, input: Record<string, unknown>, createdAt: string): ChatMessage {
  return {
    clientId: `c-${toolUseId}`,
    role: 'tool_use',
    content: '',
    toolUseId,
    toolName: 'Bash',
    toolInput: input,
    createdAt,
  } as ChatMessage;
}

describe('buildBackgroundCommandEntries', () => {
  it('keeps the matching launch receipt when a running snapshot arrives after reopening', () => {
    const started = '2026-12-07T02:01:20.000Z';
    const call = bashCall('tu-1', { command: 'check', run_in_background: true }, '2026-12-07T02:00:00.000Z');
    const receipt: ChatMessage = {
      role: 'tool_result', clientId: 'r', toolUseId: 'tu-1',
      content: 'Command running in background with ID: t1.', createdAt: started,
    };
    const restored = '2026-12-07T02:04:10.000Z';
    const update: AgentTaskUpdate = {
      provider: 'claude-code', taskId: 't1', parentToolUseId: 'tu-1',
      status: 'running', taskType: 'local_bash', createdAt: restored,
    };
    const read = (remote: boolean, result: ChatMessage) => buildBackgroundCommandEntries({
      tasks: [{ taskId: 't1' }],
      taskUpdates: new Map([['t1', update]]),
      messages: [call, result, { ...receipt, clientId: 'other', toolUseId: 'tu-2', createdAt: restored }],
      remote,
    })[0].startedAtMs;
    expect(read(false, receipt)).toBe(Date.parse(started));
    expect(read(true, receipt)).toBe(Date.parse(restored));
    expect(read(false, { ...receipt, content: 'done' })).toBe(Date.parse(restored));
  });

  it('excludes the approval wait from live and terminal background command durations', () => {
    const requested = '2026-12-07T02:00:00.000Z';
    const started = '2026-12-07T02:01:20.000Z';
    const call = bashCall('tu-1', { command: 'check', run_in_background: true }, requested);
    const update: AgentTaskUpdate = {
      provider: 'claude-code', taskId: 't1', parentToolUseId: 'tu-1',
      status: 'running', taskType: 'local_bash', createdAt: started,
    };
    expect(resolveBackgroundCommandStartedAtMs(call, update, false)).toBe(Date.parse(started));
    expect(resolveBackgroundCommandStartedAtMs(call, { ...update, status: 'failed' }, false)).toBe(Date.parse(started));
    expect(resolveBackgroundCommandStartedAtMs(call, { ...update, createdAt: 'invalid' }, false)).toBe(Date.parse(requested));
  });

  it('takes the command and start time from the launching Bash call, and the title from the task', () => {
    const messages = [
      bashCall('tu-1', { command: 'pnpm test\n  --reporter=dot', description: '运行单测' }, '2026-12-07T02:00:00.000Z'),
    ];
    const updates = new Map<string, AgentTaskUpdate>([
      ['t1', { provider: 'claude-code', taskId: 't1', parentToolUseId: 'tu-1', status: 'running', taskType: 'local_bash', createdAt: '2026-12-07T02:00:05.000Z' }],
    ]);
    const [entry] = buildBackgroundCommandEntries({
      tasks: [{ taskId: 't1', title: '运行单测' }],
      taskUpdates: updates,
      messages,
      remote: false,
    });
    expect(entry).toEqual({
      taskId: 't1',
      title: '运行单测',
      command: 'pnpm test\n  --reporter=dot',
      service: false,
      startedAtMs: Date.parse('2026-12-07T02:00:00.000Z'),
      toolCallClientId: 'c-tu-1',
    });
  });

  it('prefers the local receipt time for remote sessions so clock skew does not inflate run time', () => {
    const messages = [bashCall('tu-1', { command: 'make' }, '2026-12-07T01:00:00.000Z')];
    const updates = new Map<string, AgentTaskUpdate>([
      ['t1', { provider: 'claude-code', taskId: 't1', status: 'running', taskType: 'local_bash', createdAt: '2026-12-07T02:00:00.000Z' }],
    ]);
    const [entry] = buildBackgroundCommandEntries({
      tasks: [{ taskId: 't1', toolUseId: 'tu-1' }],
      taskUpdates: updates,
      messages,
      remote: true,
    });
    expect(entry.startedAtMs).toBe(Date.parse('2026-12-07T02:00:00.000Z'));
    expect(entry.title).toBe('make');
  });

  it('reads executor commands (no Bash call in the conversation) from the task description', () => {
    const updates = new Map<string, AgentTaskUpdate>([
      ['bash_1', {
        provider: 'claude-code', taskId: 'bash_1', status: 'running', taskType: 'local_bash',
        title: '启动预览', description: 'pnpm --filter site dev', backgroundCommandKind: 'service',
      }],
    ]);
    const [entry] = buildBackgroundCommandEntries({
      tasks: [{ taskId: 'bash_1' }],
      taskUpdates: updates,
      messages: [],
      remote: false,
    });
    expect(entry).toMatchObject({ title: '启动预览', command: 'pnpm --filter site dev', service: true });
    expect(entry.toolCallClientId).toBeUndefined();
  });
});

describe('parseBackgroundCommandExitCode', () => {
  it.each([
    ['Exit code 2', 2],
    ['Background command "Run tests" failed with exit code 1', 1],
    ['Background command completed (exit code 0)', 0],
    ['exited with code 137', 137],
  ])('reads %j', (summary, code) => {
    expect(parseBackgroundCommandExitCode(summary)).toBe(code);
  });

  it('does not guess when the summary has no exit code', () => {
    expect(parseBackgroundCommandExitCode('Background command was stopped')).toBeUndefined();
    expect(parseBackgroundCommandExitCode(undefined)).toBeUndefined();
  });
});

describe('findServiceUrl', () => {
  it('prefers the Local address and opens 0.0.0.0 listeners on localhost', () => {
    expect(findServiceUrl([
      '  VITE v6.3.5  ready in 412 ms',
      '  ➜  Network: http://192.168.1.20:5173/',
      '  ➜  Local:   http://localhost:5173/',
    ])).toBe('http://localhost:5173/');
    expect(findServiceUrl(['Listening on http://0.0.0.0:8080.'])).toBe('http://localhost:8080/');
  });

  it('ignores public URLs printed by the command', () => {
    expect(findServiceUrl(['Downloading https://registry.npmjs.org/vite/-/vite-6.3.5.tgz'])).toBeUndefined();
  });
});

describe('isBackgroundCommandStalled', () => {
  it('flags only running work commands that stopped writing output', () => {
    const quiet = BACKGROUND_COMMAND_STALL_MS;
    expect(isBackgroundCommandStalled({ running: true, service: false, ageMs: quiet })).toBe(true);
    expect(isBackgroundCommandStalled({ running: true, service: false, ageMs: quiet - 1 })).toBe(false);
    expect(isBackgroundCommandStalled({ running: true, service: true, ageMs: quiet * 10 })).toBe(false);
    expect(isBackgroundCommandStalled({ running: false, service: false, ageMs: quiet * 10 })).toBe(false);
    expect(isBackgroundCommandStalled({ running: true, service: false, ageMs: undefined })).toBe(false);
  });
});
