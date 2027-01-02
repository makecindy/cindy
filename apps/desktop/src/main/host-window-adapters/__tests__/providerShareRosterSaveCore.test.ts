import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { open } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createIpcError } from '../../../shared/ipc-errors';
import {
  providerShareRosterCsv,
  providerShareRosterFiles,
  providerShareRosterMemberStatus,
  saveProviderShareRoster,
  type ProviderShareRosterSnapshot,
} from '../providerShareRosterSaveCore';

vi.mock('node:fs/promises', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs/promises')>();
  return { ...actual, open: vi.fn(actual.open) };
});

const NOW = Date.parse('2026-12-23T01:02:03.004Z');
const dirs: string[] = [];
afterEach(() => {
  vi.mocked(open).mockClear();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const roster = (over: Partial<ProviderShareRosterSnapshot> = {}): ProviderShareRosterSnapshot => ({
  providerId: 'anthropic', generation: 'share-runtime:1', membership: '[["m-1"]]',
  rows: [{ shareId: 's-1', memberId: 'm-1', displayName: 'Mia', note: 'lead', status: 'active' }], ...over,
});

function setup(reads: unknown[], options: { pick?: string | null; failCaller?: number } = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'roster-save-'));
  dirs.push(dir);
  const target = join(dir, 'roster.csv');
  let calls = 0;
  const ports = {
    assertCaller: vi.fn(() => { calls += 1; if (calls === options.failCaller) throw createIpcError('PERMISSION_DENIED', 'caller'); }),
    read: vi.fn(async () => { const next = reads.shift(); if (next instanceof Error) throw next; return next; }),
    pickFile: vi.fn(async () => (options.pick === undefined ? target : options.pick)),
    now: () => NOW,
    tempName: () => 'fixed',
  };
  return { dir, target, ports, entries: () => readdirSync(dir).sort() };
}

