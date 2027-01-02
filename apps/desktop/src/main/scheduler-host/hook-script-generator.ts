import { pinHookDirectory } from './hookScriptFiles.js';
import { access, readdir, realpath } from 'node:fs/promises';
import path from 'node:path';
import { pluginSkillProjectionRoot, matchSkillProjection, shellQuotePath } from './hookCommandCore.js';
import { hasSystemNode, type HasSystemNodeOptions } from './hook-runtimes.js';
export {
  remapMissingPluginSkillProjection,
  stabilizeManagedSkillLinks,
  stabilizeHookCommand,
  type PluginSkillProjectionRemapTarget,
} from './hookCommandCore.js';

import type { AgentKind, Maker } from '@cindy/maker-core';
import type { PreRunHookRunResult } from '@cindy/maker-scheduler';
import type { UtilityTextFailure, UtilityTextResult } from '../../shared/utilityTextResult.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface GenerateHookScriptInput {
  description: string;
  scheduleName?: string;
  workingDir?: string;
  currentCommand?: string;
  keepCurrentLocation?: boolean;
  providerId?: string;
  agentKind?: AgentKind;
  model?: string;
}

export interface GenerateHookScriptResult {
  command: string;
  filePath: string;
  content: string;
}

export interface HookScriptGeneratorDeps {
  assertCurrent?: () => void;
  maker: Maker | null;
  fallbackDir: string;
  logger?: { info?: (msg: string, meta?: unknown) => void; warn?: (msg: string, meta?: unknown) => void };
  requestText?: (
    maker: Maker,
    prompt: string,
    opts: {
      source?: string;
      maxTokens: number;
      timeoutMs: number;
      providerId?: string;
      agentKind?: AgentKind;
      model?: string;
    },
  ) => Promise<UtilityTextResult>;
  hasSystemNode?: (opts?: HasSystemNodeOptions) => Promise<boolean>;
}

export type HookScriptUtilityModelErrorCode =
  | 'UTILITY_MODEL_NO_CANDIDATE'
  | 'UTILITY_MODEL_ALL_CANDIDATES_FAILED'
  | 'UTILITY_MODEL_EMPTY_RESPONSE'
  | 'UTILITY_MODEL_TIMEOUT';

const UTILITY_MODEL_ERROR_CODE: Record<UtilityTextFailure['reason'], HookScriptUtilityModelErrorCode> = {
  no_candidate: 'UTILITY_MODEL_NO_CANDIDATE',
  all_candidates_failed: 'UTILITY_MODEL_ALL_CANDIDATES_FAILED',
  empty_response: 'UTILITY_MODEL_EMPTY_RESPONSE',
  timeout: 'UTILITY_MODEL_TIMEOUT',
};

export class HookScriptUtilityModelError extends Error {
  readonly code: HookScriptUtilityModelErrorCode;

  constructor(readonly failure: UtilityTextFailure) {
    const code = UTILITY_MODEL_ERROR_CODE[failure.reason];
    const attempts = failure.attempts
      .map((attempt) =>
        `${attempt.providerId}/${attempt.model}:${attempt.reason}${attempt.httpStatus !== undefined ? `(${attempt.httpStatus})` : ''}`)
      .join(', ');
    super(`[${code}] ${failure.reason}${attempts ? `; attempts=${attempts}` : ''}`);
    this.name = 'HookScriptUtilityModelError';
    this.code = code;
  }
}

const GENERATE_MAX_TOKENS = 4096;
const GENERATE_TIMEOUT_MS = 90_000;
const CURRENT_SCRIPT_CAP = 16 * 1024;

