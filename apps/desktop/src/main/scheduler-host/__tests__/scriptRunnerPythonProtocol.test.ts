/**
 * 跨语言协议常驻验收:scheduler-host/python-client 的权威 Python 客户端
 * (protocol.py / maker_client.py / demo.py)对接真实 ScriptScheduleRunner,
 * 锁住 cindy-script/1 两端实现的兼容性(帧格式、UTF-8、stdout 纪律、
 * 能力降级)。协议或模板任何一端改动破坏兼容,这里先红。
 *
 * 机器上没有可用的 python 时整组 skip(不阻塞无 Python 的 CI 环境)。
 */
import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FireContext, Schedule, ScriptCapability } from '@cindy/maker-scheduler';

import { ScriptScheduleRunner, type ScriptCapabilityBroker } from '../script-runner.desktop';

const PYTHON_CLIENT_DIR = fileURLToPath(new URL('../python-client/', import.meta.url));

const tmp = mkdtempSync(path.join(tmpdir(), 'cindy-script-proto-'));

// Python writes its bytecode cache under HOME (macOS: ~/Library/Caches/com.apple.python). Every
// Python this file starts, the script runner's included (it passes HOME and USERPROFILE through),
// gets a home inside the fixture instead of the test runner's.
const fixtureHome = path.join(tmp, 'home');
mkdirSync(fixtureHome);
const runnerHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
process.env.HOME = fixtureHome;
process.env.USERPROFILE = fixtureHome;

afterAll(() => {
  for (const [name, value] of Object.entries(runnerHome)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  rmSync(tmp, { recursive: true, force: true });
});

function detectPython(): { command: string; executable: string } | null {
  // Windows: pyenv shim is a .bat, which spawnSync cannot start without a shell;
  // cmd re-splits arguments, so the probe runs from a file instead of `-c` code.
  const useShell = process.platform === 'win32';
  const probeFile = path.join(tmp, 'python-probe.py');
  writeFileSync(probeFile, 'import json, sys\nprint(json.dumps(sys.executable))\n', 'utf8');
  for (const cmd of ['python', 'python3']) {
    try {
      const probe = spawnSync(cmd, ['-S', probeFile], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
        shell: useShell,
      });
      if (probe.status !== 0) continue;
      const executable: unknown = JSON.parse(probe.stdout);
      if (typeof executable === 'string' && path.isAbsolute(executable)) {
        return { command: cmd, executable };
      }
    } catch {
      // try next candidate
    }
  }
  return null;
}

const PYTHON = detectPython();

function schedule(command: string): Schedule {
  return {
    id: 'py-protocol',
    name: 'py protocol',
    prompt: '',
    executionMode: 'script',
    scriptConfig: { command, capabilities: ['jira.read'], timeoutMs: 30_000 },
    kind: 'cron',
    cronExpr: '0 9 * * *',
    timezone: 'Asia/Shanghai',
    recurring: true,
    manual: false,
    agentKind: 'codex',
    model: 'gpt-5.5',
    workspaceKind: 'project',
    workingDir: tmp,
    useWorktree: false,
    persistentSession: false,
    silentWhenIdle: false,
    notify: { desktop: false, feishu: false },
    status: 'active',
    createdAt: 1,
    updatedAt: 1,
  };
}

/** 与真 broker 同语义的能力检查 stub:granted 之外的方法抛 CAPABILITY_DENIED。 */
function stubBroker(): ScriptCapabilityBroker {
  return {
    async call(request, granted: ReadonlySet<ScriptCapability>) {
      if (request.method === 'host.capabilities') {
        return { protocol: 'cindy-script/1', granted: [...granted].sort(), methods: [] };
      }
      const need: Record<string, ScriptCapability> = {
        'jira.get': 'jira.read',
        'jira.search_jql': 'jira.read',
        'jira.add_comment': 'jira.comment',
        'feishu.recent_chats': 'feishu.read',
        'feishu.recent_messages': 'feishu.read',
        'sessions.dispatch': 'sessions.dispatch',
      };
      const capability = need[request.method];
      if (!capability || !granted.has(capability)) {
        throw Object.assign(new Error(`capability not granted: ${capability}`), {
          code: 'CAPABILITY_DENIED',
        });
      }
      if (request.method === 'jira.get') {
        return { key: 'DING-1', fields: { summary: '登录"崩溃"了' } };
      }
      throw Object.assign(new Error('unexpected method'), { code: 'METHOD_NOT_FOUND' });
    },
  };
}

