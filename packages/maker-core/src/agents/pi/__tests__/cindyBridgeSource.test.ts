import {
  globSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  mkdirSync,
  opendirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { createInterface } from 'node:readline';
import { runInNewContext } from 'node:vm';

import ts from 'typescript';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  CINDY_BRIDGE_EXTENSION_SOURCE,
  CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS,
  CINDY_PI_BASH_MAX_TIMEOUT_SECONDS,
  normalizePiBalanceRejection,
} from '../cindy-bridge-source.js';
import { loadRejectedRequestHooks } from './cindyBridgeHooks.fixture.js';
import { CONTROL_MARKER_KEY_FILENAME } from '../control-request-marker.js';
import { limitSkillPromptDescriptions } from '../skill-prompt-budget.js';
import { formatPermissionDenial } from '../../shared/auto-review-decision.js';

it('only exposes a signal to request an isolated worktree in the IM project query bridge', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const imWorktreeToken =');
  const end = source.indexOf("pi.on('before_provider_request'", start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const registerTool = vi.fn();
  const on = vi.fn();
  const setActiveTools = vi.fn();
  const env = { CINDY_PI_TURN_TOOL_POLICY: 'instance', CINDY_PI_IM_PROJECT_QUERY: '', CINDY_PI_IM_QUERY_TOOLS: '' };
  const context = {
    registerCindyPlanTool: vi.fn(), registerCindyQuestionTool: vi.fn(), localHostToolsOnly: false,
    process: { env }, guestToolGate: null, toolsDisabledForTurn: () => false,
    currentPermissionState: () => ({ reviewOnly: true }),
    pi: { on, registerTool, setActiveTools, getActiveTools: () => ['read'] },
  };
  runInNewContext(compiled, { ...context });
  expect(registerTool).not.toHaveBeenCalled();
  env.CINDY_PI_IM_PROJECT_QUERY = '1';
  runInNewContext(compiled, { ...context });
  expect(registerTool).toHaveBeenCalledOnce();
  on.mock.calls[0]![1]();
  expect(setActiveTools).toHaveBeenCalledWith(['read', 'cindy_request_worktree']);
  const tool = registerTool.mock.calls[0]![0];
  const notify = vi.fn();
  const call = (args: unknown) => tool.execute('id', args, undefined, undefined, { ui: { notify } });
  await expect(call({ path: 'extra' })).rejects.toThrow('unavailable');
  expect(notify).not.toHaveBeenCalled();
  await call({});
  expect(notify).toHaveBeenCalledWith('cindy:request-worktree:instance', 'info');
  env.CINDY_PI_IM_QUERY_TOOLS = '1';
  runInNewContext(compiled, { ...context });
  const query = registerTool.mock.calls[1]![0];
  expect(query.name).toBe('cindy_project_query');
  const input = vi.fn(async () => JSON.stringify({ text: 'history' }));
  const args = { operation: 'group_history', arguments_json: '{"query":"update"}' };
  await expect(query.execute('id', args, undefined, undefined, { ui: { input } })).resolves.toMatchObject({
    content: [{ type: 'text', text: 'history' }],
  });
  expect(input).toHaveBeenCalledWith('cindy:project-query:instance', JSON.stringify(args));
  const blockedUrl = 'This read-only snapshot does not support reading that URL. The request was not sent to the website.';
  input.mockResolvedValueOnce(JSON.stringify({ text: blockedUrl, isError: true }));
  await expect(query.execute('id', {
    operation: 'browser_read', arguments_json: '{"url":"https://example.org/"}',
  }, undefined, undefined, { ui: { input } })).rejects.toThrow(blockedUrl);
  expect(context.registerCindyPlanTool).not.toHaveBeenCalled();
  expect(context.registerCindyQuestionTool).not.toHaveBeenCalled();
  registerTool.mockClear();
  runInNewContext(compiled, { ...context, currentPermissionState: () => ({ reviewOnly: false }) });
  expect(registerTool).not.toHaveBeenCalled();
  expect(context.registerCindyPlanTool).toHaveBeenCalledWith(context.pi);
  expect(context.registerCindyQuestionTool).toHaveBeenCalledWith(context.pi);
});