export function buildHookScriptPrompt(input: {
  description: string;
  platform: NodeJS.Platform;
  scheduleName?: string;
  workingDir?: string;
  currentScript?: string;
}): string {
  const lines = [
    'You are writing a pre-run gate script for a task scheduler. The script decides whether a scheduled AI-agent task should run this round.',
    '',
    'Hard protocol (must follow exactly):',
    '- The script is executed with Node.js (>= 18) as an ES module (.mjs file).',
    '- Exit code 0 = let the task run this round. Exit code 2 = skip this round. Any other exit code, crash, or timeout blocks the task (fail-closed), so prefer explicit process.exit(0) / process.exit(2).',
    '- After a complete, successful check, print CINDY_PRECHECK_OK as a standalone stdout line before exit 0 or 2 (including normal no-work skips). This clears past precheck warnings only, never task execution failures. Never emit it for rate-limit/backoff skips or incomplete/degraded checks; exit 2 alone is not proof of recovery.',
    '- The working directory is the task project directory (if any). stdin receives a JSON payload ({ scheduleId, scheduleName, firedAt, workingDir, lastFinishedAt }) — reading it is optional.',
    '- CAUTION: lastFinishedAt is also refreshed by rounds this very script skips (exit 2). Never build "run only if enough time passed since the last real run" on top of it — the script would lock itself out forever. Persist your own timestamp file if you need that.',
    '- Use only Node.js built-in modules (node:fs, node:child_process, node:https, ...). No npm dependencies.',
    '- External CLI tools (git, gh, curl ...) may be invoked via child_process. Unexpected failures must exit non-zero so the scheduler blocks the task instead of silently bypassing the gate.',
    '- Keep it short (usually < 80 lines), with brief comments in Chinese explaining the check.',
    `- Target platform: ${input.platform === 'win32' ? 'Windows' : input.platform === 'darwin' ? 'macOS' : 'Linux'}. Avoid platform-specific shell syntax; do everything inside Node.`,
    '',
    `Task name: ${input.scheduleName?.trim() || '(unnamed)'}`,
    input.workingDir ? `Project directory at run time: ${input.workingDir}` : 'No fixed project directory (script must not assume repo-relative paths unless the user description implies one).',
    '',
    'User requirement (what condition should allow the task to run):',
    input.description.trim(),
  ];
  if (input.currentScript) {
    lines.push(
      '',
      'An existing script is being MODIFIED. Keep its working parts unless the new requirement says otherwise. Current script:',
      '```js',
      input.currentScript,
      '```',
    );
  }
  lines.push(
    '',
    'Output ONLY the complete script wrapped in a single ```js fenced code block. No explanation before or after.',
  );
  return lines.join('\n');
}

export function extractScriptFromResponse(text: string): string | null {
  const fence = /```(?:js|javascript|mjs|node)?[ \t]*\r?\n([\s\S]*?)```/m.exec(text);
  if (fence) {
    const body = fence[1].trim();
    return body.length > 0 ? body : null;
  }
  const trimmed = text.trim();
  if (!trimmed) return null;
  if (/^(import |const |let |function |#!|\/\/|\/\*|'use strict')/m.test(trimmed.split(/\r?\n/, 1)[0] ?? '')) {
    return trimmed;
  }
  return null;
}

export function hookScriptSlug(scheduleName?: string, description?: string): string {
  for (const source of [scheduleName, description]) {
    const slug = (source ?? '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 40);
    if (slug.length >= 3) return slug;
  }
  return 'check';
}

export function parseGeneratedScriptPath(command: string | undefined): string | null {
  if (!command) return null;
  const m = /^(?:node|xdt-node)\s+(?:"([^"]+\.mjs)"|'([^']+\.mjs)'|(\S+\.mjs))\s*$/.exec(
    command.trim(),
  );
  return m ? (m[1] ?? m[2] ?? m[3]) : null;
}

async function readSkillProjections(root: string): Promise<Map<string, string>> {
  const projections = new Map<string, string>();
  const entries = await readdir(root).catch(() => []);
  for (const entry of entries) {
    const entryPath = path.join(root, entry);
    const target = await realpath(entryPath).catch(() => undefined);
    if (target) projections.set(entryPath, target);
  }
  return projections;
}

async function stabilizeHookScriptContent(script: string): Promise<string> {
  if (!script.includes('skill-snapshots')) return script;
  const { parse } = await import('@babel/parser');
  let tokens: ReturnType<typeof parse>['tokens'];
  try {
    tokens = parse(script, { sourceType: 'module', tokens: true }).tokens;
  } catch {
    return script;
  }
  const projectionsByRoot = new Map<string, {
    projections: Map<string, string>;
    installState: string;
    realInstallState: string;
  }>();
  let content = script;
  for (const token of (tokens ?? []).reverse()) {
    if (token.type.label !== 'string') continue;
    const value: string = token.value;
    if (!path.isAbsolute(value) || !/[\\/]ghost-install-state[\\/]skill-snapshots[\\/]/.test(value)) continue;
    if (value.split(/[\\/]/).includes('..')) continue;
    const normalized = path.normalize(value);
    const root = pluginSkillProjectionRoot(normalized);
    if (!root) continue;
    let projectionRoot = projectionsByRoot.get(root);
    if (!projectionRoot) {
      const projections = await readSkillProjections(root);
      const installState = path.dirname(path.dirname(root));
      const realInstallState = projections.size > 0
        ? await realpath(installState).catch(() => installState)
        : installState;
      projectionRoot = { projections, installState, realInstallState };
      projectionsByRoot.set(root, projectionRoot);
    }
    const snapshot = path.join(projectionRoot.realInstallState, path.relative(projectionRoot.installState, normalized));
    for (const [entry, target] of projectionRoot.projections) {
      const stable = matchSkillProjection(snapshot, entry, target);
      if (!stable) continue;
      content = content.slice(0, token.start) + JSON.stringify(stable) + content.slice(token.end);
      break;
    }
  }
  return content;
}

