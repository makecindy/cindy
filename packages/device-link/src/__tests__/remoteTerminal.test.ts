/**
 * 测试价值
 * - 生产入口与可观察结果：验证 `@cindy/device-link` 的远程终端协议契约（allowlist、调度策略、超时解析、
 *   请求严格校验、回包/推送容错解析与错误码提取）。
 * - Bug／规则依据：docs/dev-rules/protocol-compatibility/device-link-remote-terminal.md。
 * - 现有覆盖缺口：新增远程终端通道，尚无任何协议与白名单回归覆盖。
 * - 最小失败输入：未登记 allowlist、或非法 sessionId/cols/rows/NUL cwd/push payload 绕过校验。
 * - tier：unit（纯内存同步单测，毫秒级完成）。
 */
import { describe, expect, it } from 'vitest';
import {
  bypassInvokeScheduling,
  DL_REMOTE_TERMINAL_CHANNEL,
  DL_REMOTE_TERMINAL_EVENT_CHANNEL,
  isInteractiveInvoke,
  parseRemoteTerminalOpenReply,
  parseRemoteTerminalPingReply,
  parseRemoteTerminalPushPayload,
  parseRemoteTerminalReadReply,
  parseRemoteTerminalRequest,
  parseRemoteTerminalStatusReply,
  PUSH_FORWARD_ALLOWLIST,
  REMOTE_INVOKE_ALLOWLIST,
  REMOTE_TERMINAL_OPEN_TIMEOUT_MS,
  REMOTE_TERMINAL_OP_TIMEOUT_MS,
  remoteTerminalErrorCode,
  remoteTerminalPushDataChunks,
  resolveRemoteInvokeTimeoutMs,
} from '../index.js';