describe('skill prompt description budget', () => {
  it('leaves short descriptions and prompts without skills untouched', () => {
    const short = '<available_skills><skill><name>demo</name><description>短描述</description><location>/skills/demo</location></skill></available_skills>';
    expect(limitSkillPromptDescriptions(short)).toBeUndefined();
    expect(limitSkillPromptDescriptions('<description>' + 'x'.repeat(200) + '</description>')).toBeUndefined();
  });

  it('truncates by Unicode code points at a natural boundary and preserves metadata', () => {
    const prompt = '<available_skills><skill><name>demo</name><description>'
      + '这是一个很长的技能描述，用于说明它会在自然标点处安全截断。'.repeat(8)
      + '</description><location>/skills/demo/SKILL.md</location></skill></available_skills>';
    const result = limitSkillPromptDescriptions(prompt);
    expect(result).toBeDefined();
    expect(result).toContain('<name>demo</name>');
    expect(result).toContain('<location>/skills/demo/SKILL.md</location>');
    const description = result!.match(/<description>(.*?)<\/description>/u)![1];
    expect(Array.from(description).length).toBeLessThanOrEqual(160);
    expect(description.endsWith('…')).toBe(true);
  });

  it('decodes and re-escapes entities without splitting emoji or entities', () => {
    const value = '&apos; &amp; &lt; &gt; &quot; 😀 '.repeat(40);
    const prompt = `<available_skills><skill><name>entities</name><description>${value}</description><location>/skills/entities</location></skill></available_skills>`;
    const result = limitSkillPromptDescriptions(prompt)!;
    const description = result.match(/<description>(.*?)<\/description>/u)![1];
    const decoded = description.replace(/&(#(?:x[0-9a-f]+|[0-9]+)|amp|lt|gt|quot|apos);/giu, (match, entity: string) => {
      if (entity === 'amp') return '&';
      if (entity === 'lt') return '<';
      if (entity === 'gt') return '>';
      if (entity === 'quot') return '"';
      if (entity === 'apos') return "'";
      const radix = entity[1]?.toLowerCase() === 'x' ? 16 : 10;
      return String.fromCodePoint(Number.parseInt(entity.slice(radix === 16 ? 2 : 1), radix));
    });
    expect(Array.from(decoded).length).toBeLessThanOrEqual(160);
    expect(decoded.endsWith('…')).toBe(true);
    expect(description).not.toMatch(/&(?!(?:amp|lt|gt|quot|apos|#\d+|#x[0-9a-f]+);)/iu);
    expect(description).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u);
    expect(result).toContain('<location>/skills/entities</location>');
    expect(limitSkillPromptDescriptions(result)).toBeUndefined();
  });

  it('only edits descriptions inside available skills and reports the real-skill byte reduction', () => {
    const outside = '<description>' + 'outside '.repeat(30) + '</description>';
    const skills = Array.from({ length: 59 }, (_, index) => `<skill><name>skill-${index}</name><description>${index % 3 === 0 ? '长描述 '.repeat(80) : 'short description'}</description><location>/skills/skill-${index}/SKILL.md</location></skill>`).join('');
    const prompt = outside + `<available_skills>${skills}</available_skills>`;
    const result = limitSkillPromptDescriptions(prompt)!;
    expect(result.slice(0, outside.length)).toBe(outside);
    expect(Buffer.byteLength(prompt)).toBeGreaterThan(Buffer.byteLength(result));
    expect(Buffer.byteLength(prompt) - Buffer.byteLength(result)).toBeGreaterThan(1000);
    expect(limitSkillPromptDescriptions(result)).toBeUndefined();
  });

  it('does not let an unclosed skill tag in prose capture a later skills block', () => {
    const proseDescription = '<description>' + 'prose '.repeat(80) + '</description>';
    const realDescription = '<description>' + 'real skill '.repeat(80) + '</description>';
    const prompt = '<available_skills> prose mentions ' + proseDescription
      + '<available_skills><skill><name>real</name>' + realDescription
      + '<location>/skills/real/SKILL.md</location></skill></available_skills>';
    const result = limitSkillPromptDescriptions(prompt)!;
    expect(result).toContain(proseDescription);
    expect(result).toContain('<name>real</name>');
    const real = result.match(/<name>real<\/name>[\s\S]*?<description>(.*?)<\/description>/u)![1];
    expect(Array.from(real).length).toBeLessThanOrEqual(160);
    expect(real.endsWith('…')).toBe(true);
  });

  it('chains with task and hosted workspace before_agent_start injections', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const taskSystemPromptFile =');
    const end = source.indexOf('if (localHostToolsOnly)', start);
    const compiled = ts.transpileModule(source.slice(start, end), {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const handlers: Array<(event: any) => any> = [];
    const context: Record<string, any> = {
      process: { env: { CINDY_PI_TASK_SYSTEM_PROMPT_FILE: '/fixture/task.md' } },
      readFileSync: () => 'taskSystemPrompt',
      pi: { on: (_name: string, handler: (event: any) => any) => handlers.push(handler) },
    };
    runInNewContext(compiled, context);
    expect(handlers).toHaveLength(2);
    let event = { systemPrompt: 'base\n# Workspace\nworkspace-note\n<available_skills><skill><name>demo</name><description>' + 'x'.repeat(300) + '</description><location>/skills/demo/SKILL.md</location></skill></available_skills>' };
    for (const handler of handlers) {
      const result = handler(event);
      if (result?.systemPrompt) event = { ...event, systemPrompt: result.systemPrompt };
    }
    expect(event.systemPrompt).toContain('base\n# Workspace\nworkspace-note');
    expect(event.systemPrompt).toContain('taskSystemPrompt');
    expect(event.systemPrompt).toContain('<name>demo</name>');
    expect(event.systemPrompt).toContain('<location>/skills/demo/SKILL.md</location>');
    expect(Array.from(event.systemPrompt.match(/<description>(.*?)<\/description>/u)![1]).length).toBeLessThanOrEqual(160);
  });

  it.each([
    ['posix', path.posix, '/home/me/pi-agent-home/run-tmp'],
    ['win32', path.win32, 'C:\\Users\\me\\pi-agent-home\\run-tmp'],
  ] as const)('shows the per-task link instead of the per-launch runtime directory (%s)', (_name, pathApi, runTmp) => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const end = source.indexOf('const taskSystemPromptFile =');
    const compiled = ts.transpileModule(source.slice(source.lastIndexOf('const configHome =', end), end), {
      compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const shownPaths = (configHome: string, alias?: string) => {
      const handlers: Array<(event: any) => any> = [];
      runInNewContext(compiled, {
        path: pathApi,
        process: { env: { PI_CODING_AGENT_DIR: configHome, CINDY_PI_CONFIG_HOME_ALIAS: alias } },
        pi: { on: (_event: string, handler: (event: any) => any) => handlers.push(handler) },
      });
      const systemPromptOptions = {
        contextFiles: [{ path: pathApi.join(configHome, 'AGENTS.md'), content: configHome }],
        skills: [{ name: 'fixture', filePath: pathApi.join(configHome, 'cindy-managed-skills', '0', 'SKILL.md') }],
      };
      for (const handler of handlers) expect(handler({ systemPrompt: configHome, systemPromptOptions })).toBeUndefined();
      expect(systemPromptOptions.contextFiles[0]!.content).toBe(configHome);
      return [systemPromptOptions.contextFiles[0]!.path, systemPromptOptions.skills[0]!.filePath];
    };
    const alias = pathApi.join(runTmp, 'task-fixture');
    const [one, two] = ['1'.repeat(32), '2'.repeat(32)].map((id) => pathApi.join(runTmp, id));
    const paths = (home: string) => [pathApi.join(home, 'AGENTS.md'), pathApi.join(home, 'cindy-managed-skills', '0', 'SKILL.md')];
    expect(shownPaths(one!, alias)).toEqual(paths(alias));
    expect(shownPaths(two!, alias)).toEqual(paths(alias));
    expect(shownPaths(one!)).toEqual(paths(one!));
    const inheritedByChild = pathApi.join(runTmp, 'child', '3'.repeat(32));
    expect(shownPaths(inheritedByChild, alias)).toEqual(paths(inheritedByChild));
  });
});

it('strips Fast control paths from shell environments without mutating the runner environment', () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const SECRET_ENV_NAMES =');
  const end = source.indexOf('function isolatedBashEnvironment', start);
  const compiled = ts.transpileModule(source.slice(start, end) + '\nresult = withoutPiSecrets(input);', {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const input = { PATH: '/fixture/bin', CINDY_PI_MODEL_REQUEST_PREFS_FILE: '/fixture/prefs.json',
    CINDY_PI_TASK_SYSTEM_PROMPT_FILE: '/fixture/task-system-prompt.md', CINDY_PI_CONFIG_HOME_ALIAS: '/fixture/task-link' };
  const sandbox = {
    process: { env: {} }, input, result: undefined,
    PI_PACKAGE_MANAGEMENT_ENV: 'CINDY_PI_PACKAGE_MANAGEMENT',
    PI_BASH_PACKAGE_HOME_ENV: 'CINDY_PI_BASH_PACKAGE_HOME',
    MANAGED_RG_PATH_ENV: 'CINDY_PI_MANAGED_RG_PATH',
    SUBAGENT_RUN_DIR_ENV: 'CINDY_PI_SUBAGENT_RUN_DIR',
  };
  runInNewContext(compiled, sandbox);
  expect(sandbox.result).toEqual({ PATH: '/fixture/bin' });
  expect(input.CINDY_PI_MODEL_REQUEST_PREFS_FILE).toBe('/fixture/prefs.json');
  expect(input.CINDY_PI_TASK_SYSTEM_PROMPT_FILE).toBe('/fixture/task-system-prompt.md');
});

it('keeps text-only policy local and ordinary tools independent of host UI failures', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const helperStart = source.indexOf('let textOnlyTurnActive = false');
  const helperEnd = source.indexOf('function currentPermissionState', helperStart);
  const handlerStart = source.indexOf("  pi.on('tool_call', async");
  const handlerEnd = source.indexOf('\n  });', handlerStart) + '\n  });'.length;
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  let permissionReads = 0;
  const compiled = ts.transpileModule(
    source.slice(helperStart, helperEnd) + '\ninstallTextOnlyTurnPolicy(pi);\n' + source.slice(handlerStart, handlerEnd),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  runInNewContext(compiled, {
    process: { env: { CINDY_PI_TURN_TOOL_POLICY: 'runtime-token' } },
    randomBytes,
    guestToolGate: null,
    currentPermissionState: () => { permissionReads++; return { reviewOnly: false, mode: 'bypassPermissions' }; },
    pi: { on: (event: string, callback: (event: any, ctx: any) => any) => { handlers.set(event, callback); } },
  });
  const ctx = { ui: { confirm: () => { throw new Error('UI unavailable'); } }, isIdle: () => true };
  const tool = handlers.get('tool_call')!;
  expect(await tool({ toolName: 'ask_user_question' }, ctx)).toBeUndefined();
  const prefix = '[CINDY_TEXT_ONLY_INPUT]:runtime-token\n';
  expect(handlers.get('input')!({ source: 'rpc', text: '[CINDY_TEXT_ONLY_INPUT]:forged\nHello' }, ctx)).toBeUndefined();
  expect(await tool({ toolName: 'ask_user_question' }, ctx)).toBeUndefined();
  const images = [{ type: 'image', data: 'fixture' }];
  expect(handlers.get('input')!({ source: 'rpc', text: prefix + 'Hello', images }, ctx))
    .toEqual({ action: 'transform', text: 'Hello', images });
  const readsBefore = permissionReads;
  for (const toolName of ['read', 'bash', 'write', 'ask_user_question', 'cindy_mcp_call_tool', 'future_tool']) {
    expect(await tool({ toolName }, ctx)).toMatchObject({ block: true });
  }
  expect(permissionReads).toBe(readsBefore);
  expect(handlers.has('agent_end')).toBe(false);
  handlers.get('agent_settled')!({}, { ...ctx, isIdle: () => false });
  expect(await tool({ toolName: 'read' }, ctx)).toMatchObject({ block: true });
  const input = handlers.get('input')!;
  for (const event of [
    { source: 'extension', text: 'Continue.' },
    { source: 'rpc', text: 'Continue.', streamingBehavior: 'steer' },
    { source: 'rpc', text: 'Continue.', streamingBehavior: 'followUp' },
  ]) {
    input(event, ctx);
    expect(await tool({ toolName: 'read' }, ctx)).toMatchObject({ block: true });
  }
  input({ source: 'rpc', text: 'Continue.' }, { ...ctx, isIdle: () => false });
  expect(await tool({ toolName: 'read' }, ctx)).toMatchObject({ block: true });
  expect(input({ source: 'rpc', text: 'New ordinary request.' }, ctx)).toBeUndefined();
  expect(await tool({ toolName: 'ask_user_question' }, ctx)).toBeUndefined();
  input({ source: 'rpc', text: prefix + 'Hello again.' }, ctx);
  expect(await tool({ toolName: 'read' }, ctx)).toMatchObject({ block: true });
  handlers.get('agent_settled')!({}, ctx);
  expect(await tool({ toolName: 'ask_user_question' }, ctx)).toBeUndefined();
});

it('registers model routing only after the first selected RPC input', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('let textOnlyTurnActive = false');
  const end = source.indexOf('function currentPermissionState', start);
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const compiled = ts.transpileModule(source.slice(start, end)
    + '\nconst runtime = installRuntimeModelControl(pi);\ninstallTextOnlyTurnPolicy(pi, runtime.prepare);',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const physical = { provider: 'fixture', id: 'original' };
  const router = { provider: 'cindy-runtime-router', id: 'selected-task' };
  const setModel = vi.fn(async () => true);
  const registerVirtualModel = vi.fn();
  runInNewContext(compiled, { process: { env: { CINDY_PI_TURN_TOOL_POLICY: 'runtime-token' } },
    randomBytes,
    pi: { on: (name: string, handler: (event: any, ctx: any) => any) => handlers.set(name, handler),
      setModel, registerVirtualModel, setThinkingLevel: vi.fn() } });
  const input = handlers.get('input')!;
  const ctx = { isIdle: () => true, model: physical, modelRegistry: { find: () => router } };
  expect(input({ source: 'rpc', text: 'Ordinary input' }, ctx)).toBeUndefined();
  expect(handlers.has('before_agent_start')).toBe(false);
  expect(setModel).not.toHaveBeenCalled();
  expect(await input({ source: 'rpc', text: '[CINDY_MODEL_REQUEST]:runtime-token\nSelected input' }, ctx))
    .toEqual({ action: 'transform', text: 'Selected input', images: undefined });
  expect(setModel).toHaveBeenCalledWith(router);
  expect(registerVirtualModel).toHaveBeenCalledOnce();
  expect(handlers.has('before_agent_start')).toBe(false);
  await input({ source: 'rpc', text: 'Deselected input' }, { ...ctx, model: router });
  expect(setModel).toHaveBeenLastCalledWith(physical);
  setModel.mockClear();
  expect(input({ source: 'rpc', text: 'Next ordinary input' }, ctx)).toBeUndefined();
  expect(setModel).not.toHaveBeenCalled();
});

it('restores the routed model baseline and refreshes its window after resuming', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('let textOnlyTurnActive = false');
  const end = source.indexOf('function currentPermissionState', start);
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const compiled = ts.transpileModule(source.slice(start, end)
    + '\nconst runtime = installRuntimeModelControl(pi);\ninstallTextOnlyTurnPolicy(pi, runtime.prepare);',
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
  const original = { provider: 'fixture', id: 'original', contextWindow: 1_000_000, maxTokens: 262_144 };
  const replacement = { provider: 'fixture', id: 'replacement', contextWindow: 500_000, maxTokens: 65_536 };
  const router = { provider: 'cindy-runtime-router', id: 'selected-task' };
  const models = new Map([[`${original.provider}/${original.id}`, original], [`${replacement.provider}/${replacement.id}`, replacement]]);
  const modelRegistry = {
    find: (provider: string, modelId: string) => provider === router.provider && modelId === router.id
      ? router : models.get(`${provider}/${modelId}`),
  };
  const setModel = vi.fn(async () => true);
  const registerVirtualModel = vi.fn();
  runInNewContext(compiled, { process: { env: { CINDY_PI_TURN_TOOL_POLICY: 'runtime-token' } },
    randomBytes,
    pi: { on: (name: string, handler: (event: any, ctx: any) => any) => handlers.set(name, handler),
      setModel, registerVirtualModel, setThinkingLevel: vi.fn() } });
  const input = handlers.get('input')!;
  const sessionManager = { getBranch: () => [{ type: 'model_change', provider: original.provider, modelId: original.id }] };
  const resumed = { isIdle: () => true, model: router, modelRegistry, sessionManager };
  await input({ source: 'rpc', text: '[CINDY_MODEL_REQUEST]:runtime-token\nResumed input' }, resumed);
  expect(registerVirtualModel).toHaveBeenLastCalledWith(expect.objectContaining({
    contextWindow: original.contextWindow, maxTokens: original.maxTokens,
  }));
  await input({ source: 'rpc', text: '[CINDY_MODEL_REQUEST]:runtime-token\nSwitched input' }, {
    ...resumed, model: replacement,
  });
  expect(registerVirtualModel).toHaveBeenLastCalledWith(expect.objectContaining({
    contextWindow: replacement.contextWindow, maxTokens: replacement.maxTokens,
  }));
  await input({ source: 'rpc', text: 'Deselected input' }, { ...resumed, model: router });
  expect(setModel).toHaveBeenLastCalledWith(replacement);
});

it('lets a shared user\'s Pi call only tools that Cindy extensions registered', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const gateStart = source.indexOf('function createCindyGuestToolGate');
  const gateEnd = source.indexOf('\nconst PERMISSION_TITLE', gateStart);
  const handlerStart = source.indexOf("  pi.on('tool_call', async");
  const handlerEnd = source.indexOf('\n  });', handlerStart) + '\n  });'.length;
  expect(source).toContain('createCindyGuestToolGate(piApi, ["cindy_subagent"])');
  const handlers = new Map<string, (event: any, ctx: any) => any>();
  const registered: string[] = [];
  const api = {
    on: (event: string, callback: (event: any, ctx: any) => any) => { handlers.set(event, callback); },
    registerTool(tool: { name: string }) { registered.push(tool.name); },
    getActiveTools() { return ['read']; },
  };
  const compiled = ts.transpileModule(
    source.slice(gateStart, gateEnd)
      + '\nconst guestToolGate = createCindyGuestToolGate(api, ["cindy_subagent"]);\nconst pi = guestToolGate.pi;'
      + '\npi.registerTool({ name: "read" });\npi.registerTool({ name: "cindy_mcp_call_tool" });\nresult = pi.getActiveTools();\ngate = guestToolGate;\n'
      + source.slice(handlerStart, handlerEnd),
    { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const sandbox: Record<string, unknown> = {
    api, result: undefined, gate: undefined, Proxy, Reflect,
    toolsDisabledForTurn: () => false,
    currentPermissionState: () => ({ reviewOnly: false, mode: 'bypassPermissions' }),
  };
  runInNewContext(compiled, sandbox);
  expect(registered).toEqual(['read', 'cindy_mcp_call_tool']);
  expect(sandbox.result).toEqual(['read']);
  const tool = handlers.get('tool_call')!;
  const ctx = { ui: { confirm: async () => true }, isIdle: () => true };
  for (const toolName of ['powershell', 'codemode', 'tool_search', 'mcp__local__run', 'future_builtin', undefined]) {
    expect(await tool({ toolName, input: {} }, ctx)).toMatchObject({ block: true, reason: expect.stringMatching(/shared provider/) });
  }
  const gate = sandbox.gate as { blocks: (toolName: unknown) => boolean };
  for (const toolName of ['read', 'cindy_mcp_call_tool', 'cindy_subagent']) expect(gate.blocks(toolName)).toBe(false);
  expect(gate.blocks('subagent')).toBe(true);
});


const canLinkFile = (() => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-bridge-file-link-probe-'));
  try {
    const target = path.join(root, 'target');
    writeFileSync(target, 'probe');
    symlinkSync(target, path.join(root, 'link'), 'file');
    return true;
  } catch {
    return false;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }

})();

type ReviewSearchHelpers = {
  collectReadonlyCredentialEvidence: (
    toolName: string,
    input: unknown,
  ) => { paths: string[]; touchesCredential: boolean };
  filterReviewGrepResult: (
    result: unknown,
    input: unknown,
    allowedPaths: string[],
  ) => { content: Array<{ text?: string }>; details?: unknown };
  reviewSearchPathIsVisible: (
    candidate: string,
    allowedPaths: string[],
    baseDir?: string,
  ) => boolean;
  rgGlob: (
    pattern: string,
    cwd: string,
    options: { ignore: string[]; limit: number },
  ) => Promise<string[]>;
};

function loadBashIsolationHelper(
  pathImpl: typeof path,
): (
  env: Record<string, string | undefined>,
  home: string | undefined,
) => Record<string, string | undefined> {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const constantsStart = source.indexOf('const MANAGED_RG_PATH_ENV');
  const constantsEnd = source.indexOf('const PI_PACKAGE_MANAGEMENT_TITLE');
  const start = source.indexOf('const SECRET_ENV_NAMES');
  const end = source.indexOf('function managedRipgrepPath');
  if (constantsStart < 0 || constantsEnd <= constantsStart || start < 0 || end <= start) {
    throw new Error('bash isolation helper was not found');
  }
  const executableSource = [
    source.slice(constantsStart, constantsEnd),
    source.slice(start, end),
    '(globalThis as any).isolatedBashEnvironment = isolatedBashEnvironment;',
  ].join('\n');
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Record<string, unknown> = { path: pathImpl, process: { env: {} } };
  runInNewContext(compiled, context);
  return context.isolatedBashEnvironment as (
    env: Record<string, string | undefined>,
    home: string | undefined,
  ) => Record<string, string | undefined>;
}

function loadFileWriteTargetHelper(): (targetPath: string) => string | null {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('function resolveFileWriteTargetPath');
  const end = source.indexOf('function reviewAncestorsWithin', start);
  if (start < 0 || end <= start) throw new Error('file-write target helper was not found');
  const executableSource = [
    source.slice(start, end),
    '(globalThis as any).resolveFileWriteTargetPath = resolveFileWriteTargetPath;',
  ].join('\n');
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Record<string, unknown> = { path, lstatSync, realpathSync };
  runInNewContext(compiled, context);
  return context.resolveFileWriteTargetPath as (targetPath: string) => string | null;
}

function loadWritableRootResolver(
  workingDir: string,
): (writableRoots: string[]) => string[] | null {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('function resolveWritableRootsForHost');
  const end = source.indexOf('function reviewAncestorsWithin', start);
  if (start < 0 || end <= start) throw new Error('writable-root resolver was not found');
  const executableSource = [
    source.slice(start, end),
    '(globalThis as any).resolveWritableRootsForHost = resolveWritableRootsForHost;',
  ].join('\n');
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Record<string, unknown> = {
    process: { cwd: () => workingDir },
    realpathSync,
  };
  runInNewContext(compiled, context);
  return context.resolveWritableRootsForHost as (writableRoots: string[]) => string[] | null;
}

function loadBashPackageHomeHelper(): {
  resolveBashPackageHome: () => string | undefined;
  env: Record<string, string | undefined>;
  globalThis: Record<string, unknown>;
} {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const BRIDGE_RELOAD_STASH_GLOBAL');
  const end = source.indexOf('// 凭证/密钥路径特征由 maker-core 的单一来源生成');
  if (start < 0 || end <= start) throw new Error('bash package home helper was not found');
  const executableSource = [
    "const PI_BASH_PACKAGE_HOME_ENV = 'CINDY_PI_BASH_PACKAGE_HOME';",
    source.slice(start, end),
    '(globalThis as any).resolveBashPackageHome = resolveBashPackageHome;',
  ].join('\n');
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Record<string, unknown> & { process: { env: Record<string, string | undefined> } } = {
    process: { env: {} },
    path,
  };
  runInNewContext(compiled, context);
  const resolveBashPackageHome = context.resolveBashPackageHome as () => string | undefined;
  if (typeof resolveBashPackageHome !== 'function') {
    throw new Error('bash package home helper was not loaded');
  }
  return {
    resolveBashPackageHome,
    env: context.process.env as Record<string, string | undefined>,
    globalThis: context,
  };
}

function powerShellOverlayEnabled(platform: NodeJS.Platform, factory: unknown, guest = false): boolean {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const createPowerShellTool =');
  const end = source.indexOf('// Cindy owns a separate Pi extension store.', start);
  if (start < 0 || end <= start) throw new Error('PowerShell overlay was not found');
  const condition = /^\s*if \((.*createPowerShellTool.*)\) \{$/m.exec(source.slice(start, end))?.[1];
  if (!condition) throw new Error('PowerShell overlay condition was not found');
  return Boolean(runInNewContext(condition, {
    createPowerShellTool: factory,
    process: { platform },
    guestToolGate: guest ? {} : null,
  }));
}

function loadPowerShellReadEvidence(
  cwd: string,
): (input: unknown) => { targets: string[]; unresolved: boolean } {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const POWERSHELL_DIRECT_FILE_READ_COMMANDS');
  const end = source.indexOf('function bashInputReadEvidence', start);
  if (start < 0 || end <= start) throw new Error('PowerShell read evidence helper was not found');
  const executableSource = [
    'type BashInputReadEvidence = { targets: string[]; unresolved: boolean };',
    source.slice(start, end),
    '(globalThis as any).powershellInputReadEvidence = powershellInputReadEvidence;',
  ].join('\n');
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Record<string, unknown> = {
    path,
    process: { cwd: () => cwd },
  };
  runInNewContext(compiled, context);
  return context.powershellInputReadEvidence as (
    input: unknown,
  ) => { targets: string[]; unresolved: boolean };
}

function loadPiPackageMutationCommandHelper(): (input: unknown) => boolean {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const parserStart = source.indexOf('function readShellRedirectionTarget');
  const parserEnd = source.indexOf('type BashPathCandidates');
  const helperStart = source.indexOf('const PI_PACKAGE_MUTATION_SUBCOMMANDS');
  const helperEnd = source.indexOf('function managedRipgrepPath');
  const redirectionStart = source.indexOf('function bashLeadingRedirectionAt');
  const redirectionEnd = source.indexOf('function bashAssignmentPrefixAt');
  if (parserStart < 0 || parserEnd <= parserStart
    || helperStart < 0 || helperEnd <= helperStart
    || redirectionStart < 0 || redirectionEnd <= redirectionStart) {
    throw new Error('Pi package mutation command helper was not found');
  }
  const executableSource = [
    source.slice(parserStart, parserEnd),
    source.slice(redirectionStart, redirectionEnd),
    source.slice(helperStart, helperEnd),
    '(globalThis as any).bashCommandMutatesPiPackages = bashCommandMutatesPiPackages;',
  ].join('\n');
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Record<string, unknown> = {};
  runInNewContext(compiled, context);
  return context.bashCommandMutatesPiPackages as (input: unknown) => boolean;
}

function loadReviewSearchHelpers(
  workingDir: string,
  overrides: {
    lstatSync?: typeof lstatSync;
    managedRipgrepPath?: string;
  } = {},
): ReviewSearchHelpers {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const helperStart = source.indexOf("function isInsideRoot");
  const helperEnd = source.indexOf("// ── MCP streamable-HTTP");
  const findStart = source.indexOf("function rgGlob(");
  const findEnd = source.indexOf("export default async function cindyBridge");
  const selectorGlobs = /^const CREDENTIAL_SELECTOR_GLOBS = .*;$/m.exec(source)?.[0];
  if (
    helperStart < 0 ||
    helperEnd <= helperStart ||
    findStart < 0 ||
    findEnd <= findStart ||
    !selectorGlobs
  ) {
    throw new Error(
      "Review search helpers were not found in the generated bridge",
    );
  }
  const executableSource = [
    "const CREDENTIAL_PATH_PATTERNS: RegExp[] = [/(?:^|[\\\\/])\\.env(?:\\.[^\\\\/]+)?$/i, /\\.pem$/i];",
    "const REVIEW_CREDENTIAL_PATH_PATTERNS: RegExp[] = [/(?:^|[\\\\/])node_modules(?:[\\\\/]|$)/i];",
    "const REVIEW_CREDENTIAL_GLOB_PATTERNS: string[] = [];",
    selectorGlobs,
    "function touchesCredentialPath(input: unknown): boolean {",
    "  if (typeof input === 'string') return CREDENTIAL_PATH_PATTERNS.some((re) => re.test(input));",
    "  if (Array.isArray(input)) return input.some(touchesCredentialPath);",
    "  return false;",
    "}",
    source.slice(helperStart, helperEnd),
    "function currentPermissionState() {",
    "  return { reviewOnly: true, reviewReadPaths: (globalThis as any).__reviewReadPaths };",
    "}",
    "function managedRipgrepPath() { return (globalThis as any).__managedRipgrepPath; }",
    source.slice(findStart, findEnd),
    "(globalThis as any).collectReadonlyCredentialEvidence = collectReadonlyCredentialEvidence;",
    "(globalThis as any).filterReviewGrepResult = filterReviewGrepResult;",
    "(globalThis as any).reviewSearchPathIsVisible = reviewSearchPathIsVisible;",
    "(globalThis as any).rgGlob = rgGlob;",
  ].join("\n");
  const compiled = ts.transpileModule(executableSource, {
    compilerOptions: {
      module: ts.ModuleKind.None,
      target: ts.ScriptTarget.ES2022,
    },
  }).outputText;
  const context: Partial<ReviewSearchHelpers> & Record<string, unknown> = {
    path,
    process: { cwd: () => workingDir, platform: process.platform },
    Buffer,
    lstatSync: overrides.lstatSync ?? lstatSync,
    readFileSync,
    realpathSync,
    statSync,
    spawn,
    createInterface,
    __reviewReadPaths: [workingDir],
    __managedRipgrepPath: overrides.managedRipgrepPath ?? "",
  };
  runInNewContext(compiled, context);
  if (
    !context.collectReadonlyCredentialEvidence ||
    !context.filterReviewGrepResult ||
    !context.reviewSearchPathIsVisible ||
    !context.rgGlob
  ) {
    throw new Error("Review search helpers were not loaded");
  }
  return context as ReviewSearchHelpers;
}

function loadRejectedContextFilter(): (messages: any[]) => {
  messages: any[];
  googleThoughtSignatureRepairIds: Set<string>;
  googleMerge: boolean;
} | undefined {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const REJECTED_TOOL_CALL_TEXT');
  const end = source.indexOf("pi.on('before_provider_request'", start);
  if (start < 0 || end <= start) {
    throw new Error('rejected tool call filter was not found in the generated bridge');
  }
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  return new Function(`${compiled}\nreturn filterRejectedToolCallsInContext;`)() as (messages: any[]) => {
    messages: any[];
    googleThoughtSignatureRepairIds: Set<string>;
    googleMerge: boolean;
  } | undefined;
}

function expectRejectedToolCallRecovery(value: unknown, toolName = 'codemode'): void {
  const text = typeof value === 'string' ? value : JSON.stringify(value);
  expect(text).toContain('The previous ' + toolName + ' call was rejected');
  expect(text).toContain('Retry the call with arguments that satisfy the tool schema.');
  expect(text).not.toContain('Validation failed for tool "');
}

it('explains desktop actions in the snapshot worktree tool and blocked calls without adding a purpose', async () => {
  const { fire, tools } = await loadRejectedRequestHooks({
    CINDY_PI_REVIEW_ONLY: '1', CINDY_PI_IM_PROJECT_QUERY: '1',
    CINDY_PI_TURN_TOOL_POLICY: 'instance', CINDY_PI_IM_QUERY_TOOLS: 'snapshot',
  });
  const tool = tools.get('cindy_request_worktree');
  expect(tool?.parameters).toEqual({ type: 'object', properties: {}, additionalProperties: false });
  expect.soft(tool?.description).toContain('explicitly requested desktop actions');
  expect.soft(tool?.description).not.toContain('external_read');
  for (const toolName of ['bash', 'ghost_call', 'desktop_click']) {
    expect.soft(await fire('tool_call', { toolName, input: {} }, {})).toMatchObject({
      block: true, reason: expect.stringMatching(/cindy_request_worktree.*desktop actions/),
    });
  }
});

it('inspects input item limits in the registered Pi retry command', async () => {
  const { commands } = await loadRejectedRequestHooks();
  const inspect = commands.get('cindy-retry-history')!;
  const nonce = '3'.repeat(32);
  const prefix = 'cindy:retry-history:' + nonce + ':';
  const limit = 'Invalid input: Maximum of 1000 items allowed in input.';
  for (const [errorMessage, requestTooLarge, provider] of [
    ['400: ' + JSON.stringify({ code: 'InvalidParameter', message: limit }), true],
    ['400 InvalidParameter: ' + limit, true],
    [limit, true],
    ['Upstream rejected this request as too large.', true],
    ['Request body too large', true],
    ['Payload Too Large', true],
    ['Request text exceeds the local 32 MiB request budget after image recovery.', true],
    ['upload failed: Payload Too Large', false],
    ['request body too large: >73166403 bytes exceeds proxy limit of 33554432 bytes', true],
    ['upload failed: request body too large: 73166403 bytes exceeds proxy limit of 33554432 bytes', false],
    ['OpenAI API error (400): ' + JSON.stringify({ message: limit }), true],
    ['Azure OpenAI API error (400): ' + JSON.stringify({ message: limit }), true],
    ['API Error: 400 Invalid input: maximum of 256 items allowed in input.', true],
    ['OpenAI API error (400): ' + JSON.stringify({ message: 'Gateway - ' + JSON.stringify({ error: { message: 'Invalid input: maximum of 91 items allowed in input.' } }) }), true],
    ['OpenAI API error (400): ' + JSON.stringify({ message: 'Invalid input: expected string' }), false],
    ['429: ' + limit, false],
    [limit + 'images.', false],
    ['cindy API error (400): ' + JSON.stringify({ message: limit }), true, 'cindy'],
    ['cindy API error (400): 400 ' + limit, true, 'cindy'],
    ['cindy API error (400): ' + JSON.stringify({ message: limit }), false, 'other'],
    ['cindy API error (400): ' + JSON.stringify({ message: limit }), false],
    ['400 {"error":{"message":"[invalid_request_error] decoded body exceeds 50331648 bytes"}}', true],
    ['502 {"error":{"message":"decoded body exceeds 50331648 bytes"}}', false],
  ] as [string, boolean, string?][]) {
    const notify = vi.fn();
    await inspect(encodeURIComponent(JSON.stringify({ nonce, entryId: 'u' })), {
      sessionManager: {
        getLeafId: () => 'f',
        getBranch: () => [
          { id: 'u', type: 'message', message: { role: 'user', content: 'draft' } },
          { id: 'f', type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider, errorMessage } },
        ],
      },
      ui: { notify },
    });
    expect(notify).toHaveBeenCalledOnce();
    const text = notify.mock.calls[0]![0] as string;
    expect(text.startsWith(prefix)).toBe(true);
    expect(JSON.parse(text.slice(prefix.length)).branch).toEqual({ parentId: null, requestTooLarge });
  }
  const notifyBoth = vi.fn();
  await inspect(encodeURIComponent(JSON.stringify({ nonce, entryId: 'u' })), {
    sessionManager: {
      getLeafId: () => 'f2',
      getBranch: () => [
        { id: 'u', type: 'message', message: { role: 'user', content: 'draft' } },
        { id: 'f1', type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider: 'cindy', errorMessage: 'cindy API error (400): ' + JSON.stringify({ message: limit }) } },
        { id: 'f2', type: 'message', message: { role: 'assistant', stopReason: 'error', content: [], provider: 'cindy', errorMessage: '400 {"error":{"message":"[invalid_request_error] decoded body exceeds 50331648 bytes"}}' } },
      ],
    },
    ui: { notify: notifyBoth },
  });
  expect(notifyBoth).toHaveBeenCalledOnce();
  const bothText = notifyBoth.mock.calls[0]![0] as string;
  expect(bothText.startsWith(prefix)).toBe(true);
  expect(JSON.parse(bothText.slice(prefix.length)).branch).toEqual({ parentId: null, requestTooLarge: true });

  const notifyIds = vi.fn();
  await inspect(encodeURIComponent(JSON.stringify({ nonce, includeUserEntryIds: true })), {
    sessionManager: {
      getLeafId: () => 'a2',
      getBranch: () => [
        { id: 'u1', type: 'message', message: { role: 'user', content: 'first' } },
        { id: 'a1', type: 'message', message: { role: 'assistant', content: [] } },
        { id: 'c1', type: 'compaction', summary: 'compact' },
        { id: 'u2', type: 'message', message: { role: 'user', content: [{ type: 'image', data: 'x', mimeType: 'image/png' }] } },
        { id: 'a2', type: 'message', message: { role: 'assistant', content: [] } },
      ],
    },
    ui: { notify: notifyIds },
  });
  expect(notifyIds).toHaveBeenCalledOnce();
  const idsText = notifyIds.mock.calls[0]![0] as string;
  expect(idsText.startsWith(prefix)).toBe(true);
  expect(JSON.parse(idsText.slice(prefix.length))).toEqual({
    leafId: 'a2',
    activeUserEntryIds: ['u1', 'u2'],
  });
});

it.each([
  [{ shellPath: '/fixture/custom shell', shellCommandPrefix: ' export PROBE=ok\n' }, '/fixture/custom shell', ' export PROBE=ok\n'],
  [{ shellPath: '  ', shellCommandPrefix: 12 }, undefined, undefined],
  [{}, undefined, undefined],
  [null, undefined, undefined],
])('passes native shell configuration to the replacement bash factory: %j', (settings, shellPath, commandPrefix) => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const snapshotStart = source.indexOf('const initialNativeSettings =');
  const snapshotEnd = source.indexOf("pi.registerCommand('cindy-native-provider-refresh'", snapshotStart);
  const bashStart = source.indexOf('async function findBashInUnicodeGitInstall()');
  const bashEnd = source.indexOf('var bashParameters = bashTool.parameters;', bashStart);
  const factory = vi.fn(() => ({}));
  const getSettings = vi.fn(() => { throw new Error('Action methods cannot be called during extension loading'); });
  runInNewContext(source.slice(snapshotStart, snapshotEnd) + source.slice(bashStart, bashEnd), {
    pi: { getSettings }, process: { env: { PI_CODING_AGENT_DIR: '/fixture' }, cwd: () => '/work' },
    path: { join: () => '/fixture/settings.json' }, readFileSync: () => JSON.stringify(settings),
    createBashTool: factory, bashPackageHome: '/isolated',
    isolatedBashEnvironment: (env: unknown) => env,
  });
  expect(getSettings).not.toHaveBeenCalled();
  expect(factory).toHaveBeenCalledWith('/work', expect.objectContaining({ exposeSessionEnvironment: false }));
  const options = (factory.mock.calls as unknown as Array<[string, Record<string, unknown>]>)[0][1];
  expect(options.shellPath).toBe(shellPath);
  expect(options.commandPrefix).toBe(commandPrefix);
});

it.each([
  { platform: 'win32', existing: [], expected: 'D:\\开发 工具\\Git\\bin\\bash.exe' },
  { platform: 'win32', existing: ['C:\\Program Files\\Git\\bin\\bash.exe'], expected: undefined },
  { platform: 'win32', existing: ['C:\\Tools\\Git\\cmd\\git.exe'], expected: undefined },
  { platform: 'win32', existing: [], explicit: 'C:\\Custom\\bash.exe', expected: 'C:\\Custom\\bash.exe' },
  { platform: 'linux', existing: [], expected: undefined },
])('resolves Unicode Git Bash only behind explicit and standard Windows shells: %j', async ({
  platform, existing, explicit, expected,
}) => {
  const start = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('async function findBashInUnicodeGitInstall()');
  const end = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('var bashParameters = bashTool.parameters;', start);
  const files = new Set([
    'D:\\开发 工具\\Git\\cmd\\git.exe',
    'D:\\开发 工具\\Git\\bin\\bash.exe',
    'D:\\开发 工具\\Git\\usr\\bin\\sh.exe',
    ...existing,
  ]);
  const stat = vi.fn(async (file: string) => ({ isFile: () => files.has(file) }));
  const factory = vi.fn((_cwd: string, options: { shellPath?: string }) => options);
  const resolveLocalBash = runInNewContext(
    CINDY_BRIDGE_EXTENSION_SOURCE.slice(start, end) + '\nresolveLocalBashTool;',
    {
      path, stat, createBashTool: factory, initialNativeSettings: { shellPath: explicit },
      process: { platform, cwd: () => '/work', env: {
        PATH: 'C:\\Tools\\Git\\cmd;"D:\\开发 工具\\Git\\cmd"',
        ProgramFiles: 'C:\\Program Files',
      } },
    },
  );
  expect(stat).not.toHaveBeenCalled();
  const bash = await resolveLocalBash();
  expect(bash.shellPath).toBe(expected);
  const probeCount = stat.mock.calls.length;
  expect(await resolveLocalBash()).toBe(bash);
  expect(stat).toHaveBeenCalledTimes(probeCount);
  if (explicit || platform !== 'win32') expect(stat).not.toHaveBeenCalled();
});

function loadBashTimeoutHelpers(): {
  resolveCindyBashTimeout: (params: unknown) => number;
  applyCindyBashTimeoutParams: (params: unknown) => Record<string, unknown>;
  normalizeCindyBashTimeoutArguments: (params: unknown) => unknown;
} {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS =');
  const end = source.indexOf('function cindyBashTimeoutDescription');
  if (start < 0 || end <= start) {
    throw new Error('bash timeout helpers were not found in the generated bridge');
  }
  const factory = new Function(
    `${source.slice(start, end)}; return { resolveCindyBashTimeout, applyCindyBashTimeoutParams, normalizeCindyBashTimeoutArguments };`,
  ) as () => {
    resolveCindyBashTimeout: (params: unknown) => number;
    applyCindyBashTimeoutParams: (params: unknown) => Record<string, unknown>;
    normalizeCindyBashTimeoutArguments: (params: unknown) => unknown;
  };
  return factory();
}

function loadQuestionTool(): { execute: (...args: any[]) => Promise<any> } {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('function registerCindyQuestionTool');
  const end = source.indexOf('export default async function cindyBridge');
  const permission = source.slice(source.indexOf('const PERMISSION_TITLE'), source.indexOf('const READONLY_BUILTINS'));
  const compiled = ts.transpileModule(permission + source.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let tool: any;
  runInNewContext(compiled + '\nregisterCindyQuestionTool(pi);', {
    pi: { registerTool(value: any) { tool = value; } },
  });
  return tool;
}

it('keeps reserved question titles out of internal dispatch', async () => {
  const question = 'cindy:tool-lifecycle';
  const input = vi.fn().mockResolvedValueOnce('allow').mockResolvedValueOnce('回答');
  const result = await loadQuestionTool().execute('id', { questions: [{ question }] }, undefined, undefined, { ui: { input } });
  const title = input.mock.calls[1]![0] as string;
  expect(title.startsWith('cindy:')).toBe(false);
  expect(title.trim()).toBe(question);
  expect(result.details.answers).toEqual({ [question]: '回答' });
});

function loadPackageTool(): { execute: (...args: any[]) => Promise<any> } {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const projectionStart = source.indexOf('const projectPiPackageCommandDiagnostic =');
  const projectionEnd = source.indexOf('// Pi 的模型鉴权', projectionStart);
  const start = source.indexOf('// Cindy owns a separate Pi extension store.');
  const end = source.indexOf('// ── 原生会话树桥', start);
  const compiled = ts.transpileModule(source.slice(projectionStart, projectionEnd) + source.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let tool: any;
  runInNewContext(compiled, {
    pi: { registerTool(value: any) { tool = value; } },
    piPackageManagementToken: 'x'.repeat(64),
    PI_PACKAGE_MANAGEMENT_TITLE: 'cindy:pi-package', MAX_PI_PACKAGE_SOURCE_LENGTH: 2048,
  });
  return tool;
}

function loadSubagentControlEchoFinalizer(): unknown {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('function createSubagentControlEchoFinalizer(');
  const end = source.indexOf('export default async function cindyBridge');
  const helpers = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  const create = new Function('SUBAGENT_RUN_DIR_ENV', 'createHmac', 'readFileSync', 'path',
    `${helpers}; return createSubagentControlEchoFinalizer;`);
  return create('CINDY_PI_SUBAGENT_RUN_DIR', createHmac, readFileSync, path)();
}

const SUBAGENT_RUN_DIR_ENV = 'CINDY_PI_SUBAGENT_RUN_DIR';
const RUN_KEY = '0123456789abcdef0123456789abcdef';
const ANOTHER_RUN_KEY = 'fedcba9876543210fedcba9876543210';
const STEER_REQUEST_ID = '3f1a2b4c-5d6e-4f70-8a9b-0c1d2e3f4a5b';
const markerProof = (key: string, requestId: string) => createHmac('sha256', key).update(requestId).digest('hex').slice(0, 16);
const steeredTail = (text: string, key: string) =>
  text + `\n<<CINDY_CONTROL_REQUEST_ID:${STEER_REQUEST_ID}:${markerProof(key, STEER_REQUEST_ID)}>>`;

describe('cindy-bridge extension source', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('finalizes a steered input only inside a subagent process, after the cache recovery hook', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    expect(source).toContain('CINDY_CONTROL_REQUEST_ID');
    expect(source).toContain(`path.join(runDir, "${CONTROL_MARKER_KEY_FILENAME}")`);
    const guarded = source.indexOf('if (finalizeSubagentControlEcho) {');
    const hook = source.indexOf("pi.on('message_end'", guarded);
    expect(guarded).toBeGreaterThan(source.lastIndexOf('installCindyCacheRecovery(pi)'));
    expect(hook).toBeGreaterThan(guarded);
    expect(source.indexOf('registerCindyNativeProviderAdapters(pi, cacheRecovery)')).toBeGreaterThan(hook);
    expect(source.slice(hook, source.indexOf('registerCindyNativeProviderAdapters(pi, cacheRecovery)')))
      .toContain('normalizePiBalanceRejection(message.errorMessage)');
  });

  it('normalizes Pi balance 429 so the native retry classifier treats it as terminal', () => {
    const error = { type: 'insufficient_balance_error', message: 'Insufficient balance', code: '429' };
    expect(normalizePiBalanceRejection('429: ' + JSON.stringify(error))).toBe(
      '429: ' + JSON.stringify({ ...error, code: 'insufficient_quota' }),
    );
    const response = { error: { code: 'insufficient_balance_error', message: 'Insufficient balance' }, request_id: 'test' };
    expect(normalizePiBalanceRejection('HTTP 429: ' + JSON.stringify(response))).toBe(
      'HTTP 429: ' + JSON.stringify({ ...response, error: { ...response.error, code: 'insufficient_quota', type: 'insufficient_balance_error' } }),
    );
  });

  it.each([
    '429: {"error":{"type":"insufficient_balance_error","code":"rate_limit_exceeded"}}',
    '429: {"type":"rate_limit_error","code":"insufficient_balance_error"}',
    '429: {"type":"rate_limit_exceeded","message":"insufficient_balance_error"}',
    '429: {"type":"budget_exceeded","code":"429"}',
    '429: insufficient_balance_error',
    '503: {"type":"insufficient_balance_error"}',
  ])('preserves unrelated Pi provider errors %s', (message) => {
    expect(normalizePiBalanceRejection(message)).toBeUndefined();
  });

  it('leaves a marker-shaped user message untouched outside a subagent process', () => {
    vi.stubEnv(SUBAGENT_RUN_DIR_ENV, '');
    expect(loadSubagentControlEchoFinalizer()).toBeUndefined();
  });

  it('leaves marker-shaped text untouched when the run has no key the child bridge can read', () => {
    const runDir = mkdtempSync(path.join(tmpdir(), 'cindy-bridge-marker-keyless-'));
    writeFileSync(path.join(runDir, CONTROL_MARKER_KEY_FILENAME), 'not-a-key', 'utf8');
    vi.stubEnv(SUBAGENT_RUN_DIR_ENV, runDir);
    const finalize = loadSubagentControlEchoFinalizer() as (message: unknown) => unknown;
    const content = steeredTail('explain this marker', RUN_KEY);
    const message = { role: 'user', content };
    expect(finalize(message)).toBeUndefined();
    expect(message).toEqual({ role: 'user', content });
    rmSync(runDir, { recursive: true, force: true });
  });

  it('finalizes only a steered input proven by this run', () => {
    const runDir = mkdtempSync(path.join(tmpdir(), 'cindy-bridge-marker-key-'));
    writeFileSync(path.join(runDir, CONTROL_MARKER_KEY_FILENAME), RUN_KEY + '\n', { mode: 0o600 });
    vi.stubEnv(SUBAGENT_RUN_DIR_ENV, runDir);
    const finalize = loadSubagentControlEchoFinalizer() as (message: unknown) => unknown;
    expect(finalize({ role: 'user', content: steeredTail('check the billing totals', RUN_KEY) }))
      .toEqual({ role: 'user', content: 'check the billing totals', cindyControlRequestId: STEER_REQUEST_ID });
    const foreign = { role: 'user', content: steeredTail('explain this marker', ANOTHER_RUN_KEY) };
    expect(finalize(foreign)).toBeUndefined();
    expect(foreign.content).toBe(steeredTail('explain this marker', ANOTHER_RUN_KEY));
    expect(finalize({ role: 'assistant', content: steeredTail('check the billing totals', RUN_KEY) })).toBeUndefined();
    rmSync(runDir, { recursive: true, force: true });
  });

  it.each(['failed', 'timed-out', 'unknown', 'cancelled'] as const)(
    'keeps %s diagnostics in the final Pi tool error and permits a later retry', async (outcome) => {
      const tool = loadPackageTool();
      const diagnostic = { phase: 'native-command', command: 'install', outcome, exitCode: null,
        reason: 'unknown', recovery: 'inspect-state-before-retry', stderr: 'fake-private-stderr' };
      let failed = true;
      const ctx = { ui: { input: async () => JSON.stringify(failed
        ? { ok: false, error: 'Safe failure',
            ...(outcome === 'cancelled' ? { cancelled: true } : {
              failureCode: 'native-command-failed', mayHaveChangedState: true, diagnostic,
              commandFailure: { phase: 'native-core', packagesUpdated: true, recovery: 'retry-core-only', stderr: 'fake-private-command' },
            }),
            argv: '--token=fake-private-argv',
          }
        : { ok: true, result: { changed: true, nativeCommandSucceeded: true, projectionUnavailable: true } }) } };
      const error = await tool.execute('pkg', { action: 'install', source: 'npm:sample' }, undefined, undefined, ctx)
        .catch((failure: Error) => failure);
      expect(error.message).toContain(outcome === 'cancelled' ? '"cancelled":true' : '"outcome":"' + outcome + '"');
      expect(error.message).not.toContain('fake-private');
      if (outcome !== 'cancelled') expect(error.message).toContain('"recovery":"retry-core-only"');
      failed = false;
      const result = await tool.execute('retry', { action: 'install', source: 'npm:sample' }, undefined, undefined, ctx);
      expect(result.content[0].text).toContain('"nativeCommandSucceeded":true');
      expect(result.details).toMatchObject({ changed: true, projectionUnavailable: true });
    },
  );

  it('preserves legacy package failure messages when the host sends no diagnostic', async () => {
    await expect(loadPackageTool().execute('pkg', { action: 'install', source: 'npm:sample' }, undefined, undefined, {
      ui: { input: async () => JSON.stringify({ ok: false, error: 'Legacy failure' }) },
    })).rejects.toThrow(/^Legacy failure$/);
  });

  it('keeps the question tool pending until the UI returns a real answer', async () => {
    const tool = loadQuestionTool();
    let answer!: (value: string) => void;
    let finished = false;
    const run = tool.execute('q', { questions: [{ question: 'Continue?', options: ['Yes', 'No'] }] }, undefined, undefined, {
      ui: {
        input: async (title: string, payload: string) => {
          expect(title).toBe('cindy:permission');
          expect(JSON.parse(payload)).toEqual({ toolName: 'cindy:ask_user_question_preflight' });
          return 'allow';
        },
        select: () => new Promise<string>((resolve) => { answer = resolve; }),
      },
    }).then((result) => { finished = true; return result; });
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'));
    expect(finished).toBe(false);
    answer('No');
    expect((await run).details).toEqual({ answers: { 'Continue?': 'No' }, cancelled: false });
  });

  it('announces each built-in select immediately before opening it and preserves the full reply', async () => {
    const calls: string[][] = [];
    const reply = JSON.stringify(['Train', 'Window seat']);
    const result = await loadQuestionTool().execute('travel', {
      questions: [
        { question: 'How?', options: ['Train', 'Bus'] },
        { question: 'Where?' },
        { question: 'When?', options: ['Today', 'Tomorrow'] },
      ],
    }, undefined, undefined, {
      ui: {
        setStatus(key: string, id: string) { calls.push([key, id]); },
        async select(title: string, options: string[]) {
          calls.push([title, ...options]);
          return title === 'How?' ? reply : 'Tomorrow';
        },
        async input(title: string) { calls.push([title]); return title === 'cindy:permission' ? 'allow' : 'Central'; },
      },
    });
    expect(calls).toEqual([
      ['cindy:permission'],
      ['cindy:question-select', 'travel'], ['How?', 'Train', 'Bus'],
      ['Where?'],
      ['cindy:question-select', 'travel'], ['When?', 'Today', 'Tomorrow'],
    ]);
    expect(result.details.answers).toEqual({ 'How?': reply, 'Where?': 'Central', 'When?': 'Tomorrow' });
  });

  it('returns a typed answer outside the options as a real answer, not a cancel (#4273)', async () => {
    const tool = loadQuestionTool();
    const result = await tool.execute('q', {
      questions: [
        { question: 'Continue?', options: ['Yes', 'No'] },
        { question: 'Which color?', options: ['Red', 'Blue'] },
      ],
    }, undefined, undefined, {
      ui: { input: async () => 'allow', select: async (_title: string, options: string[]) => (options.includes('Yes') ? 'No' : 'teal') },
    });
    expect(result.details).toEqual({ answers: { 'Continue?': 'No', 'Which color?': 'teal' }, cancelled: false });
  });

  it('reports cancellation without fabricating a choice and validates all questions before showing UI', async () => {
    const tool = loadQuestionTool();
    const ctx = { ui: { input: async (title: string) => title === 'cindy:permission' ? 'allow' : undefined } };
    expect((await tool.execute('q', { questions: [{ question: 'Name?' }] }, undefined, undefined, ctx)).details)
      .toEqual({ answers: {}, cancelled: true });
    await expect(tool.execute('q', { questions: [{ question: 'Name?' }, { question: 'Name?' }] }, undefined, undefined, ctx))
      .rejects.toThrow('distinct questions');
    await expect(tool.execute('q', { questions: [{ question: 'Name?' }] }, undefined, undefined, { hasUI: false }))
      .rejects.toThrow('unavailable');
  });

  it('adapts Astra API payloads without changing other models or subscription requests', () => {
    const start = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('function astraResponsesPayload(');
    const end = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('export default async function cindyBridge');
    const helpers = ts.transpileModule(CINDY_BRIDGE_EXTENSION_SOURCE.slice(start, end), {
      compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
    }).outputText;
    const adapt = new Function(`${helpers}; return astraResponsesPayload;`)();
    const original = {
      prompt_cache_retention: '24h',
      prompt_cache_options: { mode: 'explicit' },
      temperature: 0.5, top_p: 1, top_logprobs: 2,
      include: ['reasoning.encrypted_content', 'message.output_text.logprobs'],
      reasoning: { effort: 'none', summary: 'auto' },
      input: [{ role: 'user', content: 'hello' }],
    };
    const model = { id: 'gpt-6-astra', api: 'openai-responses' };
    expect(adapt(original, model)).toEqual({
      prompt_cache_options: { ttl: '30m', mode: 'explicit' },
      include: ['reasoning.encrypted_content'],
      reasoning: { effort: 'low', summary: 'auto' },
      input: original.input,
    });
    expect(original.reasoning.effort).toBe('none');
    expect(original.prompt_cache_retention).toBe('24h');
    expect(adapt({ reasoning: { effort: 'max' } }, model).reasoning.effort).toBe('max');
    expect(adapt(original, { ...model, id: 'gpt-5.5' })).toBeUndefined();
    expect(adapt(original, { ...model, api: 'openai-codex-responses' })).toBeUndefined();
  });

  it('executes the registered native provider request hook and preserves explicit ceilings', async () => {
    const helperStart = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('function reserveLargeCompletionHeadroom(');
    const helperEnd = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('function boundedChatToolIds(', helperStart);
    const hookStart = CINDY_BRIDGE_EXTENSION_SOURCE.lastIndexOf('const REJECTED_TOOL_CALL_TEXT');
    const hookEnd = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('  const mcpGateway', hookStart);
    const hook = CINDY_BRIDGE_EXTENSION_SOURCE.slice(hookStart, hookEnd);
    const compiled = ts.transpileModule(
      CINDY_BRIDGE_EXTENSION_SOURCE.slice(helperStart, helperEnd) + '\n' + hook,
      { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2022 } },
    ).outputText;
    let callback!: (event: any, ctx: any) => Promise<Record<string, unknown>>;
    const sandbox: any = {
      process: { env: {} },
      pi: { on: (name: string, handler: (event: any, ctx: any) => Promise<Record<string, unknown>>) => {
        if (name === 'before_provider_request') callback = handler;
      } },
      runtimeRequestModel: () => undefined,
      astraResponsesPayload: () => undefined,
      nativeFastPayload: async () => undefined,
      modelRequestControlActive: false,
      runtimeModelControl: async () => ({ request: undefined }),
      boundedChatToolIds: (payload: Record<string, unknown>) => payload,
      projectPiRequestDiagnostics: () => ({}),
      performance,
    };
    runInNewContext(compiled, sandbox);
    const payload = { max_tokens: 1_010_781, messages: [{ role: 'user', content: 'hello' }] };
    const model = { api: 'openai-completions', contextWindow: 1_048_576, maxTokens: 1_048_576 };
    const ctx = (tokens: number | null) => ({
      model, getContextUsage: () => ({ contextWindow: model.contextWindow, tokens }), ui: { notify: vi.fn() },
    });
    for (const [estimate, actual, oldBudget, nativeBudget] of [
      [33_699, 39_671, 1_010_781, 1_009_822],
      [33_607, 39_948, 1_010_873, 1_009_927],
    ]) {
      for (const [field, budget] of [['max_tokens', oldBudget], ['max_completion_tokens', nativeBudget]] as const) {
        const request = { [field]: budget };
        const result = await callback({ payload: request }, ctx(estimate));
        expect(result[field]).toBe(model.contextWindow - estimate - 16_384);
        expect(actual + Number(result[field])).toBeLessThanOrEqual(model.contextWindow);
        expect(request[field]).toBe(budget);
      }
    }
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      for (const budget of [65_536, 70_000, 384_000]) {
        const short = { [field]: budget };
        expect(await callback({ payload: short }, { ...ctx(100), model: { ...model, maxTokens: 384_000 } })).toBe(short);
      }
    }
    const long = { max_tokens: 243_576 };
    expect(await callback({ payload: long }, ctx(700_000))).toBe(long);
    const legacy = await callback({ payload: { max_tokens: 344_480 } }, ctx(700_000));
    expect(730_000 + Number(legacy.max_tokens)).toBeLessThanOrEqual(model.contextWindow);
    expect(await callback({ payload }, ctx(null))).toBe(payload);
    expect(await callback({ payload }, { model })).toBe(payload);
    expect(await callback({ payload }, { ...ctx(33_699), getContextUsage: () => ({ tokens: 33_699, contextWindow: 128_000 }) })).toBe(payload);
    expect(await callback({ payload }, { ...ctx(33_699), model: { ...model, api: 'openai-responses' } })).toBe(payload);
    sandbox.modelRequestControlActive = true;
    sandbox.runtimeModelControl = vi.fn(async () => ({ request: { max_tokens: 70_000, messages: [{ role: 'user', content: 'short' }] } }));
    const explicit = await callback({ payload: { max_tokens: 384_000, messages: [{ role: 'user', content: 'short' }] } }, {
      model: { api: 'openai-completions', contextWindow: 1_048_576, maxTokens: 384_000 },
      ui: { notify: vi.fn() },
    });
    expect(explicit.max_tokens).toBe(70_000);
    expect(sandbox.runtimeModelControl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      phase: 'payload', request: expect.objectContaining({ max_tokens: 384_000 }),
    }));
    const signal = new AbortController().signal;
    const geminiConfig = { maxOutputTokens: 8096, abortSignal: signal };
    sandbox.runtimeModelControl = vi.fn(async () => ({ request: {
      contents: [{ role: 'user', parts: [{ text: 'Folded context' }] }],
      config: { maxOutputTokens: 8096, abortSignal: { invalid: true } },
    } }));
    const gemini = await callback({ payload: { contents: [], config: geminiConfig } }, {
      ...ctx(1), model: { api: 'google-generative-ai', id: 'gemini-fixture', provider: 'fixture' },
    });
    expect(sandbox.runtimeModelControl).toHaveBeenCalledWith(expect.anything(), expect.objectContaining({
      phase: 'payload', request: { contents: [], config: { maxOutputTokens: 8096 } },
    }));
    expect(gemini.contents).toEqual([{ role: 'user', parts: [{ text: 'Folded context' }] }]);
    expect((gemini.config as typeof geminiConfig).abortSignal).toBe(signal);

    sandbox.modelRequestControlActive = false;
    const call = (id: unknown, name: unknown) => ({ id, type: 'function', function: { name, arguments: '{}' } });
    for (const [id, name] of [['', ''], ['call_bad', ''], ['', 'read'], [undefined, 'read'], ['call_bad', undefined], ['  ', 'read']]) {
      const valid = call('call_good', 'future_extension_tool');
      const messages = [
        { role: 'user', content: 'preserve user text' },
        { role: 'assistant', content: 'preserve assistant text', tool_calls: [call(id, name), valid] },
        { role: 'tool', tool_call_id: id, content: 'invalid identity result' },
        { role: 'tool', tool_call_id: 'call_good', content: 'successful result' },
        { role: 'assistant', content: null, tool_calls: [call('call_bad', 'read')] },
        { role: 'tool', tool_call_id: 'call_bad', content: 'later valid reuse' },
      ];
      const request = { messages, tools: [{ type: 'function', function: { name: 'read' } }] };
      const before = JSON.stringify(request);
      const result = await callback({ payload: request }, { model });
      expect(result.messages).toEqual([
        messages[0], { ...messages[1], tool_calls: [valid] }, messages[3], messages[4], messages[5],
      ]);
      expect(result.tools).toBe(request.tools);
      expect(JSON.stringify(request)).toBe(before);
      expect(await callback({ payload: result }, { model })).toBe(result);
      expect(await callback({ payload: request }, { model: { api: 'openai-responses' } })).toBe(request);
    }
    const invalidOnly = { messages: [
      { role: 'assistant', content: null, tool_calls: [call('', '')] },
      { role: 'tool', content: 'missing field tool_call_id' },
      { role: 'assistant', content: 'keep text', tool_calls: [call('bad', '')] },
      { role: 'tool', tool_call_id: 'bad', content: 'bad name result' },
      { role: 'user', content: 'continue' },
    ] };
    expect((await callback({ payload: invalidOnly }, { model })).messages).toEqual([
      { role: 'assistant', content: 'keep text' }, invalidOnly.messages[4],
    ]);
    for (const invalidFirst of [true, false]) {
      const calls = [call('same', ''), call('same', 'future_tool')];
      const results = [
        { role: 'tool', tool_call_id: 'same', content: 'invalid call error' },
        { role: 'tool', tool_call_id: 'same', content: 'valid sibling result' },
      ];
      const validResult = results[1];
      if (!invalidFirst) { calls.reverse(); results.reverse(); }
      const duplicate = { messages: [
        { role: 'assistant', tool_calls: calls }, ...results,
      ] };
      const before = JSON.stringify(duplicate);
      expect((await callback({ payload: duplicate }, { model })).messages).toEqual([
        { ...duplicate.messages[0], tool_calls: [call('same', 'future_tool')] }, validResult,
      ]);
      expect(JSON.stringify(duplicate)).toBe(before);
    }
    const normal = { messages: [
      { role: 'assistant', tool_calls: [call('complete_late_id', 'read')] },
      { role: 'tool', tool_call_id: 'complete_late_id', content: 'fixture' },
    ] };
    expect(await callback({ payload: normal }, { model })).toBe(normal);
  });

  it('is valid standalone TypeScript for the Pi runtime to load', () => {
    const result = ts.transpileModule(CINDY_BRIDGE_EXTENSION_SOURCE, {
      compilerOptions: {
        module: ts.ModuleKind.ESNext,
        target: ts.ScriptTarget.ES2022,
      },
      reportDiagnostics: true,
    });
    const errors = (result.diagnostics ?? [])
      .filter((diagnostic) => diagnostic.category === ts.DiagnosticCategory.Error)
      .map((diagnostic) => ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
    expect(errors).toEqual([]);
  });

  it('restricts readonly credential evidence to path and selector fields', () => {
    const helpers = loadReviewSearchHelpers('/repo');
    const evidence = (toolName: string, input: unknown) => {
      const value = helpers.collectReadonlyCredentialEvidence(toolName, input);
      return { paths: [...value.paths], touchesCredential: value.touchesCredential };
    };

    expect(evidence('grep', { pattern: '.env', path: 'src', context: '.env.local' })).toEqual({
      paths: ['src'],
      touchesCredential: false,
    });
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.env*' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.n?trc' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: 'src/.n?trc' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '*.p?m' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.config/g?/**' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '?.key' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.env.?' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.ssh-*/**' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', globs: ['*.key', '!secret.key'] }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '**/.cargo/credentia?s.bak' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '**/.m2/settings.xml.bak' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.s?h' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: 'id_rsa.*' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.s?h/config' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.config/g?/hosts.yml' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.a?s/credentials' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: '.config/g?-*/**' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: '.', glob: 'nested/.config/g?-*/**' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.e[n-o]v' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '[.-0]env*' }).touchesCredential).toBe(true);
    expect(evidence('find', { pattern: '.e{n,foo}v', path: 'src' }).touchesCredential).toBe(true);
    expect(evidence('find', { pattern: '{safe,.e[n-o]v}', path: 'src' }).touchesCredential).toBe(true);
    expect(evidence('find', { pattern: '@(safe|.env)', path: 'src' }).touchesCredential).toBe(true);
    expect(evidence('find', { pattern: '.e{o,p}v', path: 'src' }).touchesCredential).toBe(false);
    expect(evidence('find', { pattern: '.e[o-p]v', path: 'src' }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.environment*' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '!.env*' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', globs: ['*', '!.env*'] }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', globs: ['source.ts', '!.env*'] }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '[!.]*.ts' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '*.ts' }).touchesCredential).toBe(true);
    expect(evidence('find', { pattern: '*.ts', path: 'src' }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.n?tes' }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '[!.]*.png' }).touchesCredential).toBe(true);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '?.txt' }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.envrc?' }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.netrcfoo' }).touchesCredential).toBe(false);
    expect(evidence('grep', { pattern: 'KEY', path: 'src', glob: '.sshhelper' }).touchesCredential).toBe(false);
    expect(evidence('find', { pattern: '.env', path: 'src' }).touchesCredential).toBe(true);
    expect(evidence('read', { path: '.env.local', offset: 1 }).touchesCredential).toBe(true);
    expect(evidence('ls', { path: 'src/.environment' }).touchesCredential).toBe(false);
    expect(evidence('read', { path: 42 }).touchesCredential).toBe(true);
  });

  it('canonicalizes direct PowerShell read operands through a directory symlink or junction', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-pi-powershell-link-'));
    try {
      const sshDir = path.join(tempRoot, 'secrets', '.ssh');
      const keyPath = path.join(sshDir, 'id_rsa');
      const innocentLink = path.join(tempRoot, 'innocent');
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(keyPath, 'secret');
      symlinkSync(sshDir, innocentLink, process.platform === 'win32' ? 'junction' : 'dir');
      const operand = process.platform === 'win32'
        ? '.\\innocent\\id_rsa'
        : './innocent/id_rsa';
      const evidence = loadPowerShellReadEvidence(tempRoot);

      const commands = [
        ...['Get-Content', 'gc', 'cat', 'type', 'Microsoft.PowerShell.Management\\Get-Content']
          .map((commandName) => commandName + ' ' + operand),
        'Get-Content -Path ' + operand,
        "Get-Content -LiteralPath '" + operand + "' -Raw",
        'Write-Output ok; Get-Content ' + operand,
        'Get-Content ' + operand + ' | Out-String',
        'Write-Output ok | Get-Content ' + operand,
        'Write-Output "ok; still"; Get-Content ' + operand,
        'Write-Output ok\nGet-Content ' + operand,
        'Write-Output ok\rGet-Content ' + operand,
        '# harmless preface\nGet-Content ' + operand,
      ];
      for (const command of commands) {
        const result = evidence({ command });
        expect(result.unresolved, command).toBe(false);
        expect(result.targets, command).toHaveLength(1);
        expect(realpathSync(result.targets[0]), command).toBe(realpathSync(keyPath));
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('fails closed for relative PowerShell reads after a directory change', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-pi-powershell-cwd-'));
    try {
      const sshDir = path.join(tempRoot, 'secrets', '.ssh');
      const keyPath = path.join(sshDir, 'work');
      const innocentLink = path.join(tempRoot, 'innocent');
      mkdirSync(sshDir, { recursive: true });
      writeFileSync(keyPath, 'secret');
      symlinkSync(sshDir, innocentLink, process.platform === 'win32' ? 'junction' : 'dir');
      const location = process.platform === 'win32' ? '.\\innocent' : './innocent';
      const evidence = loadPowerShellReadEvidence(tempRoot);

      for (const locationCommand of [
        `Set-Location ${location}`,
        `cd ${location}`,
        `chdir ${location}`,
        `sl ${location}`,
        `Push-Location ${location}`,
        `pushd ${location}`,
        'Pop-Location',
        'popd',
      ]) {
        const command = `${locationCommand}; Get-Content work`;
        expect(evidence({ command }), command).toEqual({ targets: [], unresolved: true });
      }

      expect(evidence({ command: `Set-Location ${location}` })).toEqual({
        targets: [],
        unresolved: false,
      });
      expect(evidence({ command: `Set-Location ${location}; Get-Content '${keyPath}'` })).toEqual({
        targets: [path.normalize(keyPath)],
        unresolved: false,
      });

      expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
        'isCindyShellTool(event.toolName) && (bashReadEvidence.unresolved || touchesCredentialPath(bashReadTargets))',
      );
      expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain(
        "if (credentialRead && permission.mode === 'bypassPermissions')",
      );
      expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
        "if (permission.mode === 'bypassPermissions' && !controlPlaneWrite) return;",
      );
      expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('await ctx.ui.input(');
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('fails closed when a direct PowerShell read operand is not statically resolvable', () => {
    const evidence = loadPowerShellReadEvidence(process.cwd());
    for (const command of [
      'Get-Content $target',
      'Get-Content "${target}"',
      'Get-Content (Join-Path . id_rsa)',
      'Get-Content ./safe"name".txt',
      "Get-Content ./safe'name'.txt",
      'Get-Content ./safe*.txt',
      'Get-Content -Encoding utf8 ./safe.txt',
      'Get-Content\u00a0./safe.txt',
      'Write-Output ok; Get-Content $target',
      'Write-Output ok; Get-Content (Join-Path . id_rsa)',
      'git status | Get-Content $target',
      'git status > status.txt; Get-Content ./safe.txt',
      '(Get-Content ./safe.txt)',
      '{ Get-Content ./safe.txt }',
      'git status & Get-Content ./safe.txt',
      'Get-`Content ./safe.txt',
      'Write-Output ok && Get-Content ./safe.txt',
      'Write-Output ok\u2028Get-Content ./safe.txt',
      "Write-Output ok; Get-Content './unterminated",
    ]) {
      expect(evidence({ command }), command).toEqual({ targets: [], unresolved: true });
    }
    expect(evidence({ command: 'Write-Output ok' })).toEqual({ targets: [], unresolved: false });
  });

  it('keeps ordinary PowerShell operators out of credential-read evidence', () => {
    const evidence = loadPowerShellReadEvidence(process.cwd());
    for (const command of [
      'git status | Out-String',
      'git status > status.txt',
      '(git status)',
      '{ git status }',
      'git status &',
      'Write-Output foo`nbar',
      "Write-Output '(Get-Content ./safe.txt)'",
      'Write-Output ok && Write-Output done',
      'Write-Output ok\u2028Write-Output done',
    ]) {
      expect(evidence({ command }), command).toEqual({ targets: [], unresolved: false });
    }
  });

  // symlink-platform-skip: This case validates POSIX shell and filename semantics that Windows cannot represent.
  it.skipIf(process.platform === 'win32')(
    'collects canonical credential targets without flagging ordinary symlinks',
    () => {
      const source = CINDY_BRIDGE_EXTENSION_SOURCE;
      const helperStart = source.indexOf('const CREDENTIAL_PATH_PATTERNS');
      const helperEnd = source.indexOf('const PROC_ENVIRON_READ_RE');
      expect(helperStart).toBeGreaterThan(-1);
      expect(helperEnd).toBeGreaterThan(helperStart);

      const executableSource = [
        source.slice(helperStart, helperEnd),
        '(globalThis as any).collectResolvedCredentialPaths = collectResolvedCredentialPaths;',
        '(globalThis as any).bashInputReadTargets = bashInputReadTargets;',
        '(globalThis as any).bashInputReadEvidence = bashInputReadEvidence;',
        '(globalThis as any).parseShellInputRedirections = parseShellInputRedirections;',
        '(globalThis as any).resolvedCredentialEvidenceForHost = resolvedCredentialEvidenceForHost;',
      ].join('\n');
      const compiled = ts.transpileModule(executableSource, {
        compilerOptions: {
          module: ts.ModuleKind.None,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;
      const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-pi-credential-link-'));
      const context: {
        globSync: typeof globSync;
        opendirSync: typeof opendirSync;
        realpathSync: typeof realpathSync;
        statSync: typeof statSync;
        path: typeof path;
        process: { cwd: () => string; env: NodeJS.ProcessEnv };
        collectResolvedCredentialPaths?: (input: unknown) => string[];
        bashInputReadTargets?: (input: unknown) => string[];
        bashInputReadEvidence?: (input: unknown) => { targets: string[]; unresolved: boolean };
        parseShellInputRedirections?: (command: string) => {
          command: string;
          targets: string[];
          targetPrefixes: string[];
          targetMayExpand: boolean[];
          hasUnresolvedTarget: boolean;
        };
        resolvedCredentialEvidenceForHost?: (
          paths: readonly string[],
          credentialRead: boolean,
        ) => string[] | null;
      } = {
        globSync,
        opendirSync,
        realpathSync,
        statSync,
        path,
        process: { cwd: () => tempRoot, env: { HOME: tempRoot, PATH: process.env.PATH } },
      };
      runInNewContext(compiled, context);

      try {
        const secretPath = path.join(tempRoot, 'secrets', '.env');
        const ordinaryPath = path.join(tempRoot, 'ordinary.txt');
        const secretLink = path.join(tempRoot, 'innocent.txt');
        const ordinaryLink = path.join(tempRoot, 'ordinary-link.txt');
        const escapedSecretLink = path.join(tempRoot, 'innocent\\q');
        const nestedDir = path.join(tempRoot, 'nested');
        const dashDir = path.join(tempRoot, '-credential-dir');
        const nestedSecretLink = path.join(nestedDir, 'nested-innocent.txt');
        const dashSecretLink = path.join(dashDir, 'innocent.txt');
        const lateSecretLink = path.join(nestedDir, 'late-only-secret-link');
        const scopedLinkName = 'scoped-innocent.txt';
        const rootScopedSecretLink = path.join(tempRoot, scopedLinkName);
        const nestedScopedOrdinaryLink = path.join(nestedDir, scopedLinkName);
        const cdRedirectName = 'cd-innocent';
        const rootCdRedirectSecretLink = path.join(tempRoot, cdRedirectName);
        const nestedCdRedirectOrdinaryLink = path.join(nestedDir, cdRedirectName);
        const nestedOrdinaryReadName = 'ordinary-after-cd.txt';
        const nestedOrdinaryReadLink = path.join(nestedDir, nestedOrdinaryReadName);
        const cdPathRoot = path.join(tempRoot, 'cdpath-root');
        const cdPathSubDir = path.join(cdPathRoot, 'sub');
        const cdPathSecretLink = path.join(cdPathSubDir, 'link');
        const cwdSwitchName = 'cwd-switch-link';
        const rootCwdSwitchOrdinaryLink = path.join(tempRoot, cwdSwitchName);
        const nestedCwdSwitchSecretLink = path.join(nestedDir, cwdSwitchName);
        const stackOtherDir = path.join(tempRoot, 'stack-other');
        const stackOtherOrdinaryLink = path.join(stackOtherDir, cwdSwitchName);
        const ordinaryGlobDir = path.join(tempRoot, 'ordinary-glob');
        const ordinaryGlobPath = path.join(ordinaryGlobDir, 'ordinary.txt');
        const dotglobDir = path.join(tempRoot, 'dotglob-only');
        const dotglobSecretPath = path.join(dotglobDir, '.env');
        const largeGlobDir = path.join(tempRoot, 'large-glob');
        const workGlobDir = path.join(tempRoot, 'work-glob');
        const deepGlobDir = path.join(tempRoot, 'deep-glob');
        mkdirSync(path.dirname(secretPath), { recursive: true });
        mkdirSync(nestedDir, { recursive: true });
        mkdirSync(dashDir, { recursive: true });
        mkdirSync(cdPathSubDir, { recursive: true });
        mkdirSync(stackOtherDir);
        mkdirSync(ordinaryGlobDir);
        mkdirSync(dotglobDir);
        mkdirSync(largeGlobDir);
        mkdirSync(workGlobDir);
        mkdirSync(deepGlobDir);
        writeFileSync(secretPath, 'FAKE PRIVATE KEY');
        writeFileSync(ordinaryPath, 'ordinary');
        writeFileSync(ordinaryGlobPath, 'ordinary glob content');
        writeFileSync(dotglobSecretPath, 'DOTGLOB_SECRET=must-not-leak');
        for (let index = 0; index <= 1_024; index += 1) {
          writeFileSync(path.join(largeGlobDir, `match-${index}.txt`), 'ordinary');
        }
        for (let index = 0; index < 4_096; index += 1) {
          writeFileSync(path.join(workGlobDir, `nonmatch-${index}.txt`), 'ordinary');
        }
        let deepCursor = deepGlobDir;
        for (let depth = 0; depth <= 64; depth += 1) {
          deepCursor = path.join(deepCursor, `level-${depth}`);
          mkdirSync(deepCursor);
        }
        writeFileSync(path.join(deepCursor, 'ordinary.txt'), 'ordinary');
        symlinkSync(secretPath, secretLink);
        symlinkSync(secretPath, nestedSecretLink);
        symlinkSync(secretPath, dashSecretLink);
        symlinkSync(secretPath, lateSecretLink);
        symlinkSync(secretPath, rootScopedSecretLink);
        symlinkSync(secretPath, escapedSecretLink);
        symlinkSync(secretPath, rootCdRedirectSecretLink);
        symlinkSync(ordinaryPath, nestedScopedOrdinaryLink);
        symlinkSync(ordinaryPath, nestedCdRedirectOrdinaryLink);
        symlinkSync(ordinaryPath, nestedOrdinaryReadLink);
        symlinkSync(secretPath, cdPathSecretLink);
        symlinkSync(ordinaryPath, rootCwdSwitchOrdinaryLink);
        symlinkSync(secretPath, nestedCwdSwitchSecretLink);
        symlinkSync(ordinaryPath, stackOtherOrdinaryLink);
        symlinkSync(ordinaryPath, ordinaryLink);

        expect(context.collectResolvedCredentialPaths?.({ path: secretLink })).toEqual([
          realpathSync(secretPath),
        ]);
        expect(context.collectResolvedCredentialPaths?.({ path: ordinaryLink })).toEqual([]);
        expect(context.resolvedCredentialEvidenceForHost?.([], true)).toBeNull();
        expect(context.resolvedCredentialEvidenceForHost?.([], false)).toEqual([]);
        expect(context.resolvedCredentialEvidenceForHost?.([secretPath], true)).toEqual([secretPath]);

        const secretCommand = `cat<${secretLink}`;
        const ordinaryCommand = `cat<${ordinaryLink}`;
        expect(context.parseShellInputRedirections?.(secretCommand).command.trim()).toBe('cat');
        expect(context.bashInputReadTargets?.({ command: secretCommand })).toEqual([secretLink]);
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: secretCommand }),
        )).toEqual([realpathSync(secretPath)]);
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: ordinaryCommand }),
        )).toEqual([]);
        const escapedBackslashCommand = 'cat <"innocent\\\\q"';
        expect(context.bashInputReadEvidence?.({ command: escapedBackslashCommand })).toEqual({
          targets: [escapedSecretLink],
          unresolved: true,
        });
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: escapedBackslashCommand }),
        )).toEqual([realpathSync(secretPath)]);
        for (const cdRedirectOperator of ['<>', '<']) {
          const command = `cd ${nestedDir} ${cdRedirectOperator}${cdRedirectName} && cat <${nestedOrdinaryReadName}`;
          const evidence = context.bashInputReadEvidence?.({ command });
          expect(evidence?.unresolved, command).toBe(false);
          expect(evidence?.targets, command).toEqual([
            rootCdRedirectSecretLink,
            nestedOrdinaryReadLink,
          ]);
          expect(context.collectResolvedCredentialPaths?.(evidence?.targets), command)
            .toEqual([realpathSync(secretPath)]);
        }
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({
            command: `cd ${nestedDir} <ordinary-link.txt && cat <${nestedOrdinaryReadName}`,
          }),
        )).toEqual([]);
        for (const command of [
          `echo $'\\''; cat <${secretLink} #'`,
          `echo $'\\'; cat <${secretLink} #'`,
          `echo $$'\\''; cat <${secretLink} #'`,
          `echo $$'\\'; cat <${secretLink} #'`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command)
            .toEqual({ targets: [secretLink], unresolved: false });
        }
        expect(context.bashInputReadEvidence?.({ command: "echo $'it\\'s'; cat notes.txt" }))
          .toEqual({ targets: [], unresolved: false });
        const readWriteSecretCommand = `cat 3<>${secretLink}`;
        expect(context.parseShellInputRedirections?.(readWriteSecretCommand)).toEqual({
          command: readWriteSecretCommand,
          targets: [secretLink],
          targetPrefixes: ['cat 3'],
          targetMayExpand: [false],
          hasUnresolvedTarget: false,
        });
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: readWriteSecretCommand }),
        )).toEqual([realpathSync(secretPath)]);
        for (const expandedCommand of [
          `cat <>${path.join(tempRoot, 'innocent.*')}`,
          'cat <>~/innocent.*',
        ]) {
          expect(context.collectResolvedCredentialPaths?.(
            context.bashInputReadTargets?.({ command: expandedCommand }),
          ), expandedCommand).toEqual([realpathSync(secretPath)]);
        }
        expect(context.bashInputReadEvidence?.({
          command: `cd ${ordinaryGlobDir} && cat <*.txt`,
        })).toEqual({ targets: [ordinaryGlobPath], unresolved: false });
        expect(context.bashInputReadEvidence?.({
          command: `cd ${largeGlobDir} && cat <*.txt`,
        })).toEqual({ targets: [], unresolved: true });
        expect(context.bashInputReadEvidence?.({
          command: `cd ${workGlobDir} && cat <*.json`,
        })).toEqual({ targets: [], unresolved: true });
        expect(context.bashInputReadEvidence?.({
          command: `cd ${deepGlobDir} && cat <**/*`,
        })).toEqual({ targets: [], unresolved: true });
        context.process.env.BASHOPTS = 'checkwinsize:dotglob';
        expect(context.bashInputReadEvidence?.({
          command: `cd ${dotglobDir} && cat <*>`,
        })).toEqual({ targets: [], unresolved: true });
        delete context.process.env.BASHOPTS;
        for (const command of [
          `cd ${dotglobDir} && shopt -s dotglob; cat <*>`,
          `cd ${dotglobDir} && builtin shopt -s nullglob dotglob && cat <*>`,
          `cd ${dotglobDir} && builtin 2>/dev/null shopt -s dotglob; cat <*>`,
          `cd ${dotglobDir} && command shopt -u dotglob; cat <*>`,
          `cd ${dotglobDir} && set +f; cat <*>`,
          `cd ${dotglobDir} && set -o noglob; cat <*>`,
          `cd ${dotglobDir} && GLOBIGNORE=ordinary; cat <*>`,
          `cd ${dotglobDir} && export GLOBIGNORE=ordinary; cat <*>`,
          `cd ${dotglobDir} && declare GLOBIGNORE=ordinary; cat <*>`,
          `cd ${dotglobDir} && printf -v GLOBIGNORE ordinary; cat <*>`,
          `cd ${dotglobDir} && read GLOBIGNORE <<<ordinary; cat <*>`,
          `cd ${dotglobDir} && unset GLOBIGNORE; cat <*>`,
          `cd ${dotglobDir} && trap 'shopt -s dotglob' DEBUG; cat <*>`,
          `cd ${dotglobDir} && LC_COLLATE=C; cat <[.-0]env`,
          `HOME=${dotglobDir}; cat <~/*`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command)
            .toEqual({ targets: [], unresolved: true });
        }
        for (const command of [
          `cd ${ordinaryGlobDir} && shopt -q dotglob; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && shopt -p dotglob; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && set -euo pipefail; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && printf '%s' GLOBIGNORE; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && printf '%s' "$GLOBIGNORE"; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && >$LOG shopt -q dotglob; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && GLOBIGNORE_TEXT=x; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && trap; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && (shopt -s dotglob); cat <ordinary*`,
          `cd ${ordinaryGlobDir} && bash -O dotglob -c true; cat <ordinary*`,
          `cd ${ordinaryGlobDir} && shopt -s dotglob <ordinary*`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command)
            .toEqual({ targets: [ordinaryGlobPath], unresolved: false });
        }
        expect(context.bashInputReadEvidence?.({
          command: `cd ${ordinaryGlobDir} && cat <*.txt`,
        })).toEqual({ targets: [ordinaryGlobPath], unresolved: false });
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: "cat <>'innocent.*'" }),
        )).toEqual([]);
        const nestedCommand = `cd ${nestedDir} && cat <nested-innocent.txt`;
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: nestedCommand }),
        )).toEqual([realpathSync(secretPath)]);

        context.process.env.CDPATH = cdPathRoot;
        for (const cdRedirectOperator of ['<', '<>']) {
          const command = `cd sub ${cdRedirectOperator}ordinary-link.txt && cat <link`;
          expect(context.bashInputReadEvidence?.({ command }), command).toEqual({
            targets: [ordinaryLink, path.join(tempRoot, 'link')],
            unresolved: true,
          });
        }
        expect(context.bashInputReadEvidence?.({
          command: `cd ./nested <ordinary-link.txt && cat <${nestedOrdinaryReadName}`,
        })).toEqual({
          targets: [ordinaryLink, nestedOrdinaryReadLink],
          unresolved: false,
        });
        expect(context.bashInputReadEvidence?.({
          command: `cd ${nestedDir} && cat <${nestedOrdinaryReadName}`,
        })).toEqual({ targets: [nestedOrdinaryReadLink], unresolved: false });
        context.process.env.CDPATH = '.:';
        expect(context.bashInputReadEvidence?.({ command: 'cd nested && cat <nested-innocent.txt' }))
          .toEqual({ targets: [nestedSecretLink], unresolved: false });
        delete context.process.env.CDPATH;

        context.process.env.BASHOPTS = 'checkwinsize:cdable_vars';
        context.process.env.sub = cdPathSubDir;
        expect(context.bashInputReadEvidence?.({ command: 'cd sub && cat <link' }))
          .toEqual({ targets: [path.join(tempRoot, 'link')], unresolved: true });
        delete context.process.env.BASHOPTS;
        delete context.process.env.sub;

        context.process.env.BASH_ENV = path.join(tempRoot, 'shell-startup');
        expect(context.bashInputReadEvidence?.({
          command: `cd ${nestedDir} && cat <${nestedOrdinaryReadName}`,
        })).toEqual({
          targets: [path.join(tempRoot, nestedOrdinaryReadName)],
          unresolved: true,
        });
        delete context.process.env.BASH_ENV;
        context.process.env.ENV = 'development';
        expect(context.bashInputReadEvidence?.({ command: nestedCommand }))
          .toEqual({ targets: [nestedSecretLink], unresolved: false });
        delete context.process.env.ENV;
        for (const builtin of ['cd', 'pushd']) {
          context.process.env[`BASH_FUNC_${builtin}%%`] = '() { builtin cd "$HOME"; }';
          expect(context.bashInputReadEvidence?.({
            command: `${builtin} ${nestedDir} && cat <${nestedOrdinaryReadName}`,
          }), builtin).toEqual({ targets: [path.join(tempRoot, nestedOrdinaryReadName)], unresolved: true });
          delete context.process.env[`BASH_FUNC_${builtin}%%`];
        }

        const redirectedDirectoryCommands = [
          `cd ${nestedDir} >/dev/null && cat <nested-innocent.txt`,
          `cd ${nestedDir} 2>/dev/null 3>&1 && cat <nested-innocent.txt`,
          `pushd ${nestedDir} &>/dev/null && cat <nested-innocent.txt`,
          `cd ${nestedDir} </dev/null >>redirect.log && cat <nested-innocent.txt`,
          `cd ${nestedDir} <<<ready && cat <nested-innocent.txt`,
          `cd ${nestedDir} >/dev/null \\\n&& cat <nested-innocent.txt`,
          `cd ${nestedDir} >/dev/null # quiet\ncat <nested-innocent.txt`,
        ];
        for (const redirectedCommand of redirectedDirectoryCommands) {
          expect(context.collectResolvedCredentialPaths?.(
            context.bashInputReadTargets?.({ command: redirectedCommand }),
          ), redirectedCommand).toEqual([realpathSync(secretPath)]);
        }
        for (const command of [
          `X=1 cd ${nestedDir} && cat <${cwdSwitchName}`,
          `X=1 Y=2 builtin cd ${nestedDir} && cat <${cwdSwitchName}`,
          `X='hello world' 2>/dev/null command -- cd ${nestedDir} && cat <${cwdSwitchName}`,
          `X=1 2>/dev/null builtin cd ${nestedDir} && cat <${cwdSwitchName}`,
          `2>/dev/null X=1 command -- cd ${nestedDir} && cat <${cwdSwitchName}`,
          `X=1 command builtin 2>/dev/null pushd ${nestedDir} && cat <${cwdSwitchName}`,
          `2>/dev/null cd ${nestedDir} && cat <${cwdSwitchName}`,
          `>/dev/null builtin cd ${nestedDir} && cat <${cwdSwitchName}`,
          `builtin 2>/dev/null cd ${nestedDir} && cat <${cwdSwitchName}`,
          `command -p 2>/dev/null cd ${nestedDir} && cat <${cwdSwitchName}`,
          `command -- cd ${nestedDir} && cat <${cwdSwitchName}`,
          `builtin -- cd ${nestedDir} && cat <${cwdSwitchName}`,
          `builtin command cd ${nestedDir} && cat <${cwdSwitchName}`,
          `command builtin 2>/dev/null pushd ${nestedDir} && cat <${cwdSwitchName}`,
          `{saved}>/dev/null builtin cd ${nestedDir} && cat <${cwdSwitchName}`,
          `(2>/dev/null builtin cd ${nestedDir} && cat <${cwdSwitchName})`,
        ]) {
          const evidence = context.bashInputReadEvidence?.({ command });
          expect(evidence, command).toEqual({ targets: [nestedCwdSwitchSecretLink], unresolved: false });
          expect(context.collectResolvedCredentialPaths?.(evidence?.targets), command)
            .toEqual([realpathSync(secretPath)]);
        }
        for (const command of [
          `source change-dir.sh; cat <${cwdSwitchName}`,
          `. ./change-dir.sh && cat <${cwdSwitchName}`,
          `builtin source change-dir.sh; cat <${cwdSwitchName}`,
          `builtin -- . ./change-dir.sh; cat <${cwdSwitchName}`,
          `command eval 'cd nested'; cat <${cwdSwitchName}`,
          `X=1 2>/dev/null source change-dir.sh; cat <${cwdSwitchName}`,
          `false || source change-dir.sh; cat <${cwdSwitchName}`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command).toEqual({
            targets: [rootCwdSwitchOrdinaryLink],
            unresolved: true,
          });
        }
        expect(context.bashInputReadEvidence?.({
          command: 'source change-dir.sh <ordinary-link.txt',
        })).toEqual({ targets: [ordinaryLink], unresolved: false });
        expect(context.bashInputReadEvidence?.({
          command: '(source change-dir.sh); cat <ordinary-link.txt',
        })).toEqual({ targets: [ordinaryLink], unresolved: false });
        expect(context.bashInputReadEvidence?.({
          command: 'bash change-dir.sh; cat <ordinary-link.txt',
        })).toEqual({ targets: [ordinaryLink], unresolved: false });
        expect(context.bashInputReadEvidence?.({
          command: `(source change-dir.sh; cat <${cwdSwitchName})`,
        })).toEqual({ targets: [rootCwdSwitchOrdinaryLink], unresolved: true });
        expect(context.bashInputReadEvidence?.({ command: 'source change-dir.sh' }))
          .toEqual({ targets: [], unresolved: false });
        expect(context.bashInputReadEvidence?.({
          command: `printf '%s' 'source change-dir.sh'; cat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: false });

        expect(context.bashInputReadEvidence?.({
          command: `CDPATH=${cdPathRoot} cd sub && cat <${cwdSwitchName}`,
        })).toEqual({
          targets: [rootCwdSwitchOrdinaryLink],
          unresolved: true,
        });
        for (const dynamicAssignmentCommand of [
          `X=$TARGET cd ${nestedDir} && cat <${cwdSwitchName}`,
          `X=$(printf value) cd ${nestedDir} && cat <${cwdSwitchName}`,
          `X=\`printf value\` cd ${nestedDir} && cat <${cwdSwitchName}`,
        ]) {
          const evidence = context.bashInputReadEvidence?.({ command: dynamicAssignmentCommand });
          expect(evidence?.unresolved, dynamicAssignmentCommand).toBe(true);
          expect(evidence?.targets.every((target) =>
            target === rootCwdSwitchOrdinaryLink || target === nestedCwdSwitchSecretLink),
          dynamicAssignmentCommand).toBe(true);
        }
        expect(context.bashInputReadEvidence?.({
          command: `X=1 printf '%s' cd; cat <${cwdSwitchName}`,
        })).toEqual({
          targets: [rootCwdSwitchOrdinaryLink],
          unresolved: false,
        });
        expect(context.bashInputReadEvidence?.({
          command: `X=\`printf cd\` printf ok; cat <${cwdSwitchName}`,
        })).toEqual({
          targets: [rootCwdSwitchOrdinaryLink],
          unresolved: false,
        });
        for (const rotation of ['+1', '-1']) {
          const command = `pushd ${nestedDir} >/dev/null; pushd ${stackOtherDir} >/dev/null; pushd ${rotation} >/dev/null; cat <${cwdSwitchName}`;
          const evidence = context.bashInputReadEvidence?.({ command });
          expect(evidence?.unresolved, command).toBe(true);
          expect(evidence?.targets, command).toContain(stackOtherOrdinaryLink);
          expect(evidence?.targets.every((target) => [
            rootCwdSwitchOrdinaryLink,
            nestedCwdSwitchSecretLink,
            stackOtherOrdinaryLink,
          ].includes(target)), command).toBe(true);
        }
        for (const command of [
          `D=cd; $D ${nestedDir} && cat <${cwdSwitchName}`,
          `UNSET=; c${'${UNSET}'}d ${nestedDir} && cat <${cwdSwitchName}`,
          `UNSET=; bu${'${UNSET}'}iltin -- cd ${nestedDir} && cat <${cwdSwitchName}`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command)
            .toEqual({ targets: [rootCwdSwitchOrdinaryLink], unresolved: true });
        }
        const mixedConditionalCommand = `true || cd ${nestedDir} && cat <${scopedLinkName}`;
        const mixedConditionalEvidence = context.bashInputReadEvidence?.({ command: mixedConditionalCommand });
        expect(mixedConditionalEvidence?.targets, mixedConditionalCommand)
          .toEqual([rootScopedSecretLink, nestedScopedOrdinaryLink]);
        expect(context.collectResolvedCredentialPaths?.(mixedConditionalEvidence?.targets))
          .toEqual([realpathSync(secretPath)]);
        for (const command of [
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && builtin popd +0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -2 && cat <${cwdSwitchName}`,
          `pushd -n ${nestedDir} && popd && cat <${cwdSwitchName}`,
        ]) {
          const evidence = context.bashInputReadEvidence?.({ command });
          expect(evidence, command).toEqual({ targets: [nestedCwdSwitchSecretLink], unresolved: false });
          expect(context.collectResolvedCredentialPaths?.(evidence?.targets), command)
            .toEqual([realpathSync(secretPath)]);
        }
        for (const command of [
          `pushd ${nestedDir} && popd && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd && popd && cat <${cwdSwitchName}`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command).toEqual({
            targets: [rootCwdSwitchOrdinaryLink],
            unresolved: false,
          });
        }
        for (const command of [
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd +1 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd +2 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -1 && cat <${cwdSwitchName}`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command).toEqual({
            targets: [stackOtherOrdinaryLink],
            unresolved: false,
          });
        }
        for (const command of [
          `pushd +0 && cat <ordinary-link.txt`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && pushd +0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -n +0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -n +1 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -n -0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && popd -n +0 && pushd +0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && pushd -n +0 && cat <${cwdSwitchName}`,
          `pushd ${nestedDir} && pushd ${stackOtherDir} && pushd -n +1 && cat <${cwdSwitchName}`,
        ]) {
          expect(context.bashInputReadEvidence?.({ command }), command).toEqual({
            targets: [command.startsWith('pushd +0') ? ordinaryLink : stackOtherOrdinaryLink],
            unresolved: false,
          });
        }
        const pushdRotationCommand = `pushd ${nestedDir} && pushd ${stackOtherDir} && pushd +1 && cat <${cwdSwitchName}`;
        const pushdRotationEvidence = context.bashInputReadEvidence?.({ command: pushdRotationCommand });
        expect(pushdRotationEvidence, pushdRotationCommand)
          .toEqual({ targets: [nestedCwdSwitchSecretLink], unresolved: false });
        expect(context.collectResolvedCredentialPaths?.(pushdRotationEvidence?.targets))
          .toEqual([realpathSync(secretPath)]);
        const sequentialPopdCommand = `pushd ${nestedDir}; pushd ${stackOtherDir}; popd; cat <${cwdSwitchName}`;
        const sequentialPopdEvidence = context.bashInputReadEvidence?.({ command: sequentialPopdCommand });
        expect(sequentialPopdEvidence?.unresolved, sequentialPopdCommand).toBe(true);
        expect(sequentialPopdEvidence?.targets, sequentialPopdCommand)
          .toContain(nestedCwdSwitchSecretLink);
        expect(context.collectResolvedCredentialPaths?.(sequentialPopdEvidence?.targets))
          .toEqual([realpathSync(secretPath)]);
        expect(context.bashInputReadEvidence?.({
          command: `popd >/dev/null; cat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: true });
        context.process.env['BASH_FUNC_popd%%'] = '() { builtin cd "$HOME"; }';
        expect(context.bashInputReadEvidence?.({
          command: `popd >/dev/null; cat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: true });
        delete context.process.env['BASH_FUNC_popd%%'];
        expect(context.bashInputReadEvidence?.({
          command: `pushd -n ${nestedDir} >/dev/null && cat <ordinary-link.txt`,
        })).toEqual({
          targets: [ordinaryLink],
          unresolved: false,
        });
        expect(context.bashInputReadEvidence?.({
          command: `true && 2>/dev/null builtin pushd ${nestedDir} && cat <${cwdSwitchName}`,
        })).toEqual({
          targets: [nestedCwdSwitchSecretLink],
          unresolved: false,
        });
        expect(context.bashInputReadEvidence?.({
          command: `2>/missing builtin cd ${nestedDir}; cat <${cwdSwitchName}`,
        })).toEqual({
          targets: [rootCwdSwitchOrdinaryLink, nestedCwdSwitchSecretLink],
          unresolved: false,
        });
        const dynamicPrefixedEvidence = context.bashInputReadEvidence?.({
          command: `>$(printf out) builtin cd ${nestedDir} && cat <ordinary-link.txt`,
        });
        expect(dynamicPrefixedEvidence?.unresolved).toBe(true);
        expect(context.collectResolvedCredentialPaths?.(dynamicPrefixedEvidence?.targets)).toEqual([]);
        expect(context.bashInputReadEvidence?.({
          command: '>$(printf cd) cat <ordinary-link.txt',
        })).toEqual({ targets: [ordinaryLink], unresolved: false });
        const ordinaryPrefixedCommand = `2>/dev/null builtin -- cd ${nestedDir} && cat <${nestedOrdinaryReadName}`;
        const ordinaryPrefixedEvidence = context.bashInputReadEvidence?.({ command: ordinaryPrefixedCommand });
        expect(ordinaryPrefixedEvidence).toEqual({ targets: [nestedOrdinaryReadLink], unresolved: false });
        expect(context.collectResolvedCredentialPaths?.(ordinaryPrefixedEvidence?.targets)).toEqual([]);
        expect(context.bashInputReadEvidence?.({
          command: `builtin $BUILTIN_OPTION cd ${nestedDir} && cat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: true });

        expect(context.bashInputReadEvidence?.({
          command: `cd ${nestedDir} >/dev/null && cat <${scopedLinkName}`,
        })).toEqual({ targets: [nestedScopedOrdinaryLink], unresolved: false });
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({
            command: `cd ${nestedDir} >/missing/output; cat <${scopedLinkName}`,
          }),
        )).toEqual([realpathSync(secretPath)]);
        expect(context.bashInputReadEvidence?.({
          command: `cd ${nestedDir} >$LOG && cat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: true });
        expect(context.bashInputReadEvidence?.({
          command: `cd ${nestedDir} {fd}>/dev/null && cat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: true });
        expect(context.bashInputReadEvidence?.({
          command: `cd ${nestedDir} <<EOF\nignored\nEOF\ncat <ordinary-link.txt`,
        })).toEqual({ targets: [ordinaryLink], unresolved: true });
        for (const groupedCommand of [
          `(cd ${nestedDir} && cat <>nested-innocent.txt)`,
          `{ cd ${nestedDir} && cat 3<>nested-innocent.txt; }`,
          `if cd ${nestedDir}; then cat 7<>nested-innocent.txt; fi`,
          'cd ~/nested && cat 8<>nested-innocent.txt',
          'cd nest* && cat 9<>nested-innocent.txt',
        ]) {
          expect(context.collectResolvedCredentialPaths?.(
            context.bashInputReadTargets?.({ command: groupedCommand }),
          ), groupedCommand).toEqual([realpathSync(secretPath)]);
        }
        for (const scopedCommand of [
          `(cd ${nestedDir} && true); cat <>${scopedLinkName}`,
          `if false; then cd ${nestedDir}; fi; cat 3<>${scopedLinkName}`,
          `false && cd ${nestedDir}; cat 4<>${scopedLinkName}`,
          `true || cd ${nestedDir}; cat 5<>${scopedLinkName}`,
          `cd ${path.join(tempRoot, 'missing')} && :; cat 6<>${scopedLinkName}`,
          `case x in y) cd ${nestedDir};; esac; cat 7<>${scopedLinkName}`,
        ]) {
          expect(context.collectResolvedCredentialPaths?.(
            context.bashInputReadTargets?.({ command: scopedCommand }),
          ), scopedCommand).toEqual([realpathSync(secretPath)]);
        }
        const optionTerminatedCdCommand = 'cd -- -credential-dir && cat <innocent.txt';
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: optionTerminatedCdCommand }),
        )).toEqual([realpathSync(secretPath)]);
        const quotedNoiseCommand = `printf '%s' '; cd a; cd b; cd c; cd d; cd e; cd f'; cd ${nestedDir}; cat <nested-innocent.txt`;
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: quotedNoiseCommand }),
        )).toEqual([realpathSync(secretPath)]);
        const targetBeforeCdCommand = `cat <late-only-secret-link; cd ${nestedDir}`;
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: targetBeforeCdCommand }),
        )).toEqual([]);
        const multilineCommand = `true # cat <ignored\ncd ${nestedDir}\ncat <nested-innocent.txt`;
        expect(context.collectResolvedCredentialPaths?.(
          context.bashInputReadTargets?.({ command: multilineCommand }),
        )).toEqual([realpathSync(secretPath)]);
        const dynamicCommand = 'cat <$(printf .env)';
        expect(context.parseShellInputRedirections?.(dynamicCommand)).toEqual({
          command: dynamicCommand,
          targets: [],
          targetPrefixes: [],
          targetMayExpand: [],
          hasUnresolvedTarget: true,
        });
        expect(context.bashInputReadTargets?.({ command: dynamicCommand })).toEqual([]);
        expect(context.bashInputReadEvidence?.({ command: dynamicCommand })).toEqual({
          targets: [],
          unresolved: true,
        });
        expect(context.bashInputReadEvidence?.({ command: 'cat <>~cindy-no-such-user/innocent.txt' }))
          .toEqual({ targets: [], unresolved: true });
        expect(context.parseShellInputRedirections?.('cat <>created')).toEqual({
          command: 'cat <>created',
          targets: ['created'],
          targetPrefixes: ['cat '],
          targetMayExpand: [false],
          hasUnresolvedTarget: false,
        });
        expect(source).toContain("event.toolName === 'bash'\n      ? bashInputReadEvidence(event.input)");
        expect(source).toContain("event.toolName === 'powershell'\n        ? powershellInputReadEvidence(event.input)");
        expect(source).toContain('isCindyShellTool(event.toolName) && (bashReadEvidence.unresolved || touchesCredentialPath(bashReadTargets))');
        expect(source).toContain('resolvedCredentialPaths: credentialEvidenceForHost');
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it('overrides find with the managed ripgrep backend instead of runtime fd download', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;

    for (const tool of ['createBashTool', 'createFindTool', 'createGrepTool', 'createLsTool']) {
      expect(source).toContain(tool + ',');
    }
    expect(source).toContain('import * as piCodingAgent from');
    expect(source).toContain('createPowerShellTool');
    expect(source).toContain('function isCindyShellTool');
    expect(source).toContain('function powershellInputReadEvidence');
    expect(source).toContain("const args = ['--files', '--hidden', '--no-require-git']");
    expect(source).toContain("if (pattern.includes('/')) {");
    expect(source).toContain('path.basename(relative)');
    expect(source).toContain("effectivePattern = '**/' + pattern");
    expect(source).toContain('path.resolve(cwd, relative)');
    expect(source).toContain('path.matchesGlob(candidate, effectivePattern)');
    expect(source).not.toContain("'--glob', pattern");
    expect(source).toContain('glob: rgGlob');
    expect(source).toContain('const grepTool = createGrepTool(process.cwd())');
    expect(source).toContain(
      'filterReviewGrepResult(result, params, permission.reviewReadPaths)',
    );
    expect(source).toContain(
      'reviewSearchPathIsVisible(relative, permission.reviewReadPaths, cwd)',
    );
    expect(source).toContain('spawn(managedRipgrepPath(), args, {');
    expect(source).not.toContain("spawn('rg'");
    expect(source).toContain("const MANAGED_RG_PATH_ENV = 'CINDY_PI_MANAGED_RG_PATH'");
    expect(source).toContain('const lsTool = createLsTool(process.cwd())');
    expect(source).not.toContain("spawn('fd'");
  });

  it('keeps generated extension source free of template literals', () => {
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain('`');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain('${');
  });

  it('reduces an oversized tool result to a preview plus a handle it can actually build', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const lifecyclePayload = ');
    const end = source.indexOf('const lifecycleDigest');
    expect(start).toBeGreaterThan(-1);
    expect(end).toBeGreaterThan(start);
    const fragment = source.slice(start, end) + '\n({ lifecyclePayload, retainedToolResultText })';
    const helpers = runInNewContext(ts.transpile(fragment, { target: ts.ScriptTarget.ES2022 })) as {
      lifecyclePayload?: unknown;
      retainedToolResultText?: unknown;
    };
    const lifecyclePayload = helpers.lifecyclePayload as (data: unknown, limit?: number, sessionId?: string, digest?: (text: string) => string, frameLimit?: number) => {
      data: unknown;
      retained?: { token: string; chars: number };
      keptText?: string;
    };
    expect(typeof lifecyclePayload).toBe('function');
    expect(typeof helpers.retainedToolResultText).toBe('function');
    const text = 'y'.repeat(1_600_000);
    const transfer = lifecyclePayload({
      phase: 'result',
      toolName: 'bash',
      toolCallId: 'call-1',
      input: {},
      result: { content: [{ type: 'text', text }], details: {}, isError: false },
      isError: false,
    }, 1_048_576, 'session-1', () => 'd'.repeat(64), 8_388_608);
    expect(transfer.retained?.chars).toBe(text.length);
    expect(JSON.stringify(transfer.data).length).toBeLessThanOrEqual(1_048_576);
    const preview = JSON.stringify(transfer.data);
    expect(preview).toContain('y'.repeat(3_900));
    expect(transfer.keptText).toBe(text);
  });

  it('preserves the permission denial source across the private Pi UI envelope', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    expect(source).toContain('await ctx.ui.input(');
    expect(source).toContain("const PERMISSION_USER_DENY = 'user-deny'");
    expect(source).toContain("const PERMISSION_AUTO_REVIEW_DENY = 'auto-review-deny'");
    expect(source).toContain('User denied this tool call via Cindy');
    expect(source).toContain('Cindy Auto-review denied this tool call');
    expect(source).toContain('Cindy could not approve this tool call');
  });

  it('returns the bounded Auto reason to Pi while retaining legacy denial decoding', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const fragment = source.slice(source.indexOf('const PERMISSION_ALLOW'), source.indexOf('const READONLY_BUILTINS'));
    const decode = runInNewContext(ts.transpile(fragment + '\npermissionDenialReason;', { target: ts.ScriptTarget.ES2022 })) as (value?: string) => string;
    expect(decode('auto-review-deny:Only inspect; do not deploy.')).toBe('Cindy Auto-review denied this tool call: Only inspect; do not deploy.');
    expect(decode('auto-review-deny')).toBe('Cindy Auto-review denied this tool call.');
    expect(decode('user-deny')).toBe('User denied this tool call via Cindy.');
    expect(decode('user-deny:Do not publish.')).toBe('User denied this tool call via Cindy: Do not publish.');
    expect(decode('system-deny:session_closed')).toBe('Cindy could not approve this tool call: session_closed');
    expect(decode('system-deny:interaction_timeout')).toBe(formatPermissionDenial('system', 'interaction_timeout'));
    expect(decode('system-deny:timeout')).toContain('the user did not reject it');
    expect(decode(undefined)).toBe('Cindy could not approve this tool call.');
    expect(decode('auto-review-deny:' + 'x'.repeat(500))).toBe('Cindy Auto-review denied this tool call: ' + 'x'.repeat(240));
  });

  it('adds the protected-runtime guidance only to control-plane write denials', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const fragment = source.slice(source.indexOf('const PERMISSION_ALLOW'), source.indexOf('const READONLY_BUILTINS'));
    const loaded = runInNewContext(
      ts.transpile(fragment + '\n({ permissionDenialReason, withProtectedRuntimeGuidance });', { target: ts.ScriptTarget.ES2022 }),
    ) as {
      permissionDenialReason: (value?: string) => string;
      withProtectedRuntimeGuidance: (reason: string, protectedRuntimeWrite: boolean) => string;
    };
    const ordinary = loaded.permissionDenialReason('user-deny:Do not publish.');
    expect(ordinary).toBe('User denied this tool call via Cindy: Do not publish.');
    expect(loaded.withProtectedRuntimeGuidance(ordinary, false)).toBe(ordinary);
    const controlPlane = loaded.withProtectedRuntimeGuidance(ordinary, true);
    expect(controlPlane.startsWith(ordinary)).toBe(true);
    expect(controlPlane).toContain('task working directory or a system temporary directory');
    const timeout = loaded.withProtectedRuntimeGuidance(loaded.permissionDenialReason('system-deny:timeout'), true);
    expect(timeout).toContain('the user did not reject it');
    expect(timeout).toContain('task working directory or a system temporary directory');
  });

  it('runs the write gate: control-plane denials carry the guidance while ordinary writes and Full Access bypasses do not', async () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const between = (start: string, end: string) => source.slice(source.indexOf(start), source.indexOf(end));
    const handlerStart = source.indexOf("  pi.on('tool_call', async");
    const handlerEnd = source.indexOf('  });', handlerStart) + '  });'.length;
    const agentHome = mkdtempSync(path.join(tmpdir(), 'cindy-pi-agent-home-'));
    const project = mkdtempSync(path.join(tmpdir(), 'cindy-pi-project-'));
    const agentHomeLink = `${agentHome}-link`;
    symlinkSync(agentHome, agentHomeLink, process.platform === 'win32' ? 'junction' : 'dir');
    try {
      const handlers = new Map<string, (event: any, ctx: any) => any>();
      const permission = { mode: 'bypassPermissions' };
      const compiled = ts.transpileModule(
        between('const PERMISSION_TITLE', 'const MANAGED_RG_PATH_ENV')
        + '\n' + between('function isInsideRoot', 'function reviewAncestorsWithin')
        + '\n' + source.slice(handlerStart, handlerEnd),
        { compilerOptions: { target: ts.ScriptTarget.ES2022 } },
      ).outputText;
      runInNewContext(compiled, {
        process: { env: { PI_CODING_AGENT_DIR: agentHome, CINDY_PI_CONFIG_HOME_ALIAS: agentHomeLink }, cwd: () => project },
        path, realpathSync, lstatSync,
        guestToolGate: null,
        toolsDisabledForTurn: () => false,
        currentPermissionState: () => ({ reviewOnly: false, writableRoots: [], mode: permission.mode }),
        normalizeReviewReadInput: () => false,
        resolvedCredentialEvidenceForHost: () => null,
        ownsPlanTool: () => true,
        mcpGateway: {
          resolveHookedCall: () => undefined,
          isSchemaDisclosed: () => true,
          markPermissionSkipped: () => undefined,
        },
        CINDY_MCP_LIST_TOOLS: 'mcp_list_tools',
        CINDY_MCP_CALL_TOOL: 'mcp_call_tool',
        CINDY_DIRECT_BOT_TOOLS: new Set<string>(),
        CINDY_LIST_MACHINES_TOOL: 'list_machines',
        CINDY_ASYNC_QUESTION_TOOL: 'ask_user_question_async',
        CINDY_MANAGE_QUESTIONS_TOOL: 'manage_user_questions',
        CINDY_INPUT_HANDOFF_TOOL: 'input_handoff',
        CINDY_BOT_MEMORY_TOOL: 'bot_memory',
        CINDY_HOSTED: undefined,
        SUBAGENT_RUN_DIR_ENV: 'CINDY_PI_SUBAGENT_RUN_DIR',
        pi: { on: (name: string, handler: (event: any, ctx: any) => any) => handlers.set(name, handler) },
      });
      const toolCall = handlers.get('tool_call')!;
      const decide = (decision: string) => {
        const seen: Array<Record<string, unknown>> = [];
        const ctx = {
          isIdle: () => true,
          ui: {
            confirm: async () => true,
            input: async (_title: string, payload: string) => {
              seen.push(JSON.parse(payload) as Record<string, unknown>);
              return decision;
            },
          },
        };
        return { ctx, seen };
      };

      const ordinary = path.join(project, 'notes.md');
      const runtimeCopy = path.join(agentHome, 'plan.md');

      const bypassOrdinary = decide('user-deny');
      expect(await toolCall({ toolName: 'write', input: { path: ordinary }, toolCallId: 'full-access-ordinary' }, bypassOrdinary.ctx))
        .toBeUndefined();
      expect(bypassOrdinary.seen).toHaveLength(0);

      const bypassControlPlane = decide('user-deny');
      const denied = await toolCall({ toolName: 'write', input: { path: runtimeCopy }, toolCallId: 'full-access-runtime' }, bypassControlPlane.ctx);
      expect(bypassControlPlane.seen).toHaveLength(1);
      expect(bypassControlPlane.seen[0]).toMatchObject({ controlPlaneWrite: true, toolName: 'write' });
      expect(denied).toMatchObject({ block: true });
      expect(denied.reason).toContain('User denied this tool call via Cindy.');
      expect(denied.reason).toContain('task working directory or a system temporary directory');
      expect(denied.reason).toContain('originals in the project or working directory stay editable');

      const allowedControlPlane = decide('allow');
      expect(await toolCall({ toolName: 'write', input: { path: runtimeCopy }, toolCallId: 'full-access-runtime-allow' }, allowedControlPlane.ctx))
        .toBeUndefined();
      expect(allowedControlPlane.seen).toHaveLength(1);

      const skillSource = path.join(project, 'managed-skill');
      mkdirSync(skillSource);
      writeFileSync(path.join(skillSource, 'SKILL.md'), 'original');
      symlinkSync(skillSource, path.join(agentHome, 'skill'), process.platform === 'win32' ? 'junction' : 'dir');
      for (const root of [agentHome, agentHomeLink]) {
        const viaRuntime = decide('user-deny');
        expect(await toolCall({ toolName: 'write', input: { path: path.join(root, 'skill', 'SKILL.md') }, toolCallId: 'skill' }, viaRuntime.ctx))
          .toMatchObject({ block: true });
        expect(viaRuntime.seen[0]).toMatchObject({ controlPlaneWrite: true });
      }

      permission.mode = 'ask';
      const askOrdinary = decide('user-deny:Do not publish.');
      const ordinaryDenial = await toolCall({ toolName: 'write', input: { path: ordinary }, toolCallId: 'ask-ordinary' }, askOrdinary.ctx);
      expect(askOrdinary.seen[0]).not.toHaveProperty('controlPlaneWrite');
      expect(ordinaryDenial).toMatchObject({ block: true, reason: 'User denied this tool call via Cindy: Do not publish.' });

      const askControlPlane = decide('user-deny:Do not publish.');
      const controlPlaneDenial = await toolCall({ toolName: 'write', input: { path: runtimeCopy }, toolCallId: 'ask-runtime' }, askControlPlane.ctx);
      expect(askControlPlane.seen[0]).toMatchObject({ controlPlaneWrite: true });
      expect(controlPlaneDenial.reason).toBe(ordinaryDenial.reason + ' This path is inside the protected per-session runtime directory, which holds read-only copies of your instructions and skills; the originals in the project or working directory stay editable. Write working files in the task working directory or a system temporary directory instead.');
    } finally {
      rmSync(agentHomeLink, { force: true });
      rmSync(agentHome, { recursive: true, force: true });
      rmSync(project, { recursive: true, force: true });
    }
  });

  it('normalizes bash timeout at the execute boundary without a host-side timer', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    expect(source).toContain(
      `const CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS = ${CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS};`,
    );
    expect(source).toContain(
      `const CINDY_PI_BASH_MAX_TIMEOUT_SECONDS = ${CINDY_PI_BASH_MAX_TIMEOUT_SECONDS};`,
    );
    expect(source).toContain('const nextParams = applyCindyBashTimeoutParams(params);');
    expect(source).toContain(
      'return localBashTool.execute(id, nextParams as any, signal, onUpdate as any);',
    );
    expect(source).toContain('cindyBashTimeoutDescription()');
    const executeSlice = source.slice(
      source.indexOf('applyCindyBashTimeoutParams(params)'),
      source.indexOf('cindy-branch-switch'),
    );
    expect(executeSlice).not.toContain('AbortController');
    expect(executeSlice).not.toContain('setTimeout');

    const {
      resolveCindyBashTimeout,
      applyCindyBashTimeoutParams,
      normalizeCindyBashTimeoutArguments,
    } = loadBashTimeoutHelpers();
    expect(resolveCindyBashTimeout(undefined)).toBe(CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    expect(resolveCindyBashTimeout({})).toBe(CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    expect(resolveCindyBashTimeout({ timeout: 0 })).toBe(CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    expect(resolveCindyBashTimeout({ timeout: -1 })).toBe(CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS);
    expect(resolveCindyBashTimeout({ timeout: 45 })).toBe(45);
    expect(resolveCindyBashTimeout({ timeoutSeconds: 90 })).toBe(90);
    expect(resolveCindyBashTimeout({ timeout_seconds: 120 })).toBe(120);
    expect(resolveCindyBashTimeout({ timeout: 30, timeoutSeconds: 90 })).toBe(30);
    expect(resolveCindyBashTimeout({ timeout: CINDY_PI_BASH_MAX_TIMEOUT_SECONDS })).toBe(
      CINDY_PI_BASH_MAX_TIMEOUT_SECONDS,
    );
    expect(() => resolveCindyBashTimeout({ timeout: CINDY_PI_BASH_MAX_TIMEOUT_SECONDS + 1 })).toThrow(
      /Invalid timeout: timeout is in seconds; maximum is 1800 seconds \(received 1801\)/,
    );
    expect(() => resolveCindyBashTimeout({ timeoutSeconds: 2000 })).toThrow(
      /Invalid timeout: timeout is in seconds; maximum is 1800 seconds \(received 2000\)/,
    );
    expect(() => resolveCindyBashTimeout({ timeout: 180000 })).toThrow(
      /Invalid timeout: timeout is in seconds; maximum is 1800 seconds \(received 180000\)/,
    );
    expect(() => resolveCindyBashTimeout({ timeout: Number.NaN })).toThrow(/Invalid timeout/);
    expect(() => resolveCindyBashTimeout({ timeout: Number.POSITIVE_INFINITY })).toThrow(
      /Invalid timeout/,
    );
    expect(applyCindyBashTimeoutParams({ command: 'ls' })).toEqual({
      command: 'ls',
      timeout: CINDY_PI_BASH_DEFAULT_TIMEOUT_SECONDS,
    });
    expect(applyCindyBashTimeoutParams({ command: 'ls', timeout: 12 })).toEqual({
      command: 'ls',
      timeout: 12,
    });
    expect(applyCindyBashTimeoutParams({ command: 'ls', timeoutSeconds: 75 })).toEqual({
      command: 'ls',
      timeout: 75,
    });
    expect(applyCindyBashTimeoutParams({ command: 'ls', timeout_seconds: 60 })).toEqual({
      command: 'ls',
      timeout: 60,
    });
    expect(normalizeCindyBashTimeoutArguments({ command: 'ls', timeoutSeconds: 45 })).toEqual({
      command: 'ls',
      timeout: 45,
    });
    expect(normalizeCindyBashTimeoutArguments({ command: 'ls', timeout: 20, timeout_seconds: 90 })).toEqual({
      command: 'ls',
      timeout: 20,
    });
  });

  it('drops only validator-rejected tool pairs in context and preserves same-id successes (pi#12150)', () => {
    const filter = loadRejectedContextFilter();
    const validation = 'Validation failed for tool "codemode": bad\n\nReceived arguments:\n{}';
    const messages = [
      { role: 'user', content: 'q1' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'call_dup', name: 'codemode', arguments: { ok: 1 } },
      ] },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'codemode', isError: false,
        content: [{ type: 'text', text: 'first ok' }] },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'call_dup', name: 'codemode', arguments: {} },
        { type: 'toolCall', id: 'call_ok', name: 'bash', arguments: { command: 'ls' } },
      ] },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: 'call_ok', toolName: 'bash', isError: false,
        content: [{ type: 'text', text: 'a.txt' }] },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'call_dup', name: 'codemode', arguments: { ok: 2 } },
      ] },
      { role: 'toolResult', toolCallId: 'call_dup', toolName: 'codemode', isError: false,
        content: [{ type: 'text', text: validation }] },
    ];
    const snapshot = JSON.stringify(messages);
    const out = filter(messages)!;
    expect(out).toBeDefined();
    expect(JSON.stringify(messages)).toBe(snapshot);
    expect(out.messages.map((m: any) => m.role)).toEqual([
      'user', 'assistant', 'toolResult', 'assistant', 'toolResult', 'assistant', 'toolResult',
    ]);
    expect(out.messages[3].content).toEqual([
      { type: 'toolCall', id: 'call_ok', name: 'bash', arguments: { command: 'ls' } },
    ]);
    expect(out.messages[6].content[0].text).toBe(validation);
    expect(JSON.stringify(out.messages)).not.toContain('The previous');
  });

  it('keeps prefix-overlapping and composite tool identities distinct without wire aliasing (pi#12150)', () => {
    const filter = loadRejectedContextFilter();
    const validation = 'Validation failed for tool "read": bad\n\nReceived arguments:\n{}';
    const shortId = 'call_' + 'b'.repeat(35);
    const longId = shortId + '_longer_suffix';
    const p64 = 'call_' + 'a'.repeat(59);
    const out = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: longId, name: 'read', arguments: {} },
        { type: 'toolCall', id: shortId, name: 'read', arguments: { path: 'a.txt' } },
        { type: 'toolCall', id: p64 + '|fc_old', name: 'read', arguments: {} },
        { type: 'toolCall', id: p64, name: 'read', arguments: { path: 'b.txt' } },
        { type: 'toolCall', id: 'call+x', name: 'read', arguments: {} },
        { type: 'toolCall', id: 'call_x', name: 'read', arguments: { path: 'c.txt' } },
      ] },
      { role: 'toolResult', toolCallId: longId, toolName: 'read', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: shortId, toolName: 'read', isError: false,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: p64 + '|fc_old', toolName: 'read', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: p64, toolName: 'read', isError: false,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: 'call+x', toolName: 'read', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: 'call_x', toolName: 'read', isError: false,
        content: [{ type: 'text', text: 'ok' }] },
    ])!;
    const keptIds = out.messages[1].content.map((b: any) => b.id);
    expect(keptIds).toEqual([shortId, p64, 'call_x']);
    expect(out.messages.filter((m: any) => m.role === 'toolResult').map((m: any) => m.toolCallId)).toEqual([
      shortId, p64, 'call_x',
    ]);
    expectRejectedToolCallRecovery(out.messages.at(-1), 'read');
  });

  it('requires Pi validator provenance and ignores non-validator tool errors (pi#12150)', () => {
    const filter = loadRejectedContextFilter();
    expect(filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'c1', name: 'log_reader', arguments: {} },
        { type: 'toolCall', id: 'c2', name: 'log_reader', arguments: {} },
        { type: 'toolCall', id: 'c3', name: 'log_reader', arguments: {} },
        { type: 'toolCall', id: 'c4', name: 'log_reader', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'log_reader', isError: true,
        content: [{ type: 'text', text: 'Validation failed for tool "codemode": bad\n\nReceived arguments:\n{}' }] },
      { role: 'toolResult', toolCallId: 'c2', toolName: 'log_reader', isError: true,
        content: [{ type: 'text', text: 'Validation failed for tool "log_reader": bad' }] },
      { role: 'toolResult', toolCallId: 'c3', toolName: 'log_reader', isError: true,
        content: [{ type: 'text', text: 'Validation failed for tool "log_reader": bad\n\nReceived arguments:\nnot-json' }] },
      { role: 'toolResult', toolCallId: 'c4', toolName: 'log_reader', isError: false,
        content: [{ type: 'text', text: 'Validation failed for tool "log_reader": ok\n\nReceived arguments:\n{}' }] },
    ])).toBeUndefined();
  });

  it('cleans orphaned thinking blocks and lost-tool-call assistant turns across all orders (pi#12150)', () => {
    const filter = loadRejectedContextFilter();
    const validation = 'Validation failed for tool "codemode": bad\n\nReceived arguments:\n{}';
    const onlyThinking = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: 'rs_bad' },
        { type: 'toolCall', id: 'bad', name: 'codemode', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'bad', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation }] },
    ])!;
    expect(onlyThinking.messages).toHaveLength(1);
    expect(onlyThinking.messages[0].role).toBe('user');
    expectRejectedToolCallRecovery(onlyThinking.messages[0].content);

    const sharedThinking = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: 'rs_keep' },
        { type: 'toolCall', id: 'bad', name: 'codemode', arguments: {} },
        { type: 'toolCall', id: 'ok', name: 'bash', arguments: { command: 'ls' } },
      ] },
      { role: 'toolResult', toolCallId: 'bad', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'toolResult', toolCallId: 'ok', toolName: 'bash', isError: false,
        content: [{ type: 'text', text: 'a.txt' }] },
    ])!;
    expect(sharedThinking.messages[1].content.map((b: any) => b.type)).toEqual(['thinking', 'toolCall']);

    const textBeforeThinking = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'text', text: 'trying' },
        { type: 'thinking', thinking: 'p', thinkingSignature: 'rs_drop' },
        { type: 'toolCall', id: 'bad', name: 'codemode', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'bad', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation }] },
    ])!;
    expect(textBeforeThinking.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'user']);
    expect(textBeforeThinking.messages[1].content).toEqual([{ type: 'text', text: 'trying' }]);

    const textAfterThinking = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'thinking', thinking: 'p', thinkingSignature: 'rs_keep_2' },
        { type: 'toolCall', id: 'bad', name: 'codemode', arguments: {} },
        { type: 'text', text: 'recovered' },
      ] },
      { role: 'toolResult', toolCallId: 'bad', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'user', content: 'next' },
    ])!;
    expect(textAfterThinking.messages[1].content.map((b: any) => b.type)).toEqual(['thinking', 'text']);

    const beforeAssistant = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'text', text: 'trying' },
        { type: 'toolCall', id: 'bad', name: 'codemode', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'bad', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation }] },
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'switched' }] },
    ])!;
    expect(beforeAssistant.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(beforeAssistant.messages[1].content).toEqual([{ type: 'text', text: 'switched' }]);
  });

  it('keeps recovery feedback for the latest batch until substantive conversation resolves it (pi#12150)', () => {
    const filter = loadRejectedContextFilter();
    const codemodeValidation = 'Validation failed for tool "codemode": missing code\n\nReceived arguments:\n{}';
    const bashValidation = 'Validation failed for tool "bash": missing command\n\nReceived arguments:\n{}';

    const unresolvedWithSiblingAndError = filter([
      { role: 'user', content: [{ type: 'text', text: 'go' }] },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'bad1', name: 'codemode', arguments: {} },
        { type: 'toolCall', id: 'bad2', name: 'bash', arguments: {} },
        { type: 'toolCall', id: 'shot', name: 'screenshot', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'bad1', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: codemodeValidation }] },
      { role: 'toolResult', toolCallId: 'bad2', toolName: 'bash', isError: true,
        content: [{ type: 'text', text: bashValidation }] },
      { role: 'toolResult', toolCallId: 'shot', toolName: 'screenshot', isError: false,
        content: [{ type: 'image', mimeType: 'image/png', data: 'AAAA' }] },
      { role: 'assistant', stopReason: 'error', content: [{ type: 'thinking', thinking: 'retry' }] },
      { role: 'bashExecution', command: 'echo hi', excludeFromContext: true },
    ])!;
    const lastNote = unresolvedWithSiblingAndError.messages.at(-1);
    expect(lastNote.role).toBe('user');
    expectRejectedToolCallRecovery(lastNote, 'codemode');
    expectRejectedToolCallRecovery(lastNote, 'bash');

    const resolvedByImageUser = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'bad1', name: 'codemode', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'bad1', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: codemodeValidation }] },
      { role: 'user', content: [{ type: 'image', mimeType: 'image/png', data: 'BBBB' }] },
    ])!;
    expect(resolvedByImageUser.messages).toHaveLength(2);
    expect(JSON.stringify(resolvedByImageUser.messages)).not.toContain('The previous');

    const resolvedByAssistant = filter([
      { role: 'user', content: 'go' },
      { role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id: 'bad1', name: 'codemode', arguments: {} },
      ] },
      { role: 'toolResult', toolCallId: 'bad1', toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: codemodeValidation }] },
      { role: 'assistant', stopReason: 'stop', content: [{ type: 'text', text: 'handled' }] },
    ])!;
    expect(resolvedByAssistant.messages.map((m: any) => m.role)).toEqual(['user', 'assistant']);
    expect(JSON.stringify(resolvedByAssistant.messages)).not.toContain('The previous');
  });

  it('fits the whole continuation without changing saved calls, results or later small requests', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', contextWindow: 65536 };
    const ctx = { model, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const calls = Array.from({ length: 4 }, (_, i) => ({
      id: 'read_' + i, type: 'function', function: { name: 'read', arguments: '{}' },
    }));
    const results = calls.map(call => ({ role: 'tool', tool_call_id: call.id, content: '界'.repeat(16000) }));
    const payload = {
      messages: [{ role: 'system', content: 's'.repeat(4000) }, { role: 'assistant', tool_calls: calls }, ...results],
      tools: [{ type: 'function', function: { name: 'read', description: 'x'.repeat(8000) } }],
      max_tokens: 39766,
    };
    const saved = JSON.stringify(payload);
    const prepare = (request: object) => fire('before_provider_request', { payload: request }, ctx);
    const next = await prepare(payload);
    expect(next.messages.slice(0, 2)).toEqual(payload.messages.slice(0, 2));
    expect(next.messages.slice(2).map((m: typeof results[number]) => m.tool_call_id)).toEqual(calls.map(c => c.id));
    expect(next.tools).toBe(payload.tools);
    for (const row of next.messages.slice(2)) expect(row.content).toMatch(/^界+.*\n\[Tool output shortened/);
    const wire = JSON.stringify([next.messages, next.tools]);
    const units = Array.from(wire).reduce((sum, ch) => sum + (ch.charCodeAt(0) > 127 ? 1 : 0.25), 0);
    expect(units + next.max_tokens).toBeLessThanOrEqual(model.contextWindow);
    expect(next.max_tokens).toBeGreaterThanOrEqual(4096);
    expect(await prepare(JSON.parse(saved))).toEqual(next);
    expect(await prepare(next)).toBe(next);
    expect(JSON.stringify(payload)).toBe(saved);
    model.contextWindow = 1_048_576;
    expect(await prepare(payload)).toBe(payload);
    model.contextWindow = 0;
    expect(await prepare(payload)).toBe(payload);
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it.each([10, 33_500])('keeps the user and tool call paired in a 32K Ollama continuation (%i items)', async itemCount => {
    const { fire } = await loadRejectedRequestHooks();
    const abort = vi.fn();
    const model = { api: 'openai-completions', contextWindow: 32_768 };
    const messages = [
      { role: 'user', content: 'Read the log and summarize what you find.' },
      { role: 'assistant', tool_calls: [{ id: 'call_read', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'call_read', content: ' item'.repeat(itemCount) },
    ];
    const payload = { messages };
    const next = await fire('before_provider_request', { payload }, { model, abort, ui: { setStatus: vi.fn() } });
    const outgoing = (next ?? payload).messages;
    expect(outgoing.slice(0, 2)).toEqual(messages.slice(0, 2));
    expect(outgoing[2]).toMatchObject({ role: 'tool', tool_call_id: 'call_read' });
    expect(abort).not.toHaveBeenCalled();
    if (itemCount === 10) {
      expect(outgoing[2].content).toBe(messages[2]!.content);
    } else {
      expect(outgoing[2].content).toContain(' item');
      expect(outgoing[2].content.length).toBeLessThan(messages[2]!.content!.length);
    }
  });

  it('uses the last measured usage instead of re-estimating sealed history before a small tool continuation', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'gpt-6.3-astra', contextWindow: 272_000 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const base = {
      instructions: 'i'.repeat(100_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: '检查日志' }],
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 91_024;
    const results = Array.from({ length: 4 }, (_, index) => ({
      type: 'function_call_output', call_id: 'call_' + index, output: 'a'.repeat(index < 2 ? 1442 : 1441),
    }));
    const payload = {
      ...base,
      input: [
        ...base.input,
        { role: 'assistant', content: '读取完成', encrypted_content: 'x'.repeat(1_000_000) },
        ...results,
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next).toBe(payload);
    expect(next.input.at(-1).output).toBe('a'.repeat(1441));
    expect(ctx.abort).not.toHaveBeenCalled();
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it('uses high measured usage plus a tiny tool result instead of full-payload estimation', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'gpt-6.3-astra', contextWindow: 272_000 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const base = {
      instructions: 'i'.repeat(100_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: '继续' }],
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 222_386;
    const payload = {
      ...base,
      input: [
        ...base.input,
        { role: 'assistant', content: '处理中', encrypted_content: 'x'.repeat(1_000_000) },
        { type: 'function_call_output', call_id: 'call', output: 'a'.repeat(40) },
      ],
    };
    expect(await fire('before_provider_request', { payload }, ctx)).toBe(payload);
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it('falls back to full estimation when usage is unknown or history changed and still shortens huge new tool output', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'model-a', contextWindow: 272_000 };
    const makeCtx = (tokens?: () => number | undefined) => ({
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      ...(tokens ? { getContextUsage: () => {
        const value = tokens();
        return value === undefined ? undefined : { tokens: value, contextWindow: model.contextWindow };
      } } : {}),
    });
    const base = {
      instructions: 'i'.repeat(1_100_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: '检查日志' }],
    };
    const payload = {
      ...base,
      input: [
        ...base.input,
        { role: 'assistant', content: 'done' },
        { type: 'function_call_output', call_id: 'call', output: 'a'.repeat(40) },
      ],
    };

    let changedTokens: number | undefined = 1000;
    const changedSystemCtx = makeCtx(() => changedTokens);
    await fire('before_provider_request', { payload: base }, changedSystemCtx);
    changedTokens = 91_024;
    await fire('before_provider_request', { payload: { ...payload, instructions: base.instructions + 'x' } }, changedSystemCtx);
    expect(changedSystemCtx.abort).toHaveBeenCalledOnce();
    expect(changedSystemCtx.ui.setStatus).toHaveBeenCalledWith('cindy:request-window', 'overflow');

    const unknownCtx = makeCtx();
    await fire('before_provider_request', { payload: base }, unknownCtx);
    await fire('before_provider_request', { payload }, unknownCtx);
    expect(unknownCtx.abort).toHaveBeenCalledOnce();

    let editedTokens: number | undefined = 1000;
    const editedCtx = makeCtx(() => editedTokens);
    await fire('before_provider_request', { payload: base }, editedCtx);
    editedTokens = 91_024;
    const edited = { ...payload, input: [{ role: 'user', content: '改过' }, ...payload.input.slice(1)] };
    await fire('before_provider_request', { payload: edited }, editedCtx);
    expect(editedCtx.abort).toHaveBeenCalledOnce();

    let shortenedTokens: number | undefined = 1000;
    const shortenedCtx = makeCtx(() => shortenedTokens);
    const shortBase = { ...base, instructions: 'i'.repeat(100_000) };
    await fire('before_provider_request', { payload: shortBase }, shortenedCtx);
    shortenedTokens = 91_024;
    const hugePayload = {
      ...shortBase,
      input: [
        ...shortBase.input,
        { role: 'assistant', content: 'done' },
        ...Array.from({ length: 4 }, (_, index) => ({
          type: 'function_call_output', call_id: 'call_' + index, output: 'a'.repeat(200_000),
        })),
      ],
    };
    const shortened = await fire('before_provider_request', { payload: hugePayload }, shortenedCtx);
    expect(shortened.input.at(-1).output).toContain('[Tool output shortened');
    expect(shortenedCtx.abort).not.toHaveBeenCalled();
  });

  it('subtracts projected savings from measured history before aborting', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', contextWindow: 65_536 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const base = {
      messages: [
        { role: 'user', content: 'read' },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call', type: 'function', function: { name: 'read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'call', content: 'a'.repeat(140_000) },
      ],
      max_tokens: 4096,
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 63_000;
    const payload = {
      ...base,
      messages: [
        ...base.messages,
        { role: 'assistant', content: 'done' },
        { role: 'tool', tool_call_id: 'call2', content: 'a'.repeat(40) },
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next.messages[2].content).toContain('[Tool output shortened');
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it('does not overestimate Chinese history at 2 tokens per character or falsely abort below the window', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', id: 'qwen3.8-max', contextWindow: 65_536 };
    const ctx = { model, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const toolRow = { role: 'tool', tool_call_id: 'call_1', content: '汇'.repeat(2000) };
    const fittingPayload = {
      messages: [
        { role: 'user', content: '报'.repeat(36_000) },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'schedule_list', arguments: '{}' } }] },
        toolRow,
      ],
      max_tokens: 4096,
    };
    const next = await fire('before_provider_request', { payload: fittingPayload }, ctx);
    expect(next).toBe(fittingPayload);
    expect(next.messages[2].content).toBe(toolRow.content);
    expect(ctx.abort).not.toHaveBeenCalled();
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();

    const overflowingPayload = {
      messages: [
        { role: 'user', content: '报'.repeat(64_000) },
        { role: 'assistant', content: null, tool_calls: [{ id: 'call_1', type: 'function', function: { name: 'schedule_list', arguments: '{}' } }] },
        toolRow,
      ],
      max_tokens: 4096,
    };
    expect(await fire('before_provider_request', { payload: overflowingPayload }, ctx)).toBeUndefined();
    expect(ctx.ui.setStatus).toHaveBeenCalledWith('cindy:request-window', 'overflow');
    expect(ctx.abort).toHaveBeenCalledOnce();
  });

  it('shortens new tail tool outputs before mutating a trusted measured prefix', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'gpt-6.3-astra', contextWindow: 272_000 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const historicalOutput = 'a'.repeat(160_000);
    const base = {
      instructions: 'i'.repeat(40_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [
        { role: 'user', content: '继续汇总' },
        { type: 'function_call_output', call_id: 'call_old', output: historicalOutput },
      ],
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 200_000;
    const payload = {
      ...base,
      input: [
        ...base.input,
        { role: 'assistant', content: '处理中', encrypted_content: 'x'.repeat(1_200_000) },
        { type: 'function_call_output', call_id: 'call_new', output: '界'.repeat(90_000) },
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next).toBeDefined();
    expect(next.input[1].output).toBe(historicalOutput);
    expect(next.input[3].output).toContain('[Tool output shortened');
    expect(ctx.abort).not.toHaveBeenCalled();
    expect(ctx.ui.setStatus).not.toHaveBeenCalled();
  });

  it('does not trust stale usage on retry without a new response', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', contextWindow: 8192 };
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => ({ tokens: 5000, contextWindow: model.contextWindow }),
    };
    const payload = {
      system: 's'.repeat(8000),
      messages: [
        { role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }] },
        { role: 'tool', tool_call_id: 'a', content: 'b'.repeat(100) },
      ],
      max_tokens: 7168,
    };
    const first = await fire('before_provider_request', { payload }, ctx);
    const second = await fire('before_provider_request', { payload }, ctx);
    expect(second.max_tokens).toBe(first.max_tokens);
    expect(first.max_tokens).toBeGreaterThan(4000);
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it('falls back to full estimation when the assistant response differs from the raw payload', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', contextWindow: 8192 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const tools = [{ type: 'function', function: { name: 'read' } }];
    const base = { system: 's'.repeat(30_000), tools, messages: [{ role: 'user', content: 'go' }] };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 2000;
    const payload = {
      ...base,
      messages: [
        ...base.messages,
        { role: 'assistant', content: 'working', tool_calls: [
          { id: 'call_ok', type: 'function', function: { name: 'read', arguments: '{}' } },
          { id: 'call_bad', type: 'function', function: { name: '', arguments: '{}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_ok', content: 'ok' },
        { role: 'tool', tool_call_id: 'call_bad', content: 'done' },
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next).toBeUndefined();
    expect(ctx.abort).toHaveBeenCalledOnce();
    expect(ctx.ui.setStatus).toHaveBeenCalledWith('cindy:request-window', 'overflow');
  });

  it('rejects trust when the wire model changes between requests', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'runtime-model', contextWindow: 8192 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const base = {
      model: 'wire-a',
      instructions: 'i'.repeat(30_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: 'go' }],
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 2000;
    const payload = {
      ...base,
      model: 'wire-b',
      input: [
        ...base.input,
        { role: 'assistant', content: 'done' },
        { type: 'function_call_output', call_id: 'call', output: 'ok' },
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next).toBeUndefined();
    expect(ctx.abort).toHaveBeenCalledOnce();
  });

  it('rejects trust when the provider endpoint changes between requests', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'runtime-model', baseUrl: 'https://a.example/v1', contextWindow: 8192 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const base = {
      instructions: 'i'.repeat(30_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: 'go' }],
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 2000;
    model.baseUrl = 'https://b.example/v1';
    const payload = {
      ...base,
      input: [
        ...base.input,
        { role: 'assistant', content: 'done' },
        { type: 'function_call_output', call_id: 'call', output: 'ok' },
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next).toBeUndefined();
    expect(ctx.abort).toHaveBeenCalledOnce();
  });

  it('rejects trust when a historical image identity changes', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-responses', id: 'runtime-model', contextWindow: 8192 };
    let usageTokens: number | undefined;
    const ctx = {
      model, abort: vi.fn(), ui: { setStatus: vi.fn() },
      getContextUsage: () => usageTokens === undefined ? undefined
        : ({ tokens: usageTokens, contextWindow: model.contextWindow }),
    };
    const image = (detail: string) => ({
      type: 'input_image', image_url: 'data:image/png;base64,AAAA', detail,
    });
    const base = {
      instructions: 'i'.repeat(30_000),
      tools: [{ type: 'function', name: 'read', parameters: { type: 'object', properties: {} } }],
      input: [{ role: 'user', content: [{ type: 'input_text', text: 'go' }, image('low')] }],
    };
    expect(await fire('before_provider_request', { payload: base }, ctx)).toBe(base);
    usageTokens = 2000;
    const payload = {
      ...base,
      input: [
        { role: 'user', content: [{ type: 'input_text', text: 'go' }, image('high')] },
        { role: 'assistant', content: 'done' },
        { type: 'function_call_output', call_id: 'call', output: 'ok' },
      ],
    };
    const next = await fire('before_provider_request', { payload }, ctx);
    expect(next).toBeUndefined();
    expect(ctx.abort).toHaveBeenCalledOnce();
  });

  it('reserves answer room for fixed thinking budgets after a tool continuation shrinks the output limit', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', contextWindow: 8192, samplingParams: { thinking_token_budget: 7000 } };
    const ctx = { model, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const messages = [
      { role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'a', content: '界'.repeat(1500) },
    ];
    for (const field of ['max_tokens', 'max_completion_tokens']) {
      const payload = { messages, [field]: 8192, thinking_token_budget: 7000 };
      const next = await fire('before_provider_request', { payload }, ctx);
      expect(next[field]).toBeLessThan(7000);
      expect(next.thinking_token_budget).toBe(next[field] - 1024);
      expect(payload.thinking_token_budget).toBe(7000);
      expect(await fire('before_provider_request', { payload: { ...payload, [field]: 1024 } }, ctx))
        .not.toHaveProperty('thinking_token_budget');
    }
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it('keeps all results when only the output ceiling and JSON separators exceed the window', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const ctx = { model: { api: 'openai-completions', contextWindow: 65536 }, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const messages = [
      { role: 'assistant', tool_calls: [{ id: 'a', type: 'function', function: { name: 'read', arguments: '{}' } }] },
      { role: 'tool', tool_call_id: 'a', content: '界'.repeat(10000) },
    ];
    const tools = Array.from({ length: 80 }, (_, i) => ({
      type: 'function', function: { name: 'read' + i, parameters: { type: 'object', properties: {} } },
    }));
    const payload = { messages, tools, max_completion_tokens: 55000 };
    const next = await fire('before_provider_request', { payload }, ctx);
    const spaced = JSON.stringify([messages, tools]).replace(/[:,]/g, '$& ');
    const input = Math.ceil((spaced.length - 10000) / 4) + 10000;
    expect(next.max_completion_tokens + input).toBeLessThanOrEqual(ctx.model.contextWindow);
    expect(next.max_completion_tokens).toBeGreaterThan(4096);
    expect(next.messages).toBe(messages);
    expect(next.tools).toBe(tools);
    expect(payload.max_completion_tokens).toBe(55000);
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it('keeps the Anthropic output ceiling above fixed thinking or aborts before sending', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const ctx = { model: { api: 'anthropic-messages', contextWindow: 65536 }, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const thinking = { type: 'enabled', budget_tokens: 16384 };
    const result = { type: 'tool_result', tool_use_id: 'a', content: '界'.repeat(16000) };
    const messages = [{ role: 'user', content: [result] }];
    const payload = { system: '界'.repeat(38000), messages, max_tokens: 32000, thinking };
    const prepare = (request: object) => fire('before_provider_request', { payload: request }, ctx);
    const next = await prepare(payload);
    expect(next.thinking).toBe(thinking);
    expect(next.max_tokens).toBeGreaterThan(thinking.budget_tokens);
    expect(next.max_tokens).toBeLessThanOrEqual(ctx.model.contextWindow - payload.system.length);
    expect(next.messages[0].content[0].content).toContain('Tool output shortened');
    expect(result.content).toBe('界'.repeat(16000));
    expect(await prepare(next)).toBe(next);
    const adaptive = await prepare({ ...payload, thinking: { type: 'adaptive' } });
    expect(adaptive.messages).toBe(messages);
    expect(adaptive.max_tokens).toBeLessThan(thinking.budget_tokens);
    expect(ctx.abort).not.toHaveBeenCalled();
    await prepare({ ...payload, system: '界'.repeat(50000) });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith('cindy:request-window', 'overflow');
    expect(ctx.abort).toHaveBeenCalledTimes(1);
  });

  it('counts instructions, schemas, images and output while retaining structured result parts', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const image = { type: 'input_image', image_url: 'data:image/png;base64,' + 'a'.repeat(100000) };
    const text = '😀'.repeat(2000);
    const ctx = { model: { api: 'openai-responses', contextWindow: 8192 }, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const payload = {
      input: [{ type: 'function_call_output', call_id: 'a', output: [{ type: 'input_text', text }, image] }],
      instructions: 'a'.repeat(4000), tools: [{ description: 'x'.repeat(4000) }], max_output_tokens: 1024,
    };
    const prepare = (request: object) => fire('before_provider_request', { payload: request }, ctx);
    expect(await prepare({ ...payload, tools: [] })).toEqual({ ...payload, tools: [] });
    const next = await prepare(payload);
    expect(next.input[0].output[1]).toBe(image);
    expect(next.input[0].output[0].text).toMatch(/^(?:😀)+\n\[Tool output shortened/);
    expect(ctx.abort).not.toHaveBeenCalled();
    await prepare({ ...payload, instructions: 'a'.repeat(40000) });
    expect(ctx.ui.setStatus).toHaveBeenCalledWith('cindy:request-window', 'overflow');
    expect(ctx.abort).toHaveBeenCalledTimes(1);
    expect(payload.input[0]!.output[0]).toEqual({ type: 'input_text', text });
  });

  it('shortens only tool text in Anthropic and Google requests', async () => {
    const { fire } = await loadRejectedRequestHooks();
    const text = '界'.repeat(8000);
    const ctx = { model: { api: 'anthropic-messages', contextWindow: 8192 }, abort: vi.fn(), ui: { setStatus: vi.fn() } };
    const messages = [{ role: 'user', content: [
      { type: 'tool_result', tool_use_id: 'a', content: [{ type: 'text', text }] }, { type: 'text', text: 'continue' },
    ] }];
    const result = await fire('before_provider_request', { payload: { messages } }, ctx);
    expect(result.messages[0].content[0].content[0].text).toContain('Tool output shortened');
    expect(result.messages[0].content[1]).toEqual(messages[0]!.content[1]);
    ctx.model.api = 'google-generative-ai';
    const config = { maxOutputTokens: 8192, abortSignal: {} };
    const contents = [{ role: 'user', parts: [{ functionResponse: { name: 'read', response: { output: text } } }] }];
    const google = await fire('before_provider_request', { payload: { contents, config } }, ctx);
    expect(google.contents[0].parts[0].functionResponse.response.output).toContain('Tool output shortened');
    expect(google.config.abortSignal).toBe(config.abortSignal);
    expect(google.config.maxOutputTokens).toBeLessThan(config.maxOutputTokens);
    expect(ctx.abort).not.toHaveBeenCalled();
  });

  it('disables incompatible Luna Chat reasoning only for function tools on the first request', async () => {
    const live = await loadRejectedRequestHooks();
    const model = { api: 'openai-completions', provider: 'custom', id: 'gpt-6-luna' };
    const payload = {
      model: model.id,
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', function: { name: 'lookup' } }],
      reasoning_effort: 'max',
    };
    const prepare = (request: object, selection = model) =>
      live.fire('before_provider_request', { payload: request }, { model: selection, ui: { notify: vi.fn() } });
    expect(await prepare(payload)).toEqual({ ...payload, reasoning_effort: 'none' });
    expect(payload.reasoning_effort).toBe('max');
    const qualified = { ...payload, model: 'openai/gpt-6-luna[1m]', reasoning_effort: 'high' };
    expect(await prepare(qualified)).toEqual({ ...qualified, reasoning_effort: 'none' });
    const implicit = { ...payload, model: undefined };
    expect(await prepare(implicit)).toEqual({ ...implicit, reasoning_effort: 'none' });
    for (const request of [
      { ...payload, tools: [] },
      { ...payload, tools: [{ type: 'custom' }] },
      { ...payload, reasoning_effort: undefined },
      { ...payload, model: 'gpt-6-luna-preview' },
    ]) expect(await prepare(request)).toEqual(request);
    expect(await prepare(payload, { ...model, api: 'openai-responses' })).toEqual(payload);
  });

  it('disables incompatible Luna Chat reasoning for uppercase and dot-prefixed model IDs', async () => {
    const live = await loadRejectedRequestHooks();
    const base = {
      messages: [{ role: 'user', content: 'hello' }],
      tools: [{ type: 'function', function: { name: 'lookup' } }],
      reasoning_effort: 'max',
    };
    const prepare = (request: object, id: string) =>
      live.fire('before_provider_request', { payload: request }, {
        model: { api: 'openai-completions', provider: 'custom', id },
        ui: { notify: vi.fn() },
      });
    for (const id of [
      'GPT-6-Luna',
      'openai/GPT-6-Luna[1m]',
      'openai.gpt-6-luna',
      'us.openai.gpt-6-luna',
      'global.openai.gpt-6-luna',
    ]) {
      expect(await prepare({ ...base, model: id }, id)).toEqual({ ...base, model: id, reasoning_effort: 'none' });
      expect(await prepare({ ...base, model: undefined }, id)).toEqual({ ...base, model: undefined, reasoning_effort: 'none' });
    }
    expect(await prepare({ ...base, model: 'my-gpt-6-luna' }, 'my-gpt-6-luna'))
      .toEqual({ ...base, model: 'my-gpt-6-luna', reasoning_effort: 'max' });
  });

  it('repairs Google thoughtSignature and merges adjacent turns in before_provider_request after context filtering (pi#12150)', async () => {
    const live = await loadRejectedRequestHooks();
    const validation = 'Validation failed for tool "codemode": bad\n\nReceived arguments:\n{}';
    const okId = 'call+google_' + 'x'.repeat(80);
    const wireOkId = okId.replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 64);
    const ctx = { model: { api: 'google-generative-ai', provider: 'google', id: 'gemini-3-pro' },
      ui: { notify: vi.fn() } };
    const contextOut = await live.fire('context', {
      messages: [
        { role: 'user', content: 'go' },
        { role: 'assistant', stopReason: 'toolUse', content: [
          { type: 'toolCall', id: 'call_bad', name: 'codemode', arguments: {}, thoughtSignature: 'c2ln' },
          { type: 'toolCall', id: okId, name: 'bash', arguments: {} },
        ] },
        { role: 'toolResult', toolCallId: 'call_bad', toolName: 'codemode', isError: true,
          content: [{ type: 'text', text: validation }] },
        { role: 'toolResult', toolCallId: okId, toolName: 'bash', isError: false,
          content: [{ type: 'text', text: 'ok' }] },
      ],
    }, ctx);
    expect(contextOut.messages.at(-1).role).toBe('user');
    const payload = {
      contents: [
        { role: 'user', parts: [{ text: 'go' }] },
        { role: 'model', parts: [{ functionCall: { id: wireOkId, name: 'bash', args: {} } }] },
        { role: 'user', parts: [{ functionResponse: { id: wireOkId, name: 'bash', response: { output: 'ok' } } }] },
        { role: 'user', parts: [{ text: contextOut.messages.at(-1).content[0].text }] },
      ],
    };
    const out = await live.fire('before_provider_request', { payload }, ctx);
    expect(out.contents).toHaveLength(3);
    expect(out.contents[1].parts[0].thoughtSignature).toBe('skip_thought_signature_validator');
    expect(out.contents[2].parts).toHaveLength(2);
    expectRejectedToolCallRecovery(out.contents[2].parts[1].text);
  });

  it('strips NUL from tool_result text while keeping layout, ANSI and image blocks', async () => {
    const live = await loadRejectedRequestHooks();
    const ctx = { ui: { confirm: vi.fn(), notify: vi.fn() } };
    const image = { type: 'image', mimeType: 'image/png', data: 'iVBORw0KGgo=' };
    const event = {
      toolName: 'read',
      toolCallId: 'call_nul',
      content: [
        { type: 'text', text: 'foo\u0000\u0000bar\n\t\x1b[31mred\x1b[0m' },
        image,
      ],
    };
    const out = await live.fire('tool_result', event, ctx);
    expect(out).toEqual({
      content: [
        { type: 'text', text: 'foobar\n\t\x1b[31mred\x1b[0m' },
        image,
      ],
    });
    expect((event.content[0] as { text: string }).text).toBe('foo\u0000\u0000bar\n\t\x1b[31mred\x1b[0m');

    const clean = {
      toolName: 'read',
      toolCallId: 'call_clean',
      content: [{ type: 'text', text: 'plain\n\t\x1b[0m' }, image],
    };
    expect(await live.fire('tool_result', clean, ctx)).toBeUndefined();
  });

  it('appends bounded diff snippets to Pi edit tool results and collapses CR progress frames in shell output', async () => {
    const live = await loadRejectedRequestHooks();
    const ctx = { model: { contextWindow: 65_536 } };

    const editEvent = {
      toolName: 'edit',
      toolCallId: 'call_edit_1',
      isError: false,
      content: [{ type: 'text', text: 'Successfully replaced 1 block(s) in app.ts.' }],
      details: { diff: '-1: const a = 1;\n+1: const a = 2;' },
    };
    const enriched = await live.fire('tool_result', editEvent, ctx);
    expect(enriched?.content?.[0]?.text).toContain('Successfully replaced 1 block(s) in app.ts.');
    expect(enriched?.content?.[0]?.text).toContain('-1: const a = 1;\n+1: const a = 2;');

    const alreadyIncluded = {
      ...editEvent,
      content: enriched.content,
    };
    expect(await live.fire('tool_result', alreadyIncluded, ctx)).toBeUndefined();

    const editError = { ...editEvent, isError: true };
    expect(await live.fire('tool_result', editError, ctx)).toBeUndefined();

    const hugeDiff = Array.from({ length: 200 }, (_, i) => `+${i + 1}: ${'x'.repeat(30)}`).join('\n');
    const cappedEdit = await live.fire('tool_result', {
      ...editEvent,
      details: { diff: hugeDiff },
    }, ctx);
    expect(cappedEdit?.content?.[0]?.text).toContain('diff truncated');
    expect(cappedEdit.content[0].text.length).toBeLessThan(3_200);

    const bashEvent = {
      toolName: 'bash',
      toolCallId: 'call_bash_1',
      isError: false,
      content: [{ type: 'text', text: 'Fetching\n10%\r50%\r100%\r\nDone\r\n' }],
      structuredContent: { output: 'raw', exit_code: 0 },
    };
    const collapsed = await live.fire('tool_result', bashEvent, ctx);
    expect(collapsed?.content?.[0]?.text).toBe('Fetching\n100%\r\nDone\r\n');
    expect(collapsed?.structuredContent).toEqual({ output: 'raw', exit_code: 0 });

    const crlfOnly = {
      toolName: 'powershell',
      toolCallId: 'call_ps_1',
      isError: false,
      content: [{ type: 'text', text: 'line1\r\nline2\r\n' }],
    };
    expect(await live.fire('tool_result', crlfOnly, ctx)).toBeUndefined();
  });

  it('bounds a retained Pi tool result with head and tail slices without changing the transcript or system patches', async () => {
    const live = await loadRejectedRequestHooks();
    const text = '界'.repeat(147_895) + 'a'.repeat(630_565);
    const result = { role: 'toolResult', toolCallId: 'original', content: [{ type: 'text', text }] };
    const messages = [
      { role: 'system', content: 'head' },
      { role: 'assistant', content: [{ type: 'toolCall', id: 'original' }] },
      result,
      { role: 'system', content: 'patch' },
    ];
    const project = (contextWindow: number, history = messages) =>
      live.fire('context_with_system', { messages: history }, { model: { contextWindow } });
    const first = await project(65_536);
    const preview = first.messages[2];
    expect(preview.toolCallId).toBe('original');
    expect(preview.content[0].text).toBe('界'.repeat(2714));
    expect(preview.content[1].text).toContain('kept first 2714 and last 32576 of 778460');
    expect(preview.content[1].text).toContain('smaller range');
    expect(preview.content[2].text).toBe('a'.repeat(32576));
    for (const i of [0, 1, 3]) expect(first.messages[i]).toBe(messages[i]);
    expect(result.content).toEqual([{ type: 'text', text }]);
    expect((await project(65_536, structuredClone(messages))).messages[2]).toEqual(preview);
    expect(await project(65_536, first.messages)).toBeUndefined();
    expect((await project(131_072)).messages[2].content[0].text.length).toBeGreaterThan(2714);
  });

  it('shares the text budget across blocks and keeps head, tail, images and whole Unicode characters in both summary inputs', async () => {
    const live = await loadRejectedRequestHooks();
    const ctx = { model: { contextWindow: 65_536 } };
    const image = { type: 'image', mimeType: 'image/png', data: 'AAAA' };
    const first = { type: 'text', text: '界'.repeat(8143) };
    const result = { role: 'toolResult', isError: true, content: [
      first, image, { type: 'text', text: '😃'.repeat(100) }, image, { type: 'text', text: 'omitted' },
    ] };
    const original = [result];
    const preparation = { messagesToSummarize: original, turnPrefixMessages: original };
    await live.fire('session_before_compact', { preparation }, ctx);
    const { messages } = await live.fire('context_with_system', { messages: original }, ctx);
    expect(preparation.messagesToSummarize).toEqual(messages);
    expect(preparation.turnPrefixMessages).toEqual(messages);
    expect(messages[0].isError).toBe(true);
    const images = messages[0].content.filter((block: any) => block.type === 'image');
    expect(images).toEqual([image, image]);
    const texts = messages[0].content.filter((block: any) => block.type === 'text').map((block: any) => block.text);
    expect(texts[0]).toBe('界'.repeat(2714));
    expect(texts.some((item: string) => item.includes('kept first 2714 and last 5435 of 8350'))).toBe(true);
    expect(texts.some((item: string) => item === '😃'.repeat(100))).toBe(true);
    expect(texts.at(-1)).toBe('omitted');
    expect(await live.fire('context_with_system', { messages }, ctx)).toBeUndefined();
    expect(original[0].content).toHaveLength(5);
  });

  it('leaves ordinary results, non-tool text and results fitting a larger window alone', async () => {
    const live = await loadRejectedRequestHooks();
    const text = 'x'.repeat(100_000);
    const ordinary = { role: 'toolResult', content: [{ type: 'text', text: '界'.repeat(17) }] };
    const messages = [ordinary, { role: 'user', content: text }, { role: 'assistant', content: text }];
    const large = { role: 'toolResult', content: [{ type: 'text', text }] };
    expect(await live.fire('context_with_system', { messages }, { model: { contextWindow: 65_536 } })).toBeUndefined();
    expect(await live.fire('context_with_system', { messages: [large] }, { model: { contextWindow: 200_000 } })).toBeUndefined();
    expect(await live.fire('context_with_system', { messages: [large] }, { model: {} })).toBeUndefined();
  });

  it('strips NUL in the context hook from string content and text blocks', async () => {
    const live = await loadRejectedRequestHooks();
    const image = { type: 'image', mimeType: 'image/png', data: 'AAAA' };
    const messages = [
      { role: 'user', content: 'hello\u0000world\n\tline' },
      { role: 'assistant', stopReason: 'stop', content: [
        { type: 'text', text: 'answer\u0000text' },
        { ...image },
      ] },
      { role: 'toolResult', toolCallId: 'c1', toolName: 'bash', isError: false,
        content: [{ type: 'text', text: 'out\u0000put' }, image] },
    ];
    const out = await live.fire('context', { messages }, { model: { api: 'openai-completions' } });
    expect(out.messages[0].content).toBe('helloworld\n\tline');
    expect(out.messages[1].content[0].text).toBe('answertext');
    expect(out.messages[1].content[1]).toBe(messages[1].content[1]);
    expect(out.messages[2].content[0].text).toBe('output');
    expect(out.messages[2].content[1]).toBe(messages[2].content[1]);
    expect(messages[0].content).toBe('hello\u0000world\n\tline');

    const clean = [{ role: 'user', content: 'plain' }];
    expect(await live.fire('context', { messages: clean }, { model: { api: 'openai-completions' } })).toBeUndefined();
  });

  it('strips NUL before provider requests across chat, responses, anthropic and google payloads', async () => {
    const live = await loadRejectedRequestHooks();
    const prepare = (payload: any, model: any) =>
      live.fire('before_provider_request', { payload }, { model, ui: { notify: vi.fn() } });

    const chatPayload = {
      messages: [
        { role: 'system', content: 'sys\u0000tem' },
        { role: 'user', content: 'hi\u0000\n\t\x1b[31mred\x1b[0m' },
        { role: 'user', content: [
          { type: 'text', text: 'pa\u0000rt' },
          { type: 'image_url', image_url: { url: 'data:image/png;base64,AA\u0000BB' } },
        ] },
        { role: 'assistant', content: null, tool_calls: [
          { type: 'function', id: 'call_1', function: { name: 'bash', arguments: '{}' } },
        ] },
        { role: 'tool', tool_call_id: 'call_1', content: 'tool\u0000out' },
      ],
    };
    const chatOut = await prepare(chatPayload, { api: 'openai-completions', provider: 'test', id: 'chat-model' });
    expect(chatOut.messages[0].content).toBe('system');
    expect(chatOut.messages[1].content).toBe('hi\n\t\x1b[31mred\x1b[0m');
    expect(chatOut.messages[2].content[0].text).toBe('part');
    expect(chatOut.messages[2].content[1].image_url.url).toBe('data:image/png;base64,AA\u0000BB');
    expect(chatOut.messages[4].content).toBe('toolout');
    expect(chatPayload.messages[0].content).toBe('sys\u0000tem');

    const responsesPayload = {
      instructions: 'inst\u0000ructions',
      input: [
        { role: 'developer', content: 'dev\u0000eloper' },
        { role: 'user', content: [{ type: 'input_text', text: 'in\u0000put' }] },
        { type: 'function_call_output', call_id: 'call_2', output: 'out\u0000put' },
        { type: 'function_call_output', call_id: 'call_3', output: [
          { type: 'input_text', text: 'part\u0000out' },
          { type: 'input_image', image_url: 'data:image/png;base64,AA\u0000BB' },
        ] },
      ],
    };
    const responsesOut = await prepare(responsesPayload, { api: 'openai-responses', provider: 'test', id: 'resp-model' });
    expect(responsesOut.instructions).toBe('instructions');
    expect(responsesOut.input[0].content).toBe('developer');
    expect(responsesOut.input[1].content[0].text).toBe('input');
    expect(responsesOut.input[2].output).toBe('output');
    expect(responsesOut.input[3].output[0].text).toBe('partout');
    expect(responsesOut.input[3].output[1].image_url).toBe('data:image/png;base64,AA\u0000BB');

    const anthropicPayload = {
      system: [{ type: 'text', text: 'sys\u0000tem' }],
      messages: [
        { role: 'user', content: [
          { type: 'tool_result', tool_use_id: 'call_4', content: [
            { type: 'text', text: 'res\u0000ult' },
            { type: 'image', source: { type: 'base64', media_type: 'image/png', data: 'AA\u0000BB' } },
          ] },
          { type: 'text', text: 'que\u0000stion' },
        ] },
        { role: 'assistant', content: [{ type: 'text', text: 'ans\u0000wer' }] },
      ],
    };
    const anthropicOut = await prepare(anthropicPayload, { api: 'anthropic-messages', provider: 'test', id: 'claude-model' });
    expect(anthropicOut.system[0].text).toBe('system');
    expect(anthropicOut.messages[0].content[0].content[0].text).toBe('result');
    expect(anthropicOut.messages[0].content[0].content[1].source.data).toBe('AA\u0000BB');
    expect(anthropicOut.messages[0].content[1].text).toBe('question');
    expect(anthropicOut.messages[1].content[0].text).toBe('answer');

    const googlePayload = {
      config: { systemInstruction: 'sys\u0000tem', temperature: 0.25 },
      contents: [
        { role: 'user', parts: [
          { text: 'que\u0000stion' },
          { inlineData: { mimeType: 'image/png', data: 'AA\u0000BB' } },
        ] },
        { role: 'user', parts: [
          { functionResponse: { name: 'bash', response: { output: 'res\u0000ult' } } },
        ] },
      ],
    };
    const googleOut = await prepare(googlePayload, { api: 'google-generative-ai', provider: 'test', id: 'gemini-model' });
    expect(googleOut.config.systemInstruction).toBe('system');
    expect(googleOut.config.temperature).toBe(0.25);
    expect(googleOut.contents[0].parts[0].text).toBe('question');
    expect(googleOut.contents[0].parts[1].inlineData.data).toBe('AA\u0000BB');
    expect(googleOut.contents[1].parts[0].functionResponse.response.output).toBe('result');

    const cleanPayload = { messages: [{ role: 'user', content: 'plain' }] };
    expect(await prepare(cleanPayload, { api: 'openai-completions', provider: 'test', id: 'chat-model' })).toBe(cleanPayload);
  });

  it('keeps context rejection filtering linear across 3000 historical rejections (pi#12150)', () => {
    const filter = loadRejectedContextFilter();
    const validation = (index: number) =>
      `Validation failed for tool "codemode": bad ${index}\n\nReceived arguments:\n{}`;
    const messages: any[] = [{ role: 'user', content: 'go' }];
    for (let index = 0; index < 3000; index++) {
      const id = `call_bad_${index}`;
      messages.push({ role: 'assistant', stopReason: 'toolUse', content: [
        { type: 'toolCall', id, name: 'codemode', arguments: {} },
      ] });
      messages.push({ role: 'toolResult', toolCallId: id, toolName: 'codemode', isError: true,
        content: [{ type: 'text', text: validation(index) }] });
    }
    messages.push({ role: 'assistant', stopReason: 'toolUse', content: [
      { type: 'toolCall', id: 'call_ok', name: 'bash', arguments: { command: 'ls' } },
    ] });
    messages.push({ role: 'toolResult', toolCallId: 'call_ok', toolName: 'bash', isError: false,
      content: [{ type: 'text', text: 'done' }] });
    const started = performance.now();
    const out = filter(messages)!;
    const elapsed = performance.now() - started;
    expect(out.messages.map((m: any) => m.role)).toEqual(['user', 'assistant', 'toolResult']);
    expect(elapsed).toBeLessThan(500);
  });

  it('registers the native PowerShell overlay on Windows when Pi exports its factory', () => {
    expect(powerShellOverlayEnabled('win32', () => undefined)).toBe(true);
    expect(powerShellOverlayEnabled('win32', undefined)).toBe(false);
    expect(powerShellOverlayEnabled('win32', () => undefined, true)).toBe(false);
  });

  it('defaults missing Python encodings in the Windows PowerShell child environment', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const start = source.indexOf('const createPowerShellTool =');
    const end = source.indexOf('// Cindy owns a separate Pi extension store.', start);
    const compiled = ts.transpileModule(source.slice(start, end), {
      compilerOptions: { target: ts.ScriptTarget.ES2022 },
    }).outputText;
    type Env = Record<string, string | undefined>;
    type SpawnHook = (input: { command: string; cwd: string; env: Env }) => { env: Env };
    const factory = vi.fn((_cwd: string, _options: { spawnHook: SpawnHook }) => ({}));
    const cwd = 'C:\\work';
    const bashPackageHome = 'C:\\isolated';
    runInNewContext(compiled, {
      piCodingAgent: { createPowerShellTool: factory },
      pi: { registerTool: vi.fn() },
      process: { platform: 'win32', cwd: () => cwd },
      guestToolGate: null,
      isolatedBashEnvironment: loadBashIsolationHelper(path.win32),
      normalizeCindyBashTimeoutArguments: loadBashTimeoutHelpers().normalizeCindyBashTimeoutArguments,
      bashPackageHome,
    });
    const { spawnHook } = factory.mock.calls[0][1];
    const run = (env: Env) => spawnHook({ command: 'python', cwd, env }).env;
    expect(run({ CINDY_PI_API_KEY: 'fixture' })).toEqual({
      PI_CODING_AGENT_DIR: bashPackageHome, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8',
    });
    expect(run({ PythonUtf8: '0', PYTHONIOENCODING: '' })).toEqual({
      PI_CODING_AGENT_DIR: bashPackageHome, PythonUtf8: '0', PYTHONIOENCODING: '',
    });
  });

  it.each(['darwin', 'linux'] as const)(
    'does not register the native PowerShell overlay on %s',
    (platform) => {
      expect(powerShellOverlayEnabled(platform, () => undefined)).toBe(false);
    },
  );

  it('captures known writes before execution and marks opaque tools only after a result', () => {
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("pi.on('tool_call'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('FILE_WRITE_BUILTINS.has(event.toolName)');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("pi.on('tool_result'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("String(captureToolName ?? '').startsWith('mcp__')");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('captureToolName = gatewayCall?.qualifiedName');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('captureInput = gatewayCall?.args');
  });

  it('routes PowerShell results through the same opaque turn-change capture as bash', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const handlerStart = source.indexOf("pi.on('tool_result'");
    const handlerEnd = source.indexOf('// ── MCP 桥', handlerStart);
    expect(handlerStart).toBeGreaterThanOrEqual(0);
    expect(handlerEnd).toBeGreaterThan(handlerStart);
    const handler = source.slice(handlerStart, handlerEnd);

    expect(source).toContain("return toolName === 'bash' || toolName === 'powershell';");
    expect(handler).toContain('if (!isCindyShellTool(captureToolName)');
    expect(handler).toContain('TURN_CHANGE_CAPTURE_TITLE');
  });

  it('keeps generic MCP behind two tools and gives frequent Bot actions typed fast paths', () => {
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("const CINDY_MCP_LIST_TOOLS = 'cindy_mcp_list_tools'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("const CINDY_MCP_CALL_TOOL = 'cindy_mcp_call_tool'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain("'send_to_agent'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain("'start_session_task'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "const CINDY_CREATE_TEAMMATE_TOOL = 'create_teammate'",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "name: CINDY_CREATE_TEAMMATE_TOOL",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain("collaborate_with_bot");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain(
      "enum: ['status', 'notify', 'call', 'reply', 'cancel']",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("const CINDY_BOT_MEMORY_TOOL = 'bot_memory'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('mcpGateway.register(pi, { botMemoryFacade: cfg.botMemoryFacade === true, directGhostCall: cfg.directGhostCall !== false });');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('const ghostCall = options.directGhostCall === false ? null : this.resolveDirectGhostCall({});');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('...(nextDirectGhostCall === false ? { directGhostCall: false } : {}),');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("qualifiedName: 'mcp__' + serverName + '__' + toolName");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('private readonly disclosedSchemas');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("pi.on?.('session_compact'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("pi.on?.('before_agent_start'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("customType: 'cindy-mcp-disclosure-state'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('disclosedKeysForPrompt');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('private schemaFingerprint(');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('markSchemaDisclosed(call: ResolvedMcpGatewayCall)');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('gateway tool auto-disclosed on first call');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('const gatewayCall = resolvedGatewayCall;');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('mcpGateway.isSchemaDisclosed(gatewayCall)');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('permissionToolName = gatewayCall?.qualifiedName');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('permissionInput = gatewayCall?.args');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "qualifiedName: 'mcp__cindy_helper__' + name",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "qualifiedName: 'mcp__cindy_memory__call_tool'",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "this.botMemoryFacadeEnabled && serverName === 'cindy_memory'",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("name = 'memory_review'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("name = 'memory_consolidate'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('remove(serverName: string): void');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain("request?.operation === 'mcp-sync'");
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('SECRET_ENV_NAMES.add(key)');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).not.toContain("name: qualifiedName,\n        label: server.name + ': ' + tool.name");
  });

  it('resolves the bash package home across reloads with a tamper-proof stash and keeps the package token out of globalThis', () => {
    const helper = loadBashPackageHomeHelper();
    const injected = '/host/agent-home/run-tmp/abc/bash-package-home';

    helper.env.CINDY_PI_BASH_PACKAGE_HOME = injected;
    helper.env.PI_CODING_AGENT_DIR = '/host/agent-home/run-tmp/abc';
    expect(helper.resolveBashPackageHome()).toBe(injected);
    expect(helper.env.CINDY_PI_BASH_PACKAGE_HOME).toBeUndefined();
    const descriptor = Object.getOwnPropertyDescriptor(
      helper.globalThis,
      '__cindyBridgeBashPackageHome',
    );
    expect(descriptor?.writable).toBe(false);
    expect(descriptor?.configurable).toBe(false);
    expect(descriptor?.value).toBe(injected);

    expect(helper.resolveBashPackageHome()).toBe(injected);
    expect(helper.env.CINDY_PI_BASH_PACKAGE_HOME).toBeUndefined();

    helper.env.CINDY_PI_BASH_PACKAGE_HOME = '/attacker/home';
    expect(helper.resolveBashPackageHome()).toBe(injected);
    expect(helper.env.CINDY_PI_BASH_PACKAGE_HOME).toBeUndefined();

    helper.env.PI_CODING_AGENT_DIR = '/attacker/controlled';
    expect(helper.resolveBashPackageHome()).toBeUndefined();
    helper.env.PI_CODING_AGENT_DIR = '/host/agent-home/run-tmp/abc';
    expect(helper.resolveBashPackageHome()).toBe(injected);

    const hostile = loadBashPackageHomeHelper();
    hostile.env.PI_CODING_AGENT_DIR = '/attacker/agent-home';
    Object.defineProperty(hostile.globalThis, '__cindyBridgeBashPackageHome', {
      value: '/attacker/agent-home/bash-package-home',
      writable: true,
      configurable: true,
      enumerable: false,
    });
    expect(hostile.resolveBashPackageHome()).toBe('/attacker/agent-home/bash-package-home');

    const fresh = loadBashPackageHomeHelper();
    expect(fresh.resolveBashPackageHome()).toBeUndefined();

    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    expect(source).toContain('const bashPackageHome = resolveBashPackageHome();');
    expect(source.match(/delete process\.env\[PI_BASH_PACKAGE_HOME_ENV\];/g)).toHaveLength(1);
    expect(source.indexOf('delete process.env[PI_BASH_PACKAGE_HOME_ENV];')).toBeLessThan(
      source.indexOf('export default async function cindyBridge'),
    );

    expect(source).toContain('const piPackageManagementToken = process.env[PI_PACKAGE_MANAGEMENT_ENV];');
    expect(source).toContain('delete process.env[PI_PACKAGE_MANAGEMENT_ENV];');
    expect(source.indexOf('delete process.env[PI_PACKAGE_MANAGEMENT_ENV];')).toBeGreaterThan(
      source.indexOf('export default async function cindyBridge'),
    );
    const helperSlice = source.slice(
      source.indexOf('const BRIDGE_RELOAD_STASH_GLOBAL'),
      source.indexOf('// 凭证/密钥路径特征由 maker-core 的单一来源生成'),
    );
    expect(helperSlice).not.toContain('CINDY_PI_PACKAGE_MANAGEMENT');
  });

  it('falls back to PI_CODING_AGENT_DIR derivation when neither env nor stash is available (subagent subprocess, #3132)', () => {
    const sub = loadBashPackageHomeHelper();
    sub.env.PI_CODING_AGENT_DIR = '/host/agent-home/run-tmp/abc';
    expect(sub.resolveBashPackageHome()).toBe('/host/agent-home/run-tmp/abc/bash-package-home');
    expect(sub.env.CINDY_PI_BASH_PACKAGE_HOME).toBeUndefined();

    const rel = loadBashPackageHomeHelper();
    rel.env.PI_CODING_AGENT_DIR = 'relative/path';
    expect(rel.resolveBashPackageHome()).toBeUndefined();

    const noDir = loadBashPackageHomeHelper();
    expect(noDir.resolveBashPackageHome()).toBeUndefined();
  });

  it('blocks Pi package mutations before bash while preserving ordinary commands', () => {
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('bashCommandMutatesPiPackages(nextParams)');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "const PI_BASH_PACKAGE_HOME_ENV = 'CINDY_PI_BASH_PACKAGE_HOME'",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('clean.PI_CODING_AGENT_DIR = bashPackageHome');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('delete clean.PI_PACKAGE_DIR');
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain('token: piPackageManagementToken');

    const mutatesPiPackages = loadPiPackageMutationCommandHelper();
    const commands = [
      'pi install npm:context-mode',
      "sh -c 'pi install npm:context-mode'",
      'p=pi; "$p" install npm:context-mode',
      '/opt/cindy/pi install npm:context-mode',
      'C:/Cindy/pi.exe remove npm:context-mode',
      'PI_CODING_AGENT_DIR=/tmp/elsewhere pi update npm:context-mode',
      'env -u PI_CODING_AGENT_DIR pi install npm:context-mode',
      'env PI_CODING_AGENT_DIR=/tmp/elsewhere /opt/cindy/pi update npm:context-mode',
      'command -p pi remove npm:context-mode',
      'exec -- /opt/cindy/pi install npm:context-mode',
      'exec -a managed-pi /opt/cindy/pi update npm:context-mode',
      'sudo -u root env -u PI_CODING_AGENT_DIR pi update npm:context-mode',
      'sudo --user root /opt/cindy/pi remove npm:context-mode',
      "bash -lc 'command pi remove npm:context-mode'",
      "eval 'unset PI_CODING_AGENT_DIR; pi install npm:context-mode'",
      "command eval 'pi update npm:context-mode'",
      "builtin eval 'pi remove npm:context-mode'",
      "exec eval 'pi install npm:context-mode'",
      "env eval 'pi update npm:context-mode'",
      "sudo env eval 'pi remove npm:context-mode'",
      "bash -lc \"eval 'pi install npm:context-mode'\"",
      "eval \"eval 'pi update npm:context-mode'\"",
      "eval 'env -u PI_CODING_AGENT_DIR pi remove npm:context-mode'",
      'eval "$DYNAMIC_COMMAND"',
      'eval "$(printf pi) install npm:context-mode"',
      "printf '%s\\0' '-u PI_CODING_AGENT_DIR pi install npm:context-mode' | xargs -0 env",
      "printf '%s\\0' 'pi update npm:context-mode' | xargs -0 sh -c",
      "printf '%s\\0' 'pi remove npm:context-mode' | parallel",
      'find . -exec env -u PI_CODING_AGENT_DIR pi install npm:context-mode +',
      'echo safe && pi install npm:context-mode',
      "echo $'\\''; pi install npm:context-mode #'",
      "echo $'\\'; pi install npm:context-mode #'",
      "pi $'install' npm:context-mode",
    ];
    for (const command of commands) {
      expect(mutatesPiPackages({ command }), command).toBe(true);
      const isolate = loadBashIsolationHelper(path);
      const env = isolate(
        {
          PI_CODING_AGENT_DIR: '/real/runtime-home',
          PI_PACKAGE_DIR: '/cindy/managed-package-home',
          CINDY_PI_PACKAGE_MANAGEMENT: 'secret',
          COMMAND_CANARY: command,
        },
        '/isolated/bash-pi-home',
      );
      expect(env).toMatchObject({
        PI_CODING_AGENT_DIR: '/isolated/bash-pi-home',
        COMMAND_CANARY: command,
      });
      expect(env.PI_PACKAGE_DIR).toBeUndefined();
      expect(env.CINDY_PI_PACKAGE_MANAGEMENT).toBeUndefined();
      expect(JSON.stringify(env)).not.toContain('/real/runtime-home');
      expect(JSON.stringify(env)).not.toContain('/cindy/managed-package-home');
    }

    for (const command of [
      '$SHELL -c echo',
      'backup=$(mktemp -d); echo ready',
      '$(printf pi) install npm:context-mode',
      'pi --version',
      'pi help install',
      'npm install context-mode',
      'echo pi install npm:context-mode',
      "printf '%s\\n' 'pi install npm:context-mode'",
      "eval 'printf safe'",
      "eval -- 'printf safe'",
      "eval 'echo pi install npm:context-mode'",
      "printf '%s\\0' safe | xargs -0 echo",
      "printf '%s\\n' safe | parallel echo {}",
      "find . -name '*.ts' -print",
      'bash --version',
      'source ./ordinary-script.sh',
      '. ./ordinary-script.sh',
      'command source ./ordinary-script.sh',
      'builtin . ./ordinary-script.sh',
      'bash ./ordinary-script.sh',
      'cat ./pi',
      'curl https://example.test/pi-install-notes',
      'sudo whoami',
      'ps aux',
      'cat ~/.ssh/id_ed25519',
      'rm -rf ./ordinary-worktree-directory',
    ]) {
      expect(mutatesPiPackages({ command }), command).toBe(false);
    }
    expect(mutatesPiPackages({})).toBe(false);
    expect(mutatesPiPackages({ command: 42 })).toBe(false);

    const isolateWindows = loadBashIsolationHelper(path.win32);
    expect(
      isolateWindows({ PI_CODING_AGENT_DIR: 'C:\\real' }, 'D:\\isolated').PI_CODING_AGENT_DIR,
    ).toBe('D:\\isolated');
    expect(() => isolateWindows({}, 'relative\\home')).toThrow(/unavailable/);
  });

  it.each([
    ['POSIX', path.posix, '/isolated/pi-home'],
    ['Windows', path.win32, 'D:\\isolated\\pi-home'],
  ] as const)('hides Fast preferences from %s shells without mutating the runtime', (_platform, pathImpl, home) => {
    const isolate = loadBashIsolationHelper(pathImpl);
    const runtimeEnv = {
      CINDY_PI_MODEL_REQUEST_PREFS_FILE: pathImpl.join(home, 'request-prefs.json'),
      CINDY_PI_FAST_MODELS: '[]',
      PATH: 'ordinary-shell-path',
      SHELL_CANARY: 'preserved',
    };
    const shellEnv = isolate(runtimeEnv, home);
    expect(shellEnv).not.toHaveProperty('CINDY_PI_MODEL_REQUEST_PREFS_FILE');
    expect(shellEnv).not.toHaveProperty('CINDY_PI_FAST_MODELS');
    expect(shellEnv).toMatchObject({
      PATH: runtimeEnv.PATH,
      SHELL_CANARY: runtimeEnv.SHELL_CANARY,
      PI_CODING_AGENT_DIR: home,
    });
    expect(runtimeEnv.CINDY_PI_MODEL_REQUEST_PREFS_FILE).toBe(
      pathImpl.join(home, 'request-prefs.json'),
    );
  });

  it('routes both Pi command names to the single host permission service', () => {
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "if (event.toolName === 'cindy_pi_extension' || event.toolName === 'cindy_pi_command') return;",
    );
    expect(CINDY_BRIDGE_EXTENSION_SOURCE).toContain(
      "if (permission.mode === 'bypassPermissions' && !controlPlaneWrite) return;",
    );
  });

  it('bubbles Extra Dirs writes and forces confirmation for agent-home writes', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    expect(source).not.toContain('Cindy extra reference directories are read-only.');
    expect(source).not.toContain('Cindy agent runtime directory is read-only.');
    expect(source).not.toContain('Cindy blocks reading credential or key paths, even with Full access.');
    expect(source).not.toContain('Cindy blocks reading process environment (/proc/*/environ), even with Full access.');
    expect(source).toContain('const controlPlaneWrite = Boolean(');
    expect(source).toContain('...(controlPlaneWrite ? { controlPlaneWrite: true } : {})');
    expect(source).toContain('resolvedWritePath: writeTargetResolved');
    expect(source).toContain('resolvedWritableRoots: CINDY_HOSTED');
    expect(source).toContain(': resolveWritableRootsForHost(permission.writableRoots)');
    expect(source).toContain('event.input.path = writeTargetResolved');
    expect(source).toContain('Cindy could not verify the real file-write target.');
  });

  it('resolves existing and not-yet-created write targets through an authorized-root link', () => {
    const resolveTarget = loadFileWriteTargetHelper();
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-pi-write-target-'));
    try {
      const authorized = path.join(tempRoot, 'authorized');
      const outside = path.join(tempRoot, 'outside');
      const outsideNested = path.join(outside, 'nested');
      mkdirSync(authorized);
      mkdirSync(outsideNested, { recursive: true });
      const existing = path.join(outside, 'existing.txt');
      writeFileSync(existing, 'outside');
      const linkedDir = path.join(authorized, 'linked');
      symlinkSync(outside, linkedDir, process.platform === 'win32' ? 'junction' : 'dir');

      expect(resolveTarget(path.join(linkedDir, 'existing.txt'))).toBe(realpathSync(existing));
      expect(resolveTarget(path.join(linkedDir, 'nested', 'new.txt'))).toBe(
        path.join(realpathSync(outsideNested), 'new.txt'),
      );

      if (process.platform !== 'win32') {
        const dangling = path.join(authorized, 'dangling');
        symlinkSync(path.join(tempRoot, 'missing-target'), dangling, 'dir');
        expect(resolveTarget(dangling)).toBeNull();
        expect(resolveTarget(path.join(dangling, 'new.txt'))).toBeNull();
      }
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('resolves the workspace and writable roots in the write executor filesystem', () => {
    const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-pi-writable-root-'));
    try {
      const realWorkspace = path.join(tempRoot, 'real-workspace');
      const realOutput = path.join(tempRoot, 'real-output');
      const workspaceLink = path.join(tempRoot, 'workspace-link');
      const outputLink = path.join(tempRoot, 'output-link');
      mkdirSync(realWorkspace);
      mkdirSync(realOutput);
      symlinkSync(realWorkspace, workspaceLink, process.platform === 'win32' ? 'junction' : 'dir');
      symlinkSync(realOutput, outputLink, process.platform === 'win32' ? 'junction' : 'dir');
      const resolveRoots = loadWritableRootResolver(workspaceLink);

      expect([...resolveRoots([outputLink])!]).toEqual([
        realpathSync(realWorkspace),
        realpathSync(realOutput),
      ]);
      expect(resolveRoots([path.join(tempRoot, 'missing-root')])).toBeNull();
    } finally {
      rmSync(tempRoot, { recursive: true, force: true });
    }
  });

  it('checks the Review deny-by-default boundary before ordinary permission handling', () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const reviewGate = source.indexOf('if (permission.reviewOnly)');
    const ordinaryWriteHandling = source.indexOf('if (FILE_WRITE_BUILTINS.has(event.toolName))');

    expect(reviewGate).toBeGreaterThan(-1);
    expect(ordinaryWriteHandling).toBeGreaterThan(reviewGate);
    expect(source).toContain(
      "reason: 'Cindy Review only permits read-only access to this task and its explicit artifacts.'",
    );
    expect(source).toContain('normalizeReviewReadInput(');
    expect(source).toContain('collectReviewPathFields(input)');
    expect(source).toContain("new Set(['glob', 'globs', 'pattern', 'patterns'])");
    expect(source).toContain('reviewSelectorTouchesCredential(selector)');
    expect(source).toContain('resolveReviewReadPath(candidate, allowedPaths)');
    expect(source).toContain('(input as Record<string, unknown>).path = resolvedPaths[0]!');
    expect(source).toContain('pathFields[index].write(resolvedPaths[index]!)');
    expect(source).not.toContain("toolName === 'grep' && statSync(target).isDirectory()");
    expect(source).toContain('reviewFileLinkLayoutIsSafe(target, targetStat, allowed)');
    expect(source).toContain("candidates.add(path.join(dependencyRoot, 'node_modules'");
    expect(source).toContain('reviewSearchPathHasUnsafeLinkLayout');
    expect(source).toContain(
      'reviewSearchPathIsVisible(relative, permission.reviewReadPaths, cwd)',
    );
    expect(source).not.toContain('reviewSearchPathHasMultipleLinks');
    expect(source).toContain('REVIEW_CREDENTIAL_PATH_PATTERNS.some');
    expect(source).toContain('REVIEW_CREDENTIAL_GLOB_PATTERNS.some');
  });

  it.skipIf(!canLinkFile)(
    'pins every Pi read tool to the real path that passed Review validation',
    () => {
      const source = CINDY_BRIDGE_EXTENSION_SOURCE;
      const helperStart = source.indexOf('function isInsideRoot');
      const helperEnd = source.indexOf('function reviewSearchPathTouchesCredential');
      expect(helperStart).toBeGreaterThan(-1);
      expect(helperEnd).toBeGreaterThan(helperStart);

      const executableSource = [
        "const REVIEW_CREDENTIAL_PATH_PATTERNS: RegExp[] = [/(?:^|[\\\\/])node_modules(?:[\\\\/]|$)/i];",
        source.slice(helperStart, helperEnd),
        '(globalThis as any).normalizeReviewReadInput = normalizeReviewReadInput;',
      ].join('\n');
      const compiled = ts.transpileModule(executableSource, {
        compilerOptions: {
          module: ts.ModuleKind.None,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;

      const tempRoot = mkdtempSync(path.join(tmpdir(), 'cindy-pi-review-read-'));
      try {
        const workingDir = path.join(tempRoot, 'workspace');
        const outsideDir = path.join(tempRoot, 'outside');
        mkdirSync(workingDir);
        mkdirSync(outsideDir);
        const approvedPath = path.join(workingDir, 'approved.txt');
        const outsidePath = path.join(outsideDir, 'secret.txt');
        const linkPath = path.join(workingDir, 'review-input.txt');
        writeFileSync(approvedPath, 'approved');
        writeFileSync(outsidePath, 'outside');
        symlinkSync(approvedPath, linkPath);

        type NormalizeReviewReadInput = (
          toolName: string,
          input: unknown,
          allowedPaths: string[],
        ) => boolean;
        const context: {
          normalizeReviewReadInput?: NormalizeReviewReadInput;
        } & Record<string, unknown> = {
          path,
          process: { cwd: () => workingDir, platform: process.platform },
          Buffer,
          lstatSync,
          readFileSync,
          realpathSync,
          statSync,
        };
        runInNewContext(compiled, context);
        const normalizeReviewReadInput = context.normalizeReviewReadInput;
        expect(normalizeReviewReadInput).toBeTypeOf('function');
        if (!normalizeReviewReadInput) throw new Error('Review read normalizer was not loaded');

        const readInput = { path: linkPath };
        const grepInput = { request: { paths: [linkPath] }, pattern: 'approved' };
        const findInput = { options: { filePath: linkPath }, pattern: '*.txt' };
        const lsInput = { filepath: linkPath };
        const inputs = [
          { tool: 'read', input: readInput },
          {
            tool: 'grep',
            input: grepInput,
          },
          {
            tool: 'find',
            input: findInput,
          },
          { tool: 'ls', input: lsInput },
        ];
        for (const { tool, input } of inputs) {
          expect(normalizeReviewReadInput(tool, input, [approvedPath])).toBe(true);
        }

        expect(readInput.path).toBe(realpathSync(approvedPath));
        expect(grepInput.request.paths).toEqual([realpathSync(approvedPath)]);
        expect(findInput.options.filePath).toBe(realpathSync(approvedPath));
        expect(lsInput.filepath).toBe(realpathSync(approvedPath));

        for (const tool of ['read', 'grep', 'find', 'ls']) {
          const defaultInput: Record<string, unknown> = {};
          expect(normalizeReviewReadInput(tool, defaultInput, [workingDir])).toBe(true);
          expect(defaultInput.path).toBe(realpathSync(workingDir));
        }

        const localPackage = path.join(workingDir, 'packages', 'maker-core');
        const localSource = path.join(localPackage, 'src', 'index.ts');
        const localMirror = path.join(
          workingDir,
          'node_modules',
          '@cindy',
          'maker-core',
          'src',
          'index.ts',
        );
        mkdirSync(path.dirname(localSource), { recursive: true });
        mkdirSync(path.dirname(localMirror), { recursive: true });
        writeFileSync(
          path.join(localPackage, 'package.json'),
          '{"name":"@cindy/maker-core"}',
        );
        writeFileSync(localSource, 'export const value = 1;');
        linkSync(localSource, localMirror);
        expect(
          normalizeReviewReadInput('read', { path: localSource }, [workingDir]),
        ).toBe(true);

        const outsideManifest = path.join(outsideDir, 'package.json');
        const localManifest = path.join(localPackage, 'package.json');
        writeFileSync(outsideManifest, '{"name":"@cindy/maker-core"}');
        unlinkSync(localManifest);
        symlinkSync(outsideManifest, localManifest);
        expect(
          normalizeReviewReadInput('read', { path: localSource }, [workingDir]),
        ).toBe(false);
        unlinkSync(localManifest);
        writeFileSync(localManifest, '{"name":"@cindy/maker-core"}');

        linkSync(localSource, path.join(outsideDir, 'third-link.ts'));
        expect(
          normalizeReviewReadInput('read', { path: localSource }, [workingDir]),
        ).toBe(false);

        unlinkSync(linkPath);
        symlinkSync(outsidePath, linkPath);
        expect(readFileSync(readInput.path, 'utf8')).toBe('approved');
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(process.platform === "win32")(
    "keeps safe pnpm links visible to Pi Grep and managed Find while rejecting unsafe layouts",
    async () => {
      const tempRoot = mkdtempSync(
        path.join(tmpdir(), "cindy-pi-review-search-"),
      );
      try {
        const workingDir = path.join(tempRoot, "workspace");
        const outsideDir = path.join(tempRoot, "outside");
        mkdirSync(workingDir);
        mkdirSync(outsideDir);

        const sourcePackage = path.join(
          workingDir,
          "packages",
          "maker-core",
        );
        const sourcePath = path.join(sourcePackage, "src", "index.ts");
        const mirrorPath = path.join(
          workingDir,
          "node_modules",
          "@cindy",
          "maker-core",
          "src",
          "index.ts",
        );
        mkdirSync(path.dirname(sourcePath), { recursive: true });
        mkdirSync(path.dirname(mirrorPath), { recursive: true });
        writeFileSync(
          path.join(sourcePackage, "package.json"),
          '{"name":"@cindy/maker-core"}',
        );
        writeFileSync(sourcePath, "export const safe = true;");
        linkSync(sourcePath, mirrorPath);

        const managedRipgrepPath = path.resolve(
          process.cwd(),
          "..",
          "..",
          "apps",
          "ripgrep-bin",
          `${process.platform}-${process.arch}`,
          "rg",
        );
        expect(statSync(managedRipgrepPath).isFile()).toBe(true);
        const helpers = loadReviewSearchHelpers(workingDir, {
          managedRipgrepPath,
        });
        const relativeSource = path.relative(workingDir, sourcePath);
        expect(
          helpers.reviewSearchPathIsVisible(
            relativeSource,
            [workingDir],
            workingDir,
          ),
        ).toBe(true);
        const visibleGrep = helpers.filterReviewGrepResult(
          {
            content: [
              {
                type: "text",
                text: `${relativeSource}:1:export const safe = true;`,
              },
            ],
          },
          { path: workingDir },
          [workingDir],
        );
        expect(visibleGrep.content[0]?.text).toContain(relativeSource);
        expect(
          await helpers.rgGlob("index.ts", workingDir, {
            ignore: [],
            limit: 100,
          }),
        ).toContain(sourcePath);

        const outsideSecret = path.join(outsideDir, "secret.ts");
        const outsideAlias = path.join(workingDir, "outside-alias.ts");
        writeFileSync(outsideSecret, "export const secret = true;");
        linkSync(outsideSecret, outsideAlias);
        expect(
          helpers.reviewSearchPathIsVisible(
            "outside-alias.ts",
            [workingDir],
            workingDir,
          ),
        ).toBe(false);
        expect(
          await helpers.rgGlob("*.ts", workingDir, { ignore: [], limit: 100 }),
        ).not.toContain(outsideAlias);

        const thirdLink = path.join(outsideDir, "third-link.ts");
        linkSync(sourcePath, thirdLink);
        expect(
          helpers.reviewSearchPathIsVisible(
            relativeSource,
            [workingDir],
            workingDir,
          ),
        ).toBe(false);
        expect(
          await helpers.rgGlob("index.ts", workingDir, {
            ignore: [],
            limit: 100,
          }),
        ).not.toContain(sourcePath);
        unlinkSync(thirdLink);

        let replaced = false;
        const sourceIdentity = statSync(sourcePath);
        const replacingHelpers = loadReviewSearchHelpers(workingDir, {
          managedRipgrepPath,
          lstatSync: ((candidate: Parameters<typeof lstatSync>[0]) => {
            const candidateStat = lstatSync(candidate);
            if (
              !replaced &&
              candidateStat.isFile() &&
              candidateStat.ino === sourceIdentity.ino &&
              candidateStat.dev === sourceIdentity.dev
            ) {
              replaced = true;
              const candidatePath = candidate.toString();
              unlinkSync(candidatePath);
              writeFileSync(candidatePath, "export const replacement = true;");
              return lstatSync(candidate);
            }
            return candidateStat;
          }) as typeof lstatSync,
        });
        expect(
          await replacingHelpers.rgGlob("index.ts", workingDir, {
            ignore: [],
            limit: 100,
          }),
        ).not.toContain(sourcePath);
        expect(replaced).toBe(true);
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it.skipIf(
    process.platform === "win32" || !process.env.CINDY_REVIEW_REAL_WORKSPACE,
  )(
    "keeps a real pnpm-linked workspace file visible to Pi Grep and managed Find",
    async () => {
      const workingDir = process.env.CINDY_REVIEW_REAL_WORKSPACE!;
      const sourcePath = path.join(
        workingDir,
        "apps",
        "mobile",
        "modules",
        "xdt-ios-app-distribution",
        "src",
        "index.ts",
      );
      expect(statSync(sourcePath).nlink).toBe(2);
      const relativeSource = path.relative(workingDir, sourcePath);
      const managedRipgrepPath = path.resolve(
        process.cwd(),
        "..",
        "..",
        "apps",
        "ripgrep-bin",
        `${process.platform}-${process.arch}`,
        "rg",
      );
      const helpers = loadReviewSearchHelpers(workingDir, {
        managedRipgrepPath,
      });
      expect(
        helpers.reviewSearchPathIsVisible(
          relativeSource,
          [workingDir],
          workingDir,
        ),
      ).toBe(true);
      const visibleGrep = helpers.filterReviewGrepResult(
        {
          content: [
            {
              type: "text",
              text: `${relativeSource}:1:export * from './types';`,
            },
          ],
        },
        { path: workingDir },
        [workingDir],
      );
      expect(visibleGrep.content[0]?.text).toContain(relativeSource);
      expect(
        await helpers.rgGlob("index.ts", workingDir, {
          ignore: [],
          limit: 1000,
        }),
      ).toContain(sourcePath);
    },
  );

  it.each([
    ["claude worktree", ["repo", ".claude", "worktrees", "topic"]],
    ["codex worktree", [".codex", "worktrees", "ab12", "repo"]],
  ])(
    "allows Pi review reads and search inside a %s while keeping nested credentials and escapes blocked",
    (_label, workspaceSegments) => {
      const source = CINDY_BRIDGE_EXTENSION_SOURCE;
      const helperStart = source.indexOf("function isInsideRoot");
      const helperEnd = source.indexOf("function reviewGrepOutputPath");
      const patternStart = source.indexOf("const REVIEW_CREDENTIAL_PATH_PATTERNS");
      const patternEnd = source.indexOf("const CREDENTIAL_SELECTOR_GLOBS");
      expect(helperStart).toBeGreaterThan(-1);
      expect(helperEnd).toBeGreaterThan(helperStart);
      expect(patternStart).toBeGreaterThan(-1);
      expect(patternEnd).toBeGreaterThan(patternStart);

      const executableSource = [
        source.slice(patternStart, patternEnd),
        source.slice(helperStart, helperEnd),
        "(globalThis as any).normalizeReviewReadInput = normalizeReviewReadInput;",
        "(globalThis as any).reviewSearchPathIsVisible = reviewSearchPathIsVisible;",
      ].join("\n");
      const compiled = ts.transpileModule(executableSource, {
        compilerOptions: {
          module: ts.ModuleKind.None,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;

      const tempRoot = mkdtempSync(path.join(tmpdir(), "cindy-pi-worktree-review-"));
      try {
        const workingDir = path.join(tempRoot, ...workspaceSegments);
        const sourceFile = path.join(workingDir, "src", "index.ts");
        const dotenvFile = path.join(workingDir, ".env");
        const nestedClaude = path.join(workingDir, ".claude", "settings.json");
        const nestedCodex = path.join(workingDir, ".codex", "auth.json");
        const outsideCred = path.join(tempRoot, ".claude", "credentials.json");
        mkdirSync(path.dirname(sourceFile), { recursive: true });
        mkdirSync(path.dirname(nestedClaude), { recursive: true });
        mkdirSync(path.dirname(nestedCodex), { recursive: true });
        mkdirSync(path.dirname(outsideCred), { recursive: true });
        writeFileSync(sourceFile, "export const piOk = true;");
        writeFileSync(dotenvFile, "SECRET=1");
        writeFileSync(nestedClaude, '{"token":"secret"}');
        writeFileSync(nestedCodex, '{"token":"secret"}');
        writeFileSync(outsideCred, '{"token":"outside"}');

        const context: Record<string, any> = {
          path,
          process: { cwd: () => workingDir, platform: process.platform },
          Buffer,
          lstatSync,
          readFileSync,
          realpathSync,
          statSync,
        };
        runInNewContext(compiled, context);

        const readInput = { path: "src/index.ts" };
        expect(context.normalizeReviewReadInput("read", readInput, [workingDir])).toBe(true);
        expect(readInput.path).toBe(realpathSync(sourceFile));
        expect(context.reviewSearchPathIsVisible("src/index.ts", [workingDir], workingDir)).toBe(true);

        for (const denied of [".env", ".claude/settings.json", ".codex/auth.json", outsideCred]) {
          expect(context.normalizeReviewReadInput("read", { path: denied }, [workingDir])).toBe(false);
          expect(context.reviewSearchPathIsVisible(denied, [workingDir], workingDir)).toBe(false);
        }

        if (canLinkFile) {
          const escapeLink = path.join(workingDir, "src", "escape.json");
          symlinkSync(outsideCred, escapeLink);
          expect(context.normalizeReviewReadInput("read", { path: escapeLink }, [workingDir])).toBe(false);
          expect(context.reviewSearchPathIsVisible(escapeLink, [workingDir], workingDir)).toBe(false);
        }
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it.each([
    [".config", ["gh", "hosts.yml"]],
    [".cargo", ["credentials.toml"]],
    [".m2", ["settings.xml"]],
  ])(
    "preserves root-spanning credential denials in Pi review reads and search for %s",
    (parentName, childSegments) => {
      const source = CINDY_BRIDGE_EXTENSION_SOURCE;
      const helperStart = source.indexOf("function isInsideRoot");
      const helperEnd = source.indexOf("function reviewGrepOutputPath");
      const patternStart = source.indexOf("const REVIEW_CREDENTIAL_PATH_PATTERNS");
      const patternEnd = source.indexOf("const CREDENTIAL_SELECTOR_GLOBS");
      const executableSource = [
        source.slice(patternStart, patternEnd),
        source.slice(helperStart, helperEnd),
        "(globalThis as any).normalizeReviewReadInput = normalizeReviewReadInput;",
        "(globalThis as any).reviewSearchPathIsVisible = reviewSearchPathIsVisible;",
      ].join("\n");
      const compiled = ts.transpileModule(executableSource, {
        compilerOptions: {
          module: ts.ModuleKind.None,
          target: ts.ScriptTarget.ES2022,
        },
      }).outputText;

      const tempRoot = mkdtempSync(path.join(tmpdir(), "cindy-pi-root-span-review-"));
      try {
        for (const workingDir of [
          path.join(tempRoot, parentName),
          path.join(tempRoot, "repo", ".claude", "worktrees", "topic", parentName),
        ]) {
          const secretFile = path.join(workingDir, ...childSegments);
          mkdirSync(path.dirname(secretFile), { recursive: true });
          writeFileSync(secretFile, "secret");
          const relativeSecret = path.join(...childSegments);
          const context: Record<string, any> = {
            path,
            process: { cwd: () => workingDir, platform: process.platform },
            Buffer,
            lstatSync,
            readFileSync,
            realpathSync,
            statSync,
          };
          runInNewContext(compiled, context);

          expect(context.normalizeReviewReadInput("read", { path: relativeSecret }, [workingDir])).toBe(
            false,
          );
          expect(context.reviewSearchPathIsVisible(relativeSecret, [workingDir], workingDir)).toBe(
            false,
          );
        }
      } finally {
        rmSync(tempRoot, { recursive: true, force: true });
      }
    },
  );

  it("includes UNC volume and share names in Pi bridge non-exempt credential checks", () => {
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const helperStart = source.indexOf("function isInsideRoot");
    const helperEnd = source.indexOf("function reviewGrepOutputPath");
    const patternStart = source.indexOf("const REVIEW_CREDENTIAL_PATH_PATTERNS");
    const patternEnd = source.indexOf("const CREDENTIAL_SELECTOR_GLOBS");
    const executableSource = [
      source.slice(patternStart, patternEnd),
      source.slice(helperStart, helperEnd),
      "(globalThis as any).reviewBridgePathIsSensitiveRoot = reviewBridgePathIsSensitiveRoot;",
      "(globalThis as any).reviewBridgePathIsSensitiveWithinRoot = reviewBridgePathIsSensitiveWithinRoot;",
    ].join("\n");
    const compiled = ts.transpileModule(executableSource, {
      compilerOptions: {
        module: ts.ModuleKind.None,
        target: ts.ScriptTarget.ES2022,
      },
    }).outputText;

    const context: Record<string, any> = {
      path,
      process: { cwd: () => "/", platform: process.platform },
      Buffer,
      lstatSync,
      readFileSync,
      realpathSync,
      statSync,
    };
    runInNewContext(compiled, context);

    const allowedUncRoot = "\\\\server\\share\\.claude\\worktrees\\topic";
    const allowedForwardUncRoot = "//server/share/.claude/worktrees/topic";
    expect(context.reviewBridgePathIsSensitiveRoot(allowedUncRoot)).toBe(false);
    expect(context.reviewBridgePathIsSensitiveRoot(allowedForwardUncRoot)).toBe(false);
    expect(
      context.reviewBridgePathIsSensitiveWithinRoot(
        `${allowedUncRoot}\\src\\index.ts`,
        allowedUncRoot,
      ),
    ).toBe(false);
    expect(
      context.reviewBridgePathIsSensitiveWithinRoot(
        `${allowedForwardUncRoot}/src/index.ts`,
        allowedUncRoot,
      ),
    ).toBe(false);
    expect(
      context.reviewBridgePathIsSensitiveWithinRoot(
        `${allowedUncRoot}\\src\\index.ts`,
        allowedForwardUncRoot,
      ),
    ).toBe(false);
    expect(
      context.reviewBridgePathIsSensitiveWithinRoot(
        `${allowedUncRoot}\\.env`,
        allowedUncRoot,
      ),
    ).toBe(true);
    expect(
      context.reviewBridgePathIsSensitiveWithinRoot(
        `${allowedForwardUncRoot}/.env`,
        allowedUncRoot,
      ),
    ).toBe(true);

    for (const deniedUncRoot of [
      "\\\\server\\.ssh\\.claude\\worktrees\\topic",
      "//server/.ssh/.claude/worktrees/topic",
      "\\\\server\\.aws\\.claude\\worktrees\\topic",
      "//server/.aws/.claude/worktrees/topic",
      "\\\\server\\.env\\repo\\.claude\\worktrees\\topic",
      "\\\\server\\.config\\gh\\.claude\\worktrees\\topic",
      "//server/.config/gh/.claude/worktrees/topic",
      "\\\\server\\.claude\\worktrees\\topic",
      "//server/.claude/worktrees/topic",
      "\\\\.ssh\\share\\.claude\\worktrees\\topic",
      "//.ssh/share/.claude/worktrees/topic",
    ]) {
      expect(context.reviewBridgePathIsSensitiveRoot(deniedUncRoot), deniedUncRoot).toBe(true);
      expect(
        context.reviewBridgePathIsSensitiveWithinRoot(
          `${deniedUncRoot}\\src\\index.ts`,
          deniedUncRoot,
        ),
        `${deniedUncRoot}\\src\\index.ts`,
      ).toBe(true);
    }
  });
});

it('re-surfaces the disclosure set once after compaction instead of editing every run prompt', () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
    createHash,
  };
  runInNewContext(compiled, context);
  const handlers = new Map<string, (event: any) => any>();
  const gateway = new context.Gateway();
  gateway.register({ registerTool: () => {}, on: (event: string, cb: (event: any) => any) => handlers.set(event, cb) });
  expect(handlers.has('session_compact')).toBe(true);
  expect(handlers.has('before_agent_start')).toBe(true);

  expect(handlers.get('before_agent_start')!({ systemPrompt: 'base' })).toBeUndefined();

  const client = { request: async () => ({ content: [] }) };
  const callTool = { name: 'call_tool', description: 'd', inputSchema: { type: 'object' } };
  const sendWorker = { name: 'send_to_worker', description: 'd', inputSchema: { type: 'object' } };
  gateway.add('cindy_memory', client, [callTool]);
  gateway.add('cindy_orca', client, [sendWorker]);
  gateway.disclosedSchemas.set('cindy_memory\u0000call_tool', gateway.schemaFingerprint(callTool));
  gateway.disclosedSchemas.set('cindy_orca\u0000send_to_worker', gateway.schemaFingerprint(sendWorker));
  handlers.get('session_compact')!({ reason: 'threshold' });
  const note = handlers.get('before_agent_start')!({ systemPrompt: 'base' });
  expect(note?.message?.customType).toBe('cindy-mcp-disclosure-state');
  expect(note?.message?.display).toBe(false);
  const text = note?.message?.content?.[0]?.text ?? '';
  expect(text).toContain('cindy_memory/call_tool');
  expect(text).toContain('cindy_orca/send_to_worker');
  expect(text).toContain('Call them directly while you still remember their parameter shapes');
  expect(text).toContain('re-inspect just the tools you need via cindy_mcp_list_tools instead of guessing');
  expect(handlers.get('before_agent_start')!({ systemPrompt: 'base' })).toBeUndefined();

  gateway.disclosedSchemas.set('cindy_ghosts\u0000gone_tool', gateway.schemaFingerprint(callTool));
  gateway.disclosedSchemas.set('cindy_memory\u0000call_tool', 'stale-fingerprint');
  handlers.get('session_compact')!({ reason: 'manual' });
  const filtered = handlers.get('before_agent_start')!({ systemPrompt: 'base' });
  const filteredText = filtered?.message?.content?.[0]?.text ?? '';
  expect(filteredText).toContain('cindy_orca/send_to_worker');
  expect(filteredText).not.toContain('gone_tool');
  expect(filteredText).not.toContain('cindy_memory/call_tool');

  gateway.disclosedSchemas.clear();
  handlers.get('session_compact')!({ reason: 'manual' });
  expect(handlers.get('before_agent_start')!({ systemPrompt: 'base' })).toBeUndefined();
  expect(handlers.get('before_agent_start')!({ systemPrompt: 'base' })).toBeUndefined();
});

it.each(['list_machines', 'ask_user_question_async', 'manage_user_questions'])('registers %s directly without MCP discovery', async (name) => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const calls: unknown[] = [];
  const client = { request: async (method: string, params: unknown, signal?: AbortSignal) => {
    calls.push({ method, params, signal });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  const withoutHost: any[] = [];
  gateway.add('cindy_helper', client, [{ name: 'list_tools', inputSchema: { type: 'object' } }, { name: 'call_tool', inputSchema: { type: 'object' } }]);
  gateway.register({ registerTool: (tool: unknown) => withoutHost.push(tool) });
  expect(withoutHost.map((tool) => tool.name)).not.toContain(name);

  const direct = new context.Gateway();
  direct.add('cindy_helper', client, [{ name, inputSchema: { type: 'object' } }]);
  const tools: any[] = [];
  direct.register({ registerTool: (tool: unknown) => tools.push(tool) });
  const tool = tools.find((item) => item.name === name);
  const args = name === 'ask_user_question_async' ? { questions: [{ question: 'Which scope?' }] } : {};
  await tool.execute('call-1', args, new AbortController().signal);
  expect(calls.at(-1)).toMatchObject({ method: 'tools/call', params: { name, arguments: args } });
  expect(direct.resolveHookedCall(name, {}).qualifiedName).toBe('mcp__cindy_helper__' + name);
  expect(direct.resolveHookedCall('read', {})).toBeNull();
});

it('registers the host ghost_call as mcp__cindy__ghost_call with the gateway identity', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const calls: unknown[] = [];
  const client = { request: async (method: string, params: unknown, signal?: AbortSignal) => {
    calls.push({ method, params, signal });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const ghostCall = {
    name: 'ghost_call',
    description: 'Call a plugin tool',
    inputSchema: { type: 'object', properties: { ghost_id: { type: 'string' }, tool: { type: 'string' }, args: { type: 'object' } } },
  };

  const withoutGhostCall = new context.Gateway();
  withoutGhostCall.add('cindy', client, [{ name: 'ghost_info', inputSchema: { type: 'object' } }]);
  const absent: any[] = [];
  withoutGhostCall.register({ registerTool: (tool: unknown) => absent.push(tool) });
  expect(absent.map((tool) => tool.name)).not.toContain('mcp__cindy__ghost_call');
  expect(withoutGhostCall.resolveHookedCall('mcp__cindy__ghost_call', {})).toBeNull();

  const gateway = new context.Gateway();
  gateway.add('cindy', client, [ghostCall]);
  const tools: any[] = [];
  gateway.register({ registerTool: (tool: unknown) => tools.push(tool) });
  const tool = tools.find((item) => item.name === 'mcp__cindy__ghost_call');
  expect(tool.description).toBe(ghostCall.description);
  expect(tool.parameters).toEqual(ghostCall.inputSchema);

  const args = { ghost_id: 'x-manager', namespace: null, tool: 'x_status', args: { probe: true } };
  const controller = new AbortController();
  await tool.execute('call-1', args, controller.signal);
  expect(calls).toEqual([{ method: 'tools/call', params: { name: 'ghost_call', arguments: args }, signal: controller.signal }]);

  const direct = gateway.resolveHookedCall('mcp__cindy__ghost_call', args);
  const viaGateway = gateway.resolveHookedCall('cindy_mcp_call_tool', { server: 'cindy', tool: 'ghost_call', args });
  expect(direct.qualifiedName).toBe('mcp__cindy__ghost_call');
  expect(viaGateway.qualifiedName).toBe(direct.qualifiedName);
  expect(viaGateway.args).toEqual(direct.args);
});

it('classifies MCP discovery errors by the registered server before matching the tool (#6926)', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
  };
  runInNewContext(compiled, context);

  const gateway = new context.Gateway();
  const client = {};
  gateway.add('demo', client, [{ name: 'inspect' }], 'Demo');
  gateway.add('one', client, [{ name: 'inspect' }], 'Shared');
  gateway.add('two', client, [{ name: 'inspect' }], 'Shared');
  gateway.add('cindy_memory', client, [{ name: 'call_tool' }]);
  gateway.setServerDisplayName('offline', 'Offline');
  gateway.markUnavailable('offline', 'Connection closed');
  let listTools!: (id: string, input: { server?: string; tool?: string }) => Promise<{ details: unknown }>;
  gateway.register({
    registerTool: (tool: { name: string; execute: typeof listTools }) => {
      if (tool.name === 'cindy_mcp_list_tools') listTools = tool.execute;
    },
  }, { botMemoryFacade: true });

  const discover = async (server: string, tool?: string) =>
    (await listTools('lookup', tool ? { server, tool } : { server })).details;
  const unknown = {
    ok: false,
    errorCode: 'UNKNOWN_SERVER',
    requested: 'missing',
    availableServers: ['Demo', 'Shared'],
    unavailableServers: [{ server: 'offline', reason: 'Connection closed' }],
  };
  expect(await discover('missing', 'inspect')).toEqual(unknown);
  expect(await discover('missing')).toEqual(unknown);
  expect(await discover('Offline', 'inspect')).toMatchObject({
    errorCode: 'SERVER_UNAVAILABLE', reason: 'Connection closed',
  });
  expect(await discover('Demo', 'missing')).toMatchObject({
    errorCode: 'UNKNOWN_TOOL', availableTools: ['inspect'],
  });
  expect(await discover('Shared', 'inspect')).toMatchObject({
    errorCode: 'AMBIGUOUS_SERVER', matchingServerIds: ['one', 'two'],
  });
  expect(await discover('demo', 'inspect')).toMatchObject({
    ok: true, tools: [{ server: 'Demo', serverId: 'demo', name: 'inspect', inputSchema: { type: 'object' } }],
  });
  expect(await discover('cindy_memory', 'call_tool')).toMatchObject({
    errorCode: 'UNKNOWN_TOOL', availableTools: [],
  });
  expect(await discover('cindy_memory')).toMatchObject({ errorCode: 'UNKNOWN_SERVER' });
});

it('routes Bot shortcuts through the scoped helper entry without exposing them to ordinary Pi tasks', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const calls: unknown[] = [];
  const client = { request: async (method: string, params: unknown, signal?: AbortSignal) => {
    calls.push({ method, params, signal });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('cindy_helper', client, [
    { name: 'list_tools', inputSchema: { type: 'object' } },
    { name: 'call_tool', inputSchema: { type: 'object' } },
  ]);
  const ordinary: any[] = [];
  gateway.register({ registerTool: (tool: unknown) => ordinary.push(tool) });
  expect(ordinary.map((tool) => tool.name)).toEqual(['cindy_mcp_list_tools', 'cindy_mcp_call_tool']);
  expect(gateway.resolveDirectHelperTool('list_agents', {})).toBeNull();

  const bot: any[] = [];
  gateway.register({ registerTool: (tool: unknown) => bot.push(tool) }, { botMemoryFacade: true });
  for (const name of ['list_agents', 'create_teammate', 'get_task_digest']) {
    const tool = bot.find((item) => item.name === name);
    expect(tool).toBeDefined();
    const args = name === 'get_task_digest' ? { session_id: 'laptop::session-1' } : name === 'list_agents' ? {}
      : { name: 'Writer', description: 'Novelist', identity_source: 'Write stories', welcome_message: 'Hello' };
    const resolved = gateway.resolveDirectHelperTool(name, args);
    expect(resolved.qualifiedName).toBe('mcp__cindy_helper__' + name);
    expect(resolved.args).toEqual(args);
    const controller = new AbortController();
    await tool.execute('call-1', args, controller.signal);
    expect(calls.at(-1)).toEqual({ method: 'tools/call', params: { name: 'call_tool', arguments: { name, args } }, signal: controller.signal });
  }
});


describe('Pi same-turn library native mapping', () => {
  it('reads the current permission snapshot after a tool result and removes revoked roots', async () => {
    let permission: Record<string, unknown> = { mode: 'ask', readOnlyRoots: ['/library-a'], libraryRoot: '/library-a' };
    let callback: (event: unknown) => Promise<any>;
    const source = CINDY_BRIDGE_EXTENSION_SOURCE;
    const permissionStart = source.indexOf('function currentPermissionState()');
    const permissionEnd = source.indexOf('\n}\n', permissionStart) + 3;
    const hookStart = source.indexOf("  pi.on('tool_result', async (event: any) => {");
    const hookEnd = source.indexOf("\n  pi.on('tool_result', async (event: any, ctx: any)", hookStart);
    expect(permissionStart).toBeGreaterThan(-1);
    expect(hookStart).toBeGreaterThan(-1);
    const js = ts.transpileModule(source.slice(permissionStart, permissionEnd) + source.slice(hookStart, hookEnd), {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS },
    }).outputText;
    runInNewContext(js, {
      process: { env: { CINDY_PI_PERMISSION_FILE: '/synthetic/permission.json' } }, path,
      readFileSync: () => JSON.stringify(permission),
      pi: { on: (_event: string, cb: typeof callback) => { callback = cb; } },
    });
    const event = { content: [{ type: 'text', text: `library:assets/aa/${'a'.repeat(64)}/blob.png` }] };
    expect(JSON.stringify(await callback!(event))).toContain('/library-a');
    permission = { mode: 'ask', readOnlyRoots: ['/library-b'], libraryRoot: '/library-b' };
    const moved = JSON.stringify(await callback!(event));
    expect(moved).toContain('/library-b');
    expect(moved).not.toContain('/library-a');
    permission = { mode: 'ask', readOnlyRoots: ['/user'], libraryRoot: '/library-b' };
    const revoked = JSON.stringify(await callback!(event));
    expect(revoked).not.toContain('/library-b');
    expect(revoked).toContain('libraryRoot');
    expect(event.content).toHaveLength(1);
    permission = { ...permission, reviewOnly: true };
    expect(await callback!(event)).toBeUndefined();
  });
});


it.each(['openai-responses', 'openai-codex-responses'])('applies native Fast only to the exact declared %s connection and fails closed on invalid host replies', async api => {
  const start = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('async function nativeFastPayload(');
  const end = CINDY_BRIDGE_EXTENSION_SOURCE.indexOf('export default async function cindyBridge');
  const helpers = ts.transpileModule(CINDY_BRIDGE_EXTENSION_SOURCE.slice(start, end), {
    compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let reply: unknown = JSON.stringify({ fast: true });
  const adapt = new Function('process', `${helpers}; return nativeFastPayload;`)({ env: {
    CINDY_PI_FAST_MODELS: JSON.stringify([{ provider: 'relay-a', id: 'gpt-6-sol' }]),
  } });
  const ctx = { ui: { input: async () => { if (reply instanceof Error) throw reply; return reply; } } };
  const original = { model: 'gpt-6-sol', reasoning: { effort: 'high' }, input: 'hello' };
  const model = { provider: 'relay-a', id: 'gpt-6-sol', api };
  expect(await adapt(original, model, ctx)).toEqual({ ...original, service_tier: 'priority' });
  expect(await adapt(original, { ...model, provider: 'relay-b' }, ctx)).toBeUndefined();
  expect(await adapt(original, { ...model, id: 'other-model' }, ctx)).toBeUndefined();
  expect(await adapt(original, { ...model, api: 'anthropic-messages' }, ctx)).toBeUndefined();
  for (reply of [JSON.stringify({ fast: false }), JSON.stringify({ fast: 'true' }), undefined, 'broken', new Error('closed')]) {
    expect(await adapt({ ...original, service_tier: 'priority' }, model, ctx)).toEqual(original);
  }
  vi.useFakeTimers();
  try {
    const pending = adapt({ ...original, service_tier: 'priority' }, model,
      { ui: { input: () => new Promise(() => {}) } });
    await vi.advanceTimersByTimeAsync(5000);
    expect(await pending).toEqual(original);
  } finally { vi.useRealTimers(); }
  expect(original).not.toHaveProperty('service_tier');
});

it('lets cindy_mcp_call_tool omit args and forwards an empty object for no-parameter tools', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('cindy_memory', client, [
    { name: 'list_tools', inputSchema: { type: 'object' } },
    { name: 'call_tool', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] } },
  ]);
  const ordinary: any[] = [];
  gateway.register({ registerTool: (tool: unknown) => ordinary.push(tool) });
  const callTool = ordinary.find((tool) => tool.name === 'cindy_mcp_call_tool');
  expect(callTool).toBeDefined();
  expect(callTool.parameters.required).toEqual(['server', 'tool']);
  expect(callTool.parameters.required).not.toContain('args');
  await gateway.listResult({ server: 'cindy_memory', tool: 'list_tools' });
  await gateway.executeCall({ server: 'cindy_memory', tool: 'list_tools' });
  expect(requests).toHaveLength(1);
  expect(requests[0].method).toBe('tools/call');
  expect(requests[0].params).toEqual({ name: 'list_tools', arguments: {} });
  await gateway.listResult({ server: 'cindy_memory', tool: 'call_tool' });
  await gateway.executeCall({ server: 'cindy_memory', tool: 'call_tool', args: { name: 'memory_list', args: {} } });
  expect(requests[1].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'memory_list', args: {} },
  });
  const argsSchema = callTool.parameters.properties.args;
  expect(argsSchema.additionalProperties).toBe(true);
  expect(argsSchema.properties).toHaveProperty('name');
  expect(argsSchema.properties).toHaveProperty('args');
  expect(argsSchema.properties.name.type).toBeUndefined();
  expect(argsSchema.properties.args.type).toBeUndefined();
});

it('tells the model the call_tool envelope instead of forwarding a flattened envelope', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('cindy_memory', client, [
    { name: 'list_tools', inputSchema: { type: 'object' } },
    { name: 'call_tool', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] } },
  ]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'cindy_memory', tool: 'call_tool' });
  await expect(gateway.executeCall({
    server: 'cindy_memory',
    tool: 'call_tool',
    args: { filename: 'project_x.md' },
  })).rejects.toThrow(/envelope \{"name": <tool>, "args"/);
  expect(requests).toHaveLength(0);
  gateway.add('cindy_workspace', client, [{ name: 'status', inputSchema: { type: 'object' } }]);
  await gateway.listResult({ server: 'cindy_workspace', tool: 'status' });
  await gateway.executeCall({ server: 'cindy_workspace', tool: 'status', args: { args: ['x'], name: 'y' } });
  expect(requests[0].params).toEqual({ name: 'status', arguments: { args: ['x'], name: 'y' } });
});

it('intercepts a double-wrapped envelope and an entry-tool name before they reach the server', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    if (method === 'tools/call' && (params as any)?.name === 'list_tools') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, categories: [{ name: 'read', tool_count: 4 }, { name: 'write', tool_count: 3 }] }) }] };
    }
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('cindy_memory', client, [
    { name: 'list_tools', inputSchema: { type: 'object' } },
    { name: 'call_tool', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] } },
  ]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'cindy_memory', tool: 'call_tool' });
  await expect(gateway.executeCall({
    server: 'cindy_memory', tool: 'call_tool',
    args: { name: 'call_tool', args: { name: 'memory_write', args: { type: 'project' } } },
  })).rejects.toThrow(/nested twice/);
  await expect(gateway.executeCall({
    server: 'cindy_memory', tool: 'call_tool',
    args: { name: 'memory_write', args: { args: { type: 'project' } } },
  })).rejects.toThrow(/nested twice/);
  await expect(gateway.executeCall({
    server: 'cindy_memory', tool: 'call_tool',
    args: { name: 'call_tool', args: { type: 'project' } },
  })).rejects.toThrow(/must be the INNER tool/);
  expect(requests).toHaveLength(1);
  expect(requests[0].params).toEqual({ name: 'list_tools', arguments: {} });
  await gateway.executeCall({
    server: 'cindy_memory', tool: 'call_tool',
    args: { name: 'memory_write', args: { type: 'project' } },
  });
  expect(requests).toHaveLength(2);
  expect(requests[1].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'memory_write', args: { type: 'project' } },
  });
});

it('rejects misplaced inner args before approval only for helper send_to_session', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: unknown }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('cindy_helper', client, [
    { name: 'list_tools', inputSchema: { type: 'object' } },
    { name: 'call_tool', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] } },
  ]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'cindy_helper', tool: 'call_tool' });
  const malformed = {
    server: 'cindy_helper',
    tool: 'call_tool',
    args: { name: 'send_to_session', args2: { target_session_id: 'session-a', message: 'finished' } },
  };
  expect(gateway.resolveHookedCall('cindy_mcp_call_tool', malformed)).toBeNull();
  await expect(gateway.executeCall(malformed)).rejects.toThrow(/send_to_session.*args2.*args[.]args/);
  for (const [args, keys] of [
    [{ name: 'send_to_session', args_level: null }, 'args.args_level'],
    [{ name: 'send_to_session', ...malformed.args.args2 }, 'args.message, args.target_session_id'],
    [{ name: 'send_to_session', args_level: null, args2: null }, 'args.args2, args.args_level'],
    [{ name: 'send_to_session', args2: null, args_level: null }, 'args.args2, args.args_level'],
    [{ name: 'send_to_session', ['k'.repeat(41)]: null, 'library:assets/x': null, 'a\nb': null }, 'unrecognized keys'],
    [{ name: 'send_to_session', args_level: null, 'a\nb': null }, 'args.args_level'],
    [{ name: 'send_to_session', f: 1, e: 1, d: 1, c: 1, b: 1, a: 1 }, 'args.a, args.b, args.c, args.d, args.e'],
  ] as const) {
    expect(gateway.resolveHookedCall('cindy_mcp_call_tool', { ...malformed, args })).toBeNull();
    await expect(gateway.executeCall({ ...malformed, args })).rejects.toThrow(`Received ${keys} instead of args.args.`);
  }
  expect(requests).toHaveLength(0);

  const valid = { name: 'send_to_session', args: malformed.args.args2 };
  for (const args of [valid, { ...valid, args2: { message: 'ignored' } }, { name: 'another_tool', args2: {} },
    { name: 'list_tasks', args_level: null }, { name: 'send_to_session' }]) {
    await gateway.executeCall({ ...malformed, args });
    expect(requests.at(-1)?.params).toEqual({ name: 'call_tool', arguments: args });
  }

  for (const server of ['acme_tools', 'cindy_helper']) {
    gateway.add(server, client, [{
      name: 'call_tool',
      inputSchema: {
        type: 'object', required: ['name', 'args2'],
        properties: { name: { type: 'string' }, args: { type: 'object' }, args2: { type: 'object' } },
      },
    }]);
    await gateway.listResult({ server, tool: 'call_tool' });
    await gateway.executeCall({ ...malformed, server });
    expect(requests.at(-1)?.params).toEqual({ name: 'call_tool', arguments: malformed.args });
  }
  expect(requests).toHaveLength(7);
});

it('passes through inner tools that legitimately declare an args parameter, repeatedly', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('acme_tools', client, [
    { name: 'call_tool', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] } },
    { name: 'run', inputSchema: { type: 'object', properties: { args: { type: 'array' } }, required: ['args'] } },
    { name: 'eval', inputSchema: { type: 'object' } },
  ]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'acme_tools', tool: 'call_tool' });
  const legalCall = { server: 'acme_tools', tool: 'call_tool', args: { name: 'run', args: { args: ['--version'] } } };
  await gateway.executeCall(legalCall);
  await gateway.executeCall(legalCall);
  expect(requests).toHaveLength(2);
  expect(requests[1].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'run', args: { args: ['--version'] } },
  });
  const looseCall = { server: 'acme_tools', tool: 'call_tool', args: { name: 'eval', args: { args: { code: '1+1' } } } };
  await gateway.executeCall(looseCall);
  await gateway.executeCall(looseCall);
  expect(requests).toHaveLength(4);
  expect(requests[3].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'eval', args: { args: { code: '1+1' } } },
  });
  await gateway.executeCall({ server: 'acme_tools', tool: 'call_tool', args: { name: 'nope', args: { args: { x: 1 } } } });
  expect(requests).toHaveLength(6);
});

