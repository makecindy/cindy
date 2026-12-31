import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { acquireHostAdmission, AdmissionError, WRITER_ADMISSION_LEDGER_FILE } from '@cindy/maker-core/handover-gate';
import { attachAdoptedDesktop, authenticatedClientSingleton, cutoverScope, cutoverSocket } from '../host-cutover-launch';
import { linuxCutoverPaths, linuxDesktopLaunchPaths, linuxDesktopTarget, publishLinuxRetirement } from '../linuxCutoverBinding';
import * as bootIdentity from '../localDb/schemaMigrationBootIdentity';
import { showStartupErrorBox } from '../desktopStartupLifecycle';
import { explainRefusedEntry } from '../handoverFailureCore';
import type { ProfileEntryKind } from '../managedProfileCheckCore';
import { recoveryFailure, recoveryMessage, resolveRestart } from '../profileHandoverRecovery';

let profile: string;
beforeEach(() => { profile = realpathSync(mkdtempSync(join(tmpdir(), 'private-user-'))); });
afterEach(() => {
  vi.restoreAllMocks();
  rmSync(profile, { recursive: true, force: true });
});

const render = (error: AdmissionError) => recoveryMessage(error, key => key);
const expected = (key: string, stage: string, platform: NodeJS.Platform = process.platform) => [
  'profileHandover.' + key,
  ...(stage === 'REBOOT' && platform === 'win32' ? ['profileHandover.WINDOWS_RESTART_NOT_SHUTDOWN'] : []),
  '[PH-' + stage + ']',
].join('\n\n');
async function launch(env: NodeJS.ProcessEnv = {}) {
  const error = await attachAdoptedDesktop(profile, env).catch(reason => reason);
  expect(error).toBeInstanceOf(AdmissionError);
  expect(authenticatedClientSingleton(profile, env)).toBeUndefined();
  return render(error);
}

it.each<[string, ProfileEntryKind, string?]>([
  ['owners/a/dialogues/d/run.sock', 'socket', 'ENTRY_REFUSED'],
  ['owners/a/bots/b/settings.json', 'link', 'ENTRY_REFUSED'],
  ['run.sock', 'socket', 'ENTRY_REFUSED'],
  ['owners/a/run.sock', 'pipe', 'ENTRY_REFUSED'],
  ['safe-storage/auth-session.enc', 'hard-link', 'ENTRY_LINKED'],
  ['cindy-versions/pending.json', 'hard-link', 'ENTRY_LINKED'],
  ['owners/a/bots/b/bot.json', 'hard-link', 'ENTRY_LINKED'],
  ['owners/a/dialogues/d/cindy.db', 'hard-link', 'ENTRY_LINKED'],
  ['settings.json', 'hard-link', 'ENTRY_LINKED'],
  ['owners/a/cindy.db-wal', 'hard-link', 'ENTRY_LINKED'],
  ['../elsewhere/file', 'hard-link'],
  ['settings.json', 'socket'],
  ['owners/a/dialogues', 'link'],
  ['owners/a', 'link'],
  ['owners', 'link'],
  ['.', 'link'],
  ['../elsewhere/file', 'socket'],
  ['owners/a/bots', 'directory'],
  ['owners/a/bots/b/bot.json', 'file'],
])('names %s (%s), only suggests moving what Cindy can do without and never moves a hard link', (name, kind, advice) => {
  const error = recoveryFailure('VERIFY');
  const file = join(profile, name);
  explainRefusedEntry(error, profile, { ok: false, operation: 'scan-profile', stage: 'entry', code: 'UNKNOWN', kind, path: file });
  expect(render(error).split('\n\n')).toEqual(advice
    ? ['profileHandover.' + advice, file, `profileHandover.${advice}_HELP`, '[PH-VERIFY]']
    : ['profileHandover.HANDOVER_UNVERIFIED', file, '[PH-VERIFY]']);
});

it('keeps the usual guidance when nothing in particular was found', () => {
  const error = recoveryFailure('VERIFY');
  explainRefusedEntry(error, profile, { ok: true });
  explainRefusedEntry(error, profile, { ok: false, operation: 'check-profile', stage: 'timeout', code: 'UNKNOWN', kind: 'unknown' });
  explainRefusedEntry(error, profile, { ok: false, operation: 'scan-profile', stage: 'read', code: 'ENOENT', kind: 'missing', path: join(profile, 'gone') });
  expect(render(error)).toBe(expected('HANDOVER_UNVERIFIED', 'VERIFY'));
});

