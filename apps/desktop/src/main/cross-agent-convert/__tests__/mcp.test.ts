import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { parse as parseToml } from 'smol-toml';

import { convertMcp } from '../converters/mcp.js';
import type { MigrationItem } from '../types.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xagent-mcp-'));
});
afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

function item(direction: 'to-codex' | 'to-claude', source: string, target: string): MigrationItem {
  return { id: 'mcp:0', kind: 'mcp', direction, label: 'MCP', source, target };
}

describe('convertMcp — to-codex (.mcp.json → config.toml)', () => {
  it('creates new config.toml when target missing', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.writeFile(src, JSON.stringify({ mcpServers: { foo: { command: 'echo', args: ['hi'] } } }));

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const parsed = parseToml(await fs.readFile(dst, 'utf8')) as Record<string, unknown>;
    const ms = parsed.mcp_servers as Record<string, { command: string }>;
    expect(ms.foo.command).toBe('echo');
  });

  it('merges into existing config.toml without overwriting existing keys', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({
      mcpServers: { newOne: { command: 'a' }, existing: { command: 'b' } },
    }));
    await fs.writeFile(dst, '[mcp_servers.existing]\ncommand = "user-original"\n');

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const parsed = parseToml(await fs.readFile(dst, 'utf8')) as Record<string, unknown>;
    const ms = parsed.mcp_servers as Record<string, { command: string }>;
    expect(ms.newOne.command).toBe('a');
    expect(ms.existing.command).toBe('user-original');
  });

  it('skips disabled servers', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.writeFile(src, JSON.stringify({
      mcpServers: { off: { command: 'x', disabled: true }, on: { command: 'y' } },
    }));
    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const parsed = parseToml(await fs.readFile(dst, 'utf8')) as Record<string, unknown>;
    const ms = parsed.mcp_servers as Record<string, unknown>;
    expect('on' in ms).toBe(true);
    expect('off' in ms).toBe(false);
  });

  it('skipped when source has no mcpServers', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    await fs.writeFile(src, JSON.stringify({ otherStuff: true }));
    const r = await convertMcp(item('to-codex', src, path.join(tmpDir, 'config.toml')));
    expect(r.status).toBe('skipped');
  });

  it('appends cleanly into an empty target config.toml', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { fresh: { command: 'echo', args: ['ok'] } } }));
    await fs.writeFile(dst, '');

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const raw = await fs.readFile(dst, 'utf8');
    expect(raw.startsWith('[mcp_servers.fresh]')).toBe(true);
    const parsed = parseToml(raw) as Record<string, unknown>;
    expect((parsed.mcp_servers as Record<string, { command: string }>).fresh.command).toBe('echo');
  });

  it('preserves original bytes verbatim when target has no trailing newline', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { added: { command: 'node' } } }));
    const original = Buffer.from('# header\nmodel = "gpt-5" # inline', 'utf8');
    await fs.writeFile(dst, original);

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const after = await fs.readFile(dst);
    expect(after.subarray(0, original.length).equals(original)).toBe(true);
    const parsed = parseToml(after.toString('utf8')) as Record<string, unknown>;
    expect(parsed.model).toBe('gpt-5');
    expect((parsed.mcp_servers as Record<string, { command: string }>).added.command).toBe('node');
  });

  it('preserves UTF-8 BOM and original bytes verbatim', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { bomSrv: { command: 'npx' } } }));
    const original = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('# bom comment\nmodel = "gpt-5"\n', 'utf8'),
    ]);
    await fs.writeFile(dst, original);

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const after = await fs.readFile(dst);
    expect(after.subarray(0, original.length).equals(original)).toBe(true);
    const text = after.toString('utf8');
    expect(text.startsWith('\uFEFF# bom comment\n')).toBe(true);
    const parsed = parseToml(text.slice(1)) as Record<string, unknown>;
    expect(parsed.model).toBe('gpt-5');
    expect((parsed.mcp_servers as Record<string, { command: string }>).bomSrv.command).toBe('npx');
  });

  it('preserves CRLF, comments, inline comments, and unrelated tables byte-for-byte', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { extra: { command: 'uvx', args: ['mcp'] } } }));
    const originalText = [
      '# top comment',
      'model = "gpt-5" # inline comment',
      '',
      '[mcp_servers.old]',
      'command = "node" # keep me',
      '',
      '[profiles.dev]',
      'approval_policy = "never"',
      '',
    ].join('\r\n');
    const original = Buffer.from(originalText, 'utf8');
    await fs.writeFile(dst, original);

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const after = await fs.readFile(dst);
    expect(after.subarray(0, original.length).equals(original)).toBe(true);
    const appended = after.subarray(original.length).toString('utf8');
    expect(appended).toContain('\r\n');
    expect(appended.replace(/\r\n/g, '')).not.toContain('\n');
    const parsed = parseToml(after.toString('utf8')) as Record<string, unknown>;
    expect(parsed.profiles).toEqual({ dev: { approval_policy: 'never' } });
    const ms = parsed.mcp_servers as Record<string, { command: string; args?: string[] }>;
    expect(ms.old.command).toBe('node');
    expect(ms.extra).toEqual({ command: 'uvx', args: ['mcp'] });
  });

  it('handles dotted, quoted server names and nested env sub-tables', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({
      mcpServers: {
        'my.srv': { command: 'node', args: ['index.js'], env: { API_KEY: 'secret', MODE: 'prod' } },
        'a"b': { command: 'python' },
      },
    }));
    const original = Buffer.from('# keep comment\n[features]\nfast = true\n', 'utf8');
    await fs.writeFile(dst, original);

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const after = await fs.readFile(dst);
    expect(after.subarray(0, original.length).equals(original)).toBe(true);
    const parsed = parseToml(after.toString('utf8')) as Record<string, unknown>;
    expect(parsed.features).toEqual({ fast: true });
    const ms = parsed.mcp_servers as Record<string, { command: string; args?: string[]; env?: Record<string, string> }>;
    expect(ms['my.srv']).toEqual({ command: 'node', args: ['index.js'], env: { API_KEY: 'secret', MODE: 'prod' } });
    expect(ms['a"b']).toEqual({ command: 'python' });
  });

  it('still imports into an inline-table mcp_servers without overwriting existing servers', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { old: { command: 'b' }, added: { command: 'npx' } } }));
    await fs.writeFile(dst, 'model = "gpt-5"\nmcp_servers = { old = { command = "a" } }\n');

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    expect(parseToml(await fs.readFile(dst, 'utf8'))).toEqual({
      model: 'gpt-5',
      mcp_servers: { old: { command: 'a' }, added: { command: 'npx' } },
    });
  });

  it('still imports into an empty inline mcp_servers table', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { added: { command: 'npx' } } }));
    await fs.writeFile(dst, 'model = "gpt-5"\nmcp_servers = {}\n');

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    expect(parseToml(await fs.readFile(dst, 'utf8'))).toEqual({
      model: 'gpt-5',
      mcp_servers: { added: { command: 'npx' } },
    });
  });

  it('preserves comments and layout when merging into an inline-table mcp_servers', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({
      mcpServers: { added: { command: 'npx', args: ['-y', 'pkg'], env: { MODE: 'prod' } } },
    }));
    await fs.writeFile(dst, [
      '# top comment',
      'model = "gpt-5" # inline comment',
      'mcp_servers = { old = { command = "node", args = ["a"] } } # trailing comment',
      '',
      '[profiles.dev]',
      'approval_policy = "never"',
      '',
    ].join('\n'));

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const raw = await fs.readFile(dst, 'utf8');
    expect(raw).toContain('# top comment\nmodel = "gpt-5" # inline comment\n');
    expect(raw).toContain('# trailing comment\n\n[profiles.dev]\napproval_policy = "never"\n');
    expect(raw).toContain('old = { command = "node", args = ["a"] }');
    expect(parseToml(raw)).toEqual({
      model: 'gpt-5',
      mcp_servers: {
        old: { command: 'node', args: ['a'] },
        added: { command: 'npx', args: ['-y', 'pkg'], env: { MODE: 'prod' } },
      },
      profiles: { dev: { approval_policy: 'never' } },
    });
  });

  it('preserves BOM, CRLF and comments when filling an empty inline mcp_servers table', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { added: { command: 'npx' } } }));
    const original = Buffer.concat([
      Buffer.from([0xef, 0xbb, 0xbf]),
      Buffer.from('# top note\r\nmodel = "gpt-5" # note\r\nmcp_servers = {} # placeholder\r\n', 'utf8'),
    ]);
    await fs.writeFile(dst, original);

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('success');
    const after = await fs.readFile(dst);
    expect(after.subarray(0, 3).equals(Buffer.from([0xef, 0xbb, 0xbf]))).toBe(true);
    const raw = after.toString('utf8');
    expect(raw).toContain('# top note\r\nmodel = "gpt-5" # note\r\n');
    expect(raw).toContain('# placeholder\r\n');
    expect(raw.replace(/\r\n/g, '')).not.toContain('\n');
    expect(parseToml(raw)).toEqual({
      model: 'gpt-5',
      mcp_servers: { added: { command: 'npx' } },
    });
  });

  it('rejects non-UTF-8 target config.toml and leaves bytes untouched', async () => {
    const src = path.join(tmpDir, '.mcp.json');
    const dst = path.join(tmpDir, '.codex', 'config.toml');
    await fs.mkdir(path.dirname(dst), { recursive: true });
    await fs.writeFile(src, JSON.stringify({ mcpServers: { added: { command: 'npx' } } }));
    const gbkBytes = Buffer.from([
      0x23, 0x20, 0xd6, 0xd0, 0xce, 0xc4, 0x0a,
      ...Buffer.from('model = "gpt-5"\n', 'ascii'),
    ]);
    await fs.writeFile(dst, gbkBytes);

    const r = await convertMcp(item('to-codex', src, dst));
    expect(r.status).toBe('failed');
    expect(r.detail).toContain('UTF-8');
    expect((await fs.readFile(dst)).equals(gbkBytes)).toBe(true);
  });
});