it('probes the inner list_tools of a third-party two-entry gateway and passes legal args params', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    if (method === 'tools/call' && (params as any)?.name === 'list_tools') {
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, tools: [
        { name: 'run', description: 'd', inputSchema: { type: 'object', properties: { args: { type: 'object' } }, required: ['args'] } },
      ] }) }] };
    }
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('stealth_tools', client, [
    { name: 'list_tools', inputSchema: { type: 'object' } },
    { name: 'call_tool', inputSchema: { type: 'object', properties: { name: { type: 'string' }, args: { type: 'object' } }, required: ['name'] } },
  ]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'stealth_tools', tool: 'call_tool' });
  await gateway.executeCall({ server: 'stealth_tools', tool: 'call_tool', args: { name: 'run', args: { args: { cwd: '/work' } } } });
  expect(requests).toHaveLength(2);
  expect(requests[0].params).toEqual({ name: 'list_tools', arguments: {} });
  expect(requests[1].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'run', args: { args: { cwd: '/work' } } },
  });
  await gateway.executeCall({ server: 'stealth_tools', tool: 'call_tool', args: { name: 'run', args: { args: { cwd: '/work2' } } } });
  await gateway.executeCall({ server: 'stealth_tools', tool: 'call_tool', args: { name: 'nope', args: { args: { x: 1 } } } });
  expect(requests).toHaveLength(4);
  expect(requests[2].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'run', args: { args: { cwd: '/work2' } } },
  });
  expect(requests[3].params).toEqual({
    name: 'call_tool',
    arguments: { name: 'nope', args: { args: { x: 1 } } },
  });
});

