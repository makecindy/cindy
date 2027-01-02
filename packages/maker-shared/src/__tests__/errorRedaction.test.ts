import fc from 'fast-check';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  redactSensitiveText,
  redactSensitiveTextDeep,
  parseAgentErrorCode,
  localizeSubscriptionAccountError,
  isAccountUsageLimitReachedText,
  matchesDeterministicUsageExhaustionText,
  ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE,
  isAcpPluginUpdateInterruption,
  isAcpTransientExecutorStepErrorMessage,
} from '../errorRedaction';

it('does not infer update presentation from exit reason, exit code or loosely matching text', () => {
  expect(isAcpPluginUpdateInterruption(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, 'acp-agent-exited')).toBe(true);
  expect(isAcpPluginUpdateInterruption('exit 0', 'acp-agent-exited')).toBe(false);
  expect(isAcpPluginUpdateInterruption(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, 'acp-error')).toBe(false);
  expect(isAcpPluginUpdateInterruption('upstream: ' + ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, 'acp-agent-exited')).toBe(false);
  for (const code of ['LAZY_CREATE_FAILED', 'REHYDRATE_FAILED']) {
    expect(isAcpPluginUpdateInterruption(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, code)).toBe(true);
    expect(isAcpPluginUpdateInterruption(`${code}: ${ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE}`)).toBe(true);
    expect(isAcpPluginUpdateInterruption(`${code}: ${ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE}`, code)).toBe(true);
    expect(isAcpPluginUpdateInterruption(`${code}: ${ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE}`, 'acp-error')).toBe(false);
    expect(isAcpPluginUpdateInterruption(`${code}: exit 0`)).toBe(false);
  }
  expect(isAcpPluginUpdateInterruption(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE)).toBe(false);
  expect(isAcpPluginUpdateInterruption(`upstream: LAZY_CREATE_FAILED: ${ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE}`)).toBe(false);
});

it('matches only the Antigravity missing tool-step executor error signature', () => {
  const realError =
    'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_UNSPECIFIED';
  expect(isAcpTransientExecutorStepErrorMessage(realError, 'acp-request-failed')).toBe(true);
  expect(isAcpTransientExecutorStepErrorMessage(realError)).toBe(true);
  expect(isAcpTransientExecutorStepErrorMessage(realError, '')).toBe(true);
  expect(isAcpTransientExecutorStepErrorMessage(realError, 'turn-failed')).toBe(false);
  expect(
    isAcpTransientExecutorStepErrorMessage(
      'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 0, got CORTEX_STEP_TYPE_UNSPECIFIED',
      'acp-request-failed',
    ),
  ).toBe(true);
  expect(
    isAcpTransientExecutorStepErrorMessage(
      'ACP session/prompt failed (-32603): agent executor error: expected tool step at index 250, got CORTEX_STEP_TYPE_RUN_COMMAND',
      'acp-request-failed',
    ),
  ).toBe(false);
  expect(
    isAcpTransientExecutorStepErrorMessage(
      'ACP session/prompt failed (-32603): agent executor error: something else',
      'acp-request-failed',
    ),
  ).toBe(false);
});

it('recognizes only the registered quota handoff code, including host error wrappers', () => {
  for (const prefix of ['', '[IPC_ERROR] LAZY_CREATE_FAILED: ']) {
    expect(parseAgentErrorCode(`${prefix}[AUTO_REVIEW_UNAVAILABLE_QUOTA] safe fallback`))
      .toEqual({ code: 'AUTO_REVIEW_UNAVAILABLE_QUOTA', fallback: 'safe fallback' });
  }
  expect(parseAgentErrorCode('[AUTO_REVIEW_UNAVAILABLE_UNKNOWN] diagnostic')).toBeNull();
});

it.each(['API Error: 403 ', 'Failed to authenticate. API Error: 403 '])('names the unavailable task account when Claude Code reports it as "%s…"', wrapper => {
  const message = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The subscription account this task uses is unavailable';
  expect(localizeSubscriptionAccountError(wrapper + message, key => key)).toBe('chat.subscriptionAccountError.unavailable');
  expect(localizeSubscriptionAccountError(`${wrapper}the log said ${message}`, key => key)).toBeNull();
});

