import i18next from 'i18next';
import zh from '../../../i18n/locales/zh-CN/common.json';
import { beforeAll as setUpLocale } from 'vitest';
setUpLocale(async () => {
  await i18next.init({
    lng: 'zh-CN',
    resources: { 'zh-CN': { translation: zh } },
    interpolation: { escapeValue: false },
  });
});
import { describe, expect, it, vi } from 'vitest';
import { deliverMiniMessage, type DeliverDeps } from '../catMiniDeliver';

const REMOTE = { owner: 3, sessionId: 's-remote', deviceId: 'dev-home', text: '帮我看下周报' };

function deps(over: Partial<DeliverDeps> = {}): DeliverDeps & { send: ReturnType<typeof vi.fn> } {
  const send = vi.fn(async () => true);
  return {
    isOwnerCurrent: () => true,
    routedDevice: (id) => (id === 's-remote' ? 'dev-home' : undefined),
    isDeviceDisconnected: () => false,
    readSession: async (req) => ({
      id: req.sessionId,
      model: 'm',
      effort: 'medium',
      permissionMode: 'default',
      workingDir: 'C:/work',
      status: 'active',
    }),
    send,
    ...over,
  } as DeliverDeps & { send: ReturnType<typeof vi.fn> };
}

describe('deliverMiniMessage (desktop cat → companion on another computer)', () => {
  it('sends through the composer pipeline with the session settings', async () => {
    const d = deps();
    await expect(deliverMiniMessage(REMOTE, d)).resolves.toEqual({ ok: true });
    expect(d.send).toHaveBeenCalledWith(
      's-remote',
      '帮我看下周报',
      'm',
      'medium',
      'default',
      'C:/work',
      undefined,
    );
  });

  it('attaches a stored voice note as a file', async () => {
    const d = deps();
    const file = {
      id: 'h',
      name: '语音留言.wav',
      path: 'C:/m/h.wav',
      url: 'cindy-media://h',
      ext: '.wav',
      size: 99,
      mimeType: 'audio/wav',
    };
    await expect(deliverMiniMessage({ ...REMOTE, text: '语音留言', file }, d)).resolves.toEqual({
      ok: true,
    });
    expect(d.send.mock.calls[0][6]).toEqual([{ ...file, category: 'file' }]);
  });

  it('requires the originating computer for a relayed message', async () => {
    const d = deps();
    expect((await deliverMiniMessage({ ...REMOTE, deviceId: null }, d)).ok).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });

  it('never falls back to this computer when the remote route is not known', async () => {
    const d = deps({ routedDevice: () => undefined });
    const result = await deliverMiniMessage(REMOTE, d);
    expect(result.ok).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });

  it('explains an offline home computer instead of failing silently', async () => {
    const d = deps({ isDeviceDisconnected: () => true });
    await expect(deliverMiniMessage(REMOTE, d)).resolves.toEqual({
      ok: false,
      error: '伙伴所在的电脑已离线，连上后再发',
    });
    expect(d.send).not.toHaveBeenCalled();
  });

  it('reports a missing or unreadable session', async () => {
    await expect(
      deliverMiniMessage(REMOTE, deps({ readSession: async () => null })),
    ).resolves.toMatchObject({ ok: false });
    await expect(
      deliverMiniMessage(
        REMOTE,
        deps({
          readSession: async () => {
            throw new Error('link down');
          },
        }),
      ),
    ).resolves.toMatchObject({ ok: false });
  });

  it('abandons delivery if the active account changes during the session lookup', async () => {
    const d = deps({ isOwnerCurrent: vi.fn().mockReturnValueOnce(true).mockReturnValue(false) });
    expect((await deliverMiniMessage(REMOTE, d)).ok).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });

  it('rechecks the selected computer when reading the session spans a route change', async () => {
    const routedDevice = vi.fn().mockReturnValueOnce('dev-home').mockReturnValue('other-device');
    const d = deps({ routedDevice });
    expect((await deliverMiniMessage(REMOTE, d)).ok).toBe(false);
    expect(d.send).not.toHaveBeenCalled();
  });

  it('reports a composer refusal', async () => {
    const d = deps({ send: vi.fn(async () => false) });
    await expect(deliverMiniMessage(REMOTE, d)).resolves.toMatchObject({ ok: false });
  });

  it('rejects empty messages', async () => {
    const d = deps();
    await expect(deliverMiniMessage({ ...REMOTE, text: '   ' }, d)).resolves.toEqual({
      ok: false,
      error: '消息内容无效',
    });
  });
});
