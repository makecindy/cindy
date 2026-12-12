import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FireContext, Schedule, ScriptCapability } from '@cindy/maker-scheduler';

import { ScriptScheduleRunner as DesktopScriptScheduleRunner, type ScriptCapabilityBroker, type ScriptScheduleRunnerDeps } from '../script-runner.desktop';
import { posixScopeLauncher } from './posix-launcher-fixture';
import { SchedulerProcessScope } from '../proc-util';

class ScriptScheduleRunner extends DesktopScriptScheduleRunner {
  constructor(deps: ScriptScheduleRunnerDeps) {
    super({ ...deps, posixScopeLauncher });
  }
}

const PYTHON_CLIENT_DIR = fileURLToPath(new URL('../python-client/', import.meta.url));

const tmp = mkdtempSync(path.join(tmpdir(), 'cindy-script-proto-'));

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
  rmSync(tmp, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

function detectPython(): { command: string; executable: string } | null {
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

describe.skipIf(!PYTHON || process.platform === 'win32')('POSIX one-shot scope lifecycle', () => {
  it('cleans the scope after a successful root exit with an inherited-output descendant', async () => {
    const marker = path.join(tmp, 'posix-normal-exit-descendant.pid');
    const script = path.join(tmp, 'posix-normal-exit.py');
    const descendant = `import os,time; open(${JSON.stringify(marker)},'w').write(str(os.getpid())); time.sleep(30)`;
    writeFileSync(script, `import json,os,subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c',${JSON.stringify(descendant)}],stdin=subprocess.DEVNULL,stdout=sys.stdout,stderr=sys.stderr)\nwhile not os.path.exists(${JSON.stringify(marker)}): time.sleep(.01)\nprint(json.dumps({'protocol':'cindy-script/1','type':'complete','resultText':'done'}),flush=True)\n`);
    const runner = new ScriptScheduleRunner({ broker: stubBroker(), logger: {} });
    const scope = new SchedulerProcessScope();
    let pid = 0;
    try {
      const result = await scope.run(() => runner.fire(schedule(`"${PYTHON!.executable}" "${script}"`),
        { runId: 'normal-exit', firedAt: 1, signal: new AbortController().signal }));
      expect(result.resultText).toBe('done');
      pid = Number(readFileSync(marker, 'utf8'));
      await waitFor(() => !scope.hasChildren, 5_000);
      expect(() => process.kill(pid, 0)).toThrow();
      expect(await scope.shutdown(5_000)).toBe(true);
    } finally {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
  }, 15_000);
});

describe.skipIf(!PYTHON || process.platform !== 'win32')('Windows one-shot job lifecycle', () => {
  it.each([
    ['abort', 'redirected'], ['timeout', 'redirected'], ['abort', 'inherited'], ['timeout', 'inherited'],
  ] as const)('terminates a %s descendant with %s output after return', async (mode, output) => {
    const marker = path.join(tmp, `descendant-${mode}-${output}.pid`);
    const script = path.join(tmp, `descendant-${mode}-${output}.py`);
    const descendant = `import os,time; open(${JSON.stringify(marker)},'w').write(str(os.getpid())); time.sleep(30)`;
    const stdio = output === 'redirected'
      ? ',stdin=subprocess.DEVNULL,stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL'
      : ',stdin=subprocess.DEVNULL,stdout=sys.stdout,stderr=sys.stderr';
    writeFileSync(script, `import json,os,subprocess,sys,time\nsubprocess.Popen([sys.executable,'-c',${JSON.stringify(descendant)}],creationflags=subprocess.DETACHED_PROCESS${stdio})\nwhile not os.path.exists(${JSON.stringify(marker)}): time.sleep(.01)\nprint(json.dumps({'protocol':'cindy-script/1','type':'complete','resultText':'done'}),flush=True)\n`);
    const controller = new AbortController();
    const runner = new ScriptScheduleRunner({ broker: stubBroker(), logger: {} });
    const config = schedule(`"${PYTHON!.executable}" "${script}"`);
    config.scriptConfig!.timeoutMs = mode === 'timeout' ? 3000 : 30000;
    let pid = 0;
    try {
      const started = Date.now();
      await expect(runner.fire(config, { runId: `job-${mode}`, firedAt: 1, signal: controller.signal })).resolves.toMatchObject({ resultText: 'done' });
      if (output === 'inherited') expect(Date.now() - started).toBeGreaterThanOrEqual(1_400);
      pid = Number(readFileSync(marker, 'utf8'));
      expect(() => process.kill(pid, 0)).not.toThrow();
      if (mode === 'abort') controller.abort();
      await waitFor(() => { try { process.kill(pid, 0); return false; } catch { return true; } }, 6000);
    } finally {
      if (pid) { try { process.kill(pid, 'SIGKILL'); } catch {} }
    }
  }, 12000);
});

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
          '-S',
          '-c',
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

    expect(result.resultText).toContain('jira ok');
    expect(result.resultText).toContain('登录"崩溃"了');
    expect(result.resultText).toContain('feishu skipped (not granted)');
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
          continue;
        }
        frames.push(frame);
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
      expect(String(done3.summary)).toMatch(/'last': [12]/);

      await nextFrame((f) => f.type === 'heartbeat', 8_000);

      const exited = new Promise<number | null>((resolve) => {
        child.once('exit', (code) => resolve(code));
      });
      send({ type: 'stop', reason: 'test done' });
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

  it('updates the resident context when the host pushes a renamed schedule', async () => {
    if (!PYTHON) return;
    writeFileSync(
      path.join(tmp, 'context_resident.py'),
      [
        'import maker_client',
        '',
        'def handle(event):',
        "    return {'summary': maker_client._client.context.get('scheduleName')}",
        '',
        'maker_client.run_events(handle)',
      ].join('\n'),
    );
    const child = spawn(PYTHON!.executable, ['-S', 'context_resident.py'], {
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
          }
        }
      });
      child.stdin?.write(`${JSON.stringify({
        protocol: 'cindy-script/1',
        type: 'start',
        context: { scheduleId: 's', scheduleName: '旧名字', runId: 'r', firedAt: 1, workingDir: tmp },
        lifecycle: 'resident',
        heartbeatIntervalMs: 1000,
      })}\n`);
      await waitFor(() => frames.some((f) => f.type === 'ready'));
      child.stdin?.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'context', context: { scheduleName: '新名字' } })}\n`);
      child.stdin?.write(`${JSON.stringify({ protocol: 'cindy-script/1', type: 'event', seq: 1, event: { kind: 'fire' } })}\n`);
      await waitFor(() => frames.some((f) => f.type === 'event_result'));
      const replied = frames.find((f) => f.type === 'event_result') as Record<string, unknown>;
      expect(replied.summary, JSON.stringify(frames)).toBe('新名字');
      child.stdin?.end();
      await Promise.race([
        new Promise<void>((resolve) => child.once('exit', () => resolve())),
        // real-wait: 等真实 Python 子进程在 EOF 后自行退出，8s 仅为超时兜底
        new Promise<void>((resolve) => setTimeout(resolve, 8_000)),
      ]);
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
