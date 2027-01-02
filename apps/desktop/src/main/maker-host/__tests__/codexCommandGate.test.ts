import { afterEach, describe, expect, it, onTestFinished, vi } from 'vitest';

import { createCodexCommandGate } from '../codex-command-gate';
import { createCommandConcurrencyGate } from '../command-concurrency-gate';

const log = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };

describe('codex command gate endpoint', () => {
  let close: (() => void) | undefined;
  afterEach(() => { close?.(); });

  async function setup(startConfirmationMs?: number) {
    const gate = createCommandConcurrencyGate({ readMaxConcurrent: () => 1, log });
    const adapter = createCodexCommandGate({ gate: () => gate, log, platform: 'darwin', startConfirmationMs });
    close = adapter.close;
    const binding = (await adapter.bindAppServer())!;
    const url = /http:\/\/127\.0\.0\.1:\d+\/command/.exec(binding.extraArgs.join(' '))![0];
    const post = (id: string, command: string, token = Object.values(binding.env)[0]) => fetch(url, {
      method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify({ tool_use_id: id, tool_input: { command } }),
    });
    return { gate, adapter, binding, post };
  }

  it('rejects callers without the token and keeps the token out of the arguments', async () => {
    const { gate, binding, post } = await setup();
    expect((await post('a', 'cargo test', 'wrong')).status).toBe(403);
    expect(gate.snapshot().running).toBe(0);
    expect(binding.extraArgs.join(' ')).not.toContain(Object.values(binding.env)[0]);
  });

  it('answers light commands at once and lets malformed requests through', async () => {
    const { gate, post } = await setup();
    await post('a', 'cargo test');
    expect(await (await post('b', 'ls')).text()).toBe('{}');
    expect(gate.snapshot()).toEqual({ running: 1, queued: 0 });
    const { gate: other, binding } = await setup();
    const url = /http:\/\/127\.0\.0\.1:\d+\/command/.exec(binding.extraArgs.join(' '))![0];
    const response = await fetch(url, { method: 'POST', headers: { authorization: `Bearer ${Object.values(binding.env)[0]}` }, body: 'not json' });
    expect([response.status, await response.text()]).toEqual([200, '{}']);
    expect(other.snapshot().running).toBe(0);
  });

  it('gives the slot back when an admitted command never starts', async () => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    onTestFinished(() => { vi.useRealTimers(); });
    const { gate, binding, post } = await setup(50);
    await post('started', 'cargo test');
    binding.commandStarted('started');
    await vi.advanceTimersByTimeAsync(120);
    expect(gate.snapshot().running).toBe(1);
    binding.commandEnded('started');
    await post('blocked', 'cargo test');
    expect(gate.snapshot().running).toBe(1);
    await vi.advanceTimersByTimeAsync(50);
    expect(gate.snapshot().running).toBe(0);
  });

  it('frees everything of an app-server that exits', async () => {
    const { gate, adapter, binding, post } = await setup();
    const other = (await adapter.bindAppServer())!;
    await post('a', 'cargo test');
    other.releaseAll('exited');
    expect(gate.snapshot().running).toBe(1);
    binding.releaseAll('exited');
    expect(gate.snapshot().running).toBe(0);
  });

  it('forgets an app-server that is retired', async () => {
    const { gate, binding, post } = await setup();
    await post('a', 'cargo test');
    binding.dispose();
    expect(gate.snapshot().running).toBe(0);
    expect((await post('b', 'cargo test')).status).toBe(403);
    expect(gate.snapshot().running).toBe(0);
  });

  it('is left out on Windows', async () => {
    const adapter = createCodexCommandGate({ gate: () => { throw new Error('unused'); }, log, platform: 'win32' });
    await expect(adapter.bindAppServer()).resolves.toBeUndefined();
  });
});