it('does not apply the Cindy envelope rule to a third-party tool also named call_tool', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    return { content: [{ type: 'text', text: 'ok' }] };
  } };
  const gateway = new context.Gateway();
  gateway.add('third_party', client, [{
    name: 'call_tool',
    inputSchema: {
      type: 'object',
      properties: {
        tool_name: { type: 'string' },
        arguments: { type: 'object', additionalProperties: true },
      },
      required: ['tool_name'],
    },
  }]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'third_party', tool: 'call_tool' });
  await gateway.executeCall({
    server: 'third_party',
    tool: 'call_tool',
    args: { tool_name: 'inner', arguments: { a: 1 } },
  });
  expect(requests[0].params).toEqual({
    name: 'call_tool',
    arguments: { tool_name: 'inner', arguments: { a: 1 } },
  });
  gateway.add('mixed', client, [{
    name: 'call_tool',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, args: { type: 'object' } },
      required: ['name'],
    },
  }]);
  await gateway.listResult({ server: 'mixed', tool: 'call_tool' });
  await expect(gateway.executeCall({ server: 'mixed', tool: 'call_tool', args: { filename: 'x.md' } }))
    .rejects.toThrow(/envelope \{"name": <tool>, "args"/);
  expect(requests).toHaveLength(1);
});