it('starts a packaged Linux dev desktop without preparing a Host cutover', () => {
  expect(linuxDesktopLaunchPaths(profile, 'dev', { handover: false })).toBeUndefined();
  expect(() => linuxCutoverPaths(profile, 'dev')).toThrow(AdmissionError);
});

it.each([
  { handover: true },
  { handover: false, resetId: 'reset' },
  { handover: false, result: 'attach' },
  { handover: false, resetId: '' },
  { handover: false, result: '' },
])('refuses an explicit Linux dev handover request %j', request => {
  expect(() => linuxDesktopLaunchPaths(profile, 'dev', request)).toThrow(AdmissionError);
});

it.each(['global', 'cn'])('still checks the existing Linux %s receipt on ordinary launch', region => {
  expect(linuxDesktopLaunchPaths(profile, region, { handover: false })).toEqual(linuxCutoverPaths(profile, region));
});

it('rejects unrecognized Linux regions even on ordinary launch', () => {
  expect(() => linuxDesktopLaunchPaths(profile, 'unknown', { handover: false })).toThrow(AdmissionError);
});

it.each([['REBOOT', 'WRITER_RESTART_REQUIRED'], ['OFFLINE', 'HOST_OFFLINE']] as const)(
  'waits for Electron readiness before showing the Linux %s recovery dialog',
  async (stage, key) => {
    const ready = Promise.withResolvers<void>();
    const showErrorBox = vi.fn();
    const shown = showStartupErrorBox({ whenReady: () => ready.promise }, { showErrorBox }, render(recoveryFailure(stage)), 'linux');
    expect(showErrorBox).not.toHaveBeenCalled();
    ready.resolve();
    await shown;
    expect(showErrorBox).toHaveBeenCalledTimes(1);
    expect(showErrorBox).toHaveBeenCalledWith('Cindy', expected(key, stage));
  },
);

it.each(['darwin', 'win32'] as const)('shows the recovery dialog immediately on %s', async platform => {
  const whenReady = vi.fn(async () => {});
  const showErrorBox = vi.fn();
  const shown = showStartupErrorBox({ whenReady }, { showErrorBox }, render(recoveryFailure('REBOOT')), platform);
  expect(showErrorBox).toHaveBeenCalledWith('Cindy', expected('WRITER_RESTART_REQUIRED', 'REBOOT'));
  expect(whenReady).not.toHaveBeenCalled();
  await shown;
});

it('asks for a restart in other words once this computer has switched', () => {
  expect(recoveryMessage(recoveryFailure('REBOOT'), key => key, true)).toBe(expected('HOST_RESTART_REQUIRED', 'REBOOT'));
  expect(recoveryMessage(recoveryFailure('OFFLINE'), key => key, true)).toBe(expected('HOST_OFFLINE', 'OFFLINE'));
});

it('tells Windows users to choose Restart instead of Shut down only for reboot recovery dialogs', () => {
  expect(recoveryMessage(recoveryFailure('REBOOT'), key => key, false, 'win32')).toBe(
    expected('WRITER_RESTART_REQUIRED', 'REBOOT', 'win32'),
  );
  expect(recoveryMessage(recoveryFailure('REBOOT'), key => key, true, 'win32')).toBe(
    expected('HOST_RESTART_REQUIRED', 'REBOOT', 'win32'),
  );
  expect(recoveryMessage(recoveryFailure('OFFLINE'), key => key, true, 'win32')).toBe(
    expected('HOST_OFFLINE', 'OFFLINE', 'win32'),
  );
  expect(recoveryMessage(recoveryFailure('REBOOT'), key => key, false, 'darwin')).toBe(
    expected('WRITER_RESTART_REQUIRED', 'REBOOT', 'darwin'),
  );
  expect(recoveryMessage(recoveryFailure('REBOOT'), key => key, true, 'linux')).toBe(
    expected('HOST_RESTART_REQUIRED', 'REBOOT', 'linux'),
  );
});

it('distinguishes an active writer from an unverifiable handover without printing diagnostic input', () => {
  const error = new AdmissionError('WRITER_STILL_RUNNING');
  error.message = profile + '/token=private';
  expect(render(error)).toBe(expected('WRITER_STILL_RUNNING', 'WRITER'));
  expect(render(Object.assign(error, { code: error.message }))).toBe(expected('HANDOVER_UNVERIFIED', 'VERIFY'));
});

