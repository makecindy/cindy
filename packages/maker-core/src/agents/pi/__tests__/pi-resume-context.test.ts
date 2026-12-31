import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const knobs = vi.hoisted(() => ({
  onEvent: undefined as undefined | ((event: unknown) => void),
}));

vi.mock('../transport.js', () => ({
  createPiStdioTransport: (opts: { onProcessSpawned?: (pid: number) => void | (() => void) }) => {
    opts.onProcessSpawned?.(1234);
    return {
      writeLine: async () => {},
      onLine: () => () => {},
      onStderr: () => () => {},
      onClose: () => () => {},
      close: async () => {},
      pid: 1234,
      isClosed: () => false,
    };
  },
  attachJsonlReader: () => {},
}));

vi.mock('../rpc-client.js', () => ({
  PiRpcProcess: class {
    isClosed = false;
    constructor(opts: { onEvent: (event: unknown) => void }) {
      knobs.onEvent = opts.onEvent;
    }
    async request(cmd: { type: string }): Promise<{ success: boolean; data?: unknown; error?: string }> {
      if (cmd.type === 'get_state') {
        return { success: true, data: { sessionFile: '/mock/s.jsonl', model: { contextWindow: 200000 } } };
      }
      if (cmd.type === 'prompt' || cmd.type === 'steer' || cmd.type === 'abort') {
        return { success: true, data: {} };
      }
      if (cmd.type === 'get_commands') return { success: true, data: { commands: [] } };
      if (cmd.type === 'get_tree') return { success: true, data: { leafId: 'leaf', tree: [] } };
      return { success: true, data: { entries: [] } };
    }
    send(): void {}
    async close(): Promise<void> {
      this.isClosed = true;
    }
  },
}));

import { PiAgent } from '../index.js';
import type { AgentDeps, AgentSessionHandle } from '../../base-agent.js';
import type { AgentEvent } from '../../../types/events.js';
import type { Logger } from '../../../interfaces/logger.js';

const noopLogger: Logger = {
  trace: () => {}, debug: () => {}, info: () => {}, warn: () => {}, error: () => {}, fatal: () => {},
  child: () => noopLogger,
};

describe('Pi resumed session context', () => {
  let agentHome = '';
  let cwd = '';

  beforeEach(() => {
    agentHome = mkdtempSync(path.join(tmpdir(), 'pi-resume-home-'));
    cwd = mkdtempSync(path.join(tmpdir(), 'pi-resume-cwd-'));
  });

  afterEach(() => {
    rmSync(agentHome, { recursive: true, force: true });
    rmSync(cwd, { recursive: true, force: true });
  });

  async function startResumedSession(): Promise<{
    handle: AgentSessionHandle;
    events: AgentEvent[];
    nextDone: () => Promise<AgentEvent>;
  }> {
    const resumePath = path.join(cwd, 'resumed.jsonl');
    writeFileSync(resumePath, '');
    const deps: AgentDeps = {
      auth: {
        getState: async () => ({ authenticated: true, identity: 't', authSource: 'api-key' as const }),
        triggerLogin: async () => ({ authenticated: true }),
        logout: async () => {},
        getAuthEnv: async () => ({}),
      },
      runtimeConfig: { endpoint: 'http://127.0.0.1:9' },
      binaryPath: path.join(agentHome, 'pi'),
      logger: noopLogger,
      capabilityAdditions: {
        availableModels: [{ id: 'm', displayName: 'M', contextWindow: 200_000, efforts: [], defaultEffort: null }],
      },
      resolvePiGatewayModelApi: () => 'openai-responses',
      resolvePiAgentHome: () => agentHome,
    };
    const handle = await new PiAgent(deps).startSession({
      sessionId: 's1',
      workingDir: cwd,
      model: 'm',
      providerId: 'xd',
      resumeSessionId: resumePath,
    });
    const events: AgentEvent[] = [];
    const waiters: Array<(event: AgentEvent) => void> = [];
    void (async () => {
      for await (const event of handle.events()) {
        events.push(event);
        for (const waiter of waiters.splice(0)) waiter(event);
      }
    })();
    const nextDone = () => new Promise<AgentEvent>((resolve) => {
      const existing = events.find(event => event.type === 'status'
        && (event.data as { status?: string }).status === 'Done'
        && (event.data as { isRunning?: boolean }).isRunning === false);
      if (existing) {
        resolve(existing);
        return;
      }
      const check = (event: AgentEvent) => {
        if (event.type === 'status'
          && (event.data as { status?: string }).status === 'Done'
          && (event.data as { isRunning?: boolean }).isRunning === false) resolve(event);
        else waiters.push(check);
      };
      waiters.push(check);
    });
    return { handle, events, nextDone };
  }

  it('does not report zero context when a resumed session stops before usage', async () => {
    const { handle, nextDone } = await startResumedSession();
    try {
      await handle.send({ type: 'user', content: 'hello' });
      knobs.onEvent?.({ type: 'agent_start' });
      await handle.abort();
      knobs.onEvent?.({ type: 'agent_end' });
      knobs.onEvent?.({ type: 'agent_settled' });
      const done = await nextDone();
      expect(done.data).toMatchObject({ status: 'Done', isRunning: false, contextWindow: 200_000 });
      expect(done.data).not.toHaveProperty('contextTokens');
    } finally {
      await handle.close();
    }
  });

  it('still reports measured context after a resumed turn completes with usage', async () => {
    const { handle, nextDone } = await startResumedSession();
    try {
      await handle.send({ type: 'user', content: 'hello' });
      knobs.onEvent?.({ type: 'agent_start' });
      knobs.onEvent?.({
        type: 'message_end',
        message: {
          role: 'assistant',
          content: [{ type: 'text', text: 'done' }],
          stopReason: 'stop',
          model: 'm',
          usage: { input: 300_000, output: 12, cacheRead: 20_000, cacheWrite: 0 },
        },
      });
      knobs.onEvent?.({ type: 'agent_end' });
      knobs.onEvent?.({ type: 'agent_settled' });
      const done = await nextDone();
      expect(done.data).toMatchObject({
        status: 'Done', isRunning: false, contextTokens: 320_000, contextWindow: 200_000,
      });
    } finally {
      await handle.close();
    }
  });
});
