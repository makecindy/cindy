/**
 * network-error.test.ts
 * ---------------------------------------------------------------------------
 * 网络类错误识别(maker-core 侧,决定 codex retry-loop 何时透出非终止提示)。
 * pattern 与 renderer 的 apps/desktop/src/renderer/utils/networkError.ts 语义
 * 一致(两处同步,那边有同款用例)。锁:Anthropic SDK 超时/连接错误原文命中,
 * 普通业务报错不误伤。
 */

import { describe, it, expect } from 'vitest';

import {
  isNetworkishErrorMessage,
  parseReconnectAttemptMessage,
} from './network-error.js';

describe('isNetworkishErrorMessage', () => {
  it.each([
    // Anthropic SDK 重试耗尽后透传的终止型错误原文
    'Error Code null: Service temporarily unavailable. The model\'s availability is currently degraded.',
    'SERVICE TEMPORARILY UNAVAILABLE',
    'Service is temporarily unavailable.',
    'Service Unavailable',
    "The model's availability is currently degraded.",
    'Model availability is degraded.',
    'Request timed out.',
    'API Error: The operation timed out.',
    'Connection error.',
    // 网关 / errno / fetch 存量场景抽查
    'unexpected status 502 Bad Gateway: upstream unreachable: AggregateError',
    'connect ECONNREFUSED 127.0.0.1:3333',
    'fetch failed',
    'socket hang up',
    'Reconnecting... 2/5',
    'Reconnecting… 3/5 (stream disconnected before completion)',
    'The operation timed out.',
    'OpenAI Responses stream ended before a terminal response event',
    // Cindy Responses bridge / compat-proxy 中途断流；Claude Code 再包 API Error:
    'API Error: upstream stream error: terminated',
    'upstream stream error: socket reset',
    'upstream stream error: Error: terminated',
    // 本地代理挂掉 / Chromium / Undici 断网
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
    // 长数字不因包含 502 片段误伤(\b 词边界)
    'order id 15024 rejected',
    // 裸 terminated 是鉴权终态,不能当传输抖动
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
