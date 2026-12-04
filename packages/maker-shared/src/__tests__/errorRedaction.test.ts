import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  redactSensitiveText,
  redactSensitiveTextDeep,
  parseAgentErrorCode,
  ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE,
  isAcpPluginUpdateInterruption,
} from '../errorRedaction';

// #14989 · unit: both viewers recognize only the exact Host copy and existing ACP exit reason.
it('does not infer update presentation from exit reason, exit code or loosely matching text', () => {
  expect(isAcpPluginUpdateInterruption(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, 'acp-agent-exited')).toBe(true);
  expect(isAcpPluginUpdateInterruption('exit 0', 'acp-agent-exited')).toBe(false);
  expect(isAcpPluginUpdateInterruption(ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, 'acp-error')).toBe(false);
  expect(isAcpPluginUpdateInterruption('upstream: ' + ACP_PLUGIN_UPDATE_INTERRUPTION_MESSAGE, 'acp-agent-exited')).toBe(false);
  // Startup projections retain the original pre-dispatch host code; never infer from loose text.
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

// #8706 unit: the shared allowlist feeds Desktop and Mobile error presentation.
// An unregistered code otherwise collapses the safe quota handoff to an unknown failure.
it('recognizes only the registered quota handoff code, including host error wrappers', () => {
  for (const prefix of ['', '[IPC_ERROR] LAZY_CREATE_FAILED: ']) {
    expect(parseAgentErrorCode(`${prefix}[AUTO_REVIEW_UNAVAILABLE_QUOTA] safe fallback`))
      .toEqual({ code: 'AUTO_REVIEW_UNAVAILABLE_QUOTA', fallback: 'safe fallback' });
  }
  expect(parseAgentErrorCode('[AUTO_REVIEW_UNAVAILABLE_UNKNOWN] diagnostic')).toBeNull();
});

/**
 * Error rows reach other processes and devices as `content` of an `error`
 * message. Every string leaf of that structure must leave masked, whatever
 * branch stored it: the write path only masks `message` / `sdkError`, so
 * `reason` (and any future field) relies on this exit pass alone.
 */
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
    // The surrounding diagnostic context survives masking.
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

/*
 * 测试价值（fix 历史 → 性质）
 * - 生产入口与可观察结果：redactSensitiveText / redactSensitiveTextDeep 决定错误行、远程历史与错误卡片
 *   离开本机时还剩什么文本。
 * - Bug 依据：7ab328ca352（网关 principal `aigw:` 原样外泄；二次脱敏把占位符长成 `[REDACTED]]`）、
 *   fa0d3b6ab95（`reason` 等非 message 字段与嵌套结构原样外泄）。
 * - 现有覆盖缺口：相邻用例逐个钉样本；这里把任意凭据形态嵌进任意上下文 / 任意 JSON 结构，断言：
 *   原值不再出现、二次脱敏不变（幂等）、Deep 版保持结构并逐叶等于单值版。
 * - 回退验证：7ab328ca352 的父版本在第一条性质上失败，收缩反例 `quota exceeded for principal aigw:aaaaaaaa`
 *   原样保留。fa0d3b6ab95 新增 Deep 版本，父版本没有该函数，无法回退验证。
 * - tier：unit（纯函数，固定 seed）；单文件实测约 0.3 秒。日志脱敏属于红线：性质只读不改实现，发现问题只报告。
 */
describe('properties from fix history', () => {
  const alnum = fc
    .array(fc.constantFrom(...'abcdefXYZ0123456789'.split('')), { minLength: 8, maxLength: 24 })
    .map((chars) => chars.join(''));
  // 秘密值 + 让它出现的上下文；断言里检查「原值」不再出现。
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
    // 把生成的秘密叶子换成它的文本，并收集原值。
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
