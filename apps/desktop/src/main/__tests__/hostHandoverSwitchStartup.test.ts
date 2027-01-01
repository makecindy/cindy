import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { promisify } from 'node:util';
import { afterAll, beforeEach, expect, it } from 'vitest';
import { publishWindowsTransportClose, recordedCutoverScope, recordedFileIdentity } from '../host-cutover-launch';
import { linuxCutoverPaths, publishLinuxRetirement, readLinuxCutover } from '../linuxCutoverBinding';

const ARGUMENT = '--handover-to-host';
const mainDir = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);
let root: string;
const roots: string[] = [];
beforeEach(() => { roots.push(root = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'cindy-switch-start-')))); });
const sealed: string[] = [];
afterAll(() => {
  for (const directory of sealed) chmodSync(directory, 0o700);
  for (const directory of roots) rmSync(directory, { recursive: true, force: true });
});

type Start = { packaged: 'off' | 'on' | 'stop' | null; saved?: boolean; argv?: string[]; unused?: boolean; broken?: 'VERIFY' | 'REBOOT' | 'OFFLINE' | 'BUSY'; switching?: boolean; adopted?: boolean; switchedBy?: 'app' | 'user'; service?: boolean };

function retire(appData: string, profile: string): string {
  const boot = `${process.platform}:${randomUUID()}`;
  if (process.platform === 'linux') {
    const paths = linuxCutoverPaths(appData, 'global');
    const registry = path.join(profile, '.dev-instances');
    mkdirSync(registry, { mode: 0o700 });
    sealed.push(registry);
    publishLinuxRetirement(paths, profile, boot, 'fixture', 1);
    return readLinuxCutover(paths).id;
  }
  const file = path.join(profile, 'handover-reboot.sqlite');
  if (process.platform === 'win32') publishWindowsTransportClose(profile, boot, 'fixture', 1, () => {});
  else writeFileSync(file, '', { mode: 0o600 });
  const db = new DatabaseSync(file);
  try {
    if (process.platform !== 'win32') {
      db.exec('CREATE TABLE transport_close(id,boot,scope,identity,owner,generation)');
      db.prepare('INSERT INTO transport_close VALUES(?,?,?,?,?,?)')
        .run('b'.repeat(48), boot, recordedCutoverScope(profile), recordedFileIdentity(file), 'fixture', 1);
    }
    return String(db.prepare('SELECT id FROM transport_close').get()?.id);
  } finally { db.close(); }
}

function recordSwitch(appData: string, profile: string, byApp: boolean) {
  const key = createHash('sha256').update(JSON.stringify([retire(appData, profile)])).digest('hex');
  if (byApp) writeFileSync(path.join(appData, `.cindy-handover-global-${key}.json`), '{}');
}

async function launch(name: string, { saved, switching, adopted, switchedBy, ...start }: Start) {
  const appData = path.join(root, name);
  const profile = linuxCutoverPaths(appData, 'global').source;
  mkdirSync(profile, { recursive: true });
  const file = path.join(appData, '.cindy-handover-switch-global.json');
  if (saved !== undefined) writeFileSync(file, JSON.stringify({ enabled: saved }));
  if (switching) writeFileSync(path.join(profile, 'handover-reboot.sqlite'), '');
  if (switchedBy) recordSwitch(appData, profile, switchedBy === 'app');
  if (adopted) writeFileSync(path.join(profile, 'writer-admission.sqlite'), 'owned by the Host');
  const receipt = path.join(root, name + '.json');
  await promisify(execFile)(process.execPath, [
    '--require', localRequire.resolve('tsx/cjs'),
    path.join(__dirname, 'devKeychainStartup.fixture.cjs'), path.join(mainDir, 'index.ts'), profile, receipt, 'handover-switch',
  ], { env: { ...process.env, HANDOVER_SWITCH: JSON.stringify(start), CINDY_HOST_API: '', CINDY_HOST_INSTANCE: '',
    XDT_USER_DATA_DIR: '', XDT_DEVICE_ID_OVERRIDE: '', XDT_ISOLATED_NAME: '', XDT_ISOLATED: '' } });
  const kept = readdirSync(appData).includes('.cindy-handover-switch-global.json') ? JSON.parse(readFileSync(file, 'utf8')) : null;
  return { ...JSON.parse(readFileSync(receipt, 'utf8')), kept };
}

