import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { convertHooks } from '../converters/hooks.js';
import { detect } from '../detector.js';
import type { MigrationItem } from '../types.js';

let wd: string;

beforeEach(async () => {
  wd = await fs.mkdtemp(path.join(os.tmpdir(), 'xagent-hooks-'));
});
afterEach(async () => {
  vi.restoreAllMocks();
  await fs.rm(wd, { recursive: true, force: true });
});

function toCodexItem(): MigrationItem {
  return {
    id: 'hooks:0',
    kind: 'hooks',
    direction: 'to-codex',
    label: 'hooks',
    source: path.join(wd, '.claude', 'hooks'),
    target: path.join(wd, '.codex', 'hooks.json'),
  };
}
function toClaudeItem(): MigrationItem {
  return {
    id: 'hooks:0',
    kind: 'hooks',
    direction: 'to-claude',
    label: 'hooks',
    source: path.join(wd, '.codex', 'hooks.json'),
    target: path.join(wd, '.claude', 'settings.json'),
  };
}

async function writeConfig(relativePath: string, contents: string): Promise<void> {
  const file = path.join(wd, relativePath);
  await fs.mkdir(path.dirname(file), { recursive: true });
  await fs.writeFile(file, contents);
}

const commandGroup = (...commands: string[]) => [{
  hooks: commands.map((command) => ({ type: 'command', command })),
}];

async function pendingHooks(agentKind: 'codex' | 'claude-code' = 'codex') {
  return (await detect({ workingDir: wd, agentKind })).items.find((item) => item.kind === 'hooks');
}

