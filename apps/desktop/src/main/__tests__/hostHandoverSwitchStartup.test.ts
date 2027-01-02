import { execFile } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, expect, it } from 'vitest';

const ARGUMENT = '--handover-to-host';
const mainDir = path.resolve(__dirname, '..');
const localRequire = createRequire(__filename);
let root: string;
beforeAll(() => { root = realpathSync(mkdtempSync(path.join(tmpdir(), 'cindy-switch-start-'))); });
afterAll(() => { rmSync(root, { recursive: true, force: true }); });

type Start = { packaged: 'off' | 'on' | 'stop' | null; saved?: boolean; argv?: string[]; unused?: boolean; broken?: 'VERIFY' | 'REBOOT'; switching?: boolean; adopted?: boolean; beta?: boolean };

async function launch(name: string, { saved, switching, adopted, ...start }: Start) {
  const appData = path.join(root, name);
  const profile = path.join(appData, 'Cindy');
  mkdirSync(profile, { recursive: true });
  const file = path.join(appData, '.cindy-handover-switch-global.json');
  if (saved !== undefined) writeFileSync(file, JSON.stringify({ enabled: saved }));
  if (switching) writeFileSync(path.join(profile, 'handover-reboot.sqlite'), '');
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
  ['a non-beta package that is off never starts switching on its own', { packaged: 'off', beta: false }, { steps: [] }],
  ['a non-beta package that is off starts switching once this computer opted in', { packaged: 'off', saved: true, beta: false }, { steps: ['checked', 'entered'], kept: { enabled: true } }],
  ['a package that is off starts switching once this computer opted in', { packaged: 'off', saved: true }, { steps: ['checked', 'entered'], kept: { enabled: true } }],
  ['a package that is on respects a computer that opted out', { packaged: 'on', saved: false }, { steps: [], kept: { enabled: false } }],
  ['a package that is on starts switching', { packaged: 'on' }, { steps: ['checked', 'entered'] }],
  ['a non-beta package that is on starts switching', { packaged: 'on', beta: false }, { steps: ['checked', 'entered'] }],
  ['a stop package ignores a computer that opted in but has not begun', { packaged: 'stop', saved: true }, { steps: [], kept: { enabled: true } }],
  ['a non-beta stop package ignores an unstarted opt-in', { packaged: 'stop', saved: true, beta: false }, { steps: [], kept: { enabled: true } }],
  ['a stop package lets a half-switched computer finish', { packaged: 'stop', switching: true }, { steps: ['checked', 'entered'] }],
  ['a non-beta stop package lets a half-switched computer finish', { packaged: 'stop', switching: true, beta: false }, { steps: ['checked', 'entered'] }],
  ['a stop package keeps a switched computer on its Host', { packaged: 'stop', adopted: true }, { steps: ['checked', 'entered', 'attached'] }],
  ['a non-beta stop package keeps a switched computer on its Host', { packaged: 'stop', adopted: true, beta: false }, { steps: ['checked', 'entered', 'attached'] }],
  ['the outcome of a switch is always read', { packaged: 'off', argv: ['--profile-handover-result=CLIENT'] },
    { steps: ['checked', 'CLIENT'], argv: ['--profile-handover-result=CLIENT'] }],
  ['a switch that cannot begin leaves Cindy open and turns itself off', { packaged: 'off', saved: true, broken: 'VERIFY' }, { steps: ['checked', 'refused'], kept: { enabled: false, failed: true } }],
  ['a half-switched computer that cannot go on is told instead', { packaged: 'off', switching: true, broken: 'VERIFY' }, { steps: ['checked', 'refused', 'told HANDOVER_UNVERIFIED'] }],
  ['a half-switched computer is told that switching has started and to restart', { packaged: 'off', switching: true, broken: 'REBOOT' }, { steps: ['checked', 'refused', 'told WRITER_RESTART_REQUIRED'] }],
  ['a switched computer whose Host needs a restart is not told that switching has started', { packaged: 'off', switching: true, adopted: true, broken: 'REBOOT' }, { steps: ['checked', 'refused', 'told HOST_RESTART_REQUIRED'] }],
  ['the launch argument switches once and is not kept', { packaged: 'off', argv: [ARGUMENT, '--quiet'] }, { steps: ['checked', 'entered'], argv: ['--quiet'] }],
  ['the launch argument does nothing on a profile that was never used', { packaged: 'off', argv: [ARGUMENT], unused: true }, { steps: [] }],
  ['a package without a Host keeps its arguments', { packaged: null, argv: [ARGUMENT], unused: true }, { steps: [], argv: [ARGUMENT] }],
];

it('decides on every start whether this computer may touch its Host', async () => {
  const seen = await Promise.all(cases.map(([name, start]) => launch(name.replaceAll(' ', '-'), start)));
  expect(Object.fromEntries(cases.map(([name], index) => [name, seen[index]])))
    .toEqual(Object.fromEntries(cases.map(([name, , expected]) => [name, { argv: [], kept: null, ...expected }])));
}, 60_000);
