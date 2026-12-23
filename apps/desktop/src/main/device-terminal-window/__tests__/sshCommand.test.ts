import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';

import { DEVICE_TERMINAL_TMUX_MISSING_MARKER } from '../../../shared/deviceTerminal';
import {
  configTextKeepalive,
  resolveSshProgram,
  sshConfigKeepalive,
  tmuxRemoteCommand,
  tmuxSessionName,
} from '../sshCommand';

const base = {
  platform: 'darwin' as const,
  env: { PATH: '/usr/bin' },
  exists: () => true,
  homeDir: '/home/tester',
};

const withConfig = (config: string, alias = 'cindy-mac') => resolveSshProgram(alias, {
  ...base,
  readFile: (file) => file === '/home/tester/.ssh/config' ? config : null,
});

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
  ])('respects a user-configured ServerAliveInterval and fills only CountMax: %s', (config) => {
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: true, countMax: false });
    expect(withConfig(config)?.args).toEqual(['-o', 'ServerAliveCountMax=3', 'cindy-mac']);
  });

  it('does not treat similar option names or comments as configured', () => {
    const config = '# ServerAliveInterval 30\nHost *\n  ServerAliveIntervalX 5\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: false, countMax: false });
    expect(withConfig(config)?.args).toEqual([
      '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-mac',
    ]);
  });

  it('treats unreadable ssh config as unset', () => {
    expect(sshConfigKeepalive('cindy-mac', {
      homeDir: '/home/tester',
      readFile: () => { throw new Error('denied'); },
    })).toEqual({ interval: false, countMax: false });
    expect(sshConfigKeepalive('cindy-mac', { homeDir: '/definitely-missing-home' }))
      .toEqual({ interval: false, countMax: false });
  });

  it('can disable keepalive explicitly', () => {
    expect(resolveSshProgram('cindy-mac', { ...base, keepalive: false, readFile: () => null })?.args)
      .toEqual(['cindy-mac']);
  });
});

describe('ssh config Host and Match matching', () => {
  it('ignores keepalive set only for another host block', () => {
    const config = 'Host cindy-other\n  ServerAliveInterval 30\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: false, countMax: false });
    expect(withConfig(config)?.args).toEqual([
      '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-mac',
    ]);
  });

  it('matches host patterns case-insensitively with globs and fills the missing option', () => {
    const config = 'HOST Cindy-*\n  serveraliveinterval=30\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: true, countMax: false });
    expect(withConfig(config)?.args).toEqual(['-o', 'ServerAliveCountMax=3', 'cindy-mac']);
  });

  it('never overrides a user ServerAliveCountMax and fills only Interval', () => {
    const config = 'Host cindy-mac\n  ServerAliveCountMax 9\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: false, countMax: true });
    expect(withConfig(config)?.args).toEqual(['-o', 'ServerAliveInterval=20', 'cindy-mac']);
  });

  it('applies global settings before the first Host or Match block to every host', () => {
    const config = 'ServerAliveInterval 15\nHost cindy-other\n  ServerAliveCountMax 9\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: true, countMax: false });
    expect(withConfig(config)?.args).toEqual(['-o', 'ServerAliveCountMax=3', 'cindy-mac']);
  });

  it('honors negated host patterns', () => {
    const config = 'Host * !cindy-mac\n  ServerAliveInterval 30\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: false, countMax: false });
    expect(configTextKeepalive(config, 'cindy-other')).toEqual({ interval: true, countMax: false });
    expect(withConfig(config)?.args).toEqual([
      '-o', 'ServerAliveInterval=20', '-o', 'ServerAliveCountMax=3', 'cindy-mac',
    ]);
  });

  it('treats Match block settings conservatively and ends the previous Host context', () => {
    const config = 'Host cindy-other\n  ServerAliveInterval 30\nMatch host cindy-mac\n  ServerAliveCountMax 9\n';
    expect(configTextKeepalive(config, 'cindy-mac')).toEqual({ interval: false, countMax: true });
  });
});