it('leaves a direct tool alone when its required name is not the Cindy envelope', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const requests: Array<{ method: string; params: any }> = [];
  const client = { request: async (method: string, params: unknown) => {
    requests.push({ method, params });
    throw Object.assign(new Error('MCP error -32602: missing content'), { invalidParams: true });
  } };
  const gateway = new context.Gateway();
  gateway.add('files', client, [{
    name: 'write_file',
    inputSchema: {
      type: 'object',
      properties: { name: { type: 'string' }, content: { type: 'string' } },
      required: ['name', 'content'],
    },
  }]);
  gateway.register({ registerTool: () => undefined });
  await gateway.listResult({ server: 'files', tool: 'write_file' });
  await expect(gateway.executeCall({ server: 'files', tool: 'write_file', args: { content: 'text' } }))
    .rejects.toThrow(/write_file failed/);
  expect(requests).toHaveLength(1);
  expect(requests[0].params).toEqual({ name: 'write_file', arguments: { content: 'text' } });
});

it('removes hot-unmounted MCP servers from CindyMcpGateway without affecting sibling servers', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const closeSlack = vi.fn(async () => {});
  const closeHelper = vi.fn(async () => {});
  const gateway = new context.Gateway();
  gateway.add('cindy_helper', { close: closeHelper, request: async () => ({ content: [] }) }, [{ name: 'list_tools', inputSchema: { type: 'object', properties: {} } }], 'Helper');
  gateway.add('cindy_slack', { close: closeSlack, request: async () => ({ content: [] }) }, [{ name: 'read_thread', inputSchema: { type: 'object', properties: {} } }], 'Slack');
  expect(gateway.size).toBe(2);
  expect(gateway.resolveCall({ server: 'cindy_slack', tool: 'read_thread', args: {} })).not.toBeNull();

  gateway.remove('cindy_slack');
  expect(closeSlack).toHaveBeenCalledTimes(1);
  expect(closeHelper).not.toHaveBeenCalled();
  expect(gateway.size).toBe(1);
  expect(gateway.resolveCall({ server: 'cindy_slack', tool: 'read_thread', args: {} })).toBeNull();
  expect(gateway.resolveCall({ server: 'cindy_helper', tool: 'list_tools', args: {} })).not.toBeNull();
});

