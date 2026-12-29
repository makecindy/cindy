import { mkdtempSync, readFileSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { PiTransport } from '../transport.js';
import { isTerminalAgentErrorEvent, type AgentEvent } from '../../../types/events.js';
import { MAIN_OWNED_SEND_CONTEXT, TurnDispatchRejectedError, type AgentDeps } from '../../base-agent.js';
import type { Logger } from '../../../interfaces/logger.js';

const fixture = vi.hoisted(() => ({
  historyFixture: false,
  transport: null as PiTransport | null,
  makeTransport: null as ((opts: {
    env: Record<string, string | undefined>;
    [key: string]: unknown;
  }) => PiTransport) | null,
  child: null as import('node:child_process').ChildProcess | null,
  packageToken: undefined as string | undefined,
}));

vi.mock('node:child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:child_process')>();
  return {
    ...actual,
    spawn: (...args: Parameters<typeof actual.spawn>) => {
      const [command, argv, options] = args;
      const child = actual.spawn(command, argv ?? [], {
        ...options, stdio: ['pipe', 'ignore', 'pipe', 'pipe'],
      });
      child.stdout = child.stdio[3] as import('node:stream').Readable;
      fixture.child = child;
      return child;
    },
  };
});

vi.mock('../transport.js', async (importOriginal) => {
  const actual = await importOriginal<typeof import('../transport.js')>();
  const program = `
        const { spawn } = require('node:child_process');
        const readline = require('node:readline');
        const { writeSync, closeSync } = require('node:fs');
        // Use the closeable extra pipe, not Windows' protected standard fd 1.
        // The spawn fixture exposes this real pipe to the production reader.
        const outputFd = 3;
        const output = frame => writeSync(outputFd, JSON.stringify(frame) + '\\n');
        const endOutput = tail => {
          if (tail !== undefined) writeSync(outputFd, tail);
          closeSync(outputFd);
        };
        const result = { content: [{ type: 'text', text: 'fixture build complete' }] };
        const fs = require('node:fs');
        const history = require('node:path').join(process.cwd(), 'fixture-session.jsonl');
        let restored = '';
        let rpcLost = false;
        let eofOnAbort = false;
        let retryEndOnAbort = false;
        let loseNextPrompt = false;
        let rejectNextPrompt = false;
        let compactionEndOnAbort = false;
        const finish = (omit) => {
          if (omit !== 'tool_execution_end') output({ type: 'tool_execution_end', toolCallId: 'build-1', toolName: 'bash', result });
          if (omit !== 'message_end') output({ type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: 'Build finished.' }],
            stopReason: 'stop', usage: { input: 10, output: 3, cacheRead: 0, cacheWrite: 0, totalTokens: 13 } } });
          if (omit !== 'agent_settled') output({ type: 'agent_settled' });
        };
        readline.createInterface({ input: process.stdin }).on('line', line => {
          const cmd = JSON.parse(line);
          if (rpcLost) return process.exit(23);
          if (cmd.type === 'fixture_frames') {
            for (const frame of cmd.frames) output(frame);
            return;
          }
          if (cmd.type === 'fixture_usage_retry') {
            const message = input => ({ type: 'message_end', message: { role: 'assistant', model: 'm',
              content: [], usage: { input, output: 2, cacheRead: 3, cacheWrite: 1 } } });
            output(message(100));
            output({ type: 'agent_end' });
            output({ type: 'auto_retry_start', attempt: 1, maxAttempts: 2 });
            output({ type: 'agent_start' });
            output(message(20));
            return;
          }
          if (cmd.type === 'fixture_finish') {
            finish(cmd.omit);
            if (cmd.eof) endOutput();
            return;
          }
          if (cmd.type === 'fixture_eof_tail') return endOutput(JSON.stringify(cmd.frame));
          if (cmd.type === 'fixture_eof_on_abort') { eofOnAbort = true; return; }
          if (cmd.type === 'fixture_compaction_end_on_abort') { compactionEndOnAbort = true; return; }
          if (cmd.type === 'fixture_retry_end_on_abort') { retryEndOnAbort = true; return; }
          if (cmd.type === 'fixture_retry_exhausted_eof') {
            output({ type: 'auto_retry_end', success: false, finalError: 'The operation timed out.' });
            return endOutput();
          }
          if (cmd.type === 'fixture_retry_exhausted_then_next_prompt_eof') {
            output({ type: 'auto_retry_end', success: false, finalError: 'The operation timed out.' });
            output({ type: 'agent_settled' });
            loseNextPrompt = true;
            return;
          }
          if (cmd.type === 'fixture_reject_next_prompt') { rejectNextPrompt = true; return; }
          if (cmd.type === 'fixture_lose_rpc') {
            rpcLost = true;
            output({ type: 'fixture_rpc_losing' });
            return endOutput();
          }
          if (cmd.type === 'fixture_exit_with_descendant') {
            // real-wait: the child fixture must keep its pipe open for the descendant-lifecycle test.
            const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
              // libuv's Windows job kills non-detached children on parent exit.
              // This fixture specifically needs a surviving pipe owner; production
              // spawn options remain unchanged, and afterEach owns its cleanup.
              detached: process.platform === 'win32',
              stdio: ['ignore', outputFd, 2], env: process.env
            });
            child.once('spawn', () => {
              output({ type: 'fixture_descendant', pid: child.pid });
              // output writes synchronously before exit, leaving both pipes
              // open in the descendant exactly as a shell/build child can.
              process.exit(23);
            });
            return;
          }
          if (cmd.type === 'fixture_exit') {
            if (cmd.stderr) writeSync(2, cmd.stderr);
            return process.exit(cmd.code === 0 ? 0 : 23);
          }
          if (cmd.type === 'switch_session' && process.env.FIXTURE_HISTORY) {
            restored = fs.readFileSync(cmd.sessionPath, 'utf8').trim();
          }
          const rejectedPrompt = cmd.type === 'prompt' && rejectNextPrompt;
          if (rejectedPrompt) rejectNextPrompt = false;
          output({ type: 'response', id: cmd.id, command: cmd.type, success: !rejectedPrompt,
            ...(rejectedPrompt ? { error: 'fixture rejected prompt' } : {}),
            data: cmd.type === 'get_state'
              ? { sessionFile: process.env.FIXTURE_HISTORY ? history : '/fixture/session.jsonl', model: { id: 'm', provider: 'cindy', contextWindow: 200000 } }
              : { commands: [], entries: [] } });
          if (cmd.type === 'prompt') {
            if (rejectedPrompt) return;
            if (loseNextPrompt) return endOutput();
            output({ type: 'agent_start' });
            if (restored && cmd.message === 'Full access is now disabled. Follow the current task permissions.\\n\\nNo extra reference or writable directories are currently authorized. Disregard all earlier extra directory grants.\\n\\nContinue') {
              output({ type: 'message_end', message: { role: 'assistant', stopReason: 'stop',
                content: [{ type: 'text', text: restored }] } });
              output({ type: 'agent_settled' });
              return;
            }
            output({ type: 'tool_execution_start', toolCallId: 'build-1', toolName: 'bash', args: { command: 'fixture-build', timeout: 1800 } });
            if (process.env.FIXTURE_HISTORY) {
              fs.appendFileSync(history, result.content[0].text + '\\n');
              output({ type: 'tool_execution_end', toolCallId: 'build-1', toolName: 'bash', result });
              output({ type: 'message_start', message: { role: 'toolResult' } });
              output({ type: 'message_end', message: { role: 'toolResult', content: result.content } });
              output({ type: 'message_start', message: { role: 'assistant', content: [] } });
              output({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: 'private reply' } });
            }
          }
          if (cmd.type === 'abort') {
            if (eofOnAbort) endOutput();
            else if (compactionEndOnAbort) output({ type: 'compaction_end', reason: 'threshold', aborted: true });
            else if (retryEndOnAbort) output({ type: 'auto_retry_end', success: false });
            else output({ type: 'agent_settled' });
          }
        });
      `;
  const buildTransport = (transportOpts: Parameters<typeof actual.createPiStdioTransport>[0]) => {
    const env: Record<string, string | undefined> = {};
    for (const key of ['PATH', 'Path', 'SystemRoot', 'SYSTEMROOT', 'TMPDIR', 'TEMP', 'TMP']) {
      if (process.env[key] !== undefined) env[key] = process.env[key];
    }
    if (fixture.historyFixture) env.FIXTURE_HISTORY = '1';
    fixture.packageToken = transportOpts.env.CINDY_PI_PACKAGE_MANAGEMENT;
    return actual.createPiStdioTransport({
      ...transportOpts, binaryPath: process.execPath, args: ['-e', program], env,
    });
  };
  fixture.makeTransport = (transportOpts) =>
    buildTransport(transportOpts as unknown as Parameters<typeof actual.createPiStdioTransport>[0]);
  return {
    ...actual,
    createPiStdioTransport: (opts: Parameters<typeof actual.createPiStdioTransport>[0]) => {
      fixture.transport = buildTransport(opts);
      return fixture.transport;
    },
  };
});

