import { describe, expect, it, vi } from 'vitest';

import { TEST_XD_GATEWAY_BASE_URL } from '../../../test/vitest/clientEndpointsFixture';

const mockState = vi.hoisted(() => ({
  apiKey: null as string | null,
  endpoint: '',
}));

vi.mock('../../maker-host/auth-adapters.js', () => ({
  readClaudeApiKey: () => mockState.apiKey,
}));

vi.mock('../../maker-host/runtime-configs.js', () => ({
  claudeUpstreamEndpoint: () => mockState.endpoint,
}));

import { getRemoteClaudeEnv } from '../claude-env.js';

describe('getRemoteClaudeEnv', () => {
  it('returns null when no gateway key is configured', () => {
    mockState.apiKey = null;
    mockState.endpoint = TEST_XD_GATEWAY_BASE_URL;
    expect(getRemoteClaudeEnv()).toBeNull();
  });

  it('returns null when the gateway endpoint is empty (credentials not synced)', () => {
    mockState.apiKey = 'sk-xd-gateway-key';
    mockState.endpoint = '';
    expect(getRemoteClaudeEnv()).toBeNull();
    mockState.endpoint = '   ';
    expect(getRemoteClaudeEnv()).toBeNull();
  });

  it('returns key + endpoint + behaviour flags when both are present', () => {
    mockState.apiKey = 'sk-xd-gateway-key';
    mockState.endpoint = TEST_XD_GATEWAY_BASE_URL;
    const env = getRemoteClaudeEnv();
    expect(env).not.toBeNull();
    expect(env).toMatchObject({
      ANTHROPIC_API_KEY: 'sk-xd-gateway-key',
      ANTHROPIC_BASE_URL: TEST_XD_GATEWAY_BASE_URL,
      ENABLE_TOOL_SEARCH: 'true',
      CLAUDE_CODE_ENABLE_TODO_TOOLS: '1',
      CLAUDE_CODE_ARTIFACT: '0',
      DISABLE_TELEMETRY: '1',
    });
  });
});
