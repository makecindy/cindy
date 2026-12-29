import { expect, it, vi } from 'vitest';
import { AccountTextPickerError, runAccountText, type AccountTextPorts } from '../pluginAccountText.js';
import { PluginLifecycleInvalidated } from '../pluginRetirement.js';
import { GHOST_FORM_DESCRIPTION_MAX_CHARS } from '../../../shared/ghostForm.js';

const input = { providerId: 'openai', model: 'gpt-5.5', prompt: 'hello' };
const fixture = (): AccountTextPorts => ({
  chinese: false,
  current: () => true,
  list: async () => ['first', 'second'].map(accountId => ({ accountId, identity: 'internal-' + accountId, label: 'masked' })),
  choose: async spec => {
    const field = spec.fields[0];
    if (field.type !== 'select') throw new Error('Expected a selection');
    return { outcome: 'submit', values: { account: field.options[1]!.value } };
  },
  generate: async (prompt, opts) => {
    expect(opts.evaluation).toMatchObject({ accountId: 'second', identity: 'internal-second' });
    expect(opts.agentKind).toBe('codex');
    opts.evaluation!.selected('second');
    expect(await opts.beforeDispatch!({ providerId: 'openai', model: 'gpt-5.5', agentKind: 'codex' })).toBe(true);
    await opts.onUsage!({ inputTokens: 7, outputTokens: 3 }, {});
    return { ok: true, providerId: 'openai', model: 'gpt-5.5', text: prompt, transport: 'codex-responses' };
  },
});

