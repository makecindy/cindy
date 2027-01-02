import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '@cindy/maker-core';
import {
  SHELL_DESKTOP_INPUT_DENIAL_REASON,
  SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
} from '@cindy/maker-core';

import {
  createBashConcurrencyHooks,
  mergeClaudeHooks,
} from '../claude-hooks/bash-concurrency-hook';
import { createDesktopInputShellGuardEvaluator } from '../claude-hooks/desktop-input-shell-guard-hook';
import { createMacosHeadlessChromeShellGuardEvaluator } from '../claude-hooks/macos-headless-chrome-shell-guard-hook';
import {
  createCommandConcurrencyGate,
  type CommandConcurrencyGate,
} from '../command-concurrency-gate';

const fakeLogger = {
  info: vi.fn(),
  warn: vi.fn(),
  debug: vi.fn(),
  error: vi.fn(),
  child: () => ({
    info: vi.fn(),
    warn: vi.fn(),
    debug: vi.fn(),
    error: vi.fn(),
    child: vi.fn(),
  }),
} as unknown as Logger;

function makeGate(): CommandConcurrencyGate & {
  acquire: ReturnType<typeof vi.fn>;
  release: ReturnType<typeof vi.fn>;
  releaseSession: ReturnType<typeof vi.fn>;
} {
  return {
    acquire: vi.fn().mockResolvedValue('immediate'),
    release: vi.fn(),
    releaseForeground: vi.fn(),
    moveToBackground: vi.fn(),
    releaseSession: vi.fn(),
    snapshot: vi.fn(() => ({ running: 0, queued: 0 })),
  };
}

const hookOptions = { signal: new AbortController().signal };

const baseInput = {
  session_id: 'session-1',
  transcript_path: '/tmp/t',
  cwd: '/tmp',
};

function preToolUseInput(toolName: string): never {
  return {
    ...baseInput,
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: { command: 'pnpm test' },
  } as never;
}

