import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  consumeViewerUpgradeResumeHint,
  createViewerUpgradeResumeAttempt,
  saveViewerUpgradeResumeHint,
  VIEWER_UPGRADE_RESUME_TTL_MS,
  type ViewerUpgradeResumeHint,
} from '../viewerUpgradeResume.js';

describe('viewerUpgradeResume', () => {
  let tmpDir = '';

  beforeEach(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-viewer-resume-'));
  });

  afterEach(async () => {
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it('persists and consumes a valid hint exactly once for the same owner', async () => {
    const file = path.join(tmpDir, 'resume.json');
    await saveViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-abc',
      deviceId: 'dev-mac-01',
      deviceName: 'Dash Studio',
      displayId: '1',
      savedAt: 100_000,
    });

    const first = await consumeViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-abc',
      nowMs: 120_000,
    });
    expect(first).toEqual({
      version: 1,
      ownerKey: 'owner-abc',
      deviceId: 'dev-mac-01',
      deviceName: 'Dash Studio',
      displayId: '1',
      savedAt: 100_000,
    });

    const second = await consumeViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-abc',
      nowMs: 120_500,
    });
    expect(second).toBeNull();
  });

  it('rejects and deletes hints belonging to a different owner or past TTL', async () => {
    const file = path.join(tmpDir, 'resume.json');
    await saveViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-A',
      deviceId: 'dev-01',
      savedAt: 500_000,
    });

    const wrongOwner = await consumeViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-B',
      nowMs: 505_000,
    });
    expect(wrongOwner).toBeNull();
    await expect(fs.stat(file)).rejects.toThrow();

    await saveViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-A',
      deviceId: 'dev-01',
      savedAt: 500_000,
    });
    const expired = await consumeViewerUpgradeResumeHint(file, {
      ownerKey: 'owner-A',
      nowMs: 500_000 + VIEWER_UPGRADE_RESUME_TTL_MS + 1,
    });
    expect(expired).toBeNull();
  });

  it('rejects invalid device ids when saving', async () => {
    const file = path.join(tmpDir, 'resume.json');
    await expect(
      saveViewerUpgradeResumeHint(file, {
        ownerKey: 'owner-A',
        deviceId: '../bad/device',
        savedAt: 1000,
      }),
    ).rejects.toThrow(/INVALID_VIEWER_RESUME_HINT/);
  });

  it('waits for readiness and opens the existing viewer path once despite duplicate ready events', async () => {
    const file = path.join(tmpDir, 'resume.json');
    await saveViewerUpgradeResumeHint(file, { ownerKey: 'realm-a:owner-a', deviceId: 'peer', savedAt: 1000 });
    const open = vi.fn();
    const consume = vi.fn((ownerKey: string) => consumeViewerUpgradeResumeHint(file, { ownerKey, nowMs: 2000 }));
    let ready = false;
    const attempt = createViewerUpgradeResumeAttempt(
      () => ready ? { ownerKey: 'realm-a:owner-a', scopeKey: 'generation-1', open } : null,
      consume,
    );
    await attempt();
    expect(consume).not.toHaveBeenCalled();

    ready = true;
    await Promise.all([attempt(), attempt()]);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(open).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ deviceId: 'peer' }));
    await expect(fs.access(file)).rejects.toThrow();
  });

  it('does not reopen a viewer when the owner session changes while reading its hint', async () => {
    const open = vi.fn();
    let scopeKey = 'generation-1';
    let finish!: (hint: ViewerUpgradeResumeHint) => void;
    const result = new Promise<ViewerUpgradeResumeHint>((resolve) => { finish = resolve; });
    const attempt = createViewerUpgradeResumeAttempt(
      () => ({ ownerKey: 'realm-a:owner-a', scopeKey, open }),
      () => result,
    );
    const inFlight = attempt();
    scopeKey = 'generation-2';
    finish({ version: 1, ownerKey: 'realm-a:owner-a', deviceId: 'peer', savedAt: 1000 });
    await inFlight;
    expect(open).not.toHaveBeenCalled();
  });
});