it('runs a single local OpenAI Codex request and returns an opaque receipt without identifiers', async () => {
  const result = await runAccountText(input, fixture());
  expect(result).toMatchObject({
    ok: true,
    text: 'hello',
    providerId: 'openai',
    model: 'gpt-5.5',
    usage: { inputTokens: 7, outputTokens: 3 },
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error('Expected success');
  expect(result.accountRef).toMatch(/^[0-9a-f-]{36}$/i);
  expect(result.accountLabel).toMatch(/^Account [0-9A-F]{8}$/);
  expect(result).not.toHaveProperty('reportedModel');
  expect(result).not.toHaveProperty('replies');
  expect(result).not.toHaveProperty('totalUsage');
  expect(JSON.stringify(result)).not.toMatch(/first|second|internal/);
});

it('rejects old prototype fields, invalid prompts, remote fields, and identifiers', async () => {
  const list = vi.fn(fixture().list);
  const generate = vi.fn(fixture().generate);
  const ports = { ...fixture(), list, generate };
  for (const extra of [
    { prompts: ['a'] },
    { action: 'inspect' },
    { action: 'pick' },
    { action: 'run' },
    { selection: 'tok-1' },
    { agentKind: 'codex' },
    { agentKind: 'pi' },
    { agentDeviceId: 'dev-1' },
    { deviceId: 'dev-1' },
    { remote: true },
    { accountId: 'acct-1' },
    { accountRef: 'ref-1' },
    { callId: '' },
    { callId: 123 },
    { callId: 'c'.repeat(129) },
    { prompt: '' },
    { prompt: '   ' },
    { prompt: 'x'.repeat(8193) },
    { prompt: ['a'] },
  ]) {
    expect(await runAccountText({ ...input, ...extra }, ports)).toMatchObject({
      ok: false,
      errorCode: 'INVALID_INPUT',
    });
  }
  expect(list).not.toHaveBeenCalled();
  expect(generate).not.toHaveBeenCalled();
});

it('returns an opaque stable alias without leaking email prefix, ordinal, real id, or plan', async () => {
  const list = vi.fn(async () => [
    { accountId: 'acct-raw-001', identity: 'alice.secret@example.com', label: '#1 · al•••et · plus' },
    { accountId: 'acct-raw-002', identity: 'bob.private@example.com', label: '#3 · bo•••te · pro' },
  ]);
  const seenSpecs: Parameters<AccountTextPorts['choose']>[0][] = [];
  const choose = vi.fn<AccountTextPorts['choose']>(async (spec, sig) => {
    seenSpecs.push(spec);
    expect(sig).toBeUndefined();
    const field = spec.fields[0];
    if (field.type !== 'select') throw new Error('Expected select');
    return { outcome: 'submit', values: { account: field.options[1]!.value } };
  });
  const basePorts: AccountTextPorts = {
    ...fixture(),
    scope: 'plugin-a',
    instanceKey: 'inst-1',
    providerLabel: () => 'OpenAI Subscription',
    list,
    choose,
    generate: async (prompt, opts) => {
      opts.evaluation!.selected('acct-raw-002');
      await opts.onUsage!({ inputTokens: 4, outputTokens: 2 }, {});
      return { ok: true, providerId: 'openai', model: 'm'.repeat(120), text: prompt, transport: 'codex-responses' };
    },
  };
  const longInput = { ...input, model: 'm'.repeat(120) };
  const first = await runAccountText(longInput, basePorts);
  const second = await runAccountText(longInput, basePorts);
  if (!first.ok || !second.ok) throw new Error('Expected ok');
  expect(first.accountLabel).toMatch(/^Account [0-9A-F]{8}$/);
  expect(first.accountLabel).toBe(second.accountLabel);
  expect(first.accountRef).not.toBe(second.accountRef);
  expect(first.accountLabel).not.toMatch(/bob|private|acct-raw|002|pro|#3|3\./i);
  expect(JSON.stringify(first)).not.toMatch(/bob|private|acct-raw|002|\bpro\b|#3/i);
  expect(seenSpecs[0]!.description!.length).toBeLessThanOrEqual(GHOST_FORM_DESCRIPTION_MAX_CHARS);
  expect(seenSpecs[0]!.description).not.toMatch(/test only|点击开始检测/i);
  const field = seenSpecs[0]!.fields[0];
  if (field.type !== 'select') throw new Error('Expected select');
  expect(field.options[1]!.label).toBe('2. bo•••te · pro');

  const otherScope = await runAccountText(longInput, { ...basePorts, scope: 'plugin-b' });
  const otherEpoch = await runAccountText(longInput, { ...basePorts, scopeEpoch: 'rev-2' });
  if (!otherScope.ok || !otherEpoch.ok) throw new Error('Expected ok');
  expect(otherScope.accountLabel).not.toBe(first.accountLabel);
  expect(otherEpoch.accountLabel).not.toBe(first.accountLabel);
});

it('discards result, usage, and reportedModel on SOURCE_MISMATCH or revocation', async () => {
  const generateMismatch = vi.fn<AccountTextPorts['generate']>(async (_prompt, opts) => {
    opts.evaluation!.selected('wrong-account');
    await opts.onUsage!({ inputTokens: 99 }, {});
    opts.onReportedModel!('gpt-wrong');
    return { ok: true, providerId: 'openai', model: 'gpt-5.5', text: 'secret-text', transport: 'codex-responses' };
  });
  const mismatched = await runAccountText(input, { ...fixture(), generate: generateMismatch });
  expect(mismatched).toMatchObject({ ok: false, errorCode: 'SOURCE_MISMATCH' });
  expect(mismatched).not.toHaveProperty('text');
  expect(mismatched).not.toHaveProperty('usage');
  expect(mismatched).not.toHaveProperty('reportedModel');
  expect(JSON.stringify(mismatched)).not.toMatch(/secret-text|99|gpt-wrong|wrong-account/);

  let active = true;
  const revoked = await runAccountText(input, {
    ...fixture(),
    current: () => active,
    generate: async (prompt, opts) => {
      const result = await fixture().generate(prompt, opts);
      active = false;
      return result;
    },
  });
  expect(revoked).toEqual({
    ok: false,
    errorCode: 'PERMISSION_DENIED',
    message: 'Account or plugin approval changed. Start a new request.',
  });
});

it('handles cancel, unsupported routes, lifecycle invalidation, picker failure, and list errors without dispatching', async () => {
  const generate = vi.fn(fixture().generate);
  expect(await runAccountText(input, { ...fixture(), generate, choose: async () => ({ outcome: 'cancel' }) }))
    .toMatchObject({ ok: false, errorCode: 'CANCELLED' });
  expect(await runAccountText(input, { ...fixture(), generate, list: async () => null }))
    .toMatchObject({ ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' });

  const controller = new AbortController();
  const seenSignals: Array<AbortSignal | undefined> = [];
  const abortedChoose = await runAccountText(input, {
    ...fixture(),
    signal: controller.signal,
    generate,
    choose: async (_spec, sig) => {
      seenSignals.push(sig);
      controller.abort();
      return { outcome: 'cancel' };
    },
  });
  expect(abortedChoose).toMatchObject({ ok: false, errorCode: 'CANCELLED' });
  expect(seenSignals[0]).toBe(controller.signal);

  expect(await runAccountText(input, {
    ...fixture(),
    generate,
    choose: async () => { throw new PluginLifecycleInvalidated(); },
  })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

  const noWindow = await runAccountText(input, {
    ...fixture(),
    generate,
    choose: async () => { throw new Error('no focused window'); },
  });
  expect(noWindow).toMatchObject({ ok: false, errorCode: 'UNAVAILABLE' });
  if (!noWindow.ok) expect(noWindow.message).toMatch(/No request was sent/);

  expect(await runAccountText(input, {
    ...fixture(),
    generate,
    choose: async () => { throw new AccountTextPickerError('BUSY', 'Another dialog is already open.'); },
  })).toEqual({ ok: false, errorCode: 'BUSY', message: 'Another dialog is already open.' });

  const busyAbort = new AbortController();
  expect(await runAccountText(input, {
    ...fixture(),
    signal: busyAbort.signal,
    generate,
    choose: async () => {
      busyAbort.abort();
      throw new AccountTextPickerError('BUSY', 'Another dialog is already open.');
    },
  })).toMatchObject({ ok: false, errorCode: 'CANCELLED' });

  let busyCurrent = true;
  expect(await runAccountText(input, {
    ...fixture(),
    current: () => busyCurrent,
    generate,
    choose: async () => {
      busyCurrent = false;
      throw new AccountTextPickerError('BUSY', 'Another dialog is already open.');
    },
  })).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });

  const listFailed = await runAccountText(input, {
    ...fixture(),
    generate,
    list: async () => { throw new Error('disk failure'); },
  });
  expect(listFailed).toMatchObject({ ok: false, errorCode: 'ACCOUNT_UNAVAILABLE' });
  if (!listFailed.ok) expect(listFailed.message).toMatch(/No request was sent/);
  expect(generate).not.toHaveBeenCalled();
});

it('accumulates retry usage, preserves reportedModel, and includes single-request billed usage on failure or cancel', async () => {
  const dispatching: boolean[] = [];
  const usageOnlyWithRouteFallback = await runAccountText(input, {
    ...fixture(),
    onDispatching: active => dispatching.push(active),
    generate: async (prompt, opts) => {
      opts.evaluation!.selected('second');
      await opts.onUsage!({ inputTokens: 6, outputTokens: 2 }, { model: 'gpt-5.5' });
      return { ok: true, providerId: 'openai', model: 'gpt-5.5', text: prompt, transport: 'codex-responses' };
    },
  });
  expect(usageOnlyWithRouteFallback).toMatchObject({
    ok: true,
    usage: { inputTokens: 6, outputTokens: 2 },
  });
  expect(usageOnlyWithRouteFallback).not.toHaveProperty('reportedModel');

  const succeeded = await runAccountText(input, {
    ...fixture(),
    onDispatching: active => dispatching.push(active),
    generate: async (prompt, opts) => {
      opts.evaluation!.selected('second');
      await opts.onUsage!({ inputTokens: 10, outputTokens: 3 }, { model: 'fallback-model' });
      await opts.onUsage!({ inputTokens: 5, outputTokens: 7 }, { model: 'gpt-5.5' });
      opts.onReportedModel!('gpt-5.5-2026-04-01');
      return { ok: true, providerId: 'openai', model: 'gpt-5.5', text: prompt, transport: 'codex-responses' };
    },
  });
  expect(dispatching).toEqual([true, false, true, false]);
  expect(succeeded).toMatchObject({
    ok: true,
    usage: { inputTokens: 15, outputTokens: 10 },
    reportedModel: 'gpt-5.5-2026-04-01',
  });

  const failed = await runAccountText(input, {
    ...fixture(),
    onDispatching: active => dispatching.push(active),
    generate: async (_prompt, opts) => {
      opts.evaluation!.selected('second');
      await opts.onUsage!({ inputTokens: 4, outputTokens: 1 }, {});
      opts.onReportedModel!('gpt-5.5-2026-04-01');
      return { ok: false, reason: 'all_candidates_failed', attempts: [] };
    },
  });
  expect(failed).toMatchObject({
    ok: false,
    errorCode: 'GENERATION_FAILED',
    usage: { inputTokens: 4, outputTokens: 1 },
    reportedModel: 'gpt-5.5-2026-04-01',
  });
  expect(failed).not.toHaveProperty('completedCount');
  expect(failed).not.toHaveProperty('attemptedCount');
  expect(failed).not.toHaveProperty('totalUsage');

  const controller = new AbortController();
  const cancelled = await runAccountText(input, {
    ...fixture(),
    signal: controller.signal,
    onDispatching: active => dispatching.push(active),
    generate: async (_prompt, opts) => {
      opts.evaluation!.selected('second');
      await opts.onUsage!({ inputTokens: 2 }, {});
      controller.abort();
      throw new Error('aborted');
    },
  });
  expect(cancelled).toMatchObject({
    ok: false,
    errorCode: 'CANCELLED',
    usage: { inputTokens: 2 },
  });
  expect(dispatching).toEqual([true, false, true, false, true, false, true, false]);
});

it('maps evaluation failure codes cleanly and filters conflicting duplicate or oversized account lists', async () => {
  for (const [code, expected, pattern] of [
    ['BUSY', 'BUSY', /busy/i],
    ['ACCOUNT_LIMITED', 'ACCOUNT_LIMITED', /quota limit/i],
    ['ACCOUNT_CHANGED', 'SOURCE_MISMATCH', /changed/i],
    ['COOLING', 'ACCOUNT_UNAVAILABLE', /cooling down/i],
    ['PAUSED', 'ACCOUNT_UNAVAILABLE', /paused/i],
    ['LOGIN_REQUIRED', 'ACCOUNT_UNAVAILABLE', /sign-in/i],
  ] as const) {
    const result = await runAccountText(input, {
      ...fixture(),
      generate: async (_prompt, opts) => {
        opts.onEvaluationFailure!(code);
        return { ok: false, reason: 'no_candidate', attempts: [] };
      },
    });
    expect(result).toMatchObject({ ok: false, errorCode: expected });
    if (!result.ok) expect(result.message).toMatch(pattern);
  }

  expect(await runAccountText(input, {
    ...fixture(),
    list: async () => [
      { accountId: 'dup', identity: 'id-a', label: 'a' },
      { accountId: 'dup', identity: 'id-b', label: 'b' },
    ],
  })).toMatchObject({ ok: false, errorCode: 'ACCOUNT_UNAVAILABLE' });

  expect(await runAccountText(input, {
    ...fixture(),
    list: async () => Array.from({ length: 51 }, (_, i) => ({ accountId: 'a' + i, identity: 'id-' + i, label: 'x' })),
  })).toMatchObject({ ok: false, errorCode: 'TOO_MANY_ACCOUNTS' });
});
