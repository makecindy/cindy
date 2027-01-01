import { describe, expect, it, vi } from 'vitest';

import type { Logger } from '@cindy/maker-core';
import { SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON } from '@cindy/maker-core';

import { createMacosHeadlessChromeShellGuardHooks } from '../claude-hooks/macos-headless-chrome-shell-guard-hook';

const hookOptions = { signal: new AbortController().signal };

function preToolUseInput(toolName: string, command: unknown): never {
  return {
    session_id: 'session-1',
    transcript_path: '/tmp/t',
    cwd: '/tmp',
    hook_event_name: 'PreToolUse',
    tool_name: toolName,
    tool_input: { command },
    tool_use_id: 'tool-1',
  } as never;
}

describe('createMacosHeadlessChromeShellGuardHooks', () => {
  const headlessChrome = `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/out.png http://127.0.0.1:3000`;

  it('denies macOS desktop Chrome headless invocations on darwin with actionable alternatives', async () => {
    const hook = createMacosHeadlessChromeShellGuardHooks(undefined, { platform: 'darwin' })
      .PreToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error('expected guard hook');

    await expect(hook(preToolUseInput('Bash', headlessChrome), 'tool-1', hookOptions)).resolves.toEqual({
      continue: true,
      hookSpecificOutput: {
        hookEventName: 'PreToolUse',
        permissionDecision: 'deny',
        permissionDecisionReason: SHELL_MACOS_HEADLESS_CHROME_DENIAL_REASON,
      },
    });
  });

  it('is a no-op on non-darwin platforms', async () => {
    for (const platform of ['linux', 'win32'] as const) {
      const hook = createMacosHeadlessChromeShellGuardHooks(undefined, { platform })
        .PreToolUse?.[0]?.hooks[0];
      if (!hook) throw new Error('expected guard hook');
      await expect(hook(preToolUseInput('Bash', headlessChrome), 'tool-1', hookOptions)).resolves.toEqual({
        continue: true,
      });
    }
  });

  it('logs the denial metadata without leaking raw command text', async () => {
    const warn = vi.fn();
    const logger = { warn } as unknown as Logger;
    const hook = createMacosHeadlessChromeShellGuardHooks(logger, { platform: 'darwin' })
      .PreToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error('expected guard hook');
    const secret = 'secret-preview-token-123';

    await hook(
      preToolUseInput(
        'Bash',
        `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --headless=new --screenshot=/tmp/a.png http://127.0.0.1:3000/?token=${secret}`,
      ),
      'tool-1',
      hookOptions,
    );

    expect(warn).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(warn.mock.calls)).not.toContain(secret);
    expect(warn.mock.calls[0]![1]).toMatchObject({ toolUseId: 'tool-1' });
  });

  it('passes through safe commands, other tools, and malformed inputs', async () => {
    const hook = createMacosHeadlessChromeShellGuardHooks(undefined, { platform: 'darwin' })
      .PreToolUse?.[0]?.hooks[0];
    if (!hook) throw new Error('expected guard hook');

    await expect(
      hook(
        preToolUseInput('Bash', 'chrome-headless-shell --headless --screenshot=/tmp/a.png http://127.0.0.1:3000'),
        'tool-1',
        hookOptions,
      ),
    ).resolves.toEqual({ continue: true });
    await expect(
      hook(
        preToolUseInput('Bash', `"/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" --version`),
        'tool-1',
        hookOptions,
      ),
    ).resolves.toEqual({ continue: true });
    await expect(
      hook(preToolUseInput('BashOutput', headlessChrome), 'tool-1', hookOptions),
    ).resolves.toEqual({ continue: true });
    await expect(hook(preToolUseInput('Bash', 123), 'tool-1', hookOptions)).resolves.toEqual({
      continue: true,
    });
  });
});
