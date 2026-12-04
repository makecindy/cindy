import { execFileSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import * as path from 'node:path';
import { expect, it } from 'vitest';
import { macPiOpenCommand } from '../cindy-bridge-source.js';

it.skipIf(process.platform !== 'darwin')('removes only the owned proxy from open and keeps it for subsequent commands', () => {
  const dir = mkdtempSync(path.join(tmpdir(), 'cindy-pi-open-'));
  const bridge = 'http://127.0.0.1:49211';
  const explicit = 'http://127.0.0.1:49212';
  const env = {
    PATH: '/usr/bin:/bin', PROBE_DIR: dir, HTTPS_PROXY: bridge, https_proxy: bridge,
    CINDY_CLI_PROXY_BRIDGE_URL: bridge, NO_PROXY: 'example.test', HTTP_PROXY: explicit,
  };
  try {
    // After the launch wrapper resolves the system open, observe its child env
    // without opening anything on the user's desktop.
    writeFileSync(path.join(dir, 'open'), [
      '#!/bin/sh',
      'echo "${HTTPS_PROXY-unset}|${https_proxy-unset}|${CINDY_CLI_PROXY_BRIDGE_URL-unset}|$HTTP_PROXY|$NO_PROXY|$2"',
    ].join('\n'), { mode: 0o700 });
    const command = [
      'export PATH="$PROBE_DIR:$PATH"',
      'open -a "app with spaces"',
      'HTTPS_PROXY="$HTTP_PROXY" open -a second',
      'echo "$HTTPS_PROXY|$CINDY_CLI_PROXY_BRIDGE_URL"',
    ].join('\n');
    const scutil = path.join(dir, 'scutil');
    const wrapper = macPiOpenCommand(command, env).replace('/usr/sbin/scutil', '"$PROBE_DIR/scutil"');
    const run = (settings: string, status = 0) => {
      writeFileSync(scutil, '#!/bin/sh\ncat <<\'PROXY\'\n' + settings + '\nPROXY\nexit ' + status, { mode: 0o700 });
      return execFileSync('/bin/bash', ['-c', wrapper], { env, encoding: 'utf8' }).trimEnd().split('\n');
    };
    const aliased = "shopt -s expand_aliases\nalias open='echo user-open'\n"
      + macPiOpenCommand('echo ordinary; open file', env);
    expect(execFileSync('/bin/bash', ['-c', aliased], { env, encoding: 'utf8' })).toBe('ordinary\nuser-open file\n');
    const disabled = '<dictionary> {\n  HTTPEnable : 0\n  HTTPProxy : example.test\n}';
    expect(run(disabled)).toEqual([
      'unset|unset|unset|' + explicit + '|example.test|app with spaces',
      explicit + '|unset|unset|' + explicit + '|example.test|second',
      bridge + '|' + bridge,
    ]);
    for (const setting of ['ProxyAutoConfigEnable : 1', 'HTTPSEnable : 1', 'ProxyAutoDiscoveryEnable : 1', '__SCOPED__ : <dictionary> {']) {
      expect(run('<dictionary> {\n  ' + setting + '\n}')[0]).toBe(
        [bridge, bridge, bridge, explicit, 'example.test', 'app with spaces'].join('|'),
      );
    }
    expect(run(disabled, 1)[0]).toBe([bridge, bridge, bridge, explicit, 'example.test', 'app with spaces'].join('|'));
    expect(macPiOpenCommand(command, { ...env, CINDY_CLI_PROXY_BRIDGE_URL: explicit + '/invalid' })).toBe(command);
    expect(macPiOpenCommand(command, env, '/bin/fish')).toBe(command);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