function isMissing(file: string): Promise<boolean> {
  return access(file).then(() => false, error => error.code === 'ENOENT' || error.code === 'ENOTDIR');
}

function rejectRelocation(script: string, directory: string): never {
  const project = path.resolve(path.dirname(script), '..', '..');
  const managed = path.relative(path.join(project, 'scripts', 'schedule-checks'), path.dirname(script)) === '';
  throwIpcError('INVALID_PARAMS', [
    `This schedule already runs ${script}, which is not in ${directory}. Nothing was written and the schedule is unchanged.`,
    managed
      ? `To update that script in place, call again with workingDir "${project}".`
      : 'To keep that script, edit the file directly.',
    'To install a new script instead, call again with the workingDir that should hold it.',
  ].join(' '));
}

async function withHookScript(
  deps: HookScriptGeneratorDeps,
  input: InstallHookScriptInput,
  produce: (previous?: string) => Promise<string>,
): Promise<GenerateHookScriptResult> {
  const workspace = input.workingDir?.trim() ? input.workingDir : undefined;
  const previous = parseGeneratedScriptPath(input.currentCommand);
  const previousTarget = previous && (workspace || path.isAbsolute(previous))
    ? path.resolve(workspace || deps.fallbackDir, previous)
    : null;
  const staysInFallback = input.keepCurrentLocation && previousTarget !== null &&
    path.relative(deps.fallbackDir, path.dirname(previousTarget)) === '' && !(await isMissing(previousTarget));
  const project = staysInFallback ? undefined : workspace;
  const root = path.resolve(project || deps.fallbackDir);
  const generatedDir = project ? path.join(root, 'scripts', 'schedule-checks') : root;
  const relative = previousTarget && path.relative(root, previousTarget);
  const outside = !!relative && (relative === '..' || relative.startsWith('..' + path.sep) || path.isAbsolute(relative));
  const authored = !!input.script?.trim();
  const target = outside ? null : previousTarget;
  const targetDir = target ? path.dirname(target) : null;

  deps.assertCurrent?.();
  const generated = pinHookDirectory(generatedDir);
  let existing: ReturnType<typeof pinHookDirectory> | undefined;
  try {
    existing = targetDir ? pinHookDirectory(targetDir) : undefined;
    const reusable = targetDir !== null && path.relative(generatedDir, targetDir) === '' &&
      generated.directoryIdentity !== null && generated.directoryIdentity === existing?.directoryIdentity;
    const old = existing && target ? await existing.access(path.basename(target), 'read') : null;
    if (input.keepCurrentLocation && previousTarget && !(reusable && old !== null) && !(await isMissing(previousTarget))) {
      rejectRelocation(previousTarget, generatedDir);
    }
    deps.assertCurrent?.();
    const startedAt = Date.now();
    const content = await stabilizeHookScriptContent(await produce(old?.slice(0, CURRENT_SCRIPT_CAP)));
    const bytes = content.endsWith('\n') ? content : content + '\n';
    let filePath: string;
    deps.assertCurrent?.();
    let replaced = false;
    if (reusable && existing && old !== null && target) {
      await existing.access(path.basename(target), 'replace', bytes);
      filePath = target;
      replaced = true;
    } else {
      const slug = hookScriptSlug(input.scheduleName, input.description);
      let name = slug + '.mjs';
      for (let n = 2; await generated.access(name, 'create', bytes) === null; n++) {
        name = slug + '-' + n + '.mjs';
        deps.assertCurrent?.();
      }
      filePath = path.join(generatedDir, name);
    }
    deps.assertCurrent?.();
    const command = buildHookCommand(filePath);
    deps.logger?.info?.(authored ? '[hook-script-generator] agent-authored script installed' : '[hook-script-generator] script written', {
      filePath, command, modified: replaced, ...(!authored && { elapsedMs: Date.now() - startedAt }),
    });
    return { filePath, command, content };
  } finally {
    existing?.close();
    generated.close();
  }
}

export function resolveHookScriptPath(input: {
  workingDir?: string;
  fallbackDir: string;
  slug: string;
  reusePath?: string | null;
  exists: (p: string) => boolean;
}): { filePath: string; relativeToWorkingDir: boolean } {
  if (input.reusePath) {
    return { filePath: input.reusePath, relativeToWorkingDir: false };
  }
  const dir = input.workingDir?.trim()
    ? path.join(input.workingDir, 'scripts', 'schedule-checks')
    : input.fallbackDir;
  const relativeToWorkingDir = !!input.workingDir?.trim();
  let candidate = path.join(dir, `${input.slug}.mjs`);
  let n = 2;
  while (input.exists(candidate)) {
    candidate = path.join(dir, `${input.slug}-${n}.mjs`);
    n += 1;
  }
  return { filePath: candidate, relativeToWorkingDir };
}

