import { afterEach, describe, expect, it, vi } from 'vitest';
import { deliverCatMessage, readCatOwner } from '../delivery';
import type { MiniTask } from '../../../shared/catMini';

const h = vi.hoisted(() => ({
  stage: vi.fn(async () => '/cache/voice.bin'),
  cleanup: vi.fn(),
  host: true,
  auth: { dataOwnerId: 'a', ownerGeneration: 15, canEnterApp: true, ownerBoundaryPending: false },
}));
vi.mock('../../host-client-mode', () => ({ isHostClientMode: () => h.host }));
vi.mock('../../appSessionState', () => ({
  getActiveAppSession: () => ({ dataOwnerId: 'a', generation: 1 }),
}));
vi.mock('../../delegatedHostAuth', () => ({ delegatedHostAuth: { state: h.auth } }));
vi.mock('../../i18n.desktop', () => ({ t: (key: string) => key }));
vi.mock('../../file-browser/remote-file-cache', () => ({
  stageLocalFileToCache: h.stage,
  cleanupOwnedUnpersistedStagedChatAttachments: h.cleanup,
}));

const local: MiniTask = {
  id: 'chat',
  sessionId: '[null,"chat"]',
  current: false,
  companion: 'Cat',
  local: true,
  title: 'Cat',
  cat: 'idle',
  phase: 'idle',
  rowStatus: 'idle',
  compactDetail: '',
  lastActivityAt: 0,
};
const remote = { ...local, local: false, deviceId: 'home', sessionId: '["home","chat"]' };
const wav = Buffer.from(
  '524946462600000057415645666d74201000000001000100803e0000007d00000200100064617461020000000000',
  'hex',
);

afterEach(() => {
  vi.clearAllMocks();
  h.host = true;
  h.auth.ownerBoundaryPending = false;
});

describe('desktop cat Host delivery', () => {
  it.each([local, remote])('relays text without embedded actions for $sessionId', async (row) => {
    const relay = vi.fn();
    await expect(
      deliverCatMessage(row, 'hello', undefined, 15, undefined, () => true, relay),
    ).resolves.toBe('chat');
    expect(relay).toHaveBeenCalledWith({
      owner: 15,
      local: row.local,
      sessionId: 'chat',
      deviceId: row.deviceId ?? null,
      text: 'hello',
      file: undefined,
    });
    expect(h.stage).not.toHaveBeenCalled();
  });

  it.each([local, remote])(
    'stages WAV for the authenticated Host owner for $sessionId',
    async (row) => {
      const relay = vi.fn();
      await deliverCatMessage(row, 'voice', wav, 15, undefined, () => true, relay);
      expect(h.stage).toHaveBeenCalledWith(
        expect.objectContaining({ ownerId: 'a', expectedSize: BigInt(wav.length) }),
      );
      expect(relay).toHaveBeenCalledWith(
        expect.objectContaining({
          file: expect.objectContaining({
            name: 'voice-note.wav',
            path: '/cache/voice.bin',
            mimeType: 'audio/wav',
          }),
        }),
      );
    },
  );

  it('fails closed during a Host owner boundary and discards a recording if the owner changes', async () => {
    const relay = vi.fn();
    h.auth.ownerBoundaryPending = true;
    expect(readCatOwner().dataOwnerId).toBeNull();
    await expect(
      deliverCatMessage(local, 'text', undefined, 15, undefined, () => true, relay),
    ).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    h.auth.ownerBoundaryPending = false;
    await expect(
      deliverCatMessage(
        remote,
        'voice',
        wav,
        15,
        undefined,
        vi.fn().mockReturnValueOnce(true).mockReturnValue(false),
        relay,
      ),
    ).rejects.toMatchObject({ code: 'OWNER_CHANGED' });
    expect(h.cleanup).toHaveBeenCalledWith({ ownerId: 'a', filePaths: ['/cache/voice.bin'] });
    expect(relay).not.toHaveBeenCalled();
  });

  it('rejects invalid audio before staging', async () => {
    await expect(
      deliverCatMessage(local, 'voice', new Uint8Array(50), 15, undefined, () => true, vi.fn()),
    ).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
    expect(h.stage).not.toHaveBeenCalled();
  });

  it('keeps the embedded local queue and allows remote text before it is registered', async () => {
    h.host = false;
    const tasks = { send: vi.fn(async () => 'chat'), storeVoice: vi.fn() };
    const relay = vi.fn();
    await deliverCatMessage(local, 'text', undefined, 1, tasks, () => true, relay);
    expect(tasks.send).toHaveBeenCalledWith('chat', 'text', undefined);
    await deliverCatMessage(remote, 'text', undefined, 1, undefined, () => true, relay);
    expect(relay).toHaveBeenCalledTimes(1);
  });
});