describe('provider group member cooling diagnostic localization', () => {
  beforeEach(() => { vi.spyOn(Date, 'now').mockReturnValue(1_899_999_999_000); });
  afterEach(() => { vi.restoreAllMocks(); });

  const translate = (key: string, options?: { resetAt: string; model?: string }) =>
    [key, options?.model, options?.resetAt].filter(Boolean).join('|');

  it.each(['', 'LAZY_CREATE_FAILED: ', 'REHYDRATE_FAILED: ', "Error invoking remote method 'send': Error: [IPC_ERROR] LAZY_CREATE_FAILED: "])(
    'formats model and viewer-local cooldown end time through %s without misclassifying as pool exhaustion',
    (prefix) => {
      const resetAtMs = 1_900_000_000_000;
      const raw = `${prefix}[REMOTE_AGENT_GROUP_COOLING] provider group members for this model are cooling down\nmodel=claude-fable-5-2\nresetAtMs=${resetAtMs}`;
      const expectedTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(resetAtMs));
      expect(parseAgentErrorCode(raw)?.code).toBe('REMOTE_AGENT_GROUP_COOLING');
      expect(localizeSubscriptionAccountError(raw, translate, 'zh-CN')).toBe(
        `chat.subscriptionAccountError.providerGroupModelCoolingUntil|claude-fable-5-2|${expectedTime}`,
      );
      expect(localizeSubscriptionAccountError(raw, translate, 'zh-Hans-x-lzh')).toBe(
        `chat.subscriptionAccountError.providerGroupModelCoolingUntil|claude-fable-5-2|${new Intl.DateTimeFormat('zh-Hans', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(resetAtMs))}`,
      );
      expect(isAccountUsageLimitReachedText(raw)).toBe(false);
      expect(matchesDeterministicUsageExhaustionText(raw)).toBe(false);
    },
  );

  it('falls back cleanly when reset time or model metadata is absent or expired and fills {{model}} for resetAt-only translators', () => {
    const resetAtMs = 1_900_000_000_000;
    const expectedTime = new Intl.DateTimeFormat('en', { dateStyle: 'medium', timeStyle: 'short' }).format(new Date(resetAtMs));
    const resetOnlyTranslator = (key: string, options?: { resetAt: string }) => {
      const templates: Record<string, string> = {
        'chat.subscriptionAccountError.providerGroupModelCoolingUntil': 'Model {{model}} cooling until {{resetAt}}',
        'chat.subscriptionAccountError.providerGroupModelCooling': 'Model {{model}} cooling',
      };
      const raw = templates[key] ?? key;
      return options?.resetAt ? raw.replaceAll('{{resetAt}}', () => options.resetAt) : raw;
    };

    expect(
      localizeSubscriptionAccountError(
        `[REMOTE_AGENT_GROUP_COOLING] cooling\nmodel=claude-fable-5-2\nresetAtMs=${resetAtMs}`,
        resetOnlyTranslator,
        'en',
      ),
    ).toBe(`Model claude-fable-5-2 cooling until ${expectedTime}`);

    expect(
      localizeSubscriptionAccountError(
        '[REMOTE_AGENT_GROUP_COOLING] cooling\nmodel=claude-fable-5-2\nresetAtMs=100',
        resetOnlyTranslator,
        'en',
      ),
    ).toBe('Model claude-fable-5-2 cooling');

    expect(
      localizeSubscriptionAccountError(
        `[REMOTE_AGENT_GROUP_COOLING] cooling\nresetAtMs=${resetAtMs}`,
        translate,
        'en',
      ),
    ).toBe(`chat.subscriptionAccountError.providerGroupCoolingUntil|${expectedTime}`);

    expect(
      localizeSubscriptionAccountError('[REMOTE_AGENT_GROUP_COOLING] cooling', translate, 'en'),
    ).toBe('chat.subscriptionAccountError.providerGroupCooling');
  });
});