const cases: Array<[string, Start, { steps: string[]; argv?: string[]; kept?: object }]> = [
  ['a package that is off never looks at its Host', { packaged: 'off' }, { steps: [] }],
  ['a package that is off starts switching once this computer opted in', { packaged: 'off', saved: true }, { steps: ['checked', 'entered'], kept: { enabled: true } }],
  ['a package that is on respects a computer that opted out', { packaged: 'on', saved: false }, { steps: [], kept: { enabled: false } }],
  ['a package that is on starts switching', { packaged: 'on' }, { steps: ['checked', 'entered'] }],
  ['a stop package ignores a computer that opted in but has not begun', { packaged: 'stop', saved: true }, { steps: [], kept: { enabled: true } }],
  ['a stop package lets a half-switched computer finish', { packaged: 'stop', switching: true }, { steps: ['checked', 'entered'] }],
  ['a stop package keeps a switched computer on its Host', { packaged: 'stop', adopted: true }, { steps: ['checked', 'entered', 'attached'] }],
  ['the outcome of a switch is always read', { packaged: 'off', argv: ['--profile-handover-result=CLIENT'] },
    { steps: ['checked', 'CLIENT'], argv: ['--profile-handover-result=CLIENT'] }],
  ['a switch that cannot begin leaves Cindy open and turns itself off', { packaged: 'off', saved: true, broken: 'VERIFY' }, { steps: ['checked', 'refused'], kept: { enabled: false, failed: true } }],
  ['a half-switched computer that cannot go on is told instead', { packaged: 'off', switching: true, broken: 'VERIFY' }, { steps: ['checked', 'refused', 'told HANDOVER_UNVERIFIED'] }],
  ['a half-switched computer is told that switching has started and to restart', { packaged: 'off', switching: true, broken: 'REBOOT' }, { steps: ['checked', 'refused', 'told WRITER_RESTART_REQUIRED'] }],
  ['a switched computer whose Host needs a restart is not told that switching has started', { packaged: 'off', switching: true, adopted: true, broken: 'REBOOT' }, { steps: ['checked', 'refused', 'told HOST_RESTART_REQUIRED'] }],
  ['the launch argument switches once and is not kept', { packaged: 'off', argv: [ARGUMENT, '--quiet'] }, { steps: ['checked', 'entered'], argv: ['--quiet'] }],
  ['the launch argument does nothing on a profile that was never used', { packaged: 'off', argv: [ARGUMENT], unused: true }, { steps: [] }],
  ['a switched computer that opens a package without a Host is told to go back', { packaged: null, adopted: true, switchedBy: 'app', broken: 'OFFLINE' }, { steps: ['told HOST_NOT_INCLUDED'] }],
  ['a switched computer whose Host is still closing is told to wait', { packaged: null, adopted: true, switchedBy: 'app', broken: 'BUSY' }, { steps: ['told HOST_BUSY'] }],
  ['a computer whose user runs the Host is told to start it', { packaged: null, adopted: true, switchedBy: 'user', broken: 'OFFLINE' }, { steps: ['told HOST_OFFLINE'] }],
  ['a computer with a startup service is told to start it', { packaged: null, switchedBy: 'app', service: true, broken: 'OFFLINE' }, { steps: ['told HOST_OFFLINE'] }],
  ['a switched computer whose package has a Host is not told to go back', { packaged: 'off', adopted: true, switchedBy: 'app', broken: 'OFFLINE' }, { steps: ['checked', 'refused', 'told HOST_OFFLINE'] }],
  ['a package without a Host keeps its arguments', { packaged: null, argv: [ARGUMENT], unused: true }, { steps: [], argv: [ARGUMENT] }],
];

it('decides on every start whether this computer may touch its Host', async () => {
  const seen = await Promise.all(cases.map(([name, start]) => launch(name.replaceAll(' ', '-'), start)));
  expect(Object.fromEntries(cases.map(([name], index) => [name, seen[index]])))
    .toEqual(Object.fromEntries(cases.map(([name, , expected]) => [name, { argv: [], kept: null, ...expected }])));
}, 120_000);