describe('ssh config Include scanning', () => {
  const includedConfig = (map: Record<string, string>, list: (pattern: string) => string[]) =>
    sshConfigKeepalive('cindy-mac', {
      homeDir: '/home/tester',
      readFile: (file) => map[file] ?? null,
      listFiles: list,
    });

  it('finds an explicit ServerAliveInterval=0 in globbed and quoted includes', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Include config.d/*\nInclude "extra dir/ssh file"\n',
      '/home/tester/.ssh/config.d/one': 'Host *\n  ForwardAgent no\n',
      '/home/tester/.ssh/extra dir/ssh file': 'Host *\n  ServerAliveInterval 0\n',
    };
    const includePatterns: string[] = [];
    const result = includedConfig(map, (pattern) => {
      includePatterns.push(pattern);
      if (pattern.endsWith('config.d/*')) return ['/home/tester/.ssh/config.d/one'];
      return map[pattern] !== undefined ? [pattern] : [];
    });
    expect(result).toEqual({ interval: true, countMax: false });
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
    const result = includedConfig(map, (pattern) => {
      includePatterns.push(pattern);
      return map[pattern] !== undefined ? [pattern] : [];
    });
    expect(result).toEqual({ interval: true, countMax: false });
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
    expect(includedConfig(map, (pattern) => map[pattern] !== undefined ? [pattern] : []))
      .toEqual({ interval: false, countMax: false });
  });

  it('inherits the enclosing Host context into included files', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Host cindy-mac\n  Include extra.conf\n',
      '/home/tester/.ssh/extra.conf': 'ServerAliveInterval 30\n',
    };
    expect(includedConfig(map, (pattern) => map[pattern] !== undefined ? [pattern] : []))
      .toEqual({ interval: true, countMax: false });
  });

  it('ignores Include inside a non-matching Host block', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Host other\n  Include extra.conf\n',
      '/home/tester/.ssh/extra.conf': 'Host cindy-mac\n  ServerAliveInterval 30\n',
    };
    expect(includedConfig(map, (pattern) => map[pattern] !== undefined ? [pattern] : []))
      .toEqual({ interval: false, countMax: false });
  });

  it('matches a Host block inside an included file', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Include extra.conf\n',
      '/home/tester/.ssh/extra.conf': 'Host cindy-mac\n  ServerAliveInterval 30\n',
    };
    expect(includedConfig(map, (pattern) => map[pattern] !== undefined ? [pattern] : []))
      .toEqual({ interval: true, countMax: false });
  });

  it('does not leak included Host blocks back into the including file', () => {
    const root = '/home/tester/.ssh/config';
    const map: Record<string, string> = {
      [root]: 'Host cindy-mac\n  Include extra.conf\n  ServerAliveCountMax 9\n',
      '/home/tester/.ssh/extra.conf': 'Host cindy-other\n  ServerAliveInterval 30\n',
    };
    expect(includedConfig(map, (pattern) => map[pattern] !== undefined ? [pattern] : []))
      .toEqual({ interval: false, countMax: true });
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

  it('isolates session names by account and keeps the legacy name without an account', () => {
    const legacy = 'cindy-' + createHash('sha256').update('device-secret-123').digest('hex').slice(0, 16);
    expect(tmuxSessionName('device-secret-123')).toBe(legacy);
    expect(tmuxSessionName('device-secret-123', null)).toBe(legacy);
    expect(tmuxSessionName('device-secret-123', '')).toBe(legacy);
    const expected = 'cindy-' + createHash('sha256')
      .update('account-a\0device-secret-123').digest('hex').slice(0, 16);
    expect(tmuxSessionName('device-secret-123', 'account-a')).toBe(expected);
    expect(tmuxSessionName('device-secret-123', 'account-a'))
      .not.toBe(tmuxSessionName('device-secret-123', 'account-b'));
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
