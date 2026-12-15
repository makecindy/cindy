import { describe, it, expect, beforeEach, vi } from 'vitest';

class Mem {
  private s = new Map<string, string>();
  getItem(k: string) { return this.s.has(k) ? (this.s.get(k) as string) : null; }
  setItem(k: string, v: string) { this.s.set(k, v); }
  removeItem(k: string) { this.s.delete(k); }
  clear() { this.s.clear(); }
}
beforeEach(() => {
  const m = new Mem();
  vi.stubGlobal('window', { localStorage: m });
  vi.stubGlobal('localStorage', m);
  vi.resetModules();
});

describe('#807 端到端状态迁移', () => {
  it('选对端设备 → 停在对话 → 建出 dialogue 参数(会话落对端)', async () => {
    const { getDraft, patchDraft } = await import('@/state/newMakerDraft');
    const { buildDeviceLinkCreateArgs } = await import('@/features/cc-agent/deviceLinkCreateArgs');

    patchDraft({
      deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac',
      workingDir: null, remoteHostId: null, extraDirs: [],
    });
    expect(getDraft().deviceLinkDeviceId).toBe('dev-a');

    const d = getDraft();
    expect(d.deviceLinkDeviceId != null).toBe(true);

    const args = buildDeviceLinkCreateArgs({
      agentKind: 'cc', workingDir: d.workingDir ?? undefined,
      model: 'm', effort: 'medium', permissionMode: 'auto', fastMode: false,
    });
    expect(args.workspaceKind).toBe('dialogue');
    expect('workingDir' in args).toBe(false);
  });

  it('选对端设备 → 再选它的项目 → 建出 project 参数,设备不丢', async () => {
    const { getDraft, patchDraft } = await import('@/state/newMakerDraft');
    const { buildDeviceLinkCreateArgs } = await import('@/features/cc-agent/deviceLinkCreateArgs');

    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: null, remoteHostId: null, extraDirs: [] });
    const cur = getDraft();
    patchDraft({
      workingDir: '/host/proj', remoteHostId: null,
      deviceLinkDeviceId: cur.deviceLinkDeviceId, deviceLinkDeviceName: cur.deviceLinkDeviceName,
    });
    const d = getDraft();
    expect(d.deviceLinkDeviceId).toBe('dev-a');
    expect(d.workingDir).toBe('/host/proj');

    const args = buildDeviceLinkCreateArgs({
      agentKind: 'cc', workingDir: d.workingDir ?? undefined,
      model: 'm', effort: 'medium', permissionMode: 'auto', fastMode: false,
    });
    expect(args.workspaceKind).toBe('project');
    expect(args.workingDir).toBe('/host/proj');
  });

  it('对端项目 → 切回「对话」→ 设备仍在,变成该设备的 dialogue', async () => {
    const { getDraft, patchDraft } = await import('@/state/newMakerDraft');
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: '/host/proj' });
    const cur = getDraft();
    patchDraft({
      workingDir: null, remoteHostId: null, extraDirs: [],
      deviceLinkDeviceId: cur.deviceLinkDeviceId, deviceLinkDeviceName: cur.deviceLinkDeviceName,
    });
    expect(getDraft().deviceLinkDeviceId).toBe('dev-a');
    expect(getDraft().workingDir).toBeNull();
  });

  it('切回本机 → 设备清空,回本机创建', async () => {
    const { getDraft, patchDraft } = await import('@/state/newMakerDraft');
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: null });
    patchDraft({ deviceLinkDeviceId: null, deviceLinkDeviceName: null, workingDir: null, remoteHostId: null, extraDirs: [] });
    expect(getDraft().deviceLinkDeviceId).toBeNull();
  });

  it('已加载的空列表 → 回落判据成立(不是靠「列表非空」)', async () => {
    const { getDraft, patchDraft } = await import('@/state/newMakerDraft');
    patchDraft({ deviceLinkDeviceId: 'dev-a', deviceLinkDeviceName: 'Studio Mac', workingDir: null });

    const shouldFallBack = (loaded: boolean, devices: { deviceId: string }[], cur: string | null) =>
      cur != null && loaded && !devices.some((d) => d.deviceId === cur);

    const cur = getDraft().deviceLinkDeviceId;
    expect(shouldFallBack(true, [], cur)).toBe(true);
    expect(shouldFallBack(false, [], cur)).toBe(false);
    expect(shouldFallBack(true, [{ deviceId: 'dev-a' }], cur)).toBe(false);

    patchDraft({
      deviceLinkDeviceId: null, deviceLinkDeviceName: null,
      workingDir: null, remoteHostId: null, extraDirs: [],
    });
    expect(getDraft().deviceLinkDeviceId).toBeNull();
  });
});
