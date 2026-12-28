import { createRequire } from 'node:module';
import path from 'node:path';
import { tsImport } from 'tsx/esm/api';

const { releaseWindowsPtyOnExit } = await tsImport('../../src/main/terminal/ptyFactory.ts', import.meta.url);
const buildPath = process.cwd();
const packagedRequire = createRequire(path.join(buildPath, 'package.json'));
const pty = packagedRequire('node-pty');
const token = process.argv[2];
const isWindows = process.platform === 'win32';
const terminal = pty.spawn(
  isWindows ? (process.env.ComSpec ?? 'cmd.exe') : '/bin/sh',
  isWindows ? ['/d', '/q', '/c', `echo ${token}`] : ['-c', `printf '%s\\n' ${token}`],
  {
    name: 'xterm-256color',
    cols: 80,
    rows: 24,
    cwd: buildPath,
    env: process.env,
    ...(isWindows ? { useConptyDll: true } : {}),
  },
);
releaseWindowsPtyOnExit(terminal);
let output = '';
const exitCode = await new Promise((resolve, reject) => {
  let exited = false;
  let code;
  // real-wait: upper bound for the spawned shell echo; the test resolves on PTY output and exit events.
  const timer = setTimeout(() => {
    terminal.kill();
    reject(new Error(`packaged node-pty echo timed out: ${JSON.stringify(output.slice(-200))}`));
  }, 15_000);
  const settle = () => {
    if (!exited || !output.includes(token)) return;
    clearTimeout(timer);
    resolve(code);
  };
  terminal.onData((data) => {
    output += data;
    settle();
  });
  terminal.onExit(({ exitCode: value }) => {
    exited = true;
    code = value;
    settle();
  });
});
const loadedNative = Object.keys(packagedRequire.cache)
  .map((file) => file.split(path.sep).join('/'))
  .filter((file) => /\/node-pty\/.*\/(?:pty|conpty)\.node$/.test(file));
process.stdout.write(JSON.stringify({ output, exitCode, loadedNative }));
