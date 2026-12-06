/**
 * 测试价值
 * - 生产入口与可观察结果：验证 saveViewerUpgradeResumeHint 与 consumeViewerUpgradeResumeHint 的
 *   同账号一次性恢复、跨账号隔离拒绝、5 分钟 TTL 过期丢弃、以及非法设备 ID 拒绝。
 * - Bug／规则依据：docs/remote-daemon-architecture.md（控制端升级重启后自动恢复远桌窗口，不跨账号、不落密文）。
 * - 现有覆盖缺口：新增控制端升级恢复提示持久化模块，无既有单测。
 * - 最小失败输入：用另一账号的 ownerKey 或超过 5 分钟的时间戳读取提示。
 * - tier：unit（隔离 os.tmpdir 文件 I/O，无真实等待）。
 */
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

    // One-shot consumption: second read returns null.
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
    // File must be removed even on mismatch so it cannot linger.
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