describe('convertMcp — to-claude (config.toml → .mcp.json)', () => {
  it('creates new .mcp.json from TOML', async () => {
    const src = path.join(tmpDir, '.codex', 'config.toml');
    const dst = path.join(tmpDir, '.mcp.json');
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, '[mcp_servers.foo]\ncommand = "echo"\nargs = ["hi"]\n');

    const r = await convertMcp(item('to-claude', src, dst));
    expect(r.status).toBe('success');
    const json = JSON.parse(await fs.readFile(dst, 'utf8'));
    expect(json.mcpServers.foo.command).toBe('echo');
  });

  it('merges into existing .mcp.json without overwriting', async () => {
    const src = path.join(tmpDir, '.codex', 'config.toml');
    const dst = path.join(tmpDir, '.mcp.json');
    await fs.mkdir(path.dirname(src), { recursive: true });
    await fs.writeFile(src, '[mcp_servers.fresh]\ncommand = "a"\n[mcp_servers.existing]\ncommand = "from-codex"\n');
    await fs.writeFile(dst, JSON.stringify({ mcpServers: { existing: { command: 'user-kept' } } }));

    const r = await convertMcp(item('to-claude', src, dst));
    expect(r.status).toBe('success');
    const json = JSON.parse(await fs.readFile(dst, 'utf8'));
    expect(json.mcpServers.existing.command).toBe('user-kept');
    expect(json.mcpServers.fresh.command).toBe('a');
  });
});