describe('hooks migration — incremental detection (#8858)', () => {
  it.each(['json', 'toml'] as const)('recognizes equivalent %s hooks without script directories and leaves them unchanged', async (format) => {
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('true') } }));
    const file = format === 'json' ? '.codex/hooks.json' : '.codex/config.toml';
    const contents = format === 'json'
      ? JSON.stringify({ description: 'keep', hooks: { Stop: commandGroup('true') } })
      : '# keep comments\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "true"\n';
    await writeConfig(file, contents);

    expect(await pendingHooks()).toBeUndefined();
    expect((await convertHooks(toCodexItem())).status).toBe('skipped');
    expect(await fs.readFile(path.join(wd, file), 'utf8')).toBe(contents);
    await expect(fs.stat(path.join(wd, '.codex', 'hooks'))).rejects.toMatchObject({ code: 'ENOENT' });
    if (format === 'toml') {
      await expect(fs.stat(path.join(wd, '.codex', 'hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
  });

  it.each(['codex', 'claude-code'] as const)('settings-only conversion to %s stops prompting on the next detection', async (agentKind) => {
    const hooks = { Stop: commandGroup('true') };
    await writeConfig(agentKind === 'codex' ? '.claude/settings.json' : '.codex/hooks.json', JSON.stringify({ hooks }));
    const item = await pendingHooks(agentKind);
    expect(item).toBeDefined();
    expect((await convertHooks(item!)).status).toBe('success');
    expect(await pendingHooks(agentKind)).toBeUndefined();
  });

  it.each(['codex', 'claude-code'] as const)('to %s discovers a missing script even when both directories and configs exist', async (agentKind) => {
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('sh .claude/hooks/new.sh') } }));
    await writeConfig('.codex/hooks.json', JSON.stringify({ hooks: { Stop: commandGroup('sh ".codex/hooks/new.sh"') } }));
    await fs.mkdir(path.join(wd, '.claude', 'hooks'), { recursive: true });
    await fs.mkdir(path.join(wd, '.codex', 'hooks'), { recursive: true });
    const source = agentKind === 'codex' ? '.claude' : '.codex';
    const target = agentKind === 'codex' ? '.codex' : '.claude';
    await writeConfig(`${source}/hooks/new.sh`, 'echo new');
    await writeConfig(`${source}/hooks/existing.sh`, 'source version');
    await writeConfig(`${target}/hooks/existing.sh`, 'user version');

    const item = await pendingHooks(agentKind);
    expect(item).toBeDefined();
    expect((await convertHooks(item!)).status).toBe('success');
    expect(await fs.readFile(path.join(wd, target, 'hooks', 'new.sh'), 'utf8')).toBe('echo new');
    expect(await fs.readFile(path.join(wd, target, 'hooks', 'existing.sh'), 'utf8')).toBe('user version');
    expect(await pendingHooks(agentKind)).toBeUndefined();
  });

  it.each(['codex', 'claude-code'] as const)('to %s adds missing events while keeping existing event arrays unchanged', async (agentKind) => {
    const source = { Stop: commandGroup('echo old', 'echo new'), SessionStart: commandGroup('echo start') };
    const target = { Stop: commandGroup('echo old', 'echo custom') };
    await writeConfig('.claude/settings.json', JSON.stringify({ permissions: 'keep', hooks: agentKind === 'codex' ? source : target }));
    await writeConfig('.codex/hooks.json', JSON.stringify({ description: 'keep', hooks: agentKind === 'codex' ? target : source }));

    const item = await pendingHooks(agentKind);
    expect(item).toBeDefined();
    expect((await convertHooks(item!)).status).toBe('success');
    const file = agentKind === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
    const result = JSON.parse(await fs.readFile(path.join(wd, file), 'utf8'));
    expect(result.hooks.Stop).toEqual(target.Stop);
    expect(result.hooks.SessionStart).toEqual(source.SessionStart);
    expect(agentKind === 'codex' ? result.description : result.permissions).toBe('keep');
    expect(await pendingHooks(agentKind)).toBeUndefined();
  });

  it('keeps an existing TOML event unchanged and does not create JSON for different source handlers', async () => {
    const toml = '# keep\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "true"\n';
    await writeConfig('.codex/config.toml', toml);
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('true', 'echo new') } }));
    expect(await pendingHooks()).toBeUndefined();
    expect((await convertHooks(toCodexItem())).status).toBe('skipped');
    await expect(fs.stat(path.join(wd, '.codex', 'hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(wd, '.codex', 'config.toml'), 'utf8')).toBe(toml);
  });

  it.each(['json', 'toml'] as const)('fills only the missing script referenced by an existing %s event', async (format) => {
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: {
      Stop: commandGroup('sh .claude/hooks/new.sh', 'sh .claude/hooks/other.sh'),
    } }));
    await writeConfig('.claude/hooks/new.sh', 'echo new');
    await writeConfig('.claude/hooks/other.sh', 'echo other');
    const file = format === 'toml' ? '.codex/config.toml' : '.codex/hooks.json';
    const contents = format === 'toml'
      ? '# preserve this comment\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "sh .codex/hooks/new.sh"\n'
      : JSON.stringify({ hooks: { Stop: commandGroup('sh .codex/hooks/new.sh') } });
    await writeConfig(file, contents);

    const item = await pendingHooks();
    expect(item?.subItems?.map(entry => entry.name)).toEqual(['new.sh']);
    await writeConfig(file, contents.replace('new.sh', 'unrelated.sh'));
    expect((await convertHooks(item!)).status).toBe('skipped');
    await expect(fs.stat(path.join(wd, '.codex', 'hooks'))).rejects.toMatchObject({ code: 'ENOENT' });
    await writeConfig(file, contents);
    expect((await convertHooks(item!)).status).toBe('success');
    expect(await fs.readFile(path.join(wd, file), 'utf8')).toBe(contents);
    expect(await fs.readdir(path.join(wd, '.codex', 'hooks'))).toEqual(['new.sh']);
    expect(await fs.readFile(path.join(wd, '.codex', 'hooks', 'new.sh'), 'utf8')).toBe('echo new');
    if (format === 'toml') {
      await expect(fs.stat(path.join(wd, '.codex', 'hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    }
    expect(await pendingHooks()).toBeUndefined();
  });

  it('adds only a missing event when the other event is already present in TOML', async () => {
    const toml = '# keep\n[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "true"\n';
    const sessionStart = commandGroup('echo start');
    await writeConfig('.codex/config.toml', toml);
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('echo different'), SessionStart: sessionStart } }));
    const item = await pendingHooks();
    expect(item).toBeDefined();
    expect((await convertHooks(item!)).status).toBe('success');
    const result = JSON.parse(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8'));
    expect(result.hooks).toEqual({ SessionStart: sessionStart });
    expect(await fs.readFile(path.join(wd, '.codex', 'config.toml'), 'utf8')).toBe(toml);
    expect(await pendingHooks()).toBeUndefined();
  });

  it.each(['codex', 'claude-code'] as const)('to %s skips an existing event with omitted versus empty matcher', async (agentKind) => {
    const source = { Stop: commandGroup('true') };
    const target = { Stop: [{ matcher: '', hooks: commandGroup('true')[0].hooks }] };
    const targetFile = agentKind === 'codex' ? '.codex/hooks.json' : '.claude/settings.json';
    const contents = JSON.stringify({ hooks: target });
    await writeConfig(agentKind === 'codex' ? '.claude/settings.json' : '.codex/hooks.json', JSON.stringify({ hooks: source }));
    await writeConfig(targetFile, contents);

    expect(await pendingHooks(agentKind)).toBeUndefined();
    expect((await convertHooks(agentKind === 'codex' ? toCodexItem() : toClaudeItem())).status).toBe('skipped');
    expect(await fs.readFile(path.join(wd, targetFile), 'utf8')).toBe(contents);
  });

  it('preserves a target event whose matcher differs from the source', async () => {
    const group = { matcher: 'Bash', hooks: commandGroup('true')[0].hooks };
    const original = { ...group, matcher: 'Read' };
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: [group] } }));
    const contents = JSON.stringify({ hooks: { PreToolUse: [original] } });
    await writeConfig('.codex/hooks.json', contents);
    expect(await pendingHooks()).toBeUndefined();
    expect((await convertHooks(toCodexItem())).status).toBe('skipped');
    expect(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8')).toBe(contents);
  });

  it('can import native TOML hooks into Claude without copying JSON metadata as events', async () => {
    await writeConfig('.codex/config.toml', '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = "true"\n');
    await writeConfig('.codex/hooks.json', JSON.stringify({ description: 'metadata only' }));
    const item = await pendingHooks('claude-code');
    expect(item).toBeDefined();
    expect((await convertHooks(item!)).status).toBe('success');
    const result = JSON.parse(await fs.readFile(path.join(wd, '.claude', 'settings.json'), 'utf8'));
    expect(result.hooks).toEqual({ Stop: commandGroup('true') });
    expect(await pendingHooks('claude-code')).toBeUndefined();
  });

  it('deduplicates a shared script command from JSON and TOML before reverse path rewriting', async () => {
    await writeConfig('.codex/config.toml', '[[hooks.Stop]]\n[[hooks.Stop.hooks]]\ntype = "command"\ncommand = ".codex/hooks/done.sh"\n');
    await writeConfig('.codex/hooks.json', JSON.stringify({ hooks: { Stop: commandGroup('.codex/hooks/done.sh') } }));
    expect((await convertHooks(toClaudeItem())).status).toBe('success');
    const result = JSON.parse(await fs.readFile(path.join(wd, '.claude', 'settings.json'), 'utf8'));
    expect(result.hooks.Stop).toEqual(commandGroup('.claude/hooks/done.sh'));
    expect(await pendingHooks('claude-code')).toBeUndefined();
  });

  it.each(['', '# hooks only in a comment', '[hooks]', 'model = "example"'])('does not treat empty, missing or invalid TOML hooks as coverage: %j', async (toml) => {
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('true') } }));
    await writeConfig('.codex/config.toml', toml);
    expect(await pendingHooks()).toBeDefined();
  });

  it.each(['[[hooks.Stop]]\nbroken = [', '[hooks]\nStop = "invalid"'])('refuses malformed native hooks without modifying the target: %j', async (toml) => {
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('true') } }));
    await writeConfig('.codex/config.toml', toml);
    await writeConfig('.claude/hooks/new.sh', 'echo new');
    expect(await pendingHooks()).toBeUndefined();
    expect((await convertHooks(toCodexItem())).status).toBe('failed');
    expect(await fs.readFile(path.join(wd, '.codex', 'config.toml'), 'utf8')).toBe(toml);
    await expect(fs.stat(path.join(wd, '.codex', 'hooks.json'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.stat(path.join(wd, '.codex', 'hooks', 'new.sh'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['codex', 'claude-code'] as const)('empty source settings and directories do not prompt %s', async (agentKind) => {
    const source = agentKind === 'codex' ? '.claude' : '.codex';
    await fs.mkdir(path.join(wd, source, 'hooks'), { recursive: true });
    await writeConfig(`${source}/${agentKind === 'codex' ? 'settings.json' : 'hooks.json'}`, JSON.stringify({ hooks: {} }));
    expect(await pendingHooks(agentKind)).toBeUndefined();
  });
});

describe('Claude command hooks offered to Codex', () => {
  const guard = [
    'import json',
    'import sys',
    'command = json.load(sys.stdin).get("tool_input", {}).get("command", "")',
    'if command == "blocked":',
    '    print(json.dumps({"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "deny"}}))',
  ].join('\n');
  const sourceCommand = 'python3 "$CLAUDE_PROJECT_DIR/.claude/hooks/policy.py"';
  const legacyCommand = sourceCommand.replace('.claude/', '.codex/');
  const bash = (...commands: string[]) => [{ matcher: 'Bash', ...commandGroup(...commands)[0] }];
  const edit = [{ matcher: 'Edit|Write', ...commandGroup('jq -r .tool_input.file_path')[0] }];

  it('offers and writes only the compatible command and its referenced script', async () => {
    await fs.mkdir(path.join(wd, '.git'));
    await writeConfig('.claude/hooks/policy.py', guard);
    await writeConfig('.claude/hooks/unrelated.py', 'pass');
    await writeConfig('.claude/hooks/ask.py', guard.replace('"deny"', '"ask"'));
    await writeConfig('.claude/hooks/path.py', guard.replace('"command"', '"file_path"'));
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: {
      PreToolUse: [...bash(sourceCommand, sourceCommand.replace('policy.py', 'ask.py'), sourceCommand.replace('policy.py', 'path.py')), ...edit],
      PostToolUse: edit,
    } }));
    const item = await pendingHooks();
    expect(item?.subItems?.map(entry => entry.name)).toEqual(['policy.py']);
    expect((await convertHooks(item!)).status).toBe('success');
    const { hooks } = JSON.parse(await fs.readFile(toCodexItem().target, 'utf8'));
    expect(Object.keys(hooks)).toEqual(['PreToolUse']);
    expect(hooks.PreToolUse).toHaveLength(1);
    expect(hooks.PreToolUse[0].hooks).toHaveLength(1);
    expect(hooks.PreToolUse[0].hooks[0].command).not.toContain('CLAUDE_PROJECT_DIR');
    expect(await fs.readdir(path.join(wd, '.codex/hooks'))).toEqual(['policy.py']);
    expect(await pendingHooks()).toBeUndefined();
  });

  it('skips an edit-only, unsupported or unreferenced script even on a stale convert request', async () => {
    await writeConfig('.claude/hooks/format.py', 'pass');
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: {
      PostToolUse: edit, Notification: commandGroup('true'),
      PreToolUse: [{ matcher: 'Bash', hooks: [{ type: 'prompt', prompt: 'check' }] }],
    } }));
    expect(await pendingHooks()).toBeUndefined();
    expect((await convertHooks(toCodexItem())).status).toBe('skipped');
    await expect(fs.stat(path.join(wd, '.codex'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it('repairs an exact old path, preserves other events, and rechecks user edits after detection', async () => {
    await fs.mkdir(path.join(wd, '.git'));
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { PreToolUse: bash(sourceCommand), PostToolUse: edit } }));
    await writeConfig('.claude/hooks/policy.py', guard);
    await writeConfig('.codex/hooks/policy.py', guard);
    const legacy = JSON.stringify({ description: 'keep', hooks: { PreToolUse: bash(legacyCommand), PostToolUse: edit } });
    await writeConfig('.codex/hooks.json', legacy);
    const item = await pendingHooks();
    expect(item).toBeDefined();
    await writeConfig('.codex/hooks/policy.py', '# hand-edited');
    expect((await convertHooks(item!)).status).toBe('skipped');
    expect(await fs.readFile(item!.target, 'utf8')).toBe(legacy);
    await writeConfig('.codex/hooks/policy.py', guard);
    const edited = legacy.replace('CLAUDE_PROJECT_DIR', 'CUSTOM_DIR');
    await writeConfig('.codex/hooks.json', edited);
    expect(await pendingHooks()).toBeUndefined();
    expect((await convertHooks(item!)).status).toBe('skipped');
    expect(await fs.readFile(item!.target, 'utf8')).toBe(edited);
    await writeConfig('.codex/hooks.json', legacy);
    expect((await convertHooks(item!)).status).toBe('success');
    const repaired = JSON.parse(await fs.readFile(item!.target, 'utf8'));
    expect(repaired.description).toBe('keep');
    expect(repaired.hooks.PostToolUse).toEqual(edit);
    expect(repaired.hooks.PreToolUse[0].hooks[0].command).not.toContain('CLAUDE_PROJECT_DIR');
    expect(await pendingHooks()).toBeUndefined();
  });
});