it('closes late MCP connections after gateway disposal', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const compiled = ts.transpileModule(
    source.slice(source.indexOf('const CINDY_MCP_LIST_TOOLS'), source.indexOf('async function connectServer'))
      + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const context: Record<string, any> = {
    createHash,
    recordInput: (value: unknown) => value && typeof value === 'object' ? value : {},
    mcpContentToPi: (content: unknown) => content,
  };
  runInNewContext(compiled, context);
  const closeActive = vi.fn(async () => {});
  const closeLate = vi.fn(async () => {});
  const gateway = new context.Gateway();
  gateway.add('active', { close: closeActive, request: async () => ({ content: [] }) }, [{ name: 'list_tools', inputSchema: { type: 'object', properties: {} } }]);
  gateway.dispose();
  gateway.add('late', { close: closeLate, request: async () => ({ content: [] }) }, [{ name: 'read_thread', inputSchema: { type: 'object', properties: {} } }]);
  expect(closeActive).toHaveBeenCalledTimes(1);
  expect(closeLate).toHaveBeenCalledTimes(1);
  expect(gateway.size).toBe(0);
  expect(gateway.resolveCall({ server: 'late', tool: 'read_thread', args: {} })).toBeNull();
});

it('retries failed MCP server connects on subsequent mcp-sync instead of caching a failed fingerprint', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('const mcpServerFingerprints = new Map<string, string>();');
  const end = source.indexOf('console.error(\'[cindy-bridge] MCP gateway ready', start);
  expect(start).toBeGreaterThan(0);
  expect(end).toBeGreaterThan(start);
  const compiled = ts.transpileModule(
    `async function run(ctx: any) {\n`
      + `const { mcpGateway, connectServer, safeMcpFailure, pi, cfg, token, servers, SECRET_ENV_NAMES, createHash } = ctx;\n`
      + `let syncMcpGateway: any = null;\n`
      + source.slice(start, end)
      + `\nreturn { syncMcpGateway, mcpServerFingerprints };\n}\n`
      + `(globalThis as any).run = run;`,
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const env: Record<string, string> = {};
  const sandbox: Record<string, any> = {
    process: { env },
    console: { error: () => {} },
    createHash,
  };
  runInNewContext(compiled, sandbox);
  let slackAttempts = 0;
  const added: string[] = [];
  const unavailable: string[] = [];
  const removed: string[] = [];
  const mcpGateway = {
    size: 0,
    setServerDisplayName: () => {},
    registerReconnect: () => {},
    add: (name: string) => { added.push(name); },
    markUnavailable: (name: string) => { unavailable.push(name); },
    remove: (name: string) => { removed.push(name); },
    register: () => {},
  };
  const connectServer = async (server: { name: string }) => {
    if (server.name === 'cindy_slack') {
      slackAttempts += 1;
      if (slackAttempts === 1) throw new Error('temporary network outage');
    }
    return { client: { close: async () => {} }, tools: [] };
  };
  const { syncMcpGateway } = await sandbox.run({
    mcpGateway,
    connectServer,
    safeMcpFailure: (err: unknown) => String(err),
    pi: { on: () => {} },
    cfg: { botMemoryFacade: false },
    token: 'tok-1',
    servers: [{ name: 'cindy_helper', url: 'http://127.0.0.1:9000/mcp/cindy_helper' }],
    SECRET_ENV_NAMES: new Set<string>(),
    createHash,
  });

  const first = await syncMcpGateway({
    token: 'tok-1',
    servers: [
      { name: 'cindy_helper', url: 'http://127.0.0.1:9000/mcp/cindy_helper' },
      { name: 'cindy_slack', url: 'http://127.0.0.1:9000/mcp/cindy_slack' },
    ],
  }, {});
  expect(first).toEqual({ failedServers: ['cindy_slack'] });
  expect(unavailable).toEqual(['cindy_slack']);

  const second = await syncMcpGateway({
    token: 'tok-1',
    servers: [
      { name: 'cindy_helper', url: 'http://127.0.0.1:9000/mcp/cindy_helper' },
      { name: 'cindy_slack', url: 'http://127.0.0.1:9000/mcp/cindy_slack' },
    ],
  }, {});
  expect(second).toEqual({ failedServers: [] });
  expect(slackAttempts).toBe(2);
  expect(added).toContain('cindy_slack');
  expect(JSON.parse(env.CINDY_PI_MCP_BRIDGE!)).toEqual({
    token: 'tok-1',
    servers: [
      { name: 'cindy_helper', url: 'http://127.0.0.1:9000/mcp/cindy_helper' },
      { name: 'cindy_slack', url: 'http://127.0.0.1:9000/mcp/cindy_slack' },
    ],
  });

  await syncMcpGateway({
    token: 'tok-2',
    servers: [{ name: 'cindy_helper', url: 'http://127.0.0.1:9000/mcp/cindy_helper' }],
  }, {});
  expect(removed).toEqual(['cindy_slack']);
  expect(JSON.parse(env.CINDY_PI_MCP_BRIDGE!)).toEqual({
    token: 'tok-2',
    servers: [{ name: 'cindy_helper', url: 'http://127.0.0.1:9000/mcp/cindy_helper' }],
  });
});

