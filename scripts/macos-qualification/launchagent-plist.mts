import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export function packageFile(root: string, name: string) {
  const resolved = realpathSync(path.resolve(root, name));
  assert(resolved.startsWith(realpathSync(root) + path.sep) && statSync(resolved).isFile(), 'Package file outside installation');
  return resolved;
}

export function renderAgent(root: string, state: string, label = 'app.cindy.host') {
  root = realpathSync(root);
  state = realpathSync(state);
  assert(!state.startsWith(root + '/') && root !== state && /^[a-zA-Z0-9.-]+$/.test(label));
  const { platform, region } = JSON.parse(readFileSync(packageFile(root, 'release.json'), 'utf8'));
  assert(platform === 'darwin' && ['cn', 'global'].includes(region));
  for (const name of ['cindy-host', 'bin/node']) accessSync(packageFile(root, name), constants.X_OK);
  accessSync(packageFile(root, 'bin/host.mjs'), constants.R_OK);
  const values: Record<string, string> = { ROOT: root, STATE: state, LABEL: label, REGION: region };
  const xml = readFileSync(packageFile(root, 'resources/app.cindy.host.plist'), 'utf8')
    .replace(/@([A-Z]+)@/g, (_, key) => values[key].replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;'));
  const actual = JSON.parse(execFileSync('/usr/bin/python3', ['-I', '-c',
    'import sys,plistlib,json; print(json.dumps(plistlib.loads(sys.stdin.buffer.read())))'], { input: xml, encoding: 'utf8' }));
  assert.deepEqual(actual, {
    Label: label, LimitLoadToSessionType: 'Aqua', ProgramArguments: [path.join(root, 'cindy-host'), 'serve'],
    WorkingDirectory: root, RunAtLoad: true, KeepAlive: { SuccessfulExit: false }, ThrottleInterval: 30, ExitTimeOut: 30,
    EnvironmentVariables: { PATH: '/usr/bin:/bin:/usr/sbin:/sbin', CINDY_HOST_DATA_DIR: path.join(state, 'profile'),
      CINDY_HOST_APP_DATA_DIR: path.join(state, 'app-data'), CINDY_HOST_REGION: region, CINDY_HOST_PORT: '0' },
    StandardOutPath: path.join(state, 'logs/host.stdout.log'), StandardErrorPath: path.join(state, 'logs/host.stderr.log'),
  });
  assert(statSync(path.join(state, 'logs')).isDirectory());
  return xml;
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  process.stdout.write(renderAgent(process.argv[2], process.argv[3], process.argv[4]));
}
