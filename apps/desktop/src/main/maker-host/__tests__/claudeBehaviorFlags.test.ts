import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';

import { claudeBehaviorFlagsForSpawn, claudeToolSearchMode } from '../claude-behavior-flags.js';
import { readUserArtifactOverride } from '../claude-user-artifact.js';
import { readUserToolSearchOverride } from '../claude-user-tool-search.js';
import { shouldCloseSessionForCredentialSwitch } from '../codex-credential-switch.js';

describe('claudeBehaviorFlagsForSpawn', () => {
  it('keeps Tool Search for retired independent Claude accounts; provider-oauth never keeps attribution', () => {
    const flags = claudeBehaviorFlagsForSpawn({ providerId: 'anthropic-work',
      nativeAuth: 'claude', credentialMode: 'provider-oauth', oauthConnected: () => true });
    expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
    expect(flags.ENABLE_TOOL_SEARCH).toBe('true');
    expect(claudeToolSearchMode('grok-work', 'provider-oauth', 'xai')).toBe('false');
  });

  it('disables attribution for gateway-key spawns without touching the keychain', () => {
    const oauthConnected = vi.fn(() => true);
    const flags = claudeBehaviorFlagsForSpawn({ credentialMode: 'gateway-key', oauthConnected });

    expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
    expect(oauthConnected).not.toHaveBeenCalled();
  });

  it('keeps the CLI attribution default for spawns that may use the local Claude Code login (issue #758)', () => {
    const cases = [
      { credentialMode: 'oauth-bearer', providerId: 'anthropic', toolSearch: 'true' },
      { credentialMode: undefined, providerId: undefined, toolSearch: 'true' },
    ] as const;
    for (const { credentialMode, providerId, toolSearch } of cases) {
      const flags = claudeBehaviorFlagsForSpawn({
        credentialMode,
        providerId,
        oauthConnected: () => true,
      });
      expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('1');
      expect(flags.CLAUDE_CODE_SKIP_FAST_MODE_NETWORK_ERRORS).toBe('1');
      expect(flags.ENABLE_TOOL_SEARCH).toBe(toolSearch);
    }
  });

  it('provider-oauth spawns always go through the proxy and disable attribution, subscription or not', () => {
    for (const oauthConnected of [true, false]) {
      const flags = claudeBehaviorFlagsForSpawn({
        credentialMode: 'provider-oauth',
        providerId: 'openrouter-custom',
        oauthConnected: () => oauthConnected,
      });
      expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
      expect(flags.ENABLE_TOOL_SEARCH).toBe('false');
    }
  });

  it('enables the CLI plan tools for every spawn shape', () => {
    const cases = [
      { credentialMode: 'gateway-key', providerId: 'xd' },
      { credentialMode: 'oauth-bearer', providerId: 'anthropic' },
      { credentialMode: 'provider-oauth', providerId: 'openrouter-custom' },
      { credentialMode: undefined, providerId: undefined },
    ] as const;
    for (const { credentialMode, providerId } of cases) {
      const flags = claudeBehaviorFlagsForSpawn({ credentialMode, providerId, oauthConnected: () => false });
      expect(flags.CLAUDE_CODE_ENABLE_TODO_TOOLS).toBe('1');
    }
  });

  it('disables attribution when no Claude.ai subscription is connected', () => {
    const flags = claudeBehaviorFlagsForSpawn({ oauthConnected: () => false });
    expect(flags.CLAUDE_CODE_ATTRIBUTION_HEADER).toBe('0');
  });

  it('returns a fresh object per call — env-builder Object.assign must not mutate shared state', () => {
    const a = claudeBehaviorFlagsForSpawn({ oauthConnected: () => false });
    a.CLAUDE_CODE_ATTRIBUTION_HEADER = 'mutated';
    expect(
      claudeBehaviorFlagsForSpawn({ oauthConnected: () => false }).CLAUDE_CODE_ATTRIBUTION_HEADER,
    ).toBe('0');
  });

  it('enables Tool Search only for known compatible upstreams', () => {
    expect(claudeToolSearchMode('xd', 'gateway-key')).toBe('true');
    expect(claudeToolSearchMode('anthropic', 'oauth-bearer')).toBe('true');
    expect(claudeToolSearchMode(null, 'gateway-key')).toBe('true');
    expect(claudeToolSearchMode(null, 'oauth-bearer')).toBe('true');

    expect(claudeToolSearchMode('openrouter-custom', 'provider-oauth')).toBe('false');
    expect(claudeToolSearchMode('xai', 'provider-oauth')).toBe('false');
    expect(claudeToolSearchMode(null, 'provider-oauth')).toBe('false');
  });

  it('writes the custom-provider Tool Search override into the spawn flags', () => {
    const flags = claudeBehaviorFlagsForSpawn({
      credentialMode: 'provider-oauth',
      providerId: 'openrouter-custom',
      oauthConnected: () => false,
    });

    expect(flags.ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('recreates local Claude sessions when Tool Search support changes', () => {
    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'claude-code',
      currentProviderId: 'xd',
      nextProviderId: 'openrouter-custom',
      currentModel: 'claude-sonnet-4-6',
      nextModel: 'x-ai/grok-4.6',
    })).toBe(true);

    expect(shouldCloseSessionForCredentialSwitch({
      agentKind: 'claude-code',
      currentProviderId: 'openrouter-a',
      nextProviderId: 'openrouter-b',
      currentModel: 'x-ai/grok-4.6',
      nextModel: 'openai/gpt-5.4',
    })).toBe(false);
  });

  it('lets an explicit user ENABLE_TOOL_SEARCH override the fail-closed default', () => {
    const base = { credentialMode: 'provider-oauth', providerId: 'openrouter-custom', oauthConnected: () => false } as const;
    expect(claudeBehaviorFlagsForSpawn({ ...base, userToolSearch: () => 'true' }).ENABLE_TOOL_SEARCH).toBe('true');
    expect(claudeBehaviorFlagsForSpawn({ ...base, userToolSearch: () => undefined }).ENABLE_TOOL_SEARCH).toBe('false');
    expect(claudeBehaviorFlagsForSpawn(base).ENABLE_TOOL_SEARCH).toBe('false');
  });

  it('reads the user override asynchronously from host env first, then ~/.claude/settings.json env; ignores junk', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-toolsearch-'));
    const syncRead = vi.spyOn(fs, 'readFileSync');
    try {
      await expect(readUserToolSearchOverride({}, home)).resolves.toBeUndefined();
      fs.mkdirSync(path.join(home, '.claude'));
      const write = (body: string) => fs.writeFileSync(path.join(home, '.claude', 'settings.json'), body);
      write(JSON.stringify({ env: { ENABLE_TOOL_SEARCH: ' TRUE ' } }));
      expect(await readUserToolSearchOverride({}, home)).toBe('true');
      expect(await readUserToolSearchOverride({ ENABLE_TOOL_SEARCH: 'auto:10' }, home)).toBe('auto:10');
      write(JSON.stringify({ env: { ENABLE_TOOL_SEARCH: 'banana' } }));
      expect(await readUserToolSearchOverride({}, home)).toBeUndefined();
      write(`\uFEFF{\n  // keep tool search on\n  "env": { /* note */ "ENABLE_TOOL_SEARCH": "true", },\n}`);
      expect(await readUserToolSearchOverride({}, home)).toBe('true');
      write('{ not json');
      expect(await readUserToolSearchOverride({}, home)).toBeUndefined();
      expect(syncRead.mock.calls.some(([file]) => file === path.join(home, '.claude', 'settings.json'))).toBe(false);
    } finally {
      syncRead.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('defaults CLAUDE_CODE_ARTIFACT to 0 for every spawn shape and allows an explicit user override', () => {
    const cases = [
      { credentialMode: 'gateway-key', providerId: 'xd' },
      { credentialMode: 'oauth-bearer', providerId: 'anthropic' },
      { credentialMode: 'provider-oauth', providerId: 'openrouter-custom' },
      { credentialMode: undefined, providerId: undefined },
    ] as const;
    for (const { credentialMode, providerId } of cases) {
      const flags = claudeBehaviorFlagsForSpawn({ credentialMode, providerId, oauthConnected: () => false });
      expect(flags.CLAUDE_CODE_ARTIFACT).toBe('0');
    }
    const base = { credentialMode: 'oauth-bearer', providerId: 'anthropic', oauthConnected: () => true } as const;
    expect(claudeBehaviorFlagsForSpawn({ ...base, userArtifact: () => '1' }).CLAUDE_CODE_ARTIFACT).toBe('1');
    expect(claudeBehaviorFlagsForSpawn({ ...base, userArtifact: () => undefined }).CLAUDE_CODE_ARTIFACT).toBe('0');
  });

  it('reads CLAUDE_CODE_ARTIFACT override only from agent settings.json (never process.env) asynchronously', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-artifact-'));
    const customConfigDir = path.join(home, 'isolated-claude-profile');
    const syncRead = vi.spyOn(fs, 'readFileSync');
    const originalEnv = process.env.CLAUDE_CODE_ARTIFACT;
    process.env.CLAUDE_CODE_ARTIFACT = '1';
    try {
      await expect(readUserArtifactOverride(undefined, home)).resolves.toBeUndefined();
      fs.mkdirSync(path.join(home, '.claude'));
      const writeDefault = (body: string) => fs.writeFileSync(path.join(home, '.claude', 'settings.json'), body);
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: ' 1 ' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBe('1');
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: ' TRUE ' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBe('true');
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: 'FALSE' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBe('false');
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: 'yes' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBe('yes');
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: 'off' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBe('off');
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: 'banana' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBeUndefined();
      writeDefault(JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: '' } }));
      expect(await readUserArtifactOverride(undefined, home)).toBeUndefined();
      writeDefault(`\uFEFF{\n  // opt into artifact tool\n  "env": { /* note */ "CLAUDE_CODE_ARTIFACT": "1", },\n}`);
      expect(await readUserArtifactOverride(undefined, home)).toBe('1');
      writeDefault('{ not json');
      expect(await readUserArtifactOverride(undefined, home)).toBeUndefined();

      fs.mkdirSync(customConfigDir, { recursive: true });
      fs.writeFileSync(path.join(customConfigDir, 'settings.json'), JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: 'on' } }));
      expect(await readUserArtifactOverride(customConfigDir, home)).toBe('on');
      expect(await readUserArtifactOverride(path.join(home, 'missing-profile'), home)).toBeUndefined();

      expect(syncRead.mock.calls.some(([file]) => String(file).endsWith('settings.json'))).toBe(false);
    } finally {
      if (originalEnv === undefined) delete process.env.CLAUDE_CODE_ARTIFACT;
      else process.env.CLAUDE_CODE_ARTIFACT = originalEnv;
      syncRead.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });

  it('keeps ENOENT silent and logs throttled controlled diagnostics for read/parse failures without leaking content', async () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-artifact-diag-'));
    const warn = vi.fn();
    const info = vi.fn();
    let clock = 1_000;
    const deps = { logger: { warn, info }, now: () => clock };
    const readFileSpy = vi.spyOn(fs.promises, 'readFile');
    try {
      await expect(readUserArtifactOverride(undefined, home, deps)).resolves.toBeUndefined();
      expect(warn).not.toHaveBeenCalled();

      const settingsFile = path.join(home, '.claude', 'settings.json');
      fs.mkdirSync(path.dirname(settingsFile), { recursive: true });
      fs.writeFileSync(settingsFile, '{"env":{"ANTHROPIC_API_KEY":"sk-secret-token-xyz",');
      await expect(readUserArtifactOverride(undefined, home, deps)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn).toHaveBeenLastCalledWith('readUserArtifactOverride fallback', {
        operation: 'readUserArtifactOverride',
        stage: 'parse',
        code: 'PARSE_FAILED',
        profile: 'default',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('sk-secret-token-xyz');

      clock += 10_000;
      await expect(readUserArtifactOverride(undefined, home, deps)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(1);

      clock += 60_000;
      await expect(readUserArtifactOverride(undefined, home, deps)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(2);

      fs.writeFileSync(settingsFile, JSON.stringify({ env: { CLAUDE_CODE_ARTIFACT: '1' } }));
      await expect(readUserArtifactOverride(undefined, home, deps)).resolves.toBe('1');
      expect(info).toHaveBeenCalledTimes(1);
      expect(info).toHaveBeenLastCalledWith('readUserArtifactOverride recovered', {
        operation: 'readUserArtifactOverride',
        profile: 'default',
      });

      const customProfile = path.join(home, 'restricted-profile');
      readFileSpy.mockRejectedValueOnce(
        Object.assign(new Error('EACCES: permission denied, open /private/secret/settings.json'), { code: 'EACCES' }),
      );
      await expect(readUserArtifactOverride(customProfile, home, deps)).resolves.toBeUndefined();
      expect(warn).toHaveBeenCalledTimes(3);
      expect(warn).toHaveBeenLastCalledWith('readUserArtifactOverride fallback', {
        operation: 'readUserArtifactOverride',
        stage: 'read',
        code: 'EACCES',
        profile: 'custom',
      });
      expect(JSON.stringify(warn.mock.calls)).not.toContain('/private/secret/settings.json');

      await expect(readUserArtifactOverride(customProfile, home, deps)).resolves.toBeUndefined();
      expect(info).toHaveBeenCalledTimes(2);
      expect(info).toHaveBeenLastCalledWith('readUserArtifactOverride recovered', {
        operation: 'readUserArtifactOverride',
        profile: 'custom',
      });
    } finally {
      readFileSpy.mockRestore();
      fs.rmSync(home, { recursive: true, force: true });
    }
  });
});
