import { describe, it, expect } from 'vitest';

import {
  isNetworkishErrorMessage,
  parseReconnectAttemptMessage,
} from './network-error.js';

describe('isNetworkishErrorMessage', () => {
  it.each(['AWS CodePipeline', 'Tools 503', 'ENOTFOUND'])('does not interpret a classified MCP setup label as a network failure (%s)', (label) => {
    const diagnostic = `ACP session/new failed (-32603): [ACP_MCP_SETUP_FAILED] MCP server "${label}" could not initialize or sync tools, so this task did not start.`;
    expect(isNetworkishErrorMessage(diagnostic)).toBe(false);
    expect(isNetworkishErrorMessage(`LAZY_CREATE_FAILED: ${diagnostic}`)).toBe(false);
  });

  it.each([
    'Error Code null: Service temporarily unavailable. The model\'s availability is currently degraded.',
    'SERVICE TEMPORARILY UNAVAILABLE',
    'Service is temporarily unavailable.',
    'Service Unavailable',
    "The model's availability is currently degraded.",
    'Model availability is degraded.',
    'Request timed out.',
    'API Error: The operation timed out.',
    'Connection error.',
    'unexpected status 502 Bad Gateway: upstream unreachable: AggregateError',
    'connect ECONNREFUSED 127.0.0.1:3333',
    'fetch failed',
    'socket hang up',
    'Reconnecting... 2/5',
    'Reconnecting… 3/5 (stream disconnected before completion)',
    'The operation timed out.',
    'OpenAI Responses stream ended before a terminal response event',
    'API Error: upstream stream error: terminated',
    'upstream stream error: socket reset',
    'upstream stream error: Error: terminated',
    'outbound proxy http://127.0.0.1:54620 unreachable',
    'ERR_PROXY_CONNECTION_FAILED',
    'ERR_INTERNET_DISCONNECTED',
    'UND_ERR_CONNECT_TIMEOUT',
    'connect ECONNABORTED',
    'network is unreachable',
  ])('matches networkish message: %s', (msg) => {
    expect(isNetworkishErrorMessage(msg)).toBe(true);
  });

  it.each([
    'Invalid API key',
    'Permission denied',
    'Insufficient quota',
    'Model unavailable for this account',
    'Tool availability is currently degraded',
    'Degraded performance',
    'thread not found',
    'context window exceeded',
    'Local tool operation timed out.',
    'Wrapped error: API Error: The operation timed out.',
    'order id 15024 rejected',
    'app_session_terminated',
    'Your session has ended. Please log in again. (app_session_terminated)',
  ])('does not match non-network message: %s', (msg) => {
    expect(isNetworkishErrorMessage(msg)).toBe(false);
  });
});

describe('parseReconnectAttemptMessage', () => {
  it('extracts Codex retry progress with or without a trailing stream error', () => {
    expect(parseReconnectAttemptMessage('Reconnecting... 2/5')).toEqual({
      attempt: 2,
      maxAttempts: 5,
    });
    expect(
      parseReconnectAttemptMessage(
        'Reconnecting... 5/100 (stream disconnected before completion)',
      ),
    ).toEqual({ attempt: 5, maxAttempts: 100 });
  });

  it.each([
    'Reconnecting...',
    'Reconnecting... 0/5',
    'Reconnecting... 6/5',
    'Connection error.',
  ])('rejects malformed or unrelated message: %s', (msg) => {
    expect(parseReconnectAttemptMessage(msg)).toBeNull();
  });
});
