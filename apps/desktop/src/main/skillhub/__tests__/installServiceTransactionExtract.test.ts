import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import JSZip from 'jszip';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { configureAppDataDir, configureUserDataDir } from '../../userDataPath';
import { createIpcError } from '../../../shared/ipc-errors';
import { install, type SkillInstallPorts } from '../installService';
import { installIdentity } from '../installStage';

vi.mock('../../maker-host/shared-global-skills.js', () => ({
  projectWorkingDirFromSkillPath: () => null,
}));
vi.mock('../../authBoundaryQuarantine.js', () => ({}));
vi.mock('../registry/index.js', () => ({ registryService: {} }));

const archive = Buffer.from('not a ZIP archive');
const name = 'extract-fixture';
let root: string;

beforeEach(() => {
  root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'skill-extract-test-')));
  configureAppDataDir(root);
  configureUserDataDir(root);
});

afterEach(() => {
  vi.restoreAllMocks();
  fs.rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const parent = path.join(root, '.agents', 'skills');
  const target = path.join(parent, name);
  const installed = path.join(target, 'SKILL.md');
  fs.mkdirSync(target, { recursive: true });
  fs.writeFileSync(installed, 'previous version');
  const abort = new AbortController();
  const progress = vi.fn();
  const check = vi.fn();
  const committed = vi.fn();
  const sha256 = createHash('sha256').update(archive).digest('hex');
  const ports: SkillInstallPorts = {
    userDataDir: () => root,
    getCurrentDataOwnerId: () => 'owner',
    getCurrentUserId: () => 'user',
    canUseSkillHubCloud: () => true,
    fetch: vi.fn(async () => ({
      url: 'http://127.0.0.1/fixture.zip', fileHash: 'fixture', fileSize: archive.byteLength, zipSha256: sha256,
    })) as SkillInstallPorts['fetch'],
    async download({ targetPath }, beforeRequest) {
      beforeRequest?.();
      await fs.promises.writeFile(targetPath, archive);
      return { path: targetPath, size: archive.byteLength, sha256, fromCache: false, durationMs: 0, resumedFromBytes: 0 };
    },
    clearIgnoredAutoSyncSkill: vi.fn(),
  };
  return {
    installed, parent, abort, progress, check, committed,
    run: () => install(ports, { name, installPath: target, version: '1', force: true }, progress, undefined, {
      target, signal: abort.signal, committed,
      guard: { ownerId: 'owner', check, settle: vi.fn(), ensureParent: vi.fn(), beforeSwitch: vi.fn(),
        original: installIdentity(target, true) },
    }),
  };
}

describe('SkillHub transaction archive extraction', () => {
  it('returns and emits EXTRACT_FAILED for a malformed archive after rolling back staging', async () => {
    const { run, progress, installed, parent, committed } = fixture();
    const result = await run();
    expect(result).toMatchObject({ success: false, errorCode: 'EXTRACT_FAILED', message: expect.any(String) });
    expect(progress).toHaveBeenLastCalledWith({ phase: 'failed', name, errorCode: 'EXTRACT_FAILED',
      message: 'message' in result ? result.message : undefined });
    expect(fs.readFileSync(installed, 'utf8')).toBe('previous version');
    expect(fs.readdirSync(parent)).toEqual([name]);
    expect(committed).not.toHaveBeenCalled();
  });

  it('keeps cancellation distinct from a simultaneous archive error', async () => {
    const { run, abort, progress } = fixture();
    vi.spyOn(JSZip, 'loadAsync').mockImplementationOnce(async () => {
      abort.abort();
      throw new Error('Invalid archive');
    });
    await expect(run()).resolves.toMatchObject({ success: false, errorCode: 'CANCELLED' });
    expect(progress).toHaveBeenLastCalledWith(expect.objectContaining({ phase: 'failed', errorCode: 'CANCELLED' }));
  });

  it('preserves the profile or owner guard error when the scope changes during unpacking', async () => {
    const { run, check, progress, committed } = fixture();
    const boundary = createIpcError('PRECONDITION_FAILED', 'Profile availability changed');
    vi.spyOn(JSZip, 'loadAsync').mockImplementationOnce(async () => {
      check.mockImplementation(() => { throw boundary; });
      throw new Error('Invalid archive');
    });
    await expect(run()).rejects.toBe(boundary);
    expect(progress).toHaveBeenLastCalledWith({ phase: 'extracting', name });
    expect(committed).not.toHaveBeenCalled();
  });
});