async function waitFor(predicate: () => boolean, timeoutMs = 10_000): Promise<void> {
  const started = Date.now();
  while (!predicate()) {
    if (Date.now() - started > timeoutMs) throw new Error('waitFor timeout');
    // real-wait: 轮询真实子进程产生的帧/文件，间隔与上限都只是调度与兜底
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/**
 * 释放测试子进程：失败路径（waitFor 超时等）可能让常驻 Python 进程仍在运行，
 * 必须先终止并等 close（stdio 句柄释放），afterAll 才能清理工作目录；
 * Windows 上句柄未释放会导致目录删除 EBUSY。
 */
async function disposeChild(child: ChildProcess): Promise<void> {
  if (child.exitCode === null && child.signalCode === null) child.kill();
  await new Promise<void>((resolve) => {
    const alreadyExited = child.exitCode !== null || child.signalCode !== null;
    const timer = setTimeout(resolve, alreadyExited ? 1_000 : 5_000);
    child.once('close', () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

describe.skipIf(!PYTHON)('script automation Python client', () => {
  it('uses the Cindy protocol with a current host and keeps the legacy protocol with an older host', () => {
    cpSync(path.join(PYTHON_CLIENT_DIR, 'protocol.py'), path.join(tmp, 'protocol.py'));
    const {
      CINDY_SCRIPT_PROTOCOL: _cindyProtocol,
      XDT_MAKER_SCRIPT_PROTOCOL: _legacyProtocol,
      ...baseEnv
    } = process.env;
    const startFrame = `${JSON.stringify({
      protocol: 'xdt-maker-script/1',
      type: 'start',
      context: {},
    })}\n`;
    const runClient = (env: NodeJS.ProcessEnv): Record<string, unknown> => {
      const startedAt = performance.now();
      const probe = spawnSync(
        PYTHON!.executable,
        [
          // Only the stdlib and the fixture are needed. Skip machine-specific site startup.
          '-S',
          '-c',
          // This probe checks protocol negotiation, not OS pipe delivery. Use
          // in-memory streams so a Windows spawnSync stdin stall cannot mask
          // its assertions. The runner tests below retain real duplex stdio.
          [
            'import io, sys',
            'from protocol import DuplexClient',
            'writer = io.StringIO()',
            'DuplexClient(reader=io.StringIO(sys.argv[1]), writer=writer).emit_complete("ok")',
            'sys.stdout.write(writer.getvalue())',
          ].join('\n'),
          startFrame,
        ],
        {
          cwd: tmp,
          env: { ...baseEnv, ...env, PYTHONUTF8: '1' },
          stdio: ['ignore', 'pipe', 'pipe'],
          encoding: 'utf8',
          windowsHide: true,
          timeout: 10_000,
        },
      );
      const diagnostics = {
        host: env.CINDY_SCRIPT_PROTOCOL ? 'current' : 'legacy',
        executable: PYTHON!.executable,
        elapsedMs: Math.round(performance.now() - startedAt),
        status: probe.status,
        signal: probe.signal,
        error: probe.error?.message,
        stderr: probe.stderr,
      };
      // Successful worker output is suppressed. The unit shard uploads the whole
      // timings directory; its aggregation script reads only .json files.
      const timings = process.env.XDT_VITEST_FILE_TIMINGS;
      if (timings) {
        const directory = path.dirname(timings);
        mkdirSync(directory, { recursive: true });
        writeFileSync(
          path.join(directory, `python-negotiation-${diagnostics.host}.txt`),
          `${JSON.stringify(diagnostics)}\n`,
        );
      }
      expect(probe.status, JSON.stringify(diagnostics)).toBe(0);
      return JSON.parse(probe.stdout.trim()) as Record<string, unknown>;
    };

    expect(runClient({
      CINDY_SCRIPT_PROTOCOL: '1',
      XDT_MAKER_SCRIPT_PROTOCOL: '1',
    })).toEqual({ protocol: 'cindy-script/1', type: 'complete', resultText: 'ok', primarySessionId: null });
    expect(runClient({ XDT_MAKER_SCRIPT_PROTOCOL: '1' }))
      .toEqual({ protocol: 'xdt-maker-script/1', type: 'complete', resultText: 'ok', primarySessionId: null });
  });

  it('demo.py completes a full run: granted capability succeeds, denied one degrades', async () => {
    for (const file of ['protocol.py', 'maker_client.py', 'demo.py']) {
      cpSync(path.join(PYTHON_CLIENT_DIR, file), path.join(tmp, file));
    }
    const logInfo = vi.fn();
    const runner = new ScriptScheduleRunner({
      broker: stubBroker(),
      logger: { info: logInfo, warn: vi.fn(), error: vi.fn() },
    });
    const ctx: FireContext = { runId: 'run-1', firedAt: Date.now(), signal: new AbortController().signal };
    const result = await runner.fire(schedule(`${PYTHON!.command} demo.py`), ctx);

    // jira.read 已授予且响应含中文 + 转义引号(锁 UTF-8 编码链路)
    expect(result.resultText).toContain('jira ok');
    expect(result.resultText).toContain('登录"崩溃"了');
    // feishu.read 未授予:demo 经 host.capabilities 自省后优雅降级而不是整轮失败
    expect(result.resultText).toContain('feishu skipped (not granted)');
    // demo 的 stderr 诊断被宿主截留进日志
    const completedLog = logInfo.mock.calls.find((c) => String(c[0]).includes('script completed'));
    expect(String((completedLog?.[1] as { stderr?: string })?.stderr ?? '')).toContain('run=run-1');
  }, 30_000);

  it('stray stdout noise (script print + child process) never corrupts the protocol channel', async () => {
    for (const file of ['protocol.py', 'maker_client.py']) {
      cpSync(path.join(PYTHON_CLIENT_DIR, file), path.join(tmp, file));
    }
    writeFileSync(
      path.join(tmp, 'noisy.py'),
      [
        'import subprocess',
        'import sys',
        'import maker_client',
        'print("stray before rpc")',
        'subprocess.run([sys.executable, "-c", "print(\'child noise\')"], check=True)',
        'issue = maker_client.jira_issue_get("DING-1")',
        'print("stray after rpc")',
        'maker_client.emit_complete("ok=" + issue["key"])',
        '',
      ].join('\n'),
      'utf8',
    );
    const logInfo = vi.fn();
    const runner = new ScriptScheduleRunner({
      broker: stubBroker(),
      logger: { info: logInfo, warn: vi.fn(), error: vi.fn() },
    });
    const ctx: FireContext = { runId: 'run-2', firedAt: Date.now(), signal: new AbortController().signal };
    const result = await runner.fire(schedule(`${PYTHON!.command} noisy.py`), ctx);

    expect(result.resultText).toBe('ok=DING-1');
    const completedLog = logInfo.mock.calls.find((c) => String(c[0]).includes('script completed'));
    const stderrCapture = String((completedLog?.[1] as { stderr?: string })?.stderr ?? '');
    expect(stderrCapture).toContain('stray before rpc');
    expect(stderrCapture).toContain('child noise');
    expect(stderrCapture).toContain('stray after rpc');
  }, 30_000);

  it('jira wrappers forward body_adf / out_file unchanged, omit absent optional params', async () => {
    // 跨语言验收:Python 封装构造的 params 原样进 broker 协议帧——body_adf 拼错
    // 键名/漏传、可选参数缺省时误传,这里先红(broker 单测看不到 Python 侧)。
    for (const file of ['protocol.py', 'maker_client.py']) {
      cpSync(path.join(PYTHON_CLIENT_DIR, file), path.join(tmp, file));
    }
    writeFileSync(
      path.join(tmp, 'adf_comment.py'),
      [
        'import maker_client',
        'adf = {"type":"doc","version":1,"content":[{"type":"paragraph","content":[{"type":"mention","attrs":{"id":"acc-1"}}]}]}',
        'maker_client.jira_issue_add_comment("DING-2", body_adf=adf)',
        'maker_client.jira_issues_search_jql("project = DING", out_file="reports/jira.json")',
        'maker_client.jira_issue_get("DING-3", out_file="issue.json")',
        'maker_client.emit_complete("ok")',
        '',
      ].join('\n'),
      'utf8',
    );
    const seen: Array<{ method: string; params: Record<string, unknown> }> = [];
    const broker: ScriptCapabilityBroker = {
      async call(request) {
        seen.push({ method: request.method, params: request.params });
        return { ok: true };
      },
    };
    const runner = new ScriptScheduleRunner({ broker, logger: {} });
    const sched = schedule(`${PYTHON!.command} adf_comment.py`);
    sched.scriptConfig = {
      command: `${PYTHON!.command} adf_comment.py`,
      capabilities: ['jira.read', 'jira.comment'],
      timeoutMs: 30_000,
    };
    const ctx: FireContext = { runId: 'run-3', firedAt: Date.now(), signal: new AbortController().signal };
    await runner.fire(sched, ctx);

    // toEqual 精确锁键集合:body_adf 原样在、body_text 缺席;可选参数缺省时不出现在 params。
    expect(seen).toEqual([
      {
        method: 'jira.add_comment',
        params: {
          issue_key: 'DING-2',
          body_adf: {
            type: 'doc',
            version: 1,
            content: [{ type: 'paragraph', content: [{ type: 'mention', attrs: { id: 'acc-1' } }] }],
          },
        },
      },
      { method: 'jira.search_jql', params: { jql: 'project = DING', out_file: 'reports/jira.json' } },
      { method: 'jira.get', params: { issue_key: 'DING-3', out_file: 'issue.json' } },
    ]);
  }, 30_000);
});

/**
 * 持续运行(resident)跨语言验收:假宿主(本测试)驱动真实 Python 客户端的
 * run_events 事件循环——ready 声明、event/event_result 往返、state 读写
 * 跨语言参数、cancel 应答、自动心跳、stop 后干净退出。宿主侧编解码由
 * scriptProtocol.test.ts 单测锁定;监督器接管真实 Runner 驱动后再补全链路。
 */
describe.skipIf(!PYTHON)('resident Python client event loop', () => {
  it('readies, serves events with state roundtrip, answers cancel, beats, and exits cleanly on stop', async () => {
    for (const file of ['protocol.py', 'maker_client.py']) {
      cpSync(path.join(PYTHON_CLIENT_DIR, file), path.join(tmp, file));
    }
    writeFileSync(
      path.join(tmp, 'resident_demo.py'),
      [
        'import time',
        'import maker_client',
        '',
        'def handle(event):',
        '    seq = event["seq"]',
        '    if seq == 2:',
        '        time.sleep(0.3)  # host cancel arrives while handling',
        '    marker = maker_client.state_read("cursor")',
        '    maker_client.state_write("cursor", {"last": seq})',
        '    return {"summary": "tick %s prev=%s" % (seq, marker.get("value"))}',
        '',
        'maker_client.run_events(handle)',
        '',
      ].join('\n'),
      'utf8',
    );
    const child = spawn(PYTHON!.executable, ['-S', 'resident_demo.py'], {
      cwd: tmp,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const stderrChunks: string[] = [];
    child.stderr?.on('data', (chunk: Buffer) => stderrChunks.push(chunk.toString('utf8')));

    let buffer = '';
    const frames: Array<Record<string, unknown>> = [];
    const waiters: Array<{
      predicate: (frame: Record<string, unknown>) => boolean;
      resolve: (frame: Record<string, unknown>) => void;
      timer: NodeJS.Timeout;
    }> = [];
    child.stdout?.setEncoding('utf8');
    child.stdout?.on('data', (chunk: string) => {
      buffer += chunk;
      let index = buffer.indexOf('\n');
      while (index !== -1) {
        const line = buffer.slice(0, index).trim();
        buffer = buffer.slice(index + 1);
        index = buffer.indexOf('\n');
        if (!line) continue;
        let frame: Record<string, unknown>;
        try {
          frame = JSON.parse(line) as Record<string, unknown>;
        } catch {
          continue; // 协议外杂音:由宿主纪律单测负责,这里忽略
        }
        frames.push(frame);
        // 能力调用与帧到达共用同一个拼接出口：跨块帧在这里已经完整，不会再被丢。
        answerCalls(frame);
        const matched = waiters.findIndex((w) => w.predicate(frame));
        if (matched !== -1) {
          const [waiter] = waiters.splice(matched, 1);
          clearTimeout(waiter.timer);
          waiter.resolve(frame);
        }
      }
    });

    const diagnostics = () =>
      JSON.stringify({ frames, stderr: stderrChunks.join(''), exited: child.exitCode, signal: child.signalCode });
    const nextFrame = (
      predicate: (frame: Record<string, unknown>) => boolean,
      timeoutMs: number,
    ): Promise<Record<string, unknown>> =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`frame timeout; ${diagnostics()}`)), timeoutMs);
        const existing = frames.find(predicate);
        if (existing) {
          clearTimeout(timer);
          resolve(existing);
          return;
        }
        waiters.push({ predicate, resolve, timer });
      });
    const send = (frame: Record<string, unknown>) => {
      child.stdin?.write(`${JSON.stringify({ protocol: 'cindy-script/1', ...frame })}\n`);
    };
    const stateFile: Record<string, unknown> = {};
    const answerCalls = (frame: Record<string, unknown>) => {
      if (frame.type !== 'call') return;
      const params = frame.params as Record<string, unknown>;
      if (frame.method === 'state.get') {
        const key = params.key as string;
        const found = Object.prototype.hasOwnProperty.call(stateFile, key);
        send({
          type: 'call_result',
          id: frame.id,
          ok: true,
          result: { found, value: found ? (stateFile[key] ?? null) : null },
        });
      } else if (frame.method === 'state.set') {
        stateFile[params.key as string] = params.value;
        send({ type: 'call_result', id: frame.id, ok: true, result: {} });
      } else {
        send({
          type: 'call_result',
          id: frame.id,
          ok: false,
          error: { code: 'METHOD_NOT_FOUND', message: String(frame.method) },
        });
      }
    };
    try {
      send({
        type: 'start',
        context: { scheduleId: 'sched-resident', scheduleName: 'resident e2e', runId: 'run-1', firedAt: 1, workingDir: tmp },
        lifecycle: 'resident',
        heartbeatIntervalMs: 1000,
      });
      const ready = await nextFrame((f) => f.type === 'ready', 10_000);
      expect(ready.lifecycle).toBe('resident');
      expect(ready.heartbeatIntervalMs).toBeGreaterThanOrEqual(1000);

      send({ type: 'event', seq: 1, runId: 'run-1', trigger: 'manual', firedAt: 111 });
      const done1 = await nextFrame((f) => f.type === 'event_result' && f.seq === 1, 10_000);
      expect(done1.ok).toBe(true);
      expect(done1.summary).toBe('tick 1 prev=None');

      send({ type: 'event', seq: 2, runId: 'run-1', trigger: 'manual', firedAt: 222 });
      send({ type: 'cancel', seq: 2, reason: 'host shutdown' });
      const done2 = await nextFrame((f) => f.type === 'event_result' && f.seq === 2, 10_000);
      expect(done2.ok).toBe(false);
      expect((done2.error as { code?: string })?.code).toBe('CANCELLED');

      send({ type: 'event', seq: 3, runId: 'run-1', trigger: 'manual', firedAt: 333 });
      const done3 = await nextFrame((f) => f.type === 'event_result' && f.seq === 3, 10_000);
      expect(done3.ok).toBe(true);
      expect(String(done3.summary)).toContain('tick 3');
      // seq=2 的 handler 完成了写入才被记取消(协作取消不打断已发生的副作用)，游标可能是 1 或 2
      expect(String(done3.summary)).toMatch(/'last': [12]/);

      await nextFrame((f) => f.type === 'heartbeat', 8_000);

      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      send({ type: 'stop', reason: 'test done' });
      // spec §stop：收到 stop 后必须发出最终 complete 再退出（P1-3 守卫）
      const finalComplete = await nextFrame((f) => f.type === 'complete', 8_000);
      expect(String(finalComplete.resultText ?? '')).toBeTruthy();
      const exitCode = await Promise.race([
        exited,
        // real-wait: 等真实 Python 子进程退出，8s 仅为超时兜底
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 8_000)),
      ]);
      expect(exitCode, diagnostics()).toBe(0);
    } finally {
      await disposeChild(child);
    }
  }, 40_000);

  it('one-shot call fails fast with TRANSPORT_CLOSED after host EOF and exits non-zero', async () => {
    if (!PYTHON) return;
    writeFileSync(
      path.join(tmp, 'eof_call.py'),
      [
        'import sys',
        'import maker_client',
        '',
        'try:',
        '    maker_client.call_rpc("settings.read", {})',
        'except Exception as exc:',
        '    code = getattr(exc, "code", "?")',
        '    print(f"call failed as expected: {code}", file=sys.stderr)',
        '    sys.exit(3)',
        'print("UNREACHABLE", file=sys.stderr)',
        'sys.exit(0)',
      ].join('\n'),
    );
    const child = spawn(PYTHON!.executable, ['-S', 'eof_call.py'], {
      cwd: tmp,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const stderr: string[] = [];
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      // 宿主发完 start 立即 EOF：call 的挂起登记必须在超时前被 fail-fast 清掉
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'start',
        context: { scheduleId: 's', scheduleName: 'n', runId: 'r', firedAt: 1, workingDir: tmp },
      })}\n`);
      child.stdin?.end();
      const exitCode = await Promise.race([
        exited,
        // real-wait: 等真实 Python 子进程自行退出（EOF 后 fail-fast），8s 仅为超时兜底
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 8_000)),
      ]);
      expect(exitCode, `stderr=${stderr.join('')}`).toBe(3);

    } finally {
      await disposeChild(child);
    }
  }, 20_000);

  it('marks a None handler result as quiet so empty ticks do not produce unread', async () => {
    if (!PYTHON) return;
    // PR #15827 review (P2)：None 是「安静成功」的约定写法；只回 ok 不回 quiet，
    // 宿主就会把每次空跑当有结果计入未读。
    for (const file of ['protocol.py', 'maker_client.py']) {
      cpSync(path.join(PYTHON_CLIENT_DIR, file), path.join(tmp, file));
    }
    writeFileSync(
      path.join(tmp, 'quiet_none.py'),
      [
        'import maker_client',
        '',
        'def handle(event):',
        '    return None',
        '',
        'maker_client.run_events(handle)',
      ].join('\n'),
    );
    const child = spawn(PYTHON!.executable, ['-S', 'quiet_none.py'], {
      cwd: tmp,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const frames: Record<string, unknown>[] = [];
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          try {
            frames.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // 协议外杂音忽略
          }
        }
      });
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'start',
        context: { scheduleId: 's', scheduleName: 'n', runId: 'r', firedAt: 1, workingDir: tmp },
        lifecycle: 'resident',
        heartbeatIntervalMs: 60_000,
      })}\n`);
      await waitFor(() => frames.some((f) => f.type === 'ready'));
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'event',
        seq: 7,
        runId: 'r',
        trigger: 'tick',
        firedAt: 1,
      })}\n`);
      await waitFor(() => frames.some((f) => f.type === 'event_result'));
      const replied = frames.find((f) => f.type === 'event_result') as Record<string, unknown>;
      expect(replied.ok).toBe(true);
      expect(replied.quiet).toBe(true);
      child.stdin?.end();
    } finally {
      await disposeChild(child);
    }
  }, 30_000);

  it('resident client exits quietly on host EOF without emitting complete', async () => {
    if (!PYTHON) return;
    writeFileSync(
      path.join(tmp, 'eof_resident.py'),
      [
        'import maker_client',
        '',
        'def handle(event):',
        '    return {"summary": "x"}',
        '',
        'maker_client.run_events(handle)',
      ].join('\n'),
    );
    const child = spawn(PYTHON!.executable, ['-S', 'eof_resident.py'], {
      cwd: tmp,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const frames: Record<string, unknown>[] = [];
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          try {
            frames.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // 杂音忽略
          }
        }
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'start',
        context: { scheduleId: 's', scheduleName: 'n', runId: 'r', firedAt: 1, workingDir: tmp },
        lifecycle: 'resident',
        heartbeatIntervalMs: 1000,
      })}\n`);
      await new Promise<void>((resolve) => {
        const poll = setInterval(() => {
          if (frames.some((f) => f.type === 'ready')) {
            clearInterval(poll);
            resolve();
          }
        }, 50);
        // real-wait: 轮询真实子进程写出的 ready 帧，10s 仅为超时兜底
        setTimeout(() => {
          clearInterval(poll);
          resolve();
        }, 10_000);
      });
      expect(frames.some((f) => f.type === 'ready'), JSON.stringify(frames)).toBe(true);
      // 宿主死亡（EOF）：读线程发现 EOF 后停机，不发 complete/event_result（tasks 3.2 守卫）
      child.stdin?.end();
      const exitCode = await Promise.race([
        exited,
        // real-wait: 等真实 Python 子进程自行退出（EOF 后静默停机），8s 仅为超时兜底
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 8_000)),
      ]);
      expect(exitCode, JSON.stringify(frames)).toBe(0);
      expect(frames.some((f) => f.type === 'complete')).toBe(false);

    } finally {
      await disposeChild(child);
    }
  }, 30_000);

  it('suppresses late event results when host EOF arrives mid-event', async () => {
    if (!PYTHON) return;
    writeFileSync(
      path.join(tmp, 'eof_inflight.py'),
      [
        'import os',
        'import time',
        'import maker_client',
        '',
        'def handle(event):',
        "    open(os.path.join(os.getcwd(), 'inflight.marker'), 'w', encoding='utf-8').write('1')",
        '    time.sleep(1.0)',
        '    return {"summary": "late result"}',
        '',
        'maker_client.run_events(handle)',
      ].join('\n'),
    );
    const child = spawn(PYTHON!.executable, ['-S', 'eof_inflight.py'], {
      cwd: tmp,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const frames: Record<string, unknown>[] = [];
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          try {
            frames.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // 杂音忽略
          }
        }
      });
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'start',
        context: { scheduleId: 's', scheduleName: 'n', runId: 'r', firedAt: 1, workingDir: tmp },
        lifecycle: 'resident',
        heartbeatIntervalMs: 60_000,
      })}\n`);
      await waitFor(() => frames.some((f) => f.type === 'ready'));
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'event',
        seq: 9,
        runId: 'r',
        trigger: 'manual',
        firedAt: 1,
      })}\n`);
      // real-wait: 等真实子进程进入 handler（marker 落盘），确保 EOF 发生在事件执行中
      await waitFor(() => existsSync(path.join(tmp, 'inflight.marker')));
      child.stdin?.end();
      const exitCode = await Promise.race([
        exited,
        // real-wait: 等真实 Python 子进程完成排水退出，10s 仅为超时兜底
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 10_000)),
      ]);
      expect(exitCode, `frames=${JSON.stringify(frames)}`).toBe(0);
      expect(frames.filter((f) => f.type === 'event_result')).toHaveLength(0);
      expect(frames.some((f) => f.type === 'complete')).toBe(false);

    } finally {
      await disposeChild(child);
    }
  }, 30_000);

  it('rejects emit_complete as the first protocol action of a resident script', async () => {
    if (!PYTHON) return;
    writeFileSync(
      path.join(tmp, 'resident_complete_first.py'),
      ['import maker_client', '', 'maker_client.emit_complete("forbidden")'].join('\n'),
    );
    const child = spawn(PYTHON!.executable, ['-S', 'resident_complete_first.py'], {
      cwd: tmp,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONNOUSERSITE: '1' },
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    try {
      const frames: Record<string, unknown>[] = [];
      const stderr: string[] = [];
      child.stdout?.setEncoding('utf8');
      child.stdout?.on('data', (chunk: string) => {
        for (const line of chunk.split('\n')) {
          if (!line.trim()) continue;
          try {
            frames.push(JSON.parse(line) as Record<string, unknown>);
          } catch {
            // 杂音忽略
          }
        }
      });
      child.stderr?.on('data', (chunk: Buffer) => stderr.push(chunk.toString('utf8')));
      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'start',
        context: { scheduleId: 's', scheduleName: 'n', runId: 'r', firedAt: 1, workingDir: tmp },
        lifecycle: 'resident',
        heartbeatIntervalMs: 1000,
      })}\n`);
      child.stdin?.end();
      const exitCode = await Promise.race([
        exited,
        // real-wait: 等真实 Python 子进程因本地 BAD_FRAME 退出，8s 仅为超时兜底
        new Promise<'timeout'>((resolve) => setTimeout(() => resolve('timeout'), 8_000)),
      ]);
      expect(exitCode).not.toBe(0);
      expect(frames.some((f) => f.type === 'complete')).toBe(false);
      expect(stderr.join('')).toContain('BAD_FRAME');

    } finally {
      await disposeChild(child);
    }
  }, 20_000);
});