import { PiAgent } from '../index.js';
import { Session, type SessionSendOptions } from '../../../session.js';

const logger: Logger = {
  trace() {}, debug() {}, info() {}, warn() {}, error() {}, fatal() {}, child: () => logger,
};

describe('Pi long tool lifecycle through real stdio RPC', () => {
  let root = '';
  let session: Session | undefined;
  let descendantPid: number | undefined;

  afterEach(async () => {
    vi.useRealTimers();
    if (descendantPid) {
      try { process.kill(descendantPid, 'SIGKILL'); } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
      }
      await vi.waitFor(() => {
        try { process.kill(descendantPid!, 0); } catch (error) {
          expect(error).toMatchObject({ code: 'ESRCH' });
          return;
        }
        throw new Error('fixture descendant has not exited');
      }, { timeout: 2000, interval: 20 });
    }
    await session?.close();
    if (root) await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    session = undefined;
    descendantPid = undefined;
    fixture.transport = null;
    fixture.child = null;
    fixture.packageToken = undefined;
    fixture.historyFixture = false;
  });

  function nextSessionEvent(source: Session, type: AgentEvent['type']): Promise<void> {
    return new Promise(resolve => {
      const unsubscribe = source.onEvent(event => {
        if (event.type !== type) return;
        unsubscribe();
        resolve();
      });
    });
  }

  async function prepare(
    fakeClock = false,
    overrides: Partial<AgentDeps> = {},
    sessionOpts: Partial<Parameters<PiAgent['startSession']>[0]> = {},
  ) {
    root = mkdtempSync(path.join(tmpdir(), 'pi-long-tool-'));
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 'fixture', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }), logout: async () => {}, getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(root, 'pi'), logger,
      resolvePiAgentHome: () => root,
      resolvePiGatewayModelApi: () => 'openai-responses',
      capabilityAdditions: { availableModels: [
        { id: 'm', displayName: 'fixture', contextWindow: 200000, efforts: [], defaultEffort: null },
      ] },
    };
    const agent = new PiAgent({ ...deps, ...overrides });
    const handle = await agent.startSession({ sessionId: 'long-tool', workingDir: root, model: 'm', ...sessionOpts });
    const transport = fixture.transport!;
    const nativeFrames: string[] = [];
    transport.onLine(line => {
      const frame = JSON.parse(line);
      nativeFrames.push(frame.type);
      if (frame.type === 'fixture_descendant') descendantPid = frame.pid;
    });
    const events: AgentEvent[] = [];
    if (fakeClock) vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
    session = new Session({
      id: 'long-tool', agentKind: 'pi', workDir: root, handle,
      capabilities: agent.capabilities, logger,
    });
    session.onEvent(event => events.push(event));
    return { agent, events, transport, handle, nativeFrames };
  }

  async function start(
    fakeClock = false,
    overrides: Partial<AgentDeps> = {},
    sessionOpts: Partial<Parameters<PiAgent['startSession']>[0]> = {},
    readyEvent: AgentEvent['type'] = 'tool_use',
    sendOpts: SessionSendOptions = {},
  ) {
    const prepared = await prepare(fakeClock, overrides, sessionOpts);
    const ready = nextSessionEvent(session!, readyEvent);
    await session!.send('Build the fixture', sendOpts);
    await ready;
    return prepared;
  }

  it('pushes the personalized turn-start status before pi emits any event', async () => {
    const { events } = await start(false, {}, {}, 'tool_use', { userName: '我是来买贵司股票的' });
    const statuses = await vi.waitFor(() => {
      const seen = events.filter(event => event.type === 'status');
      expect(seen.at(-1)).toMatchObject({ source: 'pi', data: { isRunning: true, status: 'Running bash…' } });
      return seen;
    });
    expect(statuses[0]).toMatchObject({
      source: 'pi',
      data: { isRunning: true, status: expect.stringContaining('我是来买贵司股票的') },
    });
    expect(events.indexOf(statuses[0])).toBeLessThan(events.findIndex(event => event.type === 'tool_use'));
    expect(statuses.length).toBeGreaterThan(1);
    expect((statuses.at(-1)!.data as { status: string }).status).not.toContain('我是来买贵司股票的');
  });

  it('retracts the turn-start status when pi rejects the prompt before acceptance', async () => {
    const { events, transport } = await prepare();
    await transport.writeLine(JSON.stringify({ type: 'fixture_reject_next_prompt' }));
    const result = await session!.send('Build the fixture', { userName: '我是来买贵司股票的' });
    expect(result).toMatchObject({ accepted: false, reason: 'provider-rejected-before-dispatch' });
    const statuses = events.filter(event => event.type === 'status');
    expect(statuses[0]).toMatchObject({ data: { isRunning: true, status: expect.stringContaining('我是来买贵司股票的') } });
    expect(statuses.at(-1)).toMatchObject({ data: { status: 'Done', isRunning: false } });
  });

  it.each(['', 'TypeError: private-stderr /private/path token=private-value'])(
    'preserves the completed tool and diagnoses exit before message_end (%#)', async stderr => {
      fixture.historyFixture = true;
      const { agent, events, transport, handle } = await start(false, {}, {}, 'tool_result_full');
      const exited = nextSessionEvent(session!, 'error');
      await transport.writeLine(JSON.stringify({ type: 'fixture_exit', stderr }));
      await exited;
      const terminals = events.filter(e => e.type === 'done' || e.type === 'error');
      expect(terminals).toMatchObject([{ type: 'error', data: {
        isTerminal: true, message: expect.stringContaining('code=23'),
      } }]);
      const message = (terminals[0].data as { message: string }).message;
      expect(message).toContain('A tool result was received. The following assistant reply was interrupted.');
      if (!stderr) expect(message).toContain('Exit cause unknown');
      expect(message).toContain(stderr ? 'stderr: TypeError' : 'stderr: none observed');
      expect(message).not.toMatch(/private|fixture build complete/);

      await session!.close();
      const resumed = await agent.startSession({ sessionId: 'long-tool', workingDir: root,
        model: 'm', resumeSessionId: handle.id });
      session = new Session({ id: 'long-tool', agentKind: 'pi', workDir: root, handle: resumed,
        capabilities: agent.capabilities, logger });
      const next: AgentEvent[] = [];
      session.onEvent(event => next.push(event));
      const completed = nextSessionEvent(session, 'done');
      await session.send('Continue');
      await completed;
      expect(next.find(e => e.type === 'text')?.data).toMatchObject({ text: 'fixture build complete' });
      expect(next.some(e => e.type === 'tool_use')).toBe(false);
      expect(readFileSync(handle.id, 'utf8').trim().split('\n')).toEqual(['fixture build complete']);
    },
  );

  it.each(['completed', 'compaction-close', 'rpc', 'exit', 'stop'] as const)('handles pending DSML through %s', async outcome => {
    const { events, transport, nativeFrames } = await start();
    const raw = '<|DSML|function_calls><|DSML|invoke name="bash"><|DSML|parameter name="command" string="true">echo fixture</|DSML|parameter></|DSML|invoke></|DSML|function_calls>';
    const write = vi.spyOn(transport, 'writeLine');
    await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
      { type: 'message_start', message: { role: 'assistant', content: [] } },
      ...(outcome === 'completed' ? [{ type: 'auto_retry_start', attempt: 1, maxAttempts: 2 }] : []),
      { type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: raw } },
    ] }));
    await vi.waitFor(() => expect(nativeFrames).toContain('message_update'));
    if (outcome === 'completed' || outcome === 'compaction-close') {
      await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
        { type: 'tool_execution_end', toolCallId: 'build-1', toolName: 'bash', result: { content: [] } },
        { type: 'message_end', message: { role: 'assistant', content: [{ type: 'text', text: raw }],
          stopReason: 'stop', usage: { input: 10, output: 3, cacheRead: 2, cacheWrite: 1 } } },
        ...(outcome === 'completed' ? [{ type: 'agent_settled' }] : [
          { type: 'agent_end' }, { type: 'compaction_start', reason: 'threshold' },
        ]),
      ] }));
      if (outcome === 'compaction-close') {
        await vi.waitFor(() => expect(nativeFrames).toContain('compaction_start'));
        await session!.close();
      }
    } else if (outcome === 'stop') await session!.abort();
    else await transport.writeLine(JSON.stringify({ type: outcome === 'rpc' ? 'fixture_lose_rpc' : 'fixture_exit' }));
    await vi.waitFor(() => expect(events.some(e => e.type === 'done' || isTerminalAgentErrorEvent(e))).toBe(true));
    const text = events.filter(e => e.type === 'text').map(e => (e.data as { text: string }).text).join('');
    if (outcome === 'completed') {
      expect(text).not.toContain('DSML');
      expect(events.find(isTerminalAgentErrorEvent)?.data).toMatchObject({ reason: 'unexecuted-tool-markup' });
      expect(events.find(e => e.type === 'done')?.data).toMatchObject({ status: 'failed', silentStop: false,
        usage: { inputTokens: 10, outputTokens: 3, cacheReadTokens: 2, cacheCreationTokens: 1 } });
    } else if (outcome === 'compaction-close') {
      expect(text).not.toContain('DSML');
      expect(events.filter(e => e.type === 'done' || isTerminalAgentErrorEvent(e))).toMatchObject([
        { type: 'error', data: { isTerminal: true } },
      ]);
    } else {
      expect(text).toContain(raw);
      expect(events.some(e => (e.data as { reason?: string })?.reason === 'unexecuted-tool-markup')).toBe(false);
    }
    expect(events.filter(e => e.type === 'tool_use')).toHaveLength(1);
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).not.toContain('prompt');
  });

  it.each(['lead', 'worker'])('rejects a stale manual compact during an Orca %s threshold compact and allows retry', async orcaRole => {
    const { events, transport } = await start(false, {}, { vendorOptions: { orcaRole } });
    const write = vi.spyOn(transport, 'writeLine');
    const compactCommands = () => write.mock.calls.filter(([line]) => JSON.parse(line).type === 'compact');
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish', omit: 'agent_settled' }));
    await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
      { type: 'agent_end' }, { type: 'compaction_start', reason: 'threshold' },
    ] }));
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'status', data: expect.objectContaining({ status: 'Compacting...' }),
    })));
    await expect(session!.compactSession()).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
    expect(compactCommands()).toHaveLength(0);

    const done = nextSessionEvent(session!, 'done');
    await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
      { type: 'compaction_end', reason: 'threshold', result: null, errorMessage: 'gateway 500' },
      { type: 'agent_settled' },
    ] }));
    await done;
    expect(session!.isTurnRunning()).toBe(false);
    await session!.compactSession();
    expect(compactCommands()).toHaveLength(1);
  });

  it('cancels once on close during threshold compaction after reply delivery', async () => {
    const { events, transport } = await start();
    const write = vi.spyOn(transport, 'writeLine');
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish', omit: 'agent_settled' }));
    await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
      { type: 'agent_end' }, { type: 'compaction_start', reason: 'threshold' },
    ] }));
    await vi.waitFor(() => expect(events).toContainEqual(expect.objectContaining({
      type: 'status', data: expect.objectContaining({ status: 'Compacting...' }),
    })));
    expect(events).toContainEqual(expect.objectContaining({
      type: 'text', data: expect.objectContaining({ text: 'Build finished.', isFinal: true }),
    }));
    const terminals = () => events.filter(event => event.type === 'done' || event.type === 'error');
    expect(terminals()).toEqual([]);
    await session!.close();
    expect(terminals()).toMatchObject([{ type: 'done', data: {
      status: 'cancelled', replyDelivered: true, usage: { inputTokens: 10, outputTokens: 3 },
    } }]);
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).not.toContain('prompt');
  });

  it.each([
    ['stop', true], ['stop then eof', true], ['stop then close', true], ['stop before the reply ended', false], ['stop after a new run began', false],
  ] as const)('marks the reply delivered only when compaction was all that remained (%s)', async (mode, delivered) => {
    const { events, transport, nativeFrames } = await start();
    if (mode !== 'stop before the reply ended') {
      await transport.writeLine(JSON.stringify({ type: 'fixture_finish', omit: 'agent_settled' }));
    }
    await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
      { type: 'agent_end' }, { type: 'compaction_start', reason: 'threshold' },
      ...(mode === 'stop after a new run began' ? [{ type: 'agent_start' }] : []),
    ] }));
    await vi.waitFor(() => expect(nativeFrames).toContain('compaction_start'));
    if (mode === 'stop after a new run began') {
      await vi.waitFor(() => expect(nativeFrames.filter(type => type === 'agent_start')).toHaveLength(2));
    }
    if (mode === 'stop then eof') await transport.writeLine(JSON.stringify({ type: 'fixture_eof_on_abort' }));
    if (mode === 'stop then close') await transport.writeLine(JSON.stringify({ type: 'fixture_compaction_end_on_abort' }));
    await session!.abort();
    if (mode === 'stop then close') {
      await vi.waitFor(() => expect(nativeFrames).toContain('compaction_end'));
      expect(events.some(event => event.type === 'done')).toBe(false);
      await session!.close();
    }
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    const terminals = events.filter(event => event.type === 'done' || isTerminalAgentErrorEvent(event));
    expect(terminals).toMatchObject([{ type: 'done', data: { status: 'cancelled' } }]);
    expect((terminals[0].data as { replyDelivered?: boolean }).replyDelivered === true).toBe(delivered);
  });

  it.each(['rpc', 'exit', 'exhausted', 'close', 'detach', 'stop'] as const)(
    'retains request receipts through retry and %s', async cause => {
      const { events, transport } = await start(false);
      const write = vi.spyOn(transport, 'writeLine');
      await transport.writeLine(JSON.stringify({ type: 'fixture_usage_retry' }));
      await vi.waitFor(() => expect(events.filter(e => e.type === 'account_usage')).toHaveLength(2));
      expect(events.some(e => e.type === 'done')).toBe(false);
      expect(events.filter(e => e.type === 'error').map(e => e.data)).toEqual([
        expect.objectContaining({ willRetry: true, isTerminal: false, retryAttempt: 1 }),
      ]);
      if (cause === 'close') await session!.close();
      else if (cause === 'detach') await session!.detach({ reason: 'app-quit' });
      else if (cause === 'stop') await session!.abort();
      else await transport.writeLine(JSON.stringify({ type: cause === 'rpc' ? 'fixture_lose_rpc'
        : cause === 'exit' ? 'fixture_exit' : 'fixture_retry_exhausted_eof' }));
      await vi.waitFor(() => expect(events.some(e => e.type === 'done' || isTerminalAgentErrorEvent(e))).toBe(true));
      const terminal = events.find(e => e.type === 'done' || isTerminalAgentErrorEvent(e))!;
      expect(terminal.data).toMatchObject({ usage: { inputTokens: 120, outputTokens: 4,
        cacheReadTokens: 6, cacheCreationTokens: 2, receipts: [
          expect.objectContaining({ inputTokens: 100 }), expect.objectContaining({ inputTokens: 20 }),
        ] } });
      if (cause === 'exhausted') {
        expect(events.filter(e => e.type === 'done')).toHaveLength(1);
        expect(events.find(e => e.type === 'done')?.data).toMatchObject({ status: 'failed' });
      } else if (cause === 'detach') {
        expect(events.filter(isTerminalAgentErrorEvent)).toEqual([]);
        expect(events.filter(e => e.type === 'done')).toHaveLength(1);
        expect(terminal.data).toMatchObject({ status: 'cancelled' });
        expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).not.toContain('prompt');
      } else if (cause !== 'stop') expect(events.filter(e => e.type === 'done')).toEqual([]);
    },
  );

  it('keeps a quiet live tool running and delivers its result, usage and terminal without another send', async () => {
    const { events, transport, handle } = await start(true);
    await vi.advanceTimersByTimeAsync(20 * 60_000);
    expect(handle.isTurnRunning?.()).toBe(true);
    expect(events.some(event => event.type === 'done' || event.type === 'error')).toBe(false);
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    expect(events.find(event => event.type === 'tool_result_full')?.data).toMatchObject({ fullText: 'fixture build complete' });
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({
      result: 'Build finished.', status: 'completed', usage: {
        inputTokens: 10, outputTokens: 3, turnDurationMs: expect.any(Number),
      },
    });
    const usage = (events.find(event => event.type === 'done')!.data as {
      usage: { turnDurationMs: number; durationMs?: number };
    }).usage;
    expect(usage.turnDurationMs).toBeGreaterThanOrEqual(20 * 60_000);
    expect(usage.durationMs).toBeUndefined();
    expect(session!.isTurnRunning()).toBe(false);
  });

  it.each([false, true])(
    'reports the outstanding tool on a clean exit only when its result is missing (result=%s)',
    async (withResult) => {
      const { events, transport } = await start();
      if (withResult) {
        await transport.writeLine(JSON.stringify({
          type: 'fixture_frames',
          frames: [{ type: 'tool_execution_end', toolCallId: 'build-1', toolName: 'bash',
            result: { content: [{ type: 'text', text: 'fixture result' }] } }],
        }));
        await vi.waitFor(() => expect(events.find(event => event.type === 'tool_result_full')?.data)
          .toMatchObject({ toolUseId: 'build-1', fullText: 'fixture result' }));
      }
      await transport.writeLine(JSON.stringify({ type: 'fixture_exit', code: 0 }));
      await vi.waitFor(() => expect(events.find(event => event.type === 'error')).toBeDefined());
      const error = events.find(event => event.type === 'error')!.data;
      expect(error).toMatchObject({ isTerminal: true, message: expect.stringContaining('code=0') });
      if (withResult) {
        expect(error).not.toHaveProperty('unconfirmedToolUseIds');
      } else {
        expect(error).toMatchObject({
          reason: 'pi-tool-result-unknown',
          unconfirmedToolUseIds: ['build-1'],
        });
        expect(events.some(event => event.type === 'tool_result_full')).toBe(false);
      }
    },
  );

  it('reports executor exit while a build descendant still holds the RPC pipes open', async () => {
    const { events, transport } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_exit_with_descendant' }));
    await vi.waitFor(() => expect(descendantPid).toBeTypeOf('number'));
    await vi.waitFor(() => expect(() => process.kill(transport.pid!, 0)).toThrow());
    await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true), { timeout: 2000 });
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      isTerminal: true, message: expect.stringContaining('code=23'),
    });
    expect(() => process.kill(descendantPid!, 0)).not.toThrow();
    expect(events.some(event => event.type === 'tool_result_full')).toBe(false);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
  });

  it('reports ordinary RPC process exit during a tool', async () => {
    const { events, transport } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_exit' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      isTerminal: true,
      reason: 'pi-tool-result-unknown',
      unconfirmedToolUseIds: ['build-1'],
    });
  });

  it('reports the outstanding tool when a remote Pi session exits before its result', async () => {
    const remoteFiles = new Map<string, string>();
    const { events, transport } = await start(false, {
      runtimeConfig: { endpoint: 'http://127.0.0.1:9', remoteEndpoint: 'https://gateway.example.test' },
      resolveRemotePiBinaryPath: async () => '/remote/pi',
      getRemotePiTransport: async (_hostId, opts) => {
        const created = fixture.makeTransport!(opts);
        fixture.transport = created;
        return created;
      },
      getRemotePiFileOps: () => ({
        mkdirp: async () => {},
        writeFile: async (file, content) => { remoteFiles.set(file, content); },
        rm: async (file) => { remoteFiles.delete(file); },
        stat: async (file) => remoteFiles.has(file) ? { isFile: true } : null,
        listDir: async () => [],
        readFile: async (file) => {
          const content = remoteFiles.get(file);
          if (content === undefined) throw new Error('no existing remote fixture');
          return content;
        },
        sha256File: async () => { throw new Error('no existing remote fixture'); },
      }),
    }, { remoteHostId: 'remote-1' });
    await transport.writeLine(JSON.stringify({ type: 'fixture_exit', code: 0 }));
    await vi.waitFor(() => expect(events.find(event => event.type === 'error')).toBeDefined());
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      isTerminal: true,
      reason: 'pi-tool-result-unknown',
      unconfirmedToolUseIds: ['build-1'],
    });
    expect(events.some(event => event.type === 'tool_result_full')).toBe(false);
  });

  it('does not invent a lost tool result when Pi settles with its final answer', async () => {
    const { events, transport } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish', omit: 'tool_execution_end' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    expect(events.some(event => event.type === 'tool_result_full')).toBe(false);
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ result: 'Build finished.' });
    expect(session!.isTurnRunning()).toBe(false);
  });

  it('distinguishes missing message_end from a missing agent_settled', async () => {
    const { events, transport } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish', omit: 'message_end' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({
      result: '', silentStop: true, usage: { outputTokens: 0 },
    });
    expect(events.some(event => event.type === 'tool_result_full')).toBe(true);
    expect(session!.isTurnRunning()).toBe(false);
  });

  it('leaves a missing settled frame to the existing bounded Session watchdog', async () => {
    const { events, transport } = await start(true);
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish', omit: 'agent_settled' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'text')).toBe(true));
    expect(session!.isTurnRunning()).toBe(true);
    expect(events.some(event => event.type === 'done')).toBe(false);
    await vi.advanceTimersByTimeAsync(45 * 60_000 + 1);
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({ reason: 'turn_no_event_timeout' });
  });

  it('settles definite RPC EOF promptly without replaying the accepted build or inventing its result', async () => {
    const { events, transport, nativeFrames } = await start();
    const write = vi.spyOn(transport, 'writeLine');
    const exit = vi.fn();
    transport.onClose(exit);
    let executorAliveAtDisconnect = false;
    transport.onDisconnect?.(() => {
      try {
        process.kill(transport.pid!, 0);
        executorAliveAtDisconnect = true;
      } catch { }
    });
    await transport.writeLine(JSON.stringify({ type: 'fixture_lose_rpc' }));
    await vi.waitFor(() => expect(nativeFrames).toContain('fixture_rpc_losing'));
    await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true), { timeout: 2000 });
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      isTerminal: true, reason: 'pi-rpc-disconnected',
      unconfirmedToolUseIds: ['build-1'],
      message: expect.stringContaining('tool outcome is unknown'),
    });
    expect(events.some(event => event.type === 'tool_result_full')).toBe(false);
    expect(executorAliveAtDisconnect).toBe(true);
    await vi.waitFor(() => expect(exit).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(['fixture_lose_rpc']);
  });

  describe('completed result followed by RPC EOF', () => {
    let running: Awaited<ReturnType<typeof start>>;

    beforeEach(async () => {
      running = await start();
    });

    it('preserves the completed result when settled is followed by RPC EOF', async () => {
      const { events, transport } = running;
      await transport.writeLine(JSON.stringify({ type: 'fixture_finish', eof: true }));
      await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      expect(events.find(event => event.type === 'done')?.data).toMatchObject({
        status: 'completed', result: 'Build finished.', usage: { outputTokens: 3 },
      });
      expect(events.some(event => event.type === 'error')).toBe(false);
      expect(events.find(event => event.type === 'tool_result_full')?.data).toMatchObject({ fullText: 'fixture build complete' });
    });
  });

  it('preserves tool result, final answer and usage drained after stdin EPIPE', async () => {
    const { events, transport } = await start(true);
    const finishing = transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    fixture.child!.stdin!.emit('error', new Error('EPIPE'));
    expect(transport.isClosed()).toBe(true);
    await finishing;
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    expect(events.find(event => event.type === 'tool_result_full')?.data).toMatchObject({ fullText: 'fixture build complete' });
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({
      status: 'completed', result: 'Build finished.', usage: { inputTokens: 10, outputTokens: 3 },
    });
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
  });

  it.each(['stdin-completed', 'stdout-completed', 'cancelled'] as const)('fences the next user/continuation send after %s while executor exit is unconfirmed', async (outcome) => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const { events, transport, handle } = await start(true, { mutatePiManagedPackage });
    const child = fixture.child!;
    const kill = vi.spyOn(child, 'kill').mockImplementation(() => true);
    try {
      if (outcome === 'cancelled') {
        await transport.writeLine(JSON.stringify({ type: 'fixture_lose_rpc' }));
        await vi.waitFor(() => expect(transport.isClosed()).toBe(true));
        await handle.abort();
      } else {
        const finishing = transport.writeLine(JSON.stringify({ type: 'fixture_finish', eof: outcome === 'stdout-completed' }));
        if (outcome === 'stdin-completed') child.stdin!.emit('error', new Error('EPIPE'));
        await finishing;
      }
      await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
      await vi.waitFor(() => expect(transport.isClosed()).toBe(true));
      expect(session!.getStatus()).toBe('active');
      expect(handle.isTurnRunning?.()).toBe(true);
      expect(session!.isTurnRunning()).toBe(true);
      const generation = session!.getTurnGeneration();
      const send = vi.spyOn(handle, 'send');
      const write = vi.spyOn(transport, 'writeLine');
      await expect(session!.send('A new user message')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
      await expect(session!.sendHostTurnContinuation('Continue without replaying the build')).rejects.toMatchObject({ code: 'SESSION_RUNNING' });
      expect(send).not.toHaveBeenCalled();
      await expect(handle.send({ type: 'user', content: 'Direct follow-up' })).rejects.toBeInstanceOf(TurnDispatchRejectedError);
      await expect(session!.steer('Ordinary composer steer')).rejects.toThrow(/no active .*turn/i);
      const command = 'pi install npm:fixture-extension';
      await expect(session!.steer(command, {
        [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: command },
      })).rejects.toThrow(/no active .*turn/i);
      await expect(handle.steer({ type: 'user', content: command }, {
        [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: command },
      })).rejects.toThrow(/no active .*turn/i);
      expect(mutatePiManagedPackage).not.toHaveBeenCalled();
      expect(write).not.toHaveBeenCalled();
      expect(session!.getTurnGeneration()).toBe(generation);
      await vi.advanceTimersByTimeAsync(250);
      expect(events.filter(event => event.type === 'done')).toHaveLength(1);
      expect(events.some(event => event.type === 'error')).toBe(false);
      expect(events.find(event => event.type === 'done')?.data).toMatchObject({
        status: outcome === 'cancelled' ? 'cancelled' : 'completed',
        ...(outcome === 'cancelled' ? {} : { result: 'Build finished.', usage: { outputTokens: 3 } }),
      });
    } finally {
      kill.mockRestore();
      child.kill('SIGTERM');
    }
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(session!.isTurnRunning()).toBe(false);
  });

  it('rechecks steer availability after asynchronous preparation before any host-owned mutation', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const { events, transport, handle } = await start(true, { mutatePiManagedPackage });
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    const write = vi.spyOn(transport, 'writeLine');
    const command = 'pi install npm:fixture-extension';
    const steering = handle.steer({ type: 'user', content: command }, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: command },
    });
    fixture.child!.stdin!.emit('error', new Error('EPIPE'));
    await expect(steering).rejects.toThrow(/no active .*turn/i);
    expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
  });

  it('rejects unavailable steer without claiming an unsettled build already finished', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const { events, transport } = await start(true, { mutatePiManagedPackage });
    fixture.child!.stdin!.emit('error', new Error('EPIPE'));
    const write = vi.spyOn(transport, 'writeLine');
    const command = 'pi install npm:fixture-extension';
    await expect(session!.steer(command, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: command },
    })).rejects.toThrow('Pi RPC unavailable before steer dispatch');
    expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    expect(write).not.toHaveBeenCalled();
    expect(events.some(event => event.type === 'done' || event.type === 'error')).toBe(false);
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({
      reason: 'pi-rpc-disconnected', isTerminal: true,
    });
    expect(events.some(event => event.type === 'done')).toBe(false);
  });

  it.each(['during-mutation', 'during-receipt-write'])('keeps an accepted host steer mutation non-replayable when RPC fails %s', async (boundary) => {
    const mutatePiManagedPackage = vi.fn(async () => {
      if (boundary === 'during-mutation') fixture.child!.stdin!.emit('error', new Error('EPIPE'));
      return { changed: true };
    });
    const { events, transport } = await start(true, { mutatePiManagedPackage });
    const write = vi.spyOn(transport, 'writeLine');
    if (boundary === 'during-receipt-write') {
      write.mockImplementationOnce(async () => {
        fixture.child!.stdin!.emit('error', new Error('EPIPE'));
        throw new Error('fixture receipt write EPIPE');
      });
    }
    const command = 'pi install npm:fixture-extension';
    await expect(session!.steer(command, {
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: command },
    })).resolves.toBeUndefined();
    expect(mutatePiManagedPackage).toHaveBeenCalledOnce();
    await vi.waitFor(() => expect(events.some(event => event.type === 'text'
      && (event.data as { text?: string }).text?.includes('npm:fixture-extension'))).toBe(true));
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(
      boundary === 'during-mutation' ? [] : ['steer'],
    );
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(mutatePiManagedPackage).toHaveBeenCalledOnce();
  });

  it('sends literalText slash commands as escaped prompts without mutating managed packages', async () => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const { events, transport } = await start(true, { mutatePiManagedPackage });
    const write = vi.spyOn(transport, 'writeLine');
    const command = '/pi remove npm:example';
    await expect(session!.steer(command, {
      literalText: true,
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: command },
    })).resolves.toBeUndefined();
    expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({
        type: 'steer',
        message: expect.stringMatching(new RegExp(`^ ${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n\\n---\\n\\(Steer note:`)),
      }),
    );
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    write.mockClear();
    const skillPrompt = '/skill:example explain this';
    await expect(session!.send(skillPrompt, {
      literalText: true,
      [MAIN_OWNED_SEND_CONTEXT]: { origin: { kind: 'desktop' }, rawChannelText: skillPrompt },
    })).resolves.toMatchObject({ accepted: true });
    expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    expect(write.mock.calls.map(([line]) => JSON.parse(line))).toContainEqual(
      expect.objectContaining({ type: 'prompt', message: ` ${skillPrompt}` }),
    );
  });

  it.each(['cindy:request-preferences', 'cindy:pi-package'])('fences an unterminated EOF %s tail before responses or host mutations', async (title) => {
    const mutatePiManagedPackage = vi.fn(async () => ({ changed: true }));
    const { transport, nativeFrames } = await start(true, { mutatePiManagedPackage }, {
      permissionMode: 'bypassPermissions',
    });
    expect(fixture.packageToken).toBeTypeOf('string');
    const write = vi.spyOn(transport, 'writeLine');
    const frame = { type: 'extension_ui_request', id: 'eof-request', method: 'input', title,
      placeholder: JSON.stringify(title === 'cindy:pi-package'
        ? { action: 'install', source: 'npm:fixture-extension', token: fixture.packageToken }
        : { provider: 'cindy', model: 'm' }) };
    await transport.writeLine(JSON.stringify({ type: 'fixture_eof_tail', frame }));
    await vi.waitFor(() => expect(nativeFrames).toContain('extension_ui_request'));
    expect(mutatePiManagedPackage).not.toHaveBeenCalled();
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(['fixture_eof_tail']);
    expect(transport.isClosed()).toBe(true);
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
  });

  it('rejects a known-undispatched send when pipes disappear after Session reserves the next turn', async () => {
    const { events, transport } = await start(true);
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    expect(session!.isTurnRunning()).toBe(false);
    const generation = session!.getTurnGeneration();
    const write = vi.spyOn(transport, 'writeLine');
    let verdict: unknown;
    const sending = session!.send('A new user message', {
      afterTurnReserved: async () => { fixture.child!.stdin!.emit('error', new Error('EPIPE')); },
    }).then(result => { verdict = { result }; }, error => { verdict = { error }; });
    await vi.waitFor(() => expect(verdict).toBeDefined());
    await sending;
    expect(verdict).toEqual({ result: { accepted: false, reason: 'provider-rejected-before-dispatch' } });
    expect(session!.getTurnGeneration()).toBe(generation);
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(events.some(event => event.type === 'error')).toBe(false);
  });

  it('rechecks RPC availability after asynchronous prompt preparation without creating a phantom pending turn', async () => {
    const { events, transport } = await start(true);
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    const generation = session!.getTurnGeneration();
    const write = vi.spyOn(transport, 'writeLine');
    const onTranscriptUserEntry = vi.fn();
    const unsubscribe = transport.onLine(line => {
      const frame = JSON.parse(line);
      if (frame.type === 'response' && frame.command === 'get_entries') {
        fixture.child!.stdin!.emit('error', new Error('EPIPE'));
      }
    });
    try {
      await expect(session!.send('A new user message', { onTranscriptUserEntry })).resolves.toEqual({
        accepted: false, reason: 'provider-rejected-before-dispatch',
      });
    } finally { unsubscribe(); }
    expect(onTranscriptUserEntry).not.toHaveBeenCalled();
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(['get_entries']);
    expect(session!.getTurnGeneration()).toBe(generation);
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(events.some(event => event.type === 'error')).toBe(false);
  });

  it.each(['abort', 'requestGracefulStop'] as const)('keeps %s cancelled when Stop arrives inside the EOF confirmation window', async (stopMethod) => {
    const { events, transport, handle } = await start(true);
    await transport.writeLine(JSON.stringify({ type: 'fixture_lose_rpc' }));
    await vi.waitFor(() => expect(transport.isClosed()).toBe(true));
    expect(events.some(event => event.type === 'error')).toBe(false);
    const write = vi.spyOn(transport, 'writeLine');
    await handle[stopMethod]!();
    expect(write).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'cancelled' });
  });

  it.each(['abort', 'requestGracefulStop'] as const)('retains %s cancellation when its write fails as the pipe disconnects', async (stopMethod) => {
    const { events, transport, handle } = await start(true);
    const write = vi.spyOn(transport, 'writeLine').mockImplementationOnce(async () => {
      fixture.child!.stdin!.emit('error', new Error('EPIPE'));
      throw new Error('fixture abort write EPIPE');
    });
    const stopping = handle[stopMethod]!();
    if (stopMethod === 'requestGracefulStop') {
      await expect(stopping).rejects.toThrow('fixture abort write EPIPE');
    } else {
      await stopping;
    }
    expect(write).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'cancelled' });
  });

  it('admits the next message after exhausted retry without agent_settled', async () => {
    const { events, transport, handle, nativeFrames } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
      { type: 'auto_retry_end', success: false, finalError: '429 预算超额' },
    ] }));
    await vi.waitFor(() => expect(events.some(event => event.type === 'error')).toBe(true));
    expect(handle.isTurnRunning?.()).toBe(false);
    expect(session!.isTurnRunning()).toBe(false);
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    expect(events.some(event => event.type === 'status' &&
      (event.data as { isRunning?: boolean }).isRunning === false)).toBe(true);

    const boundary = events.length;
    const writeLine = transport.writeLine.bind(transport);
    let releasePrompt!: () => void;
    const promptGate = new Promise<void>(resolve => { releasePrompt = resolve; });
    let promptPending = false;
    const write = vi.spyOn(transport, 'writeLine').mockImplementation(async line => {
      if (JSON.parse(line).type === 'prompt') {
        promptPending = true;
        await promptGate;
      }
      await writeLine(line);
    });
    const send = session!.send('Continue the same task after restoring quota');
    try {
      await vi.waitFor(() => expect(promptPending).toBe(true));
      await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
        { type: 'agent_settled' },
      ] }));
      await vi.waitFor(() => expect(nativeFrames).toContain('agent_settled'));
      expect(session!.isTurnRunning()).toBe(true);
      expect(events.slice(boundary).some(event => event.type === 'done' || event.type === 'error')).toBe(false);
    } finally {
      releasePrompt();
      await send;
      write.mockRestore();
    }
    await vi.waitFor(() => expect(events.slice(boundary).some(event => event.type === 'tool_use')).toBe(true));
    expect(session!.isTurnRunning()).toBe(true);
    expect(events.slice(boundary).some(event => event.type === 'done' || event.type === 'error')).toBe(false);
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(events.slice(boundary).some(event => event.type === 'done')).toBe(true));
    expect(events.slice(boundary).find(event => event.type === 'done')?.data).toMatchObject({
      status: 'completed', result: 'Build finished.',
    });
    expect(session!.isTurnRunning()).toBe(false);
  });

  it.each([
    ['failed', 'done'], ['cancelled', 'done'], ['cancelled', 'status'],
  ] as const)('keeps the %s turn tail on its generation when the user immediately sends again at %s', async (outcome, boundary) => {
    const { events, transport } = await start();
    let nextSend: ReturnType<Session['send']> | undefined;
    session!.onEvent(event => {
      const atBoundary = boundary === 'done'
        ? event.type === 'done' && (event.data as { status?: string }).status === outcome
        : event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning === false;
      if (atBoundary && !nextSend) {
        nextSend = session!.send('Continue after restoring quota');
        void nextSend.catch(() => {});
      }
    });
    if (outcome === 'cancelled') {
      await transport.writeLine(JSON.stringify({ type: 'fixture_retry_end_on_abort' }));
      await session!.abort();
    } else {
      await transport.writeLine(JSON.stringify({ type: 'fixture_frames', frames: [
        { type: 'auto_retry_end', success: false, finalError: '429 预算超额' },
      ] }));
    }
    await vi.waitFor(() => expect(nextSend).toBeDefined());
    await nextSend;
    const generation = session!.getTurnGeneration();
    const currentEvents = () => events.filter(event => event.sessionTurnGeneration === generation);
    await vi.waitFor(() => expect(currentEvents().some(event => event.type === 'tool_use')).toBe(true));
    expect(session!.isTurnRunning()).toBe(true);
    expect(currentEvents().some(event => event.type === 'done' || event.type === 'error' ||
      (event.type === 'status' && (event.data as { isRunning?: boolean }).isRunning === false))).toBe(false);
    await transport.writeLine(JSON.stringify({ type: 'fixture_finish' }));
    await vi.waitFor(() => expect(currentEvents().some(event => event.type === 'done')).toBe(true));
    expect(currentEvents().find(event => event.type === 'done')?.data).toMatchObject({ status: 'completed' });
  });

  it.each([false, true])('does not inherit the previous retry failure before a new prompt agent_start (Stop: %s)', async (stop) => {
    const { events, transport, nativeFrames, handle } = await start(true);
    await transport.writeLine(JSON.stringify({ type: 'fixture_retry_exhausted_then_next_prompt_eof' }));
    await vi.waitFor(() => expect(nativeFrames).toContain('agent_settled'));
    await vi.waitFor(() => expect(session!.isTurnRunning()).toBe(false));
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    const turnBoundary = events.length;
    await session!.send('Start a new fixture build');
    await vi.waitFor(() => expect(transport.isClosed()).toBe(true));
    expect(nativeFrames.filter(type => type === 'agent_start')).toHaveLength(1);
    const write = vi.spyOn(transport, 'writeLine');
    await expect(session!.steer('Do not replay this pending build')).rejects.toThrow(
      'Pi RPC unavailable before steer dispatch',
    );
    expect(write).not.toHaveBeenCalled();
    if (stop) await handle.abort();
    await vi.advanceTimersByTimeAsync(250);
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    const nextTurnEvents = events.slice(turnBoundary);
    if (stop) {
      expect(nextTurnEvents.some(event => event.type === 'error')).toBe(false);
      expect(nextTurnEvents.find(event => event.type === 'done')?.data).toMatchObject({ status: 'cancelled' });
    } else {
      expect(nextTurnEvents.filter(event => event.type === 'error')).toHaveLength(1);
      expect(nextTurnEvents.find(event => event.type === 'error')?.data).toMatchObject({ reason: 'pi-rpc-disconnected', isTerminal: true });
    }
    expect(nextTurnEvents.some(event => event.type === 'tool_result_full')).toBe(false);
  });

  it('does not replace exhausted native retry with a second RPC-loss error', async () => {
    const { events, transport } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_retry_exhausted_eof' }));
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.filter(event => event.type === 'error')).toHaveLength(1);
    expect(events.find(event => event.type === 'error')?.data).toMatchObject({ reason: 'pi-gateway-drop' });
  });

  it('keeps Stop cancelled when RPC disappears without a settled frame', async () => {
    const { events, transport } = await start();
    await transport.writeLine(JSON.stringify({ type: 'fixture_eof_on_abort' }));
    const write = vi.spyOn(transport, 'writeLine');
    await session!.abort();
    await vi.waitFor(() => expect(session!.getStatus()).toBe('closed'));
    expect(events.filter(event => event.type === 'done')).toHaveLength(1);
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'cancelled' });
    expect(events.some(event => event.type === 'error')).toBe(false);
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(['abort']);
  });

  it('honors Stop without issuing another prompt or reviving the tool', async () => {
    const { events, transport } = await start();
    const write = vi.spyOn(transport, 'writeLine');
    await session!.abort();
    await vi.waitFor(() => expect(events.some(event => event.type === 'done')).toBe(true));
    expect(events.find(event => event.type === 'done')?.data).toMatchObject({ status: 'cancelled' });
    expect(write.mock.calls.map(([line]) => JSON.parse(line).type)).toEqual(['abort']);
    expect(session!.isTurnRunning()).toBe(false);
  });
});
