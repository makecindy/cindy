import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { PiSubagentRunnerLaunchRequest } from '@cindy/maker-core';
import { piSubagentRuntimeOwnerId } from '@cindy/maker-core/pi-subagent-runs';
import { CINDY_SUBAGENT_RUNNER_SOURCE } from '../../../../packages/maker-core/src/agents/pi/cindy-subagent-runner-source.ts';

const WRITING_PI = `
  const fs = require('node:fs');
  const file = require('node:path').join(process.env.CINDY_PI_SUBAGENT_RUN_DIR, 'sessions', 'session.jsonl');
  fs.writeFileSync(file, process.pid + '\\n');
  process.stdout.on('error', () => {});
  process.stdin.resume();
  setInterval(() => fs.appendFileSync(file, 'turn\\n'), 100);
  setTimeout(() => process.exit(0), 120000);
`;

interface PiRunnerOwner {
  launchSubagentRunner(request: PiSubagentRunnerLaunchRequest): Promise<void>;
}

export function createHarnessWithPlaceholderRipgrep(root: string): string {
  const dir = path.join(root, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  return root;
}

export async function startPiBackgroundRun(pi: PiRunnerOwner, profile: string, sessionId: string): Promise<void> {
  const runId = randomUUID();
  const runDir = path.join(profile, 'pi-agent-home', 'runtime', 'pi-subagent-runs', sessionId, runId);
  const sessions = path.join(runDir, 'sessions');
  const childConfigHome = path.join(runDir, 'pi-home');
  for (const dir of [sessions, childConfigHome]) fs.mkdirSync(dir, { recursive: true });
  const write = (name: string, content: string) => {
    const file = path.join(runDir, name);
    fs.writeFileSync(file, content, { mode: 0o600 });
    return file;
  };
  write(path.join('pi-home', 'models.json'), '{"providers":{}}\n');
  const runnerFile = write('runner.cjs', `const __name = value => value;\n${CINDY_SUBAGENT_RUNNER_SOURCE}`);
  const configFile = write('config.json', JSON.stringify({
    version: 1, runId, taskId: 'tool-fixture', parentSessionId: sessionId, runDir, cwd: runDir,
    runtimeOwnerId: piSubagentRuntimeOwnerId(process.pid, sessionId),
    binary: process.execPath, binaryPrefixArgs: [write('writing-pi.cjs', WRITING_PI)],
    childConfigHome, bridgeExtension: write('cindy-bridge.ts', 'export default function () {}\n'),
    permissionFile: write('permission.json', '{"mode":"ask"}\n'),
    depth: 1, mode: 'single', context: 'fresh', title: 'fixture', description: 'background fixture', concurrency: 1, timeoutMs: 600_000,
    tasks: [{
      childId: `${runId}-1`, stepId: 'step-1', dependsOn: [], sessionId: `${runId}-1`, sessionDir: sessions, agent: 'scout', title: 'scout',
      task: 'wait', tools: 'read', profilePrompt: 'fixture prompt', provider: 'fixture', model: 'fixture-model', thinking: 'high', cwd: runDir,
    }],
  }));
  await pi.launchSubagentRunner({ runId, runDir, runnerFile, configFile, cwd: runDir, env: { ...process.env } });
}
