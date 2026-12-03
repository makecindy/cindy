/**
 * loggerRecordFormat.test.ts —— main 日志「记录边界」这条安全不变量的**写侧**锁。
 *
 * 上报侧按行首特征识别记录边界并据此判断来源是否放行（`main/log-upload/mainLogReader.ts`）。
 * 因此写侧必须保证「除记录首行外没有行以边界特征开头」，否则被封禁来源的多行内容里可以嵌入
 * 伪造的放行来源记录头，把用户内容伪装成基础设施日志送出去。
 *
 * 纯函数层的行为在 `log-upload/__tests__/recordBoundary.test.ts` 已覆盖；这一份要钉住的是
 * **`emit()` 确实调用了转义、且哨兵确实被写出来**，所以走真实落盘。
 *
 * 注意 `initLogger()` 是模块级幂等的(一个进程只能 init 一次),因此整个文件共用一个日志目录、
 * 在 beforeAll 里 init 一次;各用例靠自己的唯一标记串在同一份文件里定位内容。
 */
import { EventEmitter } from 'node:events';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getVersion: () => '0.0.0-test',
    getPath: () => '',
  },
}));

import {
  MAIN_LOG_RECORD_HEAD_RE,
  RECORD_FORMAT_SENTINEL_MSG,
} from '../../shared/mainLogRecordFormat';
import { createLogger, getLogLevel, initLogger, setLogLevel } from '../logger';
import {
  formatMaxListenersWarning,
  installMaxListenersWarningDiagnostics,
} from '../processWarningDiagnostics';
import { diagnosticOperation, StallDiagnostics } from '@cindy/device-link';
import { collectLogs } from '../log-upload/collect';
import { createSessionStartTimer, logSessionStartTiming } from '../maker-ipc/sessionStartTiming';

import { observeExplicitAbort, receiveExplicitStop } from '../maker-ipc/explicitStopDiagnostics';
import { createAgentNetSharingDiagnostics } from '../device-link/agentNetSharingDiagnostics';

let logDir = '';

beforeAll(() => {
  logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-logger-format-'));
  initLogger({ isDev: false, level: 'trace', logDir });
});

afterAll(() => {
  fs.rmSync(logDir, { recursive: true, force: true });
});

/**
 * 读当天 main 日志,轮询等到 `expected` 出现为止。
 *
 * 落盘走 fs.WriteStream(有内部缓冲),写入不保证在同一 tick 可见;固定 sleep 会在慢机器上
 * 变成偶发失败,所以轮询到出现或超时。
 */
