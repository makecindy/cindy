import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { sharedTaskHostPeer } from '@cindy/device-link';
import { DEFAULT_DRAFT_SESSION_TITLE } from '@cindy/maker-shared/session-title';

const UNNAMED = '未命名任务';

const sessionGet = vi.fn();
vi.mock('@/lib/sessionService', () => ({
  get: (...args: unknown[]) => sessionGet(...args),
}));

const getDeviceId = vi.fn<() => Promise<string>>();
const getDeviceSessions = vi.fn<(deviceId: string) => Array<{ id: string; title: string }>>();
const getMergedRemoteSessions = vi.fn(() => [] as Array<{ id: string; title: string; deviceLinkDeviceId?: string }>);
vi.mock('@/features/device-link/remoteProjectsStore', () => ({
  remoteProjectsStore: {
    getDeviceSessions: (deviceId: string) => getDeviceSessions(deviceId),
    getVisibleMergedRemoteSessions: () => getMergedRemoteSessions(),
  },
}));

vi.mock('@/i18n', () => ({
  i18n: {
    t: (key: string) => (key === 'ccAgent.common.unnamedSession' ? UNNAMED : key),
  },
}));

import { resolvePastedSessionTitle } from '../components/new-chat/sessionLinkPaste';

const SESSION_ID = 'ee59672a-5591-48a7-a44d-aa97e3808c64';

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal('window', { electronAPI: { getDeviceId } });
  getDeviceId.mockResolvedValue('this-device');
  getMergedRemoteSessions.mockReturnValue([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('resolvePastedSessionTitle — 设备归属', () => {
  it('只采用指定设备上的同号任务标题，不读取本机同号任务', async () => {
    sessionGet.mockResolvedValue({ title: '本机任务' });
    getMergedRemoteSessions.mockReturnValue([
      { id: SESSION_ID, deviceLinkDeviceId: 'another-device', title: '另一台电脑' },
      { id: SESSION_ID, deviceLinkDeviceId: 'target-device', title: '目标任务' },
    ]);

    await expect(resolvePastedSessionTitle(SESSION_ID, 'target-device')).resolves.toBe('目标任务');
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it('目标设备无匹配任务时保留短编号', async () => {
    sessionGet.mockResolvedValue({ title: '本机任务' });
    getMergedRemoteSessions.mockReturnValue([
      { id: SESSION_ID, deviceLinkDeviceId: 'another-device', title: '另一台电脑' },
      { id: 'unrelated', deviceLinkDeviceId: 'target-device', title: '其他任务' },
    ]);

    await expect(resolvePastedSessionTitle(SESSION_ID, 'target-device')).resolves.toBeNull();
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it.each(['local', 'this-device'])('明确指向本机 %s 时不回退到远端同号任务', async (deviceId) => {
    sessionGet.mockResolvedValueOnce({ title: '本机任务' }).mockRejectedValueOnce(new Error('NOT_FOUND'));
    getMergedRemoteSessions.mockReturnValue([{ id: SESSION_ID, deviceLinkDeviceId: 'other', title: '远端任务' }]);

    await expect(resolvePastedSessionTitle(SESSION_ID, deviceId)).resolves.toBe('本机任务');
    await expect(resolvePastedSessionTitle(SESSION_ID, deviceId)).resolves.toBeNull();
    expect(getMergedRemoteSessions).not.toHaveBeenCalled();
  });

  it('无法读取本机设备编号时不推断为本机', async () => {
    getDeviceId.mockRejectedValueOnce(new Error('UNAVAILABLE'));
    sessionGet.mockResolvedValue({ title: '本机任务' });

    await expect(resolvePastedSessionTitle(SESSION_ID, 'unknown-device')).resolves.toBeNull();
    expect(sessionGet).not.toHaveBeenCalled();
  });

  it('共享任务仍按完整共享身份查询并投影标题', async () => {
    const peer = sharedTaskHostPeer('task', 'host');
    getDeviceSessions.mockReturnValue([{ id: SESSION_ID, title: DEFAULT_DRAFT_SESSION_TITLE }]);

    await expect(resolvePastedSessionTitle(SESSION_ID, peer)).resolves.toBe(UNNAMED);
    expect(getDeviceSessions).toHaveBeenCalledWith(peer);
    expect(getDeviceId).not.toHaveBeenCalled();
    expect(sessionGet).not.toHaveBeenCalled();
  });
});

describe('resolvePastedSessionTitle — 哨兵投影', () => {
  it('本地库返回哨兵 → 解析结果是本地化兜底文案,不是内部英文串', async () => {
    sessionGet.mockResolvedValue({ title: DEFAULT_DRAFT_SESSION_TITLE });

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe(UNNAMED);
  });

  it('普通标题原样返回', async () => {
    sessionGet.mockResolvedValue({ title: '修复白屏' });

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe('修复白屏');
  });

  it('本地库没有、走远程镜像降级时同样投影', async () => {
    sessionGet.mockRejectedValue(new Error('NOT_FOUND'));
    getMergedRemoteSessions.mockReturnValue([
      { id: SESSION_ID, title: DEFAULT_DRAFT_SESSION_TITLE },
    ]);

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe(UNNAMED);
  });

  it('无设备链接在本地读取同步失败时仍可使用可见的远程镜像', async () => {
    sessionGet.mockImplementationOnce(() => { throw new Error('UNAVAILABLE'); });
    getMergedRemoteSessions.mockReturnValue([{ id: SESSION_ID, title: '镜像标题' }]);

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBe('镜像标题');
    expect(getDeviceId).not.toHaveBeenCalled();
  });

  it('远程镜像也查不到 → 保持 null(chip 停在短 ID,序列化走裸 href)', async () => {
    sessionGet.mockRejectedValue(new Error('NOT_FOUND'));

    await expect(resolvePastedSessionTitle(SESSION_ID)).resolves.toBeNull();
  });
});
