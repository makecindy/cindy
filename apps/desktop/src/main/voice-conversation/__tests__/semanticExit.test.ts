import { sharedTaskHostPeer } from '@cindy/device-link';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { UtilityTextRequestOptions } from '../../utility-model/oneShotCandidates.js';
import type { UtilityTextResult } from '../../../shared/utilityTextResult.js';

const h = vi.hoisted(() => ({
  enabled: true,
  query: vi.fn(),
  request: vi.fn<(prompt: string, opts: UtilityTextRequestOptions) => Promise<UtilityTextResult>>(),
  log: { info: vi.fn(), warn: vi.fn() },
}));
vi.mock('../semanticExitConfig.js', () => ({
  SEMANTIC_VOICE_EXIT_MAX_CHARACTERS: 512,
  get SEMANTIC_VOICE_EXIT_ENABLED() {
    return h.enabled;
  },
}));
vi.mock('../../localDb/client/current.js', () => ({ getDbClient: () => ({ queryOne: h.query }) }));
vi.mock('../../utility-model/oneShotCandidates.js', () => ({
  requestExplicitUtilityText: h.request,
}));
vi.mock('../../logger.js', () => ({ createLogger: () => h.log }));

import {
  classifyVoiceExit,
  isVoiceCompanionBindingValid,
  isVoiceSessionBindingValid,
  readVoiceCompanionBinding,
  readVoiceCompanionRoute,
  readVoiceSessionRoute,
} from '../semanticExit.js';

const row = {
  hiddenAt: null,
  botStatus: 'active',
  role: 'canonical',
  archivedAt: null,
  source: 'bot',
  providerId: 'chosen-provider',
  agentKind: 'codex',
  model: 'chosen-model',
};
const result = (text = 'EXIT'): UtilityTextResult => ({
  ok: true,
  text,
  providerId: 'chosen-provider',
  model: 'chosen-model',
  transport: 'codex-responses',
});
const input = () => ({
  callId: 'call',
  botId: 'bot',
  sessionId: 'canonical',
  text: '今天先聊到这里吧',
  signal: new AbortController().signal,
  isCurrent: () => true,
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.resetAllMocks();
  h.enabled = true;
  h.query.mockResolvedValue(row);
  h.request.mockResolvedValue(result());
});
afterEach(() => vi.useRealTimers());

