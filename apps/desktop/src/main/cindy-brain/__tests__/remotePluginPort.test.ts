import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { InstalledGhost } from '../../../shared/ghost.js';
import { plugin, setupRemotePlugin as setup } from './remotePluginHarness.js';

beforeEach(() => { vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'performance', 'Date'] }); });
afterEach(() => { vi.useRealTimers(); });

const settle = () => new Promise<void>(resolve => setImmediate(resolve));
describe('remote usage delivery', () => {
  it('delivers only reported token counts to an approved subscriber', async () => {
    const env = setup();
    env.port.usage('task', 'codex', { inputTokens: 5, outputTokens: 0, cacheReadTokens: Number.NaN, prompt: 'private' } as never);
    await settle();
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.envelope).toMatchObject({ name: 'did-remote-usage', topic: 'turn' });
    expect(env.sent[0]!.envelope.data).toEqual({ sessionId: 'task', agent: 'codex', usage: { inputTokens: 5, outputTokens: 0 } });
    env.port.usage('task', 'codex', {});
    await settle();
    expect(env.sent).toHaveLength(1);
  });

  it.each([
    ['an existing plugin without the declaration', plugin('reviewer', null, null)],
    ['a declaration stored before it could be approved', plugin('reviewer', null)],
    ['an approval for tool calls only', plugin('reviewer', ['tool-approval'])],
    ['a disabled plugin', { ...plugin('reviewer'), enabled: false }],
    ['an invalid installation approval', { ...plugin('reviewer'), approval: { state: 'invalid' } } as InstalledGhost],
  ])('sends nothing to %s', async (_name, installed) => {
    const env = setup({ plugins: [installed] });
    env.port.usage('task', 'codex', { inputTokens: 1 });
    await settle();
    expect(env.sent).toEqual([]);
  });

  it('does not reach tasks that turn subscribers cannot see, and stops after an account change', async () => {
    const hidden = setup({ eligible: async () => false });
    hidden.port.usage('task', 'codex', { inputTokens: 1 });
    await settle();
    expect(hidden.eligible).toHaveBeenCalledOnce();
    expect(hidden.sent).toEqual([]);
    const switched: ReturnType<typeof setup> = setup({ eligible: async () => { switched.state.owner = 2; return true; } });
    switched.port.usage('task', 'codex', { inputTokens: 1 });
    await settle();
    expect(switched.sent).toEqual([]);
  });

  it('drops buffered usage when the remote approval is withdrawn before the plugin wakes', async () => {
    const env = setup({ asleep: true });
    env.port.usage('task', 'codex', { inputTokens: 1 });
    await settle();
    expect(env.wake).toHaveBeenCalledOnce();
    env.state.plugins = [plugin('reviewer', ['tool-approval'])];
    env.finishWake();
    await settle();
    expect(env.sent).toEqual([]);
  });
});

