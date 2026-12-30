import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { createOrcaRemoteWorkerSessionOpener, validateOrcaRemoteWorkerWorkingDir } from '../orcaRemoteWorkerHost.js';
import { validateHandoffWorkingDir } from '../handoffWorkingDir.js';

const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function createDirectoryFixture(names: readonly string[]) {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-orca-working-dir-'));
  roots.push(root);
  for (const name of names) mkdirSync(path.join(root, name));
  return {
    root,
    spaced: path.join(root, 'Interview '),
    plain: path.join(root, 'Interview'),
  };
}

function createOpener() {
  const openSession = vi.fn(async (input: { id?: string; body?: { workingDir?: string } }) => ({
    row: {
      id: input.id ?? 'worker-1',
      workingDir: input.body?.workingDir ?? '',
      model: 'model-1',
      agentKind: 'cc',
      effort: null,
      fastMode: false,
      hiddenAt: null,
    },
    value: undefined,
  }));
  const opener = createOrcaRemoteWorkerSessionOpener({
    readLocalDraftDefault: () => undefined,
    readVisibleLocalModels: async () => [],
    discoverVisibleLocalModels: null,
    openSession: openSession as unknown as Parameters<typeof createOrcaRemoteWorkerSessionOpener>[0]['openSession'],
    insertSession: vi.fn(),
    bootstrapSession: vi.fn(),
    broadcastSessionCreated: vi.fn(),
  });
  return { opener, openSession };
}

function passedWorkingDir(openSession: ReturnType<typeof vi.fn>): string | undefined {
  const input = openSession.mock.calls[0]?.[0] as { body?: { workingDir?: string } } | undefined;
  return input?.body?.workingDir;
}

const executionCases = [
  { name: 'keeps the trailing-space directory when both directories exist', names: ['Interview', 'Interview '], expected: 'spaced' },
  { name: 'keeps the trailing-space directory when only that directory exists', names: ['Interview '], expected: 'spaced' },
  { name: 'falls back to the trimmed directory when only that directory exists', names: ['Interview'], expected: 'plain' },
] as const;

describe.skipIf(process.platform === 'win32')('remote Worker directory on the execution computer', () => {
  it.each(executionCases)('$name', async ({ names, expected }) => {
    const fixture = createDirectoryFixture(names);
    const resolvedExpected = expected === 'spaced' ? fixture.spaced : fixture.plain;
    const { opener, openSession } = createOpener();

    await opener({
      sessionId: 'worker-1',
      agentKind: 'claude-code',
      model: 'model-1',
      providerId: 'provider-1',
      permissionMode: 'auto',
      title: 'Worker',
      workingDir: fixture.spaced,
      lead: { leadSessionId: 'lead-1', leadTitle: 'Lead', workerLabel: 'dev' },
    } as Parameters<typeof opener>[0], {
      leadDeviceId: 'lead-pc',
      leadDeviceName: 'Lead',
      leadSessionId: 'lead-1',
      leadTitle: 'Lead',
      workerLabel: 'dev',
    });

    expect(passedWorkingDir(openSession)).toBe(resolvedExpected);
    if (names.length === 1 && expected === 'spaced') {
      expect(await validateHandoffWorkingDir(fixture.spaced)).toMatchObject({ ok: false });
    } else {
      expect(await validateHandoffWorkingDir(fixture.spaced)).toEqual({
        ok: true,
        dir: realpathSync(fixture.plain),
      });
    }
    expect(readdirSync(fixture.root).sort()).toEqual([...names].sort());
  });
});

function createSymlinkFixture() {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-orca-working-dir-link-'));
  roots.push(root);
  const work = path.join(root, 'work');
  const other = path.join(root, 'other');
  mkdirSync(work);
  mkdirSync(path.join(other, 'subdir'), { recursive: true });
  symlinkSync(path.join(other, 'subdir'), path.join(work, 'link'), 'dir');
  return {
    work,
    other,
    raw: `${work}${path.sep}link${path.sep}..${path.sep}Project `,
  };
}

// symlink-platform-skip: Windows needs separate privilege for symlinks and does not resolve POSIX symlink-plus-parent paths.
describe.skipIf(process.platform === 'win32')('remote Worker directory through symlink and ..', () => {
  it('validates the directory reached through the symlink and .. that was probed', async () => {
    const fixture = createSymlinkFixture();
    mkdirSync(path.join(fixture.other, 'Project '));
    writeFileSync(path.join(fixture.work, 'Project '), 'file');
    await expect(validateOrcaRemoteWorkerWorkingDir(fixture.raw)).resolves.toEqual({
      ok: true,
      dir: realpathSync(path.join(fixture.other, 'Project ')),
    });
  });

  it('validates the stripped fallback path through the symlink and ..', async () => {
    const fixture = createSymlinkFixture();
    mkdirSync(path.join(fixture.other, 'Project'));
    writeFileSync(path.join(fixture.work, 'Project'), 'file');
    await expect(validateOrcaRemoteWorkerWorkingDir(fixture.raw)).resolves.toEqual({
      ok: true,
      dir: realpathSync(path.join(fixture.other, 'Project')),
    });
  });
});