describe('redactSensitiveTextDeep', () => {
  it('masks credentials in nested objects and arrays', () => {
    const input = {
      message: 'POST failed',
      sdkError: { output: 'api_key=sk-live-secretvalue123' },
      reason: ['upstream said api_key=sk-live-secretvalue123'],
    };

    const output = redactSensitiveTextDeep(input) as {
      message: string;
      sdkError: { output: string };
      reason: string[];
    };

    expect(output.sdkError.output).toContain('[REDACTED');
    expect(output.sdkError.output).not.toContain('sk-live-secretvalue123');
    expect(output.reason[0]).toContain('[REDACTED');
    expect(output.reason[0]).not.toContain('sk-live-secretvalue123');
    expect(output.message).toBe('POST failed');
  });

  it('preserves keys and the shape of every non-string leaf', () => {
    const input = {
      status: 401,
      retriable: false,
      upstream: null,
      missing: undefined,
      attempts: [1, 2],
      note: 'token=sk-ant-secretvalue123',
    };

    const output = redactSensitiveTextDeep(input) as Record<string, unknown>;

    expect(Object.keys(output).sort()).toEqual(
      ['attempts', 'missing', 'note', 'retriable', 'status', 'upstream'].sort(),
    );
    expect(output.status).toBe(401);
    expect(output.retriable).toBe(false);
    expect(output.upstream).toBeNull();
    expect(output.missing).toBeUndefined();
    expect(output.attempts).toEqual([1, 2]);
    expect(output.note).toContain('[REDACTED');
  });

  it('does not mutate the input', () => {
    const input = { reason: 'api_key=sk-live-secretvalue123' };
    const snapshot = JSON.parse(JSON.stringify(input));

    redactSensitiveTextDeep(input);

    expect(input).toEqual(snapshot);
  });

  it('is idempotent so a second exit pass cannot grow the placeholder', () => {
    const input = { reason: 'aigw:user-42 jwt token=sk-live-secretvalue123' };

    const once = redactSensitiveTextDeep(input) as { reason: string };
    const twice = redactSensitiveTextDeep(once) as { reason: string };

    expect(twice.reason).toBe(once.reason);
    expect(twice.reason).toContain('[REDACTED');
    expect(twice.reason).toContain('aigw:[REDACTED]');
  });

  it('returns string, number, boolean, null and undefined leaves unchanged', () => {
    expect(redactSensitiveTextDeep('plain')).toBe('plain');
    expect(redactSensitiveTextDeep(7)).toBe(7);
    expect(redactSensitiveTextDeep(false)).toBe(false);
    expect(redactSensitiveTextDeep(null)).toBeNull();
    expect(redactSensitiveTextDeep(undefined)).toBeUndefined();
  });

  it('masks every element of a top-level array', () => {
    const output = redactSensitiveTextDeep([
      'api_key=sk-live-secretvalue123',
      'clean',
      { nested: 'api_key=sk-live-secretvalue123' },
    ]) as [string, string, { nested: string }];

    expect(output[0]).toContain('[REDACTED');
    expect(output[1]).toBe('clean');
    expect(output[2].nested).toContain('[REDACTED');
  });

  it('keeps the flat helper consistent with a single deep pass', () => {
    const line = 'Authorization: Bearer abcdef123456 and api_key=sk-live-secretvalue123';

    expect(redactSensitiveTextDeep(line)).toBe(redactSensitiveText(line));
  });
});