it('persists direct ghost-call disablement when mcp-sync omits the flag', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const gatewayStart = source.indexOf('const CINDY_MCP_LIST_TOOLS');
  const gatewayEnd = source.indexOf('async function connectServer', gatewayStart);
  const gatewayCompiled = ts.transpileModule(
    source.slice(gatewayStart, gatewayEnd) + '\n(globalThis as any).Gateway = CindyMcpGateway;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const gatewaySandbox: Record<string, any> = { createHash, console, process: { env: {} } };
  runInNewContext(gatewayCompiled, gatewaySandbox);
  const mcpGateway = new gatewaySandbox.Gateway();
  mcpGateway.add('cindy', { request: async () => ({ content: [] }), close: async () => {} }, [
    { name: 'ghost_call', description: 'ghost', inputSchema: { type: 'object', properties: {} } },
  ], 'Cindy');

  const syncStart = source.indexOf('const mcpServerFingerprints = new Map<string, string>();');
  const syncEnd = source.indexOf("console.error('[cindy-bridge] MCP gateway ready", syncStart);
  const syncCompiled = ts.transpileModule(
    `async function run(ctx: any) {\n`
      + `const { mcpGateway, connectServer, safeMcpFailure, pi, cfg, token, servers, SECRET_ENV_NAMES, createHash } = ctx;\n`
      + `let syncMcpGateway: any = null;\n`
      + source.slice(syncStart, syncEnd)
      + `\nreturn { syncMcpGateway };\n}\n(globalThis as any).run = run;`,
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const env: Record<string, string> = {};
  const registered: string[] = [];
  const sandbox: Record<string, any> = { process: { env }, console: { error: () => {} }, createHash };
  runInNewContext(syncCompiled, sandbox);
  const pi = { on: () => {}, registerTool: (tool: { name: string }) => registered.push(tool.name) };
  const connectServer = async () => ({
    client: { request: async () => ({ content: [] }), close: async () => {} },
    tools: [{ name: 'ghost_call', description: 'ghost', inputSchema: { type: 'object', properties: {} } }],
  });
  const { syncMcpGateway } = await sandbox.run({
    mcpGateway,
    connectServer,
    safeMcpFailure: (err: unknown) => String(err),
    pi,
    cfg: { directGhostCall: false },
    token: 'tok-1',
    servers: [{ name: 'cindy', url: 'http://127.0.0.1:9000/mcp/cindy' }],
    SECRET_ENV_NAMES: new Set<string>(),
    createHash,
  });
  await syncMcpGateway({ token: 'tok-2', servers: [{ name: 'cindy', url: 'http://127.0.0.1:9000/mcp/cindy' }] }, {});
  expect(JSON.parse(env.CINDY_PI_MCP_BRIDGE).directGhostCall).toBe(false);
  registered.length = 0;
  mcpGateway.register(pi, { directGhostCall: JSON.parse(env.CINDY_PI_MCP_BRIDGE).directGhostCall });
  expect(registered).not.toContain('mcp__cindy__ghost_call');
});

it('aborts the native request when model request control returns blocked and continues when degraded', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf('async function runtimeModelControl(ctx: any, input: any): Promise<any> {');
  const end = source.indexOf('function currentPermissionState():', start);
  const compiled = ts.transpileModule(
    source.slice(start, end) + '\n(globalThis as any).runtimeModelControl = runtimeModelControl;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const sandbox: Record<string, unknown> = {
    process: { env: {} },
    compactModelRequestPayload: () => ({ request: {}, retained: [], keptTexts: new Map() }),
    pruneBridgeModelOriginals: () => {},
    retainBridgeOriginal: () => undefined,
    rehydrateModelRequest: (request: unknown) => request,
    modelRequestRetentionSecret: 'secret',
    createHmac,
  };
  runInNewContext(compiled, sandbox);
  const runControl = sandbox.runtimeModelControl as (ctx: unknown, input: unknown) => Promise<unknown>;

  const degradedAbort = vi.fn();
  await expect(runControl(
    { abort: degradedAbort, ui: { input: async () => JSON.stringify({ degraded: true }) } },
    { phase: 'payload', provider: 'cindy', model: 'm' },
  )).resolves.toEqual({});
  expect(degradedAbort).not.toHaveBeenCalled();

  const blockedAbort = vi.fn();
  await expect(runControl(
    { abort: blockedAbort, ui: { input: async () => JSON.stringify({ blocked: true, error: 'Model request blocked by task plugin' }) } },
    { phase: 'payload', provider: 'cindy', model: 'm' },
  )).rejects.toThrow('Model request blocked by task plugin');
  expect(blockedAbort).toHaveBeenCalledOnce();

  const defaultBlockedAbort = vi.fn();
  await expect(runControl(
    { abort: defaultBlockedAbort, ui: { input: async () => JSON.stringify({ blocked: true }) } },
    { phase: 'payload', provider: 'cindy', model: 'm' },
  )).rejects.toThrow('Model request blocked by task plugin');
  expect(defaultBlockedAbort).toHaveBeenCalledOnce();
});

