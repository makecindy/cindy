import { describe, expect, it } from 'vitest';

import { DEVICE_TERMINAL_TMUX_MISSING_MARKER } from '../../../shared/deviceTerminal';
import {
  configTextSetsServerAliveInterval,
  resolveSshProgram,
  sshConfigSetsServerAliveInterval,
  tmuxRemoteCommand,
  tmuxSessionName,
} from '../sshCommand';

const base = {
  platform: 'darwin' as const,
  env: { PATH: '/usr/bin' },
  exists: () => true,
  homeDir: '/home/tester',
};

describe('ssh keepalive options', () => {
  it('injects keepalive when the user ssh config has no ServerAliveInterval', () => {
    expect(resolveSshProgram('cindy-mac', { ...base, readFile: () => null })).toEqual({
      command: '/usr/bin/ssh',
      args: ['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-mac'],
    });
  });

  it.each([
    'Host *\n  ServerAliveInterval 30\n',
    'ServerAliveInterval=0\n',
    'serveraliveinterval=15\n',
    '  ServerAliveInterval   60\n',
    'SERVERALIVEINTERVAL 20\n',
  ])('respects a user-configured value: %s', (config) => {
    expect(configTextSetsServerAliveInterval(config)).toBe(true);
    const program = resolveSshProgram('cindy-mac', {
      ...base,
      readFile: (file) => file === '/home/tester/.ssh/config' ? config : null,
    });
    expect(program?.args).toEqual(['cindy-mac']);
  });

  it('does not treat similar option names or comments as configured', () => {
    const config = '# ServerAliveInterval 30\nHost *\n  ServerAliveIntervalX 5\n';
    expect(configTextSetsServerAliveInterval(config)).toBe(false);
    const program = resolveSshProgram('cindy-mac', {
      ...base,
      readFile: (file) => file === '/home/tester/.ssh/config' ? config : null,
    });
    expect(program?.args).toEqual(['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-mac']);
  });

  it('treats unreadable ssh config as unset', () => {
    expect(sshConfigSetsServerAliveInterval({
      homeDir: '/home/tester',
      readFile: () => { throw new Error('denied'); },
    })).toBe(false);
    expect(sshConfigSetsServerAliveInterval({
      homeDir: '/definitely-missing-home',
    })).toBe(false);
  });

  it('can disable keepalive explicitly', () => {
    expect(resolveSshProgram('cindy-mac', { ...base, keepalive: false, readFile: () => null })?.args)
      .toEqual(['cindy-mac']);
  });
});

describe('ssh config Include scanning', () => {
  it('finds an explicit ServerAliveInterval=0 in globbed and quoted includes', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Include config.d/*\nInclude "extra dir/ssh file"\n',
      '/home/tester/.ssh/config.d/one': 'Host *\n  ForwardAgent no\n',
      '/home/tester/.ssh/extra dir/ssh file': 'Host *\n  ServerAliveInterval 0\n',
    };
    const includePatterns: string[] = [];
    const result = sshConfigSetsServerAliveInterval({
      homeDir: '/home/tester',
      readFile: (file) => map[file] ?? null,
      listFiles: (pattern) => {
        includePatterns.push(pattern);
        if (pattern.endsWith('config.d/*')) return ['/home/tester/.ssh/config.d/one'];
        return map[pattern] !== undefined ? [pattern] : [];
      },
    });
    expect(result).toBe(true);
    expect(includePatterns).toContain('/home/tester/.ssh/config.d/*');
    expect(includePatterns).toContain('/home/tester/.ssh/extra dir/ssh file');
  });

  it('follows nested Include lines with equals and home-relative paths', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Include=more\n',
      '/home/tester/.ssh/more': 'Include ~/shared/tail.conf\n',
      '/home/tester/shared/tail.conf': 'ServerAliveInterval=25\n',
    };
    const includePatterns: string[] = [];
    const result = sshConfigSetsServerAliveInterval({
      homeDir: '/home/tester',
      readFile: (file) => map[file] ?? null,
      listFiles: (pattern) => {
        includePatterns.push(pattern);
        return map[pattern] !== undefined ? [pattern] : [];
      },
    });
    expect(result).toBe(true);
    expect(includePatterns).toContain('/home/tester/.ssh/more');
    expect(includePatterns).toContain('/home/tester/shared/tail.conf');
  });

  it('injects keepalive when included files are missing or unreadable', () => {
    const root = '/home/tester/.ssh/config';
    const program = resolveSshProgram('cindy-mac', {
      ...base,
      readFile: (file) => file === root ? 'Include missing.conf\n' : null,
      listFiles: (pattern) => pattern.endsWith('missing.conf') ? [pattern] : [],
    });
    expect(program?.args).toEqual(['-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-mac']);
  });

  it('stops on include cycles', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Include loop-a\n',
      '/home/tester/.ssh/loop-a': 'Include loop-b\n',
      '/home/tester/.ssh/loop-b': 'Include config\n',
    };
    expect(sshConfigSetsServerAliveInterval({
      homeDir: '/home/tester',
      readFile: (file) => map[file] ?? null,
      listFiles: (pattern) => map[pattern] !== undefined ? [pattern] : [],
    })).toBe(false);
  });
});

describe('tmux session retention', () => {
  it('derives a safe stable session name without exposing the device id', () => {
    const first = tmuxSessionName('device-secret-123');
    const second = tmuxSessionName('device-secret-123');
    const other = tmuxSessionName('device-secret-456');
    expect(first).toBe(second);
    expect(first).not.toBe(other);
    expect(first).toMatch(/^cindy-[0-9a-f]{16}$/);
    expect(first).not.toContain('device');
    expect(first).not.toContain('secret');
  });

  it('builds an injection-safe remote command with explicit missing-tmux feedback', () => {
    const command = tmuxRemoteCommand('cindy-abcdef0123456789');
    expect(command).toBe(
      "command -v tmux >/dev/null 2>&1 || { printf '\\033]777;CINDY_TMUX_MISSING\\007'; exit 127; }; " +
      'exec tmux new-session -A -s cindy-abcdef0123456789',
    );
    expect(tmuxRemoteCommand('cindy; rm -rf /')).toBeNull();
    expect(tmuxRemoteCommand('cindy name')).toBeNull();
    expect(tmuxRemoteCommand('')).toBeNull();
    expect(tmuxRemoteCommand('x'.repeat(65))).toBeNull();
  });

  it('forces a remote TTY for tmux and keeps keepalive before the alias', () => {
    const session = tmuxSessionName('device-1');
    const program = resolveSshProgram('cindy-mac', {
      ...base, readFile: () => null, tmuxSession: session,
    });
    expect(program).toEqual({
      command: '/usr/bin/ssh',
      args: [
        '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3',
        '-tt', 'cindy-mac',
        "command -v tmux >/dev/null 2>&1 || { printf '\\033]777;CINDY_TMUX_MISSING\\007'; exit 127; }; " +
          `exec tmux new-session -A -s ${session}`,
      ],
    });
    expect(resolveSshProgram('cindy-mac', { ...base, readFile: () => null, tmuxSession: 'bad;' })).toBeNull();
  });

  it('exports the same marker the renderer detects', () => {
    expect(DEVICE_TERMINAL_TMUX_MISSING_MARKER).toBe('\u001b]777;CINDY_TMUX_MISSING\u0007');
  });
});