describe('ephemeral semantic voice exit', () => {
  it('uses the exact companion route, only the current utterance, and no Agent/history context', async () => {
    const request = input();
    expect(await classifyVoiceExit(request)).toBe(true);
    expect(h.request).toHaveBeenCalledOnce();
    const [prompt, opts] = h.request.mock.calls[0]!;
    expect(prompt).toContain(JSON.stringify(request.text));
    expect(opts).toMatchObject({
      providerId: row.providerId,
      model: row.model,
      agentKind: 'codex',
      disableReasoning: true,
      timeoutMs: 2_000,
    });
    expect(opts).toMatchObject({ source: 'voice-exit', sessionId: 'canonical' });
    expect(opts).not.toHaveProperty('systemPrompt');
    expect(opts.beforeDispatch).toBeTypeOf('function');
    expect(JSON.stringify(h.log.info.mock.calls)).not.toContain(request.text);
    expect(h.query).toHaveBeenCalledWith(expect.any(String), ['bot', 'canonical']);
    expect(h.query.mock.calls[0]![0]).not.toMatch(/messages|memory|identity|INSERT|UPDATE|DELETE/i);
  });

  it.each([
    'CONTINUE',
    'maybe EXIT',
    'SUBMIT_THEN_EXIT because',
    '```SUBMIT_THEN_EXIT```',
    '```EXIT```',
    '',
    '{"exit":true}',
  ])('fails open on %j', async (text) => {
    h.request.mockResolvedValue(result(text));
    expect(await classifyVoiceExit(input())).toBe(false);
  });

  it('distinguishes submit-then-exit without extracting or rewriting the work request', async () => {
    const request = { ...input(), text: '帮我查资料，然后退出语音模式' };
    h.request.mockResolvedValue(result('SUBMIT_THEN_EXIT'));
    expect(await classifyVoiceExit(request)).toBe('submit_then_exit');
    const prompt = h.request.mock.calls[0]![0];
    expect(prompt).toContain(JSON.stringify(request.text));
    expect(prompt).toContain('Never return EXIT for an utterance containing work');
    expect(prompt).toContain('conditional on finishing the work');
    expect(JSON.stringify(h.log.info.mock.calls)).not.toContain(request.text);
  });

  it('disables all semantic work with the internal switch', async () => {
    h.enabled = false;
    expect(await classifyVoiceExit(input())).toBe(false);
    expect(h.query).not.toHaveBeenCalled();
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each(['', 'x'.repeat(513)])(
    'never truncates and classifies an incomplete utterance',
    async (text) => {
      expect(await classifyVoiceExit({ ...input(), text })).toBe(false);
      expect(h.request).not.toHaveBeenCalled();
    },
  );

  it.each([
    null,
    { ...row, providerId: null },
    { ...row, model: '' },
    { ...row, source: 'user' },
    { ...row, agentKind: 'unknown' },
    { ...row, remoteHostId: 'ssh' },
    { ...row, agentDeviceId: 'other-device' },
  ])('does not invent or substitute an unavailable route: %j', async (session) => {
    h.query.mockResolvedValue(session);
    expect(await classifyVoiceExit(input())).toBe(false);
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each(['cc', 'pi'])('keeps the selected %s harness', async (agentKind) => {
    h.query.mockResolvedValue({ ...row, agentKind });
    expect(await classifyVoiceExit(input())).toBe(true);
    expect(h.request.mock.calls[0]![1].agentKind).toBe(agentKind === 'cc' ? 'claude-code' : 'pi');
  });

  it('requires the companion binding for an active bot session', async () => {
    const taskRow = {
      providerId: row.providerId,
      agentKind: row.agentKind,
      model: row.model,
      source: 'desktop',
      status: 'active',
      hiddenAt: null,
      remoteHostId: null,
      agentDeviceId: null,
      orcaRole: null,
    };
    h.query.mockResolvedValue(taskRow);
    expect(await isVoiceSessionBindingValid('ordinary-task')).toBe(true);
    expect(await readVoiceSessionRoute('ordinary-task')).toMatchObject({ model: row.model });

    h.query.mockResolvedValue({ ...taskRow, source: 'bot' });
    expect(await isVoiceSessionBindingValid('canonical')).toBe(false);
    expect(await readVoiceSessionRoute('canonical')).toBeNull();
  });

  it.each([
    { change: {}, allowed: true },
    { change: { agentDeviceId: 'other-device' }, allowed: false },
    { change: { remoteHostId: 'ssh-host' }, allowed: false },
    { change: { orcaRole: 'worker' }, allowed: false },
    { change: { source: 'bot' }, allowed: false },
    { change: { source: 'shared' }, allowed: false },
    { change: { hiddenAt: 1 }, allowed: false },
    { change: { status: 'archived' }, allowed: false },
  ])('allows only eligible local realtime tasks with a provider share ($change)', async ({ change, allowed }) => {
    h.query.mockResolvedValue({
      ...row, source: 'desktop', status: 'active', agentDeviceId: 'share:received-model',
      orcaRole: null, remoteHostId: null, ...change,
    });
    expect(await isVoiceSessionBindingValid('task', true)).toBe(allowed);
    expect(await isVoiceSessionBindingValid('task')).toBe(false);
    expect(await readVoiceSessionRoute('task')).toBeNull();
  });

  it('routes speech to the model computer and keeps realtime classification local-only', async () => {
    h.query.mockResolvedValue({ ...row, agentDeviceId: 'other-device' });
    expect(await readVoiceCompanionBinding('bot', 'canonical', 'speech')).toEqual({
      providerId: row.providerId, model: row.model, agentKind: row.agentKind, agentDeviceId: 'other-device',
    });
    expect(await readVoiceCompanionBinding('bot', 'canonical')).toBe('realtime-only');
    expect(await readVoiceCompanionRoute('bot', 'canonical')).toBeNull();
    expect(await classifyVoiceExit(input())).toBe(false);
    expect(h.request).not.toHaveBeenCalled();
  });

  it.each([
    { agentDeviceId: 'share:received-model' },
    { agentDeviceId: sharedTaskHostPeer('shared-task', 'other-device') },
    { remoteHostId: 'ssh' },
    { archivedAt: 1 },
    { hiddenAt: 1 },
    { role: 'history' },
    { source: 'desktop' },
    { botStatus: 'archived' },
    { botStatus: 'deleting' },
    { providerId: ' ' },
    { model: '' },
  ])('rejects an ineligible remote companion: %j', async change => {
    h.query.mockResolvedValue({ ...row, agentDeviceId: 'other-device', ...change });
    expect(await readVoiceCompanionBinding('bot', 'canonical', 'speech')).toBeNull();
    expect(await readVoiceCompanionBinding('bot', 'canonical')).toBeNull();
    expect(await readVoiceCompanionRoute('bot', 'canonical')).toBeNull();
  });

  it('accepts local ACP companion bindings while keeping utility-text route null', async () => {
    h.query.mockResolvedValue({ ...row, agentKind: 'acp', providerId: 'plugin-engine:ag', model: '' });
    expect(await readVoiceCompanionRoute('bot', 'canonical')).toBeNull();
    expect(await isVoiceCompanionBindingValid('bot', 'canonical')).toBe(true);

    h.query.mockResolvedValue({ ...row, agentKind: 'acp', providerId: null, model: '' });
    expect(await isVoiceCompanionBindingValid('bot', 'canonical')).toBe(false);

    h.query.mockResolvedValue({ ...row, agentKind: 'acp', botStatus: 'archived' });
    expect(await isVoiceCompanionBindingValid('bot', 'canonical')).toBe(false);
  });

  it.each([
    { ...row, hiddenAt: 1 },
    { ...row, role: 'history' },
    { ...row, archivedAt: 1 },
    { ...row, botStatus: 'archived' },
    { ...row, botStatus: 'deleting' },
  ])('does not call a hidden/replaced companion: %j', async (metadata) => {
    h.query.mockResolvedValue(metadata);
    expect(await classifyVoiceExit(input())).toBe(false);
    expect(h.request).not.toHaveBeenCalled();
  });

  it('revalidates companion, route and call ownership before dispatch and after a result', async () => {
    let current = true;
    h.request.mockImplementation(async (_prompt, opts) => {
      h.query.mockResolvedValue({ ...row, model: 'new-model' });
      expect(
        await opts.beforeDispatch!({
          providerId: row.providerId,
          model: row.model,
          agentKind: 'codex',
        }),
      ).toBe(false);
      current = false;
      return result();
    });
    expect(await classifyVoiceExit({ ...input(), isCurrent: () => current })).toBe(false);
  });

  it('rejects a route changed while the result was in flight', async () => {
    h.request.mockImplementation(async () => {
      h.query.mockResolvedValue({ ...row, providerId: 'other-account' });
      return result();
    });
    expect(await classifyVoiceExit(input())).toBe(false);
  });

  it('bounds route/credential resolution and aborts without waiting for a late provider', async () => {
    let finish!: (value: UtilityTextResult) => void;
    h.request.mockImplementation(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const pending = classifyVoiceExit(input());
    const settled = vi.fn();
    void pending.then(settled);
    await vi.advanceTimersByTimeAsync(0);
    const signal = h.request.mock.calls[0]![1].signal!;
    await vi.advanceTimersByTimeAsync(1_999);
    expect(settled).not.toHaveBeenCalled();
    expect(signal.aborted).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    expect(await pending).toBe(false);
    expect(signal.aborted).toBe(true);
    expect(h.log.info).toHaveBeenCalledWith('semantic exit judged', {
      callId: 'call',
      outcome: 'timeout',
      elapsedMs: 2_000,
    });
    finish(result());
    await vi.advanceTimersByTimeAsync(0);
    expect(settled).toHaveBeenCalledExactlyOnceWith(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it('includes a stuck DB read in the two-second budget', async () => {
    h.query.mockImplementation(() => new Promise(() => {}));
    const pending = classifyVoiceExit(input());
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await pending).toBe(false);
    expect(h.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('ignores cancellation before/after starting a DB read', async () => {
    h.query.mockImplementation(() => new Promise(() => {}));
    const abort = new AbortController();
    const pending = classifyVoiceExit({ ...input(), signal: abort.signal });
    await vi.advanceTimersByTimeAsync(0);
    abort.abort();
    expect(await pending).toBe(false);
    expect(await classifyVoiceExit({ ...input(), signal: abort.signal })).toBe(false);
    expect(h.request).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it.each(['no_candidate', 'timeout', 'all_candidates_failed'] as const)(
    'continues on %s, without fallback',
    async (reason) => {
      h.request.mockResolvedValue({ ok: false, reason, attempts: [] });
      expect(await classifyVoiceExit(input())).toBe(false);
      expect(h.request).toHaveBeenCalledOnce();
    },
  );

  it('keeps errors and model output out of diagnostic logs', async () => {
    h.request.mockRejectedValue(new Error('private utterance / secret provider error'));
    expect(await classifyVoiceExit(input())).toBe(false);
    expect(JSON.stringify([h.log.info.mock.calls, h.log.warn.mock.calls])).not.toContain(
      'private utterance',
    );
  });
});
