// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ owner: { dataOwnerId: 'test-owner', generation: 0 } }));
vi.mock('@/contexts/dataOwnerGeneration', () => ({
  getDataOwnerGeneration: () => h.owner,
  isDataOwnerGenerationCurrent: (owner: unknown) => owner === h.owner,
  isDataOwnerPushCurrent: () => true,
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, opts?: Record<string, unknown>) => opts ? `${key}:${JSON.stringify(opts)}` : key }),
}));

import { BotCloudSyncRow } from '../BotCloudSyncRow';

const maker = {
  getCompanionCloudState: vi.fn(async () => ({ enabled: true, selfDeviceId: 'desk', humanActorId: 'human', actors: [], demotedBotIds: [] })),
  onCompanionCloudChanged: vi.fn(() => () => undefined),
  chatDisplayCache: vi.fn(async () => null),
  setCompanionCloudSync: vi.fn(async () => ({ ok: true })),
};
const bot = { id: 'mia', name: 'Mia' };

beforeEach(() => {
  maker.setCompanionCloudSync.mockClear();
  (window as unknown as { electronAPI: unknown }).electronAPI = { maker };
});
afterEach(cleanup);

describe('the cloud sync switch', () => {
  it('turns sync off without clearing the cloud unless the owner ticks it', async () => {
    render(<BotCloudSyncRow bot={bot} localOnly={undefined} />);
    fireEvent.click(screen.getByRole('switch', { name: 'bots.cloud.sync.label' }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.sync.offConfirm' }));
    await waitFor(() => expect(maker.setCompanionCloudSync).toHaveBeenCalledWith('mia', false, undefined));
  });

  it('clears the cloud too when ticked', async () => {
    render(<BotCloudSyncRow bot={bot} localOnly={undefined} />);
    fireEvent.click(screen.getByRole('switch', { name: 'bots.cloud.sync.label' }));
    fireEvent.click(await screen.findByRole('checkbox'));
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.sync.offConfirm' }));
    await waitFor(() => expect(maker.setCompanionCloudSync).toHaveBeenCalledWith('mia', false, { clearCloud: true }));
  });

  it('offers a later clear while off, and waits for a running clear before turning back on', async () => {
    const { rerender } = render(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia' }} />);
    fireEvent.click(screen.getByRole('button', { name: 'bots.cloud.sync.clearAction' }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.sync.clearConfirm' }));
    await waitFor(() => expect(maker.setCompanionCloudSync).toHaveBeenCalledWith('mia', false, { clearCloud: true }));
    rerender(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia', clearing: true }} />);
    expect(screen.getByRole('switch', { name: 'bots.cloud.sync.label' })).toHaveProperty('disabled', true);
    expect(screen.queryByRole('button', { name: 'bots.cloud.sync.clearAction' })).toBeNull();
  });

  it('says why it could not change, in place', async () => {
    maker.setCompanionCloudSync.mockResolvedValueOnce({ ok: false, code: 'HOME_CONFLICT' } as never);
    render(<BotCloudSyncRow bot={bot} localOnly={{ botId: 'mia' }} />);
    fireEvent.click(screen.getByRole('switch', { name: 'bots.cloud.sync.label' }));
    fireEvent.click(await screen.findByRole('button', { name: 'bots.cloud.sync.onConfirm' }));
    expect(await screen.findByRole('alert')).toHaveProperty('textContent', 'bots.cloud.sync.notHere:{"name":"Mia"}');
    expect(maker.setCompanionCloudSync).toHaveBeenCalledWith('mia', true, undefined);
  });
});