describe('bash concurrency hooks', () => {
  it('acquires a slot for Bash PreToolUse and always continues', async () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const pre = hooks.PreToolUse![0];
    expect(pre.matcher).toBe('Bash');

    const result = await pre.hooks[0](preToolUseInput('Bash'), 'tool-1', hookOptions);
    expect(result).toEqual({ continue: true });
    expect(gate.acquire).toHaveBeenCalledWith({
      toolUseId: 'tool-1',
      sessionId: 'session-1',
      heavy: true,
      signal: hookOptions.signal,
    });
  });

  it.each([
    ['cd apps/desktop && CI=1 pnpm --filter desktop exec vitest run', true],
    ['env DEBUG=1 /usr/bin/make -j4', true],
    ['npm run build:mobile', true],
    ['npx playwright test', true],
    ['dotnet build', true],
    ['git log --grep="pnpm test"', false],
    ['printf "make -j4"', false],
    ['pnpm --filter desktop list', false],
    ['playwright --help', false],
    ['test -f output', false],
  ] as const)('classifies %s without forwarding command text', async (command, heavy) => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const input = { ...baseInput, hook_event_name: 'PreToolUse', tool_name: 'Bash', tool_input: { command } };
    await hooks.PreToolUse![0].hooks[0](input as never, 'id', hookOptions);
    const [args] = gate.acquire.mock.calls[0]!;
    expect(!!args.heavy).toBe(heavy);
    expect(args).not.toHaveProperty('command');
  });

  it('ignores non-Bash tools that the regex matcher can still hit (BashOutput)', async () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const result = await hooks.PreToolUse![0].hooks[0](
      preToolUseInput('BashOutput'),
      'tool-1',
      hookOptions,
    );
    expect(result).toEqual({ continue: true });
    expect(gate.acquire).not.toHaveBeenCalled();
  });

  it('skips gating when toolUseID is missing (no way to pair the release)', async () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const result = await hooks.PreToolUse![0].hooks[0](
      preToolUseInput('Bash'),
      undefined,
      hookOptions,
    );
    expect(result).toEqual({ continue: true });
    expect(gate.acquire).not.toHaveBeenCalled();
  });

  it('fails open when gate.acquire throws', async () => {
    const gate = makeGate();
    gate.acquire.mockRejectedValueOnce(new Error('boom'));
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const result = await hooks.PreToolUse![0].hooks[0](
      preToolUseInput('Bash'),
      'tool-1',
      hookOptions,
    );
    expect(result).toEqual({ continue: true });
  });

  it.each([
    ['PostToolUse' as const],
    ['PostToolUseFailure' as const],
    ['PermissionDenied' as const],
  ])('releases the slot on %s', async (eventName) => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const matcher = hooks[eventName]![0];
    expect(matcher.matcher).toBe('Bash');

    const input = {
      ...baseInput,
      hook_event_name: eventName,
      tool_name: 'Bash',
      tool_input: {},
      tool_use_id: 'tool-9',
    } as never;
    const result = await matcher.hooks[0](input, 'tool-9', hookOptions);
    expect(result).toEqual({ continue: true });
    const settle = eventName === 'PostToolUse' ? gate.releaseForeground : gate.release;
    expect(settle).toHaveBeenCalledWith('tool-9', expect.any(String));
  });

  it('does not release for non-Bash tool events', async () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const input = {
      ...baseInput,
      hook_event_name: 'PostToolUse',
      tool_name: 'BashOutput',
      tool_input: {},
      tool_use_id: 'tool-9',
    } as never;
    await hooks.PostToolUse![0].hooks[0](input, 'tool-9', hookOptions);
    expect(gate.release).not.toHaveBeenCalled();
  });

  it('cleans up the whole session on SessionEnd', async () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    const input = {
      ...baseInput,
      hook_event_name: 'SessionEnd',
      reason: 'other',
    } as never;
    const result = await hooks.SessionEnd![0].hooks[0](input, undefined, hookOptions);
    expect(result).toEqual({ continue: true });
    expect(gate.releaseSession).toHaveBeenCalledWith('session-1', 'session-end');
  });

  it('sets a PreToolUse matcher timeout comfortably above the queue wait ceiling', () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    expect(hooks.PreToolUse![0].timeout).toBeGreaterThanOrEqual(300);
  });

  it('denies desktop-input and macOS headless Chrome Bash before acquiring a slot so subsequent Bash runs immediately', async () => {
    const realGate = createCommandConcurrencyGate({
      readMaxConcurrent: () => 1,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    const hooks = createBashConcurrencyHooks(realGate, fakeLogger, {
      beforeAcquireGuards: [
        createDesktopInputShellGuardEvaluator(() => true, fakeLogger),
        createMacosHeadlessChromeShellGuardEvaluator(fakeLogger, { platform: 'darwin' }),
      ],
    });
    const preHook = hooks.PreToolUse![0].hooks[0];

    const keystrokeResult = await preHook(
      {
        ...baseInput,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'tool-keystroke',
        tool_input: {
          command: `osascript -e 'tell application "System Events" to keystroke "x"'`,
        },
      } as never,
      'tool-keystroke',
      hookOptions,
    );
    expect(keystrokeResult).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: SHELL_DESKTOP_INPUT_DENIAL_REASON,
      },
    });
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });

    const chromeResult = await preHook(
      {
        ...baseInput,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'tool-chrome',
        tool_input: {
          command: `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new http://127.0.0.1:3000`,
        },
      } as never,
      'tool-chrome',
      hookOptions,
    );
    expect(chromeResult).toMatchObject({
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
      },
    });
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });

    await expect(
      preHook(preToolUseInput('Bash'), 'tool-real-bash', hookOptions),
    ).resolves.toEqual({ continue: true });
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 0 });
    realGate.release('tool-real-bash', 'test');
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('skips foreground slot acquisition for run_in_background Bash while still enforcing security guards', async () => {
    const realGate = createCommandConcurrencyGate({
      readMaxConcurrent: () => 1,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    const hooks = createBashConcurrencyHooks(realGate, fakeLogger, {
      beforeAcquireGuards: [createDesktopInputShellGuardEvaluator(() => true, fakeLogger)],
    });
    const preHook = hooks.PreToolUse![0].hooks[0];

    await expect(
      preHook(
        {
          ...baseInput,
          hook_event_name: 'PreToolUse',
          tool_name: 'Bash',
          tool_use_id: 'tool-bg',
          tool_input: { command: 'pnpm dev', run_in_background: true },
        } as never,
        'tool-bg',
        hookOptions,
      ),
    ).resolves.toEqual({ continue: true });
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });

    const deniedBg = await preHook(
      {
        ...baseInput,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_use_id: 'tool-bg-keystroke',
        tool_input: {
          command: `osascript -e 'tell application "System Events" to keystroke "x"'`,
          run_in_background: true,
        },
      } as never,
      'tool-bg-keystroke',
      hookOptions,
    );
    expect(deniedBg).toMatchObject({
      hookSpecificOutput: { permissionDecision: 'deny' },
    });
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('counts heavy run_in_background Bash until its background task ends', async () => {
    const realGate = createCommandConcurrencyGate({
      readMaxConcurrent: () => 1,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    const hooks = createBashConcurrencyHooks(realGate, fakeLogger, {
      queryScope: { scopeId: 'q', signal: new AbortController().signal },
    });
    const event = (name: string, id: string) => ({
      ...baseInput, hook_event_name: name, tool_name: 'Bash', tool_use_id: id,
      tool_input: { command: 'cargo test', run_in_background: true },
    } as never);
    await hooks.PreToolUse![0].hooks[0](event('PreToolUse', 'bg-1'), 'bg-1', hookOptions);
    await hooks.PostToolUse![0].hooks[0](event('PostToolUse', 'bg-1'), 'bg-1', hookOptions);
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 0 });
    const second = hooks.PreToolUse![0].hooks[0](event('PreToolUse', 'bg-2'), 'bg-2', hookOptions);
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 1 });
    realGate.release('bg-1', 'background-task-ended', 'q');
    await expect(second).resolves.toEqual({ continue: true });
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 0 });
  });

  it('isolates slots per queryScope and blocks late PreToolUse and SessionEnd callbacks after query retirement', async () => {
    const realGate = createCommandConcurrencyGate({
      readMaxConcurrent: () => 1,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    const fence1 = new AbortController();
    const fence2 = new AbortController();
    const hooks1 = createBashConcurrencyHooks(realGate, fakeLogger, {
      queryScope: { scopeId: 'cc-query-1', signal: fence1.signal },
    });
    const hooks2 = createBashConcurrencyHooks(realGate, fakeLogger, {
      queryScope: { scopeId: 'cc-query-2', signal: fence2.signal },
    });

    await hooks1.PreToolUse![0].hooks[0](preToolUseInput('Bash'), 'q1-tool-1', hookOptions);
    const queuedQ1 = hooks1.PreToolUse![0].hooks[0](
      preToolUseInput('Bash'),
      'q1-tool-2',
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 1 });

    fence1.abort();
    realGate.releaseSession('cc-query-1', 'query-closed');
    await expect(queuedQ1).resolves.toEqual({ continue: true });
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });

    await hooks2.PreToolUse![0].hooks[0](preToolUseInput('Bash'), 'q2-tool-1', hookOptions);
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 0 });

    await hooks1.PreToolUse![0].hooks[0](preToolUseInput('Bash'), 'q1-late-tool', hookOptions);
    await hooks1.SessionEnd![0].hooks[0](
      { ...baseInput, hook_event_name: 'SessionEnd', reason: 'other' } as never,
      undefined,
      hookOptions,
    );
    await hooks1.PostToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: {},
        tool_use_id: 'q2-tool-1',
      } as never,
      'q2-tool-1',
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 0 });

    await hooks2.PostToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: {},
        tool_use_id: 'q2-tool-1',
      } as never,
      'q2-tool-1',
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('forwards agent_id as subagentId when acquiring a slot', async () => {
    const gate = makeGate();
    const hooks = createBashConcurrencyHooks(gate, fakeLogger);
    await hooks.PreToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo hi' },
        agent_id: 'subagent-42',
      } as never,
      'tool-sub',
      hookOptions,
    );
    expect(gate.acquire).toHaveBeenCalledWith({
      toolUseId: 'tool-sub',
      sessionId: 'session-1',
      signal: hookOptions.signal,
      subagentId: 'subagent-42',
    });
  });

  it('prevents cross-query slot collision when two active queries reuse the same toolUseID', async () => {
    const realGate = createCommandConcurrencyGate({
      readMaxConcurrent: () => 1,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    const fence1 = new AbortController();
    const fence2 = new AbortController();
    const hooks1 = createBashConcurrencyHooks(realGate, fakeLogger, {
      queryScope: { scopeId: 'cc-query-1', signal: fence1.signal },
    });
    const hooks2 = createBashConcurrencyHooks(realGate, fakeLogger, {
      queryScope: { scopeId: 'cc-query-2', signal: fence2.signal },
    });

    await hooks1.PreToolUse![0].hooks[0](preToolUseInput('Bash'), 'call_42', hookOptions);
    let q2Admitted = false;
    const q2Pending = hooks2.PreToolUse![0].hooks[0](
      preToolUseInput('Bash'),
      'call_42',
      hookOptions,
    ).then((res) => {
      q2Admitted = true;
      return res;
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(q2Admitted).toBe(false);
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 1 });

    await hooks1.PostToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: {},
        tool_use_id: 'call_42',
      } as never,
      'call_42',
      hookOptions,
    );
    await expect(q2Pending).resolves.toEqual({ continue: true });
    expect(q2Admitted).toBe(true);
    expect(realGate.snapshot()).toEqual({ running: 1, queued: 0 });

    await hooks2.PostToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PostToolUse',
        tool_name: 'Bash',
        tool_input: {},
        tool_use_id: 'call_42',
      } as never,
      'call_42',
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });
  });

  it('releases only the stopped subagent on SubagentStop and ignores late SubagentStop after retirement', async () => {
    const realGate = createCommandConcurrencyGate({
      readMaxConcurrent: () => 3,
      log: { info: vi.fn(), warn: vi.fn(), debug: vi.fn() },
    });
    const fence = new AbortController();
    const hooks = createBashConcurrencyHooks(realGate, fakeLogger, {
      queryScope: { scopeId: 'cc-query-sub', signal: fence.signal },
    });

    await hooks.PreToolUse![0].hooks[0](preToolUseInput('Bash'), 'main-tool', hookOptions);
    await hooks.PreToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo a' },
        agent_id: 'agent-a',
      } as never,
      'sub-a-tool',
      hookOptions,
    );
    await hooks.PreToolUse![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'PreToolUse',
        tool_name: 'Bash',
        tool_input: { command: 'echo b' },
        agent_id: 'agent-b',
      } as never,
      'sub-b-tool',
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 3, queued: 0 });

    await hooks.SubagentStop![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'SubagentStop',
        agent_id: 'agent-a',
      } as never,
      undefined,
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 2, queued: 0 });

    fence.abort();
    await hooks.SubagentStop![0].hooks[0](
      {
        ...baseInput,
        hook_event_name: 'SubagentStop',
        agent_id: 'agent-b',
      } as never,
      undefined,
      hookOptions,
    );
    expect(realGate.snapshot()).toEqual({ running: 2, queued: 0 });

    realGate.releaseSession('cc-query-sub', 'cleanup');
    expect(realGate.snapshot()).toEqual({ running: 0, queued: 0 });
  });
});

describe('mergeClaudeHooks', () => {
  it('concatenates matchers of the same event and keeps distinct events', () => {
    const a = {
      PreToolUse: [{ matcher: 'Read', hooks: [vi.fn()] }],
    };
    const b = {
      PreToolUse: [{ matcher: 'Bash', hooks: [vi.fn()] }],
      SessionEnd: [{ hooks: [vi.fn()] }],
    };
    const merged = mergeClaudeHooks(a, b);
    expect(merged.PreToolUse?.map((m) => m.matcher)).toEqual(['Read', 'Bash']);
    expect(merged.SessionEnd).toHaveLength(1);
  });

  it('skips empty matcher arrays', () => {
    const merged = mergeClaudeHooks({ PreToolUse: [] }, {});
    expect(merged.PreToolUse).toBeUndefined();
  });
});
