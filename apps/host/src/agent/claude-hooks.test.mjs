import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createHostAgentGraph } from './runtime.ts';
import { createHostMcpRuntime } from './mcp-runtime.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

function fixtureHarnessRoot(profile) {
  const root = path.join(profile, 'harnesses');
  const dir = path.join(root, 'ripgrep-bin', `${process.platform}-${process.arch}`);
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, process.platform === 'win32' ? 'rg.exe' : 'rg'), '');
  return root;
}

const providerConfig = {
  grok: { hasGrokOAuthLogin: () => false, grokAccountIdentity: () => null },
  list: async () => [], readKey: () => null,
  oauth: { readCachedGenericOAuthAccessToken: () => null },
  codexAccounts: { setCodexAccountRetirement: () => {}, isCodexAccountProvider: () => false, codexAccountState: () => ({ authenticated: false }) },
};

const shape = table => Object.fromEntries(Object.entries(table).map(([event, matchers]) =>
  [event, matchers.map(matcher => [matcher.matcher ?? null, matcher.hooks.length])]));

test('the Claude agent the Host assembles gets the desktop hooks: read-image, Bash gate, desktop-input guard', { timeout: TEST_TIMEOUT_MS }, async t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-claude-hooks-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  configureHostOwner({ userDataDir: profile, ownerId: 'claude-hooks-owner' });
  const mcp = createHostMcpRuntime({ appServerIds: () => [], getRemoteMcpBridgeToken: () => null });
  t.after(() => mcp.close());
  const graph = createHostAgentGraph({
    userDataDir: profile, harnessRoot: fixtureHarnessRoot(profile), gateway: null,
    binaryPath: () => path.join(profile, 'claude'), mcpRuntime: mcp, mcpProviders: [], storage: {}, providerConfig,
  });
  const commandGate = graph.agent.deps.claudeCommandGate;
  assert.ok(commandGate, 'the Claude agent has claudeCommandGate');
  const queryFence = new AbortController();
  const binding = commandGate.bindQuery({ scopeId: 'test-query-1', signal: queryFence.signal });
  const hooks = binding.hooks;
  assert.ok(hooks, 'the bound Claude query has hooks');

  const { createBashConcurrencyHooks, mergeClaudeHooks } = await import('../../../desktop/src/main/maker-host/claude-hooks/bash-concurrency-hook.ts');
  const { createReadImageHook } = await import('../../../desktop/src/main/maker-host/claude-hooks/read-image-hook.ts');
  const { createDesktopInputShellGuardEvaluator, SHELL_DESKTOP_INPUT_DISABLED_REASON } = await import('../../../desktop/src/main/maker-host/claude-hooks/desktop-input-shell-guard-hook.ts');
  const { createMacosHeadlessChromeShellGuardEvaluator } = await import('../../../desktop/src/main/maker-host/claude-hooks/macos-headless-chrome-shell-guard-hook.ts');
  const { SHELL_DESKTOP_INPUT_DENIAL_REASON } = await import('../../../../packages/maker-core/src/agents/shared/desktop-input-shell.ts');
  const { SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON } = await import('../../../../packages/maker-core/src/agents/shared/macos-headless-chrome-shell.ts');
  const { createCommandConcurrencyGate } = await import('../../../desktop/src/main/maker-host/command-concurrency-gate.ts');
  const { createMakerLogger } = await import('../../../desktop/src/main/maker-host/logger-adapter.ts');
  const logger = createMakerLogger('test');
  const desktop = mergeClaudeHooks(
    { PreToolUse: [{ matcher: 'Read', hooks: [createReadImageHook(logger)] }] },
    createBashConcurrencyHooks(createCommandConcurrencyGate({ readMaxConcurrent: () => 0, log: logger }), logger, {
      beforeAcquireGuards: [
        createDesktopInputShellGuardEvaluator(() => true, logger),
        createMacosHeadlessChromeShellGuardEvaluator(logger),
      ],
      queryScope: { scopeId: 'test-query-1', signal: queryFence.signal },
    }),
  );
  assert.deepEqual(shape(hooks), shape(desktop));

  const pre = (tool, input, id) => ({ hook_event_name: 'PreToolUse', session_id: 'task-a', tool_name: tool, tool_input: input, tool_use_id: id });
  const signal = new AbortController().signal;
  const run = async (event, tool, input, id) => {
    const results = [];
    for (const matcher of hooks[event]) {
      if (matcher.matcher && matcher.matcher !== tool) continue;
      for (const hook of matcher.hooks) results.push(await hook(event === 'PreToolUse' ? pre(tool, input, id)
        : { hook_event_name: event, session_id: 'task-a', tool_name: tool, tool_use_id: id }, id, { signal }));
    }
    return results;
  };

  const notes = path.join(profile, 'notes.txt');
  fs.writeFileSync(notes, 'text');
  const read = await run('PreToolUse', 'Read', { file_path: notes }, 'read-1');
  assert.equal(read.length, 1);
  assert.equal(read[0].hookSpecificOutput?.updatedInput, undefined);

  const { writeAgentResourceSetting } = await import('../../../desktop/src/main/maker-host/agent-resource-settings-store.ts');
  writeAgentResourceSetting('maxConcurrentCommands', 1);
  await run('PreToolUse', 'Bash', { command: 'true', run_in_background: true }, 'bash-bg-1');
  await run('PreToolUse', 'Bash', { command: 'true' }, 'bash-1');
  let secondAdmitted = false;
  const second = run('PreToolUse', 'Bash', { command: 'true' }, 'bash-2').then(() => { secondAdmitted = true; });
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(secondAdmitted, false, 'the second command waits while the only slot is taken');
  await run('PostToolUse', 'Bash', {}, 'bash-1');
  await second;
  assert.equal(secondAdmitted, true, 'it runs once the first one ends');
  await run('PostToolUse', 'Bash', {}, 'bash-2');

  const keystroke = { command: `osascript -e 'tell application "System Events" to keystroke "x"'` };
  const decision = async () => (await run('PreToolUse', 'Bash', keystroke, `guard-${Math.random()}`))
    .map(result => result.hookSpecificOutput).filter(output => output?.permissionDecision === 'deny');
  const { ownerScopedPath } = await import('../../../desktop/src/main/ownerContext.ts');
  const settings = path.join(ownerScopedPath(), 'builtin-tools-settings.json');
  fs.mkdirSync(path.dirname(settings), { recursive: true });
  for (const [enabled, reason] of [[true, SHELL_DESKTOP_INPUT_DENIAL_REASON], [false, SHELL_DESKTOP_INPUT_DISABLED_REASON]]) {
    fs.writeFileSync(settings, JSON.stringify({ builtinTools: { computer: { enabled } } }));
    const { createPluginRegistry, resetPluginRegistry } = await import('../../../desktop/src/main/maker-host/plugins/index.ts');
    resetPluginRegistry();
    assert.equal(createPluginRegistry().isEnabled('computer'), enabled, 'fixture plugin setting is read');
    const denied = await decision();
    assert.equal(denied.length, 1, `denied with computer use ${enabled ? 'on' : 'off'}`);
    assert.equal(denied[0].permissionDecisionReason, reason);
  }

  const headlessChrome = {
    command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/out.png http://127.0.0.1:3000`,
  };
  const chromeDenied = (await run('PreToolUse', 'Bash', headlessChrome, 'chrome-guard-1'))
    .map(result => result.hookSpecificOutput)
    .filter(output => output?.permissionDecision === 'deny');
  if (process.platform === 'darwin') {
    assert.equal(chromeDenied.length, 1, 'denied on macOS to prevent Dock pollution');
    assert.equal(chromeDenied[0].permissionDecisionReason, SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON);
  } else {
    assert.equal(chromeDenied.length, 0, 'passes through on non-macOS platforms');
    await run('PostToolUse', 'Bash', {}, 'chrome-guard-1');
  }

  let afterDeniedAdmitted = false;
  const afterDenied = run('PreToolUse', 'Bash', { command: 'true' }, 'bash-after-denied').then(() => { afterDeniedAdmitted = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(afterDeniedAdmitted, true, 'denied guards must not occupy any concurrency slot');
  await afterDenied;
  binding.releaseTool('bash-after-denied', 'tool-result');
  writeAgentResourceSetting('maxConcurrentCommands', 0);
});