export function buildHookCommand(
  filePath: string,
  workingDir?: string,
): string {
  if (workingDir?.trim()) {
    const rel = path.relative(workingDir, filePath);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
      const relPosix = rel.split(path.sep).join('/');
      return /^[A-Za-z0-9_\-./]+$/.test(relPosix)
        ? `node ${relPosix}`
        : `node ${shellQuotePath(relPosix)}`;
    }
  }
  return `node ${shellQuotePath(filePath)}`;
}

async function requireNodeForGeneration(deps: HookScriptGeneratorDeps, workingDir?: string): Promise<void> {
  const probe = deps.hasSystemNode ?? hasSystemNode;
  deps.assertCurrent?.();
  const cwd = workingDir?.trim() ? workingDir : undefined;
  const available = await probe({ forceProbe: true, ...(cwd ? { cwd } : {}) });
  deps.assertCurrent?.();
  if (!available) {
    throw Object.assign(new Error('Node.js is required to generate a pre-run check. Install Node.js, add its executable directory to the PATH used to launch Cindy, restart Cindy and try again.'), { code: 'HOOK_NODE_REQUIRED' });
  }
}

export async function generateHookScript(
  deps: HookScriptGeneratorDeps,
  input: GenerateHookScriptInput,
): Promise<GenerateHookScriptResult> {
  if (!deps.maker && !deps.requestText) {
    throw new Error('hook script generation failed: maker not ready');
  }
  await requireNodeForGeneration(deps, input.workingDir);
  return withHookScript(deps, input, previous => requestHookContent(deps, input, previous));
}

async function requestHookContent(deps: HookScriptGeneratorDeps, input: GenerateHookScriptInput, currentScript?: string) {
  const { requestText } = deps;
  if (!requestText) throw new Error('hook script generation failed: utility model unavailable');

  deps.assertCurrent?.();
  const prompt = buildHookScriptPrompt({
    description: input.description,
    platform: process.platform,
    scheduleName: input.scheduleName,
    workingDir: input.workingDir,
    currentScript,
  });

  const response = await requestText(deps.maker as Maker, prompt, {
    source: 'hook-generation',
    maxTokens: GENERATE_MAX_TOKENS,
    timeoutMs: GENERATE_TIMEOUT_MS,
    providerId: input.providerId,
    agentKind: input.agentKind,
    model: input.model,
  });
  if (!response.ok) throw new HookScriptUtilityModelError(response);
  const script = extractScriptFromResponse(response.text);
  if (!script) {
    throw new Error('hook script generation failed: response did not contain a code block');
  }
  return script;
}

export type HookScriptSelfTest = PreRunHookRunResult;

export interface InstallHookScriptInput extends Omit<GenerateHookScriptInput, 'description'> {
  description?: string;
  script?: string;
  timeoutMs?: number;
}

export interface InstallHookScriptResult extends GenerateHookScriptResult {
  test: HookScriptSelfTest;
}

const DEFAULT_SELF_TEST_TIMEOUT_MS = 30_000;

export async function installHookScript(
  deps: HookScriptGeneratorDeps,
  input: InstallHookScriptInput,
): Promise<InstallHookScriptResult> {
  let written: GenerateHookScriptResult;
  const script = input.script?.trim();
  if (script) {
    await requireNodeForGeneration(deps, input.workingDir);
    written = await withHookScript(deps, input, async () => script);
  } else {
    const description = input.description?.trim();
    if (!description) {
      throw new Error('installHookScript: either script or description is required');
    }
    written = await generateHookScript(deps, { ...input, description });
  }

  const { executePreRunHook } = await import('./pre-run-hook.js');
  const selfTestTimeoutMs =
    typeof input.timeoutMs === 'number' && Number.isFinite(input.timeoutMs) && input.timeoutMs > 0
      ? Math.floor(input.timeoutMs)
      : DEFAULT_SELF_TEST_TIMEOUT_MS;
  const test = await executePreRunHook({
    command: written.command,
    assertCurrent: deps.assertCurrent,
    timeoutMs: selfTestTimeoutMs,
    cwd: input.workingDir,
    stdinPayload: {
      event: 'schedule-pre-run',
      scheduleId: 'self-test',
      scheduleName: input.scheduleName ?? 'self-test',
      runId: 'self-test',
      firedAt: Date.now(),
      workingDir: input.workingDir,
    },
  });
  return { ...written, test };
}