describe('convertHooks — to-codex', () => {
  it('copies scripts + writes hooks.json with rewritten paths; event name kept as-is (PreToolUse)', async () => {
    const claudeHooks = path.join(wd, '.claude', 'hooks');
    const claudeSettings = path.join(wd, '.claude', 'settings.json');
    await fs.mkdir(claudeHooks, { recursive: true });
    await fs.writeFile(path.join(claudeHooks, 'pre.sh'), '#!/bin/sh\necho hi');
    await fs.writeFile(claudeSettings, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '.claude/hooks/pre.sh' }] }] },
    }));

    const r = await convertHooks(toCodexItem());
    expect(r.status).toBe('success');

    expect(await fs.readFile(path.join(wd, '.codex', 'hooks', 'pre.sh'), 'utf8')).toContain('echo hi');
    const json = JSON.parse(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8'));
    expect(json.PreToolUse).toBeUndefined();
    expect(json.hooks.PreToolUse).toBeDefined();
    expect(JSON.stringify(json.hooks.PreToolUse)).toContain('.codex/hooks/pre.sh');
    expect(JSON.stringify(json.hooks.PreToolUse)).not.toContain('.claude/hooks/');
  });

  it('skips events that already exist in target hooks.json (no overwrite)', async () => {
    const claudeHooks = path.join(wd, '.claude', 'hooks');
    const claudeSettings = path.join(wd, '.claude', 'settings.json');
    await fs.mkdir(claudeHooks, { recursive: true });
    await fs.writeFile(path.join(claudeHooks, 'p.sh'), 'x');
    await fs.writeFile(claudeSettings, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '.claude/hooks/p.sh' }] }] },
    }));
    await fs.mkdir(path.join(wd, '.codex'), { recursive: true });
    await fs.writeFile(path.join(wd, '.codex', 'hooks.json'), JSON.stringify({
      hooks: { PreToolUse: 'USER_ORIGINAL' },
    }));

    const r = await convertHooks(toCodexItem());
    expect(r.status).toBe('skipped');
    await expect(fs.stat(path.join(wd, '.codex/hooks/p.sh'))).rejects.toMatchObject({ code: 'ENOENT' });
    const json = JSON.parse(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8'));
    expect(json.hooks.PreToolUse).toBe('USER_ORIGINAL');
  });

  it('upgrades a legacy flat hooks.json into the wrapped { hooks: {...} } shape', async () => {
    await fs.mkdir(path.join(wd, '.claude'), { recursive: true });
    await fs.writeFile(path.join(wd, '.claude', 'settings.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo stop' }] }] },
    }));
    await fs.mkdir(path.join(wd, '.codex'), { recursive: true });
    await fs.writeFile(path.join(wd, '.codex', 'hooks.json'), JSON.stringify({ PreToolUse: commandGroup('echo previous') }));

    const r = await convertHooks({ ...toCodexItem(), source: path.join(wd, '.claude', 'hooks') });
    expect(r.status).toBe('success');
    const json = JSON.parse(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8'));
    expect(json.PreToolUse).toBeUndefined();
    expect(json.hooks.PreToolUse).toEqual(commandGroup('echo previous'));
    expect(json.hooks.Stop).toBeDefined();
  });

  it('flattens a mis-nested settings.hooks.hooks when reading Claude hooks', async () => {
    await fs.mkdir(path.join(wd, '.claude'), { recursive: true });
    await fs.writeFile(path.join(wd, '.claude', 'settings.json'), JSON.stringify({
      hooks: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo s' }] }] } },
    }));
    const r = await convertHooks(toCodexItem());
    expect(r.status).toBe('success');
    const json = JSON.parse(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8'));
    expect(json.hooks.SessionStart).toBeDefined();
    expect(json.hooks.hooks).toBeUndefined();
  });
  it('upgrades a legacy flat hooks.json even when no event or script is added', async () => {
    await fs.mkdir(path.join(wd, '.claude'), { recursive: true });
    await fs.writeFile(path.join(wd, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: commandGroup('true') } }));
    await fs.mkdir(path.join(wd, '.codex'), { recursive: true });
    await fs.writeFile(path.join(wd, '.codex', 'hooks.json'), JSON.stringify({ Stop: commandGroup('true') }));

    const r = await convertHooks(toCodexItem());
    expect(r.status).toBe('success');
    const json = JSON.parse(await fs.readFile(path.join(wd, '.codex', 'hooks.json'), 'utf8'));
    expect(json).toEqual({ hooks: { Stop: commandGroup('true') } });
  });

  it.each(['present', 'missing'])('upgrades a flat hook with an unquoted command and a %s script', async (scriptState) => {
    const legacy = { Stop: commandGroup('sh .codex/hooks/new.sh') };
    await writeConfig('.claude/settings.json', JSON.stringify({ hooks: { Stop: commandGroup('sh .claude/hooks/new.sh') } }));
    await writeConfig('.claude/hooks/new.sh', 'echo new');
    await writeConfig('.codex/hooks.json', JSON.stringify(legacy));
    if (scriptState === 'present') await writeConfig('.codex/hooks/new.sh', 'echo new');

    const item = await pendingHooks();
    expect(item?.subItems?.map(entry => entry.name)).toEqual(['new.sh']);
    expect((await convertHooks(item!)).status).toBe('success');
    expect(JSON.parse(await fs.readFile(toCodexItem().target, 'utf8'))).toEqual({ hooks: legacy });
    expect(await fs.readFile(path.join(wd, '.codex/hooks/new.sh'), 'utf8')).toBe('echo new');
    expect(await pendingHooks()).toBeUndefined();
  });
});

