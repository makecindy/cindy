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
import vm from 'node:vm';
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

  function collectTestMainLogs(homeDir: string) {
    return collectLogs(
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
        homeDir,
        joinPath: path.join,
        yieldToEventLoop: async () => {},
      },
      { reason: 'manual', anchors: [] },
    );
  }

  // 回归(#14944) + log-upload-and-redaction.md：验证默认 INFO → 正式 writer → collectLogs，
  // 帧位置采用封闭白名单投影（node: 内置、app/repo/node_modules 相对路径、安全单文件名、非 file URL 折叠），
  // 绝不输出宿主目录、家目录用户名、工作区目录名或任何 URL 内容。
  it('MaxListenersExceededWarning 在 INFO 级别落盘到 process scope 并经 collectLogs 投影调用栈且不泄露隐私', async () => {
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
        'Bearer PRIVATE_FAKE_MSG_BEARER email=alice.secret@example.com\n' +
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
          '    at BrowserWindow.once (node:internal/process/task_queues:95:5)',
          '    at WatcherManager.doStart (C:\\Users\\John Smith\\AppData\\Local\\Programs\\Cindy\\resources\\app.asar\\dist\\main\\file-browser\\watcher.js:393:12)',
          '    at WatcherManager.devStart (/Users/John Smith/SecretClientRepo/apps/desktop/src/main/file-browser/watcher.ts:393:12)',
          '    at DeviceLinkClient.connect (/Users/John Smith/SecretClientRepo/packages/device-link/src/client.ts:12:4)',
          '    at DepHook.bind (/Users/John Smith/SecretClientRepo/node_modules/@cindy/foo/index.js:10:2)',
          '    at RemoteWatchRegistry.start (C:\\Users\\John Smith\\SecretWorkspace\\remote-watch.ts:90:5)',
          '    at encodedWinPath (file:///C:/Users/John%20Smith/SecretWorkspace/encoded-watch.ts:12:3)',
          "    at lowerWinPath (file:///c:/users/Charlie O'Connor/SecretWorkspace/win-watch.ts:14:2)",
          '    at posixHomePath (/home/Jane (Dev)/SecretWorkspace/linux-watch.ts:18:4)',
          "    at urlPathCred (https://example.test/token='PRIVATE_FAKE_CREDENTIAL/home/alice'/app.js:1:66)",
          '    at urlQuerySpace (https://example.test/hook?q=/home/alice/My Documents/PRIVATE_FAKE_QUERY_SUFFIX/app.js:1:42)',
          '[2026-08-04T10:00:00.000+08:00] [INFO ] [lifecycle] PRIVATE_STACK_FORGED_HEADER',
        ].join('\n'),
      });

      process.emit('warning', warning);

      const content = await readMainLogContaining('MaxListenersExceededWarning emitter=BrowserWindow');
      for (const secret of [
        'PRIVATE_FAKE_EMITTER_TOKEN',
        'PRIVATE_WINDOW_TITLE',
        'PRIVATE_USER_MESSAGE',
        'PRIVATE_FAKE_MSG_BEARER',
        'PRIVATE_MSG_AT_LINE',
        'forgedFromMsg',
        'PRIVATE_FAKE_CREDENTIAL',
        'PRIVATE_FAKE_QUERY_SUFFIX',
        'PRIVATE_STACK_FORGED_HEADER',
        'SecretClientRepo',
        'SecretWorkspace',
        'My Documents',
        'example.test',
        'John',
        'Smith',
        'Charlie',
        'Connor',
        'Jane',
        '(Dev)',
        'alice.secret@example.com',
      ]) {
        expect(content, `on-disk log leaked ${secret}`).not.toContain(secret);
      }

      const collected = await collectTestMainLogs('C:\\Users\\John Smith');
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
      expect(record).toContain('at BrowserWindow.once (node:internal/process/task_queues:95:5)');
      expect(record).toContain(
        'at WatcherManager.doStart (<app>/dist/main/file-browser/watcher.js:393:12)',
      );
      expect(record).toContain(
        'at WatcherManager.devStart (<repo>/apps/desktop/src/main/file-browser/watcher.ts:393:12)',
      );
      expect(record).toContain(
        'at DeviceLinkClient.connect (<repo>/packages/device-link/src/client.ts:12:4)',
      );
      expect(record).toContain('at DepHook.bind (<node_modules>/@cindy/foo/index.js:10:2)');
      expect(record).toContain('at RemoteWatchRegistry.start (<file>/remote-watch.ts:90:5)');
      expect(record).toContain('at encodedWinPath (<file>/encoded-watch.ts:12:3)');
      expect(record).toContain('at lowerWinPath (<file>/win-watch.ts:14:2)');
      expect(record).toContain('at posixHomePath (<file>/linux-watch.ts:18:4)');
      expect(record).toContain('at urlPathCred (https:<redacted>:1:66)');
      expect(record).toContain('at urlQuerySpace (https:<redacted>:1:42)');
      expect(record).not.toContain('PRIVATE_');
      expect(record).not.toContain('SecretClientRepo');
      expect(record).not.toContain('SecretWorkspace');
      expect(record).not.toContain('example.test');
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

  // 回归：用真实 Node vm.runInNewContext + 真实 EventEmitter 触发超限告警，端到端覆盖
  // URL path 跨斜杠引号凭证、含 `#` 的自定义 Windows 家目录、以及本地路径跨斜杠引号凭证三类复现，
  // 经默认 INFO 落盘与 collectLogs 后均不泄露敏感内容或用户名。
  it('真实 VM 与 EventEmitter 触发 MaxListenersExceededWarning 时不泄露 URL path 凭证与含 # 自定义家目录', async () => {
    const prevLevel = getLogLevel();
    const homedirSpy = vi.spyOn(os, 'homedir').mockReturnValue('D:\\CustomHomes\\Alice # Smith');
    setLogLevel('info');
    try {
      class VmUrlPathLeakEmitter extends EventEmitter {}
      vm.runInNewContext(
        `const emitter = new TargetEmitter(); for (let i = 0; i < 11; i++) emitter.on('closed', () => {});`,
        { TargetEmitter: VmUrlPathLeakEmitter },
        {
          filename: "https://example.test/token='PRIVATE_FAKE_CREDENTIAL/home/alice'/app.js",
        },
      );
      await readMainLogContaining('MaxListenersExceededWarning emitter=VmUrlPathLeakEmitter');

      class VmHashHomeLeakEmitter extends EventEmitter {}
      vm.runInNewContext(
        `const emitter = new TargetEmitter(); for (let i = 0; i < 11; i++) emitter.on('closed', () => {});`,
        { TargetEmitter: VmHashHomeLeakEmitter },
        { filename: 'D:\\CustomHomes\\Alice # Smith\\app.js' },
      );
      await readMainLogContaining('MaxListenersExceededWarning emitter=VmHashHomeLeakEmitter');

      class VmLocalCredLeakEmitter extends EventEmitter {}
      vm.runInNewContext(
        `const emitter = new TargetEmitter(); for (let i = 0; i < 11; i++) emitter.on('closed', () => {});`,
        { TargetEmitter: VmLocalCredLeakEmitter },
        { filename: "/tmp/token='PRIVATE_FAKE_LOCAL_CRED/home/bob'/app.js" },
      );
      const content = await readMainLogContaining(
        'MaxListenersExceededWarning emitter=VmLocalCredLeakEmitter',
      );

      for (const secret of [
        'PRIVATE_FAKE_CREDENTIAL',
        'PRIVATE_FAKE_LOCAL_CRED',
        'example.test',
        'CustomHomes',
        'Alice',
        'Smith',
        '/home/alice',
        '/home/bob',
      ]) {
        expect(content, `on-disk log leaked ${secret}`).not.toContain(secret);
      }

      const collected = await collectTestMainLogs('D:\\CustomHomes\\Alice # Smith');

      const urlRec = collected.records.find(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=VmUrlPathLeakEmitter'),
      );
      expect(urlRec?.msg).toContain('emitter=VmUrlPathLeakEmitter event=closed count=11');
      expect(urlRec?.msg).toContain('https:<redacted>:1:');
      expect(urlRec?.msg).not.toContain('PRIVATE_FAKE_CREDENTIAL');
      expect(urlRec?.msg).not.toContain('alice');
      expect(urlRec?.msg).not.toContain('example.test');

      const hashHomeRec = collected.records.find(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=VmHashHomeLeakEmitter'),
      );
      expect(hashHomeRec?.msg).toContain('emitter=VmHashHomeLeakEmitter event=closed count=11');
      expect(hashHomeRec?.msg).toContain('<file>/app.js:1:');
      expect(hashHomeRec?.msg).not.toContain('Alice');
      expect(hashHomeRec?.msg).not.toContain('Smith');
      expect(hashHomeRec?.msg).not.toContain('CustomHomes');

      const localCredRec = collected.records.find(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=VmLocalCredLeakEmitter'),
      );
      expect(localCredRec?.msg).toContain('emitter=VmLocalCredLeakEmitter event=closed count=11');
      expect(localCredRec?.msg).toContain('<redacted>:1:');
      expect(localCredRec?.msg).not.toContain('PRIVATE_FAKE_LOCAL_CRED');
      expect(localCredRec?.msg).not.toContain('bob');

      // 回归(UNC 短用户名家目录)：os.homedir() 为 \\corp\apps\desktop\Al 时，真实 VM/EventEmitter 告警
      // 经 INFO 落盘与 collectLogs 后不得把 UNC 家目录里的 apps/desktop 误认作仓库锚点而泄露 Al。
      homedirSpy.mockReturnValue('\\\\corp\\apps\\desktop\\Al');
      class VmUncShortUserEmitter extends EventEmitter {}
      // Vitest 的 vite-node source-map 钩子会在读 warning.stack 时对栈帧路径调 fs.existsSync；
      // 在 Windows 上对不存在的 UNC 路径 \\corp\... 会触发 SMB 网络解析并同步阻塞事件循环 >2s。
      // 仅在触发与派发这条真实 warning 期间切回 V8 原生栈格式（也是打包后生产环境的真实路径）。
      const prevPrepareStackTrace = Error.prepareStackTrace;
      let onWarning: (() => void) | undefined;
      try {
        Reflect.deleteProperty(Error, 'prepareStackTrace');
        const warningHandled = new Promise<void>((resolve) => {
          onWarning = () => resolve();
          process.once('warning', onWarning);
        });
        vm.runInNewContext(
          `const emitter = new TargetEmitter(); for (let i = 0; i < 11; i++) emitter.on('closed', () => {});`,
          { TargetEmitter: VmUncShortUserEmitter },
          { filename: '\\\\corp\\apps\\desktop\\Al\\app.js' },
        );
        await warningHandled;
      } finally {
        if (onWarning) process.removeListener('warning', onWarning);
        if (prevPrepareStackTrace) {
          Error.prepareStackTrace = prevPrepareStackTrace;
        } else {
          Reflect.deleteProperty(Error, 'prepareStackTrace');
        }
      }
      const uncContent = await readMainLogContaining(
        'MaxListenersExceededWarning emitter=VmUncShortUserEmitter',
      );
      const uncDiskLine = uncContent.slice(
        uncContent.indexOf('MaxListenersExceededWarning emitter=VmUncShortUserEmitter'),
      );
      expect(uncDiskLine).toContain('<file>/app.js:1:');
      expect(uncDiskLine).not.toContain('apps/desktop/Al');
      expect(uncDiskLine).not.toContain('/Al/');
      expect(uncDiskLine).not.toContain('\\Al\\');
      expect(uncDiskLine).not.toContain('corp');

      const uncCollected = await collectTestMainLogs('\\\\corp\\apps\\desktop\\Al');
      const uncRec = uncCollected.records.find(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=VmUncShortUserEmitter'),
      );
      expect(uncRec?.msg).toContain('emitter=VmUncShortUserEmitter event=closed count=11');
      expect(uncRec?.msg).toContain('<file>/app.js:1:');
      expect(uncRec?.msg).not.toContain('apps/desktop/Al');
      expect(uncRec?.msg).not.toContain('Al');
      expect(uncRec?.msg).not.toContain('corp');

      // 回归(伪造 node:// 虚拟脚本)：VM filename 为 node://private.example.test/PRIVATE_PATH/worker.js 时，
      // 经 INFO 落盘与 collectLogs 后必须整体折叠为 <redacted>，不得当作 Node 内置模块透出域名或私有路径。
      class VmFakeNodeUrlEmitter extends EventEmitter {}
      vm.runInNewContext(
        `const emitter = new TargetEmitter(); for (let i = 0; i < 11; i++) emitter.on('closed', () => {});`,
        { TargetEmitter: VmFakeNodeUrlEmitter },
        { filename: 'node://private.example.test/PRIVATE_PATH/worker.js' },
      );
      const fakeNodeContent = await readMainLogContaining(
        'MaxListenersExceededWarning emitter=VmFakeNodeUrlEmitter',
      );
      const fakeNodeDiskLine = fakeNodeContent.slice(
        fakeNodeContent.indexOf('MaxListenersExceededWarning emitter=VmFakeNodeUrlEmitter'),
      );
      expect(fakeNodeDiskLine).toContain('<redacted>:1:');
      expect(fakeNodeDiskLine).not.toContain('private.example.test');
      expect(fakeNodeDiskLine).not.toContain('PRIVATE_PATH');
      expect(fakeNodeDiskLine).not.toContain('worker.js');

      const fakeNodeCollected = await collectTestMainLogs('\\\\corp\\apps\\desktop\\Al');
      const fakeNodeRec = fakeNodeCollected.records.find(
        (r) =>
          r.scope === 'process' &&
          r.level === 'WARN' &&
          r.msg.includes('MaxListenersExceededWarning emitter=VmFakeNodeUrlEmitter'),
      );
      expect(fakeNodeRec?.msg).toContain('emitter=VmFakeNodeUrlEmitter event=closed count=11');
      expect(fakeNodeRec?.msg).toContain('<redacted>:1:');
      expect(fakeNodeRec?.msg).not.toContain('private.example.test');
      expect(fakeNodeRec?.msg).not.toContain('PRIVATE_PATH');
      expect(fakeNodeRec?.msg).not.toContain('worker.js');
    } finally {
      homedirSpy.mockRestore();
      setLogLevel(prevLevel);
    }
  });

  it('MaxListenersExceededWarning 封闭白名单投影与监听器生命周期边界矩阵', () => {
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
        expected:
          'MaxListenersExceededWarning emitter=WebContents event=<redacted> count=12\n  stack=<unavailable>',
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
          'MaxListenersExceededWarning emitter=UnknownEmitter event=<redacted> count=15\n  at customFn (<file>/app.js:10:2)',
      },
      {
        label: '多行事件名夹带伪造帧且 message 被篡改时，伪造行绝不穿透到堆栈',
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
          '  at realCaller (<file>/app.ts:42:9)',
        ].join('\n'),
      },
      {
        label: 'Promise.all (index N) 与嵌套 eval at 帧保留结构且不泄露来源',
        warning: {
          name: 'MaxListenersExceededWarning',
          emitter: new EventEmitter(),
          type: 'closed',
          count: 11,
          message:
            'Possible EventEmitter memory leak detected. 11 closed listeners added to [EventEmitter].',
          stack: [
            'MaxListenersExceededWarning: Possible EventEmitter memory leak detected. 11 closed listeners added to [EventEmitter].',
            '    at _addListener (node:events:597:17)',
            '    at async Promise.all (index 0)',
            '    at Object.run (eval at outerFn (https://example.test/hook?q=PRIVATE_FAKE_EVAL:1:2), <anonymous>:1:1)',
            '    at hostile (bar) (data:text/javascript,PRIVATE_FAKE_INLINE:3:4)',
          ].join('\n'),
        },
        expected: [
          'MaxListenersExceededWarning emitter=EventEmitter event=closed count=11',
          '  at _addListener (node:events:597:17)',
          '  at async Promise.all (index 0)',
          '  at Object.run (eval at outerFn (https:<redacted>:1:2), <anonymous>:1:1)',
          '  at <redacted> (data:<redacted>:3:4)',
        ].join('\n'),
      },
    ];

    for (const tc of cases) {
      expect(formatMaxListenersWarning(tc.warning, { homeDir: '/Users/alice' }), tc.label).toBe(
        tc.expected,
      );
    }

    // 锚点防绕过、自定义家目录（含 # / 短用户名 / 含 apps/desktop / 大小写差异）、
    // 协议折叠、嵌入式协议与与关键字重名的用户名矩阵。
    const matrix: Array<{
      label: string;
      homeDir: string;
      frame: string;
      expected: string;
      forbidden: string[];
    }> = [
      {
        label: '自定义家目录本身包含 apps/desktop 与 #，不误判为仓库锚点',
        homeDir: 'D:\\apps\\desktop\\Alice # Smith',
        frame: '    at run (D:\\apps\\desktop\\Alice # Smith\\SecretDir\\app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Alice', 'Smith', 'SecretDir', 'apps/desktop'],
      },
      {
        label: '自定义家目录为 2 字符短用户名且含 apps/desktop，同样不误判为仓库锚点',
        homeDir: 'D:\\apps\\desktop\\al',
        frame: '    at run (D:\\apps\\desktop\\al\\SecretDir\\app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['SecretDir', 'apps/desktop'],
      },
      {
        label: 'Windows UNC 短用户名家目录含 apps/desktop 时完整折叠前缀，不泄露用户名',
        homeDir: '\\\\corp\\apps\\desktop\\Al',
        frame: '    at run (\\\\corp\\apps\\desktop\\Al\\app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Al', 'corp', 'apps/desktop'],
      },
      {
        label: 'UNC 短用户名家目录的斜杠/大小写变体与点段均先折叠家目录',
        homeDir: '\\\\corp\\apps\\desktop\\Al',
        frame: '    at run (//CORP/./Apps/Desktop/al/sub/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['al', 'Al', 'CORP', 'corp', 'apps/desktop', 'sub'],
      },
      {
        label: 'UNC 扩展长路径与 4 斜杠 file:// UNC 均折叠短用户名家目录',
        homeDir: '\\\\corp\\apps\\desktop\\Al',
        frame: '    at run (file:////corp/apps/desktop/Al/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Al', 'corp', 'apps/desktop'],
      },
      {
        label: '\\\\?\\UNC 与 file:////?/UNC 扩展长路径均折叠短用户名家目录',
        homeDir: '\\\\corp\\apps\\desktop\\Al',
        frame: '    at run (file:////?/UNC/corp/apps/desktop/Al/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Al', 'corp', 'apps/desktop'],
      },
      {
        label: 'UNC 家目录下真实仓库路径仍正常投影为 <repo>/apps/desktop/...',
        homeDir: '\\\\corp\\apps\\desktop\\Al',
        frame: '    at run (\\\\corp\\apps\\desktop\\Al\\work\\apps\\desktop\\src\\main\\watcher.ts:9:2)',
        expected: '  at run (<repo>/apps/desktop/src/main/watcher.ts:9:2)',
        forbidden: ['Al', 'corp', 'work'],
      },
      {
        label: 'localhost UNC 家目录与 file://localhost/<share> 路径一致折叠',
        homeDir: '\\\\localhost\\apps\\desktop\\Al',
        frame: '    at run (file://localhost/apps/desktop/Al/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Al', 'localhost', 'apps/desktop'],
      },
      {
        label: '非当前家目录的 UNC/WSL Users/home 路径跳过服务器/共享/用户名段',
        homeDir: 'C:\\Users\\Bob',
        frame: '    at run (\\\\wsl.localhost\\Ubuntu\\home\\packages\\Al\\app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Al', 'packages', 'Ubuntu', 'wsl.localhost'],
      },
      {
        label: 'file:// 部分百分号编码（pathToFileURL 保留逗号）仍匹配家目录前缀',
        homeDir: 'D:\\My, Work\\apps\\desktop\\Al',
        frame: '    at run (file:///D:/My,%20Work/apps/desktop/Al/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['Al', 'My', 'Work', 'apps/desktop'],
      },
      {
        label: '含路径穿越段（.. 或 %2e%2e）与编码分隔符（%5C）时整条 fail-closed',
        homeDir: '\\\\corp\\apps\\desktop\\Al',
        frame: '    at run (\\\\corp\\foo\\..\\apps\\desktop\\Al\\app.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['Al', 'corp', 'apps/desktop'],
      },
      {
        label: 'file:// 含编码路径分隔符 %5C 时整条 fail-closed',
        homeDir: 'D:\\foo\\bar\\apps\\desktop\\Al',
        frame: '    at run (file:///D:/foo%5Cbar/apps/desktop/Al/app.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['Al', 'foo', 'bar', 'apps/desktop'],
      },
      {
        label: '标准家目录用户名恰好叫 packages，不误判为仓库锚点',
        homeDir: '/Users/packages',
        frame: '    at run (/Users/packages/SecretDir/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['packages', 'SecretDir'],
      },
      {
        label: 'file:// 下 Windows 大小写不匹配且含 .js# 的自定义家目录不截断泄露',
        homeDir: 'D:\\CustomHomes\\Alice.js#Smith',
        frame: '    at run (file:///D:/CustomHomes/alice.js#smith/app.js:1:2)',
        expected: '  at run (<file>/app.js:1:2)',
        forbidden: ['alice', 'Alice', 'Smith', 'CustomHomes'],
      },
      {
        label: 'file:// 百分号编码自定义家目录 + query 投影到合法仓库锚点',
        homeDir: 'D:\\CustomHomes\\Alice # Smith',
        frame:
          '    at run (file:///D:/CustomHomes/Alice%20%23%20Smith/apps/desktop/src/main/watcher.ts?v=123:10:5)',
        expected: '  at run (<repo>/apps/desktop/src/main/watcher.ts:10:5)',
        forbidden: ['Alice', 'Smith', 'CustomHomes', 'v=123'],
      },
      {
        label: 'Windows 长路径前缀 \\\\?\\ 与 file:////?/ 正常投影',
        homeDir: 'D:\\CustomHomes\\Alice # Smith',
        frame: '    at run (file:////?/D:/CustomHomes/Alice # Smith/app.js:3:4)',
        expected: '  at run (<file>/app.js:3:4)',
        forbidden: ['Alice', 'Smith', 'CustomHomes'],
      },
      {
        label: '非本机 host/userinfo 的 file:// URL 直接折叠',
        homeDir: '/Users/alice',
        frame: '    at run (file://alice:PRIVATE_FAKE_PASS@corp.invalid/app.js:1:2)',
        expected: '  at run (file:<redacted>:1:2)',
        forbidden: ['PRIVATE_FAKE_PASS', 'corp.invalid', 'alice'],
      },
      {
        label: '伪造仓库锚点夹带敏感字段或非法段时整条 fail-closed',
        homeDir: '/Users/alice',
        frame: "    at run (/tmp/apps/desktop/token='PRIVATE_FAKE_CRED/home/bob'/app.js:1:2)",
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['PRIVATE_FAKE_CRED', 'bob', 'apps/desktop'],
      },
      {
        label: '本地路径嵌入 https:// 协议时 fail-closed',
        homeDir: '/Users/alice',
        frame:
          '    at run (/tmp/https://alice:PRIVATE_FAKE_PASS@evil.invalid/apps/desktop/src/a.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['PRIVATE_FAKE_PASS', 'evil.invalid', 'alice'],
      },
      {
        label: '伪造 node: 模块带查询参数或路径穿越时 fail-closed',
        homeDir: 'C:\\Users\\alice',
        frame: '    at run (node:events?token=PRIVATE_FAKE_NODE:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['PRIVATE_FAKE_NODE', 'node:events'],
      },
      {
        label: '带主机部分的 node:// URL 不得当作 Node 内置模块放行',
        homeDir: 'C:\\Users\\alice',
        frame: '    at run (node://private.example.test/PRIVATE_PATH/worker.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['private.example.test', 'PRIVATE_PATH', 'worker.js', 'node://'],
      },
      {
        label: '未确认的自定义 node: 与伪造 node:internal 路径均 fail-closed',
        homeDir: 'C:\\Users\\alice',
        frame: '    at run (node:internal/PRIVATE_ORG/secret.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['PRIVATE_ORG', 'secret.js', 'node:internal'],
      },
      {
        label: '非内置单冒号 node:private.example.test 路径同样 fail-closed',
        homeDir: 'C:\\Users\\alice',
        frame: '    at run (node:private.example.test/PRIVATE_PATH/worker.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['private.example.test', 'PRIVATE_PATH', 'worker.js'],
      },
      {
        label: '未知自定义协议与 blob/ws 协议均不泄露载荷',
        homeDir: '/Users/alice',
        frame: '    at run (secret-proto://PRIVATE_FAKE_SCHEME/app.js:1:2)',
        expected: '  at run (<redacted>:1:2)',
        forbidden: ['PRIVATE_FAKE_SCHEME', 'secret-proto'],
      },
      {
        label: '用户名与 file/Main 重名时不误伤 file:// 或 src/main 合法路径',
        homeDir: 'C:\\Users\\Main',
        frame:
          '    at run (file:///C:/Users/Main/apps/desktop/src/main/file-browser/watcher.ts:12:3)',
        expected: '  at run (<repo>/apps/desktop/src/main/file-browser/watcher.ts:12:3)',
        forbidden: ['C:/Users', 'Main'],
      },
      {
        label: '用户名叫 file 时不破坏 file:// 协议识别',
        homeDir: '/Users/file',
        frame: '    at run (file:///Users/file/apps/desktop/src/main/watcher.ts:8:1)',
        expected: '  at run (<repo>/apps/desktop/src/main/watcher.ts:8:1)',
        forbidden: ['/Users/file'],
      },
    ];

    for (const item of matrix) {
      const formatted = formatMaxListenersWarning(
        {
          name: 'MaxListenersExceededWarning',
          emitter: new EventEmitter(),
          type: 'closed',
          count: 11,
          stack: `MaxListenersExceededWarning: leak\n${item.frame}`,
        },
        { homeDir: item.homeDir },
      );
      expect(formatted, item.label).toContain(item.expected);
      for (const secret of item.forbidden) {
        expect(formatted, `${item.label} leaked ${secret}`).not.toContain(secret);
      }
    }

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
      'MaxListenersExceededWarning emitter=EventEmitter event=data count=11\n  at attach (<file>/main.js:1:1)',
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
});
