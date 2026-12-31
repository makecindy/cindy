import assert from 'node:assert/strict';
import test from 'node:test';

import {
  HOST_CLI_COMMANDS,
  formatHostHelp,
  formatUnknownCommand,
  resolveHelpRequest,
  suggestHostCliCommand,
} from './cli-help.ts';

test('treats a bare invocation and ordinary commands as non-help so serve and subcommands keep running', () => {
  assert.equal(resolveHelpRequest([]), null);
  assert.equal(resolveHelpRequest(['serve']), null);
  assert.equal(resolveHelpRequest(['remote', 'ssh-key', 'add', 'key.pub']), null);
  assert.equal(resolveHelpRequest(['serve', '--managed-handover=abc']), null);
});

test('recognizes every help spelling and keeps the requested topic', () => {
  assert.deepEqual(resolveHelpRequest(['--help']), { topic: null });
  assert.deepEqual(resolveHelpRequest(['-h']), { topic: null });
  assert.deepEqual(resolveHelpRequest(['help']), { topic: null });
  assert.deepEqual(resolveHelpRequest(['help', 'remote']), { topic: 'remote' });
  assert.deepEqual(resolveHelpRequest(['remote', '--help']), { topic: 'remote' });
  assert.deepEqual(resolveHelpRequest(['telegram', 'official', '-h']), { topic: 'telegram' });
  assert.deepEqual(resolveHelpRequest(['nope', '--help']), { topic: 'nope' });
});

test('both help flags show the same topic as help <command> for every registered command', () => {
  for (const { name } of HOST_CLI_COMMANDS) {
    for (const flag of ['--help', '-h']) {
      const request = resolveHelpRequest([name, flag]);
      assert.ok(request);
      assert.deepEqual(formatHostHelp(request.topic), formatHostHelp(name), `${name} ${flag}`);
    }
  }
});

test('overview lists every command once under a group and points to per-command help', () => {
  const { text, exitCode } = formatHostHelp(null);
  assert.equal(exitCode, 0);
  assert.match(text, /^Cindy Host runs Cindy on this computer without the desktop app\./);
  assert.match(text, /Usage: cindy-host \[command\] \[options\]/);
  for (const command of HOST_CLI_COMMANDS) {
    const rows = text.split('\n').filter(line => line.trimStart().startsWith(`${command.name} `));
    assert.equal(rows.length, 1, `${command.name} should appear once`);
    assert.ok(rows[0].includes(command.summary));
  }
  assert.match(text, /CINDY_HOST_DATA_DIR/);
  assert.match(text, /Run 'cindy-host help <command>' or 'cindy-host <command> --help' for details\./);
});

test('command help shows full syntax, options and examples with a zero exit code', () => {
  const { text, exitCode } = formatHostHelp('providers');
  assert.equal(exitCode, 0);
  const lines = text.split('\n');
  assert.equal(lines[0], 'cindy-host providers: List model providers and turn remote calls on or off');
  assert.ok(lines.some(line => /^ {2}cindy-host providers list \[--all\] \[--json\] +List the providers you can use$/.test(line)));
  assert.ok(lines.some(line => /^ {2}cindy-host providers show <provider-id> \[--json\] +Show one provider and its models$/.test(line)));
  assert.ok(lines.some(line => /^ {2}cindy-host providers remote <provider-id> on\|off \[--json\] +Let your other computers run tasks with this provider, or stop them$/.test(line)));
  assert.ok(lines.includes('Options:'));
  assert.ok(lines.includes('  cindy-host providers show anthropic --json'));
  assert.ok(lines.includes('  cindy-host providers remote anthropic on'));
});

test('every registered command renders help with at least one usage line', () => {
  const names = HOST_CLI_COMMANDS.map(command => command.name);
  assert.equal(new Set(names).size, names.length);
  for (const name of names) {
    const { text, exitCode } = formatHostHelp(name);
    assert.equal(exitCode, 0);
    assert.ok(text.split('\n').some(line => line.startsWith(`  cindy-host ${name}`)), name);
  }
});

test('unknown help topics fail with exit code 2 and a suggestion when one is close', () => {
  const { text, exitCode } = formatHostHelp('remot');
  assert.equal(exitCode, 2);
  assert.equal(text, "Unknown command: remot\nDid you mean 'cindy-host remote'?\nRun 'cindy-host help' to see all commands.");
});

test('suggests by prefix or small typos and stays silent for unrelated words', () => {
  assert.equal(suggestHostCliCommand('prov'), 'providers');
  assert.equal(suggestHostCliCommand('provider'), 'providers');
  assert.equal(suggestHostCliCommand('stauts'), 'status');
  assert.equal(suggestHostCliCommand('FEISHU'), 'feishu');
  assert.equal(suggestHostCliCommand('zzzzzzzz'), null);
  assert.equal(suggestHostCliCommand('nope'), null);
  assert.equal(suggestHostCliCommand('x'), null);
  assert.equal(formatUnknownCommand('zzzzzzzz'), "Unknown command: zzzzzzzz\nRun 'cindy-host help' to see all commands.");
});

test('login help distinguishes phone and email verification and names the available ways to sign in', () => {
  const { text, exitCode } = formatHostHelp('login');
  assert.equal(exitCode, 0);
  assert.match(text, /email verification codes are not supported/);
  assert.match(text, /--method=phone.*interactive terminal/);
  assert.match(text, /social account/);
  assert.match(text, /organization \(--org=<domain-or-id>\)/);
});
