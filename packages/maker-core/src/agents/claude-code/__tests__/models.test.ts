import { describe, expect, it } from 'vitest';

import { ClaudeCodeAgent, toSdkModelString } from '../index.js';
import type { AgentDeps } from '../../base-agent.js';
import type { AuthAdapter } from '../../../interfaces/auth-adapter.js';
import type { Logger } from '../../../interfaces/logger.js';

function createNoopLogger(): Logger {
  const logger: Logger = {
    trace() {},
    debug() {},
    info() {},
    warn() {},
    error() {},
    fatal() {},
    child() {
      return logger;
    },
  };
  return logger;
}

function createDeps(): AgentDeps {
  const auth: AuthAdapter = {
    async getState() {
      return { authenticated: true };
    },
    async triggerLogin() {
      return { authenticated: true };
    },
    async logout() {},
    async getAuthEnv() {
      return {};
    },
  };

  return {
    auth,
    runtimeConfig: {},
    binaryPath: process.execPath,
    logger: createNoopLogger(),
  };
}

describe('ClaudeCodeAgent model capabilities', () => {
  it('starts with an empty availableModels until the host injects the catalog-derived list', () => {
    const agent = new ClaudeCodeAgent(createDeps());
    expect(agent.capabilities.availableModels).toEqual([]);
  });

  it('uses unambiguous display names for every Anthropic effort level', () => {
    const agent = new ClaudeCodeAgent(createDeps());
    expect(agent.capabilities.effortLevels.map(({ id, displayName }) => [id, displayName])).toEqual([
      ['low', 'Low'],
      ['medium', 'Medium'],
      ['high', 'High'],
      ['xhigh', 'Extra High'],
      ['max', 'Maximum'],
    ]);
  });

  it('maps every catalog sonnet model to its explicit versioned SDK string', () => {
    expect(toSdkModelString('claude-sonnet-5')).toBe('claude-sonnet-5[1m]');
    expect(toSdkModelString('claude-sonnet-4-6')).toBe('claude-sonnet-4-6[1m]');
  });

  it('passes namespaced custom-provider ids through verbatim and symmetrically', () => {
    expect(toSdkModelString('cindy/claude-sonnet-5')).toBe('cindy/claude-sonnet-5');
    expect(toSdkModelString('cindy/claude-opus-5')).toBe('cindy/claude-opus-5');
    expect(toSdkModelString('winky/claude-sonnet-4-6')).toBe('winky/claude-sonnet-4-6');
    expect(toSdkModelString('winky/claude-opus-4-8')).toBe('winky/claude-opus-4-8');
    expect(toSdkModelString('cindy/claude-sonnet-5', 1_000_000)).toBe('cindy/claude-sonnet-5');
    expect(toSdkModelString('cindy/claude-opus-5', 200_000)).toBe('cindy/claude-opus-5');
  });

  it('never collapses a sonnet model to the bare drifting alias', () => {
    for (const model of ['claude-sonnet-5', 'claude-sonnet-4-6', 'claude-sonnet-9-9']) {
      const sdk = toSdkModelString(model);
      expect(sdk).not.toBe('sonnet[1m]');
      expect(sdk).not.toBe('sonnet');
      expect(sdk.startsWith(model)).toBe(true);
    }
  });

  it.each(['z-ai/glm-5.2', 'deepseek-v4-flash', 'gpt-5.5', 'gpt-5.4', 'custom-sonnet'])(
    'does not invent a legacy third-party alias for %s',
    (model) => expect(toSdkModelString(model)).toBe(model),
  );
  it('does NOT add [1m] to budget codex/* models (real window 272k, not 1M)', () => {
    expect(toSdkModelString('codex/gpt-5.5')).toBe('codex/gpt-5.5');
    expect(toSdkModelString('codex/gpt-5.4')).toBe('codex/gpt-5.4');
  });

  it.each(['deepseek-flash', 'gemini-3.5-flash', 'some-provider/brand-new-model', 'claude-custom'])(
    'keeps the configured third-party ID %s even with a 1M catalog window',
    (model) => expect(toSdkModelString(model, 1_048_576)).toBe(model),
  );

  it('adds only declared or native long-context aliases', () => {
    expect(toSdkModelString('glm-5.3', 1_000_000, true)).toBe('glm-5.3[1m]');
    expect(toSdkModelString('claude-sonnet-5', 1_000_000)).toBe('claude-sonnet-5[1m]');
    expect(toSdkModelString('claude-sonnet-5', 200_000)).toBe('claude-sonnet-5');
    expect(toSdkModelString('deepseek-v4-flash', undefined, false)).toBe('deepseek-v4-flash');
  });

  it('preserves explicitly selected variant identities independently of working budgets', () => {
    expect(toSdkModelString('glm-5.3[1m]', 200_000)).toBe('glm-5.3[1m]');
    expect(toSdkModelString('gpt-5.5[1m]', 1_000_000)).toBe('gpt-5.5[1m]');
    expect(toSdkModelString('codex/gpt-5.5', 272_000)).toBe('codex/gpt-5.5');
    expect(toSdkModelString('qwen/qwen3.7-max', 992_000)).toBe('qwen/qwen3.7-max');
  });

  it('haiku passes through as the official alias — no more dated snapshot rewrite', () => {
    expect(toSdkModelString('claude-haiku-4-5', 200_000)).toBe('claude-haiku-4-5');
    expect(toSdkModelString('claude-haiku-4-5')).toBe('claude-haiku-4-5');
  });

  it('falls back to native Claude aliases when the window is unknown', () => {
    expect(toSdkModelString('claude-opus-5')).toBe('claude-opus-5[1m]');
    expect(toSdkModelString('claude-sonnet-5')).toBe('claude-sonnet-5[1m]');
    expect(toSdkModelString('codex/gpt-5.5')).toBe('codex/gpt-5.5');
    expect(toSdkModelString('totally-unknown-model')).toBe('totally-unknown-model');
    expect(toSdkModelString('totally-unknown-model', 0)).toBe('totally-unknown-model');
    expect(toSdkModelString('totally-unknown-model', Number.NaN)).toBe('totally-unknown-model');
  });

  it('declares hasFastMode capability (so the fast toggle can surface for supported models)', () => {
    const agent = new ClaudeCodeAgent(createDeps());
    expect(agent.capabilities.hasFastMode).toBe(true);
  });

  it('keeps the [1m] SDK wire channel when working default is 400K but contextWindowMax is 1M', () => {
    const agent = new ClaudeCodeAgent({
      ...createDeps(),
      capabilityAdditions: {
        availableModels: [
          {
            id: 'claude-opus-4-6',
            displayName: 'Opus 4.6',
            contextWindow: 400_000,
            contextWindowMax: 1_000_000,
            efforts: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
          },
          {
            id: 'claude-haiku-4-5',
            displayName: 'Haiku 4.5',
            contextWindow: 200_000,
            efforts: [],
            defaultEffort: null,
          },
        ],
      },
    });
    const sdkModelFor = (agent as unknown as { sdkModelFor(model: string): string }).sdkModelFor.bind(agent);
    expect(sdkModelFor('claude-opus-4-6')).toBe('claude-opus-4-6[1m]');
    expect(sdkModelFor('claude-haiku-4-5')).toBe('claude-haiku-4-5');
  });
});