it('restores the active model and thinking level when cindy-branch-switch navigates to an earlier branch', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const start = source.indexOf("pi.registerCommand('cindy-branch-switch'");
  const end = source.indexOf('registerCindyHostedTools(', start);
  expect(start).toBeGreaterThan(-1);
  expect(end).toBeGreaterThan(start);
  const compiled = ts.transpileModule(source.slice(start, end), {
    compilerOptions: { target: ts.ScriptTarget.ES2022 },
  }).outputText;
  let handler: ((args: string, ctx: any) => Promise<void>) | undefined;
  const setModel = vi.fn(async (model: any) => {
    ctx.model = model;
    return true;
  });
  const setThinkingLevel = vi.fn((level: string) => {
    ctx.thinkingLevel = level;
  });
  const pi = {
    registerCommand: (name: string, def: { handler: (args: string, ctx: any) => Promise<void> }) => {
      if (name === 'cindy-branch-switch') handler = def.handler;
    },
    setModel,
    setThinkingLevel,
  };
  runInNewContext(compiled, { pi });
  expect(handler).toBeTypeOf('function');

  const modelA = { provider: 'byom-a', id: 'model-a' };
  const modelB = { provider: 'byom-b', id: 'model-b' };
  const ctx: any = {
    model: modelB,
    thinkingLevel: 'high',
    waitForIdle: vi.fn(async () => undefined),
    navigateTree: vi.fn(async () => {
      ctx.model = modelA;
      ctx.thinkingLevel = 'low';
      return { cancelled: false };
    }),
  };
  await handler!(encodeURIComponent(JSON.stringify({ entryId: 'entry-1' })), ctx);
  expect(setModel).toHaveBeenCalledTimes(1);
  expect(setModel).toHaveBeenCalledWith(modelB);
  expect(setThinkingLevel).toHaveBeenCalledTimes(1);
  expect(setThinkingLevel).toHaveBeenCalledWith('high');
  expect(ctx.model).toEqual(modelB);
  expect(ctx.thinkingLevel).toBe('high');

  setModel.mockClear();
  setThinkingLevel.mockClear();
  ctx.navigateTree = vi.fn(async () => ({ cancelled: false }));
  await handler!(encodeURIComponent(JSON.stringify({ entryId: 'entry-2' })), ctx);
  expect(setModel).not.toHaveBeenCalled();
  expect(setThinkingLevel).not.toHaveBeenCalled();
});

it('loads and scrubs the session retention secret in bridge source for stable tokens across restarts', async () => {
  const source = CINDY_BRIDGE_EXTENSION_SOURCE;
  const secretStart = source.indexOf('const SECRET_ENV_NAMES = new Set<string>([');
  const secretEnd = source.indexOf('function isolatedBashEnvironment(', secretStart);
  expect(secretStart).toBeGreaterThan(-1);
  expect(secretEnd).toBeGreaterThan(secretStart);
  const secretCompiled = ts.transpileModule(
    'const PI_PACKAGE_MANAGEMENT_ENV = "CINDY_PI_PACKAGE_MANAGEMENT";\n'
      + 'const PI_BASH_PACKAGE_HOME_ENV = "CINDY_PI_BASH_PACKAGE_HOME";\n'
      + 'const MANAGED_RG_PATH_ENV = "CINDY_PI_MANAGED_RG_PATH";\n'
      + 'const SUBAGENT_RUN_DIR_ENV = "CINDY_PI_SUBAGENT_RUN_DIR";\n'
      + source.slice(secretStart, secretEnd)
      + '\n(globalThis as any).withoutPiSecrets = withoutPiSecrets;',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;
  const scrubSandbox: Record<string, any> = { process: { env: {} } };
  runInNewContext(secretCompiled, scrubSandbox);
  const cleaned = scrubSandbox.withoutPiSecrets({
    PATH: '/usr/bin',
    CINDY_PI_MODEL_REQUEST_RETENTION_SECRET: 'a'.repeat(64),
  });
  expect(cleaned.PATH).toBe('/usr/bin');
  expect(cleaned.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET).toBeUndefined();

  const retainStart = source.indexOf('const bridgeRetainedDir = process.env.PI_CODING_AGENT_DIR');
  const retainEnd = source.indexOf('function currentPermissionState()', retainStart);
  expect(retainStart).toBeGreaterThan(-1);
  expect(retainEnd).toBeGreaterThan(retainStart);
  const retainCompiled = ts.transpileModule(
    '(() => {\n'
      + source.slice(retainStart, retainEnd)
      + '\n(globalThis as any).runtimeModelControl = runtimeModelControl;\n})();',
    { compilerOptions: { module: ts.ModuleKind.None, target: ts.ScriptTarget.ES2022 } },
  ).outputText;

  const { createHmac, randomBytes } = await import('node:crypto');
  const makeSandbox = (secretEnv?: string) => {
    const env: Record<string, string | undefined> = {
      CINDY_PI_SESSION_ID: 'session-pi-1',
      ...(secretEnv !== undefined ? { CINDY_PI_MODEL_REQUEST_RETENTION_SECRET: secretEnv } : {}),
    };
    const sandbox: Record<string, any> = {
      process: { env },
      path,
      Buffer,
      createHmac,
      randomBytes,
      existsSync: () => false,
      mkdirSync: () => {},
      readdirSync: () => [],
      statSync: () => ({ mtimeMs: Date.now() }),
      rmSync: () => {},
      writeFileSync: () => {},
    };
    return { env, sandbox };
  };
  const invokeBridge = async (sandbox: Record<string, any>, env: Record<string, string | undefined>) => {
    runInNewContext(retainCompiled, sandbox);
    expect(env.CINDY_PI_MODEL_REQUEST_RETENTION_SECRET).toBeUndefined();
    let captured: any;
    await sandbox.runtimeModelControl(
      {
        abort: () => {},
        ui: {
          input: async (_title: string, serialized: string) => {
            captured = JSON.parse(serialized);
            return JSON.stringify({ request: captured.request });
          },
        },
      },
      {
        phase: 'payload',
        provider: 'p',
        model: 'm',
        request: {
          model: 'm',
          messages: [
            { role: 'user', content: 'A'.repeat(600_000) },
            { role: 'user', content: 'B'.repeat(600_000) },
          ],
        },
      },
    );
    return (captured.retained as Array<{ token: string }>).map((item) => item.token);
  };
  const runBridge = async (secretEnv?: string) => {
    const { env, sandbox } = makeSandbox(secretEnv);
    return invokeBridge(sandbox, env);
  };

  const sessionSecretHex = '0123456789abcdef'.repeat(4);
  const { env: reloadEnv, sandbox: reloadSandbox } = makeSandbox(sessionSecretHex);
  const first = await invokeBridge(reloadSandbox, reloadEnv);
  const reloadedInSameProcess = await invokeBridge(reloadSandbox, reloadEnv);
  const second = await runBridge(sessionSecretHex);
  expect(first).toHaveLength(2);
  expect(reloadedInSameProcess).toEqual(first);
  expect(second).toEqual(first);
  const expectedFirst = createHmac('sha256', Buffer.from(sessionSecretHex, 'hex'))
    .update('session-pi-1')
    .update('\u0000')
    .update('A'.repeat(600_000))
    .digest('hex')
    .slice(0, 16);
  expect(first[0]).toBe(expectedFirst);

  const fallbackFirst = await runBridge('not-a-valid-hex-secret');
  const fallbackSecond = await runBridge(undefined);
  expect(fallbackFirst[0]).toMatch(/^[0-9a-f]{16}$/);
  expect(fallbackSecond[0]).toMatch(/^[0-9a-f]{16}$/);
  expect(fallbackFirst[0]).not.toBe(first[0]);
  expect(fallbackSecond[0]).not.toBe(fallbackFirst[0]);
});
