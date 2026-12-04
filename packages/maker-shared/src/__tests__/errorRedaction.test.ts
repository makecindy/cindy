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