describe('provider share roster save', () => {
  it('writes the same safe CSV as the standalone desktop export', () => {
    const csv = providerShareRosterCsv([
      { shareId: 's-1', memberId: 'm-1', displayName: '=HYPERLINK("x")', note: 'say "hi"', status: 'active' },
      { shareId: 's-1', memberId: 'm-2', displayName: ' +1', note: '\tlead', status: 'paused' },
      { shareId: 's-2', memberId: 'm-3', displayName: '＠Ada', note: "'quoted", status: 'active' },
    ], '2026-12-23T01:02:03.004Z');
    expect(csv).toBe('\uFEFFshare_id,member_id,display_name,note,status,captured_at\r\n' +
      '"s-1","m-1","\'=HYPERLINK(""x"")","say ""hi""","active","2026-12-23T01:02:03.004Z"\r\n' +
      '"s-1","m-2","\' +1","\'\tlead","paused","2026-12-23T01:02:03.004Z"\r\n' +
      '"s-2","m-3","\'＠Ada","\'\'quoted","active","2026-12-23T01:02:03.004Z"\r\n');
  });

  it('saves through a private temp file after the second read matches and suggests a timestamped name', async () => {
    const s = setup([roster(), roster()]);
    writeFileSync(s.target, 'old');
    await expect(saveProviderShareRoster(' anthropic ', s.ports)).resolves.toEqual({ saved: true });
    expect(readFileSync(s.target, 'utf8')).toBe(providerShareRosterCsv(roster().rows, '2026-12-23T01:02:03.004Z'));
    expect(vi.mocked(open).mock.calls).toEqual([[join(s.dir, '.cindy-roster-fixed.tmp'), 'wx', 0o600]]);
    if (process.platform !== 'win32') expect(statSync(s.target).mode & 0o777).toBe(0o600);
    expect(s.entries()).toEqual(['roster.csv']);
    expect(s.ports.pickFile).toHaveBeenCalledWith('cindy-member-roster-2026-12-23T01-02-03-004Z.csv');
    expect(s.ports.read.mock.calls).toEqual([['anthropic'], ['anthropic']]);
    expect(s.ports.assertCaller).toHaveBeenCalledTimes(5);
  });

  it('creates the temp file exclusively and never opens, rewrites or removes one that already exists', async () => {
    const s = setup([roster()]);
    writeFileSync(s.target, 'old');
    const temp = join(s.dir, '.cindy-roster-fixed.tmp');
    writeFileSync(temp, 'someone else');
    await expect(saveProviderShareRoster('anthropic', s.ports))
      .rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('Could not create the roster file') });
    expect(vi.mocked(open).mock.calls).toEqual([[temp, 'wx', 0o600]]);
    expect(readFileSync(temp, 'utf8')).toBe('someone else');
    expect(readFileSync(s.target, 'utf8')).toBe('old');
    expect(s.entries()).toEqual(['.cindy-roster-fixed.tmp', 'roster.csv']);
    expect(s.ports.read).toHaveBeenCalledTimes(1);
  });

  it('keeps the old file and removes the temp file when the roster, generation or caller changes before replacing', async () => {
    for (const [reads, failCaller, code] of [
      [[roster(), roster({ rows: [{ ...roster().rows[0], note: 'changed' }] })], 0, 'PRECONDITION_FAILED'],
      [[roster(), roster({ generation: 'share-runtime:2' })], 0, 'PRECONDITION_FAILED'],
      [[roster(), roster({ membership: '[["m-1","new"]]' })], 0, 'PRECONDITION_FAILED'],
      [[roster(), createIpcError('PRECONDITION_FAILED', 'owner changed')], 0, 'PRECONDITION_FAILED'],
      [[roster(), roster()], 4, 'PERMISSION_DENIED'],
      [[roster(), roster()], 5, 'PERMISSION_DENIED'],
    ] as const) {
      const s = setup([...reads], { failCaller });
      writeFileSync(s.target, 'old');
      await expect(saveProviderShareRoster('anthropic', s.ports)).rejects.toMatchObject({ code });
      expect(readFileSync(s.target, 'utf8')).toBe('old');
      expect(s.entries()).toEqual(['roster.csv']);
    }
  });

  it('refuses invalid requests and unusable snapshots before opening the dialog', async () => {
    const bad: unknown[] = [
      null, roster({ providerId: 'openai' }), roster({ generation: '' }), roster({ rows: [] }),
      roster({ rows: [{ shareId: 's', memberId: 'm', displayName: 'x', note: 1, status: 'active' } as never] }),
      new Error('socket closed: secret detail'),
    ];
    for (const value of bad) {
      const s = setup([value]);
      const error = await saveProviderShareRoster('anthropic', s.ports).catch(caught => caught);
      expect(error).toMatchObject({ code: 'PRECONDITION_FAILED', message: expect.stringContaining('The current member roster is unavailable') });
      expect(error.message).not.toContain('secret');
      expect(s.ports.pickFile).not.toHaveBeenCalled();
    }
    for (const value of ['', '   ', 'x'.repeat(257), 7]) {
      await expect(saveProviderShareRoster(value, setup([]).ports)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    }
  });

  it('treats a cancelled dialog as not saved and maps dialog and file failures to generic errors', async () => {
    const cancelled = setup([roster()], { pick: null });
    await expect(saveProviderShareRoster('anthropic', cancelled.ports)).resolves.toEqual({ saved: false });
    expect(cancelled.entries()).toEqual([]);
    const dialog = setup([roster()]);
    dialog.ports.pickFile.mockRejectedValueOnce(new Error('dialog'));
    await expect(saveProviderShareRoster('anthropic', dialog.ports)).rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('Could not open the save dialog') });
    const replace = setup([roster(), roster()]);
    const files = { ...providerShareRosterFiles, replace: vi.fn(async () => { throw new Error('EXDEV'); }) };
    await expect(saveProviderShareRoster('anthropic', { ...replace.ports, files }))
      .rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('Could not save the member roster') });
    expect(replace.entries()).toEqual([]);
    const missing = setup([roster()], { pick: join(tmpdir(), 'roster-save-missing-dir', 'x.csv') });
    await expect(saveProviderShareRoster('anthropic', missing.ports)).rejects.toMatchObject({ code: 'INTERNAL', message: expect.stringContaining('Could not create the roster file') });
  });

  it('distinguishes pendingAcceptance members from paused members in exported roster status', () => {
    expect(providerShareRosterMemberStatus({ status: 'active' })).toBe('active');
    expect(providerShareRosterMemberStatus({ status: 'paused' })).toBe('paused');
    expect(providerShareRosterMemberStatus({ status: 'paused', pendingAcceptance: true, ownerPaused: false }))
      .toBe('pending_acceptance');
    expect(providerShareRosterMemberStatus({ status: 'paused', pendingAcceptance: true, ownerPaused: true }))
      .toBe('pending_acceptance_paused');
    const csv = providerShareRosterCsv([
      { shareId: 's1', memberId: 'm1', displayName: 'Colleague', note: '', status: providerShareRosterMemberStatus({ status: 'paused', pendingAcceptance: true, ownerPaused: false }) },
    ], '2026-12-28T00:00:00.000Z');
    expect(csv).toContain('"pending_acceptance"');
    expect(csv).not.toContain('"paused"');
  });
});