describe('properties from fix history', () => {
  const alnum = fc
    .array(fc.constantFrom(...'abcdefXYZ0123456789'.split('')), { minLength: 8, maxLength: 24 })
    .map((chars) => chars.join(''));
  const secret = fc.oneof(
    alnum.map((v) => ({ value: `sk-${v}`, text: `request failed with sk-${v}` })),
    alnum.map((v) => ({ value: v, text: `Authorization: Bearer ${v}` })),
    fc.tuple(fc.constantFrom('api_key', 'access_token', 'password', 'client_secret', 'token', 'x-api-key'), alnum)
      .map(([field, v]) => ({ value: v, text: `${field}=${v}` })),
    fc.tuple(fc.constantFrom('api_key', 'access_token', 'password'), alnum)
      .map(([field, v]) => ({ value: v, text: `{"${field}": "${v}"}` })),
    alnum.map((v) => ({ value: v, text: `https://x.test/v1?api_key=${v}&q=1` })),
    alnum.map((v) => ({ value: `aigw:${v}`, text: `quota exceeded for principal aigw:${v}` })),
  );
  const filler = fc.constantFrom('', ' ', '\n', 'error: ', '(', ')', ',', ';', '"', "'");

  it('removes every generated credential, wherever it sits, and is idempotent', () => {
    fc.assert(
      fc.property(filler, secret, filler, (before, { value, text }, after) => {
        const once = redactSensitiveText(before + text + after);
        expect(once).not.toContain(value);
        expect(redactSensitiveText(once)).toBe(once);
      }),
      { seed: 20261250, numRuns: 500 },
    );
  });

  it('deep redaction keeps the shape and non-string leaves and leaks no nested credential', () => {
    const leaf = fc.oneof(secret, fc.integer(), fc.boolean(), fc.constant(null));
    const tree = fc.letrec((tie) => ({
      node: fc.oneof(
        { depthSize: 'small' },
        leaf,
        fc.array(tie('node'), { maxLength: 3 }),
        fc.dictionary(fc.constantFrom('message', 'reason', 'sdkError', 'detail'), tie('node'), { maxKeys: 3 }),
      ),
    })).node;
    const isSecret = (value: unknown): value is { value: string; text: string } =>
      typeof value === 'object' && value !== null && 'text' in value && 'value' in value;
    const materialize = (value: unknown, secrets: string[]): unknown => {
      if (isSecret(value)) {
        secrets.push(value.value);
        return value.text;
      }
      if (Array.isArray(value)) return value.map((item) => materialize(item, secrets));
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, materialize(v, secrets)]));
      }
      return value;
    };
    const shape = (value: unknown): unknown =>
      typeof value === 'string'
        ? 'string'
        : Array.isArray(value)
          ? value.map(shape)
          : value && typeof value === 'object'
            ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, shape(v)]))
            : value;
    fc.assert(
      fc.property(tree, (generated) => {
        const secrets: string[] = [];
        const input = materialize(generated, secrets);
        const output = redactSensitiveTextDeep(input);
        expect(shape(output)).toEqual(shape(input));
        const serialized = JSON.stringify(output);
        for (const value of secrets) expect(serialized).not.toContain(value);
      }),
      { seed: 20261251, numRuns: 300 },
    );
  });
});

it('shows the cooling time without displaying model metadata that contains credentials or control characters', () => {
  for (const model of ['api_key=fixture-value', 'Bearer sample', 'demo\u2028alias', 'demo\u202ealias', 'x{{resetAt}}']) {
    const label = localizeSubscriptionAccountError(
      '[REMOTE_AGENT_GROUP_COOLING] model unavailable\nmodel=' + model + '\nresetAtMs=1900000000000',
      (key, options) => options?.model ?? key,
      'en',
    );
    expect(label).toBe('chat.subscriptionAccountError.providerGroupCoolingUntil');
  }
});

it('omits expired or unrepresentable reset times without making a reset-only translator fail', () => {
  for (const reset of [1, Number.MAX_SAFE_INTEGER]) {
    const label = localizeSubscriptionAccountError(
      '[REMOTE_AGENT_GROUP_COOLING] model unavailable\nmodel=team/model-x:preview\nresetAtMs=' + reset,
      (key, options) => [key, options?.model, options?.resetAt.length].join(' '),
      'en',
    );
    expect(label).toBe('chat.subscriptionAccountError.providerGroupModelCooling team/model-x:preview 0');
  }
});