it('distinguishes contention from an idle service lock and never prescribes a reboot for a missing endpoint', async () => {
  expect(await launch()).toBe(expected('HOST_OFFLINE', 'OFFLINE'));
  const lock = new DatabaseSync(join(profile, 'cindy-host-service.lock.db'));
  try {
    lock.exec('BEGIN EXCLUSIVE');
    expect(await launch()).toBe(expected('HOST_BUSY', 'BUSY'));
  } finally { lock.close(); }
  expect(await launch()).toBe(expected('HOST_OFFLINE', 'OFFLINE'));
});

it('reports interrupted admission on each launch without changing the ledger, then recognizes completed adoption', async () => {
  const gate = { async verifyRetirement(root: string) { expect(root).toBe(profile); },
    async fenceDatabases(root: string) { expect(root).toBe(profile); } };
  await expect(acquireHostAdmission(profile, { ...gate, async prepareProfile() { throw new Error('stop'); } }, true)).rejects.toThrow();
  const file = join(profile, WRITER_ADMISSION_LEDGER_FILE);
  const before = readFileSync(file);
  for (let i = 0; i < 2; i++) expect(await launch()).toBe(expected('HANDOVER_PENDING', 'PENDING'));
  expect(readFileSync(file)).toEqual(before);
  (await acquireHostAdmission(profile, gate, true)).release();
  expect(await launch()).toBe(expected('HOST_OFFLINE', 'OFFLINE'));
  writeFileSync(file, 'broken-' + profile);
  expect(await launch()).toBe(expected('HANDOVER_UNVERIFIED', 'LEDGER'));
});

it('keeps endpoint parsing, instance and proof errors distinct without disclosing paths or credentials', async () => {
  const file = join(profile, 'host-endpoint.json');
  const endpoint = { instanceId: randomUUID(), baseUrl: 'http://127.0.0.1:1234', pid: process.pid };
  const secret = randomUUID();
  writeFileSync(file, profile + secret);
  expect(await launch()).toBe(expected('HANDOVER_UNVERIFIED', 'ENDPOINT'));
  writeFileSync(file, JSON.stringify(endpoint));
  expect(await launch({ CINDY_HOST_INSTANCE: secret })).toBe(expected('HANDOVER_UNVERIFIED', 'INSTANCE'));
  expect(await launch()).toBe(expected('HANDOVER_UNVERIFIED', 'PROOF'));
  writeFileSync(join(profile, 'host-api-token'), secret, { mode: 0o600 });
  expect(await launch()).toBe(expected('HOST_OFFLINE', 'OFFLINE'));
  const server = createServer((_request, response) => response.writeHead(204, { 'x-cindy-proof': '0'.repeat(64) }).end());
  server.listen(cutoverSocket(cutoverScope(profile), endpoint.instanceId));
  try {
    await once(server, 'listening');
    expect(await launch()).toBe(expected('HANDOVER_UNVERIFIED', 'PROOF'));
  } finally { server.close(); server.closeAllConnections(); }
  rmSync(profile, { recursive: true });
  expect(await launch()).toBe(expected('HANDOVER_UNVERIFIED', 'DIRECTORY'));
});

it.skipIf(!process.getuid?.())('stops recommending a reboot after a verified change of boot even without a seal', async () => {
  const paths = linuxCutoverPaths(profile, 'global');
  const boot = 'linux:' + randomUUID();
  mkdirSync(join(paths.source, '.dev-instances'), { recursive: true, mode: 0o700 });
  publishLinuxRetirement(paths, paths.source, boot, 'private-user', 7);
  const read = vi.spyOn(bootIdentity, 'readSchemaMigrationBootIdentity').mockResolvedValue(boot);
  async function reopen() {
    try { linuxDesktopTarget(paths, paths.source); }
    catch (error) {
      expect(error).toBeInstanceOf(AdmissionError);
      return render(await resolveRestart(error as AdmissionError, paths));
    }
    throw new Error('unexpected admission');
  }
  expect(await reopen()).toBe(expected('WRITER_RESTART_REQUIRED', 'REBOOT'));
  read.mockResolvedValue('linux:' + randomUUID());
  for (let i = 0; i < 2; i++) expect(await reopen()).toBe(expected('HOST_OFFLINE', 'OFFLINE'));
  read.mockResolvedValue(null);
  expect(await reopen()).toBe(expected('HANDOVER_UNVERIFIED', 'VERIFY'));
});