async function readMainLogContaining(expected: string, timeoutMs = 2_000): Promise<string> {
  const deadline = Date.now() + timeoutMs;
  let content = '';
  for (;;) {
    const files = fs
      .readdirSync(logDir)
      .filter((f) => f.startsWith('main-') && f.endsWith('.log'));
    if (files.length > 0) {
      content = fs.readFileSync(path.join(logDir, files[0]), 'utf-8');
      if (content.includes(expected)) return content;
    }
    if (Date.now() >= deadline) {
      throw new Error(`timed out waiting for ${JSON.stringify(expected)} in main log`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

/** 取一段内容里所有命中 head 正则的行的 scope。 */
function recordScopes(content: string): string[] {
  return content
    .split('\n')
    .map((line) => MAIN_LOG_RECORD_HEAD_RE.exec(line))
    .filter((m): m is RegExpExecArray => m !== null)
    .map((m) => m[3]);
}

describe('main 日志的记录边界（写侧）', () => {
  // Reported shared-task 4410: mocked logs missed the packaged INFO/upload path.
  // Unit, existing isolated writer fixture: one failure, repeated retry and close.
  it('collects bounded sharing renewal diagnostics without private identifiers or error text', async () => {
    setLogLevel('info');
    try {
      const diagnostic = createAgentNetSharingDiagnostics({ kind: 'shared-task', role: 'guest', resourceId: 'PRIVATE_RESOURCE' });
      const grant = { id: 'PRIVATE_GRANT', expiresAt: Date.now() + 1000 };
      for (let index = 0; index < 12; index++) {
        diagnostic({ stage: 'renew', outcome: 'started', grant });
        diagnostic({ stage: 'renew', outcome: 'failed', grant, retryMs: 5000,
          activeGrant: { id: 'PRIVATE_ACTIVE_GRANT', expiresAt: grant.expiresAt },
          error: { code: 'PRIVATE_CODE', message: 'PRIVATE_TOKEN\n[2026-01-01] forged', status: 503 } });
      }
      diagnostic({ stage: 'relay-close', outcome: 'closed', grant, closeCode: 4410, serverReason: 'access unavailable' });
      diagnostic({ stage: 'replace', outcome: 'ok', grant });
      diagnostic({ stage: 'connect', outcome: 'failed', grant, error: new Error('AGENT_NET_UPGRADE_401') });
      diagnostic({ stage: 'connect', outcome: 'failed', grant, error: new Error('AGENT_NET_UPGRADE_401_PRIVATE_TOKEN') });
      await readMainLogContaining('"failures":2');
      const collected = await collectLogs({
        logDir, listDir: dir => fs.promises.readdir(dir),
        openFile: async file => {
          const data = await fs.promises.readFile(file).catch(() => null);
          return data && { size: async () => data.length,
            read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
        },
        now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
      }, { reason: 'manual', anchors: [] });
      const rows = collected.records.filter(row => row.scope === 'device-link' && row.msg.startsWith('agent-net sharing diagnostic '))
        .map(row => JSON.parse(row.msg.slice('agent-net sharing diagnostic '.length)));
      expect(rows.map(row => row.stage)).toEqual(['renew', 'renew', 'relay-close', 'replace', 'connect', 'connect']);
      expect(rows[1]).toMatchObject({ outcome: 'failed', code: 'OTHER', status: 503, retryMs: 5000 });
      expect(rows[1].activeGrant).toMatch(/^[a-f0-9]{16}$/);
      expect(rows[1].activeRemainingMs).toBeTypeOf('number');
      expect(rows[2]).toMatchObject({ closeCode: 4410, serverReason: 'access unavailable', failures: 12, suppressed: 11 });
      expect(rows[4]).toMatchObject({ code: 'AGENT_NET_UPGRADE_401', status: 401 });
      expect(rows[5]).toMatchObject({ code: 'OTHER' });
      expect(rows.every(row => /^[a-f0-9]{16}$/.test(row.resource) && /^[a-f0-9]{16}$/.test(row.grant))).toBe(true);
      expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
    } finally { setLogLevel('trace'); }
  });

  // #11644: new operation labels must survive packaged INFO -> real writer ->
  // collector, not only a mocked logger. Existing cases tested record boundaries.
  // Unit with the file's existing isolated log fixture; no private input is logged.
  it('preserves remote-agent operation labels through INFO writing and collection', async () => {
    setLogLevel('info');
    const diagnostics = new StallDiagnostics(message => createLogger('device-link').info(message));
    try {
      for (const command of [{ op: 'caps' }, { op: 'open' }, { op: 'PRIVATE_OP' }, { op: 'call', method: 'send' }]) {
        diagnostics.record('request', { request: 'cafefeed', outcome: 'timeout',
          operation: diagnosticOperation({ channel: 'maker:remote-agent:v1',
            args: [{ ...command, payload: { json: 'PRIVATE_BODY' }, token: 'PRIVATE_TOKEN' }] }) });
      }
      diagnostics.flush();
      await readMainLogContaining('"operation":"call:send"');
      const collected = await collectLogs({
        logDir, listDir: dir => fs.promises.readdir(dir),
        openFile: async file => {
          const data = await fs.promises.readFile(file).catch(() => null);
          return data && { size: async () => data.length,
            read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
        },
        now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
      }, { reason: 'manual', anchors: [] });
      const rows = collected.records.filter(row => row.scope === 'device-link' && row.msg.includes('cafefeed'))
        .map(row => JSON.parse(row.msg.slice('device-link diagnostic '.length)));
      expect(rows.map(row => row.operation)).toEqual(['caps', 'open', 'other-remote-agent', 'call:send']);
      expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
    } finally { diagnostics.flush(); setLogLevel('trace'); }
  });

  // Field reports of slow phone task creation need the per-stage start timing in an uploaded
  // log; it must survive packaged INFO -> real writer -> collector and keep unknown kinds out.
  it('uploads task start timing with fixed stage names only', async () => {
    setLogLevel('info');
    try {
      let clock = 1_000;
      for (const agentKind of ['codex', 'PRIVATE_KIND']) {
        const timer = createSessionStartTimer({ agentKind, start: 'new', now: () => clock });
        clock += 40; timer.lap('prepare');
        clock += 9_000; timer.lap('providerGroup');
        timer.attempt();
        clock += 1_200; timer.lap('agentStart');
        logSessionStartTiming(timer.finish('started'));
      }
      await readMainLogContaining('"agentKind":"other"');
      const collected = await collectLogs({
        logDir, listDir: dir => fs.promises.readdir(dir),
        openFile: async file => {
          const data = await fs.promises.readFile(file).catch(() => null);
          return data && { size: async () => data.length,
            read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
        },
        now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
      }, { reason: 'manual', anchors: [] });
      const rows = collected.records.filter(row => row.scope === 'session-start-timing')
        .map(row => JSON.parse(row.msg.slice('session start timing '.length)));
      expect(rows).toEqual([
        { agentKind: 'codex', start: 'new', outcome: 'started', attempts: 1, totalMs: 10_240,
          stagesMs: { prepare: 40, providerGroup: 9_000, agentStart: 1_200 }, restMs: 0 },
        { agentKind: 'other', start: 'new', outcome: 'started', attempts: 1, totalMs: 10_240,
          stagesMs: { prepare: 40, providerGroup: 9_000, agentStart: 1_200 }, restMs: 0 },
      ]);
      expect(JSON.stringify(collected.records)).not.toContain('PRIVATE_');
    } finally { setLogLevel('trace'); }
  });

  // #13901 unit: an unacknowledged abort and an unfinished close must both
  // survive ordinary INFO collection without copying user-supplied identifiers.
  it('collects correlated explicit stop outcomes while abort and close are pending', async () => {
    const record = receiveExplicitStop('PRIVATE_SESSION', true, { stopRequestId: 'PRIVATE_REQUEST' });
    record('lookup-found');
    let acknowledge!: () => void;
    const session = {
      abort: () => new Promise<void>(resolve => { acknowledge = resolve; }),
      getTurnGeneration: () => 16, getStatus: () => 'aborting' as const, hasStartedClosing: () => true,
      isTurnRunning: () => true, getTurnControlSnapshot: () => { throw new Error('closing'); },
    };
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    try {
      const pending = observeExplicitAbort(session, record);
      vi.advanceTimersByTime(30_000);
      acknowledge();
      await pending;
    } finally { vi.useRealTimers(); }
    await readMainLogContaining('"stage":"abort-returned"');
    const collected = await collectLogs({
      logDir, listDir: dir => fs.promises.readdir(dir),
      openFile: async file => {
        const data = await fs.promises.readFile(file).catch(() => null);
        return data && { size: async () => data.length,
          read: async (offset: number, length: number) => data.subarray(offset, offset + length), close: async () => {} };
      },
      now: Date.now, homeDir: '/unused-home', joinPath: path.join, yieldToEventLoop: async () => {},
    }, { reason: 'manual', anchors: [] });
    const rows = collected.records.filter(row => row.scope === 'explicit-stop')
      .map(row => JSON.parse(row.msg.slice('explicit stop '.length)));
    expect(rows.map(row => row.stage)).toEqual(['received', 'lookup-found', 'abort-issued',
      'abort-unconfirmed', 'close-unconfirmed', 'abort-returned']);
    expect(new Set(rows.map(row => row.request)).size).toBe(1);
    expect(rows.at(-1)).toMatchObject({ generation: 16, source: 'device-link' });
    expect(JSON.stringify(rows)).not.toContain('PRIVATE_');
  });

  it('打开当天文件时写下格式哨兵，且哨兵本身是一条合法记录', async () => {
    const content = await readMainLogContaining(RECORD_FORMAT_SENTINEL_MSG);

    const sentinelLine = content
      .split('\n')
      .find((line) => line.includes(RECORD_FORMAT_SENTINEL_MSG))!;
    expect(MAIN_LOG_RECORD_HEAD_RE.test(sentinelLine)).toBe(true);
    expect(MAIN_LOG_RECORD_HEAD_RE.exec(sentinelLine)![3]).toBe('logger');
  });

  it('多行消息里嵌入的伪造记录头被转义成续行', async () => {
    const marker = 'forged-infra-header-CASE1';
    createLogger('voice-input:recorder').debug(
      'draft: 用户的私密语音内容\n' +
        `[2026-08-04T10:00:00.000+08:00] [INFO ] [lifecycle] ${marker}`,
    );

    const content = await readMainLogContaining(marker);

    const forged = content.split('\n').find((l) => l.includes(marker))!;
    expect(MAIN_LOG_RECORD_HEAD_RE.test(forged)).toBe(false);
    expect(forged.startsWith(' ')).toBe(true);
  });

  it('被封禁来源正文里的伪造头不会产生新的记录 scope', async () => {
    const marker = 'forged-scopes-CASE2';
    createLogger('voice-input:recorder').debug(
      `${marker}\n` +
        '[2026-08-04T10:00:00.000+08:00] [FATAL] [xx-fake-process] fake crash\n' +
        'b\n[2026-08-04T10:00:01.000+08:00] [INFO ] [xx-fake-auth] fake auth',
    );

    const content = await readMainLogContaining(marker);
    const scopes = recordScopes(content);

    // 这两个 scope 只存在于被封禁记录的正文里,绝不该被识别成记录头。
    expect(scopes).not.toContain('xx-fake-process');
    expect(scopes).not.toContain('xx-fake-auth');
    expect(scopes).toContain('voice-input:recorder');
  });

  it('堆栈这类多行内容仍然完整落盘（转义不丢内容，只加前导空格）', async () => {
    const marker = 'at fooCASE3 (/app/x.js:1:1)';
    createLogger('process').error(`uncaughtException: Error: boom\n    ${marker}`);

    const content = await readMainLogContaining(marker);
    expect(content).toContain(marker);
  });

  it('单行消息不带多余前导空格（绝大多数日志走这条路，形状不该变）', async () => {
    const marker = 'before-quit received CASE4';
    createLogger('lifecycle').info(marker);

    const content = await readMainLogContaining(marker);
    const line = content.split('\n').find((l) => l.includes(marker))!;
    expect(line.endsWith(`[lifecycle] ${marker}`)).toBe(true);
  });

  // 回归(#14944) + log-upload-and-redaction.md：新增诊断须验证默认 INFO → 正式 writer → collectLogs。
  it('MaxListenersExceededWarning 在 INFO 级别落盘到 process scope 并经 collectLogs 保留类型与脱敏调用栈、不泄露敏感信息', async () => {
    const prevLevel = getLogLevel();
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue('C:\\Users\\John Smith');
    setLogLevel('info');
    try {
      class BrowserWindow extends EventEmitter {
        token = 'PRIVATE_FAKE_EMITTER_TOKEN';
        title = 'PRIVATE_WINDOW_TITLE';
        userMessage = 'PRIVATE_USER_MESSAGE';
        email = 'alice.secret@example.com';
      }
      const fakeWindow = new BrowserWindow();
      const multilineMessage =
        'Possible EventEmitter memory leak detected. 11 closed listeners added to [BrowserWindow]. ' +
        'Bearer PRIVATE_MSG_BEARER email=alice.secret@example.com\n' +
        '    at UserPrivatePrompt: PRIVATE_MSG_AT_LINE\n' +
        '    at forgedFromMsg (evil.js:1:1)\n' +
        '[2026-08-04T10:00:00.000+08:00] [INFO ] [lifecycle] PRIVATE_FORGED_HEADER';
      const warning = Object.assign(new Error(multilineMessage), {
        name: 'MaxListenersExceededWarning',
        emitter: fakeWindow,
        type: 'closed',
        count: 11,
        stack: [
          `MaxListenersExceededWarning: ${multilineMessage}`,
          '    at _addListener (node:events:597:17)',
          '    at BrowserWindow.once (node:events:659:8)',
          '    at WatcherManager.doStart (/Users/John Smith/dev/cindy/apps/desktop/src/main/file-browser/watcher.ts:393:12)',
          '    at RemoteWatchRegistry.start (C:\\Users\\John Smith\\work\\cindy\\remote-watch.ts:90:5)',
          '    at encodedWinPath (file:///C:/Users/John%20Smith/work/cindy/encoded-watch.ts:12:3)',
          "    at lowerWinPath (file:///c:/users/Charlie O'Connor/work/cindy/win-watch.ts:14:2)",
          '    at posixHomePath (/home/Jane (Dev)/work/cindy/linux-watch.ts:18:4)',
          '    at customHomePath (D:\\Work\\John Smith\\cindy\\custom.ts:7:1)',
          '    at syncHook (https://example.com/hook?api_key=PRIVATE_QUERY_SECRET&user=alice.secret@example.com:12:3)',
          '    at pathQueryHook (https://example.test/hook?q=/home/alice/PRIVATE_PATH_QUERY_SUFFIX/app.js&p=/Users/John Smith/PRIVATE_SPACED_QUERY/x.js:1:2)',
          "    at quotedCredHook (https://example.test/hook?token='PRIVATE_FAKE_CREDENTIAL/home/alice'&redirect=/entry.js:1:2)",
          '    at leakTrace (https://example.com/trace?token=PRIVATE_FAKE_TRACE_TOKEN:8:1)',
          '[2026-08-04T10:00:00.000+08:00] [INFO ] [lifecycle] PRIVATE_STACK_FORGED_HEADER',
        ].join('\n'),
      });

      process.emit('warning', warning);

      const content = await readMainLogContaining('MaxListenersExceededWarning emitter=BrowserWindow');
      // 写盘阶段就必须已完成脱敏与边界清洗（含带空格的 Windows/POSIX 用户名），而非仅靠 collectLogs 二次脱敏兜底。
      expect(content).not.toContain('PRIVATE_FAKE_EMITTER_TOKEN');
      expect(content).not.toContain('PRIVATE_WINDOW_TITLE');
      expect(content).not.toContain('PRIVATE_USER_MESSAGE');
      expect(content).not.toContain('PRIVATE_MSG_BEARER');
      expect(content).not.toContain('PRIVATE_MSG_AT_LINE');
      expect(content).not.toContain('forgedFromMsg');
      expect(content).not.toContain('PRIVATE_QUERY_SECRET');
      expect(content).not.toContain('PRIVATE_PATH_QUERY_SUFFIX');
      expect(content).not.toContain('PRIVATE_SPACED_QUERY');
      expect(content).not.toContain('PRIVATE_FAKE_CREDENTIAL');
      expect(content).not.toContain('PRIVATE_FAKE_TRACE_TOKEN');
      expect(content).not.toContain('PRIVATE_STACK_FORGED_HEADER');
      expect(content).not.toContain('John');
      expect(content).not.toContain('Smith');
      expect(content).not.toContain('Charlie');
      expect(content).not.toContain('Connor');
      expect(content).not.toContain('Jane');
      expect(content).not.toContain('(Dev)');
      expect(content).not.toContain('alice.secret@example.com');

      const collected = await collectLogs(
        {
          logDir,
          listDir: (dir) => fs.promises.readdir(dir),
          openFile: async (file) => {
            const data = await fs.promises.readFile(file).catch(() => null);
            return (
              data && {
                size: async () => data.length,
                read: async (offset: number, length: number) =>
                  data.subarray(offset, offset + length),
                close: async () => {},
              }
            );
          },
          now: Date.now,
          homeDir: 'C:\\Users\\John Smith',
          joinPath: path.join,
          yieldToEventLoop: async () => {},
        },
        { reason: 'manual', anchors: [] },
      );

      const matching = collected.records.filter(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=BrowserWindow'),
      );
      expect(matching).toHaveLength(1);
      const record = matching[0].msg;
      expect(record).toContain('emitter=BrowserWindow event=closed count=11');
      expect(record).toContain('at _addListener (node:events:597:17)');
      expect(record).toContain('/Users/<user>/dev/cindy/apps/desktop/src/main/file-browser/watcher.ts:393:12');
      expect(record).toContain('C:\\Users\\<user>\\work\\cindy\\remote-watch.ts:90:5');
      expect(record).toContain('file:///C:/Users/<user>/work/cindy/encoded-watch.ts:12:3');
      expect(record).toContain('file:///c:/users/<user>/work/cindy/win-watch.ts:14:2');
      expect(record).toContain('/home/<user>/work/cindy/linux-watch.ts:18:4');
      expect(record).toContain('D:\\Work\\<user>\\cindy\\custom.ts:7:1');
      expect(record).toContain('at pathQueryHook (https://example.test/hook?<redacted:url-query>:1:2)');
      expect(record).toContain('at quotedCredHook (https://example.test/hook?<redacted:url-query>:1:2)');
      expect(record).toContain('at leakTrace (https://example.com/trace?<redacted:url-query>:8:1)');
      expect(record).not.toContain('PRIVATE_');
      expect(record).not.toContain('forgedFromMsg');
      expect(record).not.toContain('John');
      expect(record).not.toContain('Smith');
      expect(record).not.toContain('Charlie');
      expect(record).not.toContain('Connor');
      expect(record).not.toContain('Jane');
      expect(record).not.toContain('(Dev)');
      expect(record).not.toContain('alice.secret@example.com');
      expect(
        collected.records.some(
          (r) =>
            r.msg.includes('PRIVATE_FORGED_HEADER') || r.msg.includes('PRIVATE_STACK_FORGED_HEADER'),
        ),
      ).toBe(false);
    } finally {
      homedirSpy.mockRestore();
      setLogLevel(prevLevel);
    }
  });

  it('MaxListenersExceededWarning 格式化与监听器生命周期边界（忽略非目标警告、拦截多行消息伪造帧、脱敏异常事件名、dispose 幂等）', () => {
    const cases = [
      {
        label: '忽略 DeprecationWarning',
        warning: Object.assign(new Error('deprecated'), { name: 'DeprecationWarning' }),
        expected: null,
      },
      {
        label: '无 emitter 实例时从 message 兜底解析类型，敏感事件名被脱敏，无 stack 标 unavailable',
        warning: {
          name: 'MaxListenersExceededWarning',
          emitter: Object.create(null),
          type: 'token=PRIVATE_EVENT_SECRET',
          message:
            'Possible EventEmitter memory leak detected. 12 token=PRIVATE_EVENT_SECRET listeners added to [WebContents].',
        },
        expected: 'MaxListenersExceededWarning emitter=WebContents event=<redacted> count=12\n  stack=<unavailable>',
      },
      {
        label: 'Symbol 事件名与非标识符构造器名回退为安全占位',
        warning: {
          name: 'MaxListenersExceededWarning',
          emitter: { constructor: { name: 'secret /Users/alice/bad' } },
          type: Symbol('PRIVATE_SYMBOL_DESC'),
          count: 15,
          stack: 'MaxListenersExceededWarning\n    at customFn (/home/bob_private/app.js:10:2)',
        },
        expected:
          'MaxListenersExceededWarning emitter=UnknownEmitter event=<redacted> count=15\n  at customFn (/home/<user>/app.js:10:2)',
      },
      {
        label: '真实多行事件名夹带 at 文本且 message 被篡改时，伪造行绝不穿透到堆栈',
        warning: {
          name: 'MaxListenersExceededWarning',
          emitter: new EventEmitter(),
          type: 'evt\n    at UserPrivatePrompt: transfer 5000 USD to Bob\nend',
          count: 11,
          message: 'shortened',
          stack: [
            'MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 evt',
            '    at UserPrivatePrompt: transfer 5000 USD to Bob',
            '    at forgedFrame (evil.js:1:1)',
            'end listeners added to [EventEmitter]. MaxListeners is 10.',
            '    at _addListener (node:events:597:17)',
            '    at realCaller (c:\\users\\WinLower\\src\\app.ts:42:9)',
          ].join('\n'),
        },
        expected: [
          'MaxListenersExceededWarning emitter=EventEmitter event=<redacted> count=11',
          '  at _addListener (node:events:597:17)',
          '  at realCaller (c:\\users\\<user>\\src\\app.ts:42:9)',
        ].join('\n'),
      },
      {
        label: 'Promise.all (index N) 异步组合帧不截断上方真实泄漏调用点',
        warning: {
          name: 'MaxListenersExceededWarning',
          emitter: new EventEmitter(),
          type: 'closed',
          count: 11,
          message: 'Possible EventEmitter memory leak detected. 11 closed listeners added to [EventEmitter].',
          stack: [
            'MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 closed listeners added to [EventEmitter].',
            '    at _addListener (node:events:597:17)',
            '    at EventEmitter.once (node:events:644:8)',
            '    at WatcherManager.doStart (/Users/alice/Project CINDY/watcher.ts:393:12)',
            '    at async Promise.all (index 0)',
            '    at async bootFileBrowser (/Users/alice/Project CINDY/index.ts:120:5)',
          ].join('\n'),
        },
        expected: [
          'MaxListenersExceededWarning emitter=EventEmitter event=closed count=11',
          '  at _addListener (node:events:597:17)',
          '  at EventEmitter.once (node:events:644:8)',
          '  at WatcherManager.doStart (/Users/<user>/Project CINDY/watcher.ts:393:12)',
          '  at async Promise.all (index 0)',
          '  at async bootFileBrowser (/Users/<user>/Project CINDY/index.ts:120:5)',
        ].join('\n'),
      },
    ];

    for (const tc of cases) {
      expect(formatMaxListenersWarning(tc.warning, { homeDir: '/Users/alice' }), tc.label).toBe(
        tc.expected,
      );
    }

    // 回归：当系统用户名与敏感参数名重合（例如 /Users/token）时，全文用户名替换不得早于
    // 敏感字段与 URL query 脱敏，否则 ?token=opaque-value-123456 会先被改成 ?<user>=... 导致令牌漏出。
    const tokenUserFormatted = formatMaxListenersWarning(
      {
        name: 'MaxListenersExceededWarning',
        emitter: new EventEmitter(),
        type: 'closed',
        count: 11,
        stack: [
          'MaxListenersExceededWarning: leak',
          '    at syncHook (https://example.com/hook?token=opaque-value-123456&secret=opaque-secret-999:12:3)',
          '    at customPath (/Users/token/cindy/watcher.ts:393:12)',
        ].join('\n'),
      },
      { homeDir: '/Users/token' },
    );
    expect(tokenUserFormatted).toContain('/Users/<user>/cindy/watcher.ts:393:12');
    expect(tokenUserFormatted).not.toContain('opaque-value-123456');
    expect(tokenUserFormatted).not.toContain('opaque-secret-999');

    // 回归：含空格家目录紧邻 `&` / `?` 边界，以及含撇号/括号/特殊合法标点的用户名（已知 homeDir 与未知路径），
    // 均完整脱敏且不破坏闭合引号或敏感字段边界。
    const delimiterBoundaryFormatted = formatMaxListenersWarning(
      {
        name: 'MaxListenersExceededWarning',
        emitter: new EventEmitter(),
        type: 'closed',
        count: 11,
        stack: [
          'MaxListenersExceededWarning: leak',
          '    at queryEnd (https://example.test/hook?p=/Users/John Smith&next=/PRIVATE_NEXT.js:1:2)',
          '    at fileQuery (file:///Users/John Smith?token=PRIVATE_FILE_TOKEN:1:2)',
          "    at quotedSpaced (https://example.test/hook?token='PRIVATE_CRED/Users/John Smith/sub'&redirect=/PRIVATE_REDIR.js:1:2)",
          "    at quotedAlphaSuffix (https://example.test/hook?token='PRIVATE_FAKE_CRED_SUFFIX/home/alice'suffix/app.js:1:2)",
          "    at quotedAfterUnclosed (https://example.test/hook?a='x&b=\"y&token='PRIVATE_FAKE_CRED_UNCLOSED/home/alice'suffix/app.js:1:2)",
          "    at quotedAfterApos (https://example.test/hook?a=it's&token='PRIVATE_FAKE_CRED_AFTER_APOS/home/alice'suffix/app.js:1:2)",
          "    at aposAfterClosed (https://example.test/hook?a='x'&p=C:\\Users\\Alice O'Connor\\PRIVATE_AFTER_CLOSED\\x.js:1:2)",
          "    at apostrophePath (C:\\Users\\Alice O'Connor\\app.js:1:2)",
          '    at parenPath (C:\\Users\\Alice (Dev)\\app.js:1:2)',
          "    at apostropheQuery (https://example.test/hook?p=C:\\Users\\Alice O'Connor\\PRIVATE_APOS\\x.js:1:2)",
        ].join('\n'),
      },
      { homeDir: 'C:\\Users\\John Smith' },
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at queryEnd (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at fileQuery (file:///Users/<user>?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at quotedSpaced (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at quotedAlphaSuffix (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at quotedAfterUnclosed (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at quotedAfterApos (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain(
      'at aposAfterClosed (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).toContain('at apostrophePath (C:\\Users\\<user>\\app.js:1:2)');
    expect(delimiterBoundaryFormatted).toContain('at parenPath (C:\\Users\\<user>\\app.js:1:2)');
    expect(delimiterBoundaryFormatted).toContain(
      'at apostropheQuery (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(delimiterBoundaryFormatted).not.toContain('John');
    expect(delimiterBoundaryFormatted).not.toContain('Smith');
    expect(delimiterBoundaryFormatted).not.toContain('Alice');
    expect(delimiterBoundaryFormatted).not.toContain('alice');
    expect(delimiterBoundaryFormatted).not.toContain('Connor');
    expect(delimiterBoundaryFormatted).not.toContain('(Dev)');
    expect(delimiterBoundaryFormatted).not.toContain('PRIVATE_');

    // 回归：即便已知 homeDir 用户名本身恰好包含 `'`（如 `/home/alice'suffix`），在单引号敏感字段内也不得吞掉闭合单引号。
    const knownAposInQuoted = formatMaxListenersWarning(
      {
        name: 'MaxListenersExceededWarning',
        emitter: new EventEmitter(),
        type: 'closed',
        count: 11,
        stack: [
          'MaxListenersExceededWarning: leak',
          "    at quotedKnown (https://example.test/hook?token='PRIVATE_FAKE_KNOWN_APOS/home/alice'suffix/app.js:1:2)",
        ].join('\n'),
      },
      { homeDir: "/home/alice'suffix" },
    );
    expect(knownAposInQuoted).toContain(
      'at quotedKnown (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(knownAposInQuoted).not.toContain('PRIVATE_FAKE_KNOWN_APOS');
    expect(knownAposInQuoted).not.toContain('alice');

    // 回归：当系统真实 homeDir 本身含撇号/括号/`&` 时（如 C:\Users\Alice O'Connor、C:\Users\Alice (Dev)、C:\Users\Alice & Bob），
    // 已知 homeDir 锚定替换完整脱敏所有变体（反斜杠、file://、RFC3986 编码、URL query），且不误伤闭合引号。
    for (const [homeDir, samplePath, encodedPath, quoteChar, forbidden] of [
      [
        "C:\\Users\\Alice O'Connor",
        "C:\\Users\\Alice O'Connor\\app.js:1:2",
        'file:///c:/users/Alice%20O%27Connor/app.js:1:2',
        '"',
        ['Alice', 'Connor'],
      ],
      [
        'C:\\Users\\Alice (Dev)',
        'C:\\Users\\Alice (Dev)\\app.js:1:2',
        'file:///C:/Users/Alice%20%28Dev%29/app.js:1:2',
        "'",
        ['Alice', 'Dev'],
      ],
      [
        'C:\\Users\\Alice & Bob',
        'C:\\Users\\Alice & Bob\\app.js:1:2',
        'file:///C:/Users/Alice%20%26%20Bob/app.js:1:2',
        "'",
        ['Alice', 'Bob'],
      ],
    ] as const) {
      const formatted = formatMaxListenersWarning(
        {
          name: 'MaxListenersExceededWarning',
          emitter: new EventEmitter(),
          type: 'closed',
          count: 11,
          stack: [
            'MaxListenersExceededWarning: leak',
            `    at winPath (${samplePath})`,
            `    at urlPath (${encodedPath})`,
            `    at quotedPath (https://example.test/hook?token=${quoteChar}PRIVATE_VAL/${samplePath}${quoteChar}&redirect=/PRIVATE_R.js:1:2)`,
          ].join('\n'),
        },
        { homeDir },
      );
      expect(formatted).toContain('at winPath (C:\\Users\\<user>\\app.js:1:2)');
      expect(formatted).toContain('/<user>/app.js:1:2)');
      expect(formatted).toContain(
        'at quotedPath (https://example.test/hook?<redacted:url-query>:1:2)',
      );
      expect(formatted).not.toContain('PRIVATE_');
      for (const word of forbidden) {
        expect(formatted).not.toContain(word);
      }
    }

    // 回归：整类 URL/协议/eval/路径段边界（含家目录以下路径带空格的 query、fragment、userinfo、
    // data:/blob: 内联协议、嵌套 eval at、伪造 eval at、异常函数名、Windows \\?\ 长路径、段内含空格敏感键值）。
    const structuralFamilyFormatted = formatMaxListenersWarning(
      {
        name: 'MaxListenersExceededWarning',
        emitter: new EventEmitter(),
        type: 'closed',
        count: 11,
        stack: [
          'MaxListenersExceededWarning: leak',
          '    at forgedEval (eval at UserPrivatePrompt: PRIVATE_FAKE_FORGED_EVAL)',
          '    at spacePathQuery (https://example.test/hook?q=/home/alice/My Documents/PRIVATE_FAKE_QUERY_SUFFIX/app.js:1:2)',
          '    at https://example.test/hook?q=/home/alice/My Documents/PRIVATE_FAKE_BARE_SUFFIX/app.js:3:4',
          '    at fragHook (https://example.test/app.js#q=/home/alice/My Documents/PRIVATE_FAKE_FRAG:5:6)',
          '    at userinfoHook (https://alice:PRIVATE_FAKE_PASS WORD@example.com/app.js:7:8)',
          "    at dataHook (data:text/javascript,const x='PRIVATE_FAKE_INLINE':9:10)",
          '    at blobHook (blob:https://example.test/PRIVATE_FAKE_BLOB:11:12)',
          '    at Object.run (eval at outerFn (https://example.test/hook?q=/home/alice/My Documents/PRIVATE_FAKE_EVAL/app.js:1:2), <anonymous>:1:1)',
          '    at hostile (bar) (https://alice:PRIVATE_FAKE_FN_PASS@example.com/app.js?q=PRIVATE_FAKE_FN_Q:13:14)',
          '    at winExt (\\\\?\\C:\\Users\\John Smith\\app.js?q=PRIVATE_FAKE_EXT:15:16)',
          '    at segKv (https://example.test/token=PRIVATE_FAKE_SEG SPACE_TAIL/app.js:17:18)',
          '    at customEncoded (file:///D:/CustomHomes/Alice%20&%20Bob/app.js:19:20)',
        ].join('\n'),
      },
      { homeDir: 'D:\\CustomHomes\\Alice & Bob' },
    );
    expect(structuralFamilyFormatted).not.toContain('forgedEval');
    expect(structuralFamilyFormatted).toContain(
      'at spacePathQuery (https://example.test/hook?<redacted:url-query>:1:2)',
    );
    expect(structuralFamilyFormatted).toContain(
      'at https://example.test/hook?<redacted:url-query>:3:4',
    );
    expect(structuralFamilyFormatted).toContain(
      'at fragHook (https://example.test/app.js#<redacted:url-fragment>:5:6)',
    );
    expect(structuralFamilyFormatted).toContain(
      'at userinfoHook (https://<redacted:userinfo>@example.com/app.js:7:8)',
    );
    expect(structuralFamilyFormatted).toContain('at dataHook (data:<redacted>:9:10)');
    expect(structuralFamilyFormatted).toContain('at blobHook (blob:<redacted>:11:12)');
    expect(structuralFamilyFormatted).toContain(
      'at Object.run (eval at outerFn (https://example.test/hook?<redacted:url-query>:1:2), <anonymous>:1:1)',
    );
    expect(structuralFamilyFormatted).toContain(
      'at <redacted> (https://<redacted:userinfo>@example.com/app.js?<redacted:url-query>:13:14)',
    );
    expect(structuralFamilyFormatted).toContain(
      'at winExt (\\\\?\\C:\\Users\\<user>\\app.js?<redacted:url-query>:15:16)',
    );
    expect(structuralFamilyFormatted).toContain(
      'at segKv (https://example.test/token=<redacted:sensitive-field>/app.js:17:18)',
    );
    expect(structuralFamilyFormatted).toContain(
      'at customEncoded (file:///D:/CustomHomes/<user>/app.js:19:20)',
    );
    expect(structuralFamilyFormatted).not.toContain('PRIVATE_');
    expect(structuralFamilyFormatted).not.toContain('My Documents');
    expect(structuralFamilyFormatted).not.toContain('SPACE_TAIL');
    expect(structuralFamilyFormatted).not.toContain('alice');
    expect(structuralFamilyFormatted).not.toContain('Alice');
    expect(structuralFamilyFormatted).not.toContain('Bob');
    expect(structuralFamilyFormatted).not.toContain('John');
    expect(structuralFamilyFormatted).not.toContain('Smith');

    const fakeProcess = new EventEmitter();
    const seen: string[] = [];
    const dispose = installMaxListenersWarningDiagnostics(fakeProcess, (msg) => seen.push(msg), {
      homeDir: '/Users/alice',
    });
    expect(fakeProcess.listenerCount('warning')).toBe(1);
    fakeProcess.emit('warning', Object.assign(new Error('ignore'), { name: 'ExperimentalWarning' }));
    expect(seen).toHaveLength(0);

    fakeProcess.emit('warning', {
      name: 'MaxListenersExceededWarning',
      emitter: new EventEmitter(),
      type: 'data',
      count: 11,
      stack: 'MaxListenersExceededWarning\n    at attach (main.js:1:1)',
    });
    expect(seen).toEqual([
      'MaxListenersExceededWarning emitter=EventEmitter event=data count=11\n  at attach (main.js:1:1)',
    ]);

    dispose();
    dispose();
    expect(fakeProcess.listenerCount('warning')).toBe(0);
    fakeProcess.emit('warning', {
      name: 'MaxListenersExceededWarning',
      emitter: new EventEmitter(),
      type: 'data',
      count: 12,
    });
    expect(seen).toHaveLength(1);
  });

  // 回归：含空格路径的 URL 栈帧（括号帧与裸帧）以及真实 EventEmitter 触发超限告警，
  // 经 INFO 级 initLogger 落盘及 collectLogs 后，URL query 私有后缀绝不残留在落盘日志或上传记录中。
  it('含空格路径 URL 栈帧与真实 EventEmitter 触发 MaxListenersExceededWarning 时完整脱敏 URL query', async () => {
    const prevLevel = getLogLevel();
    setLogLevel('info');
    try {
      class SpacedQueryEmitter extends EventEmitter {}
      const spacedWarning = Object.assign(
        new Error(
          'Possible EventEmitter memory leak detected. 11 closed listeners added to [SpacedQueryEmitter].',
        ),
        {
          name: 'MaxListenersExceededWarning',
          emitter: new SpacedQueryEmitter(),
          type: 'closed',
          count: 11,
          stack: [
            'MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 closed listeners added to [SpacedQueryEmitter].',
            '    at _addListener (node:events:597:17)',
            '    at attachLease (https://example.test/hook?q=/home/alice/My Documents/PRIVATE_FAKE_QUERY_SUFFIX/app.js:1:42)',
            '    at https://example.test/hook?q=/home/alice/My Documents/PRIVATE_FAKE_BARE_SUFFIX/app.js:1:96',
          ].join('\n'),
        },
      );
      process.emit('warning', spacedWarning);

      // 同时触发一条真实 Node EventEmitter 超限告警，验证真实运行期 process.emitWarning 链路。
      class RealRuntimeLeakEmitter extends EventEmitter {}
      const realEmitter = new RealRuntimeLeakEmitter();
      for (let i = 0; i < 11; i++) {
        realEmitter.on('closed', () => {});
      }

      const content = await readMainLogContaining(
        'MaxListenersExceededWarning emitter=RealRuntimeLeakEmitter',
      );
      expect(content).toContain('MaxListenersExceededWarning emitter=SpacedQueryEmitter');
      expect(content).not.toContain('PRIVATE_FAKE_QUERY_SUFFIX');
      expect(content).not.toContain('PRIVATE_FAKE_BARE_SUFFIX');
      expect(content).not.toContain('My Documents');
      expect(content).not.toContain('/home/alice');

      const collected = await collectLogs(
        {
          logDir,
          listDir: (dir) => fs.promises.readdir(dir),
          openFile: async (file) => {
            const data = await fs.promises.readFile(file).catch(() => null);
            return (
              data && {
                size: async () => data.length,
                read: async (offset: number, length: number) =>
                  data.subarray(offset, offset + length),
                close: async () => {},
              }
            );
          },
          now: Date.now,
          homeDir: 'C:\\Users\\John Smith',
          joinPath: path.join,
          yieldToEventLoop: async () => {},
        },
        { reason: 'manual', anchors: [] },
      );

      const spacedMatching = collected.records.filter(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=SpacedQueryEmitter'),
      );
      expect(spacedMatching).toHaveLength(1);
      const spacedRecord = spacedMatching[0].msg;
      expect(spacedRecord).toContain('emitter=SpacedQueryEmitter event=closed count=11');
      expect(spacedRecord).toContain(
        'at attachLease (https://example.test/hook?<redacted:url-query>:1:42)',
      );
      expect(spacedRecord).toContain('at https://example.test/hook?<redacted:url-query>:1:96');
      expect(spacedRecord).not.toContain('PRIVATE_FAKE_QUERY_SUFFIX');
      expect(spacedRecord).not.toContain('PRIVATE_FAKE_BARE_SUFFIX');
      expect(spacedRecord).not.toContain('My Documents');
      expect(spacedRecord).not.toContain('/home/alice');

      const realMatching = collected.records.filter(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=RealRuntimeLeakEmitter'),
      );
      expect(realMatching).toHaveLength(1);
      expect(realMatching[0].msg).toContain(
        'emitter=RealRuntimeLeakEmitter event=closed count=11',
      );
      expect(realMatching[0].msg).toContain('node:events:');
    } finally {
      setLogLevel(prevLevel);
    }
  });
});