describe('remote tool approval review', () => {
  it('shares only the tool name and identifiers, and lets an allowed call continue to the user', async () => {
    const env = setup({ reply: () => ({ action: 'allow' }) });
    await expect(env.review()).resolves.toBe('continue');
    expect(env.sent).toHaveLength(1);
    expect(env.sent[0]!.envelope).toMatchObject({ name: 'will-tool-call' });
    expect(env.sent[0]!.envelope.data).toEqual({
      sessionId: 'task', remoteApproval: true, phase: 'call', agent: 'codex', toolName: 'shell', requestId: 'request-1',
    });
  });

  it.each([
    ['block', { action: 'block', reason: 'no' }, 'deny'],
    ['a tool denial', { action: 'tool', tool: { decision: 'deny', reason: 'no' } }, 'deny'],
    ['a request to ask', { action: 'tool', tool: { decision: 'ask' } }, 'continue'],
  ] as const)('maps %s without granting anything', async (_name, reply, outcome) => {
    const env = setup({ reply: () => reply, onFailure: 'allow' });
    await expect(env.review()).resolves.toBe(outcome);
    expect(env.applied).toHaveBeenCalledTimes(outcome === 'deny' ? 1 : 0);
  });

  it.each([['allow', 'continue'], ['block', 'deny']] as const)(
    'never applies a changed call and follows the %s failure choice', async (onFailure, outcome) => {
      for (const tool of [{ input: { command: 'other' } }, { result: 'made up' }, { additionalContext: 'note' }]) {
        const env = setup({ onFailure, reply: () => ({ action: 'tool', tool }) });
        await expect(env.review()).resolves.toBe(outcome);
        expect(env.applied).not.toHaveBeenCalled();
      }
    });

  it.each([
    ['no remote declaration', plugin('reviewer', null, null)],
    ['no recorded remote approval', plugin('reviewer', null)],
    ['approval for usage only', plugin('reviewer', ['usage'])],
  ])('does not contact or wake a selected plugin with %s', async (_name, installed) => {
    const env = setup({ plugins: [installed], asleep: true, reply: () => ({ action: 'block' }) });
    await expect(env.review()).resolves.toBe('continue');
    expect(env.wake).not.toHaveBeenCalled();
    expect(env.sent).toEqual([]);
  });

  it('asks nobody when the task selected no tool plugin', async () => {
    const env = setup({ selected: [], reply: () => ({ action: 'block' }) });
    await expect(env.review()).resolves.toBe('continue');
    expect(env.sent).toEqual([]);
  });

  it('asks selected plugins in order and stops at the first denial', async () => {
    const env = setup({ plugins: [plugin('first'), plugin('second'), plugin('third')], selected: ['first', 'second', 'third'],
      reply: (_envelope, id) => ({ action: id === 'second' ? 'block' : 'allow' }) });
    await expect(env.review()).resolves.toBe('deny');
    expect(env.sent.map(item => item.id)).toEqual(['first', 'second']);
  });

  it.each(['disabled', 'revoked', 'deselected', 'account'] as const)('ignores a denial once the plugin is %s', async change => {
    const env: ReturnType<typeof setup> = setup({ reply: () => {
      if (change === 'disabled') env.state.plugins = [{ ...plugin('reviewer'), enabled: false }];
      if (change === 'revoked') env.state.plugins = [plugin('reviewer', ['usage'])];
      if (change === 'deselected') env.state.settings = {};
      if (change === 'account') env.state.owner = 2;
      return { action: 'block' };
    } });
    await expect(env.review()).resolves.toBe('continue');
  });

  it('hands an unanswered review back to the user after one second', async () => {
    const env = setup();
    const outcome = vi.fn();
    void env.review().then(outcome);
    await settle();
    await vi.advanceTimersByTimeAsync(999);
    expect(outcome).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(outcome).toHaveBeenCalledWith('continue');
  });

  it('releases a cancelled review at once without counting it against the plugin', async () => {
    const env = setup({ reply: envelope => (envelope.data as { requestId: string }).requestId === 'last' ? { action: 'block' } : undefined });
    for (let index = 0; index < 4; index += 1) {
      const abort = new AbortController();
      const outcome = env.port.review('task', 'codex', 'shell', `cancelled-${index}`, abort.signal);
      await settle();
      abort.abort();
      await expect(outcome).resolves.toBe('continue');
    }
    expect(vi.getTimerCount()).toBe(0);
    await expect(env.port.review('task', 'codex', 'shell', 'last', new AbortController().signal)).resolves.toBe('deny');
    expect(env.sent).toHaveLength(5);
  });

  it.each(['revoked', 'deselected', 'reinstalled', 'disabled'])('does not deliver an approval when %s during wake', async change => {
    const env = setup({ asleep: true, reply: () => ({ action: 'block' }) });
    const outcome = env.review();
    await settle();
    expect(env.wake).toHaveBeenCalledOnce();
    if (change === 'revoked') env.state.plugins = [plugin('reviewer', ['usage'])];
    if (change === 'deselected') env.state.settings = {};
    if (change === 'reinstalled') env.state.plugins[0]!.approval = { state: 'approved', revision: 'r2' };
    if (change === 'disabled') env.state.plugins[0]!.enabled = false;
    env.finishWake();
    await expect(outcome).resolves.toBe('continue');
    expect(env.sent).toEqual([]);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('does not start a review that was cancelled first', async () => {
    const env = setup({ reply: () => ({ action: 'block' }) });
    env.abort.abort();
    await expect(env.review()).resolves.toBe('continue');
    expect(env.sent).toEqual([]);
  });
});
