import { spawnSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { afterAll, describe, expect, it, vi } from 'vitest';
import type { FireContext, Schedule, ScriptCapability } from '@cindy/maker-scheduler';

import { ScriptScheduleRunner, type ScriptCapabilityBroker } from '../script-runner.desktop';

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
  rmSync(tmp, { recursive: true, force: true });
});

function detectPython(): { command: string; executable: string } | null {
  for (const cmd of ['python', 'python3']) {
    try {
      const probe = spawnSync(cmd, ['-S', '-c', 'import json, sys; print(json.dumps(sys.executable))'], {
        encoding: 'utf8',
        windowsHide: true,
        timeout: 10_000,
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