describe('convertHooks — to-claude', () => {
  const sessionStart = commandGroup('sh .codex/hooks/new.sh');
  const convertedStart = commandGroup('sh .claude/hooks/new.sh');
  const existing = {
    permissions: { allow: ['Read'] }, env: { KEEP: 'yes' }, hooks: { Stop: commandGroup('echo stop') },
  };

  async function seedClaudeImport() {
    await writeConfig('.codex/hooks.json', JSON.stringify({ hooks: { SessionStart: sessionStart } }));
    await writeConfig('.codex/hooks/new.sh', 'echo new');
  }

  it('does not infer absent Claude settings from an access error', async () => {
    await seedClaudeImport();
    const target = toClaudeItem().target;
    const original = JSON.stringify(existing);
    await writeConfig('.claude/settings.json', original);
    const access = fs.access.bind(fs);
    let first = true;
    vi.spyOn(fs, 'access').mockImplementation(async (file, mode) => {
      if (String(file) === target && first) {
        first = false;
        throw Object.assign(new Error('access denied'), { code: 'EACCES' });
      }
      return access(file, mode);
    });
    const outcome = await convertHooks(toClaudeItem());
    if (outcome.status === 'failed') {
      expect(await fs.readFile(target, 'utf8')).toBe(original);
      await expect(fs.lstat(path.join(wd, '.claude/hooks/new.sh'))).rejects.toMatchObject({ code: 'ENOENT' });
    } else {
      expect(outcome.status).toBe('success');
      expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({
        ...existing, hooks: { ...existing.hooks, SessionStart: convertedStart },
      });
    }
  });

  it('does not copy scripts when reading the existing Claude settings fails', async () => {
    await seedClaudeImport();
    const target = toClaudeItem().target;
    const original = JSON.stringify(existing);
    await writeConfig('.claude/settings.json', original);
    const read = fs.readFile.bind(fs);
    const probe = vi.spyOn(fs, 'readFile').mockImplementation(((file, options) => {
      if (String(file) === target) return Promise.reject(Object.assign(new Error('read denied'), { code: 'EACCES' }));
      return read(file, options);
    }) as typeof fs.readFile);
    expect(await convertHooks(toClaudeItem())).toMatchObject({ status: 'failed', detail: 'read denied' });
    probe.mockRestore();
    expect(await fs.readFile(target, 'utf8')).toBe(original);
    await expect(fs.lstat(path.join(wd, '.claude/hooks/new.sh'))).rejects.toMatchObject({ code: 'ENOENT' });
  });

  it.each(['create', 'edit'])('preserves a concurrent %s of the Claude settings', async action => {
    await seedClaudeImport();
    const target = toClaudeItem().target;
    if (action === 'edit') await writeConfig('.claude/settings.json', JSON.stringify(existing));
    const current = {
      ...existing, env: { KEEP: 'from another program' }, hooks: { Stop: commandGroup('echo external') },
    };
    const external = JSON.stringify(current, null, 1);
    const write = fs.writeFile.bind(fs);
    const open = fs.open.bind(fs);
    let injected = false;
    const writeProbe = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (!injected && (String(file) === target || String(file).startsWith(target + '.'))) {
        injected = true;
        await write(target, external, 'utf8');
      }
      return write(file, data, options);
    });
    const openProbe = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (!injected && String(file).startsWith(target + '.') && String(file).endsWith('.tmp')) {
        injected = true;
        await write(target, external, 'utf8');
      }
      return open(file, flags, mode);
    });
    const outcome = await convertHooks(toClaudeItem());
    writeProbe.mockRestore();
    openProbe.mockRestore();
    expect(injected).toBe(true);
    expect(outcome.status).toBe('failed');
    expect(await fs.readFile(target, 'utf8')).toBe(external);
    expect((await convertHooks(toClaudeItem())).status).toBe('success');
    expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({
      ...current, hooks: { ...current.hooks, SessionStart: convertedStart },
    });
    expect((await convertHooks(toClaudeItem())).status).toBe('skipped');
    expect((await fs.readdir(path.dirname(target))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('rejects a read-only Claude settings file before copying scripts while allowing a writable 0600 file', async () => {
    await seedClaudeImport();
    const target = toClaudeItem().target;
    const original = JSON.stringify(existing);
    await writeConfig('.claude/settings.json', original);
    await fs.chmod(target, 0o444);
    try {
      const outcome = await convertHooks(toClaudeItem());
      expect(outcome.status).toBe('failed');
      expect(await fs.readFile(target, 'utf8')).toBe(original);
      expect(Number((await fs.lstat(target, { bigint: true })).mode & 0o777n)).toBe(0o444);
      await expect(fs.lstat(path.join(wd, '.claude/hooks/new.sh'))).rejects.toMatchObject({ code: 'ENOENT' });

      await fs.chmod(target, 0o600);
      const writableMode = Number((await fs.lstat(target, { bigint: true })).mode & 0o777n);
      if (process.platform !== 'win32') expect(writableMode).toBe(0o600);
      const writableOutcome = await convertHooks(toClaudeItem());
      expect(writableOutcome.status).toBe('success');
      expect(Number((await fs.lstat(target, { bigint: true })).mode & 0o777n)).toBe(writableMode);
      expect(JSON.parse(await fs.readFile(target, 'utf8'))).toEqual({
        ...existing, hooks: { ...existing.hooks, SessionStart: convertedStart },
      });
    } finally {
      await fs.chmod(target, 0o600).catch(() => undefined);
    }
  });

  it('does not delete a pre-existing staging file on EEXIST and removes its own partial temp file on write error', async () => {
    await seedClaudeImport();
    const target = toClaudeItem().target;
    const original = JSON.stringify(existing);
    await writeConfig('.claude/settings.json', original);

    const open = fs.open.bind(fs);
    const write = fs.writeFile.bind(fs);
    let collidedTemp = '';
    const collideOpenProbe = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      if (!collidedTemp && String(file).startsWith(target + '.') && String(file).endsWith('.tmp')) {
        collidedTemp = String(file);
        await write(collidedTemp, 'external-temp', 'utf8');
      }
      return open(file, flags, mode);
    });
    const collideWriteProbe = vi.spyOn(fs, 'writeFile').mockImplementation(async (file, data, options) => {
      if (!collidedTemp && String(file).startsWith(target + '.') && String(file).endsWith('.tmp')) {
        collidedTemp = String(file);
        await write(collidedTemp, 'external-temp', 'utf8');
      }
      return write(file, data, options);
    });
    const collidedOutcome = await convertHooks(toClaudeItem());
    collideOpenProbe.mockRestore();
    collideWriteProbe.mockRestore();
    expect(collidedTemp).not.toBe('');
    expect(collidedOutcome.status).toBe('failed');
    expect(await fs.readFile(collidedTemp, 'utf8')).toBe('external-temp');
    expect(await fs.readFile(target, 'utf8')).toBe(original);
    await fs.rm(collidedTemp, { force: true });

    let createdTemp = '';
    let existedBeforeFail = false;
    const writeFailProbe = vi.spyOn(fs, 'open').mockImplementation(async (file, flags, mode) => {
      const handle = await open(file, flags, mode);
      if (!createdTemp && String(file).startsWith(target + '.') && String(file).endsWith('.tmp')) {
        createdTemp = String(file);
        existedBeforeFail = (await fs.lstat(createdTemp, { bigint: true })).isFile();
        vi.spyOn(handle, 'writeFile').mockRejectedValueOnce(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      }
      return handle;
    });
    const writeFailOutcome = await convertHooks(toClaudeItem());
    writeFailProbe.mockRestore();
    expect(createdTemp).not.toBe('');
    expect(existedBeforeFail).toBe(true);
    expect(writeFailOutcome.status).toBe('failed');
    expect(await fs.readFile(target, 'utf8')).toBe(original);
    expect((await fs.readdir(path.dirname(target))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('cannot overwrite a settings file created immediately before exclusive publication', async () => {
    await seedClaudeImport();
    const target = toClaudeItem().target;
    const external = JSON.stringify(existing);
    const link = fs.link.bind(fs);
    const probe = vi.spyOn(fs, 'link').mockImplementationOnce(async (from, to) => {
      await fs.writeFile(target, external, { flag: 'wx' });
      return link(from, to);
    });
    const result = await convertHooks(toClaudeItem());
    expect(probe).toHaveBeenCalledOnce();
    expect(result.status).toBe('failed');
    expect(await fs.readFile(target, 'utf8')).toBe(external);
    expect((await fs.readdir(path.dirname(target))).filter(name => name.endsWith('.tmp'))).toEqual([]);
  });

  it('writes settings.json hooks section + copies scripts; event name passes through', async () => {
    const codexHooks = path.join(wd, '.codex', 'hooks');
    const codexJson = path.join(wd, '.codex', 'hooks.json');
    await fs.mkdir(codexHooks, { recursive: true });
    await fs.writeFile(path.join(codexHooks, 'p.sh'), 'echo p');
    await fs.writeFile(codexJson, JSON.stringify({
      hooks: { PreToolUse: [{ matcher: '*', hooks: [{ type: 'command', command: '.codex/hooks/p.sh' }] }] },
    }));

    const r = await convertHooks(toClaudeItem());
    expect(r.status).toBe('success');
    expect(await fs.readFile(path.join(wd, '.claude', 'hooks', 'p.sh'), 'utf8')).toBe('echo p');
    const settings = JSON.parse(await fs.readFile(path.join(wd, '.claude', 'settings.json'), 'utf8'));
    expect(settings.hooks.PreToolUse).toBeDefined();
    expect(JSON.stringify(settings.hooks.PreToolUse)).toContain('.claude/hooks/p.sh');
    expect(settings.hooks.hooks).toBeUndefined();
  });

  it('still accepts a legacy flat hooks.json', async () => {
    await fs.mkdir(path.join(wd, '.codex'), { recursive: true });
    await fs.writeFile(path.join(wd, '.codex', 'hooks.json'), JSON.stringify({
      Stop: [{ hooks: [{ type: 'command', command: 'echo x' }] }],
    }));
    const r = await convertHooks(toClaudeItem());
    expect(r.status).toBe('success');
    const settings = JSON.parse(await fs.readFile(path.join(wd, '.claude', 'settings.json'), 'utf8'));
    expect(settings.hooks.Stop).toBeDefined();
  });

  it('repairs a pre-existing settings.hooks.hooks nesting', async () => {
    const claudeSettings = path.join(wd, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(claudeSettings), { recursive: true });
    await fs.writeFile(claudeSettings, JSON.stringify({
      hooks: { hooks: { SessionStart: [{ hooks: [{ type: 'command', command: 'echo s' }] }] } },
    }));
    await fs.mkdir(path.join(wd, '.codex'), { recursive: true });
    await fs.writeFile(path.join(wd, '.codex', 'hooks.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: 'echo x' }] }] },
    }));
    const r = await convertHooks(toClaudeItem());
    expect(r.status).toBe('success');
    const settings = JSON.parse(await fs.readFile(claudeSettings, 'utf8'));
    expect(settings.hooks.hooks).toBeUndefined();
    expect(settings.hooks.SessionStart).toBeDefined();
    expect(settings.hooks.Stop).toBeDefined();
  });

  it('merges into existing settings.json without removing other top-level keys', async () => {
    const claudeSettings = path.join(wd, '.claude', 'settings.json');
    await fs.mkdir(path.dirname(claudeSettings), { recursive: true });
    await fs.writeFile(claudeSettings, JSON.stringify({ permissions: 'user-keeps' }));
    await fs.mkdir(path.join(wd, '.codex'), { recursive: true });
    await fs.writeFile(path.join(wd, '.codex', 'hooks.json'), JSON.stringify({
      hooks: { Stop: [{ hooks: [{ type: 'command', command: '.codex/hooks/done.sh' }] }] },
    }));

    const r = await convertHooks(toClaudeItem());
    expect(r.status).toBe('success');
    const settings = JSON.parse(await fs.readFile(claudeSettings, 'utf8'));
    expect(settings.permissions).toBe('user-keeps');
    expect(settings.hooks.Stop).toBeDefined();
  });

});