describe('remote terminal device-link protocol contract', () => {
  it('registers invoke channel in REMOTE_INVOKE_ALLOWLIST and keeps event channel off broadcast allowlist', () => {
    expect(REMOTE_INVOKE_ALLOWLIST.has(DL_REMOTE_TERMINAL_CHANNEL)).toBe(true);
    expect(REMOTE_INVOKE_ALLOWLIST.has(DL_REMOTE_TERMINAL_EVENT_CHANNEL)).toBe(false);
    expect(PUSH_FORWARD_ALLOWLIST.has(DL_REMOTE_TERMINAL_CHANNEL)).toBe(false);
    expect(PUSH_FORWARD_ALLOWLIST.has(DL_REMOTE_TERMINAL_EVENT_CHANNEL)).toBe(false);

    expect(isInteractiveInvoke(DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'status' }])).toBe(false);
    for (const op of ['open', 'write', 'resize', 'read', 'ping', 'restart', 'close']) {
      expect(isInteractiveInvoke(DL_REMOTE_TERMINAL_CHANNEL, [{ op }])).toBe(true);
    }

    expect(bypassInvokeScheduling({ channel: DL_REMOTE_TERMINAL_CHANNEL, args: [{ op: 'ping' }] })).toBe(true);
    expect(bypassInvokeScheduling({ channel: DL_REMOTE_TERMINAL_CHANNEL, args: [{ op: 'close' }] })).toBe(true);
    expect(bypassInvokeScheduling({ channel: DL_REMOTE_TERMINAL_CHANNEL, args: [{ op: 'write' }] })).toBe(false);
  });

  it('resolves mobile timeout budgets for remote terminal operations', () => {
    expect(resolveRemoteInvokeTimeoutMs(DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'open' }], 'mobile')).toBe(
      REMOTE_TERMINAL_OPEN_TIMEOUT_MS,
    );
    expect(resolveRemoteInvokeTimeoutMs(DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'restart' }], 'mobile')).toBe(
      REMOTE_TERMINAL_OPEN_TIMEOUT_MS,
    );
    for (const op of ['write', 'resize', 'ping', 'close', 'read']) {
      expect(resolveRemoteInvokeTimeoutMs(DL_REMOTE_TERMINAL_CHANNEL, [{ op }], 'mobile')).toBe(
        REMOTE_TERMINAL_OP_TIMEOUT_MS,
      );
    }
    expect(resolveRemoteInvokeTimeoutMs(DL_REMOTE_TERMINAL_CHANNEL, [{ op: 'status' }], 'mobile')).toBeUndefined();
  });

  it('strictly validates requests and rejects malformed payloads', () => {
    expect(parseRemoteTerminalRequest({ op: 'status', futureField: 1 })).toEqual({ op: 'status' });
    expect(
      parseRemoteTerminalRequest({ op: 'open', sessionId: 'term_12345678', cwd: '/tmp', cols: 80, rows: 24, shellPref: 'zsh' }),
    ).toEqual({
      op: 'open',
      sessionId: 'term_12345678',
      cwd: '/tmp',
      cols: 80,
      rows: 24,
      shellPref: 'zsh',
    });
    expect(parseRemoteTerminalRequest({ op: 'write', sessionId: 'term_12345678', data: 'ls\r' })).toEqual({
      op: 'write',
      sessionId: 'term_12345678',
      data: 'ls\r',
    });
    expect(parseRemoteTerminalRequest({ op: 'resize', sessionId: 'term_12345678', cols: 100, rows: 30 })).toEqual({
      op: 'resize',
      sessionId: 'term_12345678',
      cols: 100,
      rows: 30,
    });
    expect(parseRemoteTerminalRequest({ op: 'read', sessionId: 'term_12345678', cursor: 12, generation: 'gen-1' })).toEqual({
      op: 'read',
      sessionId: 'term_12345678',
      cursor: 12,
      generation: 'gen-1',
    });

    const invalidInputs = [
      null,
      [],
      { op: 'unknown' },
      { op: 'open', sessionId: 'short' },
      { op: 'open', sessionId: 'bad space 12345' },
      { op: 'open', cwd: '/tmp/bad\0path' },
      { op: 'open', cols: 0, rows: 24 },
      { op: 'open', cols: 500, rows: 24 },
      { op: 'open', shellPref: 'evil-shell' },
      { op: 'write', sessionId: 'term_12345678', data: '' },
      { op: 'resize', sessionId: 'term_12345678', cols: 80, rows: 999 },
      { op: 'read', sessionId: 'term_12345678', cursor: -1 },
      { op: 'ping', sessionId: 'bad' },
      { op: 'close' },
    ];
    for (const input of invalidInputs) {
      expect(parseRemoteTerminalRequest(input)).toBeNull();
    }
  });

  it('parses replies, push payloads, and extracts protocol error codes tolerantly', () => {
    expect(parseRemoteTerminalStatusReply({ version: 1, enabled: true, defaultCwd: '/home/u', extra: true })).toEqual({
      version: 1,
      enabled: true,
      defaultCwd: '/home/u',
    });
    expect(parseRemoteTerminalStatusReply({ enabled: 'yes' })).toBeNull();

    expect(
      parseRemoteTerminalOpenReply({
        version: 1,
        sessionId: 'term_12345678',
        generation: 'g1',
        shellId: 'zsh',
        shellDisplayName: 'zsh',
        pid: 42,
        cwd: '/home/u',
        cols: 80,
        rows: 24,
        cursor: 0,
        status: 'running',
        exit: null,
        reattached: false,
      }),
    ).toMatchObject({ sessionId: 'term_12345678', shellId: 'zsh', reattached: false });

    expect(
      parseRemoteTerminalReadReply({
        version: 1,
        sessionId: 'term_12345678',
        generation: 'g1',
        chunks: [{ seq: 1, data: 'hello\r\n' }],
        cursor: 1,
        hasMore: false,
        resetRequired: true,
        truncated: true,
        droppedBytes: 1024,
        exit: null,
      }),
    ).toMatchObject({ cursor: 1, resetRequired: true, truncated: true, droppedBytes: 1024 });

    expect(
      parseRemoteTerminalPushPayload({
        sessionId: 'term_12345678',
        generation: 'g1',
        event: { type: 'data', seq: 3, chunk: 'ok', truncated: true, droppedBytes: 512 },
      }),
    ).toEqual({
      sessionId: 'term_12345678',
      generation: 'g1',
      event: { type: 'data', seq: 3, chunk: 'ok', truncated: true, droppedBytes: 512 },
    });
    expect(
      parseRemoteTerminalPushPayload({
        sessionId: 'term_12345678',
        generation: 'g1',
        event: { type: 'closed', reason: 'future-reason' },
      }),
    ).toEqual({
      sessionId: 'term_12345678',
      generation: 'g1',
      event: { type: 'closed', reason: 'closed' },
    });
    expect(
      parseRemoteTerminalPushPayload({
        sessionId: 'term_12345678',
        generation: 'g1',
        event: { type: 'unknown' },
      }),
    ).toBeNull();

    expect(
      parseRemoteTerminalPushPayload({
        sessionId: 'term_12345678',
        generation: 'g1',
        event: {
          type: 'data',
          seq: 5,
          chunk: '',
          chunks: [
            { seq: 4, data: 'A' },
            { seq: 5, data: 'B' },
          ],
        },
      }),
    ).toEqual({
      sessionId: 'term_12345678',
      generation: 'g1',
      event: {
        type: 'data',
        seq: 5,
        chunk: '',
        chunks: [
          { seq: 4, data: 'A' },
          { seq: 5, data: 'B' },
        ],
      },
    });
    expect(
      remoteTerminalPushDataChunks({
        type: 'data',
        seq: 5,
        chunk: '',
        chunks: [
          { seq: 4, data: 'A' },
          { seq: 5, data: 'B' },
        ],
      }),
    ).toEqual([
      { seq: 4, data: 'A' },
      { seq: 5, data: 'B' },
    ]);
    expect(
      parseRemoteTerminalPingReply({ ok: true, status: 'exited', exit: { code: 0, signal: null }, cursor: 12 }),
    ).toEqual({
      ok: true,
      status: 'exited',
      exit: { code: 0, signal: null },
      cursor: 12,
    });
    expect(parseRemoteTerminalPingReply({ ok: false, status: 'exited', exit: null })).toBeNull();

    expect(remoteTerminalErrorCode('[REMOTE_TERMINAL_DISABLED] disabled')).toBe('REMOTE_TERMINAL_DISABLED');
    expect(remoteTerminalErrorCode('[REMOTE_TERMINAL_LIMIT] too many')).toBe('REMOTE_TERMINAL_LIMIT');
    expect(remoteTerminalErrorCode('something else')).toBeNull();
  });
});
