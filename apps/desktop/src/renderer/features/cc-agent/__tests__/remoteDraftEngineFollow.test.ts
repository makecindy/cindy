import { beforeEach, describe, expect, it } from 'vitest';
import {
  isRemoteDraftEngineFollowSettled,
  isRemoteDraftEngineManuallySelected,
  markRemoteDraftEngineManuallySelected,
  nextRemoteDraftEngine,
  resetRemoteDraftEngineFollow,
} from '../remoteDraftEngineFollow';

// 控制端新装、引擎默认 Pi；被控端自己的新建任务用 Claude。远程草稿曾显示被控端 Pi 槽里的
// 旧选择(本地千问 + 自动审批)，而不是被控端真正在用的 Claude 选择。
const base = { ownerId: 'owner', selectedAgentKind: undefined, defaultsReady: false } as const;

describe('remote draft engine follows the target computer', () => {
  beforeEach(() => resetRemoteDraftEngineFollow());

  it('switches to the target engine once its defaults arrive, and restores the local engine on return', () => {
    expect(nextRemoteDraftEngine({ ...base, deviceId: 'studio', currentVendor: 'pi' })).toBeNull();
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'pi', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBe('cc');
    // 切过去之后不再重复切。
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'cc', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'cc' })).toBe('pi');
  });

  it('keeps an engine the user picked before the defaults arrived, but only on that computer', () => {
    nextRemoteDraftEngine({ ...base, deviceId: 'studio', currentVendor: 'pi' });
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'codex', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'codex' })).toBe('pi');
  });

  // 每台电脑记自己的选择：在远程电脑上换的引擎写回那台，回到本机恢复本机上次用的。
  // 最小失败输入：本机 Pi → studio 跟随到 Claude → 手动换 Codex → 回本机，应回到 Pi。
  it('restores the local engine after the user changed engines while targeting the remote computer', () => {
    nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'pi', defaultsReady: true, selectedAgentKind: 'claude-code',
    });
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'codex' })).toBe('pi');
  });

  it('keeps the original local engine across remote computers and follows each one', () => {
    nextRemoteDraftEngine({
      ...base, deviceId: 'studio', currentVendor: 'pi', defaultsReady: true, selectedAgentKind: 'claude-code',
    });
    // 在 studio 上手动换成 Codex 后去 laptop：laptop 按自己的选择跟随，回本机仍是 Pi。
    nextRemoteDraftEngine({ ...base, deviceId: 'laptop', currentVendor: 'codex' });
    expect(nextRemoteDraftEngine({
      ...base, deviceId: 'laptop', currentVendor: 'codex', defaultsReady: true, selectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'cc' })).toBe('pi');
  });

  it('leaves the engine alone for an older target that does not report one', () => {
    expect(nextRemoteDraftEngine({ ...base, deviceId: 'old', currentVendor: 'pi', defaultsReady: true })).toBeNull();
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'pi' })).toBeNull();
  });

  it.each(['cc', 'orca'] as const)('restores the exact entry vendor %s after a provisional switch', (entryVendor) => {
    const visit = { ...base, deviceId: 'studio', cachedSelectedAgentKind: 'codex' } as const;
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: entryVendor })).toBe('codex');
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: 'codex' })).toBeNull();
    const confirmation = { ...visit, currentVendor: 'codex', defaultsReady: true } as const;
    expect(nextRemoteDraftEngine(confirmation)).toBe(entryVendor);
    expect(nextRemoteDraftEngine({ ...confirmation, defaultsReady: false })).toBe(entryVendor);
    expect(nextRemoteDraftEngine({ ...confirmation, currentVendor: entryVendor })).toBeNull();
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(false);
  });

  it('cancels a provisional switch when confirmation arrives before the new vendor renders', () => {
    const visit = { ...base, deviceId: 'studio', currentVendor: 'pi', cachedSelectedAgentKind: 'codex' } as const;
    expect(nextRemoteDraftEngine(visit)).toBe('codex');
    expect(nextRemoteDraftEngine({ ...visit, defaultsReady: true })).toBe('pi');
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: 'codex' })).toBe('pi');
    expect(nextRemoteDraftEngine(visit)).toBeNull();
  });

  it('does not undo a user selection of the same vendor as the cached switch', () => {
    const visit = { ...base, deviceId: 'studio', currentVendor: 'pi', cachedSelectedAgentKind: 'codex' } as const;
    expect(nextRemoteDraftEngine(visit)).toBe('codex');
    markRemoteDraftEngineManuallySelected();
    expect(nextRemoteDraftEngine({ ...visit, currentVendor: 'codex', defaultsReady: true })).toBeNull();
  });

  // 依据：缓存命中时首帧预切到被控端已知引擎以消除旧引擎闪屏，但不提前结束跟随，
  // 保留 #10731 语义（若本次实时 RPC 返回被控端已切到另一引擎，实时结果仍覆盖缓存预切）。
  it('provisionally pre-switches using cachedSelectedAgentKind without settling before live confirmation', () => {
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(false);
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(false);

    // Live RPC confirms the host actually switched to Codex since last visit -> still switches cleanly.
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'cc',
      defaultsReady: true,
      selectedAgentKind: 'codex',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('codex');
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(true);

    // Returning home restores the original local engine ('pi'), not the provisional 'cc'.
    expect(nextRemoteDraftEngine({ ...base, deviceId: null, currentVendor: 'codex' })).toBe('pi');
  });

  it('marks manual override when the user changes vendor before live confirmation arrives', () => {
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    // User explicitly switches to codex while live defaults are still in flight.
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'codex',
      cachedSelectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(true);
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(true);
  });

  it('does not misclassify a duplicate pre-commit render as manual override, while catching a real manual return to entry vendor', () => {
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    // Pre-commit StrictMode replay still sees 'pi' -> keeps provisional follow to 'cc', NOT manual.
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBe('cc');
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(false);

    // Once 'cc' commits, switching back to 'pi' IS a manual override.
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'cc',
      cachedSelectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(nextRemoteDraftEngine({
      ...base,
      deviceId: 'studio',
      currentVendor: 'pi',
      cachedSelectedAgentKind: 'claude-code',
    })).toBeNull();
    expect(isRemoteDraftEngineManuallySelected('owner', 'studio')).toBe(true);
    expect(isRemoteDraftEngineFollowSettled('owner', 'studio')).toBe(true);
  });
});
