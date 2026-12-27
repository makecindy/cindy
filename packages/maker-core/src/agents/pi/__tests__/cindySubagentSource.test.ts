import { lstatSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import ts from 'typescript';

import { PI_SUBAGENT_RUNTIME_TOOL_NAME } from '@cindy/maker-shared/agent-task';

import {
  CINDY_SUBAGENT_ENV,
  CINDY_SUBAGENT_EXTENSION_FILENAME,
  CINDY_SUBAGENT_EXTENSION_SOURCE,
  CINDY_SUBAGENT_PARENT_PID_ENV,
  CINDY_SUBAGENT_RUNNER_CONTROL_TITLE,
  CINDY_SUBAGENT_TOOL_NAME,
} from '../cindy-subagent-source.js';
import { CINDY_BRIDGE_EXTENSION_SOURCE } from '../cindy-bridge-source.js';
import { CINDY_SUBAGENT_RUNNER_SOURCE } from '../cindy-subagent-runner-source.js';
import { PI_SUBAGENT_PROGRESS_MARKER } from '../subagent-progress.js';

describe('cindy-subagent extension source', () => {
  it('parses as a complete generated TypeScript module', () => {
    const result = ts.transpileModule(CINDY_SUBAGENT_EXTENSION_SOURCE, {
      compilerOptions: {
        module: ts.ModuleKind.CommonJS,
        target: ts.ScriptTarget.ES2022,
      },
      reportDiagnostics: true,
    });
    const diagnostics = (result.diagnostics ?? []).filter(
      (diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error,
    );
    expect(diagnostics.map((diagnostic) => ts.flattenDiagnosticMessageText(
      diagnostic.messageText,
      '\n',
    ))).toEqual([]);
  });

  it('registers the runtime tool name the shared presentation projection recognises', () => {
    expect(CINDY_SUBAGENT_TOOL_NAME).toBe(PI_SUBAGENT_RUNTIME_TOOL_NAME);
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("const TOOL_NAME = '" + PI_SUBAGENT_RUNTIME_TOOL_NAME + "'");
  });

  it('uses the same progress marker the host parser checks', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("const MARKER = '" + PI_SUBAGENT_PROGRESS_MARKER + "'");
  });

  it('reads the exact env names the host injects', () => {
    for (const name of Object.values(CINDY_SUBAGENT_ENV)) {
      expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("'" + name + "'");
    }
  });

  it('keeps durable management scoped to the current runtime owner', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'const runtimeOwnerId = process.env[OWNER_ID_ENV];',
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'status.runtimeOwnerId === runtimeOwnerId',
    );
  });

  it('contains no template literals (String.raw would interpolate them at build time)', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain('`');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain('${');
  });

  it('keeps the read-only tool allowlist for every agent profile', () => {
    const allowlists = [...CINDY_SUBAGENT_EXTENSION_SOURCE.matchAll(/tools: '([^']+)'/g)].map((m) => m[1]);
    expect(allowlists.length).toBeGreaterThanOrEqual(3);
    for (const list of allowlists) {
      expect(list.split(',').sort()).toEqual(['find', 'grep', 'ls', 'read']);
    }
  });

  it('keeps the guards that stop a subagent from becoming a fork bomb or a wedged turn', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('const MAX_DEPTH = 1');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('if (readDepth() >= MAX_DEPTH) return;');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('const MAX_TASKS = 8');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('const MAX_CONCURRENCY = 4');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('const MAX_TASK_CHARS = 32000');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('const MAX_MODEL_CHARS = 500');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toMatch(/TASK_TIMEOUT_MS\s*=/);
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("'--mode', 'rpc'");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("'--session-dir', task.sessionDir");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("'--session-id', task.sessionId");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("'--no-approve'");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("'--no-extensions'");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain(
      "'--extension', config.bridgeExtension",
    );
  });

  it('keeps durable run controls hidden and read-only inside child PI', () => {
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain(
      "if (key.startsWith('CINDY_PI_SUBAGENT_')) delete childEnv[key]",
    );
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain(
      'childEnv.CINDY_PI_SUBAGENT_RUN_DIR = config.runDir',
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "const SUBAGENT_RUN_DIR_ENV = 'CINDY_PI_SUBAGENT_RUN_DIR'",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      'writeInsideAgentHome || writeInsideSubagentRun',
    );
  });

  it('reads model and provider from the runtime snapshot file, not from spawn-time env', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('function readRuntimeSnapshot()');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("const runtime = readRuntimeSnapshot();");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("'--provider', task.provider");
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toContain("args.push('--model', task.model)");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('function resolveTaskModelRoutes(tasks, runtime)');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain('CINDY_PI_SUBAGENT_MODEL');
  });

  it('fails unknown Subagent models with the frozen list instead of forwarding a raw id', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("' Available models: '");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "model \"' + task.model + '\" is not available in this session.'",
    );
  });

  it('freezes the PI model catalog inside the durable run directory', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "copyFileSync(join(configHome, 'models.json'), join(childConfigHome, 'models.json'))",
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "copyFileSync(join(configHome, 'internal-extensions', 'cindy-bridge.ts'), bridgeExtension)",
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('copyManagedRipgrep(configHome, childConfigHome)');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('childConfigHome: childConfigHome');
  });

  it('persists a terminal failure if the host rejects the runner launch', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("await requestRunnerControl(ctx, 'launch', runId)");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("state: 'failed'");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("writePrivateJson(join(runDir, 'status.json')");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("runnerInstanceId: 'launch-pending-' + runId");
  });

  it('does not persist failed when the host reports an unconfirmed runner exit', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('response.unconfirmed === true');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('{ unconfirmed: true }');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'if (!(err && err.unconfirmed)) persistFailureIfNeeded(message)',
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'if (!unconfirmed) persistFailureIfNeeded(message)',
    );
  });

  it('never treats the packaged application executable as Node', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain('ELECTRON_RUN_AS_NODE');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain('CINDY_PI_SUBAGENT_NODE');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain('spawn(nodeExecutable');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      `const RUNNER_CONTROL_TITLE = '${CINDY_SUBAGENT_RUNNER_CONTROL_TITLE}';`,
    );
  });

  it('publishes the run directory before reading the fence, and asks the host to launch after', () => {
    const src = CINDY_SUBAGENT_EXTENSION_SOURCE;
    expect(src).toContain("const LAUNCH_FENCE_PREFIX = '.launch-fence-'");
    expect(src).toContain(
      "join(fenceDir, LAUNCH_FENCE_PREFIX + String(hostPid) + LAUNCH_FENCE_SUFFIX)",
    );
    expect(src).toContain("const LEGACY_LAUNCH_FENCE_FILENAME = '.launch-fence.json'");
    const launch = src.indexOf('async function launchDurableRun(');
    const mkdir = src.indexOf('mkdirSync(runDir', launch);
    const publish = src.indexOf("writePrivateJson(join(runDir, 'status.json')", launch);
    const check = src.indexOf('if (launchFenceBlocksSpawn(runRoot, runtimeOwnerId)) {', launch);
    const spawned = src.indexOf("await requestRunnerControl(ctx, 'launch', runId)", launch);
    expect(mkdir).toBeGreaterThan(launch);
    expect(publish).toBeGreaterThan(mkdir);
    expect(check).toBeGreaterThan(publish);
    expect(spawned).toBeGreaterThan(check);
    expect(src).toContain("const DELETED_TOMBSTONE_DIR = 'pi-subagent-deleted'");
    const firstTombstone = src.indexOf('if (parentTaskDeletedTombstone(runRoot)) {', launch);
    const lastTombstone = src.lastIndexOf('if (parentTaskDeletedTombstone(runRoot)) {', spawned);
    const lastStaging = src.lastIndexOf('copyFileSync(runnerFile, durableRunnerFile)', spawned);
    expect(firstTombstone).toBeGreaterThan(publish);
    expect(lastStaging).toBeGreaterThan(firstTombstone);
    expect(lastTombstone).toBeGreaterThan(lastStaging);
    expect(spawned).toBeGreaterThan(lastTombstone);
    expect(src).toContain('join(dirname(dirname(runRoot)), DELETED_TOMBSTONE_DIR, basename(runRoot))');
    const staging = src.slice(publish, check);
    expect(staging).toContain("state: 'queued'");
    expect(staging).toContain('runtimeOwnerId: runtimeOwnerId');
    expect(staging).toContain("runnerInstanceId: 'launch-pending-' + runId");
    expect(src.slice(check, spawned)).toContain('rmSync(runDir, { recursive: true, force: true })');
    const fn = src.slice(src.indexOf('function hostProcessIsAlive('), launch);
    expect(fn).toContain('fence.hostPid !== hostPid');
    expect(fn).toContain('process.kill(hostPid, 0)');
  });

  it('refuses to spawn while the fence is there but unreadable', () => {
    const src = CINDY_SUBAGENT_EXTENSION_SOURCE;
    const body = src.slice(
      src.indexOf("const LAUNCH_FENCE_PREFIX = '.launch-fence-'"),
      src.indexOf('async function launchDurableRun('),
    );
    const gateFor = (read: (file: string) => string): (root: string, owner: string) => boolean => (
      new Function(
        'readFileSync', 'join', 'dirname',
        `${body}\nreturn launchFenceBlocksSpawn;`,
      ) as (
        read: (file: string) => string,
        join: typeof path.join,
        dirname: typeof path.dirname,
      ) => (root: string, owner: string) => boolean
    )(read, path.join, path.dirname);
    const runRoot = path.join('/agent-home', 'runtime', 'pi-subagent-runs', 'session-1');
    const owner = `${process.pid}:session-1`;

    const enoent = (): never => {
      throw Object.assign(new Error('missing'), { code: 'ENOENT' });
    };
    expect(gateFor(enoent)(runRoot, owner)).toBe(false);

    for (const code of ['EPERM', 'EBUSY', 'EACCES']) {
      expect(gateFor(() => {
        throw Object.assign(new Error(code), { code });
      })(runRoot, owner)).toBe(true);
    }
    expect(gateFor(() => '{"version":1,')(runRoot, owner)).toBe(true);
    expect(gateFor(() => JSON.stringify({
      version: 1, hostPid: process.pid, createdAt: 1,
    }))(runRoot, owner)).toBe(true);
    expect(gateFor(() => JSON.stringify({
      version: 1, hostPid: 999_999, createdAt: 1,
    }))(runRoot, owner)).toBe(false);
  });

  it('removes a partially staged durable run before reporting setup failure', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'rmSync(runDir, { recursive: true, force: true })',
    );
  });

  it('reports failed when any parallel task failed, not only when all did', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "report(aborted ? 'stopped' : failed > 0 ? 'failed' : 'completed'",
    );
  });

  it('does not register the tool when the host did not provide a pi binary path', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "if (typeof binary !== 'string' || binary.trim().length === 0) return;",
    );
  });

  it('fails closed when the routing snapshot is unavailable', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "if (typeof runtimeFile !== 'string' || runtimeFile.trim().length === 0) return;",
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('if (!runtime.provider) {');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('subagent is unavailable');
  });

  it('refuses to dispatch while the routing snapshot is pending, before anything spawns', () => {
    const src = CINDY_SUBAGENT_EXTENSION_SOURCE;
    expect(src).toContain('pending: parsed.pending === true');
    expect(src).toContain('if (runtime.pending) {');
    expect(src).toContain('is not confirmed yet');
    const guard = src.indexOf('if (runtime.pending) {');
    const execute = src.indexOf('async execute(toolCallId');
    expect(guard).toBeGreaterThan(execute);
    const dispatch = src.indexOf('const launched = await launchDurableRun(', guard);
    expect(dispatch).toBeGreaterThan(guard);
  });

  it('reports a terminal failed update before either pre-dispatch guard throws', () => {
    const src = CINDY_SUBAGENT_EXTENSION_SOURCE;
    const reportDefined = src.indexOf('const report = function (status: string');
    const snapshotGuard = src.indexOf('if (!runtime.provider) {');
    const pendingGuard = src.indexOf('if (runtime.pending) {');
    expect(reportDefined).toBeGreaterThan(-1);
    expect(snapshotGuard).toBeGreaterThan(reportDefined);
    expect(pendingGuard).toBeGreaterThan(reportDefined);
    for (const guard of [snapshotGuard, pendingGuard]) {
      const body = src.slice(guard, src.indexOf('}', src.indexOf('throw new Error(', guard)));
      const reported = body.indexOf("report('failed'");
      const thrown = body.indexOf('throw new Error(');
      expect(reported).toBeGreaterThan(-1);
      expect(reported).toBeLessThan(thrown);
    }
    expect(src.indexOf("report('running');")).toBeGreaterThan(pendingGuard);
  });


  it('ships as its own extension file rather than being folded into cindy-bridge', () => {
    expect(CINDY_SUBAGENT_EXTENSION_FILENAME).toBe('cindy-subagent.ts');
  });


  it('enforces a call-level output budget, not just a per-task one', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('const MAX_TOTAL_OUTPUT_CHARS = 32000;');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('function fitSectionsToBudget(sections)');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('fitSectionsToBudget(sections).join');
    const budgeted = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf('const text = fitSectionsToBudget(sections).join');
    const thrown = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf('throw new Error(text);');
    expect(budgeted).toBeGreaterThan(-1);
    expect(thrown).toBeGreaterThan(budgeted);
  });

  it('reports delegated usage components (with cost) for the parent turn accounting', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('function emptyUsage()');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('usage: task.usage || emptyUsage()');
    for (const field of ['input', 'output', 'cacheRead', 'cacheWrite', 'cost']) {
      expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(field + ': totals.usage.' + field + ',');
    }
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'usageSegments: Array.isArray(task.usageSegments) ? task.usageSegments : [],',
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      'usageSegments: totals.usageSegments.map(function (segment)',
    );
  });




  it('survives a Windows sharing violation while replacing status.json', () => {
    for (const source of [CINDY_SUBAGENT_RUNNER_SOURCE, CINDY_SUBAGENT_EXTENSION_SOURCE]) {
      expect(source).toContain('const RENAME_RETRY_ATTEMPTS = 10;');
      expect(source).toMatch(/code === 'EPERM' \|\| code === 'EACCES' \|\| code === 'EBUSY'/);
      expect([...source.matchAll(/(?<!\w)renameSync\(/g)]).toHaveLength(1);
    }
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toMatch(
      /function atomicWriteJson\(file, value\) \{[\s\S]*?renameWithRetry\(tmp, file\);/,
    );
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toMatch(
      /function renameWithRetry\(tmp, file\) \{\s*for \(let attempt = 0; ; attempt \+= 1\) \{\s*try \{\s*fs\.renameSync\(tmp, file\);/,
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toMatch(
      /function writePrivateJson\(file, value\) \{[\s\S]*?for \(let attempt = 0; ; attempt\+\+\) \{\s*try \{\s*renameSync\(tmp, file\);/,
    );
    const runner = CINDY_SUBAGENT_RUNNER_SOURCE;
    const flush = runner.indexOf('function flushStatusNow()');
    expect(flush).toBeGreaterThan(-1);
    const body = runner.slice(flush, runner.indexOf('function flushTerminalStatus()', flush));
    expect(body).toMatch(/try \{\s*atomicWriteJson\(statusPath, statusPayload\(\)\);\s*\} catch/);
    expect(runner).toContain('writeResultArtifact(terminalResultPayload(state.state));');
  });

  it('retries the terminal status write instead of dropping it on the floor', () => {
    const runner = CINDY_SUBAGENT_RUNNER_SOURCE;
    const terminal = runner.indexOf('function flushTerminalStatus()');
    expect(terminal).toBeGreaterThan(-1);
    const body = runner.slice(terminal, runner.indexOf('\n  }\n', terminal));
    expect(body).toMatch(/for \(let attempt = 0; ; attempt \+= 1\) \{\s*try \{\s*atomicWriteJson\(statusPath, statusPayload\(\)\);/);
    expect(body).toContain('attempt >= TERMINAL_STATUS_ATTEMPTS - 1');
    expect(body).toContain('sleepSync(TERMINAL_STATUS_RETRY_MS)');
    expect(body).toContain("fail('terminal status write failed after retries: '");
    expect(runner).toContain('const TERMINAL_STATUS_ATTEMPTS = 20;');
    const terminalSites = [...runner.matchAll(/state\.terminal = true;/g)];
    expect(terminalSites.length).toBeGreaterThanOrEqual(3);
    for (const site of terminalSites) {
      const tail = runner.slice(site.index ?? 0);
      const terminalFlush = tail.indexOf('flushTerminalStatus();');
      const interimFlush = tail.indexOf('flushStatusNow();');
      expect(terminalFlush).toBeGreaterThan(-1);
      expect(interimFlush === -1 || terminalFlush < interimFlush).toBe(true);
    }
  });

  it('keeps the result artifact from deciding the terminal state', () => {
    const runner = CINDY_SUBAGENT_RUNNER_SOURCE;
    const helper = runner.indexOf('function writeResultArtifact(payload)');
    expect(helper).toBeGreaterThan(-1);
    const body = runner.slice(helper, runner.indexOf('\n  }\n', helper));
    expect(body).toMatch(/try \{\s*atomicWriteJson\(resultPath, payload\);\s*state\.resultWritten = true;\s*\} catch/);
    expect(body).toContain("fail('result artifact write failed");
    expect([...runner.matchAll(/atomicWriteJson\(resultPath/g)]).toHaveLength(1);
    expect(runner).toContain('resultPath: state.resultWritten ? resultPath : undefined,');
    for (const site of runner.matchAll(/state\.terminal = true;/g)) {
      const tail = runner.slice(site.index ?? 0);
      const stateAssigned = tail.indexOf('state.state = ');
      const artifact = tail.indexOf('writeResultArtifact(');
      const publish = tail.indexOf('flushTerminalStatus();');
      expect(stateAssigned).toBeGreaterThan(-1);
      expect(artifact).toBeGreaterThan(stateAssigned);
      expect(publish).toBeGreaterThan(artifact);
    }
  });

  it('bounds Windows taskkill and falls back to the child signal when it fails', () => {
    const start = CINDY_SUBAGENT_RUNNER_SOURCE.indexOf('function terminateOwnedTree(child, signal) {');
    const end = CINDY_SUBAGENT_RUNNER_SOURCE.indexOf('\n}\n', start) + 3;
    const spawnSync = vi.fn(() => ({
      error: Object.assign(new Error('ETIMEDOUT'), { code: 'ETIMEDOUT' }),
      status: null,
    }));
    const terminateOwnedTree = new Function(
      'spawnSync',
      'process',
      CINDY_SUBAGENT_RUNNER_SOURCE.slice(start, end) + '\nreturn terminateOwnedTree;',
    )(spawnSync, { platform: 'win32' }) as (
      child: { exitCode: number | null; signalCode: string | null; pid: number; kill: (signal: string) => void },
      signal: string,
    ) => void;
    const child = { exitCode: null, signalCode: null, pid: 123, kill: vi.fn() };

    expect(() => terminateOwnedTree(child, 'SIGTERM')).not.toThrow();
    expect(spawnSync).toHaveBeenCalledWith('taskkill', ['/PID', '123', '/T'], {
      windowsHide: true,
      stdio: 'ignore',
      timeout: 5_000,
    });
    expect(child.kill).toHaveBeenCalledWith('SIGTERM');
  });

  it('keeps Windows taskkill fallback inside the durable runner and delegates runner termination to the host', () => {
    expect(CINDY_SUBAGENT_RUNNER_SOURCE).toMatch(
      /const killed = spawnSync\('taskkill'[\s\S]*?if \(killed\.error \|\| killed\.status !== 0\) child\.kill\(signal\);/,
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain(
      "await requestRunnerControl(ctx, 'terminate', runId)",
    );
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain("runner.kill('SIGKILL')");
  });

  it('records parent start time and checks process identity in the runner watchdog', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('parentStartTimeSec: Math.round(Date.now() / 1000 - process.uptime())');
    const runner = CINDY_SUBAGENT_RUNNER_SOURCE;
    expect(runner).toContain('function parentInstanceAlive()');
    expect(runner).toContain('function probeProcessStartTimeSec(pid)');
    expect(runner).toContain('if (!parentInstanceAlive())');
    expect(runner).not.toMatch(
      /parentWatchdogTimer = setInterval\(function \(\) \{\s*let alive = true;\s*try \{ process\.kill\(config\.parentPid, 0\);/,
    );
  });

  it('does not let a truncation marker push the transcript past the cap', () => {
    const runner = CINDY_SUBAGENT_RUNNER_SOURCE;
    const fn = runner.indexOf('function safeAppendTranscript');
    expect(fn).toBeGreaterThan(-1);
    const body = runner.slice(fn, runner.indexOf('function main()', fn));
    expect(body).toContain('const markerBytes = Buffer.byteLength(marker, \'utf8\');');
    expect(body).toContain('if (state.transcriptBytes + markerBytes <= MAX_TRANSCRIPT_BYTES)');
  });

  it('declares the watchdog constants exactly once in the composed module', () => {
    const declarations = [...CINDY_SUBAGENT_EXTENSION_SOURCE.matchAll(/const PARENT_PID_ENV\b/g)];
    expect(declarations).toHaveLength(1);
    const intervals = [...CINDY_SUBAGENT_EXTENSION_SOURCE.matchAll(/const PARENT_WATCHDOG_INTERVAL_MS\b/g)];
    expect(intervals).toHaveLength(1);
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("const PARENT_PID_ENV = '" + CINDY_SUBAGENT_PARENT_PID_ENV + "'");
  });

  it('installs the parent watchdog before the depth early-return', () => {
    const install = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf('if (readDepth() > 0) installParentWatchdog();');
    const earlyReturn = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf('if (readDepth() >= MAX_DEPTH) return;');
    expect(install).toBeGreaterThan(-1);
    expect(earlyReturn).toBeGreaterThan(install);
  });


  it('registers no signal handlers (that would suppress pi\'s default terminate)', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain("process.on('SIGTERM'");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).not.toContain("process.on('SIGINT'");
  });

  it('marks durable terminal snapshots as terminal observations', () => {
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'), 'utf8');
    expect(source).toContain("kind: terminal ? 'terminal' : 'spawn'");
  });

  it('rechecks the account boundary before spawning a durable runner', () => {
    const source = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), '../index.ts'), 'utf8');
    const control = source.indexOf('controlSubagentRunner: async (action, runId)');
    const launch = source.indexOf('const launching = this.launchSubagentRunner({', control);
    const recheck = source.lastIndexOf('if (accountBoundaryTeardown)', launch);
    expect(control).toBeGreaterThan(-1);
    expect(recheck).toBeGreaterThan(control);
    expect(launch).toBeGreaterThan(recheck);
    expect(source).toContain('inFlightSubagentLaunches');
    expect(source).toContain('ok: false, unconfirmed: true');
    const postSpawn = source.indexOf('if (accountBoundaryTeardown)', launch);
    expect(postSpawn).toBeGreaterThan(launch);
    expect(source.indexOf('PiSubagentRunnerExitUnconfirmedError', postSpawn))
      .toBeGreaterThan(postSpawn);
    expect(source).toContain('PI Subagent runner did not confirm exit');
    expect(source).toContain("action: 'launch' | 'terminate' | 'status'");
    const live = source.indexOf('this.subagentRunners.has(runId)', control);
    const belong = source.indexOf('PI Subagent runner request does not belong to this task', control);
    expect(live).toBeGreaterThan(control);
    expect(belong).toBeGreaterThan(live);
    expect(source.slice(control, belong)).toContain('if (action === \'terminate\' && live)');
    const runnerControl = source.indexOf('event.title === CINDY_SUBAGENT_RUNNER_CONTROL_TITLE');
    const boundary = source.indexOf('isAccountBoundaryTornDown()', runnerControl);
    const boundaryUnconfirmed = source.indexOf("ok: false, unconfirmed: true", boundary);
    expect(boundary).toBeGreaterThan(runnerControl);
    expect(boundaryUnconfirmed).toBeGreaterThan(boundary);
    expect(source.slice(boundary, boundaryUnconfirmed + 80)).not.toContain('cancelled: true');
  });

  it('lets the foreground waiter observe a host exit when status.json cannot be written', () => {
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain("await requestRunnerControl(ctx, 'status', launched.runId)");
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('err.runnerExited');
    expect(CINDY_SUBAGENT_EXTENSION_SOURCE).toContain('response.exited === true');
    const wait = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf('async function waitForDurableRun(');
    const terminal = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf(
      "status.state === 'completed' || status.state === 'failed' || status.state === 'stopped'",
      wait,
    );
    const hostPoll = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf(
      "await requestRunnerControl(ctx, 'status', launched.runId)",
      wait,
    );
    expect(terminal).toBeGreaterThan(wait);
    expect(hostPoll).toBeGreaterThan(terminal);
    const exited = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf('err.runnerExited', hostPoll);
    const reread = CINDY_SUBAGENT_EXTENSION_SOURCE.indexOf(
      "join(launched.runDir, 'status.json')",
      exited,
    );
    expect(exited).toBeGreaterThan(hostPoll);
    expect(reread).toBeGreaterThan(exited);
  });

  it('does not store an English resume prefix as the run title', () => {
    const source = readFileSync(
      path.join(path.dirname(fileURLToPath(import.meta.url)), '../pi-subagent-runs.ts'),
      'utf8',
    );
    expect(source).not.toContain('Resumed Subagent');
    expect(source).toContain('title: sourceConfig.title,');
  });

  it('writes CINDY_PI_BASH_PACKAGE_HOME into the durable child env before spawn (#3132)', () => {
    const src = CINDY_SUBAGENT_RUNNER_SOURCE;
    expect(src).toContain(
      "childEnv.CINDY_PI_BASH_PACKAGE_HOME = path.posix.join(config.childConfigHome, 'bash-package-home');",
    );
    expect(src).toContain('path.isAbsolute(config.childConfigHome)');
    const writeBack = src.indexOf(
      "childEnv.CINDY_PI_BASH_PACKAGE_HOME = path.posix.join(config.childConfigHome, 'bash-package-home')",
    );
    const spawnCall = src.indexOf('spawn(config.binary, childArgs');
    expect(writeBack).toBeGreaterThan(-1);
    expect(spawnCall).toBeGreaterThan(writeBack);
  });

  it('points durable children at a private staged ripgrep, not the parent configHome', () => {
    const src = CINDY_SUBAGENT_RUNNER_SOURCE;
    expect(src).toContain("childEnv.CINDY_PI_MANAGED_RG_PATH = childRg");
    const writeBack = src.indexOf('childEnv.CINDY_PI_MANAGED_RG_PATH = childRg');
    const spawnCall = src.indexOf('spawn(config.binary, childArgs');
    expect(writeBack).toBeGreaterThan(-1);
    expect(spawnCall).toBeGreaterThan(writeBack);
  });

  it('prefers native Win32 process start-time probing over PowerShell and throttles fallback ticks', () => {
    const src = CINDY_SUBAGENT_RUNNER_SOURCE;
    expect(src).toContain('function loadWindowsStartTimeProbe()');
    expect(src).toContain('GetProcessTimes');
    expect(src).toContain('FALLBACK_START_TIME_PROBE_INTERVAL_MS');
    const nativeCheck = src.indexOf('const nativeProbe = loadWindowsStartTimeProbe();');
    const psFallback = src.indexOf("spawnSync('powershell.exe'");
    expect(nativeCheck).toBeGreaterThan(-1);
    expect(psFallback).toBeGreaterThan(nativeCheck);
  });

  it('hydrates heartbeat, output sidecars, and usage-segments in the extension reader', () => {
    const src = CINDY_SUBAGENT_EXTENSION_SOURCE;
    const start = src.indexOf('function readBoundedDurableText(');
    const end = src.indexOf('function readDurableStatus(', start);
    const helperBody = src.slice(start, end);
    const hydrate = (new Function(
      'lstatSync',
      'readFileSync',
      'join',
      'isTerminalStatus',
      'sleepSync',
      `${helperBody}\nreturn hydrateDurableStatus;`,
    ) as (
      lstat: typeof lstatSync,
      read: typeof readFileSync,
      joinFn: typeof path.join,
      isTerminal: (state: string) => boolean,
      sleep: (ms: number) => void,
    ) => (runDir: string, status: Record<string, unknown>) => Record<string, unknown>)(
      lstatSync,
      readFileSync,
      path.join,
      (state) => state === 'completed' || state === 'failed' || state === 'stopped',
      () => {},
    );

    const runDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-subagent-ext-hydrate-'));
    try {
      mkdirSync(path.join(runDir, 'outputs'), { recursive: true });
      writeFileSync(path.join(runDir, 'heartbeat'), JSON.stringify({
        version: 1,
        runnerInstanceId: 'inst-1',
        at: 9000,
      }));
      writeFileSync(path.join(runDir, 'outputs', 'child-1.txt'), 'hydrated output');
      writeFileSync(path.join(runDir, 'usage-segments.jsonl'), `${JSON.stringify({
        childId: 'child-1',
        segment: { id: 'child-1:1', input: 5, output: 3, cacheRead: 0, cacheWrite: 0, cost: 0.001 },
      })}\n${JSON.stringify({
        childId: 'child-1',
        segment: { id: 'child-1:2', input: 9, output: 4, cacheRead: 0, cacheWrite: 0, cost: 0.002 },
      })}\n`);

      const hydrated = hydrate(runDir, {
        version: 1,
        runnerInstanceId: 'inst-1',
        state: 'running',
        updatedAt: 1000,
        usageSegmentCount: 1,
        tasks: [
          { childId: 'child-1', outputRef: 'child-1.txt', usageSegmentCount: 1 },
          { childId: 'child-2', outputRef: '../bad.txt', usageSegmentCount: 0 },
        ],
      }) as {
        updatedAt: number;
        usageSegmentCount?: number;
        usageSegments: Array<{ id: string }>;
        tasks: Array<{ output?: string; outputRef?: string; usageSegmentCount?: number; usageSegments?: Array<{ id: string }> }>;
      };

      expect(hydrated.updatedAt).toBe(9000);
      expect(hydrated.usageSegmentCount).toBeUndefined();
      expect(hydrated.tasks[0]?.output).toBe('hydrated output');
      expect(hydrated.tasks[0]?.outputRef).toBeUndefined();
      expect(hydrated.tasks[0]?.usageSegmentCount).toBeUndefined();
      expect(hydrated.tasks[1]?.output).toBeUndefined();
      expect(hydrated.tasks[1]?.outputRef).toBeUndefined();
      expect(hydrated.tasks[1]?.usageSegmentCount).toBeUndefined();
      expect(hydrated.usageSegments.map((seg) => seg.id)).toEqual(['child-1:1']);
      expect(hydrated.tasks[0]?.usageSegments?.map((seg) => seg.id)).toEqual(['child-1:1']);
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });

  it('retries transient EBUSY output-sidecar reads and defers wait completion when retries are exhausted', () => {
    const src = CINDY_SUBAGENT_EXTENSION_SOURCE;
    const start = src.indexOf('function readBoundedDurableText(');
    const end = src.indexOf('function readDurableStatus(', start);
    const helperBody = src.slice(start, end);
    const makeHydrate = (readImpl: typeof readFileSync) => (new Function(
      'lstatSync',
      'readFileSync',
      'join',
      'isTerminalStatus',
      'sleepSync',
      `${helperBody}\nreturn hydrateDurableStatus;`,
    ) as (
      lstat: typeof lstatSync,
      read: typeof readFileSync,
      joinFn: typeof path.join,
      isTerminal: (state: string) => boolean,
      sleep: (ms: number) => void,
    ) => (runDir: string, status: Record<string, unknown>) => Record<string, unknown>)(
      lstatSync,
      readImpl,
      path.join,
      (state) => state === 'completed' || state === 'failed' || state === 'stopped',
      () => {},
    );

    const runDir = mkdtempSync(path.join(os.tmpdir(), 'cindy-subagent-ext-retry-'));
    try {
      mkdirSync(path.join(runDir, 'outputs'), { recursive: true });
      const targetOutput = path.join(runDir, 'outputs', 'child-1.txt');
      writeFileSync(targetOutput, 'final-answer');

      let transientLeft = 2;
      const hydrateAfterRetry = makeHydrate(((file: Parameters<typeof readFileSync>[0], enc: Parameters<typeof readFileSync>[1]) => {
        if (file === targetOutput && transientLeft > 0) {
          transientLeft -= 1;
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        return readFileSync(file, enc);
      }) as typeof readFileSync);

      const retried = hydrateAfterRetry(runDir, {
        version: 1,
        runnerInstanceId: 'inst-1',
        state: 'running',
        updatedAt: 1000,
        tasks: [
          { childId: 'child-1', status: 'completed', outputRef: 'child-1.txt', usageSegmentCount: 0 },
        ],
      }) as { tasks: Array<{ output?: string; _outputHydrationPending?: boolean }> };
      expect(transientLeft).toBe(0);
      expect(retried.tasks[0]?.output).toBe('final-answer');
      expect(retried.tasks[0]?._outputHydrationPending).toBeUndefined();

      let exhaustedAttempts = 0;
      const hydrateExhausted = makeHydrate(((file: Parameters<typeof readFileSync>[0], enc: Parameters<typeof readFileSync>[1]) => {
        if (file === targetOutput) {
          exhaustedAttempts += 1;
          throw Object.assign(new Error('EBUSY'), { code: 'EBUSY' });
        }
        return readFileSync(file, enc);
      }) as typeof readFileSync);

      const pending = hydrateExhausted(runDir, {
        version: 1,
        runnerInstanceId: 'inst-1',
        state: 'running',
        updatedAt: 1000,
        tasks: [
          { childId: 'child-1', status: 'completed', outputRef: 'child-1.txt', usageSegmentCount: 0 },
          { childId: 'child-2', status: 'completed', outputRef: 'missing.txt', usageSegmentCount: 0 },
        ],
      }) as { tasks: Array<{ output?: string; _outputHydrationPending?: boolean }> };
      expect(exhaustedAttempts).toBe(5);
      expect(pending.tasks[0]?.output).toBeUndefined();
      expect(pending.tasks[0]?._outputHydrationPending).toBe(true);
      expect(Object.keys(pending.tasks[0]!)).not.toContain('_outputHydrationPending');
      expect(pending.tasks[1]?._outputHydrationPending).toBeUndefined();

      expect(src).toContain('return isTerminalStatus(task.status) && !task._outputHydrationPending;');
    } finally {
      rmSync(runDir, { recursive: true, force: true });
    }
  });
});
